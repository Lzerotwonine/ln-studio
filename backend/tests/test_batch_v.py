"""Batch V comprehensive backend test suite.

Covers all 7 backend pillars of Batch V:
1. Upgraded ko_plugin (13 S-Classes target phrases + Hanja source_note extraction) + ja/zh/en additions.
2. Versioned Custom NLP Dictionary CRUD + Global/Per-Series overrides + Rollback.
3. Glossary Bulk Actions + 5-second Undo token (restores status, type, and deleted terms + volume_glossary_freq).
4. Proofread single-chapter incremental search + Volume Find & Replace History (capped at 10) + Undo.
5. Maximal-Match Span Covering for glossary injection in build_relevant_context.
6. Relationships narrative_pronoun & condition_note (DB, API, Continuity XML, prompt context) +
   Smart sample chapter picker (skips image-only/<2000 chars, picks long + dialogue-rich) +
   Web translate temporary split_part A/B & include_drift_reminder +
   Non-Markdown asterisk protection in export_service.
7. Pre-translated .docx Import preview (Heading detection, bold/italic Markdown, skip image-only <50 chars,
   proportional paragraph-boundary split) + commit.
"""
from __future__ import annotations

import io
from pathlib import Path

import docx
import pytest
from fastapi.testclient import TestClient

from app.core.database import get_connection, init_db
from app.main import app
from app.services.continuity_service import (
    _filter_maximal_span_glossary,
    build_relevant_context,
    render_continuity_xml,
)
from app.services.export_service import _markdown_inline_to_html
from app.services.glossary_service import _build_translation_prompt
from app.services.languages import get_language_plugin
from app.services.translator_service import (
    _select_smart_sample_chapters,
    _split_text_at_paragraph_midpoint,
    build_chapter_web_prompt,
)


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "batch_v_test.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)
    return db_file


def _make_docx_bytes(items: list[tuple[str, str | list[tuple[str, bool, bool]]]]) -> bytes:
    """Create a .docx in memory. Each item is (style, text_or_runs)."""
    doc = docx.Document()
    for style, payload in items:
        if style.startswith("Heading"):
            level = int(style.split()[-1])
            doc.add_heading(str(payload), level=level)
        else:
            p = doc.add_paragraph()
            if isinstance(payload, list):
                for txt, is_bold, is_italic in payload:
                    r = p.add_run(txt)
                    r.bold = is_bold
                    r.italic = is_italic
            else:
                p.add_run(str(payload))
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 1. Multi-language NLP upgrades + Hanja source_note
# ---------------------------------------------------------------------------


def test_ko_plugin_extracts_all_13_s_classes_phrases_and_hanja_note():
    ko = get_language_plugin("ko")
    sample = (
        "그는 헌터 쇼핑몰에서 검은 요정의 이어링과 가벼운 천 허리띠를 구매했다.\n"
        "[스킬: 정신력 업 (A)]\n"
        "[스킬: 민첩 업 (B)]\n"
        "[칭호: 내 새끼가 최고 (S)]\n"
        "[칭호: 우리 애가 이렇게나 잘났다 (SS)]\n"
        "그는 불굴의 육체와 재생력, 그리고 발 구르기 스킬을 발동했다.\n"
        "흑혈염제의 [마지막 보답 (L)]과 마지막 보은(L)이 발동했다.\n"
        "길드 해연(垓埏)의 무인(武人)과 도인(道人)이 모였다.\n"
        "헌터 쇼핑몰은 다시 열렸다. 길드 해연의 대표가 말했다."
    )
    raw_terms = ko.extract_terms([sample], min_freq=1)
    terms = {t.source_term: t for t in raw_terms}
    targets = [
        "헌터 쇼핑몰",
        "검은 요정의 이어링",
        "가벼운 천 허리띠",
        "정신력 업",
        "민첩 업",
        "불굴의 육체",
        "발 구르기",
        "재생력",
        "마지막 보답",
        "흑혈염제",
        "내 새끼가 최고",
        "마지막 보은",
        "우리 애가 이렇게나 잘났다",
    ]
    missing = [t for t in targets if t not in terms]
    assert missing == [], f"Missing KO target phrases: {missing}; extracted={sorted(terms.keys())}"

    # Verify Hanja author notes extraction (captured directly on ExtractedTerm.source_note)
    all_notes = [t.source_note for t in raw_terms if t.source_note]
    assert any("垓埏" in v for v in all_notes), f"Expected 垓埏 in notes: {all_notes}"
    assert any("武人" in v for v in all_notes), f"Expected 武人 in notes: {all_notes}"
    assert any("道人" in v for v in all_notes), f"Expected 道人 in notes: {all_notes}"

    # Verify Hanja note flows into glossary translation prompt
    prompt = _build_translation_prompt(
        terms=[
            {"source_term": "해연", "freq": 5, "source_note": "Chú thích Hán tự gốc: 垓埏"},
            {"source_term": "무인", "freq": 3, "source_note": "Chú thích Hán tự gốc: 武人"},
        ],
        source_lang="ko",
        series_title="S-Classes",
        round_num=1,
    )
    assert "垓埏" in prompt
    assert "武人" in prompt


