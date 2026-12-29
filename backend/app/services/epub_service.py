"""EPUB, TXT, and DOCX import service with comprehensive ruby/furigana and splitting support."""

from __future__ import annotations

import hashlib
import io
import os
import posixpath
import re
import shutil
import sqlite3
import tempfile
import unicodedata
import warnings
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal

import ebooklib
from bs4 import BeautifulSoup, NavigableString, Tag, XMLParsedAsHTMLWarning
from docx import Document
from ebooklib import epub

warnings.filterwarnings("ignore", category=XMLParsedAsHTMLWarning)

from app.core.database import PROJECT_ROOT, db_session

SplitMode = Literal["epub_chapters", "chunk_chars"]

_SAFE_MEDIA_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def get_media_root() -> Path:
    env_dir = os.environ.get("LN_STUDIO_MEDIA_DIR")
    if env_dir:
        return Path(env_dir)
    return PROJECT_ROOT / "data" / "media"


def get_volume_media_dir(volume_id: int) -> Path:
    return get_media_root() / f"vol_{volume_id}"


def cleanup_volume_media(volume_id: int) -> None:
    media_dir = get_volume_media_dir(volume_id)
    if media_dir.is_dir():
        shutil.rmtree(media_dir, ignore_errors=True)


def list_volume_media(volume_id: int) -> list[dict[str, Any]]:
    media_dir = get_volume_media_dir(volume_id)
    if not media_dir.is_dir():
        return []
    items: list[dict[str, Any]] = []
    for f in sorted(media_dir.iterdir()):
        if f.is_file():
            items.append(
                {
                    "filename": f.name,
                    "url": f"/api/media/vol_{volume_id}/{f.name}",
                    "size_bytes": f.stat().st_size,
                }
            )
    return items


def detect_image_ext(data: bytes) -> str | None:
    """Validate image bytes via magic headers without requiring Pillow."""
    if not data or len(data) < 8:
        return None
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if data[:4] == b"RIFF" and len(data) >= 12 and data[8:12] == b"WEBP":
        return ".webp"
    if data.startswith(b"BM"):
        return ".bmp"
    if len(data) >= 12 and data[4:8] == b"ftyp" and any(
        brand in data[8:24] for brand in (b"avif", b"avis")
    ):
        return ".avif"
    return None


def _sanitize_media_filename(
    raw_name: str, fallback_ext: str, content_bytes: bytes, *, prefix: str = ""
) -> str:
    base = Path(raw_name).name
    stem = _SAFE_MEDIA_NAME_RE.sub("_", Path(base).stem).strip("._") or "img"
    ext = Path(base).suffix.lower()
    if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif"}:
        ext = fallback_ext
    short_hash = hashlib.sha256(content_bytes).hexdigest()[:8]
    clean_prefix = prefix.strip()
    if clean_prefix and not stem.lower().startswith(clean_prefix.lower()):
        stem = f"{clean_prefix}{stem}"
    return f"{stem[:44]}_{short_hash}{ext}"

BLOCK_TAGS = {
    "p",
    "div",
    "blockquote",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "tr",
    "pre",
    "dt",
    "dd",
    "figcaption",
}

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？!?\.\n])")
_MULTI_BLANK_LINES_RE = re.compile(r"\n{3,}")
_TEXT_CHAPTER_HEADING_RE = re.compile(
    r"^(?:[►▶▷■□◆◇★☆•・\[]|［)?(?:"
    r"(?:第[一二三四五六七八九十百千万〇零0-9０-９]+[章話回部節巻幕])|"
    r"(?:プロローグ|エピローグ|序章|終章|幕間|あとがき|外伝|番外編)|"
    r"(?:Chapter[\.\-\s]*\d+|Prologue|Epilogue|Interlude|Afterword)|"
    r"(?:Chương\s+\d+|Hồi\s+\d+|Phần\s+\d+|Quyển\s+\d+|Mở\s+đầu|Lời\s+mở\s+đầu|Kết\s+thúc|Ngoại\s+truyện)|"
    r"(?:제\s*\d+\s*[화장부편]|프롤로그|에필로그)"
    r")(?:[\]］])?(?:[\s\u3000:：.\-—–].*)?$",
    re.IGNORECASE,
)

_AUXILIARY_TOC_TITLE_RE = re.compile(
    r"^(?:表紙|カバー|口絵|扉|目次|奥付|本扉|カラー口絵|cover|title\s*page|table\s*of\s*contents|toc|colophon|copyright|bìa(?:\s*sách|\s*&\s*.*)?|mục\s*lục)$",
    re.IGNORECASE,
)


@dataclass
class ParsedChapter:
    chapter_index: int
    title: str
    raw_text: str
    source_html: str = ""
    is_continuation: bool = False
    include_in_toc: bool = True


def _extract_single_ruby(ruby_tag: Tag) -> tuple[str, str]:
    """Extract (base_text, reading_text) from a single <ruby> tag, ignoring <rp>."""
    # Remove any <rp> tags inside this ruby element
    for rp in ruby_tag.find_all("rp"):
        rp.decompose()

    base_parts: list[str] = []
    rt_parts: list[str] = []

    children = list(ruby_tag.children)
    for idx, child in enumerate(children):
        if isinstance(child, Tag):
            name = (child.name or "").lower()
            if name == "rt":
                rt_parts.append(child.get_text())
            elif name == "rp":
                continue
            elif name == "rb":
                base_parts.append(child.get_text())
            elif name == "rtc":
                rt_parts.append(child.get_text())
            else:
                # Nested inline formatting tag (e.g. <span>, <em>, <strong>, <a>)
                # Extract any nested <rt> inside it or treat as base text
                nested_rts = child.find_all("rt")
                if nested_rts:
                    sub_base, sub_rt = _extract_single_ruby(child)
                    base_parts.append(sub_base)
                    rt_parts.append(sub_rt)
                else:
                    base_parts.append(child.get_text())
        elif isinstance(child, NavigableString):
            text = str(child)
            if not text:
                continue
            # Ignore pure formatting whitespace/newlines between <rb>/<rt> tags
            if not text.strip():
                continue
            base_parts.append(text)
            # If there's un-annotated kana inside <ruby> whose next non-ws sibling isn't <rt>,
            # keep reading aligned if other rt parts exist
            next_sig = None
            for nxt in children[idx + 1 :]:
                if isinstance(nxt, NavigableString) and not str(nxt).strip():
                    continue
                next_sig = nxt
                break
            if not (isinstance(next_sig, Tag) and (next_sig.name or "").lower() in ("rt", "rtc")):
                # Inline kana without its own <rt>, e.g., <ruby>化<rt>ば</rt>け</ruby>
                if rt_parts:
                    rt_parts.append(text)

    base = "".join(base_parts).strip()
    reading = "".join(rt_parts).strip()
    return base, reading


_OKURIGANA_BRIDGE_RE = re.compile(r"^[\u3041-\u3096]{1,2}$")
_PARTICLE_BRIDGES: frozenset[str] = frozenset(
    {"の", "を", "が", "は", "に", "で", "と", "へ", "も", "や", "か", "て", "た", "だ", "な", "ね", "よ", "わ"}
)


