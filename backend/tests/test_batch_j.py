"""Batch J backend tests: smart alias/display_name profile matching, fallback RTAS/pair derivation, and non-Vietnamese relationship post-repair."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.core.database import db_session, init_db
from app.services.continuity_service import (
    _contains_non_vietnamese_script,
    _split_raw_suffix,
    run_reduce_and_merge,
)


@pytest.fixture()
def isolated_db(tmp_path: Path) -> Path:
    db_file = tmp_path / "batch_j_test.db"
    init_db(db_file)
    return db_file


class _RoutedFakePool:
    """Fake GeminiPool that dispatches responses by task_type."""

    def __init__(self, responses_by_task: dict[str, dict]) -> None:
        self.responses_by_task = responses_by_task
        self.calls: list[dict] = []

    def generate_content(
        self,
        prompt: str,
        *,
        system_instruction: str = "",
        task_type: str = "",
        **_kwargs,
    ):
        self.calls.append(
            {
                "task_type": task_type,
                "prompt": prompt,
                "system_instruction": system_instruction,
            }
        )
        payload = self.responses_by_task[task_type]
        if callable(payload):
            payload = payload(prompt)
        return SimpleNamespace(
            text=json.dumps(payload, ensure_ascii=False),
            slot_id=f"FAKE|{task_type}",
        )


def test_split_raw_suffix_and_non_vi_script_detection() -> None:
    body, suffix = _split_raw_suffix("정중하고 사무적인 태도 [Raw: 소 -> 미발 님]")
    assert body == "정중하고 사무적인 태도"
    assert suffix == "[Raw: 소 -> 미발 님]"
    assert _contains_non_vietnamese_script(body) is True
    assert _contains_non_vietnamese_script("Lịch sự, kính trọng") is False
    assert _contains_non_vietnamese_script("Tôi-Ngài") is False
    assert _contains_non_vietnamese_script("나-당신") is True
    assert _contains_non_vietnamese_script("俺-お前") is True


def test_reduce_matches_alias_and_display_name_and_applies_fallback_profiles(
    isolated_db: Path,
) -> None:
    """REDUCE matches characters via alias/display_name, updates archetype/default_pair/rtas_baseline, and derives fallback from relationships if AI omits a character."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid

        # Pre-existing character stuck at default ('NORMAL', 'Tôi-Cậu', 3.5) with aliases ["Weed", "Chiến Thần"]
        c_weed = conn.execute(
            """
            INSERT INTO characters (
                series_id, canonical_name, display_name, ai_display_name, aliases_json,
                archetype, default_pair, rtas_baseline
            )
            VALUES (?, '이현', 'Lee Hyun', 'Lee Hyun', '["Weed", "Chiến Thần"]', 'NORMAL', 'Tôi-Cậu', 3.5)
            """,
            (s_id,),
        ).lastrowid

        # Pre-existing character omitted by AI character_profiles -> should get fallback from relationships
        c_keeper = conn.execute(
            """
            INSERT INTO characters (
                series_id, canonical_name, display_name, ai_display_name, aliases_json,
                archetype, default_pair, rtas_baseline
            )
            VALUES (?, '마구간지기', 'Người giữ ngựa', 'Stablekeeper', '[]', 'NORMAL', 'Tôi-Cậu', 3.5)
            """,
            (s_id,),
        ).lastrowid

        # Pre-existing character with user-customized profile -> MUST be protected
        c_custom = conn.execute(
            """
            INSERT INTO characters (
                series_id, canonical_name, display_name, ai_display_name, aliases_json,
                archetype, default_pair, rtas_baseline
            )
            VALUES (?, '미발', 'Mibal', 'Mibal', '[]', 'NOBLE', 'Ta-Ngươi', 2.1)
            """,
            (s_id,),
        ).lastrowid

        map_summary = {
            "main_events": ["Lee Hyun hoàn thành nhiệm vụ ở chuồng ngựa."],
            "characters_actual": [
                {
                    "name": "이현",
                    "display_name": "Lee Hyun",
                    "aliases": ["Weed"],
                    "personality_note": "Thực dụng, kiên trì",
                    "archetype_hint": "PRAGMATIC",
                },
                {
                    "name": "마구간지기",
                    "display_name": "Người giữ ngựa",
                    "aliases": [],
                    "personality_note": "Thân thiện, nhiệt tình",
                    "archetype_hint": "ELDER",
                },
                {
                    "name": "미발",
                    "display_name": "Mibal",
                    "aliases": [],
                    "personality_note": "Cao ngạo",
                    "archetype_hint": "NOBLE",
                },
            ],
            "characters_mentioned": [],
            "dialogue_interactions": [
                {
                    "speaker": "마구간지기",
                    "listener": "이현",
                    "self_pronoun_raw": "나",
                    "address_raw": "자네",
                    "suggested_pair_vi": "Lão-Cậu",
                    "emotion_note": "Thân thiện, khen ngợi",
                    "evidence_quote": "자네 정말 성실하군.",
                    "rtas_score": 4.2,
                },
                {
                    "speaker": "이현",
                    "listener": "미발",
                    "self_pronoun_raw": "저",
                    "address_raw": "님",
                    "suggested_pair_vi": "Tôi-Ngài",
                    "emotion_note": "Khách sáo, đề phòng",
                    "evidence_quote": "알겠습니다.",
                    "rtas_score": 2.4,
                },
            ],
        }
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, summary_json)
            VALUES (?, 1, 'Chương 1', 'Raw text', ?)
            """,
            (v_id, json.dumps(map_summary, ensure_ascii=False)),
        )

    fake_pool = _RoutedFakePool(
        {
            "continuity_reduce": {
                "volume_summary": "Lee Hyun bắt đầu hành trình ở Royal Road và rèn luyện bền bỉ.",
                "rtas_current_avg": 3.3,
                "rtas_drift": "Ổn định với xu hướng thực dụng.",
                "sub_arc_states": [],
                "character_profiles": [
                    # Matches 이현 ONLY via alias "Weed"!
                    {
                        "canonical_name": "Weed",
                        "archetype": "PRAGMATIC",
                        "default_pair": "Tôi-Anh",
                        "rtas_baseline": 2.8,
                    },
                    # Attempts to overwrite user-customized Mibal -> must be protected
                    {
                        "canonical_name": "Mibal",
                        "archetype": "NORMAL",
                        "default_pair": "Tôi-Cậu",
                        "rtas_baseline": 4.9,
                    },
                ],
                "relationship_scores": [],
            }
        }
    )

    result = run_reduce_and_merge(v_id, pool=fake_pool, db_path=isolated_db)
    assert result["relationships_repaired"] == 0
    # Ensure only 1 AI call (no repair call needed since all relationships are clean Vietnamese)
    assert [c["task_type"] for c in fake_pool.calls] == ["continuity_reduce"]

    with db_session(isolated_db) as conn:
        weed = conn.execute("SELECT * FROM characters WHERE id = ?", (c_weed,)).fetchone()
        keeper = conn.execute("SELECT * FROM characters WHERE id = ?", (c_keeper,)).fetchone()
        custom = conn.execute("SELECT * FROM characters WHERE id = ?", (c_custom,)).fetchone()

    assert weed["archetype"] == "PRAGMATIC"
    assert weed["default_pair"] == "Tôi-Anh"
    assert abs(float(weed["rtas_baseline"]) - 2.8) < 0.01

    # Omitted from AI character_profiles -> derived cleanly from relationships!
    assert keeper["archetype"] == "ELDER"
    assert keeper["default_pair"] == "Lão-Cậu"
    assert abs(float(keeper["rtas_baseline"]) - 4.2) < 0.01

    # User-customized profile protected!
    assert custom["archetype"] == "NOBLE"
    assert custom["default_pair"] == "Ta-Ngươi"
    assert abs(float(custom["rtas_baseline"]) - 2.1) < 0.01


def test_reduce_post_repairs_korean_relationships_preserving_raw_suffix_and_locked_rows(
    isolated_db: Path,
) -> None:
    """Post-repair detects Korean in cached MAP relationships, batch-translates to Vietnamese preserving [Raw: ...], and strictly skips is_locked=1."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid

        c_a = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, '이현', 'Lee Hyun')",
            (s_id,),
        ).lastrowid
        c_b = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, '미발', 'Mibal')",
            (s_id,),
        ).lastrowid
        c_c = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, '교관', 'Huấn luyện viên')",
            (s_id,),
        ).lastrowid

        # Pre-existing LOCKED relationship (even if it contains Korean, MUST NOT be touched!)
        rel_locked = conn.execute(
            """
            INSERT INTO relationships (
                series_id, source_char_id, target_char_id,
                pair_pronoun, rtas_score, notes, evidence_quote, needs_review, is_locked
            )
            VALUES (?, ?, ?, '나-너', 3.0, '잠금된 메모 [Raw: 나 -> 너]', '원문', 0, 1)
            """,
            (s_id, c_c, c_a),
        ).lastrowid

        # Cached MAP summary containing Korean leaks in suggested_pair_vi & emotion_note
        cached_map = {
            "main_events": ["Lee Hyun trò chuyện với Mibal."],
            "characters_actual": [
                {"name": "이현", "display_name": "Lee Hyun", "aliases": [], "personality_note": "Thực dụng", "archetype_hint": "PRAGMATIC"},
                {"name": "미발", "display_name": "Mibal", "aliases": [], "personality_note": "Nghiêm khắc", "archetype_hint": "NOBLE"},
                {"name": "교관", "display_name": "Huấn luyện viên", "aliases": [], "personality_note": "Cứng rắn", "archetype_hint": "MENTOR"},
            ],
            "characters_mentioned": [],
            "dialogue_interactions": [
                {
                    "speaker": "이현",
                    "listener": "미발",
                    "self_pronoun_raw": "소",
                    "address_raw": "미발 님",
                    "suggested_pair_vi": "나-당신",
                    "emotion_note": "정중하고 사무적인 태도",
                    "evidence_quote": "잘 부탁드립니다, 미발 님.",
                    "rtas_score": 2.6,
                }
            ],
        }
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, summary_json)
            VALUES (?, 1, 'Chương 1', 'Raw', ?)
            """,
            (v_id, json.dumps(cached_map, ensure_ascii=False)),
        )

    def _build_repair_reply(prompt: str) -> dict:
        # Extract the JSON list embedded in prompt so we return the exact rel_id(s)
        arr_start = prompt.index("[")
        batch = json.loads(prompt[arr_start:])
        # Locked relationship MUST NOT appear in the repair batch!
        assert all(item["rel_id"] != rel_locked for item in batch)
        return {
            "items": [
                {
                    "rel_id": item["rel_id"],
                    "pair_pronoun_vi": "Tôi-Ngài",
                    "notes_vi": "Thái độ lịch sự và công việc",
                }
                for item in batch
            ]
        }

    fake_pool = _RoutedFakePool(
        {
            "continuity_reduce": {
                "volume_summary": "Lee Hyun làm việc cùng Mibal.",
                "rtas_current_avg": 2.9,
                "rtas_drift": "Giữ khoảng cách công việc.",
                "sub_arc_states": [],
                "character_profiles": [
                    {
                        "canonical_name": "Lee Hyun",
                        "archetype": "PRAGMATIC",
                        "default_pair": "Tôi-Ngài",
                        "rtas_baseline": 2.6,
                    }
                ],
                "relationship_scores": [],
            },
            "continuity_repair": _build_repair_reply,
        }
    )

    result = run_reduce_and_merge(v_id, pool=fake_pool, db_path=isolated_db)
    assert result["relationships_repaired"] >= 1
    assert [c["task_type"] for c in fake_pool.calls] == [
        "continuity_reduce",
        "continuity_repair",
    ]

    with db_session(isolated_db) as conn:
        repaired_rel = conn.execute(
            """
            SELECT pair_pronoun, notes FROM relationships
            WHERE series_id = ? AND source_char_id = ? AND target_char_id = ?
            """,
            (s_id, c_a, c_b),
        ).fetchone()
        locked_rel = conn.execute(
            "SELECT pair_pronoun, notes FROM relationships WHERE id = ?",
            (rel_locked,),
        ).fetchone()

    assert repaired_rel["pair_pronoun"] == "Tôi-Ngài"
    assert repaired_rel["notes"] == "Thái độ lịch sự và công việc [Raw: 소 -> 미발 님]"
    note_body, raw_suffix = _split_raw_suffix(repaired_rel["notes"])
    assert not _contains_non_vietnamese_script(repaired_rel["pair_pronoun"])
    assert not _contains_non_vietnamese_script(note_body)
    assert raw_suffix == "[Raw: 소 -> 미발 님]"

    # Locked row completely untouched!
    assert locked_rel["pair_pronoun"] == "나-너"
    assert locked_rel["notes"] == "잠금된 메모 [Raw: 나 -> 너]"
