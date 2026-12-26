"""CRUD, extraction, Gemini batch translation, bulk operations, and TSV/CSV/XML I/O routes for Master Glossary."""

from __future__ import annotations

import json
import sqlite3
from typing import Any, Literal

from fastapi import APIRouter, File, Form, HTTPException, Query, Response, UploadFile, status

from app.core.database import db_session
from app.core.event_bus import event_bus
from app.core.gemini_pool import NoAvailableSlotsError
from app.core.job_manager import DuplicateJobError, background_job_manager
from app.models.schemas import (
    BackgroundJobResponse,
    FixHanVietRequest,
    GlossaryBulkDeleteRequest,
    GlossaryBulkStatusRequest,
    GlossaryBulkTypeRequest,
    GlossaryDuplicateMode,
    GlossaryExtractRequest,
    GlossaryExtractResponse,
    GlossaryImportPreviewResponse,
    GlossaryImportResponse,
    GlossaryListResponse,
    GlossarySortBy,
    GlossaryStatus,
    GlossaryTermCreate,
    GlossaryTermResponse,
    GlossaryTermUpdate,
    GlossaryTranslateRequest,
    GlossaryTranslateSelectedRequest,
    GlossaryUndoResponse,
    NlpDictRollbackRequest,
    NlpDictSaveRequest,
    NlpDictStateResponse,
    SortDir,
)
from app.services.glossary_service import (
    bulk_delete_glossary_terms_with_undo,
    bulk_update_glossary_status_with_undo,
    bulk_update_glossary_type_with_undo,
    export_glossary_tabular,
    extract_volume_glossary,
    fix_series_han_viet,
    import_glossary_tabular,
    list_glossary_terms,
    preview_glossary_tabular,
    render_glossary_xml,
    sanitize_han_viet_for_save,
    translate_new_glossary_terms,
    translate_selected_glossary_terms,
    undo_glossary_action_service,
)
from app.services.nlp_dict_service import (
    get_nlp_dict_state,
    rollback_nlp_dict_version,
    save_nlp_dict_version,
)
from app.services.languages import normalize_term_key

router = APIRouter(prefix="/api", tags=["glossary"])


@router.post(
    "/volumes/{volume_id}/glossary/extract",
    response_model=GlossaryExtractResponse,
)
def extract_glossary_for_volume(
    volume_id: int,
    payload: GlossaryExtractRequest | None = None,
) -> GlossaryExtractResponse:
    min_freq = payload.min_freq if payload else 1
    try:
        res = extract_volume_glossary(volume_id, min_freq=min_freq)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return GlossaryExtractResponse(**res)


