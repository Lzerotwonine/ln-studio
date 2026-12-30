"""Publication export (.docx, .epub), volume-wide Find & Replace (literal/Regex), and proofreading helpers."""

from __future__ import annotations

import html
import io
import json
import re
import tempfile
import threading
import unicodedata
from pathlib import Path
from typing import Any

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Emu, Pt
from ebooklib import epub
from PIL import Image, ImageOps

from app.core.ai_router import ai_router
from app.core.database import db_session
from app.core.event_bus import event_bus
from app.core.gemini_pool import GeminiPool, gemini_pool
from app.services.continuity_service import build_relevant_context
from app.services.epub_service import get_volume_media_dir
from app.services.languages.base import (
    glossary_term_matches_text,
    normalize_term_key,
    strip_furigana_brackets,
    strip_horizontal_spaces,
)

ALLOWED_DOCX_FONTS = {"Times New Roman", "Cambria"}

_MD_IMAGE_LINE_RE = re.compile(
    r"^!\[(?P<alt>[^\]]*)\]\((?:images/(?P<rel_fname>[^/\s)]+)|/api/media/vol_(?P<vol>\d+)/(?P<abs_fname>[^/\s)]+))\)$"
)
_MD_INLINE_RE = re.compile(
    r"((?<![A-Za-z0-9*])\*\*\*(?=\S)(?:[^*\n]*?\S)?\*\*\*(?![A-Za-z0-9*])"
    r"|(?<![A-Za-z0-9*])\*\*(?=\S)(?:[^*\n]*?\S)?\*\*(?![A-Za-z0-9*])"
    r"|(?<![A-Za-z0-9*])\*(?=\S)(?:[^*\n]*?\S)?\*(?![A-Za-z0-9*]))"
)
_DOCX_NATIVE_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff"}
_ALL_EXPORT_IMAGE_EXTS = {*_DOCX_NATIVE_IMAGE_EXTS, ".webp", ".avif"}
_MEDIA_TYPE_BY_EXT = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
}
_LITERAL_ASTERISK_LINE_RE = re.compile(r"^(?:\*\s+|\*TL\s*:|\*Ghi\s*chú\s*:|\*{3,}\s*$)", re.IGNORECASE)

_EPUB_CSS = """
body {
  font-family: Georgia, "Times New Roman", serif;
  line-height: 1.65;
  margin: 5%;
  color: #1a1a1a;
}
h1 {
  text-align: center;
  font-size: 1.45em;
  margin: 1.6em 0 1.1em 0;
  page-break-before: always;
}
p {
  text-indent: 1.5em;
  margin: 0.45em 0;
  text-align: justify;
}
.subtitle {
  text-align: center;
  text-indent: 0;
  color: #555555;
  font-style: italic;
}
.illustration {
  text-align: center;
  text-indent: 0;
  margin: 1.2em 0;
}
.illustration img {
  max-width: 100%;
  height: auto;
}
"""


def _resolve_media_path(vol_id: int, filename: str) -> Path | None:
    if "/" in filename or "\\" in filename or ".." in filename:
        return None
    media_dir = get_volume_media_dir(vol_id).resolve()
    candidate = (media_dir / filename).resolve()
    try:
        candidate.relative_to(media_dir)
    except ValueError:
        return None
    return candidate if candidate.is_file() else None


def _add_markdown_runs_to_paragraph(paragraph: Any, text: str, font_name: str) -> None:
    """Render inline ***bold italic***, **bold**, *italic* cleanly as native Word runs while preserving literal '*' notes."""
    if _LITERAL_ASTERISK_LINE_RE.match((text or "").strip()):
        run = paragraph.add_run(text)
        _set_run_font_all_scripts(run, font_name)
        return
    parts = _MD_INLINE_RE.split(text)
    for part in parts:
        if not part:
            continue
        bold = False
        italic = False
        content = part
        if part.startswith("***") and part.endswith("***") and len(part) > 6:
            bold = True
            italic = True
            content = part[3:-3]
        elif part.startswith("**") and part.endswith("**") and len(part) > 4:
            bold = True
            content = part[2:-2]
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            italic = True
            content = part[1:-1]
        run = paragraph.add_run(content)
        run.bold = bold
        run.italic = italic
        _set_run_font_all_scripts(run, font_name)


def _markdown_inline_to_html(text: str) -> str:
    """Escape HTML and render ***bold italic***, **bold**, *italic* to safe XHTML tags while preserving literal '*' notes."""
    if _LITERAL_ASTERISK_LINE_RE.match((text or "").strip()):
        return html.escape(text)
    out: list[str] = []
    for part in _MD_INLINE_RE.split(text):
        if not part:
            continue
        if part.startswith("***") and part.endswith("***") and len(part) > 6:
            out.append(f"<strong><em>{html.escape(part[3:-3])}</em></strong>")
        elif part.startswith("**") and part.endswith("**") and len(part) > 4:
            out.append(f"<strong>{html.escape(part[2:-2])}</strong>")
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            out.append(f"<em>{html.escape(part[1:-1])}</em>")
        else:
            out.append(html.escape(part))
    return "".join(out)


def _prepare_docx_image_payload(
    img_path: Path,
    printable_w_emu: int,
    printable_h_emu: int,
) -> tuple[str | io.BytesIO, int | None, int | None]:
    """Prepare image stream (converting WEBP/AVIF to PNG if needed) and uniform aspect-preserving dimensions.

    - Portrait (height > width): uniform height = 87% of printable page height (clamped to printable width if needed).
    - Landscape / Square (width >= height): full printable page width (clamped to 90% of printable height if needed).
    """
    px_w = 0
    px_h = 0
    payload: str | io.BytesIO = str(img_path)
    needs_png_convert = img_path.suffix.lower() not in _DOCX_NATIVE_IMAGE_EXTS

    try:
        with Image.open(img_path) as raw_img:
            img = ImageOps.exif_transpose(raw_img)
            px_w, px_h = img.size
            if needs_png_convert or img is not raw_img:
                buf = io.BytesIO()
                save_img = img if img.mode in ("RGB", "RGBA", "L") else img.convert("RGBA")
                save_img.save(buf, format="PNG")
                buf.seek(0)
                payload = buf
            if img is not raw_img:
                img.close()
    except Exception:
        if needs_png_convert:
            raise
        return str(img_path), printable_w_emu, None

    if px_w <= 0 or px_h <= 0:
        return payload, printable_w_emu, None

    aspect = px_w / float(px_h)
    if px_h > px_w:
        # Portrait: uniform ~87% printable height across the entire document
        target_h = int(round(printable_h_emu * 0.87))
        projected_w = int(round(target_h * aspect))
        if projected_w > printable_w_emu:
            return payload, int(printable_w_emu), None
        return payload, None, target_h

    # Landscape / Square: exact printable page width
    target_w = int(printable_w_emu)
    max_h = int(round(printable_h_emu * 0.90))
    projected_h = int(round(target_w / max(aspect, 1e-6)))
    if projected_h > max_h:
        return payload, None, max_h
    return payload, target_w, None

