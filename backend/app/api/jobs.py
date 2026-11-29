"""API routes for centralized BackgroundJobManager status monitoring."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from app.core.job_manager import background_job_manager
from app.models.schemas import ActiveJobsResponse, BackgroundJobResponse

router = APIRouter(prefix="/api/jobs", tags=["jobs"])


@router.get("/active", response_model=ActiveJobsResponse)
def get_active_jobs() -> ActiveJobsResponse:
    """Return all currently running background jobs and recently finished/failed jobs."""
    data = background_job_manager.list_active_and_recent()
    return ActiveJobsResponse(**data)


@router.get("/{job_id}", response_model=BackgroundJobResponse)
def get_job_detail(job_id: str) -> BackgroundJobResponse:
    """Return current status, progress, error, and result of a specific background job."""
    job = background_job_manager.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tiến trình nền này.")
    return BackgroundJobResponse(**job)
