"""Centralized thread-safe BackgroundJobManager for long-running LN-Studio tasks."""

from __future__ import annotations

import logging
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Literal

logger = logging.getLogger(__name__)

JobType = Literal[
    "glossary_translate",
    "glossary_translate_selected",
    "glossary_fix_han_viet",
    "continuity_map",
    "continuity_reduce",
    "translate_volume",
    "prompt_suggest",
]

JobStatus = Literal["running", "completed", "failed", "stopped"]

JOB_TYPE_LABELS: dict[str, str] = {
    "glossary_translate": "Dịch thuật ngữ mới",
    "glossary_translate_selected": "Dịch lại thuật ngữ đã chọn",
    "glossary_fix_han_viet": "Chuẩn hóa cột Hán-Việt",
    "continuity_map": "Phân tích từng chương",
    "continuity_reduce": "Tổng hợp nhân vật & xưng hô",
    "translate_volume": "Dịch chương hàng loạt",
    "prompt_suggest": "Gợi ý Prompt từ chương mẫu",
}

ProgressCallback = Callable[[int, int, str], None]


class DuplicateJobError(RuntimeError):
    """Raised when attempting to start a conflicting job on the same scope."""

    def __init__(self, message: str, existing_job: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.existing_job = existing_job


def _compute_scope_key(
    job_type: str,
    series_id: int | None,
    volume_id: int | None,
) -> str:
    """Compute canonical conflict-prevention scope key for a job."""
    if job_type in ("glossary_translate", "glossary_translate_selected", "glossary_fix_han_viet"):
        return f"glossary:series:{series_id}"
    if job_type in ("continuity_map", "continuity_reduce"):
        return f"continuity:volume:{volume_id}"
    if job_type == "translate_volume":
        return f"translate:volume:{volume_id}"
    if job_type == "prompt_suggest":
        return f"prompt_suggest:series:{series_id}:volume:{volume_id}"
    return f"{job_type}:{series_id}:{volume_id}"


@dataclass
class BackgroundJobRecord:
    job_id: str
    job_type: JobType
    scope_key: str
    title: str
    series_id: int | None = None
    volume_id: int | None = None
    status: JobStatus = "running"
    progress_current: int = 0
    progress_total: int = 0
    message: str = ""
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    error: str | None = None
    result: dict[str, Any] | None = None
    thread: threading.Thread | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "job_type": self.job_type,
            "title": self.title,
            "series_id": self.series_id,
            "volume_id": self.volume_id,
            "status": self.status,
            "progress_current": self.progress_current,
            "progress_total": self.progress_total,
            "message": self.message,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "error": self.error,
            "result": self.result,
        }


def _job_category(job_type: str) -> Literal["translate", "glossary", "continuity"]:
    if job_type in ("glossary_translate", "glossary_translate_selected", "glossary_fix_han_viet"):
        return "glossary"
    if job_type in ("continuity_map", "continuity_reduce"):
        return "continuity"
    return "translate"


