"""Import pre-translated .docx / .epub / .txt files with safe Markdown formatting, title preservation & smart 1-to-many pairing."""

from __future__ import annotations

import hashlib
import io
import posixpath
import re
import tempfile
import unicodedata
from pathlib import Path
from typing import Any

import ebooklib
from bs4 import BeautifulSoup, NavigableString, Tag
from docx import Document
from ebooklib import epub

from app.core.database import db_session
from app.core.event_bus import event_bus
from app.services.epub_service import (
    BLOCK_TAGS,
    _AUXILIARY_TOC_TITLE_RE,
    _TEXT_CHAPTER_HEADING_RE,
    _build_toc_title_map,
    _extract_img_href,
    _sanitize_media_filename,
    decode_text_bytes,
    detect_image_ext,
    get_volume_media_dir,
    parse_epub_bytes,
)

_MD_IMAGE_TAG_RE = re.compile(
    r"!\[[^\]]*\]\((?:images/[^/\s)]+|/api/media/vol_\d+/[^/\s)]+|https?://[^\s)]+)\)"
)
_HEADING_STYLE_RE = re.compile(r"^(?:heading\s*[1-3]|tiêu\s*đề\s*[1-3])$", re.IGNORECASE)
_FALLBACK_CHAPTER_HEADING_RE = re.compile(
    r"^(?:chương|hồi|phần|tập|quyển|mở\s*đầu|lời\s*mở\s*đầu|lời\s*kết|kết\s*thúc|ngoại\s*truyện|phụ\s*lục|chapter|prologue|epilogue|interlude|afterword)\b",
    re.IGNORECASE,
)
_SPLIT_SUFFIX_RE = re.compile(
    r"\s*(?:\((?:phần|part)\s*\d+(?:\s*/\s*\d+)?\)|\(\d+\s*/\s*\d+\)|-\s*(?:phần|part)\s*\d+)\s*$",
    re.IGNORECASE,
)
_SCENE_BREAK_RE = re.compile(r"^(?:\*\s*\*\s*\*|-\s*-\s*-|_\s*_\s*_|◆+|◇+|★+|☆+|■+|●+|~{3,})$")
_A_BLIP_TAG = "{http://schemas.openxmlformats.org/drawingml/2006/main}blip"
_R_EMBED_ATTR = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed"


def _runs_to_safe_markdown(paragraph: Any) -> str:
    """Convert Word paragraph runs into clean Markdown (**bold**, *italic*) preserving literal '*' characters."""
    runs = getattr(paragraph, "runs", None) or []
    if not runs:
        return (paragraph.text or "").strip()

    merged: list[tuple[bool, bool, str]] = []
    for run in runs:
        txt = run.text or ""
        if not txt:
            continue
        is_bold = bool(run.bold)
        is_italic = bool(run.italic)
        if merged and merged[-1][0] == is_bold and merged[-1][1] == is_italic:
            prev_b, prev_i, prev_t = merged[-1]
            merged[-1] = (prev_b, prev_i, prev_t + txt)
        else:
            merged.append((is_bold, is_italic, txt))

    out_parts: list[str] = []
    for is_bold, is_italic, seg in merged:
        if not (is_bold or is_italic) or not seg.strip():
            out_parts.append(seg)
            continue
        lead_len = len(seg) - len(seg.lstrip())
        trail_len = len(seg) - len(seg.rstrip())
        lead = seg[:lead_len]
        trail = seg[len(seg) - trail_len :] if trail_len else ""
        core = seg.strip()
        if not core or not any(ch.isalnum() for ch in core):
            out_parts.append(seg)
            continue
        if is_bold and is_italic:
            out_parts.append(f"{lead}***{core}***{trail}")
        elif is_bold:
            out_parts.append(f"{lead}**{core}**{trail}")
        else:
            out_parts.append(f"{lead}*{core}*{trail}")

    return "".join(out_parts).strip()


def _extract_docx_paragraph_images(
    paragraph: Any,
    doc_part: Any,
    volume_id: int | None,
    saved_cache: dict[str, str],
) -> list[str]:
    """Extract inline images from a Word paragraph and save them into volume media dir as side='translated'."""
    if volume_id is None or doc_part is None:
        return []
    out: list[str] = []
    try:
        blips = paragraph._p.findall(f".//{_A_BLIP_TAG}")
    except Exception:
        blips = []
    if not blips:
        return out

    media_dir = get_volume_media_dir(volume_id)
    media_dir.mkdir(parents=True, exist_ok=True)

    for blip in blips:
        rid = blip.get(_R_EMBED_ATTR)
        if not rid or rid not in doc_part.related_parts:
            continue
        rel_part = doc_part.related_parts[rid]
        img_bytes = getattr(rel_part, "blob", b"") or b""
        ext = detect_image_ext(img_bytes)
        if not ext:
            continue
        digest = hashlib.sha256(img_bytes).hexdigest()
        if digest not in saved_cache:
            orig_name = Path(str(getattr(rel_part, "partname", "docx_img"))).name
            safe_fname = _sanitize_media_filename(orig_name, ext, img_bytes, prefix="tr_")
            (media_dir / safe_fname).write_bytes(img_bytes)
            saved_cache[digest] = safe_fname
        fname = saved_cache[digest]
        out.append(f"![image:{fname}](images/{fname})")
    return out


