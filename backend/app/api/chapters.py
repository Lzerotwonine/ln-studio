"""API routes for importing EPUB/TXT/DOCX books and full Chapter Manager CRUD (paste, rename, delete, merge, split)."""

from __future__ import annotations

from fastapi import APIRouter, File, Form, HTTPException, UploadFile, status

from app.core.database import db_session
from app.models.schemas import (
    ChapterCreateRequest,
    ChapterDetailResponse,
    ChapterMergeResponse,
    ChapterSplitRequest,
    ChapterSplitResponse,
    ChapterSummaryResponse,
    ChapterUpdateRequest,
    DocxTranslationCommitRequest,
    DocxTranslationCommitResponse,
    DocxTranslationPreviewResponse,
    TranslateTitlesRequest,
    TranslateTitlesResponse,
    VolumeImportResponse,
)
from app.services.docx_import_service import (
    commit_docx_translations,
    preview_docx_translation_import,
)
from app.services.epub_service import (
    SplitMode,
    create_manual_chapter,
    delete_single_chapter,
    import_book_to_volume,
    list_volume_chapters,
    merge_chapter_with_next,
    split_chapter_at_offset,
    update_chapter_metadata,
)

router = APIRouter(prefix="/api", tags=["chapters & import"])


@router.post(
    "/volumes/{volume_id}/import",
    response_model=VolumeImportResponse,
    status_code=status.HTTP_201_CREATED,
)
async def import_volume_book(
    volume_id: int,
    file: UploadFile = File(...),
    split_mode: SplitMode = Form(default="epub_chapters"),
    keep_furigana: bool = Form(default=True),
    chunk_min: int = Form(default=4000),
    chunk_max: int = Form(default=5000),
    replace_existing: bool = Form(default=True),
    auto_split_long: bool = Form(default=True),
    long_chapter_threshold: int = Form(default=5000),
) -> VolumeImportResponse:
    if not file.filename:
        raise HTTPException(status_code=400, detail="Thiếu tên tệp tải lên.")

    file_bytes = await file.read()
    if not file_bytes:
        raise HTTPException(status_code=400, detail="Tệp tải lên bị rỗng.")

    try:
        result = import_book_to_volume(
            volume_id=volume_id,
            filename=file.filename,
            file_bytes=file_bytes,
            split_mode=split_mode,
            keep_furigana=keep_furigana,
            chunk_min=chunk_min,
            chunk_max=chunk_max,
            replace_existing=replace_existing,
            auto_split_long=auto_split_long,
            long_chapter_threshold=long_chapter_threshold,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return VolumeImportResponse(**result)


@router.get("/volumes/{volume_id}/chapters", response_model=list[ChapterSummaryResponse])
def get_volume_chapters(volume_id: int) -> list[ChapterSummaryResponse]:
    try:
        rows = list_volume_chapters(volume_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return [ChapterSummaryResponse(**row) for row in rows]


@router.post(
    "/volumes/{volume_id}/chapters",
    response_model=ChapterSummaryResponse,
    status_code=status.HTTP_201_CREATED,
)
def add_manual_chapter(
    volume_id: int, payload: ChapterCreateRequest
) -> ChapterSummaryResponse:
    try:
        item = create_manual_chapter(
            volume_id,
            title=payload.title,
            raw_text=payload.raw_text,
            insert_after_index=payload.insert_after_index,
            include_in_toc=payload.include_in_toc,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return ChapterSummaryResponse(**item)


@router.get("/chapters/{chapter_id}", response_model=ChapterDetailResponse)
def get_chapter_detail(chapter_id: int) -> ChapterDetailResponse:
    with db_session() as conn:
        row = conn.execute(
            """
            SELECT id, volume_id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc,
                   raw_text, COALESCE(source_html, '') AS source_html,
                   translated_text, status, updated_at
            FROM chapters
            WHERE id = ?
            """,
            (chapter_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy chương.")
    data = dict(row)
    data["is_continuation"] = bool(data["is_continuation"])
    data["include_in_toc"] = bool(data["include_in_toc"])
    return ChapterDetailResponse(**data)


@router.patch("/chapters/{chapter_id}", response_model=ChapterSummaryResponse)
def patch_chapter(
    chapter_id: int, payload: ChapterUpdateRequest
) -> ChapterSummaryResponse:
    try:
        item = update_chapter_metadata(
            chapter_id,
            title=payload.title,
            translated_title=payload.translated_title,
            is_continuation=payload.is_continuation,
            include_in_toc=payload.include_in_toc,
            raw_text=payload.raw_text,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return ChapterSummaryResponse(**item)


@router.delete("/chapters/{chapter_id}", response_model=dict[str, int])
def remove_single_chapter(chapter_id: int) -> dict[str, int]:
    try:
        return delete_single_chapter(chapter_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.post("/chapters/{chapter_id}/merge-next", response_model=ChapterMergeResponse)
def merge_chapter_next(chapter_id: int) -> ChapterMergeResponse:
    try:
        res = merge_chapter_with_next(chapter_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return ChapterMergeResponse(**res)


@router.post("/chapters/{chapter_id}/split", response_model=ChapterSplitResponse)
def split_chapter(
    chapter_id: int, payload: ChapterSplitRequest
) -> ChapterSplitResponse:
    try:
        res = split_chapter_at_offset(
            chapter_id,
            payload.split_offset,
            second_title=payload.second_title,
            translated_split_offset=payload.translated_split_offset,
            mark_continuation=payload.mark_continuation,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return ChapterSplitResponse(**res)


@router.post(
    "/volumes/{volume_id}/translate-titles",
    response_model=TranslateTitlesResponse,
)
def translate_volume_titles_endpoint(
    volume_id: int,
    payload: TranslateTitlesRequest | None = None,
) -> TranslateTitlesResponse:
    from app.services.translator_service import translate_volume_chapter_titles

    req = payload or TranslateTitlesRequest()
    try:
        res = translate_volume_chapter_titles(
            volume_id,
            overwrite=req.overwrite,
            model_override=req.model_override,
            thinking_level=req.thinking_level,
            provider_override=req.provider_override,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    return TranslateTitlesResponse(**res)


@router.post(
    "/volumes/{volume_id}/import-translations/preview",
    response_model=DocxTranslationPreviewResponse,
)
async def preview_volume_docx_translations(
    volume_id: int,
    file: UploadFile = File(...),
    keep_preamble: bool = Form(default=True),
) -> DocxTranslationPreviewResponse:
    if not file.filename or not file.filename.lower().endswith((".docx", ".epub", ".txt")):
        raise HTTPException(
            status_code=400,
            detail="Chỉ hỗ trợ tệp bản dịch định dạng .docx, .epub hoặc .txt.",
        )
    file_bytes = await file.read()
    if not file_bytes:
        raise HTTPException(status_code=400, detail="Tệp bản dịch tải lên bị rỗng.")
    try:
        res = preview_docx_translation_import(
            volume_id,
            file.filename,
            file_bytes,
            keep_preamble=keep_preamble,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return DocxTranslationPreviewResponse(**res)


@router.post(
    "/volumes/{volume_id}/import-translations/commit",
    response_model=DocxTranslationCommitResponse,
)
def commit_volume_docx_translations(
    volume_id: int,
    payload: DocxTranslationCommitRequest,
) -> DocxTranslationCommitResponse:
    try:
        res = commit_docx_translations(
            volume_id,
            [item.model_dump() for item in payload.items],
            prepend_title_to_body=payload.prepend_title_to_body,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return DocxTranslationCommitResponse(**res)


@router.delete("/volumes/{volume_id}/chapters", status_code=status.HTTP_204_NO_CONTENT)
def clear_volume_chapters(volume_id: int) -> None:
    with db_session() as conn:
        vol = conn.execute("SELECT id FROM volumes WHERE id = ?", (volume_id,)).fetchone()
        if vol is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy tập truyện.")
        conn.execute("DELETE FROM chapters WHERE volume_id = ?", (volume_id,))
