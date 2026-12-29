"""Batch W comprehensive backend test suite.

Covers all 6 backend pillars of Batch W:
1. EPUB TOC-boundary chapter grouping (front-matter & mid-chapter illustrations merged by TOC/nav)
   and automatic `volume_images` indexing on import.
2. Multi-format Translation Import (`.docx`, `.epub`, `.txt`), `keep_preamble`,
   `translated_title` preservation + `prepend_title_to_body`, `char_ratio`, and
   1-to-many boundary splitting (`![image:...]`, `***`, paragraphs).
3. Volume Image Shelf (`volume_images`) CRUD API (list, filter, diacritic-folded search,
   PNG/JPEG/WEBP upload, caption update, reference-guarded delete + force delete).
4. Uniform-Ratio `.docx` Export (portrait images normalized to uniform ~87% printable height,
   landscape WEBP converted to PNG & normalized to 100% printable width, `translated_title`
   headings without body duplication, literal asterisk protection).
5. Continuity `sanitize_pronoun_direction` deterministic guard (KO/JA/ZH speaker -> listener).
6. 3-Mode Filtered Glossary Import (`skip`, `update_unapproved`, `overwrite_all`/`upsert`)
   protecting `approved` terms in `update_unapproved` and preserving `total_freq` &
   `volume_glossary_freq`.
"""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

import docx
import pytest
from ebooklib import epub
from fastapi.testclient import TestClient
from PIL import Image

from app.core.database import get_connection, init_db
from app.main import app
from app.services.continuity_service import sanitize_pronoun_direction
from app.services.docx_import_service import _split_content_proportionally
from app.services.epub_service import parse_epub_bytes
from app.services.export_service import export_volume_docx


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "batch_w_test.db"
    media_dir = tmp_path / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    monkeypatch.setenv("LN_STUDIO_MEDIA_DIR", str(media_dir))
    init_db(db_file)
    return db_file, media_dir