def _is_heading_style(paragraph: Any) -> bool:
    style = getattr(paragraph, "style", None)
    name = str(getattr(style, "name", "") or "").strip()
    if _HEADING_STYLE_RE.match(name):
        return True
    try:
        ppr = paragraph._p.pPr  # type: ignore[attr-defined]
        if ppr is not None:
            for child in ppr:
                if str(child.tag).endswith("outlineLvl"):
                    lvl_val = child.get(
                        "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val"
                    )
                    if lvl_val is not None and int(lvl_val) <= 2:
                        return True
    except Exception:
        pass
    return False


def parse_docx_translation_sections(
    file_bytes: bytes,
    *,
    keep_preamble: bool = True,
    volume_id: int | None = None,
) -> list[dict[str, Any]]:
    """Split a translated .docx file into chapter sections by Word Heading styles (or chapter title lines)."""
    try:
        doc = Document(io.BytesIO(file_bytes))
    except Exception as exc:
        raise ValueError(f"Không thể đọc tệp .docx: {exc}")

    paragraphs = list(doc.paragraphs)
    if not paragraphs:
        raise ValueError("Tệp .docx không có đoạn văn bản nào.")

    has_word_headings = any(
        _is_heading_style(p) and (p.text or "").strip() for p in paragraphs
    )
    saved_img_cache: dict[str, str] = {}

    sections: list[dict[str, Any]] = []
    preamble_lines: list[str] = []
    cur_title: str | None = None
    cur_lines: list[str] = []

    def _push_section(title: str, lines: list[str], *, is_preamble: bool = False) -> None:
        body = "\n\n".join(ln for ln in lines if ln).strip()
        if body or title:
            sections.append(
                {
                    "section_index": len(sections),
                    "title": title[:200],
                    "content": body,
                    "char_count": len(body),
                    "preview": body[:180].replace("\n", " "),
                    "is_preamble": is_preamble,
                }
            )

    def _flush() -> None:
        nonlocal cur_title, cur_lines
        if cur_title is not None:
            _push_section(cur_title, cur_lines, is_preamble=False)
        cur_title = None
        cur_lines = []

    for p in paragraphs:
        img_lines = _extract_docx_paragraph_images(p, doc.part, volume_id, saved_img_cache)
        plain = (p.text or "").strip()
        if not plain and not img_lines:
            continue

        is_head = False
        if plain:
            if has_word_headings:
                is_head = _is_heading_style(p)
            elif len(plain) <= 120 and (
                _FALLBACK_CHAPTER_HEADING_RE.match(plain) or _TEXT_CHAPTER_HEADING_RE.match(plain)
            ):
                is_head = True

        if is_head:
            if cur_title is None and preamble_lines and keep_preamble:
                pre_body = "\n\n".join(ln for ln in preamble_lines if ln).strip()
                pure_pre = _MD_IMAGE_TAG_RE.sub("", pre_body).strip()
                if len(pure_pre) >= 20 or _MD_IMAGE_TAG_RE.search(pre_body):
                    _push_section("Phần mở đầu (trước tiêu đề)", preamble_lines, is_preamble=True)
                preamble_lines = []
            elif cur_title is not None:
                _flush()
            cur_title = plain[:200]
            cur_lines = list(img_lines)
        else:
            md_line = _runs_to_safe_markdown(p) if plain else ""
            row_items = [x for x in [md_line, *img_lines] if x]
            if not row_items:
                continue
            if cur_title is None:
                if has_word_headings:
                    if keep_preamble:
                        preamble_lines.extend(row_items)
                else:
                    if keep_preamble:
                        preamble_lines.extend(row_items)
                    else:
                        cur_title = "Chương 1"
                        cur_lines.extend(row_items)
            else:
                cur_lines.extend(row_items)

    if cur_title is not None:
        _flush()
    elif preamble_lines:
        _push_section("Chương 1", preamble_lines, is_preamble=False)

    if not sections:
        all_lines = [_runs_to_safe_markdown(p) for p in paragraphs]
        body = "\n\n".join(ln for ln in all_lines if ln).strip()
        if not body:
            raise ValueError("Tệp .docx không có nội dung văn bản hợp lệ.")
        sections.append(
            {
                "section_index": 0,
                "title": "Toàn bộ nội dung",
                "content": body,
                "char_count": len(body),
                "preview": body[:180].replace("\n", " "),
                "is_preamble": False,
            }
        )

    non_empty = [s for s in sections if s["char_count"] > 0]
    if non_empty:
        for idx, s in enumerate(non_empty):
            s["section_index"] = idx
        return non_empty
    return sections


