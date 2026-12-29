"""Volume Image Shelf indexing, upload, metadata inspection, and cleanup service (Batch W)."""

from __future__ import annotations

import hashlib
import io
import re
import unicodedata
from pathlib import Path
from typing import Any, Literal

from PIL import Image, ImageOps

from app.core.database import db_session
from app.core.event_bus import event_bus
from app.services.epub_service import (
    detect_image_ext,
    get_volume_media_dir,
)

ImageSide = Literal["raw", "translated"]

ALLOWED_IMAGE_EXTS: frozenset[str] = frozenset(
    {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif"}
)
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_MD_IMAGE_REF_RE = re.compile(
    r"!\[[^\]]*\]\((?:images/(?P<rel>[^/\s)]+)|/api/media/vol_\d+/(?P<abs>[^/\s)]+))\)"
)
_PIL_FMT_TO_EXT_MIME: dict[str, tuple[str, str]] = {
    "JPEG": (".jpg", "image/jpeg"),
    "PNG": (".png", "image/png"),
    "WEBP": (".webp", "image/webp"),
    "GIF": (".gif", "image/gif"),
    "BMP": (".bmp", "image/bmp"),
    "AVIF": (".avif", "image/avif"),
}
_EXT_TO_MIME: dict[str, str] = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
}


def _fold_vi(text: str) -> str:
    nfd = unicodedata.normalize("NFD", (text or "").lower())
    stripped = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    return stripped.replace("đ", "d")


def _compute_orientation(width: int, height: int) -> str:
    if width <= 0 or height <= 0:
        return "portrait"
    if height > width:
        return "portrait"
    if width > height:
        return "landscape"
    return "square"


def inspect_image_bytes(data: bytes, filename: str = "") -> dict[str, Any]:
    """Validate and inspect image bytes (JPG/PNG/WEBP/GIF/BMP/AVIF) using Pillow with magic-header fallback."""
    if not data or len(data) < 8:
        raise ValueError("Tệp ảnh rỗng hoặc không hợp lệ.")

    width = 0
    height = 0
    ext: str | None = None
    mime_type = "image/jpeg"

    try:
        with Image.open(io.BytesIO(data)) as img:
            fmt = str(img.format or "").upper()
            if fmt not in _PIL_FMT_TO_EXT_MIME:
                raise ValueError(
                    f"Định dạng ảnh '{fmt or 'không rõ'}' chưa được hỗ trợ. "
                    "Hãy chọn JPG, PNG, WEBP, GIF, BMP hoặc AVIF."
                )
            ext, mime_type = _PIL_FMT_TO_EXT_MIME[fmt]
            # Respect EXIF orientation for portrait/landscape classification
            transposed = ImageOps.exif_transpose(img)
            width, height = transposed.size
            if transposed is not img:
                transposed.close()
    except ValueError:
        raise
    except Exception:
        # Fallback for environments where AVIF codec isn't compiled into Pillow
        detected = detect_image_ext(data)
        if not detected:
            raise ValueError(
                "Tệp ảnh không hợp lệ hoặc bị hỏng. Hỗ trợ JPG, PNG, WEBP, GIF, BMP, AVIF."
            )
        ext = detected
        mime_type = _EXT_TO_MIME.get(ext, "application/octet-stream")

    orig_ext = Path(filename).suffix.lower() if filename else ""
    if ext is None:
        ext = orig_ext if orig_ext in ALLOWED_IMAGE_EXTS else ".jpg"
        mime_type = _EXT_TO_MIME.get(ext, "image/jpeg")

    return {
        "ext": ext,
        "mime_type": mime_type,
        "width": int(width),
        "height": int(height),
        "orientation": _compute_orientation(width, height),
        "file_size": len(data),
    }


def sanitize_image_filename(original_name: str, ext: str, data: bytes) -> str:
    base = Path(original_name or "image").name
    stem = _SAFE_NAME_RE.sub("_", Path(base).stem).strip("._") or "img"
    safe_ext = ext.lower() if ext.lower() in ALLOWED_IMAGE_EXTS else ".jpg"
    short_hash = hashlib.sha256(data).hexdigest()[:8]
    return f"{stem[:40]}_{short_hash}{safe_ext}"


