"""Batch Z tests:
1. Fast cached prefix-Trie proofread matcher (< 300ms for >1,500 matched terms on 35KB chapter + auto cache invalidation + EN/KO boundaries).
2. LN-VN (Chuẩn xuất bản) zero reference disk fallback when all reference_files are disabled + compact XML core (~2.4k tokens instead of ~43k) + token_breakdown + optional full XML toggle.
3. Volume search translated_title & unified `#N {Title}` chapter display label rule.
"""

from __future__ import annotations

import time
from pathlib import Path

from app.core.database import db_session, init_db
from app.services.export_service import (
    get_chapter_proofread_data,
    invalidate_proofread_glossary_cache,
    search_single_chapter,
    search_volume_chapters,
)
from app.services.reference_service import list_reference_files, update_reference_file
from app.services.translator_service import (
    HybridOptions,
    TranslationOptions,
    build_chapter_web_prompt,
)


def _format_chapter_display_label(ch: dict) -> str:
    """Mirror of frontend formatChapterDisplayLabel(ch)."""
    display = str(ch.get("translated_title") or ch.get("title") or "").strip()
    idx = int(ch["chapter_index"])
    return f"#{idx} {display}" if display else f"#{idx}"


def test_proofread_trie_perf_over_1500_terms_and_cache_invalidation(tmp_path: Path) -> None:
    db_file = tmp_path / "batch_z_perf.db"
    init_db(db_file)
    invalidate_proofread_glossary_cache()

    # Build a 36KB Japanese chapter containing 1,650 distinct glossary terms
    matched_terms = [f"用語テスト{i:04d}剣" for i in range(1650)]
    unmatched_terms = [f"未出現スキル{i:04d}盾" for i in range(600)]
    paragraphs = [
        f"第{p:03d}段落の物語テキストです。"
        + "、".join(matched_terms[p * 15 : (p + 1) * 15])
        + "がアキバの街で発動した。"
        for p in range(110)
    ]
    base_body = "\n\n".join(paragraphs)
    # Pad to >35,000 chars realistic long chapter size
    raw_text = base_body + "\n\n" + ("シロエと直継は静かに作戦を確認した。\n" * 800)
    assert len(raw_text) >= 35000

    with db_session(db_file) as conn:
        s_id = int(
            conn.execute(
                "INSERT INTO series (title, source_lang, translation_mode) VALUES ('LH Perf', 'ja', 'ln_vn')"
            ).lastrowid
        )
        v_id = int(
            conn.execute(
                "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
                (s_id,),
            ).lastrowid
        )
        ch_id = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, translated_title, raw_text, translated_text, status)
                VALUES (?, 3, 'CHAPTER.1 大災害', 'Chương 1: Đại Tai Họa', ?, 'Bản dịch thử', 'completed')
                """,
                (v_id, raw_text),
            ).lastrowid
        )

        rows_to_insert = []
        for idx, term in enumerate(matched_terms):
            status = "approved" if idx < 50 else "translated"
            rows_to_insert.append(
                (s_id, term, term, f"Thuật ngữ {idx}", "", "", "", "Skill", status, 1, 10)
            )
        for idx, term in enumerate(unmatched_terms):
            status = "ignored" if idx < 100 else "translated"
            rows_to_insert.append(
                (s_id, term, term, f"Chưa gặp {idx}", "", "", "", "Concept", status, 1, 2)
            )
        # Also insert an ignored and a new term that DO appear in raw_text -> must NEVER be returned!
        rows_to_insert.append((s_id, "シロエ", "シロエ", "Shiroe", "", "", "", "Character", "ignored", 1, 50))
        rows_to_insert.append((s_id, "直継", "直継", "Naotsugu", "", "", "", "Character", "new", 1, 50))

        conn.executemany(
            """
            INSERT INTO glossary_terms (
                series_id, source_term, normalized_key, vi_term, reading, han_viet,
                english_meaning, term_type, status, first_seen_vol, total_freq
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows_to_insert,
        )

    # 1. Default mode: ONLY approved terms (50), never translated / new / ignored
    default_res = get_chapter_proofread_data(ch_id, include_unapproved=False, db_path=db_file)
    assert len(default_res["glossary_highlights"]) == 50
    assert all(g["status"] == "approved" for g in default_res["glossary_highlights"])

    # 2. Full highlight mode (>1,500 matched terms on >35KB chapter): MUST finish in < 300ms!
    t0 = time.perf_counter()
    cold_res = get_chapter_proofread_data(ch_id, include_unapproved=True, db_path=db_file)
    cold_ms = (time.perf_counter() - t0) * 1000.0

    t1 = time.perf_counter()
    warm_res = get_chapter_proofread_data(ch_id, include_unapproved=True, db_path=db_file)
    warm_ms = (time.perf_counter() - t1) * 1000.0

    assert len(cold_res["glossary_highlights"]) == 1650
    assert len(warm_res["glossary_highlights"]) == 1650
    assert cold_ms < 300.0, f"Expected cold proofread match < 300ms, got {cold_ms:.1f}ms"
    assert warm_ms < 150.0, f"Expected warm proofread match < 150ms, got {warm_ms:.1f}ms"

    # 3. Cache self-invalidation on glossary mutation (approve '直継' and edit vi_term)
    with db_session(db_file) as conn:
        conn.execute(
            "UPDATE glossary_terms SET status = 'approved', vi_term = 'Naotsugu Chuẩn' WHERE series_id = ? AND source_term = '直継'",
            (s_id,),
        )

    updated_default = get_chapter_proofread_data(ch_id, include_unapproved=False, db_path=db_file)
    assert len(updated_default["glossary_highlights"]) == 51
    naotsugu = next(g for g in updated_default["glossary_highlights"] if g["source_term"] == "直継")
    assert naotsugu["vi_term"] == "Naotsugu Chuẩn"