def test_ja_zh_en_plugin_skill_and_bracket_extensions():
    ja = get_language_plugin("ja")
    ja_terms = {
        t.source_term: t.freq
        for t in ja.extract_terms(["【ステータスアップ】と『再生力』を発動した。魔法耐性が高い。"], min_freq=1)
    }
    assert "ステータスアップ" in ja_terms or "再生力" in ja_terms

    zh = get_language_plugin("zh")
    zh_terms = {
        t.source_term: t.freq
        for t in zh.extract_terms(["【九天玄火诀】与《太虚剑谱》现世，功法：焚天掌。"], min_freq=1)
    }
    assert "九天玄火诀" in zh_terms
    assert "太虚剑谱" in zh_terms

    en = get_language_plugin("en")
    en_terms = {
        t.source_term: t.freq
        for t in en.extract_terms(
            ["He cast [Mana Boost] and gained Fire Resistance and Soul Regeneration in the Silver Spire."],
            min_freq=1,
        )
    }
    assert "Mana Boost" in en_terms
    assert "Fire Resistance" in en_terms
    assert "Soul Regeneration" in en_terms


# ---------------------------------------------------------------------------
# 2. Versioned Custom NLP Dictionary + Rollback
# ---------------------------------------------------------------------------


def test_custom_nlp_dictionary_crud_and_rollback(isolated_db):
    client = TestClient(app)

    r0 = client.get("/api/nlp-dict", params={"lang": "ko"})
    assert r0.status_code == 200
    d0 = r0.json()
    assert d0["custom_heads"] == []
    assert d0["custom_stopwords"] == []

    # Save version 1
    r1 = client.put(
        "/api/nlp-dict",
        json={
            "lang": "ko",
            "series_id": None,
            "custom_heads": ["마정석", "길드장"],
            "custom_stopwords": ["테스트중지"],
            "note": "Add hunter terms",
        },
    )
    assert r1.status_code == 200
    d1 = r1.json()
    assert "마정석" in d1["custom_heads"]
    assert "테스트중지" in d1["custom_stopwords"]
    assert len(d1["versions"]) >= 1
    v1_id = d1["versions"][0]["id"]

    # Save version 2 overwriting
    r2 = client.put(
        "/api/nlp-dict",
        json={
            "lang": "ko",
            "series_id": None,
            "custom_heads": ["다른단어"],
            "custom_stopwords": [],
            "note": "Overwrite",
        },
    )
    assert r2.status_code == 200
    assert r2.json()["custom_heads"] == ["다른단어"]

    # Rollback to v1
    rb = client.post(
        "/api/nlp-dict/rollback",
        json={"lang": "ko", "series_id": None, "version_id": v1_id, "to_default": False},
    )
    assert rb.status_code == 200
    assert "마정석" in rb.json()["custom_heads"]
    assert "테스트중지" in rb.json()["custom_stopwords"]

    # Rollback to factory default
    rb_def = client.post(
        "/api/nlp-dict/rollback",
        json={"lang": "ko", "series_id": None, "version_id": None, "to_default": True},
    )
    assert rb_def.status_code == 200
    assert rb_def.json()["custom_heads"] == []
    assert rb_def.json()["custom_stopwords"] == []


