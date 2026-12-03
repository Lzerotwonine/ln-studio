"""Batch L backend tests: chapter range bounds validation, clear-logs persistence, and 3-part prompt + preset update."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.main import create_app
from app.services.translator_service import TranslationJobManager, translation_job_manager


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_file = tmp_path / "batch_l_test.db"
    init_db(db_file)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    return db_file


def test_start_job_validates_chapter_range_bounds(isolated_db: Path) -> None:
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Test', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        for idx in range(1, 6):
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, ?, ?, 'Raw text')",
                (v_id, idx, f"Chương {idx}"),
            )

    mgr = TranslationJobManager()
    with pytest.raises(ValueError, match="phạm vi hợp lệ"):
        mgr.start_job(v_id, start_chapter=0, end_chapter=3, db_path=isolated_db)

    with pytest.raises(ValueError, match="phạm vi hợp lệ"):
        mgr.start_job(v_id, start_chapter=1, end_chapter=99, db_path=isolated_db)

    with pytest.raises(ValueError, match="không thể lớn hơn"):
        mgr.start_job(v_id, start_chapter=4, end_chapter=2, db_path=isolated_db)


def test_clear_logs_endpoint_clears_backend_buffer(isolated_db: Path) -> None:
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LogTest', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 1, 'C1', 'Raw')",
            (v_id,),
        )

    job = translation_job_manager._get_or_create_job(v_id)
    translation_job_manager._emit_log(job, "info", "Old log entry 1")
    translation_job_manager._emit_log(job, "success", "Old log entry 2")

    app = create_app()
    client = TestClient(app)

    st_before = client.get(f"/api/volumes/{v_id}/translate/status")
    assert st_before.status_code == 200
    assert len(st_before.json()["recent_logs"]) >= 2

    res = client.post(f"/api/volumes/{v_id}/translate/clear-logs")
    assert res.status_code == 200
    assert res.json()["cleared"] is True
    assert res.json()["cleared_count"] >= 2

    st_after = client.get(f"/api/volumes/{v_id}/translate/status")
    assert st_after.status_code == 200
    assert st_after.json()["recent_logs"] == []


def test_series_and_preset_three_part_prompt_persistence(isolated_db: Path) -> None:
    app = create_app()
    client = TestClient(app)

    s_res = client.post(
        "/api/series",
        json={"title": "LMS", "source_lang": "ko", "translation_mode": "hybrid"},
    )
    assert s_res.status_code == 201
    series_id = s_res.json()["id"]

    p_res = client.post(
        "/api/presets",
        json={
            "name": "LMS Gamer",
            "source_lang": "ko",
            "mode": "hybrid",
            "role_prompt": "Old Role",
            "task_prompt": "Old Task",
            "style_prompt": "Old Style",
            "content": "[VAI TRÒ]\nOld Role\n\n[NHIỆM VỤ]\nOld Task\n\n[VĂN PHONG]\nOld Style",
        },
    )
    assert p_res.status_code == 201
    preset_id = p_res.json()["id"]

    # Update BOTH series and preset (as TranslateTab now does on Save)
    u_s = client.put(
        f"/api/series/{series_id}",
        json={
            "translation_mode": "hybrid",
            "role_prompt": "New Role LMS",
            "task_prompt": "New Task LMS",
            "style_prompt": "New Style LMS",
        },
    )
    assert u_s.status_code == 200
    assert u_s.json()["role_prompt"] == "New Role LMS"

    u_p = client.put(
        f"/api/presets/{preset_id}",
        json={
            "role_prompt": "New Role LMS",
            "task_prompt": "New Task LMS",
            "style_prompt": "New Style LMS",
            "content": "[VAI TRÒ]\nNew Role LMS\n\n[NHIỆM VỤ]\nNew Task LMS\n\n[VĂN PHONG]\nNew Style LMS",
        },
    )
    assert u_p.status_code == 200
    assert u_p.json()["role_prompt"] == "New Role LMS"

    # Re-fetch both to confirm persistence across F5 / tab switches
    fetched_s = client.get(f"/api/series/{series_id}").json()
    fetched_presets = client.get("/api/presets").json()
    matched_p = next(p for p in fetched_presets if p["id"] == preset_id)
    assert fetched_s["role_prompt"] == "New Role LMS"
    assert fetched_s["task_prompt"] == "New Task LMS"
    assert fetched_s["style_prompt"] == "New Style LMS"
    assert matched_p["role_prompt"] == "New Role LMS"
    assert matched_p["style_prompt"] == "New Style LMS"
