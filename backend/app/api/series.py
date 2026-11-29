"""CRUD API routes for Series and Volumes with lightweight aggregate statistics and 3-part prompts."""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from fastapi import APIRouter, HTTPException, status

from app.core.database import (
    compose_structured_prompt,
    db_session,
    split_legacy_prompt_to_parts,
)
from app.models.schemas import (
    HybridConfig,
    SeriesCreate,
    SeriesResponse,
    SeriesUpdate,
    VolumeCreate,
    VolumeResponse,
    VolumeUpdate,
)
from app.services.epub_service import cleanup_volume_media

router = APIRouter(prefix="/api", tags=["series & volumes"])

_SERIES_SELECT_WITH_STATS = """
SELECT
    s.*,
    (SELECT COUNT(*) FROM volumes v WHERE v.series_id = s.id) AS volume_count,
    (
        SELECT COUNT(*)
        FROM chapters c
        JOIN volumes v ON v.id = c.volume_id
        WHERE v.series_id = s.id
    ) AS total_chapters,
    (
        SELECT COUNT(*)
        FROM chapters c
        JOIN volumes v ON v.id = c.volume_id
        WHERE v.series_id = s.id AND c.status = 'completed'
    ) AS completed_chapters,
    (
        SELECT COUNT(*)
        FROM glossary_terms g
        WHERE g.series_id = s.id AND g.status = 'approved'
    ) AS approved_glossary_count,
    (
        SELECT COUNT(*)
        FROM relationships r
        WHERE r.series_id = s.id AND r.needs_review = 1
    ) AS pending_relationships_count
FROM series s
"""

_VOLUME_SELECT_WITH_STATS = """
SELECT
    v.*,
    (SELECT COUNT(*) FROM chapters c WHERE c.volume_id = v.id) AS total_chapters,
    (
        SELECT COUNT(*)
        FROM chapters c
        WHERE c.volume_id = v.id AND c.status = 'completed'
    ) AS completed_chapters,
    (
        SELECT COUNT(*)
        FROM volume_glossary_freq vgf
        WHERE vgf.volume_id = v.id AND vgf.freq > 0
    ) AS glossary_count
FROM volumes v
"""


def _row_to_series(row: sqlite3.Row) -> SeriesResponse:
    keys = row.keys()
    raw_cfg = row["hybrid_config_json"] or "{}"
    try:
        parsed_cfg = HybridConfig(**json.loads(raw_cfg))
    except Exception:
        parsed_cfg = HybridConfig()

    sys_prompt = str(row["system_prompt"] or "")
    role_p = str(row["role_prompt"] or "") if "role_prompt" in keys else ""
    task_p = str(row["task_prompt"] or "") if "task_prompt" in keys else ""
    style_p = str(row["style_prompt"] or "") if "style_prompt" in keys else ""
    if not (role_p or task_p or style_p) and sys_prompt.strip():
        role_p, task_p, style_p = split_legacy_prompt_to_parts(sys_prompt)

    return SeriesResponse(
        id=row["id"],
        title=row["title"],
        source_lang=row["source_lang"],
        translation_mode=row["translation_mode"],
        system_prompt=sys_prompt,
        role_prompt=role_p,
        task_prompt=task_p,
        style_prompt=style_p,
        master_prompt_file=row["master_prompt_file"] or "master_prompt_vn.xml",
        hybrid_config=parsed_cfg,
        hybrid_config_json=parsed_cfg.model_dump_json(),
        created_at=row["created_at"],
        volume_count=int(row["volume_count"] or 0) if "volume_count" in keys else 0,
        total_chapters=int(row["total_chapters"] or 0) if "total_chapters" in keys else 0,
        completed_chapters=int(row["completed_chapters"] or 0) if "completed_chapters" in keys else 0,
        approved_glossary_count=int(row["approved_glossary_count"] or 0) if "approved_glossary_count" in keys else 0,
        pending_relationships_count=int(row["pending_relationships_count"] or 0) if "pending_relationships_count" in keys else 0,
    )


def _row_to_volume(row: sqlite3.Row) -> VolumeResponse:
    keys = row.keys()
    return VolumeResponse(
        id=row["id"],
        series_id=row["series_id"],
        volume_number=row["volume_number"],
        title=row["title"],
        volume_summary=row["volume_summary"] or "",
        rtas_baseline=float(row["rtas_baseline"]),
        rtas_current_avg=float(row["rtas_current_avg"]),
        rtas_drift=row["rtas_drift"] or "",
        status=row["status"],
        created_at=row["created_at"],
        total_chapters=int(row["total_chapters"] or 0) if "total_chapters" in keys else 0,
        completed_chapters=int(row["completed_chapters"] or 0) if "completed_chapters" in keys else 0,
        glossary_count=int(row["glossary_count"] or 0) if "glossary_count" in keys else 0,
    )