class BackgroundJobManager:
    """Thread-safe centralized registry for running & recently finished background tasks + structured AI logs."""

    def __init__(self, *, retention_seconds: float = 600.0, max_logs: int = 500) -> None:
        self._lock = threading.RLock()
        self._jobs: dict[str, BackgroundJobRecord] = {}
        self._logs: deque[dict[str, Any]] = deque(maxlen=max_logs)
        self._retention_seconds = retention_seconds

    def _append_log_locked(
        self,
        *,
        category: Literal["translate", "glossary", "continuity"],
        level: Literal["info", "success", "warn", "error"],
        message: str,
        job_id: str | None = None,
        job_type: str | None = None,
        series_id: int | None = None,
        volume_id: int | None = None,
        chapter_index: int | None = None,
        slot: str | None = None,
    ) -> None:
        msg = (message or "").strip()
        if not msg:
            return
        now = time.time()
        self._logs.append(
            {
                "id": uuid.uuid4().hex[:10],
                "ts": datetime.fromtimestamp(now).strftime("%H:%M:%S"),
                "epoch": now,
                "category": category,
                "level": level,
                "message": msg,
                "job_id": job_id,
                "job_type": job_type,
                "series_id": series_id,
                "volume_id": volume_id,
                "chapter_index": chapter_index,
                "slot": slot,
            }
        )

    def append_log(
        self,
        *,
        category: Literal["translate", "glossary", "continuity"],
        level: Literal["info", "success", "warn", "error"],
        message: str,
        job_id: str | None = None,
        job_type: str | None = None,
        series_id: int | None = None,
        volume_id: int | None = None,
        chapter_index: int | None = None,
        slot: str | None = None,
    ) -> None:
        with self._lock:
            self._append_log_locked(
                category=category,
                level=level,
                message=message,
                job_id=job_id,
                job_type=job_type,
                series_id=series_id,
                volume_id=volume_id,
                chapter_index=chapter_index,
                slot=slot,
            )

    def _prune_locked(self, now: float | None = None) -> None:
        ts = now if now is not None else time.time()
        cutoff = ts - self._retention_seconds
        expired = [
            jid
            for jid, rec in self._jobs.items()
            if rec.status != "running"
            and rec.finished_at is not None
            and rec.finished_at < cutoff
        ]
        for jid in expired:
            self._jobs.pop(jid, None)

    def _find_conflicting_locked(self, scope_key: str) -> BackgroundJobRecord | None:
        for rec in self._jobs.values():
            if rec.status == "running" and rec.scope_key == scope_key:
                return rec
        return None

    def _build_conflict_message(self, existing: BackgroundJobRecord, job_type: str) -> str:
        existing_label = JOB_TYPE_LABELS.get(existing.job_type, existing.job_type)
        new_label = JOB_TYPE_LABELS.get(job_type, job_type)
        if existing.progress_total > 0:
            prog = f" ({existing.progress_current}/{existing.progress_total})"
        else:
            prog = ""
        return (
            f"Không thể chạy “{new_label}” vì tiến trình “{existing_label}”{prog} "
            f"đang chạy trên cùng phạm vi. Vui lòng đợi tiến trình hiện tại hoàn tất."
        )

    def submit_background(
        self,
        *,
        job_type: JobType,
        series_id: int | None,
        volume_id: int | None,
        title: str,
        worker_fn: Callable[[ProgressCallback], dict[str, Any]],
        initial_total: int = 0,
        initial_message: str = "Đang khởi chạy...",
    ) -> dict[str, Any]:
        """Start a daemon worker thread tracked in the central registry, blocking duplicate scopes."""
        scope_key = _compute_scope_key(job_type, series_id, volume_id)
        with self._lock:
            self._prune_locked()
            conflict = self._find_conflicting_locked(scope_key)
            if conflict is not None:
                raise DuplicateJobError(
                    self._build_conflict_message(conflict, job_type),
                    existing_job=conflict.to_dict(),
                )

            job_id = uuid.uuid4().hex[:12]
            rec = BackgroundJobRecord(
                job_id=job_id,
                job_type=job_type,
                scope_key=scope_key,
                title=title,
                series_id=series_id,
                volume_id=volume_id,
                status="running",
                progress_current=0,
                progress_total=max(0, int(initial_total)),
                message=initial_message,
                started_at=time.time(),
            )
            self._jobs[job_id] = rec
            cat = _job_category(job_type)
            self._append_log_locked(
                category=cat,
                level="info",
                message=f"[{title}] {initial_message}",
                job_id=job_id,
                job_type=job_type,
                series_id=series_id,
                volume_id=volume_id,
            )

            def _progress_cb(current: int, total: int, message: str = "") -> None:
                with self._lock:
                    rec.progress_current = max(0, int(current))
                    if total >= 0:
                        rec.progress_total = int(total)
                    if message and message != rec.message:
                        rec.message = message
                        self._append_log_locked(
                            category=cat,
                            level="info",
                            message=f"[{title}] {message}",
                            job_id=job_id,
                            job_type=job_type,
                            series_id=series_id,
                            volume_id=volume_id,
                        )

            def _runner() -> None:
                try:
                    result = worker_fn(_progress_cb)
                    with self._lock:
                        rec.result = result if isinstance(result, dict) else {"data": result}
                        if rec.progress_total > 0 and rec.progress_current < rec.progress_total:
                            rec.progress_current = rec.progress_total
                        rec.status = "completed"
                        rec.finished_at = time.time()
                        if not rec.message or rec.message == initial_message:
                            rec.message = "Hoàn tất."
                        self._append_log_locked(
                            category=cat,
                            level="success",
                            message=f"[{title}] Hoàn tất: {rec.message}",
                            job_id=job_id,
                            job_type=job_type,
                            series_id=series_id,
                            volume_id=volume_id,
                        )
                except Exception as exc:
                    logger.exception("Background job %s (%s) failed", job_id, job_type)
                    with self._lock:
                        rec.status = "failed"
                        rec.error = str(exc) or exc.__class__.__name__
                        rec.message = f"Lỗi: {rec.error}"
                        rec.finished_at = time.time()
                        self._append_log_locked(
                            category=cat,
                            level="error",
                            message=f"[{title}] Lỗi: {rec.error}",
                            job_id=job_id,
                            job_type=job_type,
                            series_id=series_id,
                            volume_id=volume_id,
                        )

            worker = threading.Thread(
                target=_runner,
                daemon=True,
                name=f"ln-job-{job_type}-{job_id}",
            )
            rec.thread = worker
            worker.start()
            return rec.to_dict()

    def run_sync_tracked(
        self,
        *,
        job_type: JobType,
        series_id: int | None,
        volume_id: int | None,
        title: str,
        worker_fn: Callable[[ProgressCallback], dict[str, Any]],
        initial_total: int = 0,
        initial_message: str = "Đang xử lý...",
    ) -> dict[str, Any]:
        """Run a job synchronously while still enforcing duplicate-scope protection and exposing live status."""
        scope_key = _compute_scope_key(job_type, series_id, volume_id)
        with self._lock:
            self._prune_locked()
            conflict = self._find_conflicting_locked(scope_key)
            if conflict is not None:
                raise DuplicateJobError(
                    self._build_conflict_message(conflict, job_type),
                    existing_job=conflict.to_dict(),
                )
            job_id = uuid.uuid4().hex[:12]
            rec = BackgroundJobRecord(
                job_id=job_id,
                job_type=job_type,
                scope_key=scope_key,
                title=title,
                series_id=series_id,
                volume_id=volume_id,
                status="running",
                progress_current=0,
                progress_total=max(0, int(initial_total)),
                message=initial_message,
                started_at=time.time(),
            )
            self._jobs[job_id] = rec

        def _progress_cb(current: int, total: int, message: str = "") -> None:
            with self._lock:
                rec.progress_current = max(0, int(current))
                if total >= 0:
                    rec.progress_total = int(total)
                if message:
                    rec.message = message

        try:
            result = worker_fn(_progress_cb)
            with self._lock:
                rec.result = result if isinstance(result, dict) else {"data": result}
                rec.status = "completed"
                rec.finished_at = time.time()
            return result
        except Exception as exc:
            with self._lock:
                rec.status = "failed"
                rec.error = str(exc) or exc.__class__.__name__
                rec.message = f"Lỗi: {rec.error}"
                rec.finished_at = time.time()
            raise

    # ---------- External Job Mirroring (used by TranslationJobManager) ----------

    def register_external(
        self,
        *,
        job_id: str,
        job_type: JobType,
        series_id: int | None,
        volume_id: int | None,
        title: str,
        progress_total: int = 0,
        message: str = "Đang chạy...",
    ) -> dict[str, Any]:
        scope_key = _compute_scope_key(job_type, series_id, volume_id)
        with self._lock:
            self._prune_locked()
            rec = BackgroundJobRecord(
                job_id=job_id,
                job_type=job_type,
                scope_key=scope_key,
                title=title,
                series_id=series_id,
                volume_id=volume_id,
                status="running",
                progress_current=0,
                progress_total=max(0, int(progress_total)),
                message=message,
                started_at=time.time(),
            )
            self._jobs[job_id] = rec
            return rec.to_dict()

    def update_external(
        self,
        job_id: str,
        *,
        progress_current: int | None = None,
        progress_total: int | None = None,
        message: str | None = None,
        status: JobStatus | None = None,
        error: str | None = None,
        result: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return
            if progress_current is not None:
                rec.progress_current = max(0, int(progress_current))
            if progress_total is not None:
                rec.progress_total = max(0, int(progress_total))
            if message is not None:
                rec.message = message
            if error is not None:
                rec.error = error
            if result is not None:
                rec.result = result
            if status is not None:
                rec.status = status
                if status != "running" and rec.finished_at is None:
                    rec.finished_at = time.time()

    # ---------- Query Methods ----------

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            self._prune_locked()
            rec = self._jobs.get(job_id)
            return rec.to_dict() if rec is not None else None

    def list_active_and_recent(self) -> dict[str, Any]:
        with self._lock:
            self._prune_locked()
            running: list[dict[str, Any]] = []
            recent: list[dict[str, Any]] = []
            for rec in self._jobs.values():
                if rec.status == "running":
                    running.append(rec.to_dict())
                else:
                    recent.append(rec.to_dict())
            running.sort(key=lambda j: j["started_at"], reverse=True)
            recent.sort(key=lambda j: j.get("finished_at") or j["started_at"], reverse=True)
            return {
                "running": running,
                "recent": recent[:30],
                "total_running": len(running),
            }

    def list_logs(
        self,
        *,
        category: str = "all",
        series_id: int | None = None,
        volume_id: int | None = None,
    ) -> list[dict[str, Any]]:
        with self._lock:
            out: list[dict[str, Any]] = []
            for entry in self._logs:
                if category != "all" and entry["category"] != category:
                    continue
                if series_id is not None and entry["series_id"] not in (None, series_id):
                    continue
                if volume_id is not None and entry["volume_id"] not in (None, volume_id):
                    continue
                out.append(dict(entry))
            return out

    def clear_logs(
        self,
        *,
        category: str = "all",
        volume_id: int | None = None,
    ) -> int:
        with self._lock:
            before = len(self._logs)
            if category == "all" and volume_id is None:
                self._logs.clear()
                return before
            kept = deque(
                (
                    e
                    for e in self._logs
                    if not (
                        (category == "all" or e["category"] == category)
                        and (volume_id is None or e["volume_id"] in (None, volume_id))
                    )
                ),
                maxlen=self._logs.maxlen,
            )
            self._logs = kept
            return before - len(self._logs)

    def clear_all(self) -> None:
        """Reset in-memory job registry and logs (primarily for isolated tests)."""
        with self._lock:
            self._jobs.clear()
            self._logs.clear()


background_job_manager = BackgroundJobManager()
