"""Batch F backend tests:
1. 3-part structured prompts (role_prompt, task_prompt, style_prompt) for series & presets + auto-composition.
2. Soft stop (force=False) vs Hard stop (force=True) in TranslationJobManager & /translate/stop.
3. New Model catalog (no retired 2.5 / preview models) + gentle legacy DB migration.
4. Aggregate statistics on GET /api/series and GET /api/series/{id}/volumes.
"""
from __future__ import annotations

import json
import sqlite3
import sys
import threading
import time
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient

from app.core import database
from app.main import app
from app.services import translator_service


def _setup_isolated_db(monkeypatch, tmp_path: Path) -> Path:
    db_file = tmp_path / "batch_f_test.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    database.init_db(db_file)
    return db_file


def test_structured_three_part_prompts_series_and_presets(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    # Default presets seeded with 3-part fields
    res = client.get("/api/presets")
    assert res.status_code == 200
    presets = res.json()
    assert len(presets) >= 4
    for p in presets:
        assert p["role_prompt"].strip() != ""
        assert p["task_prompt"].strip() != ""
        assert p["style_prompt"].strip() != ""
        assert "[VAI TRÒ]" in p["content"]
        assert "[NHIỆM VỤ]" in p["content"]
        assert "[VĂN PHONG]" in p["content"]

    # Create a custom preset with 3 parts (content omitted -> auto-composed)
    res_p = client.post(
        "/api/presets",
        json={
            "name": "Mẫu Hàn Quốc Hiện Đại",
            "source_lang": "ko",
            "mode": "hybrid",
            "role_prompt": "Dịch giả tiểu thuyết mạng Hàn Quốc giàu kinh nghiệm.",
            "task_prompt": "Dịch trọn vẹn tình tiết và bảng trạng thái hệ thống.",
            "style_prompt": "Nhịp nhanh, đối thoại tự nhiên, không Hán-Việt hóa thừa.",
        },
    )
    assert res_p.status_code == 201, res_p.text
    created_preset = res_p.json()
    assert created_preset["role_prompt"].startswith("Dịch giả tiểu thuyết mạng")
    assert "[VAI TRÒ]" in created_preset["content"]
    assert "[VĂN PHONG]" in created_preset["content"]

    # Create series with 3-part prompt -> auto-composed system_prompt
    res_s = client.post(
        "/api/series",
        json={
            "title": "Hầm Ngục Đêm Đông",
            "source_lang": "ko",
            "translation_mode": "hybrid",
            "role_prompt": "Biên dịch viên webnovel Hàn Quốc.",
            "task_prompt": "Giữ nguyên kỹ năng trong khung [ ] và xưng hô chuẩn.",
            "style_prompt": "Văn phong gọn gàng, giàu kịch tính.",
        },
    )
    assert res_s.status_code == 201, res_s.text
    series = res_s.json()
    assert series["role_prompt"] == "Biên dịch viên webnovel Hàn Quốc."
    assert "[VAI TRÒ]\nBiên dịch viên webnovel Hàn Quốc." in series["system_prompt"]
    assert "[VĂN PHONG]\nVăn phong gọn gàng, giàu kịch tính." in series["system_prompt"]

    # Update only style_prompt -> recomposes system_prompt preserving role & task
    res_upd = client.put(
        f"/api/series/{series['id']}",
        json={"style_prompt": "Văn phong sắc sảo, đậm chất hành động."},
    )
    assert res_upd.status_code == 200
    updated = res_upd.json()
    assert updated["role_prompt"] == "Biên dịch viên webnovel Hàn Quốc."
    assert updated["style_prompt"] == "Văn phong sắc sảo, đậm chất hành động."
    assert "Văn phong sắc sảo" in updated["system_prompt"]
    assert "Biên dịch viên webnovel Hàn Quốc." in updated["system_prompt"]


def test_new_model_catalog_and_legacy_migration(monkeypatch, tmp_path):
    db_file = _setup_isolated_db(monkeypatch, tmp_path)

    # Fresh DB must not contain any retired 2.5 or preview model IDs
    retired = set(database.RETIRED_MODEL_MIGRATION_MAP.keys())
    assert not (set(database.DEFAULT_MODELS) & retired)
    for cfg in database.DEFAULT_TASK_MODELS.values():
        assert cfg["primary"] not in retired
        assert not (set(cfg["fallbacks"]) & retired)

    # Simulate an old DB with retired models + a custom user model
    conn = sqlite3.connect(str(db_file))
    old_priority = ["gemini-2.5-pro", "gemini-2.5-flash", "my-custom-gemini-x"]
    old_tasks = {
        "translate_main": {
            "primary": "gemini-2.5-pro",
            "fallbacks": ["gemini-3.1-pro-preview", "my-custom-gemini-x"],
        },
        "glossary_translate": {
            "primary": "gemini-2.5-flash-lite",
            "fallbacks": ["gemini-3-flash-preview"],
        },
    }
    conn.execute(
        "UPDATE app_settings SET value = ? WHERE key = 'model_priority'",
        (json.dumps(old_priority),),
    )
    conn.execute(
        "UPDATE app_settings SET value = ? WHERE key = 'task_models'",
        (json.dumps(old_tasks),),
    )
    conn.commit()
    conn.close()

    # Re-run init_db() -> gentle migration upgrades retired IDs & preserves custom model
    database.init_db(db_file)
    client = TestClient(app)
    m_res = client.get("/api/settings/models").json()
    assert "gemini-2.5-pro" not in m_res["models"]
    assert "gemini-2.5-flash" not in m_res["models"]
    assert "gemini-3.8-flash" in m_res["models"]
    assert "my-custom-gemini-x" in m_res["models"]

    t_res = client.get("/api/settings/task-models").json()
    tm = t_res["tasks"]["translate_main"]
    assert tm["primary"] == "gemini-3.8-flash"
    assert "gemini-3.1-pro-preview" not in tm["fallbacks"]
    assert "my-custom-gemini-x" in tm["fallbacks"]
    gt = t_res["tasks"]["glossary_translate"]
    assert gt["primary"] == "gemini-3.5-flash-lite"
    assert "gemini-3-flash" in gt["fallbacks"]


def test_series_and_volume_aggregate_statistics(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    s = client.post(
        "/api/series",
        json={"title": "Thống Kê Series", "source_lang": "ja", "translation_mode": "ln_vn"},
    ).json()
    v1 = client.post(
        f"/api/series/{s['id']}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()
    v2 = client.post(
        f"/api/series/{s['id']}/volumes",
        json={"volume_number": 2, "title": "Tập 2"},
    ).json()

    # Insert chapters (2 completed in v1, 1 pending in v1, 1 pending in v2)
    with database.db_session() as conn:
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status) VALUES (?, 1, 'C1', 'a', 'b', 'completed')",
            (v1["id"],),
        )
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status) VALUES (?, 2, 'C2', 'a', 'b', 'completed')",
            (v1["id"],),
        )
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text, status) VALUES (?, 3, 'C3', 'a', 'pending')",
            (v1["id"],),
        )
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text, status) VALUES (?, 1, 'C1', 'a', 'pending')",
            (v2["id"],),
        )
        # Glossary: 2 approved, 1 new; 2 linked to v1
        c1 = conn.execute(
            "INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, status, first_seen_vol, total_freq) VALUES (?, 'A', 'a', 'A', 'approved', 1, 5)",
            (s["id"],),
        ).lastrowid
        c2 = conn.execute(
            "INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, status, first_seen_vol, total_freq) VALUES (?, 'B', 'b', 'B', 'approved', 1, 3)",
            (s["id"],),
        ).lastrowid
        conn.execute(
            "INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, status, first_seen_vol, total_freq) VALUES (?, 'C', 'c', '', 'new', 2, 1)",
            (s["id"],),
        )
        conn.execute(
            "INSERT INTO volume_glossary_freq (volume_id, term_id, freq) VALUES (?, ?, 5), (?, ?, 3)",
            (v1["id"], c1, v1["id"], c2),
        )
        # Characters + 1 pending relationship
        ch1 = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, 'Hero', 'Hero')",
            (s["id"],),
        ).lastrowid
        ch2 = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, 'Mage', 'Mage')",
            (s["id"],),
        ).lastrowid
        conn.execute(
            "INSERT INTO relationships (series_id, source_char_id, target_char_id, pair_pronoun, needs_review) VALUES (?, ?, ?, 'Tôi-Cậu', 1)",
            (s["id"], ch1, ch2),
        )

    series_list = client.get("/api/series").json()
    item = next(x for x in series_list if x["id"] == s["id"])
    assert item["volume_count"] == 2
    assert item["total_chapters"] == 4
    assert item["completed_chapters"] == 2
    assert item["approved_glossary_count"] == 2
    assert item["pending_relationships_count"] == 1

    vols = client.get(f"/api/series/{s['id']}/volumes").json()
    vol1 = next(x for x in vols if x["id"] == v1["id"])
    vol2 = next(x for x in vols if x["id"] == v2["id"])
    assert vol1["total_chapters"] == 3
    assert vol1["completed_chapters"] == 2
    assert vol1["glossary_count"] == 2
    assert vol2["total_chapters"] == 1
    assert vol2["completed_chapters"] == 0
    assert vol2["glossary_count"] == 0