@router.get("/series", response_model=list[SeriesResponse])
def list_series() -> list[SeriesResponse]:
    with db_session() as conn:
        rows = conn.execute(
            f"{_SERIES_SELECT_WITH_STATS} ORDER BY s.created_at DESC, s.id DESC"
        ).fetchall()
    return [_row_to_series(row) for row in rows]


@router.post("/series", response_model=SeriesResponse, status_code=status.HTTP_201_CREATED)
def create_series(payload: SeriesCreate) -> SeriesResponse:
    hybrid_json = payload.hybrid_config.model_dump_json()
    role_p = payload.role_prompt.strip()
    task_p = payload.task_prompt.strip()
    style_p = payload.style_prompt.strip()
    effective_sys = compose_structured_prompt(
        role_p, task_p, style_p, fallback=payload.system_prompt
    )
    if not (role_p or task_p or style_p) and effective_sys:
        role_p, task_p, style_p = split_legacy_prompt_to_parts(effective_sys)

    with db_session() as conn:
        cur = conn.execute(
            """
            INSERT INTO series (
                title, source_lang, translation_mode,
                system_prompt, role_prompt, task_prompt, style_prompt,
                master_prompt_file, hybrid_config_json
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.title,
                payload.source_lang,
                payload.translation_mode,
                effective_sys,
                role_p,
                task_p,
                style_p,
                payload.master_prompt_file,
                hybrid_json,
            ),
        )
        series_id = cur.lastrowid
        row = conn.execute(
            f"{_SERIES_SELECT_WITH_STATS} WHERE s.id = ?",
            (series_id,),
        ).fetchone()
    return _row_to_series(row)


@router.get("/series/{series_id}", response_model=SeriesResponse)
def get_series(series_id: int) -> SeriesResponse:
    with db_session() as conn:
        row = conn.execute(
            f"{_SERIES_SELECT_WITH_STATS} WHERE s.id = ?",
            (series_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
    return _row_to_series(row)


@router.put("/series/{series_id}", response_model=SeriesResponse)
def update_series(series_id: int, payload: SeriesUpdate) -> SeriesResponse:
    with db_session() as conn:
        existing = conn.execute(
            "SELECT * FROM series WHERE id = ?", (series_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")

        updates: list[str] = []
        params: list[Any] = []

        if payload.title is not None:
            updates.append("title = ?")
            params.append(payload.title)
        if payload.source_lang is not None:
            updates.append("source_lang = ?")
            params.append(payload.source_lang)
        if payload.translation_mode is not None:
            updates.append("translation_mode = ?")
            params.append(payload.translation_mode)
        if payload.master_prompt_file is not None:
            updates.append("master_prompt_file = ?")
            params.append(payload.master_prompt_file)
        if payload.hybrid_config is not None:
            updates.append("hybrid_config_json = ?")
            params.append(payload.hybrid_config.model_dump_json())

        parts_provided = any(
            v is not None
            for v in (payload.role_prompt, payload.task_prompt, payload.style_prompt)
        )
        if parts_provided:
            next_role = (
                payload.role_prompt.strip()
                if payload.role_prompt is not None
                else str(existing["role_prompt"] or "")
            )
            next_task = (
                payload.task_prompt.strip()
                if payload.task_prompt is not None
                else str(existing["task_prompt"] or "")
            )
            next_style = (
                payload.style_prompt.strip()
                if payload.style_prompt is not None
                else str(existing["style_prompt"] or "")
            )
            composed = compose_structured_prompt(next_role, next_task, next_style)
            updates.extend(
                [
                    "role_prompt = ?",
                    "task_prompt = ?",
                    "style_prompt = ?",
                    "system_prompt = ?",
                ]
            )
            params.extend([next_role, next_task, next_style, composed])
        elif payload.system_prompt is not None:
            r, t, s = split_legacy_prompt_to_parts(payload.system_prompt)
            updates.extend(
                [
                    "system_prompt = ?",
                    "role_prompt = ?",
                    "task_prompt = ?",
                    "style_prompt = ?",
                ]
            )
            params.extend([payload.system_prompt, r, t, s])

        if updates:
            params.append(series_id)
            conn.execute(
                f"UPDATE series SET {', '.join(updates)} WHERE id = ?", params
            )

        row = conn.execute(
            f"{_SERIES_SELECT_WITH_STATS} WHERE s.id = ?",
            (series_id,),
        ).fetchone()
    return _row_to_series(row)


@router.delete("/series/{series_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_series(series_id: int) -> None:
    with db_session() as conn:
        vol_rows = conn.execute(
            "SELECT id FROM volumes WHERE series_id = ?", (series_id,)
        ).fetchall()
        cur = conn.execute("DELETE FROM series WHERE id = ?", (series_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
    for vr in vol_rows:
        cleanup_volume_media(int(vr["id"]))


# ---------- Volumes ----------

@router.get("/series/{series_id}/volumes", response_model=list[VolumeResponse])
def list_volumes(series_id: int) -> list[VolumeResponse]:
    with db_session() as conn:
        series_row = conn.execute(
            "SELECT id FROM series WHERE id = ?", (series_id,)
        ).fetchone()
        if series_row is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
        rows = conn.execute(
            f"{_VOLUME_SELECT_WITH_STATS} WHERE v.series_id = ? ORDER BY v.volume_number ASC, v.id ASC",
            (series_id,),
        ).fetchall()
    return [_row_to_volume(row) for row in rows]


@router.post(
    "/series/{series_id}/volumes",
    response_model=VolumeResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_volume(series_id: int, payload: VolumeCreate) -> VolumeResponse:
    with db_session() as conn:
        series_row = conn.execute(
            "SELECT id FROM series WHERE id = ?", (series_id,)
        ).fetchone()
        if series_row is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
        effective_title = payload.title.strip() or f"Tập {payload.volume_number}"
        try:
            cur = conn.execute(
                """
                INSERT INTO volumes (
                    series_id, volume_number, title,
                    volume_summary, rtas_baseline, rtas_current_avg, status
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    series_id,
                    payload.volume_number,
                    effective_title,
                    payload.volume_summary,
                    payload.rtas_baseline,
                    payload.rtas_baseline,
                    payload.status,
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Tập số {payload.volume_number} đã tồn tại trong bộ truyện này.",
            )
        row = conn.execute(
            f"{_VOLUME_SELECT_WITH_STATS} WHERE v.id = ?", (cur.lastrowid,)
        ).fetchone()
    return _row_to_volume(row)


@router.get("/volumes/{volume_id}", response_model=VolumeResponse)
def get_volume(volume_id: int) -> VolumeResponse:
    with db_session() as conn:
        row = conn.execute(
            f"{_VOLUME_SELECT_WITH_STATS} WHERE v.id = ?", (volume_id,)
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
    return _row_to_volume(row)


@router.put("/volumes/{volume_id}", response_model=VolumeResponse)
def update_volume(volume_id: int, payload: VolumeUpdate) -> VolumeResponse:
    updates: list[str] = []
    params: list[Any] = []

    for field_name in (
        "volume_number",
        "title",
        "volume_summary",
        "rtas_baseline",
        "rtas_current_avg",
        "rtas_drift",
        "status",
    ):
        val = getattr(payload, field_name)
        if val is not None:
            updates.append(f"{field_name} = ?")
            params.append(val)

    with db_session() as conn:
        existing = conn.execute(
            "SELECT id, volume_number FROM volumes WHERE id = ?", (volume_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
        if payload.title is not None and not payload.title.strip():
            target_num = (
                payload.volume_number
                if payload.volume_number is not None
                else int(existing["volume_number"])
            )
            for i, col in enumerate(updates):
                if col == "title = ?":
                    params[i] = f"Tập {target_num}"
                    break
        if updates:
            params.append(volume_id)
            try:
                conn.execute(
                    f"UPDATE volumes SET {', '.join(updates)} WHERE id = ?", params
                )
            except sqlite3.IntegrityError:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Số tập bị trùng với một tập khác trong cùng bộ truyện.",
                )
        row = conn.execute(
            f"{_VOLUME_SELECT_WITH_STATS} WHERE v.id = ?", (volume_id,)
        ).fetchone()
    return _row_to_volume(row)


@router.delete("/volumes/{volume_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_volume(volume_id: int) -> None:
    with db_session() as conn:
        cur = conn.execute("DELETE FROM volumes WHERE id = ?", (volume_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
    cleanup_volume_media(volume_id)
