"""Tests for Batch P: SQLite composite indexes, ai_canonical_name migration & inline canonical_name edit."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient

from app.core.database import init_db
from app.main import app


def test_batch_p_composite_indexes_created(tmp_path: Path, monkeypatch) -> None:
    db_file = tmp_path / "batch_p_idx.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)

    conn = sqlite3.connect(str(db_file))
    try:
        idx_names = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'index'"
            ).fetchall()
        }
    finally:
        conn.close()

    expected = {
        "idx_glossary_terms_series_status",
        "idx_volume_glossary_freq_vol_term",
        "idx_chapters_volume_index",
        "idx_relationships_series_valid_vol",
    }
    assert expected.issubset(idx_names)


def test_batch_p_ai_canonical_name_edit_conflict_and_restore(
    tmp_path: Path, monkeypatch
) -> None:
    db_file = tmp_path / "batch_p_char.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)

    client = TestClient(app)

    s_res = client.post(
        "/api/series",
        json={"title": "Test Batch P", "source_lang": "ko", "translation_mode": "hybrid"},
    )
    assert s_res.status_code == 201
    series_id = s_res.json()["id"]

    v_res = client.post(
        f"/api/series/{series_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    )
    assert v_res.status_code == 201
    vol_id = v_res.json()["id"]

    # Create two characters
    c1 = client.post(
        f"/api/series/{series_id}/characters",
        json={
            "canonical_name": "위드",
            "display_name": "Weed",
            "volume_id": vol_id,
            "appearance": "ACTUAL",
        },
    )
    assert c1.status_code == 201
    c1_data = c1.json()
    assert c1_data["ai_canonical_name"] == "위드"
    assert c1_data["ai_display_name"] == "Weed"

    c2 = client.post(
        f"/api/series/{series_id}/characters",
        json={
            "canonical_name": "서윤",
            "display_name": "Seoyoon",
            "volume_id": vol_id,
            "appearance": "ACTUAL",
        },
    )
    assert c2.status_code == 201

    # Edit both canonical_name and display_name inline
    upd = client.patch(
        f"/api/characters/{c1_data['id']}",
        json={"canonical_name": "이현", "display_name": "Lee Hyun"},
    )
    assert upd.status_code == 200
    upd_data = upd.json()
    assert upd_data["canonical_name"] == "이현"
    assert upd_data["display_name"] == "Lee Hyun"
    assert upd_data["ai_canonical_name"] == "위드"
    assert upd_data["ai_display_name"] == "Weed"

    # Duplicate canonical_name in same series -> 409 Conflict
    dup = client.patch(
        f"/api/characters/{c1_data['id']}",
        json={"canonical_name": "서윤"},
    )
    assert dup.status_code == 409
    assert "서윤" in dup.json()["detail"]

    # Restore both names from ai_canonical_name & ai_display_name
    restored = client.patch(
        f"/api/characters/{c1_data['id']}",
        json={
            "canonical_name": upd_data["ai_canonical_name"],
            "display_name": upd_data["ai_display_name"],
        },
    )
    assert restored.status_code == 200
    assert restored.json()["canonical_name"] == "위드"
    assert restored.json()["display_name"] == "Weed"

    # Verify list endpoint also returns ai_canonical_name
    listed = client.get(f"/api/volumes/{vol_id}/characters")
    assert listed.status_code == 200
    by_id = {row["id"]: row for row in listed.json()}
    assert by_id[c1_data["id"]]["ai_canonical_name"] == "위드"