_SELECTION_RETRANSLATE_SYSTEM = """Bạn là biên tập viên và dịch giả Light Novel tiếng Việt chuyên nghiệp.
Nhiệm vụ: Dịch lại hoặc biên tập trau chuốt CHÍNH XÁC đoạn văn bản được người dùng bôi đen, dựa trên văn bản gốc của chương, bảng thuật ngữ và xưng hô đã chốt.

QUY TẮC BẮT BUỘC:
1. CHỈ trả về duy nhất đoạn bản dịch tiếng Việt thay thế cho đoạn được bôi đen.
2. KHÔNG thêm lời giải thích, KHÔNG chèn tiêu đề hay dấu ngoặc kép thừa bao quanh kết quả.
3. Giữ đúng mạch văn, thuật ngữ đã duyệt và xưng hô nhất quán với chương."""


def _safe_filename_slug(text: str, fallback: str = "ln_studio") -> str:
    nfkd = unicodedata.normalize("NFKD", text or "")
    ascii_only = "".join(ch for ch in nfkd if ord(ch) < 128)
    slug = re.sub(r"[^A-Za-z0-9]+", "_", ascii_only).strip("_")
    return slug[:60] or fallback


def _set_run_font_all_scripts(style_or_run: Any, font_name: str) -> None:
    """Ensure Word applies font_name cleanly across ASCII, High-ANSI, Complex Script, and East Asia."""
    style_or_run.font.name = font_name
    rPr = style_or_run.element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), font_name)
    rFonts.set(qn("w:hAnsi"), font_name)
    rFonts.set(qn("w:cs"), font_name)
    rFonts.set(qn("w:eastAsia"), font_name)