def normalize_ruby_in_soup(soup: BeautifulSoup, keep_furigana: bool = True) -> None:
    """Process ALL <ruby> tags inside ANY parent element (blockquote, em, strong, td, a, p, etc.).

    Adjacent sibling <ruby> elements (and short non-particle okurigana bridges between them,
    such as `<ruby>化<rt>ば</rt></ruby>け<ruby>物<rt>もの</rt></ruby>`) are merged cleanly
    into a single `漢字（ふりがな）` run (or `漢字` when keep_furigana=False).
    """
    all_rubies = [r for r in soup.find_all("ruby") if r.find_parent("ruby") is None]
    visited: set[int] = set()

    for ruby in all_rubies:
        if id(ruby) in visited or ruby.parent is None:
            continue

        # Each run item is either ('ruby', Tag) or ('kana', NavigableString)
        run: list[tuple[str, Any]] = [("ruby", ruby)]
        visited.add(id(ruby))

        cursor = ruby.next_sibling
        while cursor is not None:
            if isinstance(cursor, NavigableString) and str(cursor) == "":
                cursor = cursor.next_sibling
                continue
            if isinstance(cursor, Tag) and (cursor.name or "").lower() == "ruby":
                run.append(("ruby", cursor))
                visited.add(id(cursor))
                cursor = cursor.next_sibling
                continue
            # Merge short non-particle okurigana bridge ONLY when directly followed by another <ruby>
            if isinstance(cursor, NavigableString):
                bridge_txt = str(cursor)
                nxt = cursor.next_sibling
                while isinstance(nxt, NavigableString) and str(nxt) == "":
                    nxt = nxt.next_sibling
                if (
                    _OKURIGANA_BRIDGE_RE.match(bridge_txt)
                    and bridge_txt not in _PARTICLE_BRIDGES
                    and isinstance(nxt, Tag)
                    and (nxt.name or "").lower() == "ruby"
                ):
                    run.append(("kana", cursor))
                    run.append(("ruby", nxt))
                    visited.add(id(nxt))
                    cursor = nxt.next_sibling
                    continue
            break

        merged_base_parts: list[str] = []
        merged_rt_parts: list[str] = []
        for kind, node in run:
            if kind == "ruby":
                b, rt = _extract_single_ruby(node)
                if b:
                    merged_base_parts.append(b)
                if rt:
                    merged_rt_parts.append(rt)
            else:
                kana_txt = str(node)
                merged_base_parts.append(kana_txt)
                merged_rt_parts.append(kana_txt)

        merged_base = "".join(merged_base_parts)
        merged_rt = "".join(merged_rt_parts)

        if keep_furigana and merged_base and merged_rt:
            replacement = f"{merged_base}（{merged_rt}）"
        else:
            replacement = merged_base or merged_rt

        ruby.replace_with(NavigableString(replacement))
        for _kind, extra in run[1:]:
            if getattr(extra, "parent", None) is not None:
                extra.extract()


def _extract_img_href(tag: Tag) -> str:
    for attr in ("src", "href", "xlink:href", "{http://www.w3.org/1999/xlink}href"):
        val = tag.get(attr)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def html_to_clean_text(
    html_bytes: bytes | str,
    keep_furigana: bool = True,
    *,
    image_resolver: Callable[[str], str | None] | None = None,
) -> tuple[str, str]:
    """Convert an EPUB XHTML/HTML document to (title, clean_text) preserving block boundaries and illustrations."""
    try:
        soup = BeautifulSoup(html_bytes, "lxml")
    except Exception:
        soup = BeautifulSoup(html_bytes, "html.parser")

    doc_title = ""
    if soup.title and soup.title.string:
        doc_title = soup.title.string.strip()

    body = soup.body if soup.body is not None else soup

    # Replace illustration tags (<img>, <image>, <svg:image>) with Markdown image markers BEFORE stripping <svg>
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

    # Remove non-content elements
    for junk in body.find_all(["script", "style", "svg", "noscript"]):
        junk.decompose()

    # Convert ALL <ruby> elements across every parent tag before text extraction
    normalize_ruby_in_soup(body, keep_furigana=keep_furigana)

    # Prefer heading text inside body for chapter title if available
    for h_tag in body.find_all(["h1", "h2", "h3"]):
        h_text = " ".join(h_tag.get_text(" ", strip=True).split())
        if h_text:
            doc_title = h_text
            break

    # Convert <br> into explicit newlines
    for br in body.find_all("br"):
        br.replace_with(NavigableString("\n"))

    # Extract leaf-level block paragraphs so inline tags (em, strong, a, span) stay inline
    paragraphs: list[str] = []

    def _collect_blocks(node: Tag) -> None:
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
                tag_name = (child.name or "").lower()
                if tag_name == "tr":
                    _flush_inline()
                    cells = [
                        re.sub(r"[ \t\r\f\v]+", " ", cell.get_text()).strip()
                        for cell in child.find_all(["td", "th"], recursive=False)
                    ]
                    row_line = " | ".join(c for c in cells if c)
                    if row_line:
                        paragraphs.append(row_line)
                elif tag_name in BLOCK_TAGS:
                    _flush_inline()
                    # Check if this block contains nested block tags
                    has_nested_block = any(
                        isinstance(desc, Tag) and (desc.name or "").lower() in BLOCK_TAGS
                        for desc in child.find_all(True)
                    )
                    if has_nested_block:
                        _collect_blocks(child)
                    else:
                        raw = child.get_text()
                        for line in raw.splitlines():
                            cleaned = re.sub(r"[ \t\r\f\v]+", " ", line).strip()
                            if cleaned:
                                paragraphs.append(cleaned)
                else:
                    # Inline element (em, strong, a, span, etc.) -> stays inline!
                    inline_buf.append(child.get_text())

        _flush_inline()

    _collect_blocks(body)
    full_text = "\n\n".join(paragraphs)
    full_text = _MULTI_BLANK_LINES_RE.sub("\n\n", full_text).strip()
    return doc_title, full_text


_SAFE_READER_TAGS: frozenset[str] = frozenset(
    {
        "p",
        "div",
        "section",
        "article",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "br",
        "hr",
        "blockquote",
        "strong",
        "b",
        "em",
        "i",
        "u",
        "s",
        "del",
        "sub",
        "sup",
        "span",
        "ruby",
        "rb",
        "rt",
        "rp",
        "rtc",
        "ul",
        "ol",
        "li",
        "dl",
        "dt",
        "dd",
        "table",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "th",
        "td",
        "figure",
        "figcaption",
        "img",
        "pre",
        "code",
    }
)

_DANGEROUS_READER_TAGS: tuple[str, ...] = (
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "noscript",
    "link",
    "meta",
    "head",
)


def html_to_sanitized_reader_html(
    html_bytes: bytes | str,
    *,
    image_href_resolver: Callable[[str], tuple[str, str] | None] | None = None,
) -> str:
    """Produce clean, XSS-safe reader HTML preserving <ruby>, headings, emphasis, quotes, breaks, and images/ paths."""
    try:
        soup = BeautifulSoup(html_bytes, "lxml")
    except Exception:
        soup = BeautifulSoup(html_bytes, "html.parser")

    body = soup.body if soup.body is not None else soup

    # Replace illustration tags (<img>, <image>, <svg:image>) with clean <figure><img src="images/..." /></figure>
    for img_tag in list(body.find_all(["img", "image", "svg:image"])):
        href = _extract_img_href(img_tag)
        resolved = image_href_resolver(href) if (href and image_href_resolver is not None) else None
        parent_svg = img_tag.find_parent("svg")
        if resolved is None:
            if parent_svg is None:
                img_tag.decompose()
            continue
        rel_src, fname = resolved
        alt_text = str(img_tag.get("alt") or fname).strip() or fname
        fig = soup.new_tag("figure")
        fig["class"] = "epub-figure"
        new_img = soup.new_tag("img")
        new_img["src"] = rel_src
        new_img["alt"] = alt_text
        fig.append(new_img)
        if parent_svg is not None and not parent_svg.get_text(strip=True):
            parent_svg.replace_with(fig)
        else:
            img_tag.replace_with(fig)

    # Strip dangerous & non-content tags including leftover <svg>
    for junk in body.find_all([*_DANGEROUS_READER_TAGS, "svg"]):
        junk.decompose()

    # Walk tags bottom-up: unwrap disallowed tags, sanitize attributes on allowed tags
    for tag in list(reversed(body.find_all(True))):
        if tag.parent is None:
            continue
        tname = (tag.name or "").lower()
        if tname not in _SAFE_READER_TAGS:
            tag.unwrap()
            continue

        # Keep only strictly safe attributes
        clean_attrs: dict[str, Any] = {}
        if tname == "img":
            src = str(tag.get("src") or "").strip()
            if not (src.startswith("images/") or src.startswith("/api/media/")):
                tag.decompose()
                continue
            clean_attrs["src"] = src
            alt = str(tag.get("alt") or "").strip()
            if alt:
                clean_attrs["alt"] = alt
        elif tname in ("td", "th"):
            for span_attr in ("colspan", "rowspan"):
                val = str(tag.get(span_attr) or "").strip()
                if val.isdigit():
                    clean_attrs[span_attr] = val
        elif tname == "figure":
            cls_val = tag.get("class")
            if cls_val and ("epub-figure" in cls_val or cls_val == "epub-figure"):
                clean_attrs["class"] = "epub-figure"

        tag.attrs = clean_attrs

    return "".join(str(child) for child in body.contents).strip()


