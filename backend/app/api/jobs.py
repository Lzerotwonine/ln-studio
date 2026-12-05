"""API routes for centralized BackgroundJobManager status monitoring and unified AI logs."""

from __future__ import annotations

import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Query

from app.core.job_manager import background_job_manager
from app.models.schemas import (
    ActiveJobsResponse,
    AiLogEntryResponse,
    AiLogsResponse,
    BackgroundJobResponse,
)
from app.services.translator_service import translation_job_manager

router = APIRouter(prefix="/api/jobs", tags=["jobs"])


@router.get("/active", response_model=ActiveJobsResponse)
def get_active_jobs() -> ActiveJobsResponse:
    """Return all currently running background jobs and recently finished/failed jobs."""
    data = background_job_manager.list_active_and_recent()
    return ActiveJobsResponse(**data)


@router.get("/logs", response_model=AiLogsResponse)
def get_ai_logs(
    category: Literal["all", "translate", "glossary", "continuity"] = Query(default="all"),
    series_id: int | None = Query(default=None),
    volume_id: int | None = Query(default=None),
) -> AiLogsResponse:
    """Return merged structured AI logs across Translate, Glossary, and Continuity."""
    merged: list[dict] = background_job_manager.list_logs(
        category=category,
        series_id=series_id,
        volume_id=volume_id,
    )

    if category in ("all", "translate") and volume_id is not None:
        try:
            st = translation_job_manager.get_status(volume_id)
            tr_logs = st.get("recent_logs") or []
            base_epoch = time.time() - max(1, len(tr_logs)) * 0.001
            for idx, item in enumerate(tr_logs):
                level = str(item.get("level") or "info")
                if level not in ("info", "success", "warn", "error"):
                    level = "info"
                merged.append(
                    {
                        "id": f"tr-{volume_id}-{idx}",
                        "ts": str(item.get("ts") or ""),
                        "epoch": float(item.get("epoch") or (base_epoch + idx * 0.001)),
                        "category": "translate",
                        "level": level,
                        "message": str(item.get("message") or ""),
                        "job_id": f"translate-{volume_id}",
                        "job_type": "translate_volume",
                        "series_id": series_id,
                        "volume_id": volume_id,
                        "chapter_index": item.get("chapter_index"),
                        "slot": item.get("slot"),
                    }
                )
        except LookupError:
            pass

    merged.sort(key=lambda e: float(e.get("epoch") or 0.0))
    entries = [AiLogEntryResponse(**e) for e in merged[-500:]]
    return AiLogsResponse(logs=entries, total=len(entries))


@router.post("/clear-logs")
def clear_ai_logs(
    category: Literal["all", "translate", "glossary", "continuity"] = Query(default="all"),
    volume_id: int | None = Query(default=None),
) -> dict[str, int | bool]:
    """Clear structured AI logs for the chosen category (and translate log buffer when applicable)."""
    cleared = background_job_manager.clear_logs(category=category, volume_id=volume_id)
    if category in ("all", "translate") and volume_id is not None:
        res = translation_job_manager.clear_logs(volume_id)
        cleared += int(res.get("cleared", 0))
    return {"ok": True, "cleared": cleared}


@router.get("/{job_id}", response_model=BackgroundJobResponse)
def get_job_detail(job_id: str) -> BackgroundJobResponse:
    """Return current status, progress, error, and result of a specific background job."""
    job = background_job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tiến trình nền này.")
    return BackgroundJobResponse(**job)
