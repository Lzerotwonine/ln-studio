"""Batch X comprehensive backend test suite.

Covers all backend pillars of Batch X:
1. Upgraded Japanese glossary extractor (`ja_plugin.py`):
   - Contiguous noun compounds (`直継`, `拘束呪文`, `攻撃呪文`, `攻撃魔法`, `補助魔法`, `状態異常`,
     `再使用規制時間`, `棘茨イタチ`, `太刀`, `小太刀`, `付与術師`, `守護戦士`).
   - Hiragana furigana stripping vs Katakana ateji extraction (`Base（Katakana）` + `Base` + `Katakana`,
     including vertical-print full-size katakana like `エンチヤンター`, `バツドステータス`, `リキヤスト・タイム`).
   - `AのB` noun compounds (`アキバの街`, `魔法の矢`, `スモールストーンの薬草園`).
   - Strict single-char Kanji noise elimination (`直`, `継`, `太`, `同`, `対`, `者`, `訳`, `辺`, `実`, `形`)
     and expanded stopwords (`彼女`, `一応`, `普段`, ...).
2. Clean DOCX & EPUB export Table of Contents:
   - Never auto-prefixes `Chương N:`.
   - `is_continuation = 1` flows seamlessly into parent chapter without Heading 1 or page break.
   - `include_in_toc = 0` or empty title outputs images/text (if any) without Heading 1 / TOC entry.
3. Smart parent-group 1-to-many translation import (EPUB & TXT raw + DOCX translation):
   - Auto-groups parent chapters (`is_continuation`), skips auxiliary cover/colophon (`表紙`, `奥付`)
     so Prologue isn't mis-paired onto cover (`56x`), and splits multi-part chapters proportionally.
   - TXT heading parser recognizes `CHAPTER.1　大災害` and `［あとがき］` while merging leading TOC block.
4. `raw_` vs `tr_` image classification & `sync_volume_images` self-healing (never downgrading `translated` -> `raw`).
5. Translation-aware Split & Merge + blank chapter title support.
"""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

import docx
import pytest
from ebooklib import epub
from fastapi.testclient import TestClient
from PIL import Image

from app.core.database import get_connection, init_db
from app.main import app
from app.services.epub_service import get_volume_media_dir, parse_txt_bytes
from app.services.export_service import export_volume_docx, export_volume_epub
from app.services.languages.ja_plugin import JapanesePlugin
from app.services.media_service import sync_volume_images


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "batch_x_test.db"
    media_dir = tmp_path / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    monkeypatch.setenv("LN_STUDIO_MEDIA_DIR", str(media_dir))
    init_db(db_file)
    return db_file, media_dir


def _make_img(w: int, h: int, fmt: str = "PNG", color=(100, 150, 220)) -> bytes:
    img = Image.new("RGB", (w, h), color)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 1. Upgraded Japanese glossary extractor (`ja_plugin.py`)
# ---------------------------------------------------------------------------