def _build_toc_title_map(book: epub.EpubBook) -> dict[str, str]:
    """Map EPUB document hrefs (without fragment) to TOC/nav labels, prioritizing EPUB TOC & EPUB3 nav."""
    mapping: dict[str, str] = {}

    def _register(raw_href: str, raw_title: str, base_dir: str = "") -> None:
        title = " ".join((raw_title or "").split()).strip()
        href_clean = (raw_href or "").split("#")[0].split("?")[0].replace("\\", "/").strip()
        if not href_clean or not title:
            return
        joined = posixpath.normpath(posixpath.join(base_dir, href_clean)).lstrip("./")
        if joined and joined not in mapping:
            mapping[joined] = title
        low = joined.lower()
        if low and low not in mapping:
            mapping[low] = title
        bname = Path(joined).name
        if bname and bname not in mapping:
            mapping[bname] = title
        if bname.lower() and bname.lower() not in mapping:
            mapping[bname.lower()] = title

    def _walk(items: Any) -> None:
        if not items:
            return
        for item in items:
            if isinstance(item, epub.Link):
                _register(item.href or "", item.title or "")
            elif isinstance(item, tuple) and len(item) == 2:
                section, children = item
                if isinstance(section, epub.Section) and getattr(section, "href", None):
                    _register(section.href or "", section.title or "")
                _walk(children)
            elif isinstance(item, (list, tuple)):
                _walk(item)

    _walk(book.toc)

    # Also inspect EPUB3 navigation documents (<nav epub:type="toc">) for richer/missing TOC labels
    for nav_item in book.get_items_of_type(ebooklib.ITEM_NAVIGATION):
        try:
            nav_name = (nav_item.get_name() or "").replace("\\", "/").lstrip("./")
            nav_dir = posixpath.dirname(nav_name)
            soup = BeautifulSoup(nav_item.get_content(), "lxml")
            toc_nav = soup.find("nav", attrs={"epub:type": re.compile(r"\btoc\b", re.I)}) or soup.find("nav")
            container = toc_nav if toc_nav is not None else soup
            for anchor in container.find_all("a", href=True):
                _register(str(anchor.get("href") or ""), anchor.get_text(" ", strip=True), base_dir=nav_dir)
        except Exception:
            continue

    return mapping


def _find_epub_cover_image(book: epub.EpubBook) -> tuple[str, bytes] | None:
    """Locate an explicit EPUB cover image via ITEM_COVER, OPF metadata, or EPUB3 cover-image property."""
    # 1. Explicit ebooklib ITEM_COVER
    for item in book.get_items_of_type(ebooklib.ITEM_COVER):
        data = item.get_content() or b""
        if detect_image_ext(data):
            return (item.get_name() or "cover.jpg"), data

    # 2. EPUB3 properties="cover-image"
    for item in book.get_items():
        props = getattr(item, "properties", None) or []
        if isinstance(props, str):
            props = props.split()
        if "cover-image" in props:
            data = item.get_content() or b""
            if detect_image_ext(data):
                return (item.get_name() or "cover.jpg"), data

    # 3. EPUB2 OPF <meta name="cover" content="item-id" />
    try:
        for _val, attrs in book.get_metadata("OPF", "cover"):
            cover_id = (attrs or {}).get("content") or _val
            if cover_id:
                item = book.get_item_with_id(str(cover_id))
                if item is not None:
                    data = item.get_content() or b""
                    if detect_image_ext(data):
                        return (item.get_name() or "cover.jpg"), data
    except Exception:
        pass

    return None


_MD_IMAGE_TAG_STRIP_RE = re.compile(
    r"!\[[^\]]*\]\((?:images/[^/\s)]+|/api/media/vol_\d+/[^/\s)]+|https?://[^\s)]+)\)"
)
_FRONT_MATTER_TITLE_RE = re.compile(
    r"^(?:表紙|カバー|扉|中扉|本扉|目次|口絵|カラー(?:口絵|イラスト)?|イラスト|前書き|はじめに|"
    r"cover|title\s*page|table\s*of\s*contents|contents|toc|front\s*matter|illustrations?|color\s*illustrations?|"
    r"copyright|colophon|奥付|クレジット|本書の|電子書籍|ご注意|注意事項|bìa(?:\s*sách)?|mục\s*lục|minh\s*họa)$",
    re.IGNORECASE,
)
_ILLUSTRATION_ONLY_TOC_RE = re.compile(
    r"(?:挿絵|口絵|イラスト|カラー|表紙|カバー|扉絵|illustration|art|cover)",
    re.IGNORECASE,
)
_COLOPHON_TITLE_RE = re.compile(
    r"^(?:奥付|colophon|copyright|クレジット|電子書籍|ご注意|bản\s*quyền)$",
    re.IGNORECASE,
)


def _pure_text_length(text: str) -> int:
    return len(_MD_IMAGE_TAG_STRIP_RE.sub("", text or "").strip())


def _merge_spine_docs(docs: list[dict[str, Any]], forced_title: str | None = None) -> tuple[str, str, str]:
    title = forced_title or ""
    if not title:
        for d in docs:
            if d["toc_title"]:
                title = d["toc_title"]
                break
    if not title:
        for d in docs:
            if d["fallback_title"]:
                title = d["fallback_title"]
                break
    merged_text = _MULTI_BLANK_LINES_RE.sub(
        "\n\n",
        "\n\n".join(d["clean_text"].strip() for d in docs if d["clean_text"].strip()),
    ).strip()
    merged_html = "\n".join(d["reader_html"].strip() for d in docs if d["reader_html"].strip()).strip()
    return title or "Phần mở đầu", merged_text, merged_html