def _inline_html_to_markdown(node: Any) -> str:
    """Recursively convert inline XHTML formatting (<strong>/<b>/<em>/<i>) to clean Markdown."""
    if isinstance(node, NavigableString):
        return str(node)
    if not isinstance(node, Tag):
        return ""
    tag = (node.name or "").lower()
    if tag == "br":
        return "\n"
    inner = "".join(_inline_html_to_markdown(c) for c in node.children)
    if not inner:
        return ""
    if tag in ("strong", "b"):
        core = inner.strip()
        if not core or not any(ch.isalnum() for ch in core):
            return inner
        lead = inner[: len(inner) - len(inner.lstrip())]
        trail = inner[len(inner.rstrip()) :]
        return f"{lead}**{core}**{trail}"
    if tag in ("em", "i"):
        core = inner.strip()
        if not core or not any(ch.isalnum() for ch in core):
            return inner
        lead = inner[: len(inner) - len(inner.lstrip())]
        trail = inner[len(inner.rstrip()) :]
        return f"{lead}*{core}*{trail}"
    return inner


def _html_to_markdown_for_translation(
    html_bytes: bytes | str,
    *,
    image_resolver: Any = None,
) -> tuple[str, str]:
    try:
        soup = BeautifulSoup(html_bytes, "lxml")
    except Exception:
        soup = BeautifulSoup(html_bytes, "html.parser")

    doc_title = ""
    if soup.title and soup.title.string:
        doc_title = soup.title.string.strip()
    body = soup.body if soup.body is not None else soup

    if image_resolver is not None:
        for img_tag in list(body.find_all(["img", "image", "svg:image"])):
            href = _extract_img_href(img_tag)
            if not href:
                continue
            md_line = image_resolver(href)
            if not md_line:
                continue
            parent_svg = img_tag.find_parent("svg")
            marker = NavigableString(f"\n{md_line}\n")
            if parent_svg is not None and not parent_svg.get_text(strip=True):
                parent_svg.replace_with(marker)
            else:
                img_tag.replace_with(marker)

    for junk in body.find_all(["script", "style", "svg", "noscript"]):
        junk.decompose()

    first_heading_tag: Tag | None = None
    for h_tag in body.find_all(["h1", "h2", "h3"]):
        h_text = " ".join(h_tag.get_text(" ", strip=True).split())
        if h_text:
            doc_title = h_text
            first_heading_tag = h_tag
            break
    if first_heading_tag is not None:
        first_heading_tag.decompose()

    paragraphs: list[str] = []

    def _collect(node: Tag) -> None:
        inline_buf: list[str] = []

        def _flush_inline() -> None:
            if not inline_buf:
                return
            joined = "".join(inline_buf)
            for line in joined.splitlines():
                cleaned = re.sub(r"[ \t\r\f\v]+", " ", line).strip()
                if cleaned:
                    paragraphs.append(cleaned)
            inline_buf.clear()

        for child in node.children:
            if isinstance(child, NavigableString):
                inline_buf.append(str(child))
            elif isinstance(child, Tag):
                tname = (child.name or "").lower()
                if tname in BLOCK_TAGS:
                    _flush_inline()
                    has_nested = any(
                        isinstance(desc, Tag) and (desc.name or "").lower() in BLOCK_TAGS
                        for desc in child.find_all(True)
                    )
                    if has_nested:
                        _collect(child)
                    else:
                        md = _inline_html_to_markdown(child)
                        for line in md.splitlines():
                            cleaned = re.sub(r"[ \t\r\f\v]+", " ", line).strip()
                            if cleaned:
                                paragraphs.append(cleaned)
                else:
                    inline_buf.append(_inline_html_to_markdown(child))
        _flush_inline()

    _collect(body)
    return doc_title, "\n\n".join(paragraphs).strip()