def test_soft_stop_vs_hard_stop_translation_job(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    s = client.post(
        "/api/series",
        json={"title": "Stop Test", "source_lang": "ja", "translation_mode": "freeform"},
    ).json()
    v = client.post(
        f"/api/series/{s['id']}/volumes",
        json={"volume_number": 1, "title": "Vol 1"},
    ).json()
    with database.db_session() as conn:
        for idx in (1, 2):
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, raw_text, status) VALUES (?, ?, ?, ?, 'pending')",
                (v["id"], idx, f"Ch {idx}", f"Raw text chapter {idx}"),
            )

    started_evt = threading.Event()
    release_evt = threading.Event()
    seen_cancel_flags: list[bool] = []

    def fake_translate_single_chapter(
        chapter_id: int,
        *args,
        cancel_event: threading.Event | None = None,
        **kwargs,
    ):
        started_evt.set()
        release_evt.wait(timeout=2.0)
        cancelled = bool(cancel_event and cancel_event.is_set())
        seen_cancel_flags.append(cancelled)
        if cancelled:
            with database.db_session() as conn:
                conn.execute(
                    "UPDATE chapters SET status = 'pending' WHERE id = ?",
                    (chapter_id,),
                )
            return {
                "chapter_id": chapter_id,
                "chapter_index": 1,
                "status": "cancelled",
                "used_slot": None,
                "char_ratio": 0.0,
                "retried_with_fiction_context": False,
                "error_message": None,
            }
        with database.db_session() as conn:
            conn.execute(
                "UPDATE chapters SET translated_text = 'OK', status = 'completed' WHERE id = ?",
                (chapter_id,),
            )
        return {
            "chapter_id": chapter_id,
            "chapter_index": 1,
            "status": "completed",
            "used_slot": "KEY1|gemini-3.8-flash",
            "char_ratio": 1.0,
            "retried_with_fiction_context": False,
            "error_message": None,
        }

    monkeypatch.setattr(
        translator_service, "translate_single_chapter", fake_translate_single_chapter
    )

    # 1. Test HARD STOP (force=True): cancels active chapter immediately and does not save it
    res_start = client.post(
        f"/api/volumes/{v['id']}/translate/start",
        json={"start_chapter": 1, "end_chapter": 2, "mode": "freeform"},
    )
    assert res_start.status_code == 200
    assert started_evt.wait(timeout=2.0)

    res_hard = client.post(
        f"/api/volumes/{v['id']}/translate/stop",
        json={"force": True},
    )
    assert res_hard.status_code == 200
    assert res_hard.json()["job_state"] == "stopped"
    release_evt.set()
    time.sleep(0.25)

    assert seen_cancel_flags == [True]
    status_after_hard = client.get(f"/api/volumes/{v['id']}/translate/status").json()
    assert status_after_hard["counts"]["completed"] == 0

    # 2. Test SOFT STOP (force=False): completes current chapter 1, then stops before chapter 2
    started_evt.clear()
    release_evt.clear()
    seen_cancel_flags.clear()

    res_start2 = client.post(
        f"/api/volumes/{v['id']}/translate/start",
        json={"start_chapter": 1, "end_chapter": 2, "mode": "freeform"},
    )
    assert res_start2.status_code == 200
    assert started_evt.wait(timeout=2.0)

    res_soft = client.post(
        f"/api/volumes/{v['id']}/translate/stop",
        json={"force": False},
    )
    assert res_soft.status_code == 200
    assert res_soft.json()["job_state"] == "stopping"
    release_evt.set()
    time.sleep(0.3)

    assert seen_cancel_flags == [False]
    status_after_soft = client.get(f"/api/volumes/{v['id']}/translate/status").json()
    assert status_after_soft["job_state"] == "stopped"
    assert status_after_soft["counts"]["completed"] == 1
    assert status_after_soft["counts"]["pending"] == 1
