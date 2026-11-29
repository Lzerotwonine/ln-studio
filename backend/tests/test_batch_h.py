"""Batch H tests: Hán-Việt standardization & CJK auto-repair, BackgroundJobManager & 409 conflict guard, SQLite busy_timeout & GeminiPool multi-thread safety."""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.core.database import db_session, get_connection, init_db
from app.core.gemini_pool import GeminiPool
from app.core.job_manager import DuplicateJobError, background_job_manager
from app.main import create_app
from app.services.glossary_service import (
    _build_translation_prompt,
    fix_series_han_viet,
    format_han_viet_title_case,
    has_cjk_or_kana_hangul,
    sanitize_han_viet_for_save,
    translate_new_glossary_terms,
)


def _setup_test_db(tmp_path: Path, monkeypatch) -> Path:
    db_file = tmp_path / "batch_h.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)
    background_job_manager.clear_all()
    return db_file


def test_han_viet_helpers_and_language_prompts() -> None:
    assert has_cjk_or_kana_hangul("教官") is True
    assert has_cjk_or_kana_hangul("교관") is True
    assert has_cjk_or_kana_hangul("魔術師") is True
    assert has_cjk_or_kana_hangul("ギルド") is True
    assert has_cjk_or_kana_hangul("Giáo Quan") is False
    assert has_cjk_or_kana_hangul("Vô Vịnh Xướng") is False

    assert format_han_viet_title_case("giáo quan") == "Giáo Quan"
    assert format_han_viet_title_case("vô vịnh xướng") == "Vô Vịnh Xướng"
    assert format_han_viet_title_case("MA THUẬT SƯ") == "Ma Thuật Sư"
    assert format_han_viet_title_case("đại-pháp-sư") == "Đại-Pháp-Sư"
    assert format_han_viet_title_case("  thanh   vân tông ") == "Thanh Vân Tông"
    assert format_han_viet_title_case("") == ""

    assert sanitize_han_viet_for_save("giáo quan") == "Giáo Quan"
    assert sanitize_han_viet_for_save("教官", strip_cjk=True) == ""

    ko_prompt = _build_translation_prompt(
        [{"source_term": "교관", "freq": 5}], "ko", "Moonlight Sculptor", 1
    )
    assert "Giáo Quan" in ko_prompt
    assert "Điêu Khắc Sư" in ko_prompt
    ja_prompt = _build_translation_prompt(
        [{"source_term": "魔術師", "freq": 5}], "ja", "Mushoku", 1
    )
    assert "Ma Thuật Sư" in ja_prompt
    zh_prompt = _build_translation_prompt(
        [{"source_term": "青云宗", "freq": 5}], "zh", "Xianxia", 1
    )
    assert "Thanh Vân Tông" in zh_prompt


def test_glossary_translate_cjk_auto_repair_and_strict_clear(tmp_path: Path, monkeypatch) -> None:
    db_file = _setup_test_db(tmp_path, monkeypatch)
    with db_session(db_file) as conn:
        conn.execute(
            "INSERT INTO api_keys (name, api_key, is_active) VALUES ('K1', 'fake-key-1', 1)"
        )
        cur = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        )
        series_id = int(cur.lastrowid)
        for src in ("교관", "조각사", "이상한"):
            conn.execute(
                """
                INSERT INTO glossary_terms (
                    series_id, source_term, normalized_key, vi_term, reading,
                    han_viet, english_meaning, term_type, status, first_seen_vol, total_freq
                ) VALUES (?, ?, ?, '', '', '', '', 'Concept', 'new', 1, 10)
                """,
                (series_id, src, src),
            )

    call_idx = {"n": 0}

    def fake_client_factory(_api_key: str):
        class _FakeModels:
            def generate_content(self, **_kwargs):
                call_idx["n"] += 1
                if call_idx["n"] == 1:
                    # Round 1: returns lowercase valid HV for 조각사, CJK Hanja for 교관 & 이상한
                    payload = [
                        {
                            "source_term": "교관",
                            "reading": "gyogwan",
                            "english_meaning": "instructor",
                            "han_viet": "教官",
                            "vi_term": "Huấn luyện viên",
                            "term_type": "Title",
                        },
                        {
                            "source_term": "조각사",
                            "reading": "jogaksa",
                            "english_meaning": "sculptor",
                            "han_viet": "điêu khắc sư",
                            "vi_term": "Nhà điêu khắc",
                            "term_type": "Title",
                        },
                        {
                            "source_term": "이상한",
                            "reading": "isanghan",
                            "english_meaning": "strange",
                            "han_viet": "異常",
                            "vi_term": "Kỳ lạ",
                            "term_type": "Concept",
                        },
                    ]
                    return SimpleNamespace(text=json.dumps(payload, ensure_ascii=False))
                # Repair rounds: fix 교관 properly, keep 이상한 stubbornly CJK to test strict clearing
                payload = [
                    {"source_term": "교관", "han_viet": "giáo quan"},
                    {"source_term": "이상한", "han_viet": "異常"},
                ]
                return SimpleNamespace(text=json.dumps(payload, ensure_ascii=False))

        return SimpleNamespace(models=_FakeModels())

    pool = GeminiPool(db_path=db_file, client_factory=fake_client_factory)
    res = translate_new_glossary_terms(series_id, pool=pool, db_path=db_file)
    assert res["translated_count"] == 3
    assert call_idx["n"] >= 2  # Triggered repair pass!

    with db_session(db_file) as conn:
        rows = {
            r["source_term"]: r["han_viet"]
            for r in conn.execute(
                "SELECT source_term, han_viet FROM glossary_terms WHERE series_id = ?",
                (series_id,),
            ).fetchall()
        }
    assert rows["조각사"] == "Điêu Khắc Sư"
    assert rows["교관"] == "Giáo Quan"
    assert rows["이상한"] == ""  # Never stores CJK garbage!