def parse_epub_translation_sections(
    file_bytes: bytes,
    *,
    keep_preamble: bool = False,
    volume_id: int | None = None,
) -> list[dict[str, Any]]:
    """Parse a translated .epub file into Markdown sections grouped cleanly by TOC boundaries."""
    with tempfile.NamedTemporaryFile(suffix=".epub", delete=False) as tmp:
        tmp.write(file_bytes)
        tmp_path = Path(tmp.name)

    try:
        book = epub.read_epub(str(tmp_path), options={"ignore_ncx": False})
    except Exception as exc:
        raise ValueError(f"Không thể đọc tệp .epub: {exc}")
    finally:
        tmp_path.unlink(missing_ok=True)

    # First check TOC-grouped structure via parse_epub_bytes for consistent grouping,
    # while extracting rich bold/italic Markdown from each spine document
    epub_images_by_path: dict[str, tuple[str, bytes]] = {}
    epub_images_by_name: dict[str, tuple[str, bytes]] = {}
    for res in book.get_items():
        if res.get_type() in (ebooklib.ITEM_IMAGE, ebooklib.ITEM_COVER) or (res.media_type or "").startswith("image/"):
            res_name = (res.get_name() or "").replace("\\", "/").lstrip("./")
            data = res.get_content() or b""
            ext = detect_image_ext(data)
            if not ext:
                continue
            norm_p = posixpath.normpath(res_name)
            epub_images_by_path[norm_p.lower()] = (res_name, data)
            epub_images_by_name[Path(norm_p).name.lower()] = (res_name, data)

    media_dir: Path | None = None
    saved_cache: dict[str, str] = {}
    if volume_id is not None and epub_images_by_path:
        media_dir = get_volume_media_dir(volume_id)
        media_dir.mkdir(parents=True, exist_ok=True)

    toc_titles = _build_toc_title_map(book)
    raw_sections: list[tuple[str, str, bool]] = []

    for spine_entry in book.spine:
        idref = spine_entry[0] if isinstance(spine_entry, tuple) else str(spine_entry)
        item = book.get_item_with_id(idref)
        if item is None or item.get_type() != ebooklib.ITEM_DOCUMENT:
            continue
        item_name = (item.get_name() or "").replace("\\", "/").lstrip("./")
        doc_dir = posixpath.dirname(item_name)

        def _resolve_img(href: str) -> str | None:
            if volume_id is None or media_dir is None:
                return None
            clean_href = href.split("#")[0].split("?")[0].replace("\\", "/")
            joined = posixpath.normpath(posixpath.join(doc_dir, clean_href)).lstrip("./")
            found = epub_images_by_path.get(joined.lower()) or epub_images_by_name.get(
                Path(clean_href).name.lower()
            )
            if found is None:
                return None
            orig_name, img_bytes = found
            ext = detect_image_ext(img_bytes)
            if not ext:
                return None
            digest = hashlib.sha256(img_bytes).hexdigest()
            if digest not in saved_cache:
                fname = _sanitize_media_filename(orig_name, ext, img_bytes, prefix="tr_")
                (media_dir / fname).write_bytes(img_bytes)
                saved_cache[digest] = fname
            fname = saved_cache[digest]
            return f"![image:{fname}](images/{fname})"

        html_title, md_body = _html_to_markdown_for_translation(
            item.get_content(), image_resolver=_resolve_img if volume_id is not None else None
        )
        if not md_body.strip():
            continue
        toc_title = (
            toc_titles.get(item_name)
            or toc_titles.get(item_name.lower())
            or toc_titles.get(Path(item_name).name)
            or toc_titles.get(Path(item_name).name.lower())
            or ""
        )
        title = toc_title or html_title or ""
        raw_sections.append((title, md_body, bool(toc_title)))

    # Fall back to parse_epub_bytes if custom pass yields nothing
    if not raw_sections:
        epub_fallback = parse_epub_bytes(
            file_bytes, keep_furigana=False, volume_id=volume_id, group_by_toc=True
        )
        sections = []
        for title, body, _html in epub_fallback:
            pure_len = len(_MD_IMAGE_TAG_RE.sub("", body).strip())
            if not keep_preamble and pure_len < 50:
                continue
            sections.append(
                {
                    "section_index": len(sections),
                    "title": title[:200],
                    "content": body.strip(),
                    "char_count": len(body.strip()),
                    "preview": body.strip()[:180].replace("\n", " "),
                }
            )
        if not sections:
            raise ValueError("Tệp .epub không có nội dung văn bản hợp lệ.")
        return sections

    # Merge non-TOC fragments into current section (and handle preamble cleanly)
    grouped: list[dict[str, Any]] = []
    has_toc = sum(1 for _t, _b, is_toc in raw_sections if is_toc) >= 2
    for title, body, is_toc in raw_sections:
        pure_len = len(_MD_IMAGE_TAG_RE.sub("", body).strip())
        if not grouped:
            if not keep_preamble and pure_len < 50:
                continue
            grouped.append(
                {
                    "title": title or "Chương 1",
                    "parts": [body],
                }
            )
        elif has_toc and not is_toc:
            grouped[-1]["parts"].append(body)
        elif pure_len < 50 and not is_toc:
            grouped[-1]["parts"].append(body)
        else:
            grouped.append(
                {
                    "title": title or f"Chương {len(grouped) + 1}",
                    "parts": [body],
                }
            )

    out: list[dict[str, Any]] = []
    for idx, grp in enumerate(grouped):
        content = "\n\n".join(p.strip() for p in grp["parts"] if p.strip()).strip()
        if not content:
            continue
        is_pre = idx == 0 and bool(_AUXILIARY_TOC_TITLE_RE.match(grp["title"].strip()))
        out.append(
            {
                "section_index": len(out),
                "title": grp["title"][:200],
                "content": content,
                "char_count": len(content),
                "preview": content[:180].replace("\n", " "),
                "is_preamble": is_pre,
            }
        )
    if not out:
        raise ValueError("Tệp .epub không có nội dung văn bản hợp lệ.")
    return out