def parse_epub_bytes(
    file_bytes: bytes,
    *,
    keep_furigana: bool = True,
    volume_id: int | None = None,
    group_by_toc: bool = True,
) -> list[tuple[str, str, str]]:
    """Read an EPUB strictly in spine order, grouping by TOC/nav boundaries so image/notice pages stay inside their chapter."""
    # ebooklib.epub.read_epub requires a filesystem path
    with tempfile.NamedTemporaryFile(suffix=".epub", delete=False) as tmp:
        tmp.write(file_bytes)
        tmp_path = Path(tmp.name)

    try:
        book = epub.read_epub(str(tmp_path), options={"ignore_ncx": False})
    finally:
        tmp_path.unlink(missing_ok=True)

    # Index all image resources inside the EPUB for fast lookup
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

    def _save_image_bytes(orig_name: str, img_bytes: bytes) -> str | None:
        if volume_id is None or media_dir is None:
            return None
        ext = detect_image_ext(img_bytes)
        if not ext:
            return None
        digest = hashlib.sha256(img_bytes).hexdigest()
        if digest not in saved_cache:
            safe_fname = _sanitize_media_filename(orig_name, ext, img_bytes, prefix="raw_")
            (media_dir / safe_fname).write_bytes(img_bytes)
            saved_cache[digest] = safe_fname
        return saved_cache[digest]

    toc_titles = _build_toc_title_map(book)
    spine_docs: list[dict[str, Any]] = []

    for spine_entry in book.spine:
        idref = spine_entry[0] if isinstance(spine_entry, tuple) else str(spine_entry)
        item = book.get_item_with_id(idref)
        if item is None or item.get_type() != ebooklib.ITEM_DOCUMENT:
            continue

        item_name = (item.get_name() or "").replace("\\", "/").lstrip("./")
        doc_dir = posixpath.dirname(item_name)

        def _resolve_image_rel(href: str) -> tuple[str, str] | None:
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
            fname = _save_image_bytes(orig_name, img_bytes)
            if not fname:
                return None
            return f"images/{fname}", fname

        def _resolve_image_md(href: str) -> str | None:
            res = _resolve_image_rel(href)
            if res is None:
                return None
            rel_path, fname = res
            return f"![image:{fname}]({rel_path})"

        raw_content = item.get_content()
        toc_title = (
            toc_titles.get(item_name)
            or toc_titles.get(item_name.lower())
            or toc_titles.get(Path(item_name).name)
            or toc_titles.get(Path(item_name).name.lower())
            or ""
        )
        html_title, clean_text = html_to_clean_text(
            raw_content,
            keep_furigana=keep_furigana,
            image_resolver=_resolve_image_md if volume_id is not None else None,
        )
        has_raw_img_tag = bool(
            re.search(rb"<(?:img|image|svg:image)\b", raw_content or b"", re.IGNORECASE)
        )
        # Keep TOC chapter-title image pages even when volume_id is None so TOC grouping stays intact!
        if (not clean_text or len(clean_text.strip()) < 2) and not (toc_title and has_raw_img_tag):
            continue

        reader_html = html_to_sanitized_reader_html(
            raw_content,
            image_href_resolver=_resolve_image_rel if volume_id is not None else None,
        )

        first_line_heading = ""
        for ln in clean_text.splitlines():
            cand = ln.strip()
            if not cand:
                continue
            if len(cand) <= 80 and _TEXT_CHAPTER_HEADING_RE.match(cand):
                first_line_heading = cand
            break

        pure_len = _pure_text_length(clean_text)
        has_img = bool(_MD_IMAGE_TAG_STRIP_RE.search(clean_text)) or has_raw_img_tag
        spine_docs.append(
            {
                "item_name": item_name,
                "toc_title": toc_title,
                "fallback_title": html_title or first_line_heading or "",
                "clean_text": clean_text,
                "reader_html": reader_html,
                "pure_len": pure_len,
                "has_img": has_img,
                "is_toc_anchor": bool(toc_title),
            }
        )

    # Extract explicit book cover image if present and not already emitted in spine documents
    if volume_id is not None:
        cover_found = _find_epub_cover_image(book)
        if cover_found is not None:
            cover_name, cover_bytes = cover_found
            cover_digest = hashlib.sha256(cover_bytes).hexdigest()
            if cover_digest not in saved_cache:
                if media_dir is None:
                    media_dir = get_volume_media_dir(volume_id)
                    media_dir.mkdir(parents=True, exist_ok=True)
                cover_fname = _save_image_bytes(cover_name, cover_bytes)
                if cover_fname:
                    rel_src = f"images/{cover_fname}"
                    cover_md = f"![image:{cover_fname}]({rel_src})"
                    cover_html = f'<figure class="epub-figure"><img src="{rel_src}" alt="Bìa sách" /></figure>'
                    spine_docs.insert(
                        0,
                        {
                            "item_name": "__cover__",
                            "toc_title": "Bìa sách",
                            "fallback_title": "Bìa sách",
                            "clean_text": cover_md,
                            "reader_html": cover_html,
                            "pure_len": 0,
                            "has_img": True,
                            "is_toc_anchor": False,
                        },
                    )

    if not spine_docs:
        return []

    if not group_by_toc:
        return [
            (
                d["toc_title"] or d["fallback_title"] or f"Chương {idx}",
                d["clean_text"],
                d["reader_html"],
            )
            for idx, d in enumerate(spine_docs, start=1)
        ]

    # Identify real story chapter TOC anchors (excluding front-matter cover/TOC/colophon entries)
    story_toc_indices: list[int] = []
    for idx, d in enumerate(spine_docs):
        if not d["is_toc_anchor"]:
            continue
        t = d["toc_title"].strip()
        if _FRONT_MATTER_TITLE_RE.match(t):
            continue
        if d["pure_len"] < 40 and _ILLUSTRATION_ONLY_TOC_RE.search(t) and not _TEXT_CHAPTER_HEADING_RE.match(t):
            continue
        story_toc_indices.append(idx)

    grouped_sections: list[tuple[str, str, str]] = []

    if len(story_toc_indices) >= 1:
        first_story_idx = story_toc_indices[0]
        # 1. Merge ALL front-matter (cover, color plates, TOC, publisher notices) before first story chapter into 1 opening section
        if first_story_idx > 0:
            front_docs = spine_docs[:first_story_idx]
            if len(front_docs) == 1 and front_docs[0]["item_name"] == "__cover__":
                front_title = "Bìa sách"
            else:
                front_title = "Bìa & Mục lục"
                for fd in front_docs:
                    if fd["toc_title"] and fd["item_name"] != "__cover__":
                        front_title = fd["toc_title"]
                        break
            grouped_sections.append(_merge_spine_docs(front_docs, forced_title=front_title))

        # 2. Group body documents strictly by story TOC boundaries
        story_anchor_set = set(story_toc_indices)
        cur_docs: list[dict[str, Any]] = []
        cur_title = ""

        for idx in range(first_story_idx, len(spine_docs)):
            d = spine_docs[idx]
            is_new_chapter = idx in story_anchor_set
            # Keep trailing colophon / copyright separate ONLY if explicitly anchored with significant text,
            # otherwise merge pure image / short non-TOC inserts directly into the active chapter.
            if is_new_chapter:
                if cur_docs:
                    grouped_sections.append(_merge_spine_docs(cur_docs, forced_title=cur_title))
                cur_docs = [d]
                cur_title = d["toc_title"] or d["fallback_title"] or f"Chương {len(grouped_sections) + 1}"
            else:
                # If an explicit colophon TOC anchor appears at the very end with text >= 80 chars, keep or merge cleanly
                if (
                    d["is_toc_anchor"]
                    and _COLOPHON_TITLE_RE.match(d["toc_title"].strip())
                    and d["pure_len"] >= 80
                    and cur_docs
                ):
                    grouped_sections.append(_merge_spine_docs(cur_docs, forced_title=cur_title))
                    cur_docs = [d]
                    cur_title = d["toc_title"]
                else:
                    cur_docs.append(d)

        if cur_docs:
            grouped_sections.append(_merge_spine_docs(cur_docs, forced_title=cur_title))
        return grouped_sections

    # Fallback when EPUB lacks usable TOC anchors: merge leading image/short pages into 1 opening block
    # and attach mid-book image-only / tiny (< 80 pure chars) pages to their containing chapter
    first_substantive = 0
    while first_substantive < len(spine_docs) and spine_docs[first_substantive]["pure_len"] < 120:
        first_substantive += 1

    if first_substantive == len(spine_docs):
        # Entire EPUB is image-only / short pages -> keep as 1 merged section
        return [_merge_spine_docs(spine_docs, forced_title="Bìa & Minh họa")]

    if first_substantive > 0:
        front_docs = spine_docs[:first_substantive]
        fallback_front_title = (
            "Bìa sách"
            if len(front_docs) == 1 and front_docs[0]["item_name"] == "__cover__"
            else "Bìa & Mở đầu"
        )
        grouped_sections.append(
            _merge_spine_docs(front_docs, forced_title=fallback_front_title)
        )

    cur_docs = []
    cur_title = ""
    for idx in range(first_substantive, len(spine_docs)):
        d = spine_docs[idx]
        if cur_docs and d["pure_len"] < 80:
            cur_docs.append(d)
        else:
            if cur_docs:
                grouped_sections.append(_merge_spine_docs(cur_docs, forced_title=cur_title))
            cur_docs = [d]
            cur_title = d["toc_title"] or d["fallback_title"] or f"Chương {len(grouped_sections) + 1}"

    if cur_docs:
        grouped_sections.append(_merge_spine_docs(cur_docs, forced_title=cur_title))

    return grouped_sections


def decode_text_bytes(file_bytes: bytes) -> str:
    """Decode plain text bytes with sensible fallback encodings for JA/ZH/KO."""
    for enc in ("utf-8-sig", "utf-8", "cp932", "shift_jis", "gb18030", "cp949"):
        try:
            return file_bytes.decode(enc)
        except UnicodeDecodeError:
            continue
    return file_bytes.decode("utf-8", errors="replace")


