"""Batch I backend tests: Archetype/RTAS 2-branch scoring, is_locked protection, ai_display_name & 2-way Glossary sync."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.main import create_app
from app.services.continuity_service import (
    _build_scoring_rubric,
    run_reduce_and_merge,
    sync_characters_from_glossary,
)


@pytest.fixture()
def isolated_db(tmp_path: Path) -> Path:
    db_file = tmp_path / "batch_i_test.db"
    init_db(db_file)
    return db_file


class _FakePool:
    def __init__(self, reply_payload: dict) -> None:
        self.reply_payload = reply_payload
        self.last_system: str = ""
        self.last_prompt: str = ""

    def generate_content(self, prompt: str, *, system_instruction: str = "", **_kwargs):
        self.last_prompt = prompt
        self.last_system = system_instruction
        return SimpleNamespace(
            text=json.dumps(self.reply_payload, ensure_ascii=False),
            slot_id="FAKE|gemini-3.8-flash",
        )


def test_scoring_rubrics_are_compact_and_branch_specific() -> None:
    ln_rubric = _build_scoring_rubric("ln_vn")
    assert "OJOU" in ln_rubric and "BOKUKKO" in ln_rubric and "LOLIBABA" in ln_rubric
    assert len(ln_rubric) < 2200

    uni_rubric = _build_scoring_rubric("hybrid")
    assert "PRAGMATIC" in uni_rubric and "MENTOR" in uni_rubric and "ELDER" in uni_rubric
    assert "ANTAGONIST" in uni_rubric and "MERCHANT" in uni_rubric
    assert "CẤM gán đồng loạt NORMAL hoặc 3.5" in uni_rubric
    assert len(uni_rubric) < 2200


def test_reduce_updates_archetype_rtas_protects_locked_and_syncs_glossary_name(
    isolated_db: Path,
) -> None:
    """run_reduce_and_merge writes real archetypes & RTAS, saves ai_display_name, prefers glossary vi_term, and never overwrites locked pairs or user-edited archetypes."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid

        # Approved glossary term for 이현 -> 'Lee Hyun (Chuẩn)'
        conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status, total_freq)
            VALUES (?, '이현', '이현', 'Lee Hyun', 'Character', 'approved', 50)
            """,
            (s_id,),
        )
        # Pre-existing character with user-customized archetype 'WARRIOR' to verify protection
        c_mentor = conn.execute(
            """
            INSERT INTO characters (series_id, canonical_name, display_name, ai_display_name, archetype, default_pair, rtas_baseline)
            VALUES (?, '교관', 'Huấn luyện viên', 'Instructor', 'WARRIOR', 'Ta-Cậu', 3.5)
            """,
            (s_id,),
        ).lastrowid
        # Pre-existing character for locked relationship test
        c_grandma = conn.execute(
            """
            INSERT INTO characters (series_id, canonical_name, display_name, ai_display_name, archetype, default_pair, rtas_baseline)
            VALUES (?, '할머니', 'Bà nội', 'Grandma', 'NORMAL', 'Bà-Cháu', 3.5)
            """,
            (s_id,),
        ).lastrowid

        # Seed MAP summary JSON on chapter 1 with rich personality hints & non-3.5 RTAS
        map_json = {
            "main_events": ["Lee Hyun cày cuốc ở bãi tập.", "Gặp bà nội và bọn đòi nợ."],
            "characters_actual": [
                {
                    "name": "이현",
                    "display_name": "Yi Hyeon",
                    "aliases": ["위드"],
                    "personality_note": "Cực kỳ thực dụng, lì lợm, chịu khó kiếm tiền nuôi gia đình",
                    "archetype_hint": "PRAGMATIC",
                },
                {
                    "name": "할머니",
                    "display_name": "Grandma",
                    "aliases": [],
                    "personality_note": "Hiền hậu, yêu thương cháu hết mực",
                    "archetype_hint": "ELDER",
                },
                {
                    "name": "사채업자",
                    "display_name": "Loan Shark",
                    "aliases": [],
                    "personality_note": "Hung hãn, đe dọa siết nợ",
                    "archetype_hint": "ANTAGONIST",
                },
                {
                    "name": "교관",
                    "display_name": "Instructor",
                    "aliases": [],
                    "personality_note": "Nghiêm khắc hướng dẫn kiếm thuật",
                    "archetype_hint": "MENTOR",
                },
            ],
            "characters_mentioned": [],
            "dialogue_interactions": [
                {
                    "speaker": "이현",
                    "listener": "사채업자",
                    "suggested_pair_vi": "Tôi-Ông",
                    "emotion_note": "Căng thẳng đối đầu",
                    "evidence_quote": "돈은 반드시 갚겠습니다.",
                    "rtas_score": 1.4,
                },
                {
                    "speaker": "이현",
                    "listener": "할머니",
                    "suggested_pair_vi": "Cháu-Bà",
                    "emotion_note": "Ấm áp gia đình",
                    "evidence_quote": "할머니, 걱정 마세요.",
                    "rtas_score": 4.8,
                },
            ],
        }
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, summary_json, status)
            VALUES (?, 1, 'Ch 1', 'raw text', ?, 'summarized')
            """,
            (v_id, json.dumps(map_json, ensure_ascii=False)),
        )

    # First insert 이현 -> 할머니 as LOCKED (is_locked=1, rtas_score=4.9, pair='Cháu-Bà') after creating 이현?
    # Better: pre-create 이현? No, test fresh insert of 이현 with glossary sync AND test locked on 교관 -> 할머니!
    with db_session(isolated_db) as conn:
        conn.execute(
            """
            INSERT INTO relationships (series_id, source_char_id, target_char_id, pair_pronoun, rtas_score, notes, needs_review, is_locked, last_updated_vol)
            VALUES (?, ?, ?, 'Tôi-Bà', 4.7, 'Đã khóa tay', 0, 1, 1)
            """,
            (s_id, c_mentor, c_grandma),
        )

    fake_reduce_reply = {
        "volume_summary": "Lee Hyun bước vào Royal Road với ý chí thực dụng để kiếm tiền giúp bà nội.",
        "rtas_current_avg": 3.2,
        "rtas_drift": "Mixed - Gia đình ấm áp nhưng áp lực nợ nần căng thẳng.",
        "sub_arc_states": [],
        "character_profiles": [
            {
                "canonical_name": "이현",
                "archetype": "PRAGMATIC",
                "default_pair": "Tôi-Anh",
                "rtas_baseline": 3.1,
            },
            {
                "canonical_name": "할머니",
                "archetype": "ELDER",
                "default_pair": "Bà-Cháu",
                "rtas_baseline": 4.8,
            },
            {
                "canonical_name": "사채업자",
                "archetype": "ANTAGONIST",
                "default_pair": "Tao-Mày",
                "rtas_baseline": 1.3,
            },
            {
                "canonical_name": "교관",
                "archetype": "MENTOR",
                "default_pair": "Thầy-Trò",
                "rtas_baseline": 3.8,
            },
        ],
        "relationship_scores": [
            {"source": "이현", "target": "사채업자", "rtas_score": 1.2, "notes": "Đối đầu gay gắt vì món nợ"},
            {"source": "이현", "target": "할머니", "rtas_score": 4.9, "notes": "Gia đình gắn bó sâu sắc"},
            # Attempt to overwrite LOCKED pair 교관 -> 할머니 (must be blocked!)
            {"source": "교관", "target": "할머니", "rtas_score": 1.1, "notes": "Ghi đè sai"},
        ],
    }

    fake_pool = _FakePool(fake_reduce_reply)
    res = run_reduce_and_merge(v_id, pool=fake_pool, db_path=isolated_db)
    assert res["profiles_updated"] >= 2
    assert res["rel_scores_updated"] >= 2
    assert "PRAGMATIC" in fake_pool.last_system

    with db_session(isolated_db) as conn:
        chars = {
            r["canonical_name"]: dict(r)
            for r in conn.execute("SELECT * FROM characters WHERE series_id = ?", (s_id,)).fetchall()
        }
        # 이현 got glossary vi_term 'Lee Hyun' as display_name, while keeping AI suggestion 'Yi Hyeon' in ai_display_name!
        assert chars["이현"]["display_name"] == "Lee Hyun"
        assert chars["이현"]["ai_display_name"] == "Yi Hyeon"
        assert chars["이현"]["archetype"] == "PRAGMATIC"
        assert chars["이현"]["rtas_baseline"] == pytest.approx(3.1)

        assert chars["할머니"]["archetype"] == "ELDER"
        assert chars["할머니"]["rtas_baseline"] == pytest.approx(4.8)

        assert chars["사채업자"]["archetype"] == "ANTAGONIST"
        assert chars["사채업자"]["rtas_baseline"] == pytest.approx(1.3)

        # User-edited archetype 'WARRIOR' on 교관 must NOT be overwritten by REDUCE!
        assert chars["교관"]["archetype"] == "WARRIOR"

        # Check relationship scores & lock protection
        rels = conn.execute(
            """
            SELECT sc.canonical_name AS src, tc.canonical_name AS tgt, r.rtas_score, r.is_locked, r.notes
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE r.series_id = ?
            """,
            (s_id,),
        ).fetchall()
        rel_map = {(r["src"], r["tgt"]): dict(r) for r in rels}
        assert rel_map[("이현", "사채업자")]["rtas_score"] == pytest.approx(1.2)
        assert rel_map[("이현", "할머니")]["rtas_score"] == pytest.approx(4.9)
        # Locked pair MUST remain 4.7 and keep 'Đã khóa tay'
        assert rel_map[("교관", "할머니")]["is_locked"] == 1
        assert rel_map[("교관", "할머니")]["rtas_score"] == pytest.approx(4.7)
        assert rel_map[("교관", "할머니")]["notes"] == "Đã khóa tay"


