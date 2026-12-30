"""Thread-safe real-time SSE event bus for cross-device LAN synchronization."""

from __future__ import annotations

import asyncio
import json
import threading
from datetime import datetime, timezone
from typing import Any, AsyncIterator


class EventBus:
    """Broadcasts lightweight mutation events (chapter_saved, glossary_updated, etc.) over SSE."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = []
        self._sync_hooks: list[Any] = []

    def register_hook(self, fn: Any) -> None:
        """Register an in-process synchronous callback invoked on publish(event_type, payload)."""
        with self._lock:
            if fn not in self._sync_hooks:
                self._sync_hooks.append(fn)

    def publish(self, event_type: str, payload: dict[str, Any] | None = None) -> None:
        event: dict[str, Any] = {
            "type": str(event_type),
            "ts": datetime.now(timezone.utc).isoformat(),
            **(payload or {}),
        }
        with self._lock:
            hooks = list(self._sync_hooks)
        for hook in hooks:
            try:
                hook(event_type, payload or {})
            except Exception:
                pass
        with self._lock:
            dead: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = []
            for loop, q in list(self._subscribers):
                if loop.is_closed():
                    dead.append((loop, q))
                    continue
                try:
                    loop.call_soon_threadsafe(q.put_nowait, event)
                except Exception:
                    dead.append((loop, q))
            for item in dead:
                if item in self._subscribers:
                    self._subscribers.remove(item)

    async def subscribe(self) -> AsyncIterator[str]:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=200)
        with self._lock:
            self._subscribers.append((loop, queue))

        try:
            yield f"data: {json.dumps({'type': 'connected', 'ts': datetime.now(timezone.utc).isoformat()}, ensure_ascii=False)}\n\n"
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=20.0)
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            with self._lock:
                if (loop, queue) in self._subscribers:
                    self._subscribers.remove((loop, queue))


event_bus = EventBus()
