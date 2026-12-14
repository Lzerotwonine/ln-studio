"""Batch R backend tests:
1. Strict volume-order filtering for characters and relationships (no future-volume leakage,
   future evolution proposals hidden on earlier volumes).
2. Idempotent migration repairing legacy valid_from_vol=1 on relationships whose characters
   first appeared in Vol 2/3 (preserving locked pairs), plus exact valid_from_vol on REDUCE.
3. Single-chapter retranslate routed through TranslationJobManager (background=true) with
   AI log streaming, pause/stop support, and default temperature=0.30.
4. Bulk quote transformation endpoint POST /api/proofread/transform-quotes for volume & series.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.main import create_app
from app.services.continuity_service import run_reduce_and_merge
from app.services.translator_service import translation_job_manager


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_file = tmp_path / "batch_r_test.db"
    init_db(db_file)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    return db_file


def _seed_three_volumes(db_file: Path) -> tuple[int, dict[int, int]]:
    with db_session(db_file) as conn:
        cur = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS Test', 'ko', 'hybrid')"
        )
        sid = int(cur.lastrowid)
        vol_ids: dict[int, int] = {}
        for vn in (1, 2, 3):
            vcur = conn.execute(
                "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, ?, ?)",
                (sid, vn, f"Tập {vn}"),
            )
            vol_ids[vn] = int(vcur.lastrowid)
    return sid, vol_ids


def test_volume_chronological_filter_and_valid_from_vol_repair_migration(
    isolated_db: Path,
) -> None:
    sid, vol_ids = _seed_three_volumes(isolated_db)

    with db_session(isolated_db) as conn:
        c1 = int(
            conn.execute(
                """
                INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol)
                VALUES (?, '위드', 'Weed', 1)
                """,
                (sid,),
            ).lastrowid
        )
        c2 = int(
            conn.execute(
                """
                INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol)
                VALUES (?, '서윤', 'Seoyoon', 2)
                """,
                (sid,),
            ).lastrowid
        )
        c3 = int(
            conn.execute(
                """
                INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol)
                VALUES (?, '그란', 'Gran', 3)
                """,
                (sid,),
            ).lastrowid
        )
        c4 = int(
            conn.execute(
                """
                INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol)
                VALUES (?, '로뮤나', 'Romyuna', 1)
                """,
                (sid,),
            ).lastrowid
        )

        # Simulate legacy Đợt N migration bug: all relationships got valid_from_vol=1, including Vol 2 & Vol 3 chars
        conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id, valid_from_vol,
                pair_pronoun, is_locked, needs_review, last_updated_vol,
                proposed_pair, proposed_rtas, proposed_reason, proposed_vol
            )
            VALUES (?, ?, ?, 1, 'Tôi-Cô', 1, 0, 1, 'Anh-Em', 4.5, 'Thân thiết ở Tập 3', 3)
            """,
            (sid, c1, c4),
        )
        conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id, valid_from_vol,
                pair_pronoun, is_locked, needs_review, last_updated_vol
            )
            VALUES (?, ?, ?, 1, 'Tôi-Cô', 1, 0, 2)
            """,
            (sid, c1, c2),
        )
        conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id, valid_from_vol,
                pair_pronoun, is_locked, needs_review, last_updated_vol
            )
            VALUES (?, ?, ?, 1, 'Tôi-Ông', 1, 0, 3)
            """,
            (sid, c1, c3),
        )

    # Re-run init_db() to execute idempotent Batch R repair migration
    init_db(isolated_db)

    with db_session(isolated_db) as conn:
        repaired = {
            (int(r["source_char_id"]), int(r["target_char_id"])): (
                int(r["valid_from_vol"]),
                int(r["is_locked"]),
                str(r["pair_pronoun"]),
            )
            for r in conn.execute(
                "SELECT source_char_id, target_char_id, valid_from_vol, is_locked, pair_pronoun FROM relationships WHERE series_id = ?",
                (sid,),
            ).fetchall()
        }

    assert repaired[(c1, c4)] == (1, 1, "Tôi-Cô")
    assert repaired[(c1, c2)] == (2, 1, "Tôi-Cô")
    assert repaired[(c1, c3)] == (3, 1, "Tôi-Ông")

    # Verify REST APIs never leak future volumes into Vol 1 / Vol 2
    client = TestClient(create_app())

    v1_chars = client.get(f"/api/volumes/{vol_ids[1]}/characters").json()
    assert {c["display_name"] for c in v1_chars} == {"Weed", "Romyuna"}

    v2_chars = client.get(f"/api/volumes/{vol_ids[2]}/characters").json()
    assert {c["display_name"] for c in v2_chars} == {"Weed", "Romyuna", "Seoyoon"}

    v3_chars = client.get(f"/api/volumes/{vol_ids[3]}/characters").json()
    assert {c["display_name"] for c in v3_chars} == {"Weed", "Romyuna", "Seoyoon", "Gran"}

    v1_rels = client.get(f"/api/series/{sid}/relationships", params={"volume_number": 1}).json()
    assert len(v1_rels) == 1
    assert v1_rels[0]["target_name"] == "Romyuna"
    assert v1_rels[0]["valid_from_vol"] == 1
    # Proposal from Vol 3 MUST NOT leak into Vol 1 view!
    assert v1_rels[0]["proposed_vol"] is None
    assert v1_rels[0]["proposed_pair"] == ""

    v2_rels = client.get(f"/api/series/{sid}/relationships", params={"volume_number": 2}).json()
    assert {(r["target_name"], r["valid_from_vol"]) for r in v2_rels} == {
        ("Romyuna", 1),
        ("Seoyoon", 2),
    }

    v3_rels = client.get(f"/api/series/{sid}/relationships", params={"volume_number": 3}).json()
    assert {(r["target_name"], r["valid_from_vol"]) for r in v3_rels} == {
        ("Romyuna", 1),
        ("Seoyoon", 2),
        ("Gran", 3),
    }
    romyuna_v3 = next(r for r in v3_rels if r["target_name"] == "Romyuna")
    assert romyuna_v3["proposed_vol"] == 3
    assert romyuna_v3["proposed_pair"] == "Anh-Em"