def test_fix_series_han_viet_job_and_api_conflict_guard(tmp_path: Path, monkeypatch) -> None:
    db_file = _setup_test_db(tmp_path, monkeypatch)
    with db_session(db_file) as conn:
        conn.execute(
            "INSERT INTO api_keys (name, api_key, is_active) VALUES ('K1', 'fake-key-1', 1)"
        )
        cur = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        )
        series_id = int(cur.lastrowid)
        conn.execute(
            """
            INSERT INTO glossary_terms (
                series_id, source_term, normalized_key, vi_term, reading,
                han_viet, english_meaning, term_type, status, first_seen_vol, total_freq
            ) VALUES
            (?, '조각사', '조각사', 'Nhà điêu khắc', 'jogaksa', 'điêu khắc sư', 'sculptor', 'Title', 'approved', 1, 20),
            (?, '교관', '교관', 'Huấn luyện viên', 'gyogwan', '教官', 'instructor', 'Title', 'approved', 1, 15)
            """,
            (series_id, series_id),
        )

    def fake_client_factory(_api_key: str):
        class _FakeModels:
            def generate_content(self, **_kwargs):
                payload = [{"source_term": "교관", "han_viet": "giáo quan"}]
                return SimpleNamespace(text=json.dumps(payload, ensure_ascii=False))

        return SimpleNamespace(models=_FakeModels())

    fake_pool = GeminiPool(db_path=db_file, client_factory=fake_client_factory)
    res = fix_series_han_viet(series_id, pool=fake_pool, db_path=db_file)
    assert res["total_scanned"] == 2
    assert res["title_cased_count"] == 1
    assert res["cjk_found_count"] == 1
    assert res["cjk_fixed_count"] == 1
    assert res["cjk_cleared_count"] == 0

    with db_session(db_file) as conn:
        rows = {
            r["source_term"]: r["han_viet"]
            for r in conn.execute(
                "SELECT source_term, han_viet FROM glossary_terms WHERE series_id = ?",
                (series_id,),
            ).fetchall()
        }
    assert rows["조각사"] == "Điêu Khắc Sư"
    assert rows["교관"] == "Giáo Quan"

    # Test BackgroundJobManager API + 409 Conflict on duplicate scope
    app = create_app(dist_dir=tmp_path / "no_dist")
    client = TestClient(app)
    gate = threading.Event()

    def slow_fix(series_id: int, **_kwargs):
        gate.wait(timeout=5.0)
        return {
            "series_id": series_id,
            "total_scanned": 2,
            "title_cased_count": 0,
            "cjk_found_count": 0,
            "cjk_fixed_count": 0,
            "cjk_cleared_count": 0,
            "used_slots": [],
        }

    with patch("app.api.glossary.fix_series_han_viet", side_effect=slow_fix):
        r1 = client.post(f"/api/series/{series_id}/glossary/fix-han-viet")
        assert r1.status_code == 200
        job_id = r1.json()["job_id"]
        assert r1.json()["status"] == "running"

        # Duplicate glossary job on the same series MUST return 409 Conflict
        r_dup = client.post(f"/api/series/{series_id}/glossary/translate-new")
        assert r_dup.status_code == 409

        # Active jobs endpoint reports running job
        r_active = client.get("/api/jobs/active")
        assert r_active.status_code == 200
        assert r_active.json()["total_running"] == 1
        assert r_active.json()["running"][0]["job_id"] == job_id

        # Release worker and wait for completion
        gate.set()
        for _ in range(40):
            r_job = client.get(f"/api/jobs/{job_id}")
            if r_job.json()["status"] == "completed":
                break
            time.sleep(0.05)
        assert r_job.json()["status"] == "completed"
        assert r_job.json()["result"]["series_id"] == series_id


def test_sqlite_busy_timeout_and_gemini_pool_multithread_spread(tmp_path: Path, monkeypatch) -> None:
    db_file = _setup_test_db(tmp_path, monkeypatch)
    conn = get_connection(db_file)
    try:
        busy = conn.execute("PRAGMA busy_timeout;").fetchone()[0]
        assert int(busy) == 30000
    finally:
        conn.close()

    with db_session(db_file) as conn:
        conn.execute(
            "INSERT INTO api_keys (name, api_key, is_active) VALUES ('KEY_A', 'ak-a', 1), ('KEY_B', 'ak-b', 1)"
        )

    barrier = threading.Barrier(2, timeout=5.0)
    observed_keys: list[str] = []
    obs_lock = threading.Lock()

    def fake_client_factory(api_key: str):
        class _FakeModels:
            def generate_content(self, **_kwargs):
                with obs_lock:
                    observed_keys.append(api_key)
                # Force both threads to overlap in-flight simultaneously
                barrier.wait()
                return SimpleNamespace(text=f"ok:{api_key}")

        return SimpleNamespace(models=_FakeModels())

    pool = GeminiPool(db_path=db_file, client_factory=fake_client_factory)

    with ThreadPoolExecutor(max_workers=2) as ex:
        f1 = ex.submit(pool.generate_content, "hello 1", models=["gemini-3.8-flash"])
        f2 = ex.submit(pool.generate_content, "hello 2", models=["gemini-3.8-flash"])
        r1 = f1.result(timeout=5.0)
        r2 = f2.result(timeout=5.0)

    # Atomic slot reservation + _in_flight counter MUST spread concurrent threads across BOTH keys!
    assert {r1.key_name, r2.key_name} == {"KEY_A", "KEY_B"}
    assert set(observed_keys) == {"ak-a", "ak-b"}
