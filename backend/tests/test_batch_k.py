"""Batch K backend tests: furigana-stripped & NFKC/casefold glossary matching, cross-volume approved glossary, bidirectional Korean spacing, and <GLOSSARY> inclusion across ln_vn / hybrid / freeform (API, Debug Context, and Web Prompt)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.core.database import db_session, init_db
from app.services.continuity_service import build_relevant_context
from app.services.languages.base import (
    glossary_term_matches_text,
    strip_furigana_brackets,
)
from app.services.translator_service import (
    HybridOptions,
    TranslationOptions,
    build_chapter_debug_context,
    build_chapter_web_prompt,
)


@pytest.fixture()
def isolated_db(tmp_path: Path) -> Path:
    db_file = tmp_path / "batch_k_test.db"
    init_db(db_file)
    return db_file


def test_strip_furigana_and_bidirectional_korean_casefold_matching() -> None:
    assert strip_furigana_brackets("無（む）詠（えい）唱（しょう）の魔(ま)法(ほう)") == "無詠唱の魔法"
    assert glossary_term_matches_text("無詠唱", "彼は無（む）詠（えい）唱（しょう）を使った。", "ja") is True
    assert glossary_term_matches_text("Mana Crystal", "She held a mana crystal tightly.", "ja") is True
    # Korean bidirectional spacing
    assert glossary_term_matches_text("조각 검술", "위드는 조각검술을 펼쳤다.", "ko") is True
    assert glossary_term_matches_text("황제무상검법", "그것은 황제 무상 검법의 초식이었다.", "ko") is True


def test_glossary_included_across_modes_furigana_and_cross_volume(
    isolated_db: Path,
) -> None:
    """Approved terms from Vol 1 (no volume_glossary_freq in Vol 2) and furigana-interleaved terms appear in <GLOSSARY> for debug-context, API prompt, and Web prompt across ln_vn, hybrid, and freeform."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            """
            INSERT INTO series (title, source_lang, translation_mode, hybrid_config_json)
            VALUES ('Mushoku Test', 'ja', 'ln_vn', '{"use_glossary":false,"use_characters":true,"use_relationships":true,"use_subarc":false,"rolling_context_lines":3}')
            """
        ).lastrowid
        v1_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        v2_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 2, 'Tập 2')",
            (s_id,),
        ).lastrowid

        # Approved terms created during Vol 1 ONLY (no volume_glossary_freq rows for Vol 2!)
        t1 = conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status, first_seen_vol, total_freq)
            VALUES (?, '無詠唱', '無詠唱', 'Vô niệm chú', 'Skill', 'approved', 1, 25)
            """,
            (s_id,),
        ).lastrowid
        t2 = conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status, first_seen_vol, total_freq)
            VALUES (?, 'ラノア魔法大学', 'ラノア魔法大学', 'Đại học Ma thuật Ranoa', 'Place', 'approved', 1, 12)
            """,
            (s_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO volume_glossary_freq (volume_id, term_id, freq) VALUES (?, ?, 25)",
            (v1_id, t1),
        )
        conn.execute(
            "INSERT INTO volume_glossary_freq (volume_id, term_id, freq) VALUES (?, ?, 12)",
            (v1_id, t2),
        )

        # Chapter in Vol 2 contains furigana inside 無（む）詠（えい）唱（しょう） and cross-volume place name
        ch2_id = conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text)
            VALUES (?, 1, 'Chương 1', 'ルーデウスは無（む）詠（えい）唱（しょう）の稽古を終え、ラノア魔法大学へ向かった。')
            """,
            (v2_id,),
        ).lastrowid

    # 1. Relevant context matches both terms in Vol 2 despite no vgf rows & inline furigana
    rel_ctx = build_relevant_context(
        v2_id,
        "ルーデウスは無（む）詠（えい）唱（しょう）の稽古を終え、ラノア魔法大学へ向かった。",
        db_path=isolated_db,
    )
    matched_sources = {g["source_term"] for g in rel_ctx["matched_glossary"]}
    assert "無詠唱" in matched_sources
    assert "ラノア魔法大学" in matched_sources

    # 2. ln_vn ALWAYS includes <GLOSSARY> even though series.hybrid_config_json has use_glossary=false!
    dbg_ln = build_chapter_debug_context(
        ch2_id,
        TranslationOptions(mode="ln_vn", hybrid_config=HybridOptions(use_glossary=False)),
        db_path=isolated_db,
    )
    assert dbg_ln["glossary_included"] is True
    assert "<GLOSSARY>" in dbg_ln["user_prompt"]
    assert 'source="無詠唱"' in dbg_ln["user_prompt"]
    assert 'vn="Vô niệm chú"' in dbg_ln["user_prompt"]
    assert 'source="ラノア魔法大学"' in dbg_ln["user_prompt"]

    web_ln = build_chapter_web_prompt(
        ch2_id,
        TranslationOptions(mode="ln_vn", hybrid_config=HybridOptions(use_glossary=False)),
        db_path=isolated_db,
    )
    assert "<GLOSSARY>" in web_ln["combined_prompt"]
    assert 'source="無詠唱"' in web_ln["combined_prompt"]

    # 3. hybrid with use_glossary=False flags glossary_included=False and omits <GLOSSARY>
    dbg_hyb_off = build_chapter_debug_context(
        ch2_id,
        TranslationOptions(mode="hybrid", hybrid_config=HybridOptions(use_glossary=False)),
        db_path=isolated_db,
    )
    assert dbg_hyb_off["glossary_included"] is False
    assert len(dbg_hyb_off["matched_glossary"]) == 2
    assert "<GLOSSARY>" not in dbg_hyb_off["user_prompt"]

    # 4. hybrid with use_glossary=True includes full <GLOSSARY> in both debug-context and Web prompt
    dbg_hyb_on = build_chapter_debug_context(
        ch2_id,
        TranslationOptions(mode="hybrid", hybrid_config=HybridOptions(use_glossary=True)),
        db_path=isolated_db,
    )
    assert dbg_hyb_on["glossary_included"] is True
    assert "<GLOSSARY>" in dbg_hyb_on["user_prompt"]
    assert 'vn="Đại học Ma thuật Ranoa"' in dbg_hyb_on["user_prompt"]

    web_hyb_on = build_chapter_web_prompt(
        ch2_id,
        TranslationOptions(mode="hybrid", hybrid_config=HybridOptions(use_glossary=True)),
        db_path=isolated_db,
    )
    assert "<GLOSSARY>" in web_hyb_on["combined_prompt"]
    assert 'vn="Vô niệm chú"' in web_hyb_on["combined_prompt"]

    # 5. freeform with use_glossary=True includes glossary block in debug-context and Web prompt
    dbg_free = build_chapter_debug_context(
        ch2_id,
        TranslationOptions(mode="freeform", hybrid_config=HybridOptions(use_glossary=True)),
        db_path=isolated_db,
    )
    assert dbg_free["glossary_included"] is True
    assert "無詠唱 = Vô niệm chú" in dbg_free["user_prompt"]

    web_free = build_chapter_web_prompt(
        ch2_id,
        TranslationOptions(mode="freeform", hybrid_config=HybridOptions(use_glossary=True)),
        db_path=isolated_db,
    )
    assert "無詠唱 = Vô niệm chú" in web_free["combined_prompt"]
