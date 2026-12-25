"""CRUD API routes for Prompt Presets with 3-part Role / Task / Style support."""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, HTTPException, Query, status

from app.core.database import (
    compose_structured_prompt,
    db_session,
    seed_default_presets,
    split_legacy_prompt_to_parts,
)
from app.core.gemini_pool import NoAvailableSlotsError
from app.core.job_manager import DuplicateJobError, background_job_manager
from app.models.schemas import (
    BackgroundJobResponse,
    PresetSourceLang,
    PromptPresetCreate,
    PromptPresetResponse,
    PromptPresetUpdate,
    PromptSuggestRequest,
    PromptSuggestResponse,
    TranslationMode,
)
from app.services.translator_service import suggest_prompt_from_sample

router = APIRouter(prefix="/api/presets", tags=["prompt presets"])


def _row_to_preset(row: sqlite3.Row) -> PromptPresetResponse:
    keys = row.keys()
    content = str(row["content"] or "")
    description = str(row["description"] or "") if "description" in keys else ""
    role_p = str(row["role_prompt"] or "") if "role_prompt" in keys else ""
    task_p = str(row["task_prompt"] or "") if "task_prompt" in keys else ""
    style_p = str(row["style_prompt"] or "") if "style_prompt" in keys else ""
    if not (role_p or task_p or style_p) and content.strip():
        role_p, task_p, style_p = split_legacy_prompt_to_parts(content)
    return PromptPresetResponse(
        id=row["id"],
        name=row["name"],
        source_lang=row["source_lang"],
        mode=row["mode"],
        description=description,
        content=content,
        role_prompt=role_p,
        task_prompt=task_p,
        style_prompt=style_p,
    )


@router.get("", response_model=list[PromptPresetResponse])
def list_presets(
    source_lang: PresetSourceLang | None = Query(default=None),
    mode: TranslationMode | None = Query(default=None),
) -> list[PromptPresetResponse]:
    clauses: list[str] = []
    params: list[Any] = []
    if source_lang is not None:
        clauses.append("(source_lang = ? OR source_lang = 'any')")
        params.append(source_lang)
    if mode is not None:
        clauses.append("mode = ?")
        params.append(mode)

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    with db_session() as conn:
        rows = conn.execute(
            f"SELECT * FROM prompt_presets {where_sql} ORDER BY id ASC",
            params,
        ).fetchall()
    return [_row_to_preset(row) for row in rows]


@router.post("", response_model=PromptPresetResponse, status_code=status.HTTP_201_CREATED)
def create_preset(payload: PromptPresetCreate) -> PromptPresetResponse:
    role_p = payload.role_prompt.strip()
    task_p = payload.task_prompt.strip()
    style_p = payload.style_prompt.strip()
    effective_content = compose_structured_prompt(
        role_p, task_p, style_p, fallback=payload.content
    )
    if not effective_content:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Cần nhập ít nhất một phần Vai trò, Nhiệm vụ, Văn phong hoặc nội dung lệnh dịch.",
        )
    if not (role_p or task_p or style_p):
        role_p, task_p, style_p = split_legacy_prompt_to_parts(effective_content)

    with db_session() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO prompt_presets (
                    name, source_lang, mode, description, content, role_prompt, task_prompt, style_prompt
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.name,
                    payload.source_lang,
                    payload.mode,
                    payload.description.strip(),
                    effective_content,
                    role_p,
                    task_p,
                    style_p,
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Prompt mẫu '{payload.name}' đã tồn tại.",
            )
        row = conn.execute(
            "SELECT * FROM prompt_presets WHERE id = ?", (cur.lastrowid,)
        ).fetchone()
    return _row_to_preset(row)


