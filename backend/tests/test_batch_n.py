"""Batch N backend tests:
1. Resume MAP phase after mid-run interruption (preserves completed chapters & skips cached).
2. Character first_seen_vol tracking, legacy backfill migration, and volume-new-first ordering.
3. Relationship evolution by volume (valid_from_vol), shift proposals on locked pairs,
   resolve-proposal actions (apply_from_vol, update_all, keep_old), and volume-scoped resolution
   in GET /relationships?volume_number=N, XML, and build_relevant_context.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.main import create_app
from app.services.continuity_service import (
    build_relevant_context,
    render_continuity_xml,
    run_map_phase,
    run_reduce_and_merge,
)
from app.core.gemini_pool import NoAvailableSlotsError


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_file = tmp_path / "batch_n_test.db"
    init_db(db_file)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    return db_file


class _FailOnceMapPool:
    """Fake GeminiPool that fails on a designated chapter on first attempt, then succeeds."""

    def __init__(self, fail_on_call: int | None = None) -> None:
        self.fail_on_call = fail_on_call
        self.calls: list[str] = []

    def generate_content(self, prompt: str, **_kwargs):
        self.calls.append(prompt)
        if self.fail_on_call is not None and len(self.calls) == self.fail_on_call:
            raise NoAvailableSlotsError("Hết hạn mức API tạm thời.")
        payload = {
            "main_events": [f"Sự kiện gọi #{len(self.calls)}"],
            "characters_present": [{"name": "이현", "display_name": "Lee Hyun", "aliases": ["Weed"]}],
            "characters_mentioned": [],
            "dialogue_interactions": [],
            "sub_arc_notes": "Ghi chú nhánh.",
        }
        return SimpleNamespace(text=json.dumps(payload, ensure_ascii=False), slot_id="FAKE|map")


class _ReduceFakePool:
    """Fake GeminiPool returning deterministic REDUCE relationship_scores."""

    def __init__(self, relationship_scores: list[dict]) -> None:
        self.relationship_scores = relationship_scores

    def generate_content(self, prompt: str, *, task_type: str = "", **_kwargs):
        payload = {
            "volume_summary": "Tóm tắt tập kiểm thử.",
            "character_profiles": [
                {
                    "canonical_name": "이현",
                    "archetype": "HERO",
                    "default_pair": "Tôi-Cậu",
                    "rtas_baseline": 3.5,
                },
                {
                    "canonical_name": "서윤",
                    "archetype": "NORMAL",
                    "default_pair": "Em-Anh",
                    "rtas_baseline": 4.2,
                },
            ],
            "character_states": [
                {
                    "canonical_name": "이현",
                    "subarc": "Bắc Lục Địa",
                    "current_state": "Thân thiết hơn",
                    "notes": "",
                }
            ],
            "relationship_scores": self.relationship_scores,
        }
        return SimpleNamespace(
            text=json.dumps(payload, ensure_ascii=False),
            slot_id=f"FAKE|{task_type}",
        )


def test_map_phase_resume_preserves_completed_chapters(isolated_db: Path) -> None:
    """When MAP fails on chapter 2 of 3, chapter 1 is saved and resuming skips chapter 1."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        for idx in (1, 2, 3):
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, ?, ?, ?)",
                (v_id, idx, f"Chương {idx}", f"Nội dung chương {idx}"),
            )

    pool_run1 = _FailOnceMapPool(fail_on_call=2)
    with pytest.raises(NoAvailableSlotsError, match="Đã lưu 1/3 chương"):
        run_map_phase(v_id, force_rerun=False, pool=pool_run1, db_path=isolated_db)

    # Chapter 1 must already be persisted in DB
    with db_session(isolated_db) as conn:
        summarized = conn.execute(
            "SELECT chapter_index FROM chapters WHERE volume_id = ? AND summary_json IS NOT NULL",
            (v_id,),
        ).fetchall()
    assert [int(r["chapter_index"]) for r in summarized] == [1]

    # Resume with force_rerun=False -> must skip ch 1 and only invoke AI for ch 2 & 3
    pool_run2 = _FailOnceMapPool(fail_on_call=None)
    result = run_map_phase(v_id, force_rerun=False, pool=pool_run2, db_path=isolated_db)
    assert result["skipped_cached"] == 1
    assert result["processed_chapters"] == 2
    assert len(pool_run2.calls) == 2
    assert "Chương 1" not in pool_run2.calls[0]
    assert "Chương 2" in pool_run2.calls[0]
    assert "Chương 3" in pool_run2.calls[1]


