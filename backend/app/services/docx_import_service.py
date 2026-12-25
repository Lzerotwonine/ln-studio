"""Import pre-translated .docx files by Heading structure with safe Markdown formatting and smart 2-column pairing."""

from __future__ import annotations

import io
import re
from pathlib import Path
from typing import Any

from docx import Document

from app.core.database import db_session
from app.core.event_bus import event_bus

_MD_IMAGE_TAG_RE = re.compile(
    r"!\[[^\]]*\]\((?:images/[^/\s)]+|/api/media/vol_\d+/[^/\s)]+)\)"
)
_HEADING_STYLE_RE = re.compile(r"^(?:heading\s*[1-3]|tiêu\s*đề\s*[1-3])$", re.IGNORECASE)
_FALLBACK_CHAPTER_HEADING_RE = re.compile(
    r"^(?:chương|hồi|phần|tập|mở\s*đầu|lời\s*kết|ngoại\s*truyện|chapter|prologue|epilogue)\b",
    re.IGNORECASE,
)
_SPLIT_SUFFIX_RE = re.compile(
    r"\s*(?:\((?:phần|part)\s*\d+(?:\s*/\s*\d+)?\)|\(\d+\s*/\s*\d+\)|-\s*(?:phần|part)\s*\d+)\s*$",
    re.IGNORECASE,
)


def _runs_to_safe_markdown(paragraph: Any) -> str:
    """Convert Word paragraph runs into clean Markdown (**bold**, *italic*) preserving literal '*' characters."""
    runs = getattr(paragraph, "runs", None) or []
    if not runs:
        return (paragraph.text or "").strip()

    # Coalesce adjacent runs with identical (bold, italic) flags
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
        # Preserve leading/trailing whitespace outside Markdown delimiters
        lead_len = len(seg) - len(seg.lstrip())
        trail_len = len(seg) - len(seg.rstrip())
        lead = seg[:lead_len]
        trail = seg[len(seg) - trail_len :] if trail_len else ""
        core = seg.strip()
        if not core:
            out_parts.append(seg)
            continue
        # Do not wrap segments that are purely asterisks/punctuation dividers
        if not any(ch.isalnum() for ch in core):
            out_parts.append(seg)
            continue
        if is_bold and is_italic:
            out_parts.append(f"{lead}***{core}***{trail}")
        elif is_bold:
            out_parts.append(f"{lead}**{core}**{trail}")
        else:
            out_parts.append(f"{lead}*{core}*{trail}")

    return "".join(out_parts).strip()


def _is_heading_style(paragraph: Any) -> bool:
    style = getattr(paragraph, "style", None)
    name = str(getattr(style, "name", "") or "").strip()
    return bool(_HEADING_STYLE_RE.match(name))


def parse_docx_translation_sections(file_bytes: bytes) -> list[dict[str, Any]]:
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

    sections: list[dict[str, Any]] = []
    cur_title: str | None = None
    cur_lines: list[str] = []

    def _flush() -> None:
        nonlocal cur_title, cur_lines
        body = "\n\n".join(ln for ln in cur_lines if ln).strip()
        if cur_title is not None and (body or cur_title):
            sections.append(
                {
                    "section_index": len(sections),
                    "title": cur_title,
                    "content": body,
                    "char_count": len(body),
                    "preview": body[:180].replace("\n", " "),
                }
            )
        cur_title = None
        cur_lines = []

    for p in paragraphs:
        plain = (p.text or "").strip()
        if not plain:
            continue

        is_head = False
        if has_word_headings:
            is_head = _is_heading_style(p)
        elif len(plain) <= 120 and _FALLBACK_CHAPTER_HEADING_RE.match(plain):
            is_head = True

        if is_head:
            if cur_title is not None:
                _flush()
            cur_title = plain[:200]
            cur_lines = []
        else:
            md_line = _runs_to_safe_markdown(p)
            if not md_line:
                continue
            if cur_title is None:
                # Ignore short cover/title-page blurbs before first explicit Heading;
                # if no headings exist at all, collect into Section 0 below.
                if not has_word_headings:
                    cur_title = "Chương 1"
                    cur_lines.append(md_line)
            else:
                cur_lines.append(md_line)

    if cur_title is not None:
        _flush()

    # Fallback: if document had headings only on cover and empty sections, or none matched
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
            }
        )

    # Filter out empty cover-only heading sections (e.g. book title Heading 1 with 0 body chars)
    non_empty = [s for s in sections if s["char_count"] > 0]
    if non_empty:
        for idx, s in enumerate(non_empty):
            s["section_index"] = idx
        return non_empty
    return sections


