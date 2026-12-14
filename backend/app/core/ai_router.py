"""Unified AI execution router dispatching between Gemini API Pool and Antigravity CLI (agy)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Iterable

from app.core.agy_provider import generate_with_agy
from app.core.database import (
    DEFAULT_AI_SOURCES_CONFIG,
    DEFAULT_TASK_MODELS,
    TASK_MODEL_KEYS,
    db_session,
    get_setting,
)
from app.core.gemini_pool import GeminiPool, PoolResponse, gemini_pool, sanitize_models


def load_ai_sources_config(conn: Any) -> dict[str, Any]:
    """Load merged ai_sources configuration with safe defaults."""
    raw = get_setting(conn, "ai_sources", None)
    cfg = dict(DEFAULT_AI_SOURCES_CONFIG)
    if isinstance(raw, dict):
        for key in DEFAULT_AI_SOURCES_CONFIG:
            if key in raw and raw[key] is not None:
                cfg[key] = raw[key]
    return cfg


def resolve_task_provider_and_thinking(
    conn: Any,
    task_type: str | None = None,
    *,
    provider_override: str | None = None,
    thinking_level_override: str | None = None,
) -> tuple[str, str, str | None]:
    """Return (provider, thinking_level, primary_model_hint) for `task_type`."""
    ai_sources = load_ai_sources_config(conn)
    default_provider = str(ai_sources.get("default_provider") or "gemini_api").strip().lower()
    if default_provider not in ("gemini_api", "agy_cli"):
        default_provider = "gemini_api"

    task_provider = "auto"
    task_thinking = "auto"
    primary_model: str | None = None

    if task_type and task_type in TASK_MODEL_KEYS:
        raw_tm = get_setting(conn, "task_models", None)
        entry = (
            raw_tm.get(task_type)
            if isinstance(raw_tm, dict) and isinstance(raw_tm.get(task_type), dict)
            else DEFAULT_TASK_MODELS.get(task_type, {})
        )
        task_provider = str(entry.get("provider") or "auto").strip().lower()
        task_thinking = str(entry.get("thinking_level") or "auto").strip().lower()
        primary_model = str(entry.get("primary") or "").strip() or None

    req_prov = (provider_override or "").strip().lower()
    if req_prov in ("gemini_api", "agy_cli"):
        resolved_provider = req_prov
    elif task_provider in ("gemini_api", "agy_cli"):
        resolved_provider = task_provider
    else:
        resolved_provider = default_provider

    req_think = (thinking_level_override or "").strip().lower()
    resolved_thinking = req_think if req_think else (task_thinking or "auto")
    return resolved_provider, resolved_thinking, primary_model


class AIRouter:
    """Routes AI calls cleanly between GeminiPool (API) and Antigravity CLI (`agy`)."""

    def __init__(self, pool: GeminiPool | None = None) -> None:
        self._pool = pool or gemini_pool

    def generate_content(
        self,
        prompt: str,
        *,
        system_instruction: str | None = None,
        temperature: float | None = None,
        max_output_tokens: int | None = None,
        response_mime_type: str | None = None,
        response_schema: Any = None,
        safety_settings: list[Any] | None = None,
        task_type: str | None = None,
        models: Iterable[str] | None = None,
        thinking_level: str | None = None,
        provider_override: str | None = None,
        max_503_rounds_per_model: int = 1,
        db_path: Path | str | None = None,
    ) -> PoolResponse:
        effective_db = db_path if db_path is not None else self._pool.db_path
        with db_session(effective_db) as conn:
            ai_sources = load_ai_sources_config(conn)
            provider, resolved_thinking, primary_hint = resolve_task_provider_and_thinking(
                conn,
                task_type,
                provider_override=provider_override,
                thinking_level_override=thinking_level,
            )

        if provider == "agy_cli":
            cleaned_models = sanitize_models(models)
            chosen_model = cleaned_models[0] if cleaned_models else primary_hint
            effective_prompt = prompt
            if response_mime_type == "application/json":
                effective_prompt = (
                    f"{prompt}\n\n"
                    "BẮT BUỘC: Chỉ trả về DUY NHẤT JSON hợp lệ (không bọc markdown ```json, không lời giải thích)."
                )
            return generate_with_agy(
                effective_prompt,
                system_instruction=system_instruction,
                model_id=chosen_model,
                thinking_level=resolved_thinking,
                custom_path=str(ai_sources.get("agy_path") or ""),
                default_reasoning=str(ai_sources.get("agy_reasoning") or "auto"),
                timeout_sec=int(ai_sources.get("agy_timeout_sec") or 600),
                retries=int(ai_sources.get("agy_retries") if ai_sources.get("agy_retries") is not None else 2),
            )

        return self._pool.generate_content(
            prompt,
            system_instruction=system_instruction,
            temperature=temperature,
            max_output_tokens=max_output_tokens,
            response_mime_type=response_mime_type,
            response_schema=response_schema,
            safety_settings=safety_settings,
            task_type=task_type,
            models=models,
            thinking_level=resolved_thinking,
            max_503_rounds_per_model=max_503_rounds_per_model,
        )


ai_router = AIRouter(gemini_pool)