# ---------------------------------------------------------------------------
# 3. Glossary Bulk Actions + Undo Token
# ---------------------------------------------------------------------------


def test_glossary_bulk_status_and_delete_undo(isolated_db):
    client = TestClient(app)
    s = client.post(
        "/api/series",
        json={"title": "Undo Series", "source_lang": "ko", "translation_mode": "hybrid"},
    ).json()
    sid = s["id"]
    vol = client.post(
        f"/api/series/{sid}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()
    vid = vol["id"]

    t1 = client.post(
        f"/api/series/{sid}/glossary",
        json={"source_term": "해연", "vi_term": "Hải Diên", "status": "translated", "first_seen_vol": 1},
    ).json()
    t2 = client.post(
        f"/api/series/{sid}/glossary",
        json={"source_term": "세성", "vi_term": "Thế Tinh", "status": "translated", "first_seen_vol": 1},
    ).json()

    # Record volume freq to ensure delete-undo restores it too
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO volume_glossary_freq (volume_id, term_id, freq) VALUES (?, ?, ?)",
            (vid, t1["id"], 7),
        )
        conn.commit()

    # Bulk status change -> ignored
    bulk_st = client.post(
        "/api/glossary/bulk-status",
        json={"series_id": sid, "term_ids": [t1["id"], t2["id"]], "status": "ignored"},
    )
    assert bulk_st.status_code == 200
    st_body = bulk_st.json()
    assert st_body["updated"] == 2
    assert st_body["undo_token"]

    # Verify changed
    items = client.get(f"/api/series/{sid}/glossary").json()["items"]
    assert all(it["status"] == "ignored" for it in items)

    # Undo bulk status -> restores 'translated'
    undo1 = client.post(f"/api/glossary/undo/{st_body['undo_token']}")
    assert undo1.status_code == 200
    assert undo1.json()["restored"] == 2
    items_after = client.get(f"/api/series/{sid}/glossary").json()["items"]
    assert all(it["status"] == "translated" for it in items_after)

    # Bulk delete -> undo restores term + volume_glossary_freq
    bulk_del = client.post(
        "/api/glossary/bulk-delete",
        json={"series_id": sid, "term_ids": [t1["id"]]},
    )
    assert bulk_del.status_code == 200
    del_token = bulk_del.json()["undo_token"]
    assert del_token
    assert len(client.get(f"/api/series/{sid}/glossary").json()["items"]) == 1

    undo_del = client.post(f"/api/glossary/undo/{del_token}")
    assert undo_del.status_code == 200
    assert undo_del.json()["restored"] == 1
    assert len(client.get(f"/api/series/{sid}/glossary").json()["items"]) == 2
    with get_connection() as conn:
        row = conn.execute(
            "SELECT freq FROM volume_glossary_freq WHERE volume_id = ? AND term_id = ?",
            (vid, t1["id"]),
        ).fetchone()
        assert row is not None and row["freq"] == 7


# ---------------------------------------------------------------------------
# 4. Single-chapter search & Volume Replace History + Undo (cap 10)
# ---------------------------------------------------------------------------