def parse_txt_translation_sections(
    file_bytes: bytes,
    *,
    keep_preamble: bool = True,
) -> list[dict[str, Any]]:
    """Parse a translated .txt file into chapter sections by heading lines, preserving optional preamble."""
    raw = decode_text_bytes(file_bytes).replace("\r\n", "\n").replace("\r", "\n")
    lines = raw.split("\n")
    if not any(ln.strip() for ln in lines):
        raise ValueError("Tệp .txt không có nội dung văn bản nào.")

    sections: list[dict[str, Any]] = []
    preamble_lines: list[str] = []
    cur_title: str | None = None
    cur_lines: list[str] = []

    def _push(title: str, body_lines: list[str], *, is_preamble: bool = False) -> None:
        # Collapse excessive blank lines while preserving paragraph breaks
        body = re.sub(r"\n{3,}", "\n\n", "\n".join(body_lines).strip()).strip()
        if body:
            sections.append(
                {
                    "section_index": len(sections),
                    "title": title[:200],
                    "content": body,
                    "char_count": len(body),
                    "preview": body[:180].replace("\n", " "),
                    "is_preamble": is_preamble,
                }
            )

    for ln in lines:
        stripped = ln.strip()
        is_heading = bool(
            stripped
            and len(stripped) <= 120
            and (
                _FALLBACK_CHAPTER_HEADING_RE.match(stripped)
                or _TEXT_CHAPTER_HEADING_RE.match(stripped)
            )
        )
        if is_heading:
            if cur_title is None:
                if keep_preamble and any(x.strip() for x in preamble_lines):
                    pre_body = "\n".join(preamble_lines).strip()
                    if len(pre_body) >= 20:
                        _push("Phần mở đầu (trước tiêu đề)", preamble_lines, is_preamble=True)
                preamble_lines = []
            else:
                _push(cur_title, cur_lines, is_preamble=False)
            cur_title = stripped
            cur_lines = []
        else:
            if cur_title is None:
                preamble_lines.append(ln)
            else:
                cur_lines.append(ln)

    if cur_title is not None:
        _push(cur_title, cur_lines, is_preamble=False)
    elif any(x.strip() for x in preamble_lines):
        _push("Chương 1", preamble_lines, is_preamble=False)

    if not sections:
        raise ValueError("Tệp .txt không có nội dung văn bản hợp lệ.")
    return sections


def parse_translation_file_sections(
    filename: str,
    file_bytes: bytes,
    *,
    keep_preamble: bool = True,
    volume_id: int | None = None,
) -> tuple[str, list[dict[str, Any]]]:
    """Dispatch translated book parsing across .docx, .epub, and .txt."""
    ext = Path(filename or "").suffix.lower()
    if ext == ".docx":
        return "docx", parse_docx_translation_sections(
            file_bytes, keep_preamble=keep_preamble, volume_id=volume_id
        )
    if ext == ".epub":
        return "epub", parse_epub_translation_sections(
            file_bytes, keep_preamble=keep_preamble, volume_id=volume_id
        )
    if ext == ".txt":
        return "txt", parse_txt_translation_sections(
            file_bytes, keep_preamble=keep_preamble
        )
    raise ValueError(
        f"Định dạng '{ext or 'không rõ'}' chưa được hỗ trợ. Chỉ chấp nhận .docx, .epub hoặc .txt."
    )


def _is_preferred_boundary(para: str) -> bool:
    s = para.strip()
    return bool(_MD_IMAGE_TAG_RE.fullmatch(s) or _SCENE_BREAK_RE.fullmatch(s))