def _extract_image_refs(text: str) -> list[str]:
    refs: list[str] = []
    for m in _MD_IMAGE_REF_RE.finditer(text or ""):
        fname = m.group("rel") or m.group("abs") or ""
        if fname:
            refs.append(fname)
    return refs


def sync_volume_images(
    volume_id: int,
    *,
    db_path: Path | str | None = None,
) -> int:
    """Index & reconcile disk media files and chapter image references into `volume_images` in top-to-bottom order."""
    media_dir = get_volume_media_dir(volume_id)

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            "SELECT id, volume_number FROM volumes WHERE id = ?",
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        ch_rows = conn.execute(
            """
            SELECT id, chapter_index, raw_text, translated_text
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

        # First-seen metadata from chapter texts (strict top-to-bottom order)
        ref_meta: dict[str, dict[str, Any]] = {}
        raw_ref_set: set[str] = set()
        tr_ref_set: set[str] = set()
        order_seq = 0
        for ch in ch_rows:
            ch_id = int(ch["id"])
            for fname in _extract_image_refs(str(ch["raw_text"] or "")):
                raw_ref_set.add(fname)
                if fname not in ref_meta:
                    order_seq += 1
                    ref_meta[fname] = {
                        "chapter_id": ch_id,
                        "side": "raw",
                        "display_order": order_seq,
                    }
            for fname in _extract_image_refs(str(ch["translated_text"] or "")):
                tr_ref_set.add(fname)
                if fname not in ref_meta:
                    order_seq += 1
                    ref_meta[fname] = {
                        "chapter_id": ch_id,
                        "side": "translated",
                        "display_order": order_seq,
                    }

        disk_files: dict[str, Path] = {}
        if media_dir.is_dir():
            for f in sorted(media_dir.iterdir()):
                if f.is_file() and f.suffix.lower() in ALLOWED_IMAGE_EXTS:
                    disk_files[f.name] = f

        existing_rows = conn.execute(
            "SELECT * FROM volume_images WHERE volume_id = ?",
            (volume_id,),
        ).fetchall()
        existing_by_name = {str(r["filename"]): dict(r) for r in existing_rows}

        # Remove rows whose backing files were deleted externally
        for fname, row in list(existing_by_name.items()):
            if fname not in disk_files:
                conn.execute("DELETE FROM volume_images WHERE id = ?", (int(row["id"]),))
                del existing_by_name[fname]

        next_unassigned_order = order_seq
        for fname, fpath in disk_files.items():
            meta = ref_meta.get(fname)
            existing = existing_by_name.get(fname)
            is_tr_by_source = fname.lower().startswith("tr_") or (
                fname in tr_ref_set and fname not in raw_ref_set
            )

            if existing is None:
                raw_bytes = fpath.read_bytes()
                try:
                    info = inspect_image_bytes(raw_bytes, fname)
                except ValueError:
                    ext = fpath.suffix.lower()
                    info = {
                        "width": 0,
                        "height": 0,
                        "orientation": "portrait",
                        "mime_type": _EXT_TO_MIME.get(ext, "image/jpeg"),
                        "file_size": len(raw_bytes),
                    }
                if meta is not None:
                    d_order = meta["display_order"]
                    ch_id = meta["chapter_id"]
                    side = "translated" if is_tr_by_source else meta["side"]
                else:
                    next_unassigned_order += 1
                    d_order = next_unassigned_order
                    ch_id = None
                    side = "translated" if is_tr_by_source else "raw"

                conn.execute(
                    """
                    INSERT OR IGNORE INTO volume_images (
                        volume_id, chapter_id, side, filename, original_name,
                        display_order, width, height, orientation, mime_type, file_size, caption
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
                    """,
                    (
                        volume_id,
                        ch_id,
                        side,
                        fname,
                        fname,
                        d_order,
                        info["width"],
                        info["height"],
                        info["orientation"],
                        info["mime_type"],
                        info["file_size"],
                    ),
                )
            else:
                updates: list[str] = []
                params: list[Any] = []
                if int(existing["width"] or 0) == 0 or int(existing["height"] or 0) == 0:
                    raw_bytes = fpath.read_bytes()
                    try:
                        info = inspect_image_bytes(raw_bytes, fname)
                        updates.extend(
                            ["width = ?", "height = ?", "orientation = ?", "mime_type = ?", "file_size = ?"]
                        )
                        params.extend(
                            [
                                info["width"],
                                info["height"],
                                info["orientation"],
                                info["mime_type"],
                                info["file_size"],
                            ]
                        )
                    except ValueError:
                        pass
                # NEVER downgrade side='translated' back to 'raw'; auto-heal legacy translated-only or tr_* files
                if str(existing["side"] or "raw") != "translated" and is_tr_by_source:
                    updates.append("side = ?")
                    params.append("translated")
                if meta is not None:
                    if existing["chapter_id"] != meta["chapter_id"]:
                        updates.append("chapter_id = ?")
                        params.append(meta["chapter_id"])
                    if int(existing["display_order"] or 0) != meta["display_order"]:
                        updates.append("display_order = ?")
                        params.append(meta["display_order"])
                if updates:
                    params.append(int(existing["id"]))
                    conn.execute(
                        f"UPDATE volume_images SET {', '.join(updates)} WHERE id = ?",
                        params,
                    )

        total_count = conn.execute(
            "SELECT COUNT(*) AS cnt FROM volume_images WHERE volume_id = ?",
            (volume_id,),
        ).fetchone()["cnt"]
    return int(total_count)


def _format_image_item(
    row: dict[str, Any],
    *,
    volume_number: int,
    chapter_index_by_id: dict[int, int],
    used_chapters_by_fname: dict[str, list[int]],
    seq_in_chapter: int,
    used_raw_by_fname: dict[str, list[int]] | None = None,
    used_tr_by_fname: dict[str, list[int]] | None = None,
) -> dict[str, Any]:
    fname = str(row["filename"])
    vol_id = int(row["volume_id"])
    ch_id = int(row["chapter_id"]) if row.get("chapter_id") is not None else None
    ch_idx = chapter_index_by_id.get(ch_id) if ch_id is not None else None
    used_chs = used_chapters_by_fname.get(fname, [])
    used_raw_chs = (used_raw_by_fname or {}).get(fname, [])
    used_tr_chs = (used_tr_by_fname or {}).get(fname, [])
    if ch_idx is None and used_chs:
        ch_idx = used_chs[0]

    if ch_idx is not None:
        display_label = f"Tập {volume_number} · Chương {ch_idx} · Ảnh {max(1, seq_in_chapter)}"
    else:
        display_label = f"Tập {volume_number} · Ảnh #{int(row['id'])}"

    return {
        "id": int(row["id"]),
        "volume_id": vol_id,
        "chapter_id": ch_id,
        "chapter_index": ch_idx,
        "volume_number": volume_number,
        "image_seq_in_chapter": seq_in_chapter,
        "display_label": display_label,
        "side": str(row["side"] or "raw"),
        "filename": fname,
        "original_name": str(row["original_name"] or fname),
        "url": f"/api/media/vol_{vol_id}/{fname}",
        "markdown_tag": f"![image:{fname}](images/{fname})",
        "display_order": int(row["display_order"] or 0),
        "width": int(row["width"] or 0),
        "height": int(row["height"] or 0),
        "orientation": str(row["orientation"] or "portrait"),
        "mime_type": str(row["mime_type"] or "image/jpeg"),
        "file_size": int(row["file_size"] or 0),
        "caption": str(row["caption"] or ""),
        "used_in_chapters": used_chs,
        "used_in_raw_chapters": used_raw_chs,
        "used_in_tr_chapters": used_tr_chs,
        "created_at": str(row["created_at"] or ""),
    }


def _matches_query(item: dict[str, Any], query: str) -> bool:
    q = _fold_vi(query).strip()
    if not q:
        return True
    # Extract structured chapter/id filters like "chuong 3", "c3", "#12"
    chapter_filters: list[int] = []
    id_filters: list[int] = []

    def _collect_ch(m: re.Match[str]) -> str:
        chapter_filters.append(int(m.group(1)))
        return " "

    def _collect_id(m: re.Match[str]) -> str:
        id_filters.append(int(m.group(1)))
        return " "

    rest = re.sub(r"(?:^|\s)(?:chuong|chap|chapter|c)\s*[:#]?\s*(\d+)(?=\s|$)", _collect_ch, q)
    rest = re.sub(r"(?:^|\s)(?:id|#)\s*(\d+)(?=\s|$)", _collect_id, rest)
    tokens = [t for t in rest.split() if t]

    if chapter_filters:
        item_chs = set(item.get("used_in_chapters") or [])
        if item.get("chapter_index") is not None:
            item_chs.add(int(item["chapter_index"]))
        if not any(cf in item_chs for cf in chapter_filters):
            return False
    if id_filters and int(item["id"]) not in id_filters:
        return False
    if not tokens:
        return True

    haystack = _fold_vi(
        " ".join(
            [
                str(item["id"]),
                item["filename"],
                item["original_name"],
                item["display_label"],
                item["caption"],
                " ".join(f"chuong {c}" for c in item.get("used_in_chapters") or []),
            ]
        )
    )
    return all(tok in haystack for tok in tokens)


def list_volume_images(
    volume_id: int,
    *,
    side: str | None = None,
    q: str | None = None,
    chapter_id: int | None = None,
    unused_only: bool = False,
    auto_sync: bool = True,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """List indexed images for a volume with chapter usage, display labels, filtering & search."""
    if auto_sync:
        sync_volume_images(volume_id, db_path=db_path)

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            "SELECT id, volume_number FROM volumes WHERE id = ?",
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")
        volume_number = int(vol_row["volume_number"])

        ch_rows = conn.execute(
            """
            SELECT id, chapter_index, raw_text, translated_text
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

        chapter_index_by_id: dict[int, int] = {}
        used_chapters_by_fname: dict[str, list[int]] = {}
        used_raw_by_fname: dict[str, list[int]] = {}
        used_tr_by_fname: dict[str, list[int]] = {}
        for ch in ch_rows:
            cid = int(ch["id"])
            cidx = int(ch["chapter_index"])
            chapter_index_by_id[cid] = cidx
            raw_set = set(_extract_image_refs(str(ch["raw_text"] or "")))
            tr_set = set(_extract_image_refs(str(ch["translated_text"] or "")))
            for fname in raw_set:
                used_raw_by_fname.setdefault(fname, []).append(cidx)
            for fname in tr_set:
                used_tr_by_fname.setdefault(fname, []).append(cidx)
            for fname in raw_set | tr_set:
                used_chapters_by_fname.setdefault(fname, []).append(cidx)

        img_rows = conn.execute(
            """
            SELECT *
            FROM volume_images
            WHERE volume_id = ?
            ORDER BY
                CASE WHEN display_order > 0 THEN 0 ELSE 1 END ASC,
                display_order ASC,
                id ASC
            """,
            (volume_id,),
        ).fetchall()

    seq_counter_by_ch: dict[int, int] = {}
    all_items: list[dict[str, Any]] = []
    raw_count = 0
    translated_count = 0
    unused_count = 0

    for r in img_rows:
        rd = dict(r)
        if rd["side"] == "translated":
            translated_count += 1
        else:
            raw_count += 1
        fname = str(rd["filename"])
        used_chs = used_chapters_by_fname.get(fname, [])
        if not used_chs:
            unused_count += 1
        ch_id_val = int(rd["chapter_id"]) if rd.get("chapter_id") is not None else None
        ch_idx_val = chapter_index_by_id.get(ch_id_val) if ch_id_val is not None else (used_chs[0] if used_chs else None)
        if ch_idx_val is not None:
            seq_counter_by_ch[ch_idx_val] = seq_counter_by_ch.get(ch_idx_val, 0) + 1
            seq_in_ch = seq_counter_by_ch[ch_idx_val]
        else:
            seq_in_ch = 0
        all_items.append(
            _format_image_item(
                rd,
                volume_number=volume_number,
                chapter_index_by_id=chapter_index_by_id,
                used_chapters_by_fname=used_chapters_by_fname,
                used_raw_by_fname=used_raw_by_fname,
                used_tr_by_fname=used_tr_by_fname,
                seq_in_chapter=seq_in_ch,
            )
        )

    filtered = all_items
    if side in ("raw", "translated"):
        filtered = [it for it in filtered if it["side"] == side]
    if chapter_id is not None:
        target_ch_idx = chapter_index_by_id.get(chapter_id)
        filtered = [
            it
            for it in filtered
            if it["chapter_id"] == chapter_id
            or (target_ch_idx is not None and target_ch_idx in it["used_in_chapters"])
        ]
    if unused_only:
        filtered = [it for it in filtered if len(it["used_in_chapters"]) == 0]
    if q and q.strip():
        filtered = [it for it in filtered if _matches_query(it, q)]

    return {
        "volume_id": volume_id,
        "volume_number": volume_number,
        "total": len(all_items),
        "raw_count": raw_count,
        "translated_count": translated_count,
        "unused_count": unused_count,
        "items": filtered,
    }


def upload_volume_image(
    volume_id: int,
    original_name: str,
    file_bytes: bytes,
    *,
    side: ImageSide = "translated",
    chapter_id: int | None = None,
    caption: str = "",
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Validate, store on disk, and register a new image in `volume_images`."""
    info = inspect_image_bytes(file_bytes, original_name)
    safe_fname = sanitize_image_filename(original_name, info["ext"], file_bytes)

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            "SELECT id, volume_number FROM volumes WHERE id = ?",
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")
        volume_number = int(vol_row["volume_number"])

        if chapter_id is not None:
            ch_exists = conn.execute(
                "SELECT id FROM chapters WHERE id = ? AND volume_id = ?",
                (chapter_id, volume_id),
            ).fetchone()
            if ch_exists is None:
                chapter_id = None

        media_dir = get_volume_media_dir(volume_id)
        media_dir.mkdir(parents=True, exist_ok=True)
        (media_dir / safe_fname).write_bytes(file_bytes)

        existing = conn.execute(
            "SELECT id FROM volume_images WHERE volume_id = ? AND filename = ?",
            (volume_id, safe_fname),
        ).fetchone()

        if existing is not None:
            img_id = int(existing["id"])
            conn.execute(
                """
                UPDATE volume_images
                SET side = ?,
                    chapter_id = COALESCE(?, chapter_id),
                    caption = CASE WHEN ? != '' THEN ? ELSE caption END,
                    width = ?,
                    height = ?,
                    orientation = ?,
                    mime_type = ?,
                    file_size = ?
                WHERE id = ?
                """,
                (
                    side,
                    chapter_id,
                    caption.strip(),
                    caption.strip(),
                    info["width"],
                    info["height"],
                    info["orientation"],
                    info["mime_type"],
                    info["file_size"],
                    img_id,
                ),
            )
        else:
            max_order = conn.execute(
                "SELECT COALESCE(MAX(display_order), 0) AS m FROM volume_images WHERE volume_id = ?",
                (volume_id,),
            ).fetchone()["m"]
            cur = conn.execute(
                """
                INSERT INTO volume_images (
                    volume_id, chapter_id, side, filename, original_name,
                    display_order, width, height, orientation, mime_type, file_size, caption
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    volume_id,
                    chapter_id,
                    side,
                    safe_fname,
                    Path(original_name or safe_fname).name[:200],
                    int(max_order) + 1,
                    info["width"],
                    info["height"],
                    info["orientation"],
                    info["mime_type"],
                    info["file_size"],
                    caption.strip()[:300],
                ),
            )
            img_id = int(cur.lastrowid)

        row = dict(
            conn.execute("SELECT * FROM volume_images WHERE id = ?", (img_id,)).fetchone()
        )
        ch_rows = conn.execute(
            "SELECT id, chapter_index FROM chapters WHERE volume_id = ?",
            (volume_id,),
        ).fetchall()
        ch_idx_map = {int(r["id"]): int(r["chapter_index"]) for r in ch_rows}

    event_bus.publish("volume_images_updated", {"volume_id": volume_id})
    return _format_image_item(
        row,
        volume_number=volume_number,
        chapter_index_by_id=ch_idx_map,
        used_chapters_by_fname={},
        seq_in_chapter=1 if row.get("chapter_id") else 0,
    )


def update_volume_image(
    image_id: int,
    *,
    caption: str | None = None,
    side: ImageSide | None = None,
    chapter_id: int | None = None,
    update_chapter: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    with db_session(db_path) as conn:
        existing = conn.execute(
            """
            SELECT vi.*, v.volume_number
            FROM volume_images vi
            JOIN volumes v ON v.id = vi.volume_id
            WHERE vi.id = ?
            """,
            (image_id,),
        ).fetchone()
        if existing is None:
            raise LookupError("Không tìm thấy ảnh trong Kho ảnh.")

        updates: list[str] = []
        params: list[Any] = []
        if caption is not None:
            updates.append("caption = ?")
            params.append(caption.strip()[:300])
        if side in ("raw", "translated"):
            updates.append("side = ?")
            params.append(side)
        if update_chapter:
            updates.append("chapter_id = ?")
            params.append(chapter_id)

        if updates:
            params.append(image_id)
            conn.execute(
                f"UPDATE volume_images SET {', '.join(updates)} WHERE id = ?",
                params,
            )

        vol_id = int(existing["volume_id"])
        vol_num = int(existing["volume_number"])
        updated = dict(
            conn.execute("SELECT * FROM volume_images WHERE id = ?", (image_id,)).fetchone()
        )
        ch_rows = conn.execute(
            "SELECT id, chapter_index, raw_text, translated_text FROM chapters WHERE volume_id = ?",
            (vol_id,),
        ).fetchall()
        ch_idx_map: dict[int, int] = {}
        used_chs: list[int] = []
        fname = str(updated["filename"])
        for ch in ch_rows:
            ch_idx_map[int(ch["id"])] = int(ch["chapter_index"])
            if fname in str(ch["raw_text"] or "") or fname in str(ch["translated_text"] or ""):
                used_chs.append(int(ch["chapter_index"]))

    return _format_image_item(
        updated,
        volume_number=vol_num,
        chapter_index_by_id=ch_idx_map,
        used_chapters_by_fname={fname: sorted(used_chs)},
        seq_in_chapter=1 if updated.get("chapter_id") else 0,
    )


def delete_volume_image(
    image_id: int,
    *,
    force: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    with db_session(db_path) as conn:
        row = conn.execute(
            "SELECT id, volume_id, filename FROM volume_images WHERE id = ?",
            (image_id,),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy ảnh trong Kho ảnh.")
        vol_id = int(row["volume_id"])
        fname = str(row["filename"])

        if not force:
            ch_rows = conn.execute(
                "SELECT chapter_index, raw_text, translated_text FROM chapters WHERE volume_id = ? ORDER BY chapter_index ASC",
                (vol_id,),
            ).fetchall()
            used_in: list[int] = []
            for ch in ch_rows:
                if fname in str(ch["raw_text"] or "") or fname in str(ch["translated_text"] or ""):
                    used_in.append(int(ch["chapter_index"]))
            if used_in:
                chs_str = ", ".join(f"Chương {c}" for c in used_in[:5])
                raise ValueError(
                    f"Ảnh đang được dùng trong {chs_str}. Hãy xác nhận xóa cưỡng bức nếu bạn chắc chắn."
                )

        conn.execute("DELETE FROM volume_images WHERE id = ?", (image_id,))

    target = get_volume_media_dir(vol_id) / fname
    if target.is_file():
        target.unlink(missing_ok=True)

    event_bus.publish("volume_images_updated", {"volume_id": vol_id})
    return {
        "deleted_id": image_id,
        "filename": fname,
        "volume_id": vol_id,
    }