def test_proofread_trie_english_and_korean_semantics(tmp_path: Path) -> None:
    db_file = tmp_path / "batch_z_langs.db"
    init_db(db_file)
    invalidate_proofread_glossary_cache()

    with db_session(db_file) as conn:
        en_s = int(
            conn.execute(
                "INSERT INTO series (title, source_lang, translation_mode) VALUES ('EN Fantasy', 'en', 'hybrid')"
            ).lastrowid
        )
        en_v = int(
            conn.execute(
                "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
                (en_s,),
            ).lastrowid
        )
        en_ch = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
                VALUES (?, 1, 'Prologue', 'His heart started beating fast. Low hp warning! The Order of the Silver Dawn arrived with full HP.', '', 'pending')
                """,
                (en_v,),
            ).lastrowid
        )
        conn.executemany(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status)
            VALUES (?, ?, ?, ?, 'Concept', 'approved')
            """,
            [
                (en_s, "Art", "Art", "Nghệ Thuật"),  # must NOT match 'heart' or 'started'
                (en_s, "HP", "HP", "Sinh Lực"),  # short <=3 case-sensitive: matches 'HP' at end
                (en_s, "MP", "MP", "Ma Lực"),  # absent
                (en_s, "Order of the Silver Dawn", "Order of the Silver Dawn", "Hội Bình Minh Bạc"),
            ],
        )

        ko_s = int(
            conn.execute(
                "INSERT INTO series (title, source_lang, translation_mode) VALUES ('KO Hunter', 'ko', 'hybrid')"
            ).lastrowid
        )
        ko_v = int(
            conn.execute(
                "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
                (ko_s,),
            ).lastrowid
        )
        ko_ch = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
                VALUES (?, 1, '1화', '오늘 헌터쇼핑몰 에서 아이템을 샀다.', '', 'pending')
                """,
                (ko_v,),
            ).lastrowid
        )
        conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status)
            VALUES (?, '헌터 쇼핑몰', '헌터 쇼핑몰', 'Cửa Hàng Thợ Săn', 'Organization', 'approved')
            """,
            (ko_s,),
        )

    en_data = get_chapter_proofread_data(en_ch, db_path=db_file)
    en_matched = {g["source_term"] for g in en_data["glossary_highlights"]}
    assert en_matched == {"HP", "Order of the Silver Dawn"}

    ko_data = get_chapter_proofread_data(ko_ch, db_path=db_file)
    ko_matched = {g["source_term"] for g in ko_data["glossary_highlights"]}
    assert ko_matched == {"헌터 쇼핑몰"}