def _make_image_bytes(width: int, height: int, fmt: str = "PNG", color=(90, 140, 210)) -> bytes:
    img = Image.new("RGB", (width, height), color)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _make_log_horizon_style_epub() -> bytes:
    """Create an EPUB mirroring Log Horizon structure:
    cover + 2 color plates + TOC + Ch1 (open + mid-chapter illustration + part2) + Ch2 + Afterword.
    Only cover, TOC, Ch1, Ch2, and Afterword are listed in the TOC.
    """
    book = epub.EpubBook()
    book.set_identifier("log-horizon-test")
    book.set_title("Log Horizon Test Vol 1")
    book.set_language("ja")

    imgs = {
        "cover.png": _make_image_bytes(600, 900, "PNG", (200, 80, 80)),
        "plate1.png": _make_image_bytes(600, 900, "PNG", (80, 180, 80)),
        "plate2.png": _make_image_bytes(1000, 600, "PNG", (80, 80, 200)),
        "ch1_a.png": _make_image_bytes(600, 900, "PNG", (180, 160, 60)),
        "ch1_b.png": _make_image_bytes(600, 900, "PNG", (160, 60, 180)),
        "ch2_a.png": _make_image_bytes(1000, 600, "PNG", (60, 180, 180)),
    }
    for name, raw in imgs.items():
        book.add_item(
            epub.EpubItem(
                uid=name.replace(".", "_"),
                file_name=f"images/{name}",
                media_type="image/png",
                content=raw,
            )
        )

    def _mk_doc(uid: str, fname: str, title: str, body: str) -> epub.EpubHtml:
        item = epub.EpubHtml(title=title, file_name=fname, lang="ja")
        item.set_content(f"<html><head><title>{title}</title></head><body>{body}</body></html>")
        item.id = uid
        book.add_item(item)
        return item

    d_cover = _mk_doc("cover_page", "text/cover.xhtml", "表紙", '<p><img src="../images/cover.png" alt="cover"/></p>')
    d_p1 = _mk_doc("plate1", "text/plate1.xhtml", "口絵1", '<p><img src="../images/plate1.png" alt="p1"/></p>')
    d_p2 = _mk_doc("plate2", "text/plate2.xhtml", "口絵2", '<p><img src="../images/plate2.png" alt="p2"/></p>')
    d_toc = _mk_doc("toc_page", "text/toc.xhtml", "目次", "<h1>目次</h1><p>第一章 始まり</p><p>第二章 旅立ち</p>")
    d_ch1 = _mk_doc(
        "ch1",
        "text/ch1.xhtml",
        "第一章 始まり",
        '<h1>第一章 始まり</h1><p><img src="../images/ch1_a.png" alt="ch1a"/></p><p>シロエはアキバの街を見渡した。静かな朝だった。</p>',
    )
    d_ch1_img = _mk_doc(
        "ch1_img",
        "text/ch1_img.xhtml",
        "挿絵1",
        '<p><img src="../images/ch1_b.png" alt="ch1b"/></p>',
    )
    d_ch1_p2 = _mk_doc(
        "ch1_p2",
        "text/ch1_p2.xhtml",
        "第一章 続き",
        "<p>直継が笑顔で駆け寄ってきた。「お待たせ、シロエ！」</p>",
    )
    d_ch2 = _mk_doc(
        "ch2",
        "text/ch2.xhtml",
        "第二章 旅立ち",
        '<h1>第二章 旅立ち</h1><p>アカツキは静かに頷いた。</p><p><img src="../images/ch2_a.png" alt="ch2a"/></p>',
    )
    d_after = _mk_doc(
        "afterword",
        "text/afterword.xhtml",
        "あとがき",
        "<h1>あとがき</h1><p>読んでくれてありがとう。</p>",
    )

    book.toc = (
        epub.Link("text/cover.xhtml", "表紙", "t_cover"),
        epub.Link("text/toc.xhtml", "目次", "t_toc"),
        epub.Link("text/ch1.xhtml", "第一章 始まり", "t_ch1"),
        epub.Link("text/ch2.xhtml", "第二章 旅立ち", "t_ch2"),
        epub.Link("text/afterword.xhtml", "あとがき", "t_after"),
    )
    book.spine = [d_cover, d_p1, d_p2, d_toc, d_ch1, d_ch1_img, d_ch1_p2, d_ch2, d_after]
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())

    buf = io.BytesIO()
    epub.write_epub(buf, book)
    return buf.getvalue()


def _make_docx_translation(items: list[tuple[str, str]]) -> bytes:
    doc = docx.Document()
    for kind, txt in items:
        if kind == "h1":
            doc.add_heading(txt, level=1)
        else:
            doc.add_paragraph(txt)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _make_epub_translation() -> bytes:
    book = epub.EpubBook()
    book.set_identifier("tr-epub-test")
    book.set_title("Bản dịch thử")
    book.set_language("vi")

    img_bytes = _make_image_bytes(500, 800, "PNG", (120, 180, 120))
    book.add_item(
        epub.EpubItem(
            uid="tr_img1",
            file_name="images/tr_cover.png",
            media_type="image/png",
            content=img_bytes,
        )
    )

    c1 = epub.EpubHtml(title="Chương 1: Khởi đầu", file_name="c1.xhtml", lang="vi")
    c1.set_content(
        "<html><body><h1>Chương 1: Khởi đầu</h1>"
        '<p><img src="images/tr_cover.png" alt="minh hoa"/></p>'
        "<p>Shiroe nhìn quanh thành phố Akiba trong buổi sáng tĩnh lặng.</p>"
        "<p>Naotsugu mỉm cười chạy tới gọi cậu.</p></body></html>"
    )
    c2 = epub.EpubHtml(title="Chương 2: Lên đường", file_name="c2.xhtml", lang="vi")
    c2.set_content(
        "<html><body><h1>Chương 2: Lên đường</h1>"
        "<p>Akatsuki khẽ gật đầu đồng ý trước khi cả nhóm rời đi.</p></body></html>"
    )
    book.add_item(c1)
    book.add_item(c2)
    book.toc = (
        epub.Link("c1.xhtml", "Chương 1: Khởi đầu", "c1"),
        epub.Link("c2.xhtml", "Chương 2: Lên đường", "c2"),
    )
    book.spine = [c1, c2]
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    buf = io.BytesIO()
    epub.write_epub(buf, book)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 1. EPUB TOC-boundary grouping + volume_images auto-indexing
