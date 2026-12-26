"""API routes for side-by-side Proofreading, Find & Replace, Selection Retranslation, and DOCX/EPUB Export."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Response

from app.core.event_bus import event_bus
from app.core.gemini_pool import NoAvailableSlotsError
from app.models.schemas import (
    ChapterProofreadResponse,
    FindReplaceRequest,
    FindReplaceResponse,
    QuoteTransformRequest,
    QuoteTransformResponse,
    ReplaceHistoryListResponse,
    ReplaceUndoResponse,
    RetranslateSelectionRequest,
    RetranslateSelectionResponse,
    SaveTranslationRequest,
    SaveTranslationResponse,
    VolumeSearchChapterGroup,
    VolumeSearchRequest,
    VolumeSearchResponse,
)
from app.services.export_service import (
    TranslationConflictError,
    export_volume_docx,
    export_volume_epub,
    find_replace_volume,
    get_chapter_proofread_data,
    list_replace_history,
    retranslate_selection,
    save_chapter_translation,
    search_single_chapter,
    search_volume_chapters,
    transform_quotes_bulk,
    undo_replace_history,
)

router = APIRouter(prefix="/api", tags=["proofread & export"])


@router.get(
    "/chapters/{chapter_id}/proofread",
    response_model=ChapterProofreadResponse,
)
def get_proofread_chapter(
    chapter_id: int,
    include_unapproved: bool = Query(default=False),
) -> ChapterProofreadResponse:
    try:
        data = get_chapter_proofread_data(
            chapter_id, include_unapproved=include_unapproved
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return ChapterProofreadResponse(**data)


@router.patch(
    "/chapters/{chapter_id}/translation",
    response_model=SaveTranslationResponse,
)
def patch_chapter_translation(
    chapter_id: int, payload: SaveTranslationRequest
) -> SaveTranslationResponse:
    try:
        res = save_chapter_translation(
            chapter_id,
            payload.translated_text,
            translated_title=payload.translated_title,
            expected_updated_at=payload.expected_updated_at,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except TranslationConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "TRANSLATION_CONFLICT",
                "message": str(exc),
                "server_updated_at": exc.server_updated_at,
                "server_text": exc.server_text,
            },
        )
    return SaveTranslationResponse(**res)


@router.post(
    "/volumes/{volume_id}/search",
    response_model=VolumeSearchResponse,
)
def volume_search(
    volume_id: int, payload: VolumeSearchRequest
) -> VolumeSearchResponse:
    try:
        res = search_volume_chapters(
            volume_id,
            payload.query,
            scope=payload.scope,
            use_regex=payload.use_regex,
            case_sensitive=payload.case_sensitive,
            whole_word=payload.whole_word,
            max_matches_per_chapter=payload.max_matches_per_chapter,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return VolumeSearchResponse(**res)


@router.post(
    "/chapters/{chapter_id}/search",
    response_model=VolumeSearchChapterGroup,
)
def chapter_search(
    chapter_id: int, payload: VolumeSearchRequest
) -> VolumeSearchChapterGroup:
    try:
        res = search_single_chapter(
            chapter_id,
            payload.query,
            scope=payload.scope,
            use_regex=payload.use_regex,
            case_sensitive=payload.case_sensitive,
            whole_word=payload.whole_word,
            max_matches_per_chapter=payload.max_matches_per_chapter,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return VolumeSearchChapterGroup(**res)


@router.post(
    "/volumes/{volume_id}/find-replace",
    response_model=FindReplaceResponse,
)
def volume_find_replace(
    volume_id: int, payload: FindReplaceRequest
) -> FindReplaceResponse:
    try:
        res = find_replace_volume(
            volume_id,
            payload.find_text,
            payload.replace_text,
            scope=payload.scope,
            use_regex=payload.use_regex,
            case_sensitive=payload.case_sensitive,
            whole_word=payload.whole_word,
            preserve_case=payload.preserve_case,
            dry_run=payload.dry_run,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return FindReplaceResponse(**res)


@router.get(
    "/volumes/{volume_id}/replace-history",
    response_model=ReplaceHistoryListResponse,
)
def get_volume_replace_history(volume_id: int) -> ReplaceHistoryListResponse:
    try:
        res = list_replace_history(volume_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return ReplaceHistoryListResponse(**res)


@router.post(
    "/volumes/{volume_id}/replace-history/{history_id}/undo",
    response_model=ReplaceUndoResponse,
)
def undo_volume_replace(
    volume_id: int, history_id: int
) -> ReplaceUndoResponse:
    try:
        res = undo_replace_history(volume_id, history_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return ReplaceUndoResponse(**res)


@router.post(
    "/proofread/transform-quotes",
    response_model=QuoteTransformResponse,
)
def bulk_transform_quotes(payload: QuoteTransformRequest) -> QuoteTransformResponse:
    try:
        res = transform_quotes_bulk(
            payload.scope,
            payload.kind,
            volume_id=payload.volume_id,
            series_id=payload.series_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if res.get("chapters_affected", 0) > 0:
        event_bus.publish(
            "quotes_transformed",
            {"scope": payload.scope, "volume_id": payload.volume_id, "series_id": payload.series_id},
        )
    return QuoteTransformResponse(**res)


@router.post(
    "/chapters/{chapter_id}/retranslate-selection",
    response_model=RetranslateSelectionResponse,
)
def retranslate_chapter_selection(
    chapter_id: int, payload: RetranslateSelectionRequest
) -> RetranslateSelectionResponse:
    try:
        res = retranslate_selection(
            chapter_id,
            payload.selected_text,
            source_side=payload.source_side,
            instruction=payload.instruction,
            temperature=payload.temperature,
            model_override=payload.model_override,
            thinking_level=payload.thinking_level,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except NoAvailableSlotsError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Lỗi khi dịch lại đoạn bôi đen: {exc}")
    return RetranslateSelectionResponse(**res)


@router.get("/volumes/{volume_id}/export/docx")
def download_volume_docx(
    volume_id: int,
    font: Literal["Times New Roman", "Cambria"] = Query(default="Times New Roman"),
) -> Response:
    try:
        filename, content = export_volume_docx(volume_id, font_name=font)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return Response(
        content=content,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/volumes/{volume_id}/export/epub")
def download_volume_epub(volume_id: int) -> Response:
    try:
        filename, content = export_volume_epub(volume_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return Response(
        content=content,
        media_type="application/epub+zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