def parse_txt_bytes(file_bytes: bytes) -> list[tuple[str, str]]:
    """Parse a TXT file into sections using chapter heading heuristics, merging leading inline TOC blocks cleanly."""
    raw = unicodedata.normalize(
        "NFC",
        decode_text_bytes(file_bytes).replace("\r\n", "\n").replace("\r", "\n"),
    )
    lines = raw.split("\n")

    raw_sections: list[tuple[str, str]] = []
    current_title = "Phần mở đầu"
    current_lines: list[str] = []

    for line in lines:
        stripped = line.strip()
        if stripped and len(stripped) <= 80 and _TEXT_CHAPTER_HEADING_RE.match(stripped):
            if any(l.strip() for l in current_lines):
                body = _MULTI_BLANK_LINES_RE.sub("\n\n", "\n".join(current_lines).strip())
                raw_sections.append((current_title, body))
                current_lines = []
            current_title = stripped.strip("［］[]►▶▷ ")
            current_lines.append(stripped)
        else:
            current_lines.append(line)

    if any(l.strip() for l in current_lines):
        body = _MULTI_BLANK_LINES_RE.sub("\n\n", "\n".join(current_lines).strip())
        raw_sections.append((current_title, body))

    if len(raw_sections) <= 1:
        if raw_sections and raw_sections[0][0] == "Phần mở đầu":
            return [("Chương 1", raw_sections[0][1])]
        return raw_sections

    # Merge leading tiny TOC-listing fragments (< 220 chars each) before the first real story chapter (>= 220 chars)
    first_real_idx = 0
    while first_real_idx < len(raw_sections) and len(raw_sections[first_real_idx][1]) < 220:
        first_real_idx += 1

    if first_real_idx >= 2 and first_real_idx < len(raw_sections):
        merged_front = "\n\n".join(body for _t, body in raw_sections[:first_real_idx] if body.strip())
        return [("Bìa & Mục lục", merged_front), *raw_sections[first_real_idx:]]
    return raw_sections


def _is_docx_heading_paragraph(para: Any, text: str) -> bool:
    """Detect Heading 1/2/3 styles (including localized names or XML outlineLvl) or chapter title regex."""
    style_name = (para.style.name or "").strip().lower() if para.style else ""
    if (
        style_name.startswith("heading 1")
        or style_name.startswith("heading 2")
        or style_name.startswith("heading 3")
        or style_name == "heading"
        or style_name.startswith("tiêu đề 1")
        or style_name.startswith("tiêu đề 2")
        or style_name.startswith("tiêu đề 3")
        or style_name == "title"
    ):
        return True
    try:
        ppr = para._p.pPr  # type: ignore[attr-defined]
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
    return len(text) <= 90 and bool(_TEXT_CHAPTER_HEADING_RE.match(text))


def parse_docx_bytes(file_bytes: bytes) -> list[tuple[str, str]]:
    """Parse a DOCX file into sections using Word Heading 1/2/3 styles + chapter heading regex."""
    doc = Document(io.BytesIO(file_bytes))
    sections: list[tuple[str, str]] = []
    current_title = "Chương 1"
    current_paras: list[str] = []

    for para in doc.paragraphs:
        text = unicodedata.normalize("NFC", para.text.strip())
        if not text:
            continue
        is_heading = _is_docx_heading_paragraph(para, text)
        if is_heading and current_paras:
            sections.append((current_title, "\n\n".join(current_paras)))
            current_paras = []
            current_title = text
        elif is_heading and not current_paras:
            current_title = text
        current_paras.append(text)

    # Also include table text if present
    for table in doc.tables:
        for row in table.rows:
            row_text = " | ".join(cell.text.strip() for cell in row.cells if cell.text.strip())
            if row_text:
                current_paras.append(row_text)

    if current_paras:
        sections.append((current_title, "\n\n".join(current_paras)))

    return sections


def _split_oversized_paragraph(paragraph: str, max_chars: int) -> list[str]:
    """Split a single paragraph exceeding max_chars cleanly on sentence boundaries."""
    sentences = [s for s in _SENTENCE_SPLIT_RE.split(paragraph) if s]
    if len(sentences) <= 1:
        return [paragraph[i : i + max_chars] for i in range(0, len(paragraph), max_chars)]

    parts: list[str] = []
    buf = ""
    for sent in sentences:
        if buf and len(buf) + len(sent) > max_chars:
            parts.append(buf.strip())
            buf = sent
        else:
            buf += sent
    if buf.strip():
        parts.append(buf.strip())
    return parts


def split_sections_to_chunks(
    sections: list[tuple[str, str]],
    *,
    chunk_min: int = 4000,
    chunk_max: int = 5000,
) -> list[ParsedChapter]:
    """Merge extracted text and split into 4,000-5,000 char chunks strictly on paragraph boundaries."""
    chunk_min = max(500, chunk_min)
    chunk_max = max(chunk_min + 200, chunk_max)

    all_paragraphs: list[str] = []
    for _title, text in sections:
        for para in re.split(r"\n{2,}", text):
            cleaned = para.strip()
            if not cleaned:
                continue
            if len(cleaned) > chunk_max:
                all_paragraphs.extend(_split_oversized_paragraph(cleaned, chunk_max))
            else:
                all_paragraphs.append(cleaned)

    if not all_paragraphs:
        return []

    chunks: list[ParsedChapter] = []
    current_paras: list[str] = []
    current_len = 0

    for para in all_paragraphs:
        sep_len = 2 if current_paras else 0
        projected = current_len + sep_len + len(para)

        if current_paras and projected > chunk_max:
            chunk_text = "\n\n".join(current_paras)
            idx = len(chunks) + 1
            first_line = current_paras[0].splitlines()[0][:50]
            chunks.append(
                ParsedChapter(
                    chapter_index=idx,
                    title=f"Phần {idx} — {first_line}",
                    raw_text=chunk_text,
                )
            )
            current_paras = [para]
            current_len = len(para)
        else:
            current_paras.append(para)
            current_len = projected
            if current_len >= chunk_min:
                # Reached target window [chunk_min, chunk_max] cleanly on a paragraph boundary
                chunk_text = "\n\n".join(current_paras)
                idx = len(chunks) + 1
                first_line = current_paras[0].splitlines()[0][:50]
                chunks.append(
                    ParsedChapter(
                        chapter_index=idx,
                        title=f"Phần {idx} — {first_line}",
                        raw_text=chunk_text,
                    )
                )
                current_paras = []
                current_len = 0

    if current_paras:
        chunk_text = "\n\n".join(current_paras)
        # If the final trailing chunk is very small (< 30% of chunk_min) and fits safely, merge with previous
        if chunks and len(chunk_text) < int(chunk_min * 0.3) and len(chunks[-1].raw_text) + 2 + len(chunk_text) <= int(chunk_max * 1.15):
            prev = chunks[-1]
            chunks[-1] = ParsedChapter(
                chapter_index=prev.chapter_index,
                title=prev.title,
                raw_text=f"{prev.raw_text}\n\n{chunk_text}",
            )
        else:
            idx = len(chunks) + 1
            first_line = current_paras[0].splitlines()[0][:50]
            chunks.append(
                ParsedChapter(
                    chapter_index=idx,
                    title=f"Phần {idx} — {first_line}",
                    raw_text=chunk_text,
                )
            )

    return chunks


def _split_long_chapter_on_paragraphs(
    title: str,
    raw_text: str,
    source_html: str,
    *,
    threshold: int = 5000,
) -> list[tuple[str, str, str]]:
    """Split an oversized chapter cleanly along paragraph boundaries, keeping base title & order."""
    limit = max(1000, int(threshold or 5000))
    if len(raw_text) <= limit:
        return [(title, raw_text, source_html)]

    paragraphs: list[str] = []
    for para in re.split(r"\n{2,}", raw_text):
        cleaned = para.strip()
        if not cleaned:
            continue
        if len(cleaned) > limit:
            paragraphs.extend(_split_oversized_paragraph(cleaned, limit))
        else:
            paragraphs.append(cleaned)

    if len(paragraphs) <= 1:
        return [(title, raw_text, source_html)]

    parts: list[str] = []
    buf: list[str] = []
    buf_len = 0
    for para in paragraphs:
        sep = 2 if buf else 0
        if buf and buf_len + sep + len(para) > limit:
            parts.append("\n\n".join(buf))
            buf = [para]
            buf_len = len(para)
        else:
            buf.append(para)
            buf_len += sep + len(para)
    if buf:
        last_chunk = "\n\n".join(buf)
        # Avoid tiny orphan tail (< 20% of threshold) if merging stays reasonable
        if parts and len(last_chunk) < int(limit * 0.2) and len(parts[-1]) + 2 + len(last_chunk) <= int(limit * 1.25):
            parts[-1] = f"{parts[-1]}\n\n{last_chunk}"
        else:
            parts.append(last_chunk)

    if len(parts) <= 1:
        return [(title, raw_text, source_html)]

    base_title = (title or "").strip()
    out: list[tuple[str, str, str]] = []
    for idx, chunk in enumerate(parts, start=1):
        part_title = base_title if idx == 1 else f"{base_title} (Phần {idx})"
        out.append((part_title[:200], chunk, ""))
    return out