def test_ja_plugin_log_horizon_prologue_accuracy_and_noise_elimination():
    sample = (
        "「直継（なおつぐ）。右前方、注意っ！」\n"
        "シロエの言葉に直継は叫び返すと、鈍い銀色の盾を掲げて〈人喰い草（トリフイド）〉をたたき落とす。\n"
        "「主君っ」左から突出してきた緑色の蔦（つた）を牽制（けんせい）したアカツキは小太刀と太刀を構えた。\n"
        "直継は守護戦士（ガーデイアン）であり、アカツキは暗殺者（アサシン）である。\n"
        "シロエは付与術師（エンチヤンター）として、なんと杖（スタツフ）〈思慮する木菟の杖〉を掲げた。\n"
        "拘束呪文と攻撃呪文、攻撃魔法と補助魔法、さらに状態異常（バツドステータス）を使い分ける。\n"
        "再使用規制時間（リキヤスト・タイム）を確認しながら、アキバの街の北、スモールストーンの薬草園を進む。\n"
        "茂みから棘茨イタチ（ブライアーウイーゼル）と毒翅蛾（ヴエノムモス）と雷蹄鹿（サンダー・エルク）が現れた。\n"
        "シロエが放った魔法の矢が命中した。魔法の矢は正確に敵を貫いた。\n"
        "直継は笑い、直継は盾を構えた。直継とシロエはアキバの街へ戻ることを決めた。\n"
        # Deliberate single-char & stopword repetitions that used to leak under freq >= 5
        "彼女は一応、普段通りに同じ対訳を辺りに並べた。実際の形は同じで、同条件の対比に訳がある者だった。\n"
        "彼女は一応、普段通りに同じ対訳を辺りに並べた。実際の形は同じで、同条件の対比に訳がある者だった。\n"
        "彼女は一応、普段通りに同じ対訳を辺りに並べた。実際の形は同じで、同条件の対比に訳がある者だった。\n"
        "彼女は一応、普段通りに同じ対訳を辺りに並べた。実際の形は同じで、同条件の対比に訳がある者だった。\n"
        "彼女は一応、普段通りに同じ対訳を辺りに並べた。実際の形は同じで、同条件の対比に訳がある者だった。\n"
        "彼女は一応、普段通りに同じ対訳を辺りに並べた。実際の形は同じで、同条件の対比に訳がある者だった。\n"
    )
    plugin = JapanesePlugin()
    extracted = plugin.extract_terms([sample], min_freq=1)
    by_term = {e.source_term: e.freq for e in extracted}

    required_terms = [
        "直継",
        # 9+ Kanji(Katakana) ateji compounds + standalone Katakana readings
        "人喰い草（トリフイド）",
        "トリフイド",
        "付与術師（エンチヤンター）",
        "エンチヤンター",
        "守護戦士（ガーデイアン）",
        "ガーデイアン",
        "暗殺者（アサシン）",
        "アサシン",
        "杖（スタツフ）",
        "スタツフ",
        "状態異常（バツドステータス）",
        "バツドステータス",
        "再使用規制時間（リキヤスト・タイム）",
        "リキヤスト・タイム",
        "棘茨イタチ（ブライアーウイーゼル）",
        "ブライアーウイーゼル",
        "毒翅蛾（ヴエノムモス）",
        "ヴエノムモス",
        "雷蹄鹿（サンダー・エルク）",
        "サンダー・エルク",
        # Multi-morpheme noun compounds
        "拘束呪文",
        "攻撃呪文",
        "攻撃魔法",
        "補助魔法",
        "状態異常",
        "再使用規制時間",
        "棘茨イタチ",
        "太刀",
        "小太刀",
        "付与術師",
        "守護戦士",
        # AのB compounds
        "アキバの街",
        "魔法の矢",
        "スモールストーンの薬草園",
        "思慮する木菟の杖",
    ]
    missing = [t for t in required_terms if t not in by_term]
    assert missing == [], f"Missing required JA terms: {missing}\nGot: {sorted(by_term.keys())}"

    # Verify single-char noise & stopwords are eliminated
    forbidden_noise = ["直", "継", "太", "同", "対", "者", "訳", "辺", "実", "形", "彼女", "一応", "普段"]
    leaked = [t for t in forbidden_noise if t in by_term]
    assert leaked == [], f"Leaked forbidden JA noise terms: {leaked}"


# ---------------------------------------------------------------------------
# 2. Clean DOCX & EPUB export TOC (`is_continuation` & `include_in_toc`)
# ---------------------------------------------------------------------------