# ---------------------------------------------------------------------------


def test_epub_toc_grouping_merges_frontmatter_and_midchapter_images(isolated_env):
    epub_bytes = _make_log_horizon_style_epub()
    parsed = parse_epub_bytes(epub_bytes, volume_id=999, group_by_toc=True)

    # Front-matter (cover + plate1 + plate2 + toc) => 1 chapter;
    # Ch1 (open + ch1_img + ch1_p2) => 1 chapter;
    # Ch2 => 1 chapter; Afterword => 1 chapter. Total = 4 (not 9!).
    assert len(parsed) == 4, f"Expected 4 grouped chapters, got {len(parsed)}: {[c[0] for c in parsed]}"

    # All 6 images preserved in exact top-to-bottom order (with raw_ prefix + hash suffixes)
    all_content = "\n".join(c[1] for c in parsed)
    pos = [
        all_content.find(f"images/raw_{prefix}_")
        for prefix in ("cover", "plate1", "plate2", "ch1_a", "ch1_b", "ch2_a")
    ]
    assert all(p >= 0 for p in pos), f"Missing image markdown references: {pos}\n{all_content}"
    assert pos == sorted(pos), f"Images out of order: {pos}"

    # Chapter 1 must contain BOTH ch1_a and mid-chapter ch1_b plus continuation prose
    ch1_title, ch1_text, _ch1_html = parsed[1]
    assert "第一章" in ch1_title
    assert "images/raw_ch1_a_" in ch1_text
    assert "images/raw_ch1_b_" in ch1_text
    assert "直継" in ch1_text

    # Also verify full API import creates volume_images rows in order
    client = TestClient(app)
    s_res = client.post("/api/series", json={"title": "Log Horizon", "source_lang": "ja", "translation_mode": "hybrid"})
    assert s_res.status_code == 201
    sid = s_res.json()["id"]
    v_res = client.post(f"/api/series/{sid}/volumes", json={"volume_number": 1, "title": "Tập 1"})
    assert v_res.status_code == 201
    vid = v_res.json()["id"]

    imp = client.post(
        f"/api/volumes/{vid}/import",
        files={"file": ("log_horizon.epub", epub_bytes, "application/epub+zip")},
        data={"split_mode": "epub_chapters", "keep_furigana": "false"},
    )
    assert imp.status_code == 201, imp.text
    assert imp.json()["chapters_imported"] == 4

    imgs_res = client.get(f"/api/volumes/{vid}/images")
    assert imgs_res.status_code == 200
    payload = imgs_res.json()
    assert payload["total"] == 6
    assert payload["raw_count"] == 6
    assert payload["translated_count"] == 0
    prefixes = [item["filename"].rsplit("_", 1)[0] for item in payload["items"]]
    assert prefixes == ["raw_cover", "raw_plate1", "raw_plate2", "raw_ch1_a", "raw_ch1_b", "raw_ch2_a"]
    # Orientation metadata detected via Pillow
    orientations = {item["filename"].rsplit("_", 1)[0]: item["orientation"] for item in payload["items"]}
    assert orientations["raw_cover"] == "portrait"
    assert orientations["raw_plate2"] == "landscape"


# ---------------------------------------------------------------------------
# 2. Multi-format translation import (.docx/.epub/.txt), keep_preamble,
#    translated_title, prepend_title_to_body, 1-to-many boundary split
# ---------------------------------------------------------------------------