def test_single_chapter_search_and_volume_replace_history_undo(isolated_db):
    client = TestClient(app)
    sid = client.post(
        "/api/series",
        json={"title": "Search Series", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    vid = client.post(
        f"/api/series/{sid}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    with get_connection() as conn:
        cur = conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
            VALUES (?, 1, 'Ch 1', '原作のテスト', 'Anh ấy bước vào hội quán. Anh ấy cười.', 'completed')
            """,
            (vid,),
        )
        ch1_id = cur.lastrowid
        conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
            VALUES (?, 2, 'Ch 2', '原作二', 'Anh ấy rời khỏi hội quán.', 'completed')
            """,
            (vid,),
        )
        conn.commit()

    # Incremental single-chapter search
    sc = client.post(
        f"/api/chapters/{ch1_id}/search",
        json={"query": "Anh ấy", "scope": "translated"},
    )
    assert sc.status_code == 200
    sc_data = sc.json()
    assert sc_data["match_count"] == 2
    assert sc_data["chapter_id"] == ch1_id

    # Volume replace -> records replace_history
    rep = client.post(
        f"/api/volumes/{vid}/find-replace",
        json={
            "find_text": "Anh ấy",
            "replace_text": "Hắn",
            "dry_run": False,
            "scope": "translated",
        },
    )
    assert rep.status_code == 200
    assert rep.json()["total_matches"] == 3
    assert rep.json()["history_id"] is not None

    hist_resp = client.get(f"/api/volumes/{vid}/replace-history").json()
    hist = hist_resp["items"]
    assert len(hist) == 1
    hid = hist[0]["id"]
    assert hist[0]["find_text"] == "Anh ấy"
    assert hist[0]["replace_text"] == "Hắn"

    # Undo replace -> restores both chapters cleanly
    undo_rep = client.post(f"/api/volumes/{vid}/replace-history/{hid}/undo")
    assert undo_rep.status_code == 200
    assert undo_rep.json()["restored_chapters"] == 2

    pr = client.get(f"/api/chapters/{ch1_id}/proofread").json()
    assert "Anh ấy bước vào hội quán." in pr["translated_text"]

    # Verify history cap at 10 entries
    for i in range(12):
        find_t = "Anh ấy" if i % 2 == 0 else "Hắn"
        rep_t = "Hắn" if i % 2 == 0 else "Anh ấy"
        client.post(
            f"/api/volumes/{vid}/find-replace",
            json={"find_text": find_t, "replace_text": rep_t, "dry_run": False, "scope": "translated"},
        )
    hist_all = client.get(f"/api/volumes/{vid}/replace-history").json()["items"]
    assert len(hist_all) <= 10


# ---------------------------------------------------------------------------
# 5. Maximal-Match Span Covering for Glossary Injection
# ---------------------------------------------------------------------------


def test_maximal_match_span_covering_suppresses_contained_subterms():
    terms = [
        {"id": 1, "source_term": "신인 헌터", "vi_term": "Thợ săn tân binh"},
        {"id": 2, "source_term": "신인", "vi_term": "Tân binh"},
        {"id": 3, "source_term": "헌터", "vi_term": "Thợ săn"},
    ]
    # Only compound appears -> suppress both subterms
    text_compound_only = "그는 신인 헌터로 등록했다."
    kept1 = _filter_maximal_span_glossary(terms, text_compound_only, "ko")
    kept1_sources = {t["source_term"] for t in kept1}
    assert kept1_sources == {"신인 헌터"}

    # Compound + standalone '헌터' -> keep compound AND '헌터', still suppress '신인'
    text_with_standalone = "그는 신인 헌터로 등록했고, 베테랑 헌터와 만났다."
    kept2 = _filter_maximal_span_glossary(terms, text_with_standalone, "ko")
    kept2_sources = {t["source_term"] for t in kept2}
    assert kept2_sources == {"신인 헌터", "헌터"}


# ---------------------------------------------------------------------------
# 6. Narrative Pronoun + Condition Note, Smart Sample Picker, Web Split A/B & Asterisks
# ---------------------------------------------------------------------------


def test_relationships_narrative_pronoun_and_condition_note_flow(isolated_db):
    client = TestClient(app)
    sid = client.post(
        "/api/series",
        json={"title": "Rel Series", "source_lang": "ko", "translation_mode": "hybrid"},
    ).json()["id"]
    vid = client.post(
        f"/api/series/{sid}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    c1 = client.post(
        f"/api/series/{sid}/characters",
        json={"canonical_name": "유진", "display_name": "Yoojin", "volume_id": vid},
    ).json()
    c2 = client.post(
        f"/api/series/{sid}/characters",
        json={"canonical_name": "유현", "display_name": "Yoohyun", "volume_id": vid},
    ).json()

    rel = client.post(
        f"/api/series/{sid}/relationships",
        json={
            "source_char_id": c1["id"],
            "target_char_id": c2["id"],
            "valid_from_vol": 1,
            "pair_pronoun": "Anh-Em",
            "narrative_pronoun": "gã / hắn",
            "condition_note": "chỉ gọi Tôi-Cậu trước mặt Hội trưởng",
            "is_locked": True,
            "needs_review": False,
        },
    )
    assert rel.status_code == 201
    rel_data = rel.json()
    assert rel_data["narrative_pronoun"] == "gã / hắn"
    assert rel_data["condition_note"] == "chỉ gọi Tôi-Cậu trước mặt Hội trưởng"

    # XML & relevant context must include both fields
    _fname, xml = render_continuity_xml(vid)
    assert 'narrative_pronoun="gã / hắn"' in xml
    assert 'condition="chỉ gọi Tôi-Cậu trước mặt Hội trưởng"' in xml

    ctx = build_relevant_context(vid, "유진과 유현이 대화했다.")
    assert len(ctx["matched_relationships"]) >= 1
    m_rel = ctx["matched_relationships"][0]
    assert m_rel["narrative_pronoun"] == "gã / hắn"
    assert m_rel["condition_note"] == "chỉ gọi Tôi-Cậu trước mặt Hội trưởng"
    assert "gã / hắn" in ctx.get("xml_snippet", "") or "gã / hắn" in str(ctx)


def test_smart_sample_chapter_picker_and_web_split_and_asterisk_protection(isolated_db):
    client = TestClient(app)
    sid = client.post(
        "/api/series",
        json={"title": "Sample Series", "source_lang": "ko", "translation_mode": "hybrid"},
    ).json()["id"]
    vid = client.post(
        f"/api/series/{sid}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    long_narrative = "\n\n".join(
        [("가나다라마바사아자차카타파하 " * 65).strip() for _ in range(4)]
    )  # 4 paragraphs, ~3900 chars, no dialogue
    long_dialogue = ('"안녕!" 그가 말했다. "정말이야?" 그녀가 답했다.\n' * 100).strip()  # ~3200 chars, rich dialogue

    with get_connection() as conn:
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 1, 'Bìa', '![cover](/media/1.png)')",
            (vid,),
        )
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 2, 'Mở đầu ngắn', 'Ngắn thôi.')",
            (vid,),
        )
        cur3 = conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 3, 'Chương 1', ?)",
            (vid, long_narrative),
        )
        ch3_id = cur3.lastrowid
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 4, 'Chương 2', ?)",
            (vid, long_dialogue),
        )
        conn.commit()

    with get_connection() as conn:
        rows = conn.execute(
            "SELECT chapter_index, title, raw_text FROM chapters WHERE volume_id = ? ORDER BY chapter_index",
            (vid,),
        ).fetchall()
    selected = _select_smart_sample_chapters(rows)
    assert len(selected) == 2
    used_titles = [m["title"] for m in selected]
    assert "Chương 1" in used_titles
    assert "Chương 2" in used_titles
    assert all(m["chapter_index"] in (3, 4) for m in selected)

    # Temporary Web split A / B does not mutate DB
    part_a, part_b, split_idx = _split_text_at_paragraph_midpoint(
        "Đoạn 1\n\nĐoạn 2\n\nĐoạn 3\n\nĐoạn 4"
    )
    assert split_idx >= 1
    assert "Đoạn 1" in part_a and "Đoạn 4" in part_b
    assert part_a != part_b

    wp_a_resp = client.post(
        f"/api/chapters/{ch3_id}/web-prompt",
        json={"mode": "hybrid", "split_part": "A", "include_drift_reminder": True},
    )
    wp_b_resp = client.post(
        f"/api/chapters/{ch3_id}/web-prompt",
        json={"mode": "hybrid", "split_part": "B", "include_drift_reminder": True},
    )
    assert wp_a_resp.status_code == 200 and wp_b_resp.status_code == 200
    wp_a = wp_a_resp.json()
    wp_b = wp_b_resp.json()
    assert wp_a["split_part"] == "A"
    assert wp_b["split_part"] == "B"
    assert "Phần A" in wp_a["user_prompt"] or "PHẦN A" in wp_a["user_prompt"]
    assert "Phần B" in wp_b["user_prompt"] or "PHẦN B" in wp_b["user_prompt"]
    assert "chống lệch" in wp_a["user_prompt"].lower() or "xưng hô" in wp_a["user_prompt"].lower()

    # Non-Markdown asterisk protection in export_service
    html_math = _markdown_inline_to_html("Tốc độ tăng 3 * 5 = 15 và A*B*C bình thường")
    assert "<em>" not in html_math and "<strong>" not in html_math
    html_valid = _markdown_inline_to_html("Đây là **chữ đậm** và *chữ nghiêng* chuẩn.")
    assert "<strong>chữ đậm</strong>" in html_valid
    assert "<em>chữ nghiêng</em>" in html_valid