def _load_volume_and_chapters(
    volume_id: int, db_path: Path | str | None = None
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.*, s.title AS series_title, s.source_lang
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        ch_rows = conn.execute(
            """
            SELECT id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc,
                   raw_text, translated_text, status
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

    if not ch_rows:
        raise ValueError("Tập này chưa có chương nào để xuất bản.")

    return dict(vol_row), [dict(r) for r in ch_rows]


def _format_export_volume_titles(
    series_title: str,
    volume_number: int,
    volume_title: str,
) -> tuple[str, str, str]:
    """Return clean (docx_main_title, docx_subtitle, epub_book_title) without duplicating series name or 'Tập N:'."""
    s_title = str(series_title or "").strip()
    v_title = str(volume_title or "").strip()
    vol_label = v_title if v_title else f"Tập {volume_number}"

    starts_with_series = bool(
        s_title and v_title and v_title.casefold().startswith(s_title.casefold())
    )
    if starts_with_series:
        # e.g. series="Log Horizon", volume="Log Horizon 1: Khởi Đầu Tại Thế Giới Khác"
        return v_title, "", v_title

    epub_title = f"{s_title} — {vol_label}" if s_title else vol_label
    return s_title or vol_label, vol_label if s_title else "", epub_title


# ---------- 1. Export DOCX ----------

def export_volume_docx(
    volume_id: int,
    *,
    font_name: str = "Times New Roman",
    font_size_pt: float = 14.0,
    line_spacing: float = 1.3,
    db_path: Path | str | None = None,
) -> tuple[str, bytes]:
    """Export an entire Volume to a publication-ready A4 .docx file with Heading 1 TOC support."""
    chosen_font = font_name if font_name in ALLOWED_DOCX_FONTS else "Times New Roman"
    vol, chapters = _load_volume_and_chapters(volume_id, db_path=db_path)

    doc = Document()

    # Configure A4 page size (21.0cm x 29.7cm) and comfortable margins for reading/printing
    for section in doc.sections:
        section.page_width = Cm(21.0)
        section.page_height = Cm(29.7)
        section.top_margin = Cm(2.2)
        section.bottom_margin = Cm(2.2)
        section.left_margin = Cm(2.5)
        section.right_margin = Cm(2.5)

    # Configure Normal body style: 14pt, line spacing 1.3, first-line indent, justified
    normal_style = doc.styles["Normal"]
    normal_style.font.size = Pt(font_size_pt)
    _set_run_font_all_scripts(normal_style, chosen_font)
    normal_pf = normal_style.paragraph_format
    normal_pf.line_spacing = line_spacing
    normal_pf.first_line_indent = Cm(0.8)
    normal_pf.space_before = Pt(0)
    normal_pf.space_after = Pt(4)
    normal_pf.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY

    # Configure Heading 1 style so Word auto-generates Table of Contents
    h1_style = doc.styles["Heading 1"]
    h1_style.font.size = Pt(18)
    h1_style.font.bold = True
    _set_run_font_all_scripts(h1_style, chosen_font)
    h1_pf = h1_style.paragraph_format
    h1_pf.first_line_indent = Cm(0)
    h1_pf.space_before = Pt(12)
    h1_pf.space_after = Pt(10)
    h1_pf.alignment = WD_ALIGN_PARAGRAPH.CENTER

    # Cover / Title Block (avoid duplicating series title or auto-prefixing 'Tập N:')
    docx_main_title, docx_subtitle, _ = _format_export_volume_titles(
        str(vol["series_title"] or ""),
        int(vol["volume_number"]),
        str(vol["title"] or ""),
    )
    title_p = doc.add_paragraph()
    title_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_p.paragraph_format.first_line_indent = Cm(0)
    title_p.paragraph_format.space_before = Pt(72)
    title_p.paragraph_format.space_after = Pt(12 if docx_subtitle else 18)
    title_run = title_p.add_run(docx_main_title)
    title_run.bold = True
    title_run.font.size = Pt(22)
    _set_run_font_all_scripts(title_run, chosen_font)

    if docx_subtitle:
        vol_p = doc.add_paragraph()
        vol_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        vol_p.paragraph_format.first_line_indent = Cm(0)
        vol_p.paragraph_format.space_after = Pt(18)
        vol_run = vol_p.add_run(docx_subtitle)
        vol_run.italic = True
        vol_run.font.size = Pt(16)
        _set_run_font_all_scripts(vol_run, chosen_font)

    # Compute exact printable content area from page dimensions & margins
    first_section = doc.sections[0]
    printable_w_emu = int(
        first_section.page_width - first_section.left_margin - first_section.right_margin
    )
    printable_h_emu = int(
        first_section.page_height - first_section.top_margin - first_section.bottom_margin
    )

    # Chapters: clean publication TOC — NEVER auto-prefix "Chương N:", seamlessly join continuation parts,
    # and suppress Heading 1 for cover/auxiliary or blank-title chapters.
    has_emitted_any_chapter_block = False
    for ch in chapters:
        is_cont = bool(ch.get("is_continuation"))
        inc_toc = bool(ch.get("include_in_toc", 1))
        tr_title = str(ch.get("translated_title") or "").strip()
        raw_title = str(ch.get("title") or "").strip()
        heading_text = tr_title or raw_title
        body_text = (ch["translated_text"] or "").strip()

        if is_cont:
            # Continuation part (Phần 2..N): flow seamlessly into previous chapter without page break or Heading 1
            if not body_text:
                continue
        else:
            emit_heading = bool(inc_toc and heading_text)
            if not emit_heading and not body_text:
                # Empty auxiliary / cover chapter (e.g. image-only raw slot with no translation): skip cleanly
                continue
            doc.add_page_break()
            has_emitted_any_chapter_block = True
            if emit_heading:
                doc.add_heading(heading_text, level=1)
            if not body_text:
                if emit_heading:
                    placeholder = doc.add_paragraph("[Chương này chưa có bản dịch.]")
                    placeholder.paragraph_format.first_line_indent = Cm(0)
                continue

        if not has_emitted_any_chapter_block:
            doc.add_page_break()
            has_emitted_any_chapter_block = True

        paragraphs = [p.strip() for p in re.split(r"\r?\n+", body_text) if p.strip()]
        # Avoid duplicating the Heading 1 line when the body starts with the exact same title
        if (
            not is_cont
            and inc_toc
            and heading_text
            and paragraphs
            and paragraphs[0].strip("# ").strip().lower()
            in {t.lower() for t in (heading_text, tr_title, raw_title) if t}
        ):
            paragraphs = paragraphs[1:]
        for para_text in paragraphs:
            img_match = _MD_IMAGE_LINE_RE.match(para_text)
            if img_match:
                ref_vol = int(img_match.group("vol")) if img_match.group("vol") else volume_id
                ref_fname = img_match.group("rel_fname") or img_match.group("abs_fname") or ""
                img_path = _resolve_media_path(ref_vol, ref_fname)
                if img_path is not None and img_path.suffix.lower() in _ALL_EXPORT_IMAGE_EXTS:
                    img_p = doc.add_paragraph()
                    img_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    img_p.paragraph_format.first_line_indent = Cm(0)
                    img_p.paragraph_format.space_before = Pt(6)
                    img_p.paragraph_format.space_after = Pt(6)
                    try:
                        img_payload, pic_w, pic_h = _prepare_docx_image_payload(
                            img_path, printable_w_emu, printable_h_emu
                        )
                        if pic_h is not None:
                            img_p.add_run().add_picture(img_payload, height=Emu(pic_h))
                        elif pic_w is not None:
                            img_p.add_run().add_picture(img_payload, width=Emu(pic_w))
                        else:
                            img_p.add_run().add_picture(img_payload, width=Emu(printable_w_emu))
                        continue
                    except Exception:
                        pass
            p = doc.add_paragraph(style="Normal")
            p.paragraph_format.line_spacing = line_spacing
            p.paragraph_format.first_line_indent = Cm(0.8)
            _add_markdown_runs_to_paragraph(p, para_text, chosen_font)

    buf = io.BytesIO()
    doc.save(buf)
    slug = _safe_filename_slug(str(vol["series_title"]))
    filename = f"{slug}_Vol{vol['volume_number']}.docx"
    return filename, buf.getvalue()


# ---------- 2. Export EPUB ----------

def export_volume_epub(
    volume_id: int, db_path: Path | str | None = None
) -> tuple[str, bytes]:
    """Export an entire Volume to a clean .epub ebook with interactive chapter Table of Contents."""
    vol, chapters = _load_volume_and_chapters(volume_id, db_path=db_path)

    book = epub.EpubBook()
    book_id = f"ln-studio-s{vol['series_id']}-v{vol['volume_number']}"
    _, _, book_title = _format_export_volume_titles(
        str(vol["series_title"] or ""),
        int(vol["volume_number"]),
        str(vol["title"] or ""),
    )
    book.set_identifier(book_id)
    book.set_title(book_title)
    book.set_language("vi")
    book.add_author("LN-Studio")

    css_item = epub.EpubItem(
        uid="style_main",
        file_name="style/main.css",
        media_type="text/css",
        content=_EPUB_CSS.encode("utf-8"),
    )
    book.add_item(css_item)

    epub_chapters: list[epub.EpubHtml] = []
    toc_links: list[epub.Link] = []
    embedded_images: dict[str, str] = {}

    # Group continuation parts into their parent chapter so EPUB TOC & spine stay clean
    epub_groups: list[dict[str, Any]] = []
    for ch in chapters:
        is_cont = bool(ch.get("is_continuation"))
        inc_toc = bool(ch.get("include_in_toc", 1))
        tr_title = str(ch.get("translated_title") or "").strip()
        raw_title = str(ch.get("title") or "").strip()
        heading_text = tr_title or raw_title
        body_text = (ch["translated_text"] or "").strip()

        if is_cont and epub_groups:
            if body_text:
                epub_groups[-1]["bodies"].append(body_text)
            continue

        emit_heading = bool(inc_toc and heading_text)
        if not emit_heading and not body_text:
            continue

        epub_groups.append(
            {
                "idx": int(ch["chapter_index"]),
                "heading": heading_text if emit_heading else "",
                "tr_title": tr_title,
                "raw_title": raw_title,
                "include_in_toc": emit_heading,
                "bodies": [body_text] if body_text else [],
            }
        )

    for g_idx, grp in enumerate(epub_groups, start=1):
        heading_text = grp["heading"]
        combined_body = "\n\n".join(b for b in grp["bodies"] if b.strip()).strip()
        if combined_body:
            html_blocks: list[str] = []
            body_lines = [ln.strip() for ln in re.split(r"\r?\n+", combined_body) if ln.strip()]
            if (
                heading_text
                and body_lines
                and body_lines[0].strip("# ").strip().lower()
                in {t.lower() for t in (heading_text, grp["tr_title"], grp["raw_title"]) if t}
            ):
                body_lines = body_lines[1:]
            for line in body_lines:
                if not line:
                    continue
                img_match = _MD_IMAGE_LINE_RE.match(line)
                if img_match:
                    vol_ref = int(img_match.group("vol")) if img_match.group("vol") else volume_id
                    fname = img_match.group("rel_fname") or img_match.group("abs_fname") or ""
                    alt = img_match.group("alt") or fname
                    img_path = _resolve_media_path(vol_ref, fname)
                    if img_path is not None:
                        cache_key = f"{vol_ref}/{fname}"
                        if cache_key not in embedded_images:
                            epub_img_name = f"images/{fname}"
                            media_type = _MEDIA_TYPE_BY_EXT.get(
                                img_path.suffix.lower(), "image/jpeg"
                            )
                            img_item = epub.EpubImage(
                                uid=f"img_{len(embedded_images) + 1}",
                                file_name=epub_img_name,
                                media_type=media_type,
                                content=img_path.read_bytes(),
                            )
                            book.add_item(img_item)
                            embedded_images[cache_key] = epub_img_name
                        href = embedded_images[cache_key]
                        html_blocks.append(
                            f'<div class="illustration"><img src="{html.escape(href)}" alt="{html.escape(alt)}" /></div>'
                        )
                        continue
                html_blocks.append(f"<p>{_markdown_inline_to_html(line)}</p>")
            para_html = "\n".join(html_blocks)
        else:
            para_html = '<p class="subtitle">[Chương này chưa có bản dịch.]</p>'

        file_name = f"chap_{g_idx:03d}.xhtml"
        doc_title = heading_text or f"Phần {g_idx}"
        h1_html = f"<h1>{html.escape(heading_text)}</h1>\n" if heading_text else ""
        item = epub.EpubHtml(title=doc_title, file_name=file_name, lang="vi")
        item.add_item(css_item)
        item.content = (
            f"<html><head><title>{html.escape(doc_title)}</title>"
            f'<link rel="stylesheet" type="text/css" href="style/main.css" /></head>'
            f"<body>{h1_html}{para_html}\n</body></html>"
        )
        book.add_item(item)
        epub_chapters.append(item)
        if grp["include_in_toc"] and heading_text:
            toc_links.append(epub.Link(file_name, heading_text, f"chap_{g_idx:03d}"))

    book.toc = tuple(toc_links)
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    # Place nav at the end of spine so readers open directly onto cover/illustrations/first chapter
    book.spine = [*epub_chapters, "nav"]

    with tempfile.NamedTemporaryFile(suffix=".epub", delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        epub.write_epub(str(tmp_path), book)
        epub_bytes = tmp_path.read_bytes()
    finally:
        tmp_path.unlink(missing_ok=True)

    slug = _safe_filename_slug(str(vol["series_title"]))
    filename = f"{slug}_Vol{vol['volume_number']}.epub"
    return filename, epub_bytes


# ---------- 3. Volume-Wide Find & Replace (Literal + Regex) ----------

def _compile_search_pattern(
    query: str,
    *,
    use_regex: bool = False,
    case_sensitive: bool = False,
    whole_word: bool = False,
) -> re.Pattern[str]:
    if not query:
        raise ValueError("Chuỗi cần tìm không được để trống.")
    pattern_str = query if use_regex else re.escape(query)
    if whole_word:
        pattern_str = rf"(?<![\w])(?:{pattern_str})(?![\w])"
    flags = 0 if case_sensitive else re.IGNORECASE
    try:
        return re.compile(pattern_str, flags | re.UNICODE)
    except re.error as exc:
        raise ValueError(f"Biểu thức Regex không hợp lệ: {exc}")


def _apply_preserve_case_py(matched: str, replacement: str) -> str:
    """Mirror frontend Vietnamese Preserve Case (anh -> hắn, Anh -> Hắn, ANH -> HẮN, Title Case)."""
    if not matched or not replacement:
        return replacement
    upper_m = matched.upper()
    lower_m = matched.lower()
    if upper_m == lower_m:
        return replacement
    if matched == upper_m:
        return replacement.upper()
    if matched == lower_m:
        return replacement.lower()
    if len(matched) >= 1 and matched[0] == matched[0].upper() and matched[0] != matched[0].lower() and matched[1:] == matched[1:].lower():
        return replacement[0].upper() + replacement[1:].lower()
    words = [w for w in matched.split() if w]
    if len(words) > 1 and all(w[0] == w[0].upper() for w in words):
        parts = re.split(r"(\s+)", replacement)
        return "".join(
            (p[0].upper() + p[1:].lower()) if p.strip() else p for p in parts
        )
    return replacement


def _build_line_starts(text: str) -> list[int]:
    starts = [0]
    idx = 0
    while True:
        pos = text.find("\n", idx)
        if pos == -1:
            break
        starts.append(pos + 1)
        idx = pos + 1
    return starts


def _find_line_index(line_starts: list[int], offset: int) -> int:
    lo = 0
    hi = len(line_starts) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        if line_starts[mid] <= offset:
            lo = mid + 1
        else:
            hi = mid - 1
    return max(0, hi)


def _search_chapter_row(
    r: Any,
    pattern: re.Pattern[str],
    sides: list[str],
    max_matches_per_chapter: int,
) -> tuple[dict[str, Any] | None, int]:
    ch_matches: list[dict[str, Any]] = []
    ch_total = 0
    truncated = False

    for side in sides:
        raw_str = str(r["raw_text"] if side == "raw" else r["translated_text"] or "")
        text = raw_str.replace("\r\n", "\n").replace("\r", "\n")
        if not text:
            continue
        line_starts = _build_line_starts(text)
        lines = text.split("\n")

        for m in pattern.finditer(text):
            if m.end() == m.start():
                continue
            ch_total += 1
            if len(ch_matches) >= max_matches_per_chapter:
                truncated = True
                continue
            line_idx = _find_line_index(line_starts, m.start())
            line_start = line_starts[line_idx]
            line_text = lines[line_idx] if line_idx < len(lines) else ""
            col_start = m.start() - line_start
            col_end = min(len(line_text), m.end() - line_start)
            ch_matches.append(
                {
                    "side": side,
                    "line_number": line_idx + 1,
                    "col_start": col_start,
                    "col_end": col_end,
                    "match_start": m.start(),
                    "match_end": m.end(),
                    "line_text": line_text,
                    "matched_text": m.group(0),
                }
            )

    if ch_total == 0:
        return None, 0
    tr_title = str(r["translated_title"] or "") if "translated_title" in r.keys() else ""
    return (
        {
            "chapter_id": int(r["id"]),
            "chapter_index": int(r["chapter_index"]),
            "title": str(r["title"] or ""),
            "translated_title": tr_title,
            "match_count": ch_total,
            "truncated": truncated,
            "matches": ch_matches,
        },
        ch_total,
    )


def search_single_chapter(
    chapter_id: int,
    query: str,
    *,
    scope: str = "translated",
    use_regex: bool = False,
    case_sensitive: bool = False,
    whole_word: bool = False,
    max_matches_per_chapter: int = 150,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Incremental 1-chapter re-scan for Global Search after editing/auto-saving a chapter."""
    pattern = _compile_search_pattern(
        query,
        use_regex=use_regex,
        case_sensitive=case_sensitive,
        whole_word=whole_word,
    )
    sides: list[str] = (
        ["translated", "raw"]
        if scope == "both"
        else ["raw"] if scope == "raw" else ["translated"]
    )
    with db_session(db_path) as conn:
        row = conn.execute(
            """
            SELECT id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   raw_text, translated_text
            FROM chapters
            WHERE id = ?
            """,
            (chapter_id,),
        ).fetchone()
    if row is None:
        raise LookupError("Không tìm thấy chương.")

    group, _ = _search_chapter_row(row, pattern, sides, max_matches_per_chapter)
    if group is not None:
        return group
    return {
        "chapter_id": int(row["id"]),
        "chapter_index": int(row["chapter_index"]),
        "title": str(row["title"] or ""),
        "translated_title": str(row["translated_title"] or ""),
        "match_count": 0,
        "truncated": False,
        "matches": [],
    }


def search_volume_chapters(
    volume_id: int,
    query: str,
    *,
    scope: str = "translated",
    use_regex: bool = False,
    case_sensitive: bool = False,
    whole_word: bool = False,
    max_matches_per_chapter: int = 150,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Instant VS Code-style search across all chapters in a Volume (translated, raw, or both)."""
    pattern = _compile_search_pattern(
        query,
        use_regex=use_regex,
        case_sensitive=case_sensitive,
        whole_word=whole_word,
    )
    sides: list[str] = (
        ["translated", "raw"]
        if scope == "both"
        else ["raw"] if scope == "raw" else ["translated"]
    )

    chapters_out: list[dict[str, Any]] = []
    total_matches = 0

    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy tập truyện.")

        rows = conn.execute(
            """
            SELECT id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   raw_text, translated_text
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

    for r in rows:
        group, ch_total = _search_chapter_row(r, pattern, sides, max_matches_per_chapter)
        total_matches += ch_total
        if group is not None:
            chapters_out.append(group)

    return {
        "volume_id": volume_id,
        "query": query,
        "scope": scope,
        "total_matches": total_matches,
        "chapters_matched": len(chapters_out),
        "chapters": chapters_out,
    }


def find_replace_volume(
    volume_id: int,
    find_text: str,
    replace_text: str,
    *,
    scope: str = "translated",
    use_regex: bool = False,
    case_sensitive: bool = True,
    whole_word: bool = False,
    preserve_case: bool = False,
    dry_run: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Batch Find & Replace across chapters in a Volume (supports scope, whole_word, preserve_case, Regex & dry_run)."""
    pattern = _compile_search_pattern(
        find_text,
        use_regex=use_regex,
        case_sensitive=case_sensitive,
        whole_word=whole_word,
    )
    replace_translated = scope in ("translated", "both")
    replace_raw = scope in ("raw", "both")

    def _replace_match(m: re.Match[str]) -> str:
        matched = m.group(0)
        if use_regex:
            try:
                resolved = m.expand(replace_text)
            except re.error as exc:
                raise ValueError(f"Chuỗi thay thế Regex không hợp lệ: {exc}")
        else:
            resolved = replace_text
        return _apply_preserve_case_py(matched, resolved) if preserve_case else resolved

    affected_chapters: list[dict[str, Any]] = []
    snapshot_chapters: list[dict[str, Any]] = []
    total_matches = 0
    history_id: int | None = None

    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy tập truyện.")

        rows = conn.execute(
            """
            SELECT id, chapter_index, title, raw_text, masked_raw_text, translated_text, char_ratio
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

        for r in rows:
            translated = str(r["translated_text"] or "")
            raw = str(r["raw_text"] or "")
            new_translated = translated
            new_raw = raw
            count_tr = 0
            count_raw = 0
            snippet = ""

            if replace_translated and translated:
                first_m = pattern.search(translated)
                new_translated, count_tr = pattern.subn(_replace_match, translated)
                if count_tr > 0 and first_m:
                    s_idx = max(0, first_m.start() - 35)
                    e_idx = min(len(translated), first_m.end() + 35)
                    snippet = translated[s_idx:e_idx].replace("\n", " ")

            if replace_raw and raw:
                first_m = pattern.search(raw)
                new_raw, count_raw = pattern.subn(_replace_match, raw)
                if count_raw > 0 and first_m and not snippet:
                    s_idx = max(0, first_m.start() - 35)
                    e_idx = min(len(raw), first_m.end() + 35)
                    snippet = raw[s_idx:e_idx].replace("\n", " ")

            ch_count = count_tr + count_raw
            if ch_count > 0:
                total_matches += ch_count
                affected_chapters.append(
                    {
                        "chapter_id": int(r["id"]),
                        "chapter_index": int(r["chapter_index"]),
                        "title": str(r["title"] or ""),
                        "matches": ch_count,
                        "sample_snippet": snippet,
                    }
                )

                if not dry_run:
                    snapshot_chapters.append(
                        {
                            "chapter_id": int(r["id"]),
                            "raw_text": raw if replace_raw else None,
                            "translated_text": translated if replace_translated else None,
                            "char_ratio": float(r["char_ratio"] or 0.0),
                        }
                    )
                    src_ref = str(r["masked_raw_text"] or new_raw or "")
                    ratio = round(len(new_translated.strip()) / max(1, len(src_ref.strip())), 4)
                    conn.execute(
                        """
                        UPDATE chapters
                        SET raw_text = ?,
                            translated_text = ?,
                            char_ratio = ?,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """,
                        (new_raw, new_translated, ratio, int(r["id"])),
                    )

        if not dry_run and snapshot_chapters:
            cur_hist = conn.execute(
                """
                INSERT INTO replace_history (
                    volume_id, scope, find_text, replace_text,
                    chapters_affected, total_matches, snapshot_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    volume_id,
                    scope,
                    find_text,
                    replace_text,
                    len(snapshot_chapters),
                    total_matches,
                    json.dumps(snapshot_chapters, ensure_ascii=False),
                ),
            )
            history_id = int(cur_hist.lastrowid)
            # Keep only the 10 most recent replace snapshots per volume
            conn.execute(
                """
                DELETE FROM replace_history
                WHERE volume_id = ?
                  AND id NOT IN (
                      SELECT id FROM replace_history
                      WHERE volume_id = ?
                      ORDER BY id DESC
                      LIMIT 10
                  )
                """,
                (volume_id, volume_id),
            )

    return {
        "volume_id": volume_id,
        "dry_run": dry_run,
        "use_regex": use_regex,
        "case_sensitive": case_sensitive,
        "total_matches": total_matches,
        "chapters_affected": len(affected_chapters),
        "affected_chapters": affected_chapters,
        "history_id": history_id,
    }


def list_replace_history(
    volume_id: int,
    *,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy tập truyện.")
        rows = conn.execute(
            """
            SELECT id, volume_id, scope, find_text, replace_text,
                   chapters_affected, total_matches, created_at
            FROM replace_history
            WHERE volume_id = ?
            ORDER BY id DESC
            LIMIT 10
            """,
            (volume_id,),
        ).fetchall()
    return {
        "volume_id": volume_id,
        "items": [dict(r) for r in rows],
    }


def undo_replace_history(
    volume_id: int,
    history_id: int,
    *,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    restored = 0
    with db_session(db_path) as conn:
        row = conn.execute(
            """
            SELECT id, volume_id, scope, snapshot_json
            FROM replace_history
            WHERE id = ? AND volume_id = ?
            """,
            (history_id, volume_id),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy bản lưu lịch sử thay thế này.")

        try:
            snaps = json.loads(str(row["snapshot_json"] or "[]"))
        except (ValueError, TypeError):
            snaps = []

        for item in snaps:
            ch_id = int(item["chapter_id"])
            updates: list[str] = []
            params: list[Any] = []
            if item.get("raw_text") is not None:
                updates.append("raw_text = ?")
                params.append(str(item["raw_text"]))
            if item.get("translated_text") is not None:
                updates.append("translated_text = ?")
                params.append(str(item["translated_text"]))
            if "char_ratio" in item and item["char_ratio"] is not None:
                updates.append("char_ratio = ?")
                params.append(float(item["char_ratio"]))
            if updates:
                updates.append("updated_at = CURRENT_TIMESTAMP")
                params.append(ch_id)
                cur = conn.execute(
                    f"UPDATE chapters SET {', '.join(updates)} WHERE id = ?",
                    params,
                )
                restored += cur.rowcount

        conn.execute("DELETE FROM replace_history WHERE id = ?", (history_id,))

    event_bus.publish(
        "volume_replace_undone",
        {"volume_id": volume_id, "history_id": history_id, "restored_chapters": restored},
    )
    return {
        "history_id": history_id,
        "volume_id": volume_id,
        "restored_chapters": restored,
    }


# ---------- 4. Proofread Data, Cached Prefix-Trie Matcher, Auto-Save & Selection Retranslation ----------

_TRIE_HIT_KEY = "\x00"
_PROOFREAD_TRIE_LOCK = threading.RLock()
_GLOSSARY_VERSION_BY_SERIES: dict[int, int] = {}
_PROOFREAD_TRIE_CACHE: dict[tuple[Any, ...], "_CachedProofreadMatcher"] = {}
_MAX_CACHED_MATCHERS = 24


def invalidate_proofread_glossary_cache(series_id: int | None = None) -> None:
    """Bump glossary cache version and evict cached proofread Trie matchers."""
    with _PROOFREAD_TRIE_LOCK:
        if series_id is None:
            for sid in list(_GLOSSARY_VERSION_BY_SERIES.keys()):
                _GLOSSARY_VERSION_BY_SERIES[sid] = _GLOSSARY_VERSION_BY_SERIES.get(sid, 0) + 1
            _PROOFREAD_TRIE_CACHE.clear()
        else:
            sid_int = int(series_id)
            _GLOSSARY_VERSION_BY_SERIES[sid_int] = _GLOSSARY_VERSION_BY_SERIES.get(sid_int, 0) + 1
            stale = [k for k in _PROOFREAD_TRIE_CACHE if k[1] == sid_int]
            for k in stale:
                _PROOFREAD_TRIE_CACHE.pop(k, None)


def _on_event_bus_publish(event_type: str, payload: dict[str, Any]) -> None:
    if event_type == "glossary_updated":
        sid = payload.get("series_id")
        invalidate_proofread_glossary_cache(int(sid) if sid is not None else None)


event_bus.register_hook(_on_event_bus_publish)


def _is_ascii_alnum(ch: str) -> bool:
    o = ord(ch)
    return (48 <= o <= 57) or (65 <= o <= 90) or (97 <= o <= 122)


def _insert_trie_pattern(root: dict[str, Any], pattern: str, term_idx: int) -> None:
    if not pattern:
        return
    node = root
    for ch in pattern:
        nxt = node.get(ch)
        if nxt is None:
            nxt = {}
            node[ch] = nxt
        node = nxt
    hits: list[int] | None = node.get(_TRIE_HIT_KEY)
    if hits is None:
        node[_TRIE_HIT_KEY] = [term_idx]
    elif term_idx not in hits:
        hits.append(term_idx)


def _scan_trie_stream(
    root: dict[str, Any],
    text: str,
    hit_indices: set[int],
    *,
    word_boundary: bool = False,
) -> None:
    if not root or not text:
        return
    n = len(text)
    get_root = root.get
    for i in range(n):
        if word_boundary and i > 0 and _is_ascii_alnum(text[i - 1]):
            continue
        node = get_root(text[i])
        if node is None:
            continue
        j = i
        while node is not None:
            hits = node.get(_TRIE_HIT_KEY)
            if hits is not None:
                if not word_boundary or j + 1 >= n or not _is_ascii_alnum(text[j + 1]):
                    hit_indices.update(hits)
            j += 1
            if j >= n:
                break
            node = node.get(text[j])


class _CachedProofreadMatcher:
    """Compiled O(L_text) prefix-Trie matcher preserving exact glossary_term_matches_text semantics."""

    __slots__ = (
        "source_lang",
        "ordered_terms",
        "literal_trie",
        "cf_trie",
        "ko_nospace_trie",
        "en_short_cs_trie",
        "en_long_cf_trie",
    )

    def __init__(self, source_lang: str, rows: list[Any]) -> None:
        lang = (source_lang or "ja").strip().lower()
        self.source_lang = lang
        self.ordered_terms: list[dict[str, Any]] = []
        self.literal_trie: dict[str, Any] = {}
        self.cf_trie: dict[str, Any] = {}
        self.ko_nospace_trie: dict[str, Any] = {}
        self.en_short_cs_trie: dict[str, Any] = {}
        self.en_long_cf_trie: dict[str, Any] = {}

        for g in rows:
            src = str(g["source_term"] or "")
            if not src:
                continue
            norm_key = str(g["normalized_key"] or "") if "normalized_key" in g.keys() else ""
            term_idx = len(self.ordered_terms)
            self.ordered_terms.append(
                {
                    "id": int(g["id"]),
                    "source_term": src,
                    "vi_term": str(g["vi_term"] or ""),
                    "reading": str(g["reading"] or ""),
                    "han_viet": str(g["han_viet"] or ""),
                    "english_meaning": str(g["english_meaning"] or ""),
                    "term_type": str(g["term_type"] or "Concept"),
                    "status": str(g["status"]),
                }
            )
            if lang == "en":
                seen_en: set[str] = set()
                for raw_cand in (src, norm_key):
                    norm = normalize_term_key(raw_cand)
                    if not norm or norm in seen_en:
                        continue
                    seen_en.add(norm)
                    if len(norm) <= 3:
                        _insert_trie_pattern(self.en_short_cs_trie, norm, term_idx)
                    else:
                        _insert_trie_pattern(self.en_long_cf_trie, norm.casefold(), term_idx)
                continue

            _insert_trie_pattern(self.literal_trie, src, term_idx)
            seen_cf: set[str] = set()
            for raw_cand in (src, norm_key):
                norm = normalize_term_key(raw_cand)
                if not norm:
                    continue
                cf = norm.casefold()
                if cf in seen_cf:
                    continue
                seen_cf.add(cf)
                _insert_trie_pattern(self.cf_trie, cf, term_idx)
                if lang == "ko":
                    compact = strip_horizontal_spaces(cf)
                    if len(compact) >= 2:
                        _insert_trie_pattern(self.ko_nospace_trie, compact, term_idx)

    def match_text(self, raw_text: str) -> list[dict[str, Any]]:
        if not raw_text or not self.ordered_terms:
            return []
        hit_indices: set[int] = set()
        raw_nfkc = unicodedata.normalize("NFKC", raw_text)

        if self.source_lang == "en":
            _scan_trie_stream(
                self.en_short_cs_trie, raw_nfkc, hit_indices, word_boundary=True
            )
            _scan_trie_stream(
                self.en_long_cf_trie, raw_nfkc.casefold(), hit_indices, word_boundary=True
            )
            return [self.ordered_terms[i] for i in sorted(hit_indices)]

        _scan_trie_stream(self.literal_trie, raw_text, hit_indices)
        base_cf = raw_nfkc.casefold()
        _scan_trie_stream(self.cf_trie, base_cf, hit_indices)
        no_furi_cf = strip_furigana_brackets(base_cf)
        if no_furi_cf != base_cf:
            _scan_trie_stream(self.cf_trie, no_furi_cf, hit_indices)
        if self.source_lang == "ko" and self.ko_nospace_trie:
            _scan_trie_stream(
                self.ko_nospace_trie,
                strip_horizontal_spaces(no_furi_cf),
                hit_indices,
            )
        return [self.ordered_terms[i] for i in sorted(hit_indices)]


def get_chapter_proofread_data(
    chapter_id: int,
    include_unapproved: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Return chapter raw + translated text along with Master Glossary terms occurring in this chapter.

    By default only ``status = 'approved'`` terms are returned. Set ``include_unapproved=True`` to
    also include ``status = 'translated'`` (pending review) terms; ``new`` and ``ignored`` are always excluded.
    Uses an in-memory prefix-Trie matcher keyed by (db_path, series_id, include_unapproved, glossary_version, db_sig).
    """
    db_key = str(Path(db_path).resolve()) if db_path is not None else "__default__"
    status_clause = (
        "status IN ('approved', 'translated')"
        if include_unapproved
        else "status = 'approved'"
    )

    with db_session(db_path) as conn:
        row = conn.execute(
            """
            SELECT c.*, v.series_id, v.volume_number, s.source_lang
            FROM chapters c
            JOIN volumes v ON v.id = c.volume_id
            JOIN series s ON s.id = v.series_id
            WHERE c.id = ?
            """,
            (chapter_id,),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy chương.")

        raw_text = str(row["raw_text"] or "")
        series_id = int(row["series_id"])
        source_lang = str(row["source_lang"] or "ja").lower()

        sig_row = conn.execute(
            f"""
            SELECT COUNT(*) AS cnt,
                   COALESCE(MAX(id), 0) AS max_id,
                   COALESCE(
                       SUM(
                           id * (
                               LENGTH(source_term) * 31
                               + LENGTH(COALESCE(vi_term, '')) * 17
                               + UNICODE(COALESCE(NULLIF(vi_term, ''), ' ')) * 7
                               + UNICODE(status)
                           )
                       ),
                       0
                   ) AS sig_sum
            FROM glossary_terms
            WHERE series_id = ? AND {status_clause}
            """,
            (series_id,),
        ).fetchone()
        db_sig = (
            int(sig_row["cnt"] or 0),
            int(sig_row["max_id"] or 0),
            int(sig_row["sig_sum"] or 0),
        )

        with _PROOFREAD_TRIE_LOCK:
            ver = _GLOSSARY_VERSION_BY_SERIES.get(series_id, 0)
            cache_key = (
                db_key,
                series_id,
                bool(include_unapproved),
                source_lang,
                ver,
                db_sig,
            )
            matcher = _PROOFREAD_TRIE_CACHE.get(cache_key)

        if matcher is None:
            glossary_rows = (
                conn.execute(
                    f"""
                    SELECT id, source_term, normalized_key, vi_term, reading, han_viet, english_meaning, term_type, status
                    FROM glossary_terms
                    WHERE series_id = ? AND {status_clause}
                    ORDER BY LENGTH(source_term) DESC, total_freq DESC
                    """,
                    (series_id,),
                ).fetchall()
                if db_sig[0] > 0
                else []
            )
            matcher = _CachedProofreadMatcher(source_lang, glossary_rows)
            with _PROOFREAD_TRIE_LOCK:
                if len(_PROOFREAD_TRIE_CACHE) >= _MAX_CACHED_MATCHERS:
                    oldest_key = next(iter(_PROOFREAD_TRIE_CACHE))
                    _PROOFREAD_TRIE_CACHE.pop(oldest_key, None)
                _PROOFREAD_TRIE_CACHE[cache_key] = matcher

    matched_glossary = matcher.match_text(raw_text)

    return {
        "id": int(row["id"]),
        "volume_id": int(row["volume_id"]),
        "series_id": series_id,
        "chapter_index": int(row["chapter_index"]),
        "title": str(row["title"] or ""),
        "translated_title": str(row["translated_title"] or "") if "translated_title" in row.keys() else "",
        "is_continuation": bool(row["is_continuation"]) if "is_continuation" in row.keys() else False,
        "include_in_toc": bool(row["include_in_toc"]) if "include_in_toc" in row.keys() else True,
        "raw_text": raw_text,
        "source_html": str(row["source_html"] or "") if "source_html" in row.keys() else "",
        "masked_raw_text": row["masked_raw_text"],
        "translated_text": str(row["translated_text"] or ""),
        "status": str(row["status"]),
        "used_slot": row["used_slot"],
        "char_ratio": float(row["char_ratio"] or 0.0),
        "error_message": row["error_message"],
        "updated_at": str(row["updated_at"]),
        "glossary_highlights": matched_glossary,
    }


class TranslationConflictError(Exception):
    """Raised when optimistic concurrency check detects a newer chapter revision on the server."""

    def __init__(self, server_updated_at: str, server_text: str) -> None:
        super().__init__(
            "Chương này vừa được chỉnh sửa từ thiết bị khác. Hãy tải bản mới nhất hoặc chọn ghi đè."
        )
        self.server_updated_at = server_updated_at
        self.server_text = server_text


def save_chapter_translation(
    chapter_id: int,
    translated_text: str,
    *,
    translated_title: str | None = None,
    expected_updated_at: str | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Persist edited translated_text (and optional translated_title) with optimistic concurrency check and SSE broadcast."""
    with db_session(db_path) as conn:
        row = conn.execute(
            "SELECT id, volume_id, raw_text, masked_raw_text, translated_text, COALESCE(translated_title, '') AS translated_title, status, updated_at FROM chapters WHERE id = ?",
            (chapter_id,),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy chương.")

        current_updated = str(row["updated_at"] or "")
        if expected_updated_at and expected_updated_at.strip() and current_updated:
            if expected_updated_at.strip() != current_updated:
                raise TranslationConflictError(
                    server_updated_at=current_updated,
                    server_text=str(row["translated_text"] or ""),
                )

        translated_text = unicodedata.normalize("NFC", translated_text)
        volume_id = int(row["volume_id"])
        src_ref = str(row["masked_raw_text"] or row["raw_text"] or "")
        ratio = round(len(translated_text.strip()) / max(1, len(src_ref.strip())), 4)
        new_status = str(row["status"])
        if translated_text.strip() and new_status in ("pending", "summarized", "failed", "blocked"):
            new_status = "completed"
        next_tr_title = (
            unicodedata.normalize("NFC", translated_title.strip())[:255]
            if translated_title is not None
            else str(row["translated_title"] or "")
        )

        conn.execute(
            """
            UPDATE chapters
            SET translated_text = ?,
                translated_title = ?,
                char_ratio = ?,
                status = ?,
                updated_at = STRFTIME('%Y-%m-%d %H:%M:%f', 'now')
            WHERE id = ?
            """,
            (translated_text, next_tr_title, ratio, new_status, chapter_id),
        )
        updated = conn.execute(
            "SELECT id, status, char_ratio, COALESCE(translated_title, '') AS translated_title, updated_at FROM chapters WHERE id = ?",
            (chapter_id,),
        ).fetchone()

    event_bus.publish(
        "chapter_saved",
        {
            "chapter_id": int(updated["id"]),
            "volume_id": volume_id,
            "updated_at": str(updated["updated_at"]),
        },
    )

    return {
        "chapter_id": int(updated["id"]),
        "status": str(updated["status"]),
        "char_ratio": float(updated["char_ratio"] or 0.0),
        "translated_chars": len(translated_text),
        "translated_title": str(updated["translated_title"] or ""),
        "updated_at": str(updated["updated_at"]),
    }


def retranslate_selection(
    chapter_id: int,
    selected_text: str,
    *,
    source_side: str = "translated",
    instruction: str = "",
    temperature: float = 0.5,
    model_override: str | None = None,
    thinking_level: str | None = None,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Retranslate or refine a highlighted text snippet using Gemini Pool / AIRouter + chapter context."""
    snippet = (selected_text or "").strip()
    if not snippet:
        raise ValueError("Đoạn văn bản bôi đen không được để trống.")

    with db_session(db_path) as conn:
        row = conn.execute(
            """
            SELECT c.id, c.volume_id, c.chapter_index, c.title, c.raw_text, c.translated_text,
                   s.title AS series_title, s.source_lang, s.system_prompt
            FROM chapters c
            JOIN volumes v ON v.id = c.volume_id
            JOIN series s ON s.id = v.series_id
            WHERE c.id = ?
            """,
            (chapter_id,),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy chương.")

        volume_id = int(row["volume_id"])
        raw_text = str(row["raw_text"] or "")

    rel_ctx = build_relevant_context(volume_id, raw_text, db_path=db_path)
    glossary_lines = [
        f"- {g['source_term']} = {g['vi_term']}"
        for g in rel_ctx.get("matched_glossary", [])[:60]
    ]
    rel_lines = [
        f"- {r['source_name']} → {r['target_name']}: {r['pair_pronoun']}"
        for r in rel_ctx.get("matched_relationships", [])[:30]
    ]

    context_sections: list[str] = []
    if glossary_lines:
        context_sections.append("Thuật ngữ đã duyệt:\n" + "\n".join(glossary_lines))
    if rel_lines:
        context_sections.append("Xưng hô đã chốt:\n" + "\n".join(rel_lines))

    side_desc = (
        "Đoạn gốc (Raw) cần dịch sang tiếng Việt"
        if source_side == "raw"
        else "Đoạn bản dịch tiếng Việt đang bôi đen cần dịch lại / hiệu đính sát nghĩa và mượt hơn dựa theo văn bản gốc"
    )
    extra_note = (
        f"\nYêu cầu bổ sung của biên tập viên: {instruction.strip()}\n"
        if instruction.strip()
        else ""
    )

    prompt = (
        f"Bộ truyện: {row['series_title']} ({str(row['source_lang']).upper()}) — Chương {row['chapter_index']}\n\n"
        + ("\n\n".join(context_sections) + "\n\n" if context_sections else "")
        + f"Văn bản gốc toàn chương (để đối chiếu ngữ cảnh):\n{raw_text[:8000]}\n\n"
        + f"{side_desc}:\n<<<\n{snippet}\n>>>\n"
        + extra_note
        + "\nHãy trả về DUY NHẤT đoạn bản dịch tiếng Việt thay thế cho đoạn nằm trong <<< >>>:"
    )

    system_inst = _SELECTION_RETRANSLATE_SYSTEM
    if (row["system_prompt"] or "").strip():
        system_inst += f"\n\nPhong cách riêng của bộ truyện:\n{row['system_prompt']}"

    if pool is not None:
        resp = pool.generate_content(
            prompt,
            system_instruction=system_inst,
            temperature=temperature,
            task_type="proofread_retranslate",
            models=[model_override] if model_override and model_override.strip() else None,
            thinking_level=thinking_level,
        )
    else:
        resp = ai_router.generate_content(
            prompt,
            system_instruction=system_inst,
            temperature=temperature,
            task_type="proofread_retranslate",
            models=[model_override] if model_override and model_override.strip() else None,
            thinking_level=thinking_level,
            db_path=db_path,
        )
    cleaned_out = (resp.text or "").strip()
    if cleaned_out.startswith("<<<") and cleaned_out.endswith(">>>"):
        cleaned_out = cleaned_out[3:-3].strip()

    return {
        "chapter_id": chapter_id,
        "original_selection": snippet,
        "retranslated_text": cleaned_out,
        "used_slot": resp.slot_id,
    }


_SINGLE_QUOTE_SMART_RE = re.compile(
    r"(?<![A-Za-z])'(?![A-Za-z])|(?:(?<=^)|(?<=[\s(\[{“—-]))'|'(?=$|[\s.,!?;:)\]}”])"
)


def transform_quotes_text(text: str, kind: str) -> tuple[str, int]:
    """Apply quote conversion safely to `text` and return (converted_text, replacement_count)."""
    if not text:
        return text, 0

    count = 0
    if kind == "double_to_curly":
        is_open = True

        def _rep_dq(_m: re.Match[str]) -> str:
            nonlocal is_open, count
            count += 1
            out = "“" if is_open else "”"
            is_open = not is_open
            return out

        return re.sub(r'"', _rep_dq, text), count

    if kind == "curly_to_double":
        out, n = re.subn(r"[“”]", '"', text)
        return out, n

    if kind == "single_to_curly":
        is_open = True

        def _rep_sq(_m: re.Match[str]) -> str:
            nonlocal is_open, count
            count += 1
            out = "‘" if is_open else "’"
            is_open = not is_open
            return out

        return _SINGLE_QUOTE_SMART_RE.sub(_rep_sq, text), count

    if kind == "curly_to_single":
        out, n = re.subn(r"[‘’]", "'", text)
        return out, n

    if kind == "jp_to_curly":
        n_open = text.count("「")
        n_close = text.count("」")
        out = text.replace("「", "“").replace("」", "”")
        return out, n_open + n_close

    raise ValueError(f"Kiểu đổi dấu ngoặc không hợp lệ: {kind}")


def transform_quotes_bulk(
    scope: str,
    kind: str,
    *,
    volume_id: int | None = None,
    series_id: int | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Bulk-convert quotation marks across translated_text of a volume or an entire series."""
    if scope == "volume":
        if volume_id is None:
            raise ValueError("Cần cung cấp volume_id khi đổi dấu ngoặc toàn tập.")
    elif scope == "series":
        if series_id is None:
            raise ValueError("Cần cung cấp series_id khi đổi dấu ngoặc toàn bộ truyện.")
    else:
        raise ValueError(f"Phạm vi không hợp lệ: {scope}")

    with db_session(db_path) as conn:
        if scope == "volume":
            vol = conn.execute(
                "SELECT id FROM volumes WHERE id = ?", (volume_id,)
            ).fetchone()
            if vol is None:
                raise LookupError("Không tìm thấy tập truyện.")
            rows = conn.execute(
                """
                SELECT id, raw_text, masked_raw_text, translated_text
                FROM chapters
                WHERE volume_id = ? AND translated_text IS NOT NULL AND TRIM(translated_text) != ''
                ORDER BY chapter_index ASC
                """,
                (volume_id,),
            ).fetchall()
        else:
            ser = conn.execute(
                "SELECT id FROM series WHERE id = ?", (series_id,)
            ).fetchone()
            if ser is None:
                raise LookupError("Không tìm thấy bộ truyện.")
            rows = conn.execute(
                """
                SELECT c.id, c.raw_text, c.masked_raw_text, c.translated_text
                FROM chapters c
                JOIN volumes v ON v.id = c.volume_id
                WHERE v.series_id = ? AND c.translated_text IS NOT NULL AND TRIM(c.translated_text) != ''
                ORDER BY v.volume_number ASC, c.chapter_index ASC
                """,
                (series_id,),
            ).fetchall()

        chapters_scanned = len(rows)
        chapters_modified = 0
        replacements_count = 0

        for r in rows:
            orig = str(r["translated_text"] or "")
            converted, rep_count = transform_quotes_text(orig, kind)
            if converted != orig and rep_count > 0:
                src_ref = str(r["masked_raw_text"] or r["raw_text"] or "")
                ratio = round(len(converted.strip()) / max(1, len(src_ref.strip())), 4)
                conn.execute(
                    """
                    UPDATE chapters
                    SET translated_text = ?,
                        char_ratio = ?,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (converted, ratio, int(r["id"])),
                )
                chapters_modified += 1
                replacements_count += rep_count

    return {
        "scope": scope,
        "kind": kind,
        "chapters_scanned": chapters_scanned,
        "chapters_modified": chapters_modified,
        "replacements_count": replacements_count,
    }