def parse_uploaded_book(
    filename: str,
    file_bytes: bytes,
    *,
    split_mode: SplitMode = "epub_chapters",
    keep_furigana: bool = True,
    chunk_min: int = 4000,
    chunk_max: int = 5000,
    auto_split_long: bool = True,
    long_chapter_threshold: int = 5000,
    volume_id: int | None = None,
) -> list[ParsedChapter]:
    """Parse an uploaded .epub, .txt, or .docx file into ParsedChapter records."""
    ext = Path(filename).suffix.lower()
    if ext == ".epub":
        epub_sections = parse_epub_bytes(
            file_bytes, keep_furigana=keep_furigana, volume_id=volume_id
        )
        sections_with_html: list[tuple[str, str, str]] = epub_sections
    elif ext == ".txt":
        sections_with_html = [(t, txt, "") for t, txt in parse_txt_bytes(file_bytes)]
    elif ext == ".docx":
        sections_with_html = [(t, txt, "") for t, txt in parse_docx_bytes(file_bytes)]
    else:
        raise ValueError(f"Định dạng '{ext}' không được hỗ trợ. Chỉ chấp nhận .epub, .txt hoặc .docx.")

    if not sections_with_html:
        raise ValueError("Không trích xuất được nội dung văn bản nào từ tệp tải lên.")

    if split_mode == "chunk_chars":
        plain_sections = [(t, txt) for t, txt, _html in sections_with_html]
        return split_sections_to_chunks(plain_sections, chunk_min=chunk_min, chunk_max=chunk_max)

    # Preserve original chapter structure (+ optional paragraph-boundary split for long chapters)
    final_sections: list[tuple[str, str, str, bool, bool]] = []
    for title, raw_text, src_html in sections_with_html:
        clean_title = (title or "").strip()
        pure_len = _pure_text_length(raw_text)
        base_include_toc = not (
            bool(_AUXILIARY_TOC_TITLE_RE.match(clean_title))
            or pure_len < 50
            or clean_title == ""
        )
        if auto_split_long and long_chapter_threshold > 0 and pure_len > long_chapter_threshold:
            parts = _split_long_chapter_on_paragraphs(
                title, raw_text, src_html, threshold=long_chapter_threshold
            )
            for p_idx, (p_title, p_text, p_html) in enumerate(parts, start=1):
                is_cont = p_idx > 1
                final_sections.append(
                    (p_title, p_text, p_html, is_cont, base_include_toc and not is_cont)
                )
        else:
            final_sections.append((title, raw_text, src_html, False, base_include_toc))

    return [
        ParsedChapter(
            chapter_index=idx,
            title=title[:200],
            raw_text=raw_text,
            source_html=src_html,
            is_continuation=is_cont,
            include_in_toc=inc_toc,
        )
        for idx, (title, raw_text, src_html, is_cont, inc_toc) in enumerate(final_sections, start=1)
    ]