def test_bidirectional_character_glossary_sync_and_bulk_sync_api(
    isolated_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify PATCH character sync_glossary, PATCH glossary sync_character, POST sync-from-glossary & ai_display_name preservation."""
    import app.core.database as db_mod

    monkeypatch.setattr(db_mod, "DEFAULT_DB_PATH", isolated_db)
    app = create_app()
    client = TestClient(app)

    s_id = client.post(
        "/api/series",
        json={"title": "Sync Test", "source_lang": "ko", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    ch_obj = client.post(
        f"/api/series/{s_id}/characters",
        json={
            "canonical_name": "이현",
            "display_name": "Yi Hyeon",
            "volume_id": v_id,
            "appearance": "ACTUAL",
        },
    ).json()
    char_id = ch_obj["id"]
    assert ch_obj["ai_display_name"] == "Yi Hyeon"

    gl_obj = client.post(
        f"/api/series/{s_id}/glossary",
        json={
            "source_term": "이현",
            "vi_term": "Lee Hyun",
            "term_type": "Character",
            "status": "approved",
        },
    ).json()
    gl_id = gl_obj["id"]

    # 1. Bulk sync-from-glossary updates character display_name to 'Lee Hyun' while preserving ai_display_name='Yi Hyeon'
    sync_res = client.post(f"/api/series/{s_id}/characters/sync-from-glossary")
    assert sync_res.status_code == 200
    assert sync_res.json()["updated"] == 1

    vol_chars = client.get(f"/api/volumes/{v_id}/characters").json()
    assert vol_chars[0]["display_name"] == "Lee Hyun"
    assert vol_chars[0]["ai_display_name"] == "Yi Hyeon"

    # 2. PATCH character with sync_glossary=True updates glossary vi_term
    p_char = client.patch(
        f"/api/characters/{char_id}",
        json={"display_name": "Lý Hiền", "sync_glossary": True},
    )
    assert p_char.status_code == 200
    assert p_char.json()["display_name"] == "Lý Hiền"
    assert p_char.json()["ai_display_name"] == "Yi Hyeon"
    assert p_char.json()["synced_glossary_count"] == 1

    gl_list = client.get(f"/api/series/{s_id}/glossary").json()["items"]
    assert gl_list[0]["vi_term"] == "Lý Hiền"

    # 3. PATCH glossary with sync_character=True updates character display_name (still keeping ai_display_name='Yi Hyeon')
    p_gl = client.patch(
        f"/api/glossary/{gl_id}",
        json={"vi_term": "Weed (Lee Hyun)", "sync_character": True},
    )
    assert p_gl.status_code == 200

    vol_chars_2 = client.get(f"/api/volumes/{v_id}/characters").json()
    assert vol_chars_2[0]["display_name"] == "Weed (Lee Hyun)"
    assert vol_chars_2[0]["ai_display_name"] == "Yi Hyeon"