def test_ln_vn_zero_reference_fallback_and_compact_token_breakdown(tmp_path: Path) -> None:
    db_file = tmp_path / "batch_z_tokens.db"
    init_db(db_file)

    # Ensure all seeded reference files are turned OFF (matching user's 0-active-files state)
    refs = list_reference_files(db_path=db_file)
    assert len(refs) >= 1
    for r in refs:
        update_reference_file(r["id"], is_active=False, db_path=db_file)

    cover_raw = "\n".join(
        [f"![image:img_p00{i}.jpg](images/img_p00{i}.jpg)" for i in range(1, 8)]
        + ["ログ・ホライズン１ 異世界のはじまり", "著者：橙乃ままれ　イラスト：ハラカズヒロ"]
    )
    with db_session(db_file) as conn:
        s_id = int(
            conn.execute(
                "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Log Horizon', 'ja', 'ln_vn')"
            ).lastrowid
        )
        v_id = int(
            conn.execute(
                "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Log Horizon 1')",
                (s_id,),
            ).lastrowid
        )
        ch_id = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, include_in_toc, raw_text, translated_text, status)
                VALUES (?, 1, '表紙', 0, ?, '', 'pending')
                """,
                (v_id, cover_raw),
            ).lastrowid
        )

    # 1. With all 5 reference files disabled, NEVER fallback to disk & use compact XML core (< 4,000 tokens, NOT ~43,305)
    pkg_compact = build_chapter_web_prompt(
        ch_id,
        TranslationOptions(mode="ln_vn"),
        db_path=db_file,
    )
    tb = pkg_compact["token_breakdown"]
    assert tb["reference_files_used"] == []
    assert tb["reference_tokens"] == 0
    assert "<REFERENCE_PACKS>" not in pkg_compact["system_instruction"]
    assert tb["core_profile"] == "compact"
    assert pkg_compact["estimated_tokens"] < 4000
    assert tb["core_xml_tokens"] > 1000
    assert tb["chapter_tokens"] > 0

    # 2. Explicitly opting into full master_prompt_vn.xml (~43k tokens) still works on demand
    pkg_full = build_chapter_web_prompt(
        ch_id,
        TranslationOptions(
            mode="ln_vn",
            hybrid_config=HybridOptions(use_full_master_xml=True),
        ),
        db_path=db_file,
    )
    assert pkg_full["token_breakdown"]["core_profile"] == "full"
    assert pkg_full["token_breakdown"]["reference_tokens"] == 0
    assert pkg_full["estimated_tokens"] > 40000

    # 3. Re-enabling one reference file reflects accurately in reference_tokens
    primer = next((r for r in refs if "PRIMER" in r["filename"]), refs[0])
    update_reference_file(primer["id"], is_active=True, use_in_translate=True, db_path=db_file)
    pkg_with_ref = build_chapter_web_prompt(
        ch_id,
        TranslationOptions(mode="ln_vn"),
        db_path=db_file,
    )
    assert primer["filename"] in pkg_with_ref["token_breakdown"]["reference_files_used"]
    assert pkg_with_ref["token_breakdown"]["reference_tokens"] > 1000


def test_volume_search_translated_title_and_unified_chapter_label(tmp_path: Path) -> None:
    db_file = tmp_path / "batch_z_labels.db"
    init_db(db_file)

    with db_session(db_file) as conn:
        s_id = int(
            conn.execute(
                "INSERT INTO series (title, source_lang, translation_mode) VALUES ('S-Classes', 'ko', 'hybrid')"
            ).lastrowid
        )
        v_id = int(
            conn.execute(
                "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
                (s_id,),
            ).lastrowid
        )
        ch1 = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, translated_title, raw_text, translated_text, status)
                VALUES (?, 1, '', '', '원문 1', 'Đoạn mở đầu không tiêu đề.', 'completed')
                """,
                (v_id,),
            ).lastrowid
        )
        ch3 = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, translated_title, raw_text, translated_text, status)
                VALUES (?, 3, '회귀 (1)', 'Hồi Quy (1)', '원문 3', 'Đoạn chương ba hồi quy.', 'completed')
                """,
                (v_id,),
            ).lastrowid
        )
        ch4 = int(
            conn.execute(
                """
                INSERT INTO chapters (volume_id, chapter_index, title, translated_title, raw_text, translated_text, status)
                VALUES (?, 4, 'CHAPTER.2 小さな暗殺者', 'Chương 2: Ám Sát Giả tí hon', '原文 4', 'Đoạn chương bốn ám sát giả.', 'completed')
                """,
                (v_id,),
            ).lastrowid
        )

    res = search_volume_chapters(v_id, "Đoạn", scope="translated", db_path=db_file)
    assert res["chapters_matched"] == 3
    by_id = {g["chapter_id"]: g for g in res["chapters"]}

    assert _format_chapter_display_label(by_id[ch1]) == "#1"
    assert _format_chapter_display_label(by_id[ch3]) == "#3 Hồi Quy (1)"
    assert _format_chapter_display_label(by_id[ch4]) == "#4 Chương 2: Ám Sát Giả tí hon"

    single = search_single_chapter(ch3, "hồi quy", scope="translated", db_path=db_file)
    assert single["translated_title"] == "Hồi Quy (1)"
    assert _format_chapter_display_label(single) == "#3 Hồi Quy (1)"