def _resolve_series_title(series_id: int) -> str:
    with db_session() as conn:
        row = conn.execute("SELECT title FROM series WHERE id = ?", (series_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
        return str(row["title"])


@router.post(
    "/series/{series_id}/glossary/translate-new",
    response_model=BackgroundJobResponse,
)
def translate_new_terms(
    series_id: int,
    payload: GlossaryTranslateRequest | None = None,
    background: bool = Query(default=True),
) -> BackgroundJobResponse:
    req = payload or GlossaryTranslateRequest()
    series_title = _resolve_series_title(series_id)
    title = f"Dịch thuật ngữ mới · {series_title}"

    def _worker(progress_cb):
        res = translate_new_glossary_terms(
            series_id=series_id,
            volume_id=req.volume_id,
            batch_size=req.batch_size,
            max_rounds=req.max_rounds,
            model_override=req.model_override,
            thinking_level=req.thinking_level,
            progress_cb=progress_cb,
        )
        event_bus.publish("glossary_updated", {"series_id": series_id, "volume_id": req.volume_id})
        return res

    try:
        if background:
            job = background_job_manager.submit_background(
                job_type="glossary_translate",
                series_id=series_id,
                volume_id=req.volume_id,
                title=title,
                worker_fn=_worker,
                initial_message="Đang chuẩn bị danh sách thuật ngữ mới...",
            )
            return BackgroundJobResponse(**job)
        result = background_job_manager.run_sync_tracked(
            job_type="glossary_translate",
            series_id=series_id,
            volume_id=req.volume_id,
            title=title,
            worker_fn=_worker,
        )
        return BackgroundJobResponse(
            job_id="sync",
            job_type="glossary_translate",
            title=title,
            series_id=series_id,
            volume_id=req.volume_id,
            status="completed",
            progress_current=int(result.get("translated_count", 0)),
            progress_total=int(result.get("total_new_found", 0)),
            message="Hoàn tất.",
            started_at=0.0,
            finished_at=0.0,
            result=result,
        )
    except DuplicateJobError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi khi gọi Gemini dịch thuật ngữ: {exc}")


@router.post(
    "/series/{series_id}/glossary/translate-selected",
    response_model=BackgroundJobResponse,
)
def translate_selected_terms(
    series_id: int,
    payload: GlossaryTranslateSelectedRequest,
    background: bool = Query(default=True),
) -> BackgroundJobResponse:
    series_title = _resolve_series_title(series_id)
    vol_id = payload.filter.volume_id if (payload.apply_to_filter and payload.filter) else None
    title = f"Dịch lại thuật ngữ · {series_title}"

    def _worker(progress_cb):
        res = translate_selected_glossary_terms(
            series_id=series_id,
            term_ids=payload.term_ids,
            apply_to_filter=payload.apply_to_filter,
            filter_criteria=payload.filter.model_dump() if payload.filter else None,
            exclude_ids=payload.exclude_ids,
            batch_size=payload.batch_size,
            max_rounds=payload.max_rounds,
            model_override=payload.model_override,
            thinking_level=payload.thinking_level,
            progress_cb=progress_cb,
        )
        event_bus.publish("glossary_updated", {"series_id": series_id, "volume_id": vol_id})
        return res

    try:
        if background:
            job = background_job_manager.submit_background(
                job_type="glossary_translate_selected",
                series_id=series_id,
                volume_id=vol_id,
                title=title,
                worker_fn=_worker,
                initial_message="Đang chuẩn bị dịch lại các thuật ngữ đã chọn...",
            )
            return BackgroundJobResponse(**job)
        result = background_job_manager.run_sync_tracked(
            job_type="glossary_translate_selected",
            series_id=series_id,
            volume_id=vol_id,
            title=title,
            worker_fn=_worker,
        )
        return BackgroundJobResponse(
            job_id="sync",
            job_type="glossary_translate_selected",
            title=title,
            series_id=series_id,
            volume_id=vol_id,
            status="completed",
            progress_current=int(result.get("translated_count", 0)),
            progress_total=int(result.get("total_new_found", 0)),
            message="Hoàn tất.",
            started_at=0.0,
            finished_at=0.0,
            result=result,
        )
    except DuplicateJobError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi khi gọi Gemini dịch lại thuật ngữ: {exc}")


@router.post(
    "/series/{series_id}/glossary/fix-han-viet",
    response_model=BackgroundJobResponse,
)
def fix_glossary_han_viet(
    series_id: int,
    payload: FixHanVietRequest | None = None,
    background: bool = Query(default=True),
) -> BackgroundJobResponse:
    req = payload or FixHanVietRequest()
    series_title = _resolve_series_title(series_id)
    title = f"Chuẩn hóa Hán-Việt · {series_title}"

    def _worker(progress_cb):
        res = fix_series_han_viet(
            series_id=series_id,
            model_override=req.model_override,
            thinking_level=req.thinking_level,
            progress_cb=progress_cb,
        )
        event_bus.publish("glossary_updated", {"series_id": series_id})
        return res

    try:
        if background:
            job = background_job_manager.submit_background(
                job_type="glossary_fix_han_viet",
                series_id=series_id,
                volume_id=None,
                title=title,
                worker_fn=_worker,
                initial_message="Đang quét cột Hán-Việt toàn bộ truyện...",
            )
            return BackgroundJobResponse(**job)
        result = background_job_manager.run_sync_tracked(
            job_type="glossary_fix_han_viet",
            series_id=series_id,
            volume_id=None,
            title=title,
            worker_fn=_worker,
        )
        return BackgroundJobResponse(
            job_id="sync",
            job_type="glossary_fix_han_viet",
            title=title,
            series_id=series_id,
            volume_id=None,
            status="completed",
            progress_current=int(result.get("total_scanned", 0)),
            progress_total=int(result.get("total_scanned", 0)),
            message="Hoàn tất.",
            started_at=0.0,
            finished_at=0.0,
            result=result,
        )
    except DuplicateJobError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi khi chuẩn hóa cột Hán-Việt: {exc}")


@router.get("/series/{series_id}/glossary", response_model=GlossaryListResponse)
def get_series_glossary(
    series_id: int,
    volume_id: int | None = Query(default=None),
    status_filter: GlossaryStatus | None = Query(default=None, alias="status"),
    term_type: str | None = Query(default=None),
    min_freq: int | None = Query(default=None, ge=1),
    max_freq: int | None = Query(default=None, ge=1),
    missing_vi: bool = Query(default=False),
    missing_han_viet: bool = Query(default=False),
    first_seen_vol: int | None = Query(default=None, ge=0),
    search: str | None = Query(default=None),
    sort_by: GlossarySortBy = Query(default="freq"),
    sort_dir: SortDir = Query(default="desc"),
    limit: int = Query(default=100, ge=0, le=100000),
    offset: int = Query(default=0, ge=0),
) -> GlossaryListResponse:
    try:
        data = list_glossary_terms(
            series_id,
            volume_id=volume_id,
            status_filter=status_filter,
            term_type=term_type,
            min_freq=min_freq,
            max_freq=max_freq,
            missing_vi=missing_vi,
            missing_han_viet=missing_han_viet,
            first_seen_vol=first_seen_vol,
            search=search,
            sort_by=sort_by,
            sort_dir=sort_dir,
            limit=limit,
            offset=offset,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return GlossaryListResponse(**data)


@router.post(
    "/series/{series_id}/glossary",
    response_model=GlossaryTermResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_glossary_term(
    series_id: int, payload: GlossaryTermCreate
) -> GlossaryTermResponse:
    norm = normalize_term_key(payload.source_term)
    if not norm:
        raise HTTPException(status_code=422, detail="Thuật ngữ gốc không được để trống.")

    with db_session() as conn:
        if conn.execute("SELECT id FROM series WHERE id = ?", (series_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
        try:
            cur = conn.execute(
                """
                INSERT INTO glossary_terms (
                    series_id, source_term, normalized_key,
                    vi_term, reading, han_viet, english_meaning,
                    term_type, status, first_seen_vol, total_freq
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    series_id,
                    payload.source_term,
                    norm,
                    payload.vi_term,
                    payload.reading,
                    sanitize_han_viet_for_save(payload.han_viet),
                    payload.english_meaning,
                    payload.term_type,
                    payload.status,
                    payload.first_seen_vol,
                    payload.total_freq,
                ),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Thuật ngữ '{payload.source_term}' đã tồn tại trong Master Glossary.",
            )
        row = conn.execute(
            "SELECT *, NULL AS volume_freq FROM glossary_terms WHERE id = ?",
            (cur.lastrowid,),
        ).fetchone()
    return GlossaryTermResponse(**dict(row))


@router.patch("/glossary/{term_id}", response_model=GlossaryTermResponse)
def update_glossary_term(
    term_id: int, payload: GlossaryTermUpdate
) -> GlossaryTermResponse:
    updates: list[str] = []
    params: list[Any] = []
    for field_name in (
        "vi_term",
        "reading",
        "han_viet",
        "english_meaning",
        "term_type",
        "status",
    ):
        val = getattr(payload, field_name)
        if val is not None:
            if field_name == "han_viet":
                val = sanitize_han_viet_for_save(val)
            updates.append(f"{field_name} = ?")
            params.append(val)

    with db_session() as conn:
        existing = conn.execute(
            "SELECT id, series_id, source_term, normalized_key FROM glossary_terms WHERE id = ?",
            (term_id,),
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy thuật ngữ.")
        if updates:
            params.append(term_id)
            conn.execute(
                f"UPDATE glossary_terms SET {', '.join(updates)} WHERE id = ?",
                params,
            )
        if payload.sync_character and payload.vi_term is not None and payload.vi_term.strip():
            new_vi = payload.vi_term.strip()
            src_norm = normalize_term_key(str(existing["source_term"] or "")).lower()
            char_rows = conn.execute(
                "SELECT id, canonical_name FROM characters WHERE series_id = ?",
                (int(existing["series_id"]),),
            ).fetchall()
            for cr in char_rows:
                if normalize_term_key(str(cr["canonical_name"] or "")).lower() == src_norm:
                    conn.execute(
                        "UPDATE characters SET display_name = ? WHERE id = ?",
                        (new_vi, int(cr["id"])),
                    )
        row = conn.execute(
            "SELECT *, NULL AS volume_freq FROM glossary_terms WHERE id = ?",
            (term_id,),
        ).fetchone()
    return GlossaryTermResponse(**dict(row))


@router.delete("/glossary/{term_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_glossary_term(term_id: int) -> None:
    with db_session() as conn:
        cur = conn.execute("DELETE FROM glossary_terms WHERE id = ?", (term_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Không tìm thấy thuật ngữ.")


@router.post("/glossary/bulk-status", response_model=dict[str, Any])
def bulk_update_glossary_status(payload: GlossaryBulkStatusRequest) -> dict[str, Any]:
    try:
        updated, undo_token = bulk_update_glossary_status_with_undo(
            payload.status,
            series_id=payload.series_id,
            term_ids=payload.term_ids,
            apply_to_filter=payload.apply_to_filter,
            filter_criteria=payload.filter.model_dump() if payload.filter else None,
            exclude_ids=payload.exclude_ids,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"updated": updated, "undo_token": undo_token}


@router.post("/glossary/bulk-type", response_model=dict[str, Any])
def bulk_update_glossary_type(payload: GlossaryBulkTypeRequest) -> dict[str, Any]:
    try:
        updated, undo_token = bulk_update_glossary_type_with_undo(
            payload.term_type,
            series_id=payload.series_id,
            term_ids=payload.term_ids,
            apply_to_filter=payload.apply_to_filter,
            filter_criteria=payload.filter.model_dump() if payload.filter else None,
            exclude_ids=payload.exclude_ids,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"updated": updated, "undo_token": undo_token}


@router.post("/glossary/bulk-delete", response_model=dict[str, Any])
def bulk_delete_glossary_terms(payload: GlossaryBulkDeleteRequest) -> dict[str, Any]:
    try:
        deleted, undo_token = bulk_delete_glossary_terms_with_undo(
            series_id=payload.series_id,
            term_ids=payload.term_ids,
            apply_to_filter=payload.apply_to_filter,
            filter_criteria=payload.filter.model_dump() if payload.filter else None,
            exclude_ids=payload.exclude_ids,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"deleted": deleted, "undo_token": undo_token}


@router.post("/glossary/undo/{undo_token}", response_model=GlossaryUndoResponse)
def undo_glossary_action(undo_token: str) -> GlossaryUndoResponse:
    try:
        res = undo_glossary_action_service(undo_token)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return GlossaryUndoResponse(**res)


@router.get("/nlp-dict", response_model=NlpDictStateResponse)
def get_nlp_dict(
    lang: str = Query(default="ko"),
    series_id: int | None = Query(default=None),
) -> NlpDictStateResponse:
    try:
        data = get_nlp_dict_state(lang, series_id=series_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return NlpDictStateResponse(**data)


@router.put("/nlp-dict", response_model=NlpDictStateResponse)
def save_nlp_dict(payload: NlpDictSaveRequest) -> NlpDictStateResponse:
    try:
        data = save_nlp_dict_version(
            payload.lang,
            payload.custom_heads,
            payload.custom_stopwords,
            series_id=payload.series_id,
            note=payload.note,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return NlpDictStateResponse(**data)


@router.post("/nlp-dict/rollback", response_model=NlpDictStateResponse)
def rollback_nlp_dict(payload: NlpDictRollbackRequest) -> NlpDictStateResponse:
    try:
        data = rollback_nlp_dict_version(
            payload.lang,
            series_id=payload.series_id,
            version_id=payload.version_id,
            to_default=payload.to_default,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return NlpDictStateResponse(**data)


@router.post(
    "/series/{series_id}/glossary/import-preview",
    response_model=GlossaryImportPreviewResponse,
)
async def preview_glossary_import_file(
    series_id: int,
    file: UploadFile = File(...),
) -> GlossaryImportPreviewResponse:
    with db_session() as conn:
        if conn.execute("SELECT id FROM series WHERE id = ?", (series_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy bộ truyện.")
    if not file.filename:
        raise HTTPException(status_code=400, detail="Thiếu tên tệp TSV/CSV.")
    raw = await file.read()
    try:
        data = preview_glossary_tabular(file.filename, raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return GlossaryImportPreviewResponse(**data)


@router.post(
    "/series/{series_id}/glossary/import",
    response_model=GlossaryImportResponse,
)
async def import_glossary_file(
    series_id: int,
    file: UploadFile = File(...),
    default_status: Literal["keep", "new", "translated", "approved", "ignored"] = Form(default="approved"),
    duplicate_mode: GlossaryDuplicateMode = Form(default="update_unapproved"),
    default_first_seen_vol: int = Form(default=0),
    force_default_status: bool = Form(default=True),
    preserve_file_status: bool = Form(default=False),
    column_mapping_json: str | None = Form(default=None),
    has_header: bool | None = Form(default=None),
) -> GlossaryImportResponse:
    if not file.filename:
        raise HTTPException(status_code=400, detail="Thiếu tên tệp TSV/CSV.")
    raw = await file.read()
    parsed_mapping: dict[str, int | None] | None = None
    if column_mapping_json and column_mapping_json.strip():
        try:
            loaded = json.loads(column_mapping_json)
            if not isinstance(loaded, dict):
                raise ValueError("column_mapping_json phải là JSON object.")
            parsed_mapping = {
                str(k): (int(v) if v is not None and str(v).strip() != "" else None)
                for k, v in loaded.items()
            }
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=400, detail=f"Ánh xạ cột không hợp lệ: {exc}")
    effective_preserve = bool(preserve_file_status) or default_status == "keep"
    effective_force = False if effective_preserve else True
    try:
        res = import_glossary_tabular(
            series_id,
            file.filename,
            raw,
            default_status=default_status,
            duplicate_mode=duplicate_mode,
            default_first_seen_vol=default_first_seen_vol,
            force_default_status=effective_force,
            preserve_file_status=effective_preserve,
            column_mapping=parsed_mapping,
            has_header=has_header,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return GlossaryImportResponse(**res)


@router.get("/series/{series_id}/glossary/export")
def export_glossary_file(
    series_id: int,
    fmt: Literal["tsv", "csv"] = Query(default="tsv", alias="format"),
    volume_id: int | None = Query(default=None),
    status_filter: GlossaryStatus | None = Query(default=None, alias="status"),
    term_type: str | None = Query(default=None),
    min_freq: int | None = Query(default=None, ge=1),
    max_freq: int | None = Query(default=None, ge=1),
    missing_vi: bool = Query(default=False),
    missing_han_viet: bool = Query(default=False),
    first_seen_vol: int | None = Query(default=None, ge=0),
    search: str | None = Query(default=None),
) -> Response:
    try:
        content, media_type = export_glossary_tabular(
            series_id,
            fmt=fmt,
            volume_id=volume_id,
            status_filter=status_filter,
            term_type=term_type,
            min_freq=min_freq,
            max_freq=max_freq,
            missing_vi=missing_vi,
            missing_han_viet=missing_han_viet,
            first_seen_vol=first_seen_vol,
            search=search,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))

    ext = "tsv" if fmt == "tsv" else "csv"
    scope = f"vol{volume_id}" if volume_id else "all"
    filename = f"glossary_series{series_id}_{scope}.{ext}"
    return Response(
        content=content.encode("utf-8"),
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/series/{series_id}/glossary/xml")
def export_glossary_xml(
    series_id: int,
    volume_id: int | None = Query(default=None),
) -> Response:
    try:
        xml_str = render_glossary_xml(series_id, volume_id=volume_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return Response(content=xml_str.encode("utf-8"), media_type="application/xml; charset=utf-8")