def _split_content_proportionally(content: str, weights: list[int]) -> list[str]:
    """Split a translated section into len(weights) parts at paragraph boundaries proportional to raw char weights."""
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
        best_diff = float("inf")
        running = sum(len(paras[i]) for i in range(min_cut))
        for candidate in range(min_cut, max_cut + 1):
            if candidate > min_cut:
                running += len(paras[candidate - 1])
            diff = abs(running - target_chars)
            if diff < best_diff:
                best_diff = diff
                best_cut = candidate
        cut_indices.append(best_cut)
        prev_cut = best_cut

    cut_indices.append(len(paras))
    parts: list[str] = []
    for i in range(n):
        chunk = sep.join(paras[cut_indices[i] : cut_indices[i + 1]]).strip()
        parts.append(chunk)
    return parts


def _group_split_raw_chapters(text_chapters: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Group consecutive raw chapters that were auto-split (e.g. 'Chương 1 (Phần 1)', 'Chương 1 (Phần 2)')."""
    groups: list[list[dict[str, Any]]] = []
    prev_base: str | None = None
    for ch in text_chapters:
        title = str(ch["title"] or "").strip()
        has_split_tag = bool(_SPLIT_SUFFIX_RE.search(title))
        base = _SPLIT_SUFFIX_RE.sub("", title).strip().lower() if has_split_tag else None
        if base and prev_base and base == prev_base and groups:
            groups[-1].append(ch)
        else:
            groups.append([ch])
            prev_base = base
    return groups


def preview_docx_translation_import(
    volume_id: int,
    filename: str,
    file_bytes: bytes,
    *,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Parse .docx sections and compute smart 2-column pairing preview against raw chapters of a volume."""
    sections = parse_docx_translation_sections(file_bytes)

    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy tập truyện.")
        rows = conn.execute(
            """
            SELECT id, chapter_index, title, raw_text, translated_text
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

    if not rows:
        raise ValueError("Tập này chưa có chương gốc nào để ghép bản dịch.")

    raw_chapters: list[dict[str, Any]] = []
    skipped_image_chapters = 0
    for r in rows:
        raw_str = str(r["raw_text"] or "")
        pure_str = _MD_IMAGE_TAG_RE.sub("", raw_str).strip()
        pure_len = len(pure_str)
        is_img_only = pure_len < 50
        if is_img_only:
            skipped_image_chapters += 1
        raw_chapters.append(
            {
                "chapter_id": int(r["id"]),
                "chapter_index": int(r["chapter_index"]),
                "title": str(r["title"] or ""),
                "raw_text_chars": pure_len,
                "is_image_only": is_img_only,
                "has_existing_translation": bool(str(r["translated_text"] or "").strip()),
            }
        )

    text_chapters = [c for c in raw_chapters if not c["is_image_only"]]
    pair_by_chapter_id: dict[int, dict[str, Any]] = {}
    used_proportional_split = False

    if text_chapters and sections:
        if len(sections) < len(text_chapters):
            groups = _group_split_raw_chapters(text_chapters)
            if len(groups) == len(sections) and any(len(g) > 1 for g in groups):
                used_proportional_split = True
                for sec, grp in zip(sections, groups):
                    if len(grp) == 1:
                        ch = grp[0]
                        pair_by_chapter_id[ch["chapter_id"]] = {
                            "chapter_id": ch["chapter_id"],
                            "chapter_index": ch["chapter_index"],
                            "section_index": sec["section_index"],
                            "split_part": "",
                            "translated_text": sec["content"],
                            "translated_chars": sec["char_count"],
                            "note": "",
                        }
                    else:
                        weights = [max(1, c["raw_text_chars"]) for c in grp]
                        split_chunks = _split_content_proportionally(sec["content"], weights)
                        for idx_in_grp, (ch, chunk) in enumerate(zip(grp, split_chunks), start=1):
                            pair_by_chapter_id[ch["chapter_id"]] = {
                                "chapter_id": ch["chapter_id"],
                                "chapter_index": ch["chapter_index"],
                                "section_index": sec["section_index"],
                                "split_part": f"Phần {idx_in_grp}/{len(grp)}",
                                "translated_text": chunk,
                                "translated_chars": len(chunk),
                                "note": "Tự động chia tỉ lệ theo ranh giới đoạn",
                            }
            elif len(sections) == 1:
                used_proportional_split = True
                sec = sections[0]
                weights = [max(1, c["raw_text_chars"]) for c in text_chapters]
                split_chunks = _split_content_proportionally(sec["content"], weights)
                for idx_in_grp, (ch, chunk) in enumerate(zip(text_chapters, split_chunks), start=1):
                    pair_by_chapter_id[ch["chapter_id"]] = {
                        "chapter_id": ch["chapter_id"],
                        "chapter_index": ch["chapter_index"],
                        "section_index": sec["section_index"],
                        "split_part": f"Phần {idx_in_grp}/{len(text_chapters)}",
                        "translated_text": chunk,
                        "translated_chars": len(chunk),
                        "note": "Tự động chia tỉ lệ theo ranh giới đoạn",
                    }
            else:
                for ch, sec in zip(text_chapters, sections):
                    pair_by_chapter_id[ch["chapter_id"]] = {
                        "chapter_id": ch["chapter_id"],
                        "chapter_index": ch["chapter_index"],
                        "section_index": sec["section_index"],
                        "split_part": "",
                        "translated_text": sec["content"],
                        "translated_chars": sec["char_count"],
                        "note": "",
                    }
        else:
            for ch, sec in zip(text_chapters, sections):
                pair_by_chapter_id[ch["chapter_id"]] = {
                    "chapter_id": ch["chapter_id"],
                    "chapter_index": ch["chapter_index"],
                    "section_index": sec["section_index"],
                    "split_part": "",
                    "translated_text": sec["content"],
                    "translated_chars": sec["char_count"],
                    "note": "",
                }

    suggested_pairs: list[dict[str, Any]] = []
    for ch in raw_chapters:
        cid = ch["chapter_id"]
        if ch["is_image_only"]:
            suggested_pairs.append(
                {
                    "chapter_id": cid,
                    "chapter_index": ch["chapter_index"],
                    "section_index": None,
                    "split_part": "",
                    "translated_text": "",
                    "translated_chars": 0,
                    "note": "Bỏ qua tự động (chương ảnh minh họa / < 50 ký tự chữ)",
                }
            )
        elif cid in pair_by_chapter_id:
            suggested_pairs.append(pair_by_chapter_id[cid])
        else:
            suggested_pairs.append(
                {
                    "chapter_id": cid,
                    "chapter_index": ch["chapter_index"],
                    "section_index": None,
                    "split_part": "",
                    "translated_text": "",
                    "translated_chars": 0,
                    "note": "Chưa ghép — chọn mục .docx thủ công nếu cần",
                }
            )

    return {
        "volume_id": volume_id,
        "filename": filename,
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
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Commit confirmed chapter_id -> translated_text mappings into SQLite."""
    updated = 0
    skipped_empty = 0

    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy tập truyện.")

        for entry in items:
            ch_id = int(entry["chapter_id"])
            text = str(entry.get("translated_text") or "").strip()
            if not text:
                skipped_empty += 1
                continue
            ch_row = conn.execute(
                "SELECT id, raw_text, masked_raw_text FROM chapters WHERE id = ? AND volume_id = ?",
                (ch_id, volume_id),
            ).fetchone()
            if ch_row is None:
                continue
            src_ref = str(ch_row["masked_raw_text"] or ch_row["raw_text"] or "")
            ratio = round(len(text) / max(1, len(src_ref.strip())), 4)
            conn.execute(
                """
                UPDATE chapters
                SET translated_text = ?,
                    char_ratio = ?,
                    status = 'completed',
                    used_slot = 'docx_import',
                    error_message = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (text, ratio, ch_id),
            )
            updated += 1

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