def test_export_docx_and_epub_clean_toc_without_auto_prefix(isolated_env):
    client = TestClient(app)
    s_id = client.post(
        "/api/series",
        json={"title": "Log Horizon Export Test", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    # Seed realistic structure:
    # #1 Cover (include_in_toc=0, has image/short preamble)
    # #2 Prologue (include_in_toc=1, translated_title='Mở đầu')
    # #3 Ch1 Part 1 (include_in_toc=1, translated_title='Chương 1: Đại Tai Họa')
    # #4 Ch1 Part 2 (is_continuation=1, translated_title='')
    # #5 Ch1 Part 3 (is_continuation=1, translated_title='')
    # #6 Afterword (include_in_toc=1, translated_title='Lời bạt')
    # #7 Colophon (include_in_toc=0, empty translation)
    with get_connection() as conn:
        rows = [
            (1, "表紙", "", 0, 0, "表紙", "Chưa một ai trong dị giới này từng băng qua khoảng cách đó."),
            (2, "プロローグ", "Mở đầu", 0, 1, "プロローグ本文", "Shiroe và Naotsugu chiến đấu trong khu rừng."),
            (3, "CHAPTER.1 大災害", "Chương 1: Đại Tai Họa", 0, 1, "Ch1 P1", "Đoạn đầu tiên của Chương 1."),
            (4, "CHAPTER.1 大災害 (Phần 2)", "", 1, 0, "Ch1 P2", "Đoạn nối tiếp thứ hai của Chương 1."),
            (5, "CHAPTER.1 大災害 (Phần 3)", "", 1, 0, "Ch1 P3", "Đoạn nối tiếp thứ ba của Chương 1."),
            (6, "あとがき", "Lời bạt", 0, 1, "あとがき本文", "Cảm ơn bạn đọc đã theo dõi tập một."),
            (7, "奥付", "", 0, 0, "奥付", ""),
        ]
        for idx, raw_t, tr_t, is_cont, inc_toc, raw_b, tr_b in rows:
            conn.execute(
                """
                INSERT INTO chapters (
                    volume_id, chapter_index, title, translated_title,
                    is_continuation, include_in_toc, raw_text, translated_text, status
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed')
                """,
                (v_id, idx, raw_t, tr_t, is_cont, inc_toc, raw_b, tr_b),
            )
        conn.commit()

    # Check DOCX headings (Table of Contents)
    _fn, docx_bytes = export_volume_docx(v_id)
    doc = docx.Document(io.BytesIO(docx_bytes))
    headings = [p.text for p in doc.paragraphs if p.style and p.style.name == "Heading 1"]
    assert headings == ["Mở đầu", "Chương 1: Đại Tai Họa", "Lời bạt"], f"Unexpected DOCX TOC: {headings}"

    all_text = "\n".join(p.text for p in doc.paragraphs)
    # Continuation paragraphs and cover preamble text MUST be present in body!
    assert "Chưa một ai trong dị giới này" in all_text
    assert "Đoạn đầu tiên của Chương 1." in all_text
    assert "Đoạn nối tiếp thứ hai của Chương 1." in all_text
    assert "Đoạn nối tiếp thứ ba của Chương 1." in all_text
    assert "[Chương này chưa có bản dịch.]" not in all_text
    assert "Chương 6: Lời bạt" not in all_text

    # Check EPUB TOC
    _efn, epub_bytes = export_volume_epub(v_id)
    with zipfile.ZipFile(io.BytesIO(epub_bytes), "r") as zf:
        ncx_name = next(n for n in zf.namelist() if n.endswith("toc.ncx"))
        ncx_xml = zf.read(ncx_name).decode("utf-8")
    assert "Mở đầu" in ncx_xml
    assert "Chương 1: Đại Tai Họa" in ncx_xml
    assert "Lời bạt" in ncx_xml
    assert "Phần 2" not in ncx_xml
    assert "奥付" not in ncx_xml
    assert "Chương 6:" not in ncx_xml


# ---------------------------------------------------------------------------
# 3 & 4. Smart parent-group 1-to-many import + raw_ vs tr_ image classification
# ---------------------------------------------------------------------------


def _make_lh_like_epub() -> bytes:
    book = epub.EpubBook()
    book.set_identifier("lh-x-test")
    book.set_title("Log Horizon X")
    book.set_language("ja")
    book.add_item(epub.EpubItem(uid="c_img", file_name="images/cover.jpg", media_type="image/jpeg", content=_make_img(500, 800, "JPEG", (180, 60, 60))))
    book.add_item(epub.EpubItem(uid="ch1_img", file_name="images/ch1_title.jpg", media_type="image/jpeg", content=_make_img(500, 800, "JPEG", (60, 180, 60))))

    def _doc(uid: str, fn: str, title: str, body: str) -> epub.EpubHtml:
        it = epub.EpubHtml(title=title, file_name=fn, lang="ja")
        it.set_content(f"<html><body>{body}</body></html>")
        it.id = uid
        book.add_item(it)
        return it

    d_cov = _doc("cov", "xhtml/cover.xhtml", "表紙", '<p><img src="../images/cover.jpg"/></p><p>' + "電子書籍版のご注意。" * 25 + "</p>")
    d_pro = _doc("pro", "xhtml/pro.xhtml", "プロローグ", "<p>" + "シロエと直継は森を進んだ。" * 100 + "</p>")
    # Title card image-only page for CHAPTER.1 (just like real Log Horizon!) + long body split across 3 parts (> 10,000 chars)
    d_c1_card = _doc("c1_card", "xhtml/c1_card.xhtml", "CHAPTER.1 大災害", '<p><img src="../images/ch1_title.jpg"/></p>')
    d_c1_body = _doc(
        "c1_body",
        "xhtml/c1_body.xhtml",
        "CHAPTER.1",
        "".join(f"<p>段落{i}：大災害の夜、アキバの街は静まり返っていた。冒険者たちは戸惑いながらも集まった。</p>" for i in range(1, 240)),
    )
    d_after = _doc("after", "xhtml/after.xhtml", "あとがき", "<p>" + "読んでくれてありがとう。" * 30 + "</p>")
    d_col = _doc("col", "xhtml/col.xhtml", "奥付", "<p>" + "株式会社エンターブレイン発行。" * 15 + "</p>")

    book.toc = (
        epub.Link("xhtml/cover.xhtml", "表紙", "t1"),
        epub.Link("xhtml/pro.xhtml", "プロローグ", "t2"),
        epub.Link("xhtml/c1_card.xhtml", "CHAPTER.1 大災害", "t3"),
        epub.Link("xhtml/after.xhtml", "あとがき", "t4"),
        epub.Link("xhtml/col.xhtml", "奥付", "t5"),
    )
    book.spine = [d_cov, d_pro, d_c1_card, d_c1_body, d_after, d_col]
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    buf = io.BytesIO()
    epub.write_epub(buf, book)
    return buf.getvalue()


def _make_lh_like_tr_docx() -> bytes:
    doc = docx.Document()
    # Short preamble before Heading 1 + embedded translated image
    doc.add_paragraph("Chưa một ai trong dị giới này từng băng qua khoảng cách giữa Akiba và Susukino.")
    doc.add_heading("Mở đầu", level=1)
    for i in range(1, 16):
        doc.add_paragraph(f"Đoạn mở đầu {i}: Shiroe và Naotsugu tiến sâu vào khu rừng đầy quái vật.")
    doc.add_heading("Chương 1: Đại Tai Họa", level=1)
    # Add an inline translated image inside Chapter 1
    p_img = doc.add_paragraph()
    p_img.add_run().add_picture(io.BytesIO(_make_img(600, 900, "PNG", (50, 90, 200))))
    for i in range(1, 180):
        doc.add_paragraph(
            f"Đoạn chương 1 số {i}: Vào đêm Đại Tai Họa, thành phố Akiba rơi vào tĩnh lặng kỳ lạ khi các nhà mạo hiểm tập hợp lại."
        )
    doc.add_heading("Lời bạt", level=1)
    for i in range(1, 8):
        doc.add_paragraph(f"Lời bạt {i}: Cảm ơn các bạn đã ủng hộ bộ truyện Log Horizon tập một.")
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def test_smart_parent_group_import_and_raw_vs_translated_image_classification(isolated_env):
    client = TestClient(app)
    s_id = client.post(
        "/api/series",
        json={"title": "Log Horizon Smart Import", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    # Import raw EPUB (threshold=5000 -> CHAPTER.1 auto-splits into multiple continuation parts)
    imp = client.post(
        f"/api/volumes/{v_id}/import",
        files={"file": ("lh.epub", _make_lh_like_epub(), "application/epub+zip")},
        data={"split_mode": "epub_chapters", "auto_split_long": "true", "long_chapter_threshold": "5000"},
    )
    assert imp.status_code == 201, imp.text
    chs = client.get(f"/api/volumes/{v_id}/chapters").json()
    assert len(chs) >= 6  # Cover + Prologue + >=2 parts of Ch1 + Afterword + Colophon
    assert chs[0]["include_in_toc"] is False  # 表紙
    assert chs[-1]["include_in_toc"] is False  # 奥付
    ch1_parts = [c for c in chs if "CHAPTER.1" in c["title"]]
    assert len(ch1_parts) >= 2
    assert ch1_parts[0]["is_continuation"] is False
    assert all(p["is_continuation"] is True for p in ch1_parts[1:])

    # Preview DOCX translation -> MUST auto-pair Prologue->プロローグ, Ch1->ALL parts of CHAPTER.1, Afterword->あとがき
    prev_res = client.post(
        f"/api/volumes/{v_id}/import-translations/preview",
        files={"file": ("lh_tr.docx", _make_lh_like_tr_docx(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
    )
    assert prev_res.status_code == 200, prev_res.text
    prev = prev_res.json()
    assert prev["used_proportional_split"] is True

    pairs_by_idx = {p["chapter_index"]: p for p in prev["suggested_pairs"]}
    # #2 プロローグ MUST match Mở đầu (NOT Chương 1!)
    assert pairs_by_idx[2]["translated_title"] == "Mở đầu"
    # Every part of CHAPTER.1 MUST receive non-empty split translation with sane char_ratio (not 56x or 0!)
    for idx_in_ch1, ch_part in enumerate(ch1_parts):
        p = pairs_by_idx[ch_part["chapter_index"]]
        assert p["translated_chars"] > 200
        assert p["split_part"].startswith(f"Phần {idx_in_ch1 + 1}/")
        assert 0.5 < p["char_ratio"] < 5.0
        if idx_in_ch1 == 0:
            assert p["translated_title"] == "Chương 1: Đại Tai Họa"
        else:
            assert p["translated_title"] == ""

    # Commit all paired items
    commit_items = [
        {
            "chapter_id": p["chapter_id"],
            "translated_text": p["translated_text"],
            "translated_title": p["translated_title"],
        }
        for p in prev["suggested_pairs"]
        if p["translated_text"].strip()
    ]
    c_res = client.post(
        f"/api/volumes/{v_id}/import-translations/commit",
        json={"items": commit_items, "prepend_title_to_body": False},
    )
    assert c_res.status_code == 200, c_res.text
    assert c_res.json()["updated_chapters"] >= 5

    # Verify Image Shelf strictly separates raw vs translated images!
    imgs = client.get(f"/api/volumes/{v_id}/images").json()
    assert imgs["raw_count"] == 2  # cover.jpg + ch1_title.jpg (both raw_*)
    assert imgs["translated_count"] == 1  # inline PNG from DOCX (tr_*)
    raw_items = [it for it in imgs["items"] if it["side"] == "raw"]
    tr_items = [it for it in imgs["items"] if it["side"] == "translated"]
    assert all(it["filename"].startswith("raw_") for it in raw_items)
    assert all(it["filename"].startswith("tr_") for it in tr_items)

    # Also test legacy self-healing: drop a legacy translated-only file (no tr_ prefix) into DB as side='raw',
    # reference it ONLY in translated_text, run sync_volume_images -> MUST auto-heal to side='translated'!
    media_dir = get_volume_media_dir(v_id)
    legacy_fname = "image99_abcdef12.png"
    (media_dir / legacy_fname).write_bytes(_make_img(300, 400, "PNG"))
    with get_connection() as conn:
        conn.execute(
            """
            INSERT INTO volume_images (volume_id, chapter_id, side, filename, original_name, display_order)
            VALUES (?, ?, 'raw', ?, ?, 99)
            """,
            (v_id, ch1_parts[0]["id"], legacy_fname, legacy_fname),
        )
        conn.execute(
            "UPDATE chapters SET translated_text = translated_text || ? WHERE id = ?",
            (f"\n\n![image:{legacy_fname}](images/{legacy_fname})", ch1_parts[0]["id"]),
        )
        conn.commit()
    sync_volume_images(v_id)
    imgs_after = client.get(f"/api/volumes/{v_id}/images").json()
    healed = next(it for it in imgs_after["items"] if it["filename"] == legacy_fname)
    assert healed["side"] == "translated"
    assert imgs_after["translated_count"] == 2
    assert imgs_after["raw_count"] == 2


def test_txt_heading_parser_recognizes_chapter_dot_and_bracket_afterword():
    raw_txt = (
        "アキバとススキノの間を渡りきった人間はまだいない。\n\n"
        "目次\nプロローグ\nPROLOGUE\n►CHAPTER.1\n►CHAPTER.2\nあとがき\n\n"
        "PROLOGUE\n\n" + ("シロエは森の中を走った。" * 30) + "\n\n"
        "CHAPTER.1　大災害\n\n" + ("アキバの街は混乱に包まれた。" * 30) + "\n\n"
        "CHAPTER.2　小さな暗殺者\n\n" + ("アカツキは静かに頷いた。" * 30) + "\n\n"
        "［あとがき］\n\n" + ("読んでくれてありがとう。" * 20)
    ).encode("utf-8")
    sections = parse_txt_bytes(raw_txt)
    titles = [t for t, _ in sections]
    assert any("PROLOGUE" in t for t in titles), titles
    assert any("CHAPTER.1" in t for t in titles), titles
    assert any("CHAPTER.2" in t for t in titles), titles
    assert any("あとがき" in t for t in titles), titles


# ---------------------------------------------------------------------------
# 5. Translation-aware Split & Merge + Blank chapter title support
# ---------------------------------------------------------------------------


def test_split_and_merge_preserve_translation_and_allow_blank_title(isolated_env):
    client = TestClient(app)
    s_id = client.post(
        "/api/series",
        json={"title": "Split Merge Novel", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Vol 1"},
    ).json()["id"]

    ch = client.post(
        f"/api/volumes/{v_id}/chapters",
        json={
            "title": "Chương 1 Gốc",
            "raw_text": "第一段落のテキストです。\n\n第二段落のテキストです。\n\n第三段落のテキストです。\n\n第四段落のテキストです。",
        },
    ).json()
    tr_full = (
        "Đoạn dịch thứ nhất đầy đủ chi tiết.\n\n"
        "Đoạn dịch thứ hai nối tiếp câu chuyện.\n\n"
        "Đoạn dịch thứ ba mở ra nút thắt mới.\n\n"
        "Đoạn dịch thứ tư kết thúc chương này."
    )
    save = client.patch(
        f"/api/chapters/{ch['id']}/translation",
        json={"translated_title": "Chương 1: Khởi đầu", "translated_text": tr_full},
    )
    assert save.status_code == 200

    # Allow blanking out raw title cleanly
    blank_res = client.patch(f"/api/chapters/{ch['id']}", json={"title": ""})
    assert blank_res.status_code == 200
    assert blank_res.json()["title"] == ""

    # Split with explicit translated_split_offset
    raw_mid = ch["raw_chars"] // 2
    tr_mid = tr_full.index("Đoạn dịch thứ ba")
    sp_res = client.post(
        f"/api/chapters/{ch['id']}/split",
        json={
            "split_offset": raw_mid,
            "second_title": "",
            "translated_split_offset": tr_mid,
            "mark_continuation": True,
        },
    )
    assert sp_res.status_code == 200, sp_res.text
    sp = sp_res.json()
    assert sp["total_chapters"] == 2

    d1 = client.get(f"/api/chapters/{sp['first_chapter_id']}").json()
    d2 = client.get(f"/api/chapters/{sp['second_chapter_id']}").json()
    assert "Đoạn dịch thứ nhất" in d1["translated_text"]
    assert "Đoạn dịch thứ ba" not in d1["translated_text"]
    assert "Đoạn dịch thứ ba" in d2["translated_text"]
    assert d2["is_continuation"] is True
    assert d2["include_in_toc"] is False
    assert d2["translated_title"] == ""

    # Merge back together -> preserves BOTH raw_text, translated_text, and translated_title!
    mg_res = client.post(f"/api/chapters/{sp['first_chapter_id']}/merge-next")
    assert mg_res.status_code == 200, mg_res.text
    assert mg_res.json()["total_chapters"] == 1
    assert mg_res.json()["translated_chars"] > 100

    merged = client.get(f"/api/chapters/{sp['first_chapter_id']}").json()
    assert "Đoạn dịch thứ nhất" in merged["translated_text"]
    assert "Đoạn dịch thứ tư" in merged["translated_text"]
    assert merged["translated_title"] == "Chương 1: Khởi đầu"