# ---------------------------------------------------------------------------
# 7. Pre-translated .docx Import (Preview + Commit)
# ---------------------------------------------------------------------------


def test_docx_translation_import_preview_and_commit(isolated_db):
    client = TestClient(app)
    sid = client.post(
        "/api/series",
        json={"title": "Docx Import Series", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    vid = client.post(
        f"/api/series/{sid}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    with get_connection() as conn:
        # Ch 1: image-only (< 50 chars) -> should be auto-skipped!
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 1, 'Minh họa', '![img](/media/a.jpg)')",
            (vid,),
        )
        c2 = conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 2, 'Chương 1', ?)",
            (vid, "これは第一章の本文です。" * 12),
        ).lastrowid
        c3 = conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 3, 'Chương 2', ?)",
            (vid, "これは第二章の本文です。" * 12),
        ).lastrowid
        conn.commit()

    docx_bytes = _make_docx_bytes(
        [
            ("Heading 1", "Chương 1: Khởi đầu mới"),
            (
                "Normal",
                [
                    ("Cậu bước vào ", False, False),
                    ("vương đô", True, False),
                    (" trong làn sương ", False, False),
                    ("mờ ảo", False, True),
                    (" với mức 3 * 5 = 15.", False, False),
                ],
            ),
            ("Heading 1", "Chương 2: Cuộc gặp gỡ"),
            ("Normal", "Họ bắt tay nhau và mỉm cười."),
        ]
    )

    prev = client.post(
        f"/api/volumes/{vid}/import-translations/preview",
        files={
            "file": (
                "ban_dich.docx",
                docx_bytes,
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            )
        },
    )
    assert prev.status_code == 200
    pdata = prev.json()
    assert len(pdata["sections"]) == 2
    assert pdata["skipped_image_chapters"] == 1
    assert pdata["raw_chapters"][0]["is_image_only"] is True
    pair_by_ch = {p["chapter_id"]: p for p in pdata["suggested_pairs"]}
    assert pair_by_ch[c2]["section_index"] == 0
    assert pair_by_ch[c3]["section_index"] == 1

    # Commit with paired items
    commit_items = [
        {"chapter_id": p["chapter_id"], "translated_text": p["translated_text"]}
        for p in pdata["suggested_pairs"]
        if p["translated_text"].strip()
    ]
    com = client.post(
        f"/api/volumes/{vid}/import-translations/commit",
        json={"items": commit_items},
    )
    assert com.status_code == 200
    cdata = com.json()
    assert cdata["updated_chapters"] == 2

    pr2 = client.get(f"/api/chapters/{c2}/proofread").json()
    assert "**vương đô**" in pr2["translated_text"]
    assert "*mờ ảo*" in pr2["translated_text"]
    assert "3 * 5 = 15" in pr2["translated_text"]
