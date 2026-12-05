"""Batch O backend tests:
1. POST /api/volumes/{id}/search across translated, raw, and both scopes (case, whole_word, regex).
2. POST /api/volumes/{id}/find-replace with scope, whole_word, and Vietnamese preserve_case.
3. Unified AI logs buffer (GET /api/jobs/logs & POST /api/jobs/clear-logs) across glossary/continuity/translate.
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.core.job_manager import background_job_manager
from app.main import create_app


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_file = tmp_path / "batch_o_test.db"
    init_db(db_file)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    background_job_manager.clear_all()
    return db_file


def test_volume_search_and_preserve_case_find_replace(isolated_db: Path) -> None:
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
            VALUES (?, 1, 'Khởi đầu', ?, ?, 'completed')
            """,
            (
                v_id,
                "위드가 검을 들었다.\n그의 동료 위드도 웃었다.",
                "anh bước vào.\nAnh mỉm cười, còn ANH ấy đứng yên.\nnhanh nhẹn.",
            ),
        )
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
            VALUES (?, 2, 'Tiếp nối', ?, ?, 'completed')
            """,
            (
                v_id,
                "위드와 서윤.",
                "Weed gặp lại anh.",
            ),
        )

    client = TestClient(create_app())

    # 1. Search translated with whole_word=True -> skips "nhanh"
    r_tr = client.post(
        f"/api/volumes/{v_id}/search",
        json={"query": "anh", "scope": "translated", "case_sensitive": False, "whole_word": True},
    )
    assert r_tr.status_code == 200
    d_tr = r_tr.json()
    assert d_tr["total_matches"] == 4
    assert d_tr["chapters_matched"] == 2
    assert d_tr["chapters"][0]["matches"][0]["line_number"] == 1
    assert d_tr["chapters"][0]["matches"][1]["line_number"] == 2

    # 2. Search raw scope
    r_raw = client.post(
        f"/api/volumes/{v_id}/search",
        json={"query": "위드", "scope": "raw", "case_sensitive": False},
    )
    assert r_raw.status_code == 200
    d_raw = r_raw.json()
    assert d_raw["total_matches"] == 3
    assert all(m["side"] == "raw" for ch in d_raw["chapters"] for m in ch["matches"])

    # 3. Search both scope
    r_both = client.post(
        f"/api/volumes/{v_id}/search",
        json={"query": "Weed|위드", "scope": "both", "use_regex": True, "case_sensitive": False},
    )
    assert r_both.status_code == 200
    d_both = r_both.json()
    assert d_both["total_matches"] == 4

    # 4. Find & Replace with whole_word + preserve_case on translated
    r_rep = client.post(
        f"/api/volumes/{v_id}/find-replace",
        json={
            "find_text": "anh",
            "replace_text": "hắn",
            "scope": "translated",
            "case_sensitive": False,
            "whole_word": True,
            "preserve_case": True,
            "dry_run": False,
        },
    )
    assert r_rep.status_code == 200
    assert r_rep.json()["total_matches"] == 4

    with db_session(isolated_db) as conn:
        ch1_tr = conn.execute(
            "SELECT translated_text FROM chapters WHERE volume_id = ? AND chapter_index = 1",
            (v_id,),
        ).fetchone()["translated_text"]
    assert "hắn bước vào." in ch1_tr
    assert "Hắn mỉm cười, còn HẮN ấy đứng yên." in ch1_tr
    assert "nhanh nhẹn." in ch1_tr  # whole_word preserved "nhanh"!


def test_unified_ai_logs_categories_and_clear(isolated_db: Path) -> None:
    client = TestClient(create_app())

    def _fast_worker(cb):
        cb(1, 2, "Đang xử lý đợt 1/2")
        return {"ok": True}

    background_job_manager.submit_background(
        job_type="glossary_translate",
        series_id=1,
        volume_id=None,
        title="Dịch thuật ngữ",
        worker_fn=_fast_worker,
        initial_total=2,
        initial_message="Khởi chạy dịch thuật ngữ",
    )
    background_job_manager.submit_background(
        job_type="continuity_map",
        series_id=1,
        volume_id=10,
        title="Phân tích từng chương",
        worker_fn=_fast_worker,
        initial_total=2,
        initial_message="Khởi chạy phân tích MAP",
    )
    time.sleep(0.15)

    all_logs = client.get("/api/jobs/logs?category=all").json()
    assert all_logs["total"] >= 4

    gl_logs = client.get("/api/jobs/logs?category=glossary").json()
    assert gl_logs["total"] >= 2
    assert all(e["category"] == "glossary" for e in gl_logs["logs"])

    cont_logs = client.get("/api/jobs/logs?category=continuity").json()
    assert cont_logs["total"] >= 2
    assert all(e["category"] == "continuity" for e in cont_logs["logs"])

    # Clear only glossary logs -> continuity logs remain
    cl = client.post("/api/jobs/clear-logs?category=glossary").json()
    assert cl["ok"] is True
    assert cl["cleared"] >= 2
    assert client.get("/api/jobs/logs?category=glossary").json()["total"] == 0
    assert client.get("/api/jobs/logs?category=continuity").json()["total"] >= 2
