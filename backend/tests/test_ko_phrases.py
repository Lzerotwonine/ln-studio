"""Tests for 3-layer Korean compound phrase extraction and flexible whitespace glossary matching."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.core.database import db_session, init_db
from app.services.continuity_service import build_relevant_context
from app.services.export_service import get_chapter_proofread_data
from app.services.languages import get_language_plugin
from app.services.languages.base import glossary_term_matches_text


@pytest.fixture()
def isolated_db(tmp_path: Path) -> Path:
    db_file = tmp_path / "ko_phrases_test.db"
    init_db(db_file)
    return db_file


def test_ko_compound_phrases_lms_sample() -> None:
    """Extract 2-3 Eojeol Korean compound phrases cleanly without particle leakage or broken sub-phrases."""
    sample = (
        "로자임 왕국에서 조각 검술을 배웠다.\n"
        "마법의 대륙 세라보그 성의 검은 무신이 적룡의 등뼈 방패를 들었다.\n"
        "다크 게이머 이현은 왕국에 도착했다. 오늘 아침이었다.\n"
    )
    plugin = get_language_plugin("ko")
    terms = plugin.extract_terms([sample], min_freq=1)
    by_key = {t.normalized_key: t for t in terms}

    # Target compound phrases across all 3 grammatical patterns
    assert "로자임 왕국" in by_key
    assert by_key["로자임 왕국"].suggested_type == "Place"

    assert "조각 검술" in by_key
    assert by_key["조각 검술"].suggested_type == "Skill"

    assert "마법의 대륙" in by_key
    assert by_key["마법의 대륙"].suggested_type == "Place"

    assert "적룡의 등뼈 방패" in by_key
    assert by_key["적룡의 등뼈 방패"].suggested_type == "Item"

    assert "검은 무신" in by_key
    assert by_key["검은 무신"].suggested_type == "Title"

    assert "세라보그 성" in by_key
    assert by_key["세라보그 성"].suggested_type == "Place"

    assert "다크 게이머" in by_key
    assert by_key["다크 게이머"].suggested_type == "Title"

    # Sub-phrase pruning: broken 2-eojeol sub-phrases of 3-eojeol '적룡의 등뼈 방패' must be dropped
    assert "적룡의 등뼈" not in by_key
    assert "등뼈 방패" not in by_key

    # Negative guards: never bridge across particles (이현은 왕국에) or stopwords (오늘 아침)
    assert "이현 왕국" not in by_key
    assert "오늘 아침" not in by_key
    assert "로자임 왕국에서" not in by_key
    assert "조각 검술을" not in by_key
    assert "적룡의 등뼈 방패를" not in by_key
    assert "대륙 세라보그 성" not in by_key

    # Single-word terms must still be preserved in parallel
    for single in ("로자임", "왕국", "조각", "검술", "이현", "세라보그"):
        assert single in by_key


def test_ko_oov_learning_isolated_per_call() -> None:
    """Layer 1 local Kiwi OOV learning extracts repeated fantasy proper nouns without leaking across calls."""
    lines = [
        "베르사 대륙의 자하브 길드가 움직였다.",
        "자하브 길드는 베르사 대륙 전역을 탐색했다.",
        "베르사 대륙 북쪽에서 자하브 길드원이 나타났다.",
        "자하브 길드는 베르사 대륙의 유적을 발견했다.",
    ]
    plugin = get_language_plugin("ko")
    terms = plugin.extract_terms(["\n".join(lines)], min_freq=1)
    keys = {t.normalized_key for t in terms}

    assert "베르사 대륙" in keys
    assert "자하브 길드" in keys
    assert "베르사" in keys
    assert "자하브" in keys

    # Calling again on an unrelated short text uses a fresh Kiwi instance (no cross-series pollution)
    other_terms = plugin.extract_terms(["황금 기사단이 고대 유적을 지켰다."], min_freq=1)
    other_keys = {t.normalized_key for t in other_terms}
    assert "황금 기사단" in other_keys
    assert "고대 유적" in other_keys
    assert "베르사" not in other_keys


def test_ko_dice_domain_heads_stopwords_and_subphrase_retention() -> None:
    """Verify domain-head min_freq=1 keep, freeform Dice >= 0.15 filtering, stopwords, and sub-phrase counts."""
    # Domain-head phrases (freq=1), bracketed freeform (freq=1), high-Dice freeform (freq=2),
    # low-Dice accidental pair (freq=2 with 20x independent noise), stopword pairs, and frequent sub-phrase
    noise_lines = [f"구름{i % 3} 바람." for i in range(15)]
    text = "\n".join(
        [
            "신성한 검과 푸른 탑, 암흑 마법사가 《별빛 조각》을 찾았다.",
            "그 왕국과 이 대륙에서 자신 검술을 펼쳤다.",
            # Freeform pair appearing once -> dropped
            "은하 궤적이 빛났다.",
            # Freeform pair appearing twice with high Dice (2*2 / (2+2) = 1.0 >= 0.15) -> kept
            "고대 문명이 깨어났다.",
            "고대 문명의 기록을 읽었다.",
            # Low-Dice pair: '하늘' and '바위' appear twice together, plus 20 times apart -> Dice = 4/44 = 0.09 < 0.15
            "하늘 바위가 흔들렸다.",
            "하늘 바위를 보았다.",
            *["하늘을 올려다보았다." for _ in range(20)],
            *["바위를 깨뜨렸다." for _ in range(20)],
            # Sub-phrase retention when P2 freq > P3 freq
            "적룡의 등뼈 방패를 얻었다.",
            "등뼈 방패가 빛났다.",
            "등뼈 방패를 수리했다.",
            *noise_lines,
        ]
    )

    plugin = get_language_plugin("ko")
    terms = plugin.extract_terms([text], min_freq=1)
    by_key = {t.normalized_key: t for t in terms}

    # Domain heads kept at freq=1
    assert "신성한 검" in by_key and by_key["신성한 검"].suggested_type == "Item"
    assert "푸른 탑" in by_key and by_key["푸른 탑"].suggested_type == "Place"
    assert "암흑 마법사" in by_key and by_key["암흑 마법사"].suggested_type == "Title"

    # Bracketed freeform kept at freq=1
    assert "별빛 조각" in by_key and by_key["별빛 조각"].in_brackets is True

    # Stopword pairs rejected
    assert "그 왕국" not in by_key
    assert "이 대륙" not in by_key
    assert "자신 검술" not in by_key

    # Freeform freq=1 dropped, high-Dice freq=2 kept, low-Dice freq=2 dropped
    assert "은하 궤적" not in by_key
    assert "고대 문명" in by_key
    assert "하늘 바위" not in by_key

    # Sub-phrase '등뼈 방패' (freq=3) > '적룡의 등뼈 방패' (freq=1) -> BOTH kept!
    assert "적룡의 등뼈 방패" in by_key
    assert "등뼈 방패" in by_key


def test_ko_flexible_whitespace_matching_unit() -> None:
    """Whitespace-insensitive matching works for spaced Korean terms only."""
    assert glossary_term_matches_text("조각 검술", "이현은 조각검술을 사용했다.", "ko") is True
    assert glossary_term_matches_text("조각 검술", "이현은 조각 검술을 사용했다.", "ko") is True
    assert glossary_term_matches_text("로자임 왕국", "로자임왕국에서 왔다.", "ko") is True

    # Non-Korean languages stay strictly exact
    assert glossary_term_matches_text("조각 검술", "이현은 조각검술을 사용했다.", "ja") is False
    assert glossary_term_matches_text("Magic Sword", "MagicSword", "ja") is False
    assert glossary_term_matches_text("太虚 圣地", "太虚圣地", "zh") is False


def test_ko_flexible_matching_in_context_and_proofread(isolated_db: Path) -> None:
    """build_relevant_context and get_chapter_proofread_data match spaced KO glossary against compact raw text."""
    with db_session(isolated_db) as conn:
        ko_series_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LMS', 'ko', 'hybrid')"
        ).lastrowid
        ko_vol_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
            (ko_series_id,),
        ).lastrowid
        ko_ch_id = conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
            VALUES (?, 1, 'Ch 1', ?, '', 'pending')
            """,
            (ko_vol_id, "로자임왕국에서 이현은 조각검술을 펼쳤다."),
        ).lastrowid

        conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status, total_freq)
            VALUES (?, '조각 검술', '조각 검술', 'Điêu Khắc Kiếm Thuật', 'Skill', 'approved', 10)
            """,
            (ko_series_id,),
        )
        conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status, total_freq)
            VALUES (?, '로자임 왕국', '로자임 왕국', 'Vương quốc Rosenheim', 'Place', 'approved', 8)
            """,
            (ko_series_id,),
        )

        # Control JA series: spaced term must NOT match compact text
        ja_series_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('JA Novel', 'ja', 'ln_vn')"
        ).lastrowid
        ja_vol_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
            (ja_series_id,),
        ).lastrowid
        conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status, total_freq)
            VALUES (?, '黒 騎士', '黒 騎士', 'Hắc Kỵ Sĩ', 'Title', 'approved', 5)
            """,
            (ja_series_id,),
        )

    ctx_ko = build_relevant_context(
        ko_vol_id,
        "로자임왕국에서 이현은 조각검술을 펼쳤다.",
        db_path=isolated_db,
    )
    matched_sources = {g["source_term"] for g in ctx_ko["matched_glossary"]}
    assert "조각 검술" in matched_sources
    assert "로자임 왕국" in matched_sources

    proofread = get_chapter_proofread_data(ko_ch_id, db_path=isolated_db)
    highlight_sources = {g["source_term"] for g in proofread["glossary_highlights"]}
    assert "조각 검술" in highlight_sources
    assert "로자임 왕국" in highlight_sources

    ctx_ja = build_relevant_context(
        ja_vol_id,
        "黒騎士が現れた。",
        db_path=isolated_db,
    )
    assert ctx_ja["matched_glossary"] == []