def import_book_to_volume(
    volume_id: int,
    filename: str,
    file_bytes: bytes,
    *,
    split_mode: SplitMode = "epub_chapters",
    keep_furigana: bool = True,
    chunk_min: int = 4000,
    chunk_max: int = 5000,
    replace_existing: bool = True,
    auto_split_long: bool = True,
    long_chapter_threshold: int = 5000,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Parse uploaded book and save chapters to SQLite `chapters` table for the given volume."""
    with db_session(db_path) as conn:
        vol_row = conn.execute(
            "SELECT id, series_id, volume_number, title FROM volumes WHERE id = ?",
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

    if replace_existing and Path(filename).suffix.lower() == ".epub":
        cleanup_volume_media(volume_id)

    chapters = parse_uploaded_book(
        filename,
        file_bytes,
        split_mode=split_mode,
        keep_furigana=keep_furigana,
        chunk_min=chunk_min,
        chunk_max=chunk_max,
        auto_split_long=auto_split_long,
        long_chapter_threshold=long_chapter_threshold,
        volume_id=volume_id,
    )

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            "SELECT id, series_id, volume_number, title FROM volumes WHERE id = ?",
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        start_index = 1
        if replace_existing:
            conn.execute("DELETE FROM chapters WHERE volume_id = ?", (volume_id,))
        else:
            max_row = conn.execute(
                "SELECT COALESCE(MAX(chapter_index), 0) AS m FROM chapters WHERE volume_id = ?",
                (volume_id,),
            ).fetchone()
            start_index = int(max_row["m"]) + 1

        saved_chapters: list[dict[str, Any]] = []
        total_chars = 0
        for offset, ch in enumerate(chapters):
            ch_idx = start_index + offset
            total_chars += len(ch.raw_text)
            cur = conn.execute(
                """
                INSERT INTO chapters (
                    volume_id, chapter_index, title, is_continuation, include_in_toc,
                    raw_text, source_html, status
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
                """,
                (
                    volume_id,
                    ch_idx,
                    unicodedata.normalize("NFC", ch.title),
                    1 if ch.is_continuation else 0,
                    1 if ch.include_in_toc else 0,
                    unicodedata.normalize("NFC", ch.raw_text),
                    ch.source_html,
                ),
            )
            saved_chapters.append(
                {
                    "id": cur.lastrowid,
                    "volume_id": volume_id,
                    "chapter_index": ch_idx,
                    "title": ch.title,
                    "char_count": len(ch.raw_text),
                    "status": "pending",
                }
            )

        conn.execute(
            "UPDATE volumes SET status = 'imported' WHERE id = ?",
            (volume_id,),
        )

    # Index extracted media files into `volume_images` in exact top-to-bottom chapter order
    try:
        from app.services.media_service import sync_volume_images

        sync_volume_images(volume_id, db_path=db_path)
    except Exception:
        pass

    return {
        "volume_id": volume_id,
        "filename": filename,
        "split_mode": split_mode,
        "keep_furigana": keep_furigana,
        "chapters_imported": len(saved_chapters),
        "total_chars": total_chars,
        "chapters": saved_chapters,
    }


def list_volume_chapters(
    volume_id: int, db_path: Path | str | None = None
) -> list[dict[str, Any]]:
    """List chapters belonging to a volume with raw/translated character counts and preview."""
    with db_session(db_path) as conn:
        vol = conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone()
        if vol is None:
            raise LookupError("Không tìm thấy tập truyện.")
        rows: list[sqlite3.Row] = conn.execute(
            """
            SELECT id, volume_id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc,
                   LENGTH(raw_text) AS char_count,
                   LENGTH(raw_text) AS raw_chars,
                   LENGTH(translated_text) AS translated_chars,
                   CASE WHEN masked_raw_text IS NOT NULL AND TRIM(masked_raw_text) != '' THEN 1 ELSE 0 END AS has_mask,
                   COALESCE(char_ratio, 0.0) AS char_ratio,
                   SUBSTR(raw_text, 1, 180) AS preview,
                   status, updated_at
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()
    result = []
    for r in rows:
        item = dict(r)
        item["is_continuation"] = bool(item["is_continuation"])
        item["include_in_toc"] = bool(item["include_in_toc"])
        item["has_mask"] = bool(item["has_mask"])
        item["char_ratio"] = float(item["char_ratio"] or 0.0)
        result.append(item)
    return result


def _reindex_volume_chapters(conn: sqlite3.Connection, volume_id: int) -> int:
    """Safely renumber chapters 1..N without hitting UNIQUE(volume_id, chapter_index)."""
    rows = conn.execute(
        "SELECT id FROM chapters WHERE volume_id = ? ORDER BY chapter_index ASC, id ASC",
        (volume_id,),
    ).fetchall()
    # Two-pass temporary negative indices prevent UNIQUE constraint collisions
    for offset, row in enumerate(rows, start=1):
        conn.execute(
            "UPDATE chapters SET chapter_index = ? WHERE id = ?",
            (-offset, int(row["id"])),
        )
    for idx, row in enumerate(rows, start=1):
        conn.execute(
            "UPDATE chapters SET chapter_index = ? WHERE id = ?",
            (idx, int(row["id"])),
        )
    return len(rows)


def create_manual_chapter(
    volume_id: int,
    *,
    title: str = "",
    raw_text: str,
    insert_after_index: int | None = None,
    include_in_toc: bool = True,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Create a chapter by pasting raw text directly into a volume."""
    cleaned_raw = raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not cleaned_raw:
        raise ValueError("Nội dung văn bản gốc không được để trống.")

    with db_session(db_path) as conn:
        vol = conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone()
        if vol is None:
            raise LookupError("Không tìm thấy tập truyện.")

        existing = conn.execute(
            "SELECT id, chapter_index FROM chapters WHERE volume_id = ? ORDER BY chapter_index ASC",
            (volume_id,),
        ).fetchall()
        total = len(existing)

        if insert_after_index is None or insert_after_index >= total:
            target_idx = total + 1
        else:
            target_idx = max(1, insert_after_index + 1)
            # Shift chapters >= target_idx up by 1 using temporary negative offsets
            to_shift = [r for r in existing if int(r["chapter_index"]) >= target_idx]
            for r in to_shift:
                conn.execute(
                    "UPDATE chapters SET chapter_index = ? WHERE id = ?",
                    (-(int(r["chapter_index"]) + 1), int(r["id"])),
                )
            for r in to_shift:
                conn.execute(
                    "UPDATE chapters SET chapter_index = ? WHERE id = ?",
                    (int(r["chapter_index"]) + 1, int(r["id"])),
                )

        effective_title = title.strip()
        effective_inc_toc = 1 if (include_in_toc and bool(effective_title)) else 0
        cur = conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, is_continuation, include_in_toc, raw_text, status)
            VALUES (?, ?, ?, 0, ?, ?, 'pending')
            """,
            (volume_id, target_idx, effective_title, effective_inc_toc, cleaned_raw),
        )
        new_id = int(cur.lastrowid)
        row = conn.execute(
            """
            SELECT id, volume_id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc,
                   LENGTH(raw_text) AS char_count,
                   LENGTH(raw_text) AS raw_chars,
                   LENGTH(translated_text) AS translated_chars,
                   0 AS has_mask,
                   COALESCE(char_ratio, 0.0) AS char_ratio,
                   SUBSTR(raw_text, 1, 180) AS preview,
                   status, updated_at
            FROM chapters WHERE id = ?
            """,
            (new_id,),
        ).fetchone()
    item = dict(row)
    item["is_continuation"] = bool(item["is_continuation"])
    item["include_in_toc"] = bool(item["include_in_toc"])
    item["has_mask"] = False
    item["char_ratio"] = float(item["char_ratio"] or 0.0)
    return item


def update_chapter_metadata(
    chapter_id: int,
    *,
    title: str | None = None,
    translated_title: str | None = None,
    is_continuation: bool | None = None,
    include_in_toc: bool | None = None,
    raw_text: str | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Rename a chapter (allowing blank title), edit translated_title/TOC flags, or edit raw text safely."""
    updates: list[str] = []
    params: list[Any] = []
    raw_changed = False
    cleaned_raw = ""
    if title is not None:
        updates.append("title = ?")
        params.append(unicodedata.normalize("NFC", title.strip())[:255])
    if translated_title is not None:
        updates.append("translated_title = ?")
        params.append(unicodedata.normalize("NFC", translated_title.strip())[:255])
    if is_continuation is not None:
        updates.append("is_continuation = ?")
        params.append(1 if is_continuation else 0)
    if include_in_toc is not None:
        updates.append("include_in_toc = ?")
        params.append(1 if include_in_toc else 0)
    if raw_text is not None:
        cleaned_raw = unicodedata.normalize(
            "NFC", raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
        )
        if not cleaned_raw:
            raise ValueError("Nội dung văn bản gốc không được để trống.")
        raw_changed = True
        updates.append("raw_text = ?")
        params.append(cleaned_raw)
        updates.append("source_html = ''")
        updates.append("masked_raw_text = NULL")

    volume_id_val: int | None = None
    with db_session(db_path) as conn:
        existing = conn.execute(
            "SELECT id, volume_id, chapter_index, translated_text FROM chapters WHERE id = ?",
            (chapter_id,),
        ).fetchone()
        if existing is None:
            raise LookupError("Không tìm thấy chương.")
        volume_id_val = int(existing["volume_id"])
        if raw_changed:
            tr_str = str(existing["translated_text"] or "").strip()
            new_ratio = round(len(tr_str) / max(1, len(cleaned_raw)), 4) if tr_str else 0.0
            updates.append("char_ratio = ?")
            params.append(new_ratio)
        if updates:
            updates.append("updated_at = CURRENT_TIMESTAMP")
            params.append(chapter_id)
            conn.execute(f"UPDATE chapters SET {', '.join(updates)} WHERE id = ?", params)

        row = conn.execute(
            """
            SELECT id, volume_id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc,
                   LENGTH(raw_text) AS char_count,
                   LENGTH(raw_text) AS raw_chars,
                   LENGTH(translated_text) AS translated_chars,
                   CASE WHEN masked_raw_text IS NOT NULL AND TRIM(masked_raw_text) != '' THEN 1 ELSE 0 END AS has_mask,
                   COALESCE(char_ratio, 0.0) AS char_ratio,
                   SUBSTR(raw_text, 1, 180) AS preview,
                   status, updated_at
            FROM chapters WHERE id = ?
            """,
            (chapter_id,),
        ).fetchone()

    if raw_changed and volume_id_val is not None:
        try:
            from app.services.media_service import sync_volume_images

            sync_volume_images(volume_id_val, db_path=db_path)
        except Exception:
            pass

    item = dict(row)
    item["is_continuation"] = bool(item["is_continuation"])
    item["include_in_toc"] = bool(item["include_in_toc"])
    item["has_mask"] = bool(item["has_mask"])
    item["char_ratio"] = float(item["char_ratio"] or 0.0)
    return item


def delete_single_chapter(
    chapter_id: int, db_path: Path | str | None = None
) -> dict[str, int]:
    """Delete a single chapter and re-index remaining chapters 1..N."""
    with db_session(db_path) as conn:
        row = conn.execute(
            "SELECT id, volume_id FROM chapters WHERE id = ?", (chapter_id,)
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy chương.")
        volume_id = int(row["volume_id"])
        conn.execute("DELETE FROM chapters WHERE id = ?", (chapter_id,))
        remaining = _reindex_volume_chapters(conn, volume_id)
    return {"deleted_chapter_id": chapter_id, "remaining_chapters": remaining}


def merge_chapter_with_next(
    chapter_id: int, db_path: Path | str | None = None
) -> dict[str, Any]:
    """Merge the given chapter with the immediately following chapter in the same volume."""
    with db_session(db_path) as conn:
        curr = conn.execute("SELECT * FROM chapters WHERE id = ?", (chapter_id,)).fetchone()
        if curr is None:
            raise LookupError("Không tìm thấy chương.")
        volume_id = int(curr["volume_id"])
        curr_idx = int(curr["chapter_index"])

        nxt = conn.execute(
            """
            SELECT * FROM chapters
            WHERE volume_id = ? AND chapter_index > ?
            ORDER BY chapter_index ASC
            LIMIT 1
            """,
            (volume_id, curr_idx),
        ).fetchone()
        if nxt is None:
            raise ValueError("Đây là chương cuối cùng, không có chương kế tiếp để gộp.")

        merged_raw = f"{str(curr['raw_text']).rstrip()}\n\n{str(nxt['raw_text']).lstrip()}"
        curr_tr = str(curr["translated_text"] or "").strip()
        nxt_tr = str(nxt["translated_text"] or "").strip()
        merged_tr = "\n\n".join(p for p in (curr_tr, nxt_tr) if p)

        curr_tr_title = str(curr["translated_title"] or "").strip() if "translated_title" in curr.keys() else ""
        nxt_tr_title = str(nxt["translated_title"] or "").strip() if "translated_title" in nxt.keys() else ""
        merged_tr_title = curr_tr_title or nxt_tr_title

        curr_mask = str(curr["masked_raw_text"] or "").strip()
        nxt_mask = str(nxt["masked_raw_text"] or "").strip()
        merged_mask: str | None = None
        if curr_mask or nxt_mask:
            merged_mask = f"{curr_mask or str(curr['raw_text']).rstrip()}\n\n{nxt_mask or str(nxt['raw_text']).lstrip()}"

        curr_html = str(curr["source_html"] or "").strip() if "source_html" in curr.keys() else ""
        nxt_html = str(nxt["source_html"] or "").strip() if "source_html" in nxt.keys() else ""
        merged_html = "\n<hr />\n".join(h for h in (curr_html, nxt_html) if h) if (curr_html and nxt_html) else ""

        new_ratio = round(len(merged_tr) / max(1, len(merged_raw)), 4) if merged_tr else 0.0
        if curr["status"] == "completed" and (nxt["status"] == "completed" or bool(nxt_tr)):
            new_status = "completed"
        elif bool(curr_tr) and bool(nxt_tr):
            new_status = "completed"
        else:
            new_status = "pending"

        nxt_id = int(nxt["id"])
        # Re-home any volume_images pointing to the deleted chapter before deleting it
        conn.execute(
            "UPDATE volume_images SET chapter_id = ? WHERE chapter_id = ?",
            (chapter_id, nxt_id),
        )
        conn.execute(
            """
            UPDATE chapters
            SET raw_text = ?,
                source_html = ?,
                translated_text = ?,
                translated_title = ?,
                masked_raw_text = ?,
                summary_json = NULL,
                char_ratio = ?,
                status = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (
                merged_raw,
                merged_html,
                merged_tr,
                merged_tr_title,
                merged_mask,
                new_ratio,
                new_status,
                chapter_id,
            ),
        )
        conn.execute("DELETE FROM chapters WHERE id = ?", (nxt_id,))
        total = _reindex_volume_chapters(conn, volume_id)
        refreshed = conn.execute(
            "SELECT chapter_index, title FROM chapters WHERE id = ?", (chapter_id,)
        ).fetchone()

    try:
        from app.services.media_service import sync_volume_images

        sync_volume_images(volume_id, db_path=db_path)
    except Exception:
        pass

    return {
        "merged_chapter_id": chapter_id,
        "deleted_chapter_id": nxt_id,
        "chapter_index": int(refreshed["chapter_index"]),
        "title": str(refreshed["title"] or ""),
        "raw_chars": len(merged_raw),
        "translated_chars": len(merged_tr),
        "total_chapters": total,
    }


def _suggest_translated_split_offset(raw_text: str, raw_offset: int, translated_text: str) -> int:
    """Estimate the paragraph-aligned split offset inside `translated_text` matching `raw_offset / len(raw_text)`."""
    if not translated_text.strip():
        return 0
    ratio = max(0.05, min(0.95, raw_offset / max(1, len(raw_text))))
    target = int(round(len(translated_text) * ratio))
    # Snap to nearest paragraph break (`\n\n` or `\n`)
    candidates: list[int] = []
    for m in re.finditer(r"\n{2,}", translated_text):
        candidates.append(m.end())
    if not candidates:
        for m in re.finditer(r"\n", translated_text):
            candidates.append(m.end())
    if candidates:
        best = min(candidates, key=lambda pos: abs(pos - target))
        if 0 < best < len(translated_text):
            return best
    return max(1, min(len(translated_text) - 1, target))


def split_chapter_at_offset(
    chapter_id: int,
    split_offset: int,
    *,
    second_title: str = "",
    translated_split_offset: int | None = None,
    mark_continuation: bool = True,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Split a chapter's raw_text (and translated_text if present) into two consecutive chapters."""
    with db_session(db_path) as conn:
        curr = conn.execute("SELECT * FROM chapters WHERE id = ?", (chapter_id,)).fetchone()
        if curr is None:
            raise LookupError("Không tìm thấy chương.")

        raw_text = str(curr["raw_text"] or "")
        if split_offset <= 0 or split_offset >= len(raw_text):
            raise ValueError("Vị trí tách con trỏ phải nằm giữa phần đầu và phần cuối văn bản.")

        part1 = raw_text[:split_offset].strip()
        part2 = raw_text[split_offset:].strip()
        if not part1 or not part2:
            raise ValueError("Cả 2 phần sau khi tách đều phải có nội dung văn bản.")

        volume_id = int(curr["volume_id"])
        curr_idx = int(curr["chapter_index"])
        orig_title = str(curr["title"] or f"Chương {curr_idx}")
        part2_title = second_title.strip() if second_title is not None else f"{orig_title} (Phần 2)"
        if not second_title and mark_continuation:
            part2_title = f"{orig_title} (Phần 2)" if orig_title else ""

        tr_text = str(curr["translated_text"] or "")
        tr_part1 = ""
        tr_part2 = ""
        if tr_text.strip():
            eff_tr_off = (
                translated_split_offset
                if translated_split_offset is not None
                else _suggest_translated_split_offset(raw_text, split_offset, tr_text)
            )
            eff_tr_off = max(0, min(len(tr_text), eff_tr_off))
            tr_part1 = tr_text[:eff_tr_off].strip()
            tr_part2 = tr_text[eff_tr_off:].strip()

        ratio1 = round(len(tr_part1) / max(1, len(part1)), 4) if tr_part1 else 0.0
        ratio2 = round(len(tr_part2) / max(1, len(part2)), 4) if tr_part2 else 0.0
        status1 = "completed" if tr_part1 else "pending"
        status2 = "completed" if tr_part2 else "pending"
        part2_is_cont = 1 if mark_continuation else 0
        part2_inc_toc = 0 if (mark_continuation or not part2_title.strip()) else 1

        # Shift all chapters after curr_idx up by 1 safely via negative temporary indices
        later_rows = conn.execute(
            "SELECT id, chapter_index FROM chapters WHERE volume_id = ? AND chapter_index > ? ORDER BY chapter_index DESC",
            (volume_id, curr_idx),
        ).fetchall()
        for r in later_rows:
            conn.execute(
                "UPDATE chapters SET chapter_index = ? WHERE id = ?",
                (-(int(r["chapter_index"]) + 1), int(r["id"])),
            )
        for r in later_rows:
            conn.execute(
                "UPDATE chapters SET chapter_index = ? WHERE id = ?",
                (int(r["chapter_index"]) + 1, int(r["id"])),
            )

        # Update original chapter with part 1
        conn.execute(
            """
            UPDATE chapters
            SET raw_text = ?,
                translated_text = ?,
                char_ratio = ?,
                status = ?,
                source_html = '',
                masked_raw_text = NULL,
                summary_json = NULL,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (part1, tr_part1, ratio1, status1, chapter_id),
        )

        # Insert part 2 immediately after at curr_idx + 1
        cur = conn.execute(
            """
            INSERT INTO chapters (
                volume_id, chapter_index, title, translated_title,
                is_continuation, include_in_toc, raw_text, translated_text,
                char_ratio, status
            )
            VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?)
            """,
            (
                volume_id,
                curr_idx + 1,
                part2_title,
                part2_is_cont,
                part2_inc_toc,
                part2,
                tr_part2,
                ratio2,
                status2,
            ),
        )
        second_id = int(cur.lastrowid)
        total = _reindex_volume_chapters(conn, volume_id)

    try:
        from app.services.media_service import sync_volume_images

        sync_volume_images(volume_id, db_path=db_path)
    except Exception:
        pass

    return {
        "first_chapter_id": chapter_id,
        "second_chapter_id": second_id,
        "first_chapter_index": curr_idx,
        "second_chapter_index": curr_idx + 1,
        "total_chapters": total,
    }