def _split_content_proportionally(content: str, weights: list[int]) -> list[str]:
    """Split a translated section into len(weights) parts proportional to raw char weights,
    preferring paragraph boundaries adjacent to image tags (`![image:...]`) or scene dividers (`***`)."""
    n = len(weights)
    if n <= 1:
        return [content]
    norm = (content or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not norm:
        return [""] * n

    sep = "\n\n" if "\n\n" in norm else "\n"
    paras = [p for p in norm.split(sep) if p.strip()]
    if len(paras) <= 1:
        return [norm] + [""] * (n - 1)

    total_w = max(1, sum(max(1, w) for w in weights))
    cum_ratios: list[float] = []
    acc_w = 0
    for w in weights[:-1]:
        acc_w += max(1, w)
        cum_ratios.append(acc_w / total_w)

    total_chars = max(1, sum(len(p) for p in paras))
    prefix_chars: list[int] = [0]
    for p in paras:
        prefix_chars.append(prefix_chars[-1] + len(p))

    cut_indices: list[int] = [0]
    prev_cut = 0
    for r_idx, target_ratio in enumerate(cum_ratios):
        target_chars = target_ratio * total_chars
        remaining_slots = n - 1 - r_idx
        max_cut = len(paras) - remaining_slots
        min_cut = prev_cut + 1
        if min_cut > max_cut:
            cut_indices.append(max(prev_cut, min(len(paras), max_cut)))
            continue

        best_cut = min_cut
        best_cost = float("inf")
        tolerance = max(250.0, total_chars * 0.14)
        for candidate in range(min_cut, max_cut + 1):
            diff = abs(prefix_chars[candidate] - target_chars)
            # Strongly favor cutting right after an illustration or scene divider (`***`) within reasonable range
            bonus = 0.0
            if diff <= tolerance and (
                _is_preferred_boundary(paras[candidate - 1])
                or (candidate < len(paras) and _is_preferred_boundary(paras[candidate]))
            ):
                bonus = tolerance * 0.65
            cost = diff - bonus
            if cost < best_cost:
                best_cost = cost
                best_cut = candidate
        cut_indices.append(best_cut)
        prev_cut = best_cut

    cut_indices.append(len(paras))
    parts: list[str] = []
    for i in range(n):
        chunk = sep.join(paras[cut_indices[i] : cut_indices[i + 1]]).strip()
        parts.append(chunk)
    return parts


_PROLOGUE_KEY_RE = re.compile(r"(?:プロローグ|序章|prologue|mở\s*đầu|lời\s*mở\s*đầu)", re.IGNORECASE)
_AFTERWORD_KEY_RE = re.compile(r"(?:あとがき|後書き|afterword|lời\s*bạt|lời\s*kết|bạt)", re.IGNORECASE)
_EPILOGUE_KEY_RE = re.compile(r"(?:エピローグ|終章|epilogue|kết\s*thúc|chương\s*kết)", re.IGNORECASE)
_CHAPTER_NUM_KEY_RE = re.compile(
    r"(?:chapter[\.\-\s]*|chương\s*|hồi\s*|第|제\s*)(\d+)(?!\s*[\d])|(\d+)\s*[화장話章]",
    re.IGNORECASE,
)


def _extract_structural_key(title: str) -> str | None:
    t = (title or "").strip()
    if not t:
        return None
    if _PROLOGUE_KEY_RE.search(t):
        return "prologue"
    if _AFTERWORD_KEY_RE.search(t):
        return "afterword"
    if _EPILOGUE_KEY_RE.search(t):
        return "epilogue"
    m = _CHAPTER_NUM_KEY_RE.search(t)
    if m:
        num = m.group(1) or m.group(2)
        if num:
            return f"ch:{int(num)}"
    return None


def _group_raw_chapters_by_parent(raw_chapters: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Group consecutive raw chapters into logical parent chapters using `is_continuation` and `(Phần k)` suffixes."""
    groups: list[list[dict[str, Any]]] = []
    prev_base: str | None = None
    for ch in raw_chapters:
        title = str(ch["title"] or "").strip()
        is_cont = bool(ch.get("is_continuation"))
        has_split_tag = bool(_SPLIT_SUFFIX_RE.search(title))
        base = _SPLIT_SUFFIX_RE.sub("", title).strip().lower() if has_split_tag else title.lower()
        if groups and (is_cont or (has_split_tag and prev_base and base == prev_base)):
            groups[-1].append(ch)
        else:
            groups.append([ch])
            prev_base = base or None

    for g_idx, grp in enumerate(groups, start=1):
        g_size = len(grp)
        for p_idx, ch in enumerate(grp, start=1):
            ch["group_id"] = g_idx
            ch["group_size"] = g_size
            ch["part_in_group"] = p_idx
    return groups


def preview_docx_translation_import(
    volume_id: int,
    filename: str,
    file_bytes: bytes,
    *,
    keep_preamble: bool = True,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Parse .docx/.epub/.txt sections and compute smart parent-group 1-to-many pairing preview against raw chapters."""
    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.id, s.source_lang
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")
        source_lang = str(vol_row["source_lang"] or "ja")
        rows = conn.execute(
            """
            SELECT id, chapter_index, title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc,
                   raw_text, translated_text
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

    if not rows:
        raise ValueError("Tập này chưa có chương gốc nào để ghép bản dịch.")

    file_format, sections = parse_translation_file_sections(
        filename, file_bytes, keep_preamble=keep_preamble, volume_id=volume_id
    )

    raw_chapters: list[dict[str, Any]] = []
    skipped_image_chapters = 0
    for r in rows:
        raw_str = str(r["raw_text"] or "")
        pure_str = _MD_IMAGE_TAG_RE.sub("", raw_str).strip()
        pure_len = len(pure_str)
        title_str = str(r["title"] or "")
        is_cont = bool(r["is_continuation"])
        inc_toc = bool(r["include_in_toc"])
        is_img_only = pure_len < 50
        is_aux = (not is_cont) and (
            (not inc_toc)
            or is_img_only
            or bool(_AUXILIARY_TOC_TITLE_RE.match(title_str.strip()))
        )
        if is_img_only:
            skipped_image_chapters += 1
        raw_chapters.append(
            {
                "chapter_id": int(r["id"]),
                "chapter_index": int(r["chapter_index"]),
                "title": title_str,
                "raw_text_chars": pure_len,
                "is_image_only": is_img_only,
                "is_continuation": is_cont,
                "include_in_toc": inc_toc,
                "is_auxiliary": is_aux,
                "group_id": 0,
                "group_size": 1,
                "part_in_group": 1,
                "has_existing_translation": bool(str(r["translated_text"] or "").strip()),
            }
        )

    all_groups = _group_raw_chapters_by_parent(raw_chapters)
    story_groups = [g for g in all_groups if not g[0]["is_auxiliary"]]
    # If every group was classified auxiliary (unusual book), fall back to non-image groups
    if not story_groups:
        story_groups = [g for g in all_groups if not g[0]["is_image_only"]]

    pair_by_chapter_id: dict[int, dict[str, Any]] = {}
    used_proportional_split = False

    def _make_pair(
        ch: dict[str, Any],
        sec: dict[str, Any],
        *,
        translated_text: str,
        split_part: str = "",
        translated_title: str = "",
        note: str = "",
    ) -> dict[str, Any]:
        tr_chars = len(translated_text.strip())
        raw_chars = max(1, int(ch["raw_text_chars"] or 0))
        ratio = round(tr_chars / raw_chars, 2) if tr_chars > 0 else 0.0
        return {
            "chapter_id": ch["chapter_id"],
            "chapter_index": ch["chapter_index"],
            "section_index": sec["section_index"],
            "split_part": split_part,
            "translated_title": translated_title,
            "translated_text": translated_text,
            "translated_chars": tr_chars,
            "char_ratio": ratio,
            "note": note,
        }

    def _assign_section_to_group(sec: dict[str, Any], grp: list[dict[str, Any]]) -> None:
        nonlocal used_proportional_split
        if len(grp) == 1:
            pair_by_chapter_id[grp[0]["chapter_id"]] = _make_pair(
                grp[0],
                sec,
                translated_text=sec["content"],
                translated_title=sec["title"] if not sec.get("is_preamble") else "",
            )
            return
        used_proportional_split = True
        weights = [max(1, int(c["raw_text_chars"] or 1)) for c in grp]
        split_chunks = _split_content_proportionally(sec["content"], weights)
        for idx_in_grp, (ch, chunk) in enumerate(zip(grp, split_chunks), start=1):
            pair_by_chapter_id[ch["chapter_id"]] = _make_pair(
                ch,
                sec,
                translated_text=chunk,
                split_part=f"Phần {idx_in_grp}/{len(grp)}",
                translated_title=sec["title"] if idx_in_grp == 1 else "",
                note="Tự động chia theo nhóm chương cha",
            )

    preamble_secs = [s for s in sections if s.get("is_preamble")]
    story_secs = [s for s in sections if not s.get("is_preamble")]
    if not story_secs and preamble_secs:
        story_secs = preamble_secs
        preamble_secs = []

    if story_groups and story_secs:
        if len(story_secs) == len(story_groups):
            for sec, grp in zip(story_secs, story_groups):
                _assign_section_to_group(sec, grp)
        elif len(story_secs) == 1:
            # Single-section translation: split across all story chapters proportionally
            flat_story = [ch for grp in story_groups for ch in grp]
            _assign_section_to_group(story_secs[0], flat_story)
        else:
            # Match by structural key first (prologue / ch:N / afterword / epilogue), then sequential fill
            assigned_sec_ids: set[int] = set()
            assigned_grp_idxs: set[int] = set()
            sec_by_key: dict[str, dict[str, Any]] = {}
            for sec in story_secs:
                k = _extract_structural_key(sec["title"])
                if k and k not in sec_by_key:
                    sec_by_key[k] = sec
            for g_i, grp in enumerate(story_groups):
                gk = _extract_structural_key(grp[0]["title"])
                if gk and gk in sec_by_key:
                    sec = sec_by_key[gk]
                    if sec["section_index"] not in assigned_sec_ids:
                        _assign_section_to_group(sec, grp)
                        assigned_sec_ids.add(sec["section_index"])
                        assigned_grp_idxs.add(g_i)
            rem_secs = [s for s in story_secs if s["section_index"] not in assigned_sec_ids]
            rem_grps = [grp for g_i, grp in enumerate(story_groups) if g_i not in assigned_grp_idxs]
            for sec, grp in zip(rem_secs, rem_grps):
                _assign_section_to_group(sec, grp)

    # Optionally pair a preamble section (text before Heading 1) to the leading cover/front-matter chapter if sizes align
    if preamble_secs and all_groups and all_groups[0][0]["is_auxiliary"]:
        lead_grp = all_groups[0]
        pre_sec = preamble_secs[0]
        lead_raw_chars = sum(max(0, int(c["raw_text_chars"])) for c in lead_grp)
        pre_len = len(_MD_IMAGE_TAG_RE.sub("", pre_sec["content"]).strip())
        if lead_raw_chars > 0 and pre_len <= max(3500, lead_raw_chars * 8):
            _assign_section_to_group(pre_sec, lead_grp)

    suggested_pairs: list[dict[str, Any]] = []
    for ch in raw_chapters:
        cid = ch["chapter_id"]
        if cid in pair_by_chapter_id:
            suggested_pairs.append(pair_by_chapter_id[cid])
        elif ch["is_auxiliary"]:
            suggested_pairs.append(
                {
                    "chapter_id": cid,
                    "chapter_index": ch["chapter_index"],
                    "section_index": None,
                    "split_part": "",
                    "translated_title": "",
                    "translated_text": "",
                    "translated_chars": 0,
                    "char_ratio": 0.0,
                    "note": "Mục bìa / phụ trợ — bỏ qua tự động (có thể chọn thủ công nếu cần)",
                }
            )
        else:
            suggested_pairs.append(
                {
                    "chapter_id": cid,
                    "chapter_index": ch["chapter_index"],
                    "section_index": None,
                    "split_part": "",
                    "translated_title": "",
                    "translated_text": "",
                    "translated_chars": 0,
                    "char_ratio": 0.0,
                    "note": "Chưa ghép — chọn mục bản dịch thủ công nếu cần",
                }
            )

    return {
        "volume_id": volume_id,
        "filename": filename,
        "source_lang": source_lang,
        "file_format": file_format,
        "keep_preamble": keep_preamble,
        "sections": sections,
        "raw_chapters": raw_chapters,
        "suggested_pairs": suggested_pairs,
        "skipped_image_chapters": skipped_image_chapters,
        "used_proportional_split": used_proportional_split,
    }


def commit_docx_translations(
    volume_id: int,
    items: list[dict[str, Any]],
    *,
    prepend_title_to_body: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Commit confirmed chapter_id -> (translated_title, translated_text) mappings into SQLite."""
    updated = 0
    skipped_empty = 0

    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy tập truyện.")

        for entry in items:
            ch_id = int(entry["chapter_id"])
            text = unicodedata.normalize(
                "NFC", str(entry.get("translated_text") or "").strip()
            )
            tr_title_provided = "translated_title" in entry and entry["translated_title"] is not None
            tr_title = unicodedata.normalize(
                "NFC", str(entry.get("translated_title") or "").strip()
            )[:255]
            if not text:
                skipped_empty += 1
                continue
            ch_row = conn.execute(
                """
                SELECT id, raw_text, masked_raw_text, COALESCE(is_continuation, 0) AS is_continuation
                FROM chapters WHERE id = ? AND volume_id = ?
                """,
                (ch_id, volume_id),
            ).fetchone()
            if ch_row is None:
                continue

            is_cont = bool(ch_row["is_continuation"])
            effective_title = "" if is_cont else tr_title

            if prepend_title_to_body and effective_title:
                first_line = text.splitlines()[0].strip() if text else ""
                if first_line.lower() != effective_title.lower():
                    text = f"{effective_title}\n\n{text}"

            src_ref = str(ch_row["masked_raw_text"] or ch_row["raw_text"] or "")
            ratio = round(len(text) / max(1, len(src_ref.strip())), 4)
            if is_cont or tr_title_provided:
                conn.execute(
                    """
                    UPDATE chapters
                    SET translated_text = ?,
                        translated_title = ?,
                        char_ratio = ?,
                        status = 'completed',
                        used_slot = 'translation_import',
                        error_message = NULL,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (text, effective_title, ratio, ch_id),
                )
            else:
                conn.execute(
                    """
                    UPDATE chapters
                    SET translated_text = ?,
                        char_ratio = ?,
                        status = 'completed',
                        used_slot = 'translation_import',
                        error_message = NULL,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (text, ratio, ch_id),
                )
            updated += 1

    # Always reconcile volume_images after translation commit so all `tr_*` / translated-only images get side='translated'
    try:
        from app.services.media_service import sync_volume_images

        sync_volume_images(volume_id, db_path=db_path)
    except Exception:
        pass

    if updated > 0:
        event_bus.publish(
            "chapters_updated",
            {"volume_id": volume_id, "updated_chapters": updated},
        )

    return {
        "volume_id": volume_id,
        "updated_chapters": updated,
        "skipped_empty": skipped_empty,
    }