def test_multiformat_translation_import_and_boundary_splitting(isolated_env):
    client = TestClient(app)
    s_id = client.post("/api/series", json={"title": "Test Novel", "source_lang": "ja", "translation_mode": "hybrid"}).json()["id"]
    v_id = client.post(f"/api/series/{s_id}/volumes", json={"volume_number": 1, "title": "Tập 1"}).json()["id"]

    # Create 2 raw chapters (>50 chars each so they aren't classified image-only)
    c1 = client.post(
        f"/api/volumes/{v_id}/chapters",
        json={
            "title": "第一章",
            "raw_text": (
                "シロエはアキバの街を見渡した。静かな朝だった。冒険者たちはそれぞれの日常を過ごしている。\n\n"
                "![image:a](images/a.png)\n\n"
                "直継が笑顔で駆け寄ってきて、今日の予定を話し始めた。"
            ),
        },
    ).json()
    c2 = client.post(
        f"/api/volumes/{v_id}/chapters",
        json={
            "title": "第二章",
            "raw_text": (
                "アカツキは静かに頷いた。これから長い旅が始まることを全員が理解していた。"
                "アキバの空は高く澄み渡っていた。"
            ),
        },
    ).json()

    # 2A: TXT with preamble — keep_preamble=False vs True
    txt_bytes = (
        "Lời nói đầu của dịch giả: cảm ơn mọi người đã theo dõi bộ truyện này rất nhiều.\n\n"
        "Chương 1: Khởi đầu mới\n"
        "Shiroe bước đi dưới ánh trăng bạc lấp lánh của thành phố Akiba.\n\n"
        "Chương 2: Lên đường\n"
        "Akatsuki khẽ mỉm cười trước chuyến hành trình sắp tới.\n"
    ).encode("utf-8")

    p_no_pre = client.post(
        f"/api/volumes/{v_id}/import-translations/preview",
        files={"file": ("ban_dich.txt", txt_bytes, "text/plain")},
        data={"keep_preamble": "false"},
    )
    assert p_no_pre.status_code == 200, p_no_pre.text
    d_no_pre = p_no_pre.json()
    assert d_no_pre["file_format"] == "txt"
    assert d_no_pre["source_lang"] == "ja"
    assert len(d_no_pre["sections"]) == 2
    assert "Chương 1" in d_no_pre["sections"][0]["title"]

    p_with_pre = client.post(
        f"/api/volumes/{v_id}/import-translations/preview",
        files={"file": ("ban_dich.txt", txt_bytes, "text/plain")},
        data={"keep_preamble": "true"},
    )
    assert p_with_pre.status_code == 200
    d_with_pre = p_with_pre.json()
    assert len(d_with_pre["sections"]) == 3
    assert "Lời nói đầu" in d_with_pre["sections"][0]["content"]

    # 2B: EPUB translation preview & commit preserving translated_title + prepend_title_to_body
    epub_tr = _make_epub_translation()
    p_epub = client.post(
        f"/api/volumes/{v_id}/import-translations/preview",
        files={"file": ("tr_vol1.epub", epub_tr, "application/epub+zip")},
        data={"keep_preamble": "false"},
    )
    assert p_epub.status_code == 200, p_epub.text
    ep_data = p_epub.json()
    assert ep_data["file_format"] == "epub"
    assert len(ep_data["sections"]) == 2
    assert ep_data["sections"][0]["title"] == "Chương 1: Khởi đầu"
    assert ep_data["suggested_pairs"][0]["char_ratio"] > 0

    commit_res = client.post(
        f"/api/volumes/{v_id}/import-translations/commit",
        json={
            "prepend_title_to_body": True,
            "items": [
                {
                    "chapter_id": c1["id"],
                    "translated_title": ep_data["sections"][0]["title"],
                    "translated_text": ep_data["sections"][0]["content"],
                },
                {
                    "chapter_id": c2["id"],
                    "translated_title": ep_data["sections"][1]["title"],
                    "translated_text": ep_data["sections"][1]["content"],
                },
            ],
        },
    )
    assert commit_res.status_code == 200, commit_res.text
    assert commit_res.json()["updated_chapters"] == 2

    # Proofread endpoint returns translated_title and prepended first line cleanly
    pr1 = client.get(f"/api/chapters/{c1['id']}/proofread")
    assert pr1.status_code == 200
    pr1_json = pr1.json()
    assert pr1_json["translated_title"] == "Chương 1: Khởi đầu"
    assert pr1_json["translated_text"].startswith("Chương 1: Khởi đầu\n\n")

    # 2C: DOCX translation import preview
    docx_tr = _make_docx_translation([
        ("h1", "Hồi 1: Bắt đầu lại"),
        ("p", "Đoạn văn bản dịch thứ nhất rất rõ ràng và trọn vẹn."),
    ])
    p_docx = client.post(
        f"/api/volumes/{v_id}/import-translations/preview",
        files={"file": ("tr.docx", docx_tr, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
        data={"keep_preamble": "false"},
    )
    assert p_docx.status_code == 200
    assert p_docx.json()["file_format"] == "docx"

    # 2D: 1-to-many boundary splitting prefers image / *** boundaries over mid-paragraph
    combined_tr = (
        "Đoạn một rất dài kể về hành trình qua khu rừng phía Bắc.\n\n"
        "Đoạn hai tiếp nối cuộc đối thoại căng thẳng giữa hai người bạn.\n\n"
        "***\n\n"
        "Đoạn ba mở ra cảnh mới ở kinh đô rực rỡ ánh đèn.\n\n"
        "Đoạn bốn khép lại chương truyện với nhiều bí ẩn còn bỏ ngỏ."
    )
    parts = _split_content_proportionally(combined_tr, [500, 500])
    assert len(parts) == 2
    assert parts[0].strip() != "" and parts[1].strip() != ""
    assert "Đoạn một" in parts[0] and "Đoạn bốn" in parts[1]
    assert "Đoạn ba" in parts[1]


# ---------------------------------------------------------------------------
# 3 & 4. Volume Image Shelf CRUD + Uniform-Ratio DOCX Export
# ---------------------------------------------------------------------------


def test_image_shelf_crud_and_uniform_docx_export(isolated_env):
    client = TestClient(app)
    s_id = client.post("/api/series", json={"title": "Image Novel", "source_lang": "en", "translation_mode": "hybrid"}).json()["id"]
    v_id = client.post(f"/api/series/{s_id}/volumes", json={"volume_number": 1, "title": "Vol 1"}).json()["id"]
    ch = client.post(
        f"/api/volumes/{v_id}/chapters",
        json={"title": "Raw Chapter 1", "raw_text": "Raw text line."},
    ).json()

    # Upload 3 images: 2 portraits with different aspect ratios + 1 landscape WEBP
    p1_bytes = _make_image_bytes(600, 1000, "PNG", (220, 60, 60))
    p2_bytes = _make_image_bytes(450, 900, "JPEG", (60, 220, 60))
    l1_bytes = _make_image_bytes(1200, 600, "WEBP", (60, 60, 220))

    u1 = client.post(
        f"/api/volumes/{v_id}/images",
        files=[("files", ("portrait_a.png", p1_bytes, "image/png"))],
        data={"side": "translated", "chapter_id": str(ch["id"]), "caption": "Bìa màu tập 1"},
    )
    u2 = client.post(
        f"/api/volumes/{v_id}/images",
        files=[("files", ("portrait_b.jpg", p2_bytes, "image/jpeg"))],
        data={"side": "raw", "chapter_id": str(ch["id"]), "caption": "Minh họa đứng"},
    )
    u3 = client.post(
        f"/api/volumes/{v_id}/images",
        files=[("files", ("landscape_c.webp", l1_bytes, "image/webp"))],
        data={"side": "translated", "chapter_id": str(ch["id"]), "caption": "Bản đồ toàn cảnh"},
    )
    assert u1.status_code == 201, u1.text
    assert u2.status_code == 201, u2.text
    assert u3.status_code == 201, u3.text

    img1 = u1.json()[0]
    img2 = u2.json()[0]
    img3 = u3.json()[0]
    assert img1["orientation"] == "portrait" and img1["width"] == 600 and img1["height"] == 1000
    assert img2["orientation"] == "portrait" and img2["width"] == 450 and img2["height"] == 900
    assert img3["orientation"] == "landscape" and img3["width"] == 1200 and img3["height"] == 600

    # Diacritic-insensitive search + side filter
    q_res = client.get(f"/api/volumes/{v_id}/images", params={"q": "ban do", "side": "translated"})
    assert q_res.status_code == 200
    assert len(q_res.json()["items"]) == 1
    assert q_res.json()["items"][0]["id"] == img3["id"]

    # Update caption
    patch_res = client.patch(f"/api/images/{img1['id']}", json={"caption": "Bìa trước chính thức"})
    assert patch_res.status_code == 200
    assert patch_res.json()["caption"] == "Bìa trước chính thức"

    # Put all 3 images + translated_title + literal asterisk lines into translated_text
    tr_body = (
        "Chương 1: Khởi hành\n\n"
        f"![image:1](images/{img1['filename']})\n\n"
        f"![image:2](images/{img2['filename']})\n\n"
        f"![image:3](images/{img3['filename']})\n\n"
        "***\n\n"
        "*TL: Ghi chú dịch giả không bị in nghiêng*\n\n"
        "* Mục liệt kê giữ nguyên dấu hoa thị\n\n"
        "Đoạn có **in đậm** và *in nghiêng* hợp lệ."
    )
    save_res = client.patch(
        f"/api/chapters/{ch['id']}/translation",
        json={"translated_title": "Chương 1: Khởi hành", "translated_text": tr_body},
    )
    assert save_res.status_code == 200, save_res.text

    # Guarded delete: img1 is referenced in chapter -> 409 without force
    del_guard = client.delete(f"/api/images/{img1['id']}")
    assert del_guard.status_code == 409

    # Export DOCX and verify uniform portrait height & full-width landscape (including converted WEBP)
    _docx_fname, docx_bytes = export_volume_docx(volume_id=v_id)
    with zipfile.ZipFile(io.BytesIO(docx_bytes), "r") as zf:
        doc_xml = zf.read("word/document.xml")

    root = ET.fromstring(doc_xml)
    ns = {
        "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
        "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    }
    extents = [
        (int(el.attrib["cx"]), int(el.attrib["cy"]))
        for el in root.findall(".//wp:inline/wp:extent", ns)
    ]
    assert len(extents) == 3, f"Expected 3 embedded images in DOCX, got {extents}"

    # Compute exact printable content area from exported A4 section (21x29.7cm, margins 2.2/2.5cm => 16.0x25.3cm)
    doc_obj = docx.Document(io.BytesIO(docx_bytes))
    sec0 = doc_obj.sections[0]
    printable_w = int(sec0.page_width - sec0.left_margin - sec0.right_margin)
    printable_h = int(sec0.page_height - sec0.top_margin - sec0.bottom_margin)
    emu_per_cm = 360000
    (w1, h1), (w2, h2), (w3, h3) = extents

    # Both portraits normalized to identical uniform height (87% of printable height)
    assert abs(h1 - h2) <= 0.05 * emu_per_cm, f"Portrait heights should match uniformly: h1={h1}, h2={h2}"
    expected_portrait_h = printable_h * 0.87
    assert abs(h1 - expected_portrait_h) <= 0.1 * emu_per_cm
    # Aspect ratios preserved: 600/1000 = 0.6 and 450/900 = 0.5
    assert abs((w1 / h1) - 0.6) < 0.02
    assert abs((w2 / h2) - 0.5) < 0.02

    # Landscape WEBP normalized to exact printable width (100% of printable width) with 2:1 aspect ratio
    assert abs(w3 - printable_w) <= 0.1 * emu_per_cm
    assert abs((w3 / h3) - 2.0) < 0.02

    # Verify translated_title used as Heading 1 and NOT duplicated as the first body paragraph
    non_empty_texts = [p.text for p in doc_obj.paragraphs if p.text.strip()]
    assert non_empty_texts.count("Chương 1: Khởi hành") == 1
    assert any(t.startswith("*TL:") for t in non_empty_texts)
    assert any(t == "***" for t in non_empty_texts)

    # Force delete succeeds
    del_force = client.delete(f"/api/images/{img1['id']}", params={"force": "true"})
    assert del_force.status_code == 200


# ---------------------------------------------------------------------------
# 5. Continuity pronoun direction deterministic guard
# ---------------------------------------------------------------------------


def test_sanitize_pronoun_direction_fixes_inverted_honorifics():
    # Korean younger -> older (나 -> 형) accidentally flipped to Anh-Em
    assert (
        sanitize_pronoun_direction(
            "Anh-Em",
            raw_self="나",
            raw_address="형",
        )
        == "Em-Anh"
    )
    # Also works when raw evidence comes from [Raw: ...] note tag during REDUCE
    assert (
        sanitize_pronoun_direction(
            "Anh-Em",
            note_or_reason="Yoojin gọi Yoohyun là anh trai [Raw: 나 -> 형]",
        )
        == "Em-Anh"
    )
    # Japanese younger -> older (僕 -> 兄さん) accidentally flipped to Anh-Em
    assert (
        sanitize_pronoun_direction(
            "Anh-Em",
            raw_self="僕",
            raw_address="兄さん",
        )
        == "Em-Anh"
    )
    # Chinese disciple -> master (弟子 -> 师父) flipped to Sư phụ-Đồ đệ
    assert (
        sanitize_pronoun_direction(
            "Sư phụ-Đồ đệ",
            raw_self="弟子",
            raw_address="师父",
        )
        == "Đồ đệ-Sư phụ"
    )
    # Legitimate older -> younger stays Anh-Em
    assert (
        sanitize_pronoun_direction(
            "Anh-Em",
            raw_self="형",
            raw_address="동생",
        )
        == "Anh-Em"
    )


# ---------------------------------------------------------------------------
# 6. 3-Mode Filtered Glossary Import + Frequency Preservation
# ---------------------------------------------------------------------------


def test_glossary_import_3_modes_and_frequency_preservation(isolated_env):
    client = TestClient(app)
    s_id = client.post("/api/series", json={"title": "Glossary Series", "source_lang": "ko", "translation_mode": "hybrid"}).json()["id"]
    v_id = client.post(f"/api/series/{s_id}/volumes", json={"volume_number": 1, "title": "Vol 1"}).json()["id"]

    # Seed 3 existing terms with non-zero total_freq & volume_glossary_freq
    with get_connection() as conn:
        t1 = conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, reading, han_viet, term_type, status, total_freq)
            VALUES (?, '해연', '해연', 'Hải Uyên Chuẩn', 'haeyeon', 'Hải Uyên', 'org', 'approved', 15)
            """,
            (s_id,),
        ).lastrowid
        t2 = conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, reading, han_viet, term_type, status, total_freq)
            VALUES (?, '세성', '세성', 'Thế Thành Cũ', 'seseong', 'Thế Thành', 'org', 'translated', 12)
            """,
            (s_id,),
        ).lastrowid
        t3 = conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, reading, han_viet, term_type, status, total_freq)
            VALUES (?, '브레이커', '브레이커', '', '', '', 'org', 'new', 9)
            """,
            (s_id,),
        ).lastrowid
        for tid, fq in ((t1, 7), (t2, 6), (t3, 4)):
            conn.execute(
                "INSERT INTO volume_glossary_freq (volume_id, term_id, freq) VALUES (?, ?, ?)",
                (v_id, tid, fq),
            )
        conn.commit()

    tsv_payload = (
        "source_term\tvi_term\tterm_type\tstatus\n"
        "해연\tHải Uyên Mới\torg\ttranslated\n"
        "세성\tThế Thành Mới\torg\tapproved\n"
        "브레이커\tBreaker\torg\tapproved\n"
        "피스\tPeace\tcharacter\tapproved\n"
    ).encode("utf-8")

    # Mode 1: skip -> leaves all 3 untouched, inserts only 피스
    r_skip = client.post(
        f"/api/series/{s_id}/glossary/import",
        files={"file": ("g.tsv", tsv_payload, "text/tab-separated-values")},
        data={"duplicate_mode": "skip", "default_status": "keep"},
    )
    assert r_skip.status_code == 200, r_skip.text
    assert r_skip.json()["imported"] == 1
    assert r_skip.json()["skipped"] == 3

    # Mode 2: update_unapproved -> protects 'approved' (해연 & 피스), updates 'translated' (세성) & 'new' (브레이커)
    r_upd = client.post(
        f"/api/series/{s_id}/glossary/import",
        files={"file": ("g.tsv", tsv_payload, "text/tab-separated-values")},
        data={"duplicate_mode": "update_unapproved", "default_status": "keep"},
    )
    assert r_upd.status_code == 200, r_upd.text
    assert r_upd.json()["updated"] == 2
    assert r_upd.json()["skipped"] == 2  # 해연 (approved) + 피스 (approved)

    with get_connection() as conn:
        rows = {
            r["source_term"]: dict(r)
            for r in conn.execute("SELECT * FROM glossary_terms WHERE series_id = ?", (s_id,)).fetchall()
        }
        vfreqs = {
            r["term_id"]: r["freq"]
            for r in conn.execute("SELECT term_id, freq FROM volume_glossary_freq WHERE volume_id = ?", (v_id,)).fetchall()
        }
    assert rows["해연"]["vi_term"] == "Hải Uyên Chuẩn"
    assert rows["해연"]["status"] == "approved"
    assert rows["세성"]["vi_term"] == "Thế Thành Mới"
    assert rows["세성"]["reading"] == "seseong"  # empty column in TSV didn't erase existing reading!
    assert rows["브레이커"]["vi_term"] == "Breaker"
    assert rows["해연"]["total_freq"] == 15 and vfreqs[t1] == 7
    assert rows["세성"]["total_freq"] == 12 and vfreqs[t2] == 6
    assert rows["브레이커"]["total_freq"] == 9 and vfreqs[t3] == 4

    # Mode 3: overwrite_all -> updates even 'approved' (해연), STILL preserves total_freq & volume_glossary_freq!
    r_over = client.post(
        f"/api/series/{s_id}/glossary/import",
        files={"file": ("g.tsv", tsv_payload, "text/tab-separated-values")},
        data={"duplicate_mode": "overwrite_all", "default_status": "keep"},
    )
    assert r_over.status_code == 200, r_over.text
    with get_connection() as conn:
        r_hy = dict(conn.execute("SELECT * FROM glossary_terms WHERE id = ?", (t1,)).fetchone())
        vf_hy = conn.execute(
            "SELECT freq FROM volume_glossary_freq WHERE volume_id = ? AND term_id = ?", (v_id, t1)
        ).fetchone()["freq"]
    assert r_hy["vi_term"] == "Hải Uyên Mới"
    assert r_hy["reading"] == "haeyeon"  # preserved since TSV omitted reading
    assert r_hy["total_freq"] == 15
    assert vf_hy == 7