def test_reduce_sets_exact_valid_from_vol_for_new_volume_relationships(
    isolated_db: Path,
) -> None:
    sid, vol_ids = _seed_three_volumes(isolated_db)
    summary_v3 = {
        "main_events": ["Weed gặp Gran tại Tập 3"],
        "characters_present": [
            {"name": "위드", "display_name": "Weed", "aliases": []},
            {"name": "그란", "display_name": "Gran", "aliases": []},
        ],
        "characters_mentioned": [],
        "dialogue_interactions": [
            {
                "speaker": "위드",
                "listener": "그란",
                "self_pronoun_raw": "저",
                "address_raw": "선생님",
                "suggested_pair_vi": "Tôi-Ông",
                "rtas_score": 3.2,
                "emotion_note": "Tôn trọng",
                "evidence_quote": "Xin chào ngài.",
            }
        ],
        "sub_arc_notes": "",
    }
    with db_session(isolated_db) as conn:
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, summary_json, status)
            VALUES (?, 1, 'Ch 1 Vol 3', '위드와 그란의 대화', ?, 'summarized')
            """,
            (vol_ids[3], json.dumps(summary_v3, ensure_ascii=False)),
        )

    run_reduce_and_merge(vol_ids[3], skip_ai_summary=True, db_path=isolated_db)

    with db_session(isolated_db) as conn:
        rows = conn.execute(
            "SELECT valid_from_vol, last_updated_vol FROM relationships WHERE series_id = ?",
            (sid,),
        ).fetchall()
    assert len(rows) == 2  # forward + auto-created reverse
    assert all(int(r["valid_from_vol"]) == 3 for r in rows)


def test_single_chapter_retranslate_background_uses_job_manager_and_default_temp_030(
    isolated_db: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sid, vol_ids = _seed_three_volumes(isolated_db)
    with db_session(isolated_db) as conn:
        ch_id = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
                VALUES (?, 1, 'Chương 1', '원문 테스트 내용입니다.', 'Bản dịch cũ.', 'completed')
                """,
                (vol_ids[1],),
            ).lastrowid
        )

    observed_temps: list[float] = []

    def _fake_translate_single(chapter_id: int, options, **_kwargs):
        observed_temps.append(options.temperature)
        time.sleep(0.05)
        return {
            "chapter_id": chapter_id,
            "chapter_index": 1,
            "status": "completed",
            "char_ratio": 1.15,
            "translated_chars": 24,
            "used_slot": "TEST|gemini-flash",
            "error_message": None,
        }

    monkeypatch.setattr(
        "app.services.translator_service.translate_single_chapter",
        _fake_translate_single,
    )

    client = TestClient(create_app())
    resp = client.post(
        f"/api/chapters/{ch_id}/retranslate",
        params={"background": "true"},
        json={},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["volume_id"] == vol_ids[1]
    assert data["total_targets"] == 1

    # Wait briefly for background single-chapter job to finish
    deadline = time.time() + 5.0
    final_status = data
    while time.time() < deadline:
        st_resp = client.get(f"/api/volumes/{vol_ids[1]}/translate/status")
        assert st_resp.status_code == 200
        final_status = st_resp.json()
        if final_status["job_state"] in ("completed", "error", "stopped"):
            break
        time.sleep(0.05)

    assert final_status["job_state"] == "completed"
    assert observed_temps == [pytest.approx(0.3, abs=1e-4)]

    # Verify stop endpoint works cleanly even after/during job lifecycle
    stop_resp = client.post(
        f"/api/volumes/{vol_ids[1]}/translate/stop", json={"force": False}
    )
    assert stop_resp.status_code == 200

    # Verify logs flowed into centralized AI logs
    logs_resp = client.get(
        "/api/jobs/logs", params={"category": "translate", "volume_id": vol_ids[1]}
    )
    assert logs_resp.status_code == 200
    assert logs_resp.json()["total"] >= 1

    # Ensure no dangling thread in shared singleton
    job = translation_job_manager._jobs.get(vol_ids[1])
    if job and job.thread:
        job.thread.join(timeout=2.0)


def test_bulk_quote_transform_volume_and_series(isolated_db: Path) -> None:
    sid, vol_ids = _seed_three_volumes(isolated_db)
    with db_session(isolated_db) as conn:
        ch1 = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
                VALUES (?, 1, 'Ch 1', 'raw 1', ?, 'completed')
                """,
                (vol_ids[1], '"Xin chào!" anh nói. I don\'t know.'),
            ).lastrowid
        )
        ch2 = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
                VALUES (?, 2, 'Ch 2', 'raw 2', '「Tạm biệt」 và "hẹn gặp lại".', 'completed')
                """,
                (vol_ids[1],),
            ).lastrowid
        )
        ch3 = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
                VALUES (?, 1, 'Vol 2 Ch 1', 'raw 3', '"Tập hai bắt đầu."', 'completed')
                """,
                (vol_ids[2],),
            ).lastrowid
        )

    client = TestClient(create_app())

    # 1. Volume scope: double_to_curly should update Vol 1 only, leaving Vol 2 untouched
    r_vol = client.post(
        "/api/proofread/transform-quotes",
        json={"scope": "volume", "volume_id": vol_ids[1], "kind": "double_to_curly"},
    )
    assert r_vol.status_code == 200, r_vol.text
    d_vol = r_vol.json()
    assert d_vol["chapters_scanned"] == 2
    assert d_vol["chapters_modified"] == 2
    assert d_vol["replacements_count"] == 4

    with db_session(isolated_db) as conn:
        t1 = conn.execute("SELECT translated_text FROM chapters WHERE id = ?", (ch1,)).fetchone()["translated_text"]
        t2 = conn.execute("SELECT translated_text FROM chapters WHERE id = ?", (ch2,)).fetchone()["translated_text"]
        t3 = conn.execute("SELECT translated_text FROM chapters WHERE id = ?", (ch3,)).fetchone()["translated_text"]
    assert t1 == "“Xin chào!” anh nói. I don't know."
    assert t2 == "「Tạm biệt」 và “hẹn gặp lại”."
    assert t3 == '"Tập hai bắt đầu."'  # untouched

    # 2. Series scope: double_to_curly now updates Vol 2 Ch 1 too
    r_ser = client.post(
        "/api/proofread/transform-quotes",
        json={"scope": "series", "series_id": sid, "kind": "double_to_curly"},
    )
    assert r_ser.status_code == 200, r_ser.text
    d_ser = r_ser.json()
    assert d_ser["chapters_scanned"] == 3
    assert d_ser["chapters_modified"] == 1
    assert d_ser["replacements_count"] == 2

    # 3. Single-quote curly conversion preserves English contraction "don't"
    r_sq = client.post(
        "/api/proofread/transform-quotes",
        json={"scope": "volume", "volume_id": vol_ids[1], "kind": "single_to_curly"},
    )
    assert r_sq.status_code == 200
    assert r_sq.json()["chapters_modified"] == 0  # don't must NOT be mangled!