def test_character_first_seen_vol_ordering_and_backfill_migration(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Legacy DB migration backfills first_seen_vol, and Vol 2 character list puts Vol 2 newcomers first."""
    db_file = tmp_path / "legacy_batch_n.db"
    init_db(db_file)

    # Simulate legacy DB by stripping first_seen_vol back to NULL-like default and populating states across Vol 1 & 2
    with db_session(db_file) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v1 = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        v2 = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 2, 'Tập 2')",
            (s_id,),
        ).lastrowid
        c_old = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol) VALUES (?, '이현', 'Lee Hyun', 1)",
            (s_id,),
        ).lastrowid
        c_new = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol) VALUES (?, '마판', 'Mapan', 2)",
            (s_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO volume_character_states (volume_id, character_id, appearance) VALUES (?, ?, 'ACTUAL')",
            (v1, c_old),
        )
        conn.execute(
            "INSERT INTO volume_character_states (volume_id, character_id, appearance) VALUES (?, ?, 'ACTUAL')",
            (v2, c_old),
        )
        conn.execute(
            "INSERT INTO volume_character_states (volume_id, character_id, appearance) VALUES (?, ?, 'ACTUAL')",
            (v2, c_new),
        )

    # Also test fresh migration on a genuine legacy schema without first_seen_vol / valid_from_vol
    legacy_file = tmp_path / "raw_legacy.db"
    raw_conn = sqlite3.connect(legacy_file)
    raw_conn.executescript(
        """
        CREATE TABLE series (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, source_lang TEXT NOT NULL DEFAULT 'ja', translation_mode TEXT NOT NULL DEFAULT 'hybrid', glossary_mode TEXT NOT NULL DEFAULT 'hybrid', system_prompt TEXT DEFAULT '', updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE volumes (id INTEGER PRIMARY KEY AUTOINCREMENT, series_id INTEGER NOT NULL, volume_number INTEGER NOT NULL, title TEXT DEFAULT '', summary TEXT DEFAULT '', rtas_baseline REAL DEFAULT 3.5, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE characters (id INTEGER PRIMARY KEY AUTOINCREMENT, series_id INTEGER NOT NULL, canonical_name TEXT NOT NULL, display_name TEXT NOT NULL, ai_display_name TEXT DEFAULT '', aliases_json TEXT DEFAULT '[]', archetype TEXT DEFAULT 'NORMAL', default_pair TEXT DEFAULT 'Tôi-Cậu', rtas_baseline REAL DEFAULT 3.5, UNIQUE(series_id, canonical_name));
        CREATE TABLE volume_character_states (volume_id INTEGER NOT NULL, character_id INTEGER NOT NULL, appearance TEXT DEFAULT 'ACTUAL', subarc TEXT DEFAULT '', current_state TEXT DEFAULT '', notes TEXT DEFAULT '', PRIMARY KEY (volume_id, character_id));
        CREATE TABLE relationships (id INTEGER PRIMARY KEY AUTOINCREMENT, series_id INTEGER NOT NULL, source_char_id INTEGER NOT NULL, target_char_id INTEGER NOT NULL, pair_pronoun TEXT DEFAULT '', rtas_score REAL DEFAULT 3.5, notes TEXT DEFAULT '', evidence_quote TEXT DEFAULT '', needs_review INTEGER DEFAULT 1, is_locked INTEGER DEFAULT 0, last_updated_vol INTEGER DEFAULT 1, UNIQUE(series_id, source_char_id, target_char_id));
        INSERT INTO series (id, title, source_lang) VALUES (1, 'Legacy', 'ko');
        INSERT INTO volumes (id, series_id, volume_number, title) VALUES (10, 1, 1, 'V1'), (20, 1, 2, 'V2');
        INSERT INTO characters (id, series_id, canonical_name, display_name) VALUES (100, 1, 'A', 'Alpha'), (200, 1, 'B', 'Beta');
        INSERT INTO volume_character_states (volume_id, character_id, appearance) VALUES (10, 100, 'ACTUAL'), (20, 100, 'ACTUAL'), (20, 200, 'ACTUAL');
        INSERT INTO relationships (id, series_id, source_char_id, target_char_id, pair_pronoun, rtas_score, is_locked) VALUES (500, 1, 100, 200, 'Tôi-Cậu', 3.0, 1);
        """
    )
    raw_conn.commit()
    raw_conn.close()

    init_db(legacy_file)
    with db_session(legacy_file) as conn:
        c100 = conn.execute("SELECT first_seen_vol FROM characters WHERE id = 100").fetchone()
        c200 = conn.execute("SELECT first_seen_vol FROM characters WHERE id = 200").fetchone()
        rel = conn.execute("SELECT valid_from_vol, pair_pronoun, is_locked FROM relationships WHERE id = 500").fetchone()
    assert int(c100["first_seen_vol"]) == 1
    assert int(c200["first_seen_vol"]) == 2
    # Beta first appeared in Vol 2, so relationship (Alpha -> Beta) is repaired to valid_from_vol=2 (Batch R)
    assert int(rel["valid_from_vol"]) == 2
    assert str(rel["pair_pronoun"]) == "Tôi-Cậu"
    assert int(rel["is_locked"]) == 1

    # API test: GET /api/volumes/{v2}/characters returns Mapan (first_seen_vol=2) BEFORE Lee Hyun (first_seen_vol=1)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    client = TestClient(create_app())
    resp = client.get(f"/api/volumes/{v2}/characters")
    assert resp.status_code == 200
    chars = resp.json()
    assert [c["display_name"] for c in chars] == ["Mapan", "Lee Hyun"]
    assert [c["first_seen_vol"] for c in chars] == [2, 1]


def test_relationship_evolution_proposal_and_resolution_actions(isolated_db: Path) -> None:
    """Vol 1 locked 'Tôi-Cậu' (3.0) + Vol 3 REDUCE 'Anh-Em' (4.6) -> creates proposal without touching Vol 1;
    apply_from_vol creates Vol 3 milestone while Vol 1 still resolves 'Tôi-Cậu' everywhere."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v1 = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        v3 = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 3, 'Tập 3')",
            (s_id,),
        ).lastrowid
        c_weed = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol) VALUES (?, '이현', 'Lee Hyun', 1)",
            (s_id,),
        ).lastrowid
        c_seoyoon = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol) VALUES (?, '서윤', 'Seoyoon', 1)",
            (s_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO volume_character_states (volume_id, character_id, appearance) VALUES (?, ?, 'ACTUAL'), (?, ?, 'ACTUAL')",
            (v1, c_weed, v1, c_seoyoon),
        )
        rel_v1_id = conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id, valid_from_vol,
                pair_pronoun, rtas_score, notes, needs_review, is_locked, last_updated_vol
            )
            VALUES (?, ?, ?, 1, 'Tôi-Cậu', 3.0, 'Quen biết ban đầu', 0, 1, 1)
            """,
            (s_id, c_weed, c_seoyoon),
        ).lastrowid
        # Add another locked relationship for testing update_all and keep_old
        c_mapan = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name, first_seen_vol) VALUES (?, '마판', 'Mapan', 1)",
            (s_id,),
        ).lastrowid
        rel_update_all_id = conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id, valid_from_vol,
                pair_pronoun, rtas_score, notes, needs_review, is_locked, last_updated_vol,
                proposed_pair, proposed_rtas, proposed_reason, proposed_vol
            )
            VALUES (?, ?, ?, 1, 'Tôi-Ông', 2.8, 'Khách hàng', 1, 1, 1, 'Tôi-Anh', 4.0, 'Thân thiết hơn', 3)
            """,
            (s_id, c_weed, c_mapan),
        ).lastrowid
        rel_keep_old_id = conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id, valid_from_vol,
                pair_pronoun, rtas_score, notes, needs_review, is_locked, last_updated_vol,
                proposed_pair, proposed_rtas, proposed_reason, proposed_vol
            )
            VALUES (?, ?, ?, 1, 'Tôi-Ngài', 2.5, 'Kính trọng', 1, 1, 1, 'Mình-Cậu', 4.2, 'Đùa giỡn tạm thời', 3)
            """,
            (s_id, c_mapan, c_weed),
        ).lastrowid

        # Insert chapter summary in Vol 3 showing shifted interaction between 이현 and 서윤
        map_json = json.dumps(
            {
                "main_events": ["Cùng nhau đi săn ở phương Bắc."],
                "characters_actual": [
                    {"name": "이현", "display_name": "Lee Hyun", "aliases": []},
                    {"name": "서윤", "display_name": "Seoyoon", "aliases": []},
                ],
                "characters_mentioned": [],
                "dialogue_interactions": [
                    {
                        "speaker": "이현",
                        "listener": "서윤",
                        "self_pronoun_raw": "오빠",
                        "address_raw": "서윤아",
                        "suggested_pair_vi": "Anh-Em",
                        "emotion_note": "Trở nên thân thiết và tình cảm hơn nhiều",
                        "evidence_quote": "서윤아, 조심해.",
                        "rtas_score": 4.6,
                    }
                ],
            },
            ensure_ascii=False,
        )
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text, summary_json) VALUES (?, 1, 'C1', '이현과 서윤이 함께 걸었다.', ?)",
            (v3, map_json),
        )

    fake_pool = _ReduceFakePool(
        relationship_scores=[
            {
                "source": "이현",
                "target": "서윤",
                "pair_pronoun": "Anh-Em",
                "rtas_score": 4.6,
                "notes": "Đã nảy sinh tình cảm thân mật ở Tập 3",
            }
        ]
    )
    run_reduce_and_merge(v3, pool=fake_pool, db_path=isolated_db)

    # Check DB: Vol 1 row MUST still be locked 'Tôi-Cậu' (3.0), but with proposed_* populated!
    with db_session(isolated_db) as conn:
        old_row = conn.execute("SELECT * FROM relationships WHERE id = ?", (rel_v1_id,)).fetchone()
    assert str(old_row["pair_pronoun"]) == "Tôi-Cậu"
    assert float(old_row["rtas_score"]) == 3.0
    assert int(old_row["is_locked"]) == 1
    assert int(old_row["needs_review"]) == 1
    assert str(old_row["proposed_pair"]) == "Anh-Em"
    assert float(old_row["proposed_rtas"]) == 4.6
    assert int(old_row["proposed_vol"]) == 3

    client = TestClient(create_app())

    # 1. Resolve with apply_from_vol -> creates new milestone at valid_from_vol=3
    r_apply = client.post(
        f"/api/relationships/{rel_v1_id}/resolve-proposal",
        json={"action": "apply_from_vol", "is_locked": True},
    )
    assert r_apply.status_code == 200
    applied = r_apply.json()
    assert applied["valid_from_vol"] == 3
    assert applied["pair_pronoun"] == "Anh-Em"
    assert applied["rtas_score"] == 4.6
    assert applied["is_locked"] is True
    assert applied["proposed_vol"] is None

    # Verify volume-scoped GET /relationships?volume_number=1 vs volume_number=3
    rels_v1 = client.get(f"/api/series/{s_id}/relationships?volume_number=1").json()
    weed_to_seo_v1 = [r for r in rels_v1 if r["source_char_id"] == c_weed and r["target_char_id"] == c_seoyoon]
    assert len(weed_to_seo_v1) == 1
    assert weed_to_seo_v1[0]["pair_pronoun"] == "Tôi-Cậu"
    assert weed_to_seo_v1[0]["valid_from_vol"] == 1
    assert weed_to_seo_v1[0]["proposed_vol"] is None

    rels_v3 = client.get(f"/api/series/{s_id}/relationships?volume_number=3").json()
    weed_to_seo_v3 = [r for r in rels_v3 if r["source_char_id"] == c_weed and r["target_char_id"] == c_seoyoon]
    assert len(weed_to_seo_v3) == 1
    assert weed_to_seo_v3[0]["pair_pronoun"] == "Anh-Em"
    assert weed_to_seo_v3[0]["valid_from_vol"] == 3

    # Verify XML & build_relevant_context respect volume milestones!
    _, xml_v1 = render_continuity_xml(v1, db_path=isolated_db)
    _, xml_v3 = render_continuity_xml(v3, db_path=isolated_db)
    assert 'pair="Tôi-Cậu"' in xml_v1
    assert 'pair="Anh-Em"' not in xml_v1
    assert 'pair="Anh-Em"' in xml_v3

    ctx_v1 = build_relevant_context(v1, "이현과 서윤이 대화를 나눴다.", db_path=isolated_db)
    ctx_v3 = build_relevant_context(v3, "이현과 서윤이 대화를 나눴다.", db_path=isolated_db)
    v1_pairs = {(r["source_name"], r["target_name"]): r["pair_pronoun"] for r in ctx_v1["matched_relationships"]}
    v3_pairs = {(r["source_name"], r["target_name"]): r["pair_pronoun"] for r in ctx_v3["matched_relationships"]}
    assert v1_pairs[("Lee Hyun", "Seoyoon")] == "Tôi-Cậu"
    assert v3_pairs[("Lee Hyun", "Seoyoon")] == "Anh-Em"

    # 2. Resolve with update_all
    r_upd = client.post(
        f"/api/relationships/{rel_update_all_id}/resolve-proposal",
        json={"action": "update_all", "is_locked": True},
    )
    assert r_upd.status_code == 200
    upd_data = r_upd.json()
    assert upd_data["valid_from_vol"] == 1
    assert upd_data["pair_pronoun"] == "Tôi-Anh"
    assert upd_data["rtas_score"] == 4.0
    assert upd_data["proposed_vol"] is None
    assert upd_data["needs_review"] is False

    # 3. Resolve with keep_old
    r_keep = client.post(
        f"/api/relationships/{rel_keep_old_id}/resolve-proposal",
        json={"action": "keep_old"},
    )
    assert r_keep.status_code == 200
    keep_data = r_keep.json()
    assert keep_data["pair_pronoun"] == "Tôi-Ngài"
    assert keep_data["rtas_score"] == 2.5
    assert keep_data["proposed_vol"] is None
    assert keep_data["needs_review"] is False
