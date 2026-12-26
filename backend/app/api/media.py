"""Media serving and Volume Image Shelf CRUD routes."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile, status
from fastapi.responses import FileResponse

from app.models.schemas import (
    ImageSide,
    VolumeImageDeleteResponse,
    VolumeImageItem,
    VolumeImageListResponse,
    VolumeImageUpdateRequest,
    VolumeMediaItem,
)
from app.services.epub_service import get_volume_media_dir, list_volume_media
from app.services.media_service import (
    delete_volume_image,
    list_volume_images,
    update_volume_image,
    upload_volume_image,
)

router = APIRouter(prefix="/api", tags=["media"])


@router.get("/media/vol_{volume_id}/{filename}")
def serve_volume_media_file(volume_id: int, filename: str) -> FileResponse:
    if "/" in filename or "\\" in filename or ".." in filename or not filename.strip():
        raise HTTPException(status_code=400, detail="Tên tệp ảnh không hợp lệ.")
    media_dir = get_volume_media_dir(volume_id).resolve()
    target = (media_dir / filename).resolve()
    try:
        target.relative_to(media_dir)
    except ValueError:
        raise HTTPException(status_code=400, detail="Đường dẫn ảnh không hợp lệ.")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy ảnh minh họa.")
    return FileResponse(
        str(target),
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/volumes/{volume_id}/media", response_model=list[VolumeMediaItem])
def get_volume_media_list(volume_id: int) -> list[VolumeMediaItem]:
    return [VolumeMediaItem(**item) for item in list_volume_media(volume_id)]


@router.get("/volumes/{volume_id}/images", response_model=VolumeImageListResponse)
def get_volume_images_shelf(
    volume_id: int,
    side: Literal["all", "raw", "translated"] = Query(default="all"),
    q: str | None = Query(default=None),
    chapter_id: int | None = Query(default=None),
    unused_only: bool = Query(default=False),
) -> VolumeImageListResponse:
    try:
        res = list_volume_images(
            volume_id,
            side=None if side == "all" else side,
            q=q,
            chapter_id=chapter_id,
            unused_only=unused_only,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return VolumeImageListResponse(**res)


@router.post(
    "/volumes/{volume_id}/images",
    response_model=list[VolumeImageItem],
    status_code=status.HTTP_201_CREATED,
)
async def upload_volume_images(
    volume_id: int,
    files: list[UploadFile] = File(...),
    side: ImageSide = Form(default="translated"),
    chapter_id: int | None = Form(default=None),
    caption: str = Form(default=""),
) -> list[VolumeImageItem]:
    if not files:
        raise HTTPException(status_code=400, detail="Chưa chọn tệp ảnh nào để tải lên.")
    created: list[VolumeImageItem] = []
    for f in files:
        data = await f.read()
        if not data:
            continue
        try:
            item = upload_volume_image(
                volume_id,
                f.filename or "image.png",
                data,
                side=side,
                chapter_id=chapter_id,
                caption=caption,
            )
            created.append(VolumeImageItem(**item))
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
    if not created:
        raise HTTPException(status_code=400, detail="Không có ảnh hợp lệ nào được tải lên.")
    return created


@router.patch("/images/{image_id}", response_model=VolumeImageItem)
def patch_volume_image(
    image_id: int, payload: VolumeImageUpdateRequest
) -> VolumeImageItem:
    try:
        item = update_volume_image(
            image_id,
            caption=payload.caption,
            side=payload.side,
            chapter_id=payload.chapter_id,
            update_chapter="chapter_id" in payload.model_fields_set,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return VolumeImageItem(**item)


@router.delete("/images/{image_id}", response_model=VolumeImageDeleteResponse)
def remove_volume_image(
    image_id: int, force: bool = Query(default=False)
) -> VolumeImageDeleteResponse:
    try:
        res = delete_volume_image(image_id, force=force)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return VolumeImageDeleteResponse(**res)