@router.put("/{preset_id}", response_model=PromptPresetResponse)
def update_preset(preset_id: int, payload: PromptPresetUpdate) -> PromptPresetResponse:
    with db_session() as conn:
        existing = conn.execute(
            "SELECT * FROM prompt_presets WHERE id = ?", (preset_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy Prompt mẫu.")

        updates: list[str] = []
        params: list[Any] = []
        for field_name in ("name", "source_lang", "mode"):
            val = getattr(payload, field_name)
            if val is not None:
                updates.append(f"{field_name} = ?")
                params.append(val)
        if payload.description is not None:
            updates.append("description = ?")
            params.append(payload.description.strip())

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
            if not composed:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Nội dung mẫu lệnh dịch không được để trống.",
                )
            updates.extend(
                [
                    "role_prompt = ?",
                    "task_prompt = ?",
                    "style_prompt = ?",
                    "content = ?",
                ]
            )
            params.extend([next_role, next_task, next_style, composed])
        elif payload.content is not None:
            cleaned = payload.content.strip()
            if not cleaned:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Nội dung mẫu lệnh dịch không được để trống.",
                )
            r, t, s = split_legacy_prompt_to_parts(cleaned)
            updates.extend(
                [
                    "content = ?",
                    "role_prompt = ?",
                    "task_prompt = ?",
                    "style_prompt = ?",
                ]
            )
            params.extend([cleaned, r, t, s])

        if updates:
            params.append(preset_id)
            try:
                conn.execute(
                    f"UPDATE prompt_presets SET {', '.join(updates)} WHERE id = ?",
                    params,
                )
            except sqlite3.IntegrityError:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Tên mẫu lệnh dịch đã tồn tại.",
                )
        row = conn.execute(
            "SELECT * FROM prompt_presets WHERE id = ?", (preset_id,)
        ).fetchone()
    return _row_to_preset(row)


@router.delete("/{preset_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_preset(preset_id: int) -> None:
    with db_session() as conn:
        cur = conn.execute("DELETE FROM prompt_presets WHERE id = ?", (preset_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy mẫu lệnh dịch.")


@router.post("/seed-defaults", response_model=dict[str, Any])
def restore_default_presets() -> dict[str, Any]:
    with db_session() as conn:
        inserted = seed_default_presets(conn)
        rows = conn.execute("SELECT * FROM prompt_presets ORDER BY id ASC").fetchall()
    return {
        "inserted": inserted,
        "presets": [_row_to_preset(row).model_dump() for row in rows],
    }


@router.post("/suggest", response_model=PromptSuggestResponse | BackgroundJobResponse)
def suggest_prompt_preset(
    payload: PromptSuggestRequest,
    background: bool = Query(default=False),
) -> PromptSuggestResponse | BackgroundJobResponse:
    """Analyze 1–2 smartly picked chapter snippets (or pasted text) and return Role/Task/Style prompt suggestions."""
    if background:
        series_id: int | None = None
        label = "Đoạn mẫu"
        if payload.volume_id is not None:
            with db_session() as conn:
                vrow = conn.execute(
                    """
                    SELECT v.series_id, v.volume_number, s.title AS series_title
                    FROM volumes v JOIN series s ON s.id = v.series_id
                    WHERE v.id = ?
                    """,
                    (payload.volume_id,),
                ).fetchone()
                if vrow is None:
                    raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
                series_id = int(vrow["series_id"])
                label = f"{vrow['series_title']} · Tập {vrow['volume_number']}"
        title = f"Gợi ý Prompt · {label}"

        def _worker(progress_cb):
            progress_cb(0, 1, "Đang chọn chương mẫu và gửi AI phân tích văn phong...")
            res = suggest_prompt_from_sample(
                volume_id=payload.volume_id,
                sample_text=payload.sample_text,
                source_lang=payload.source_lang,
                genre_hint=payload.genre_hint,
                model_override=payload.model_override,
                thinking_level=payload.thinking_level,
                provider_override=payload.provider_override,
            )
            progress_cb(1, 1, f"Đã tạo gợi ý Prompt “{res.get('suggested_name', '')}”.")
            return res

        try:
            job = background_job_manager.submit_background(
                job_type="prompt_suggest",
                series_id=series_id,
                volume_id=payload.volume_id,
                title=title,
                worker_fn=_worker,
                initial_total=1,
                initial_message="Đang phân tích chương mẫu để gợi ý Prompt...",
            )
            return BackgroundJobResponse(**job)
        except DuplicateJobError as exc:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))

    try:
        res = suggest_prompt_from_sample(
            volume_id=payload.volume_id,
            sample_text=payload.sample_text,
            source_lang=payload.source_lang,
            genre_hint=payload.genre_hint,
            model_override=payload.model_override,
            thinking_level=payload.thinking_level,
            provider_override=payload.provider_override,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Không thể gợi ý Prompt từ AI: {exc}")
    return PromptSuggestResponse(**res)
