"""CRUD API routes for API Keys, Model Priority Config, and Quota Slots."""

from __future__ import annotations

import sqlite3
import time
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response, status
from google import genai
from google.genai import types

from app.core.agy_provider import probe_agy_status
from app.core.ai_router import load_ai_sources_config
from app.core.database import (
    DEFAULT_AI_SOURCES_CONFIG,
    DEFAULT_MODEL_LIMITS,
    DEFAULT_MODELS,
    DEFAULT_TASK_MODELS,
    TASK_MODEL_KEYS,
    VALID_AI_PROVIDERS,
    VALID_THINKING_LEVELS,
    build_default_task_model_profiles,
    db_session,
    get_merged_model_thinking_support,
    get_setting,
    set_setting,
)
from app.core.gemini_pool import gemini_pool, sanitize_models
from app.core.lan_auth import (
    LAN_COOKIE_NAME,
    LAN_SESSION_TTL_SEC,
    get_lan_ipv4_addresses,
    is_lan_session_valid,
    is_loopback_host,
    load_lan_config,
    make_lan_session_token,
    save_lan_config,
    verify_lan_pin,
)
from app.core.qr_svg import generate_qr_svg
from app.models.schemas import (
    AgyStatusResponse,
    AiSourcesConfig,
    ApiKeyCreate,
    ApiKeyResponse,
    ApiKeyUpdate,
    DiscoveredModelItem,
    LanAuthStatusResponse,
    LanPinVerifyRequest,
    LanSettingsResponse,
    LanSettingsUpdate,
    ModelConfigPayload,
    ModelConfigResponse,
    ModelDiscoverRequest,
    ModelDiscoverResponse,
    ModelLimitItem,
    ModelThinkingOverridesPayload,
    ModelThinkingOverridesResponse,
    ModelTestRequest,
    ModelTestResponse,
    QuotaResetRequest,
    QuotaResetResponse,
    QuotaSlotResponse,
    QuotaStatusResponse,
    QuotaSummary,
    TaskModelAssignment,
    TaskModelProfileCreate,
    TaskModelProfileItem,
    TaskModelProfilesResponse,
    TaskModelProfileUpdate,
    TaskModelsResponse,
    TaskModelsUpdatePayload,
)

router = APIRouter(prefix="/api/settings", tags=["settings"])
lan_auth_router = APIRouter(prefix="/api/auth/lan", tags=["lan auth"])


def _build_genai_client(api_key: str) -> Any:
    """Factory wrapper around google-genai Client so unit tests can cleanly monkeypatch it."""
    return genai.Client(api_key=api_key)


def _pick_active_api_key(key_id: int | None = None) -> tuple[str, str]:
    with db_session() as conn:
        if key_id is not None:
            row = conn.execute(
                "SELECT name, api_key FROM api_keys WHERE id = ?",
                (key_id,),
            ).fetchone()
            if row is None:
                raise HTTPException(status_code=404, detail="Không tìm thấy API Key được chỉ định.")
            return str(row["name"]), str(row["api_key"])
        row = conn.execute(
            "SELECT name, api_key FROM api_keys WHERE is_active = 1 ORDER BY id ASC LIMIT 1"
        ).fetchone()
        if row is None:
            raise HTTPException(
                status_code=400,
                detail="Chưa có API Key nào đang bật. Hãy thêm hoặc bật ít nhất 1 API Key trước.",
            )
        return str(row["name"]), str(row["api_key"])


def _mask_api_key(raw_key: str) -> str:
    key = raw_key.strip()
    if len(key) <= 8:
        return "*" * max(4, len(key))
    return f"{key[:4]}...{key[-4:]}"


def _row_to_api_key(row: sqlite3.Row) -> ApiKeyResponse:
    return ApiKeyResponse(
        id=row["id"],
        name=row["name"],
        masked_key=_mask_api_key(row["api_key"]),
        is_active=bool(row["is_active"]),
    )


# ---------- API Keys ----------

@router.get("/api-keys", response_model=list[ApiKeyResponse])
def list_api_keys() -> list[ApiKeyResponse]:
    with db_session() as conn:
        rows = conn.execute(
            "SELECT id, name, api_key, is_active FROM api_keys ORDER BY id ASC"
        ).fetchall()
    return [_row_to_api_key(row) for row in rows]


@router.post("/api-keys", response_model=ApiKeyResponse, status_code=status.HTTP_201_CREATED)
def create_api_key(payload: ApiKeyCreate) -> ApiKeyResponse:
    with db_session() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO api_keys (name, api_key, is_active) VALUES (?, ?, ?)",
                (payload.name, payload.api_key, 1 if payload.is_active else 0),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Tên API Key '{payload.name}' đã tồn tại.",
            )
        row = conn.execute(
            "SELECT id, name, api_key, is_active FROM api_keys WHERE id = ?",
            (cur.lastrowid,),
        ).fetchone()
    return _row_to_api_key(row)


@router.patch("/api-keys/{key_id}", response_model=ApiKeyResponse)
def update_api_key(key_id: int, payload: ApiKeyUpdate) -> ApiKeyResponse:
    updates: list[str] = []
    params: list[Any] = []

    if payload.name is not None:
        updates.append("name = ?")
        params.append(payload.name)
    if payload.api_key is not None:
        updates.append("api_key = ?")
        params.append(payload.api_key)
    if payload.is_active is not None:
        updates.append("is_active = ?")
        params.append(1 if payload.is_active else 0)

    with db_session() as conn:
        existing = conn.execute(
            "SELECT id, name FROM api_keys WHERE id = ?", (key_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy API Key.")
        old_name = existing["name"]

        if updates:
            params.append(key_id)
            try:
                conn.execute(f"UPDATE api_keys SET {', '.join(updates)} WHERE id = ?", params)
            except sqlite3.IntegrityError:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Tên API Key đã tồn tại.",
                )

            # Remove obsolete quota_slot entries if key was renamed
            if payload.name is not None and payload.name != old_name:
                conn.execute("DELETE FROM quota_slots WHERE key_name = ?", (old_name,))

        row = conn.execute(
            "SELECT id, name, api_key, is_active FROM api_keys WHERE id = ?",
            (key_id,),
        ).fetchone()
    return _row_to_api_key(row)


@router.delete("/api-keys/{key_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_api_key(key_id: int) -> None:
    with db_session() as conn:
        existing = conn.execute(
            "SELECT id, name FROM api_keys WHERE id = ?", (key_id,)
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy API Key.")
        conn.execute("DELETE FROM api_keys WHERE id = ?", (key_id,))
        conn.execute("DELETE FROM quota_slots WHERE key_name = ?", (existing["name"],))


# ---------- Models Config ----------

def _load_model_display_names(conn: sqlite3.Connection) -> dict[str, str]:
    raw = get_setting(conn, "model_display_names", {})
    if not isinstance(raw, dict):
        return {}
    cleaned: dict[str, str] = {}
    for k, v in raw.items():
        mid = str(k or "").strip()
        label = str(v or "").strip()
        if mid and label:
            cleaned[mid] = label
    return cleaned


@router.get("/models", response_model=ModelConfigResponse)
def get_models_config() -> ModelConfigResponse:
    with db_session() as conn:
        raw_models = get_setting(conn, "model_priority", DEFAULT_MODELS)
        raw_limits = get_setting(conn, "model_limits", DEFAULT_MODEL_LIMITS)
        display_names = _load_model_display_names(conn)
        thinking_support = get_merged_model_thinking_support(conn)

    models = sanitize_models(raw_models if isinstance(raw_models, list) else DEFAULT_MODELS)
    limits_dict: dict[str, ModelLimitItem] = {}
    merged = dict(DEFAULT_MODEL_LIMITS)
    if isinstance(raw_limits, dict):
        merged.update(raw_limits)
    for k, v in merged.items():
        if isinstance(v, dict):
            limits_dict[k] = ModelLimitItem(
                rpm=int(v.get("rpm", 10)),
                rpd=int(v.get("rpd", 250)),
            )
    return ModelConfigResponse(
        models=models,
        model_limits=limits_dict,
        display_names=display_names,
        model_thinking_support=thinking_support,
    )


@router.get("/model-thinking", response_model=ModelThinkingOverridesResponse)
def get_model_thinking_overrides() -> ModelThinkingOverridesResponse:
    with db_session() as conn:
        raw = get_setting(conn, "model_thinking_overrides", {})
        merged = get_merged_model_thinking_support(conn)
    overrides = raw if isinstance(raw, dict) else {}
    return ModelThinkingOverridesResponse(overrides=overrides, merged=merged)


@router.put("/model-thinking", response_model=ModelThinkingOverridesResponse)
def update_model_thinking_overrides(
    payload: ModelThinkingOverridesPayload,
) -> ModelThinkingOverridesResponse:
    valid_non_auto = {"minimal", "low", "medium", "high", "xhigh"}
    order = ["minimal", "low", "medium", "high", "xhigh"]
    cleaned: dict[str, list[str]] = {}
    for mk, lvls in (payload.overrides or {}).items():
        key = str(mk or "").strip().lower()
        if not key or not isinstance(lvls, list):
            continue
        chosen = {str(x).strip().lower() for x in lvls if str(x).strip().lower() in valid_non_auto}
        cleaned[key] = [lvl for lvl in order if lvl in chosen]
    with db_session(None) as conn:
        set_setting(conn, "model_thinking_overrides", cleaned)
        merged = get_merged_model_thinking_support(conn)
    return ModelThinkingOverridesResponse(overrides=cleaned, merged=merged)


@router.put("/models", response_model=ModelConfigResponse)
def update_models_config(payload: ModelConfigPayload) -> ModelConfigResponse:
    cleaned_models = sanitize_models(payload.models)
    if not cleaned_models:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Cần ít nhất một mã model hợp lệ.",
        )

    with db_session() as conn:
        set_setting(conn, "model_priority", cleaned_models)
        if payload.model_limits is not None:
            serialized_limits = {
                k.strip(): {"rpm": v.rpm, "rpd": v.rpd}
                for k, v in payload.model_limits.items()
                if k.strip()
            }
            if "default" not in serialized_limits:
                serialized_limits["default"] = DEFAULT_MODEL_LIMITS["default"]
            set_setting(conn, "model_limits", serialized_limits)

    return get_models_config()


@router.post("/models/discover", response_model=ModelDiscoverResponse)
def discover_live_models(
    payload: ModelDiscoverRequest | None = None,
) -> ModelDiscoverResponse:
    """Query Google Gemini API (client.models.list()) using an active API key to discover callable text models."""
    key_name, raw_key = _pick_active_api_key(payload.key_id if payload else None)
    try:
        client = _build_genai_client(raw_key)
        raw_iter = client.models.list()
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Không thể tải danh sách model từ Gemini API ({key_name}): {exc}",
        )

    discovered: list[DiscoveredModelItem] = []
    seen: set[str] = set()
    skip_markers = (
        "embedding",
        "imagen",
        "veo",
        "aqa",
        "tts",
        "audio",
        "robotics",
        "computer-use",
        "deep-research",
    )

    try:
        for item in raw_iter:
            raw_name = str(getattr(item, "name", "") or "").strip()
            if not raw_name:
                continue
            model_id = raw_name.removeprefix("models/").strip()
            lower_id = model_id.lower()
            if not lower_id.startswith("gemini-"):
                continue
            if any(m in lower_id for m in skip_markers):
                continue

            actions = getattr(item, "supported_actions", None) or getattr(
                item, "supported_generation_methods", None
            )
            if actions is not None:
                action_strs = {str(a) for a in actions}
                if "generateContent" not in action_strs:
                    continue

            if model_id in seen:
                continue
            seen.add(model_id)
            discovered.append(
                DiscoveredModelItem(
                    id=model_id,
                    display_name=str(getattr(item, "display_name", "") or model_id),
                    description=str(getattr(item, "description", "") or "")[:240],
                    input_token_limit=getattr(item, "input_token_limit", None),
                    output_token_limit=getattr(item, "output_token_limit", None),
                )
            )
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Lỗi khi đọc danh sách model từ Gemini API ({key_name}): {exc}",
        )

    # Sort newest/latest aliases first for convenient browsing
    def _sort_key(m: DiscoveredModelItem) -> tuple[int, str]:
        mid = m.id.lower()
        if "latest" in mid:
            return (0, mid)
        if mid.startswith("gemini-3") or mid.startswith("gemini-4"):
            return (1, mid)
        if mid.startswith("gemini-2.5"):
            return (2, mid)
        return (3, mid)

    discovered.sort(key=_sort_key)

    # Persist discovered display names into app_settings so newly fetched models
    # keep clean human-readable labels across reloads and across Settings / Sidebar.
    if discovered:
        with db_session() as conn:
            stored_names = _load_model_display_names(conn)
            changed = False
            for dm in discovered:
                label = (dm.display_name or "").strip()
                if label and label.lower() != dm.id.lower() and stored_names.get(dm.id) != label:
                    stored_names[dm.id] = label
                    changed = True
            if changed:
                set_setting(conn, "model_display_names", stored_names)

    return ModelDiscoverResponse(key_used=key_name, models=discovered)


@router.post("/models/test", response_model=ModelTestResponse)
def test_live_model(payload: ModelTestRequest) -> ModelTestResponse:
    """Send a minimal probe request to verify whether a model is callable with the active API key."""
    model_id = payload.model.strip()
    if not model_id:
        raise HTTPException(status_code=422, detail="Mã model không được để trống.")
    key_name, raw_key = _pick_active_api_key(payload.key_id)

    t0 = time.perf_counter()
    try:
        client = _build_genai_client(raw_key)
        resp = client.models.generate_content(
            model=model_id,
            contents="Reply with OK.",
            config=types.GenerateContentConfig(max_output_tokens=16, temperature=0.0),
        )
        latency_ms = int((time.perf_counter() - t0) * 1000)
        text = str(getattr(resp, "text", "") or "").strip()
        return ModelTestResponse(
            ok=True,
            model=model_id,
            key_used=key_name,
            latency_ms=latency_ms,
            reply_preview=text[:120] or "OK",
            error=None,
        )
    except Exception as exc:
        latency_ms = int((time.perf_counter() - t0) * 1000)
        return ModelTestResponse(
            ok=False,
            model=model_id,
            key_used=key_name,
            latency_ms=latency_ms,
            reply_preview="",
            error=str(exc)[:300],
        )


# ---------- Task-based Model Routing ----------

def _normalize_task_map(raw_tasks: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    normalized: dict[str, dict[str, Any]] = {}
    for key in TASK_MODEL_KEYS:
        default_cfg = DEFAULT_TASK_MODELS[key]
        entry = raw_tasks.get(key) if isinstance(raw_tasks, dict) else None
        if isinstance(entry, dict):
            primary = str(entry.get("primary") or default_cfg["primary"]).strip() or default_cfg["primary"]
            fallbacks = [m for m in sanitize_models(entry.get("fallbacks")) if m != primary]
            raw_tl = str(entry.get("thinking_level") or default_cfg.get("thinking_level", "auto")).strip().lower()
            thinking_level = raw_tl if raw_tl in VALID_THINKING_LEVELS else "auto"
            raw_prov = str(entry.get("provider") or default_cfg.get("provider", "auto")).strip().lower()
            provider = raw_prov if raw_prov in VALID_AI_PROVIDERS else "auto"
        else:
            primary = default_cfg["primary"]
            fallbacks = list(default_cfg["fallbacks"])
            thinking_level = str(default_cfg.get("thinking_level", "auto"))
            provider = str(default_cfg.get("provider", "auto"))
        normalized[key] = {
            "primary": primary,
            "fallbacks": fallbacks,
            "thinking_level": thinking_level,
            "provider": provider,
        }
    return normalized


def _load_profiles_state(conn: sqlite3.Connection) -> tuple[str, list[dict[str, Any]], list[str]]:
    global_models = sanitize_models(get_setting(conn, "model_priority", DEFAULT_MODELS))
    raw_tasks = get_setting(conn, "task_models", DEFAULT_TASK_MODELS)
    raw_profiles = get_setting(conn, "task_model_profiles")
    if not isinstance(raw_profiles, list) or len(raw_profiles) == 0:
        profiles = build_default_task_model_profiles(
            raw_tasks if isinstance(raw_tasks, dict) else DEFAULT_TASK_MODELS
        )
        set_setting(conn, "task_model_profiles", profiles)
    else:
        profiles = []
        seen_ids: set[str] = set()
        for item in raw_profiles:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            pid = str(item["id"]).strip()
            if not pid or pid in seen_ids:
                continue
            seen_ids.add(pid)
            profiles.append(
                {
                    "id": pid,
                    "name": str(item.get("name") or pid).strip() or pid,
                    "is_builtin": bool(item.get("is_builtin", False)),
                    "is_protected": bool(item.get("is_protected", pid in ("custom", "economy", "quality"))),
                    "tasks": _normalize_task_map(item.get("tasks")),
                }
            )
        for core in build_default_task_model_profiles(
            raw_tasks if isinstance(raw_tasks, dict) else DEFAULT_TASK_MODELS
        ):
            if core["id"] not in seen_ids:
                profiles.append(core)
                seen_ids.add(core["id"])

    active_id = str(get_setting(conn, "active_task_profile_id", "custom") or "custom")
    if not any(p["id"] == active_id for p in profiles):
        active_id = profiles[0]["id"]
        set_setting(conn, "active_task_profile_id", active_id)

    all_available: list[str] = list(global_models)
    for p in profiles:
        for cfg in p["tasks"].values():
            all_available.append(cfg["primary"])
            all_available.extend(cfg["fallbacks"])

    return active_id, profiles, sanitize_models(all_available)


def _profiles_to_response(
    active_id: str,
    profiles: list[dict[str, Any]],
    available_models: list[str],
    display_names: dict[str, str] | None = None,
    thinking_support: dict[str, list[str]] | None = None,
) -> TaskModelProfilesResponse:
    if thinking_support is None:
        with db_session() as conn:
            thinking_support = get_merged_model_thinking_support(conn)
    return TaskModelProfilesResponse(
        active_profile_id=active_id,
        profiles=[
            TaskModelProfileItem(
                id=p["id"],
                name=p["name"],
                is_builtin=bool(p.get("is_builtin", False)),
                is_protected=bool(p.get("is_protected", False)),
                tasks={
                    k: TaskModelAssignment(
                        primary=v["primary"],
                        fallbacks=list(v["fallbacks"]),
                        thinking_level=v.get("thinking_level", "auto"),
                        provider=v.get("provider", "auto"),
                    )
                    for k, v in p["tasks"].items()
                },
            )
            for p in profiles
        ],
        available_models=available_models,
        display_names=display_names or {},
        model_thinking_support=thinking_support,
    )


@router.get("/task-models", response_model=TaskModelsResponse)
def get_task_models_config() -> TaskModelsResponse:
    with db_session() as conn:
        raw = get_setting(conn, "task_models", DEFAULT_TASK_MODELS)
        global_models = sanitize_models(get_setting(conn, "model_priority", DEFAULT_MODELS))
        display_names = _load_model_display_names(conn)
        thinking_support = get_merged_model_thinking_support(conn)

    normalized = _normalize_task_map(raw if isinstance(raw, dict) else None)
    tasks: dict[str, TaskModelAssignment] = {}
    all_available: list[str] = list(global_models)
    for key, cfg in normalized.items():
        tasks[key] = TaskModelAssignment(
            primary=cfg["primary"],
            fallbacks=cfg["fallbacks"],
            thinking_level=cfg.get("thinking_level", "auto"),
            provider=cfg.get("provider", "auto"),
        )
        all_available.append(cfg["primary"])
        all_available.extend(cfg["fallbacks"])

    return TaskModelsResponse(
        tasks=tasks,
        available_models=sanitize_models(all_available),
        display_names=display_names,
        model_thinking_support=thinking_support,
    )


@router.put("/task-models", response_model=TaskModelsResponse)
def update_task_models_config(payload: TaskModelsUpdatePayload) -> TaskModelsResponse:
    with db_session() as conn:
        existing_raw = get_setting(conn, "task_models", DEFAULT_TASK_MODELS)
        next_map: dict[str, dict[str, Any]] = {}
        for key in TASK_MODEL_KEYS:
            if key in payload.tasks:
                cfg = payload.tasks[key]
                primary = cfg.primary.strip()
                if not primary:
                    raise HTTPException(
                        status_code=422,
                        detail=f"Model ưu tiên cho tác vụ '{key}' không được để trống.",
                    )
                fallbacks = [m for m in sanitize_models(cfg.fallbacks) if m != primary]
                next_map[key] = {
                    "primary": primary,
                    "fallbacks": fallbacks,
                    "thinking_level": cfg.thinking_level,
                    "provider": cfg.provider,
                }
            else:
                prev = existing_raw.get(key) if isinstance(existing_raw, dict) else None
                next_map[key] = prev if isinstance(prev, dict) else dict(DEFAULT_TASK_MODELS[key])
        set_setting(conn, "task_models", next_map)
        # Keep active profile synchronized when updating via legacy endpoint
        active_id, profiles, _avail = _load_profiles_state(conn)
        for p in profiles:
            if p["id"] == active_id:
                p["tasks"] = next_map
                break
        set_setting(conn, "task_model_profiles", profiles)
    return get_task_models_config()


@router.get("/task-model-profiles", response_model=TaskModelProfilesResponse)
def get_task_model_profiles() -> TaskModelProfilesResponse:
    with db_session() as conn:
        active_id, profiles, avail = _load_profiles_state(conn)
        display_names = _load_model_display_names(conn)
    return _profiles_to_response(active_id, profiles, avail, display_names)


@router.post(
    "/task-model-profiles",
    response_model=TaskModelProfilesResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_task_model_profile(
    payload: TaskModelProfileCreate,
) -> TaskModelProfilesResponse:
    with db_session() as conn:
        active_id, profiles, _avail = _load_profiles_state(conn)
        if any(p["name"].lower() == payload.name.lower() for p in profiles):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Hồ sơ '{payload.name}' đã tồn tại.",
            )

        base_tasks: dict[str, dict[str, Any]]
        if payload.tasks is not None:
            base_tasks = _normalize_task_map(
                {k: v.model_dump() for k, v in payload.tasks.items()}
            )
        else:
            source_id = payload.clone_from_profile_id or active_id
            src = next((p for p in profiles if p["id"] == source_id), profiles[0])
            base_tasks = _normalize_task_map(src["tasks"])

        slug_base = "".join(
            ch if ch.isalnum() else "_" for ch in payload.name.lower()
        ).strip("_")[:24] or "profile"
        new_id = f"prof_{slug_base}"
        suffix = 2
        existing_ids = {p["id"] for p in profiles}
        while new_id in existing_ids:
            new_id = f"prof_{slug_base}_{suffix}"
            suffix += 1

        profiles.append(
            {
                "id": new_id,
                "name": payload.name,
                "is_builtin": False,
                "is_protected": False,
                "tasks": base_tasks,
            }
        )
        set_setting(conn, "task_model_profiles", profiles)
        set_setting(conn, "active_task_profile_id", new_id)
        set_setting(conn, "task_models", base_tasks)
        active_id, profiles, avail = _load_profiles_state(conn)
    return _profiles_to_response(active_id, profiles, avail)


@router.put("/task-model-profiles/{profile_id}", response_model=TaskModelProfilesResponse)
def update_task_model_profile(
    profile_id: str, payload: TaskModelProfileUpdate
) -> TaskModelProfilesResponse:
    with db_session() as conn:
        active_id, profiles, _avail = _load_profiles_state(conn)
        target = next((p for p in profiles if p["id"] == profile_id), None)
        if target is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy hồ sơ phân bổ Model.")

        if payload.name is not None and payload.name != target["name"]:
            if any(
                p["id"] != profile_id and p["name"].lower() == payload.name.lower()
                for p in profiles
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Hồ sơ '{payload.name}' đã tồn tại.",
                )
            target["name"] = payload.name

        if payload.tasks is not None:
            next_tasks: dict[str, dict[str, Any]] = {}
            for key in TASK_MODEL_KEYS:
                if key in payload.tasks:
                    cfg = payload.tasks[key]
                    primary = cfg.primary.strip()
                    if not primary:
                        raise HTTPException(
                            status_code=422,
                            detail=f"Model ưu tiên cho tác vụ '{key}' không được để trống.",
                        )
                    fallbacks = [m for m in sanitize_models(cfg.fallbacks) if m != primary]
                    next_tasks[key] = {
                        "primary": primary,
                        "fallbacks": fallbacks,
                        "thinking_level": cfg.thinking_level,
                        "provider": cfg.provider,
                    }
                else:
                    next_tasks[key] = dict(target["tasks"].get(key, DEFAULT_TASK_MODELS[key]))
            target["tasks"] = next_tasks

        set_setting(conn, "task_model_profiles", profiles)
        if profile_id == active_id:
            set_setting(conn, "task_models", target["tasks"])
        active_id, profiles, avail = _load_profiles_state(conn)
    return _profiles_to_response(active_id, profiles, avail)


@router.post(
    "/task-model-profiles/{profile_id}/activate",
    response_model=TaskModelProfilesResponse,
)
def activate_task_model_profile(profile_id: str) -> TaskModelProfilesResponse:
    with db_session() as conn:
        _active_id, profiles, _avail = _load_profiles_state(conn)
        target = next((p for p in profiles if p["id"] == profile_id), None)
        if target is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy hồ sơ phân bổ Model.")
        set_setting(conn, "active_task_profile_id", profile_id)
        set_setting(conn, "task_models", target["tasks"])
        active_id, profiles, avail = _load_profiles_state(conn)
    return _profiles_to_response(active_id, profiles, avail)


@router.delete(
    "/task-model-profiles/{profile_id}",
    response_model=TaskModelProfilesResponse,
)
def delete_task_model_profile(profile_id: str) -> TaskModelProfilesResponse:
    with db_session() as conn:
        active_id, profiles, _avail = _load_profiles_state(conn)
        target = next((p for p in profiles if p["id"] == profile_id), None)
        if target is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy hồ sơ phân bổ Model.")
        if target.get("is_protected") or target["id"] in ("custom", "economy", "quality"):
            raise HTTPException(
                status_code=400,
                detail="Không thể xóa hồ sơ mặc định hoặc Cấu hình của tôi.",
            )
        remaining = [p for p in profiles if p["id"] != profile_id]
        set_setting(conn, "task_model_profiles", remaining)
        if active_id == profile_id:
            fallback = next((p for p in remaining if p["id"] == "custom"), remaining[0])
            set_setting(conn, "active_task_profile_id", fallback["id"])
            set_setting(conn, "task_models", fallback["tasks"])
        active_id, profiles, avail = _load_profiles_state(conn)
    return _profiles_to_response(active_id, profiles, avail)


# ---------- Quota Slots ----------

@router.get("/quota", response_model=QuotaStatusResponse)
def get_quota_slots() -> QuotaStatusResponse:
    raw_slots = gemini_pool.get_quota_status()
    slots = [QuotaSlotResponse(**item) for item in raw_slots]
    summary = QuotaSummary(
        total=len(slots),
        active=sum(1 for s in slots if s.is_active_slot),
        ready=sum(1 for s in slots if s.is_active_slot and s.status == "ready"),
        cooldown=sum(1 for s in slots if s.is_active_slot and s.status == "cooldown"),
        daily_exhausted=sum(
            1 for s in slots if s.is_active_slot and s.status == "daily_exhausted"
        ),
        session_disabled=sum(
            1 for s in slots if s.is_active_slot and s.status == "session_disabled"
        ),
    )
    return QuotaStatusResponse(slots=slots, summary=summary)


@router.post("/quota/reset", response_model=QuotaResetResponse)
def reset_quota_slots(payload: QuotaResetRequest | None = None) -> QuotaResetResponse:
    slot_id = payload.slot_id if payload else None
    reset_count = gemini_pool.reset_quota(slot_id=slot_id)
    updated_slots = [QuotaSlotResponse(**item) for item in gemini_pool.get_quota_status()]
    return QuotaResetResponse(reset_count=reset_count, slots=updated_slots)


# ---------- AI Sources (Gemini API, Antigravity CLI, Web Translate) ----------

@router.get("/ai-sources", response_model=AiSourcesConfig)
def get_ai_sources_config() -> AiSourcesConfig:
    with db_session() as conn:
        cfg = load_ai_sources_config(conn)
    return AiSourcesConfig(**cfg)


@router.put("/ai-sources", response_model=AiSourcesConfig)
def update_ai_sources_config(payload: AiSourcesConfig) -> AiSourcesConfig:
    data = payload.model_dump()
    data["agy_path"] = (data.get("agy_path") or "").strip()
    data["web_ai_url"] = (data.get("web_ai_url") or DEFAULT_AI_SOURCES_CONFIG["web_ai_url"]).strip()
    data["web_file_attach_instruction"] = (
        data.get("web_file_attach_instruction")
        or DEFAULT_AI_SOURCES_CONFIG["web_file_attach_instruction"]
    ).strip()
    with db_session() as conn:
        set_setting(conn, "ai_sources", data)
        merged = load_ai_sources_config(conn)
    return AiSourcesConfig(**merged)


@router.get("/agy/status", response_model=AgyStatusResponse)
def get_agy_cli_status(custom_path: str | None = None) -> AgyStatusResponse:
    with db_session() as conn:
        cfg = load_ai_sources_config(conn)
    path_to_probe = custom_path if custom_path is not None else str(cfg.get("agy_path") or "")
    info = probe_agy_status(custom_path=path_to_probe)
    return AgyStatusResponse(**info)


# ---------- LAN Access (Phone on Same Wi-Fi) ----------

def _build_lan_settings_response(cfg: dict[str, Any], port: int) -> LanSettingsResponse:
    ips = get_lan_ipv4_addresses()
    urls = [f"http://{ip}:{port}" for ip in ips]
    primary_url = urls[0] if urls else f"http://127.0.0.1:{port}"
    qr_svg = generate_qr_svg(primary_url) if primary_url else ""
    return LanSettingsResponse(
        enabled=bool(cfg.get("enabled", False)),
        pin=str(cfg.get("pin") or ""),
        lan_urls=urls,
        primary_url=primary_url,
        qr_svg=qr_svg,
        port=port,
    )


@router.get("/lan", response_model=LanSettingsResponse)
def get_lan_settings(request: Request) -> LanSettingsResponse:
    port = request.url.port or 8000
    with db_session() as conn:
        cfg = load_lan_config(conn)
    return _build_lan_settings_response(cfg, port)


@router.put("/lan", response_model=LanSettingsResponse)
def update_lan_settings(request: Request, payload: LanSettingsUpdate) -> LanSettingsResponse:
    port = request.url.port or 8000
    with db_session() as conn:
        try:
            cfg = save_lan_config(
                conn,
                enabled=payload.enabled,
                pin=payload.pin,
                regenerate_pin=payload.regenerate_pin,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
    return _build_lan_settings_response(cfg, port)


# ---------- LAN PIN Authentication Routes ----------

@lan_auth_router.get("/status", response_model=LanAuthStatusResponse)
def get_lan_auth_status(request: Request) -> LanAuthStatusResponse:
    client_host = request.client.host if request.client else None
    loopback = is_loopback_host(client_host)
    with db_session() as conn:
        cfg = load_lan_config(conn)
    lan_enabled = bool(cfg.get("enabled", False))
    if loopback:
        return LanAuthStatusResponse(
            is_loopback=True,
            lan_enabled=lan_enabled,
            authenticated=True,
            requires_pin=False,
        )
    token = request.cookies.get(LAN_COOKIE_NAME)
    authed = bool(lan_enabled and is_lan_session_valid(token, cfg))
    return LanAuthStatusResponse(
        is_loopback=False,
        lan_enabled=lan_enabled,
        authenticated=authed,
        requires_pin=bool(lan_enabled and not authed),
    )


@lan_auth_router.post("/verify", response_model=LanAuthStatusResponse)
def verify_lan_pin_route(
    request: Request, response: Response, payload: LanPinVerifyRequest
) -> LanAuthStatusResponse:
    with db_session() as conn:
        cfg = load_lan_config(conn)
    if not bool(cfg.get("enabled", False)):
        raise HTTPException(
            status_code=403,
            detail="Truy cập qua mạng LAN đang tắt trên máy tính chủ.",
        )
    if not verify_lan_pin(payload.pin, cfg):
        raise HTTPException(
            status_code=401,
            detail="Mã PIN không chính xác. Vui lòng kiểm tra lại mã PIN trên máy tính.",
        )
    token = make_lan_session_token(cfg)
    response.set_cookie(
        key=LAN_COOKIE_NAME,
        value=token,
        max_age=LAN_SESSION_TTL_SEC,
        httponly=True,
        samesite="lax",
        secure=False,
        path="/",
    )
    client_host = request.client.host if request.client else None
    return LanAuthStatusResponse(
        is_loopback=is_loopback_host(client_host),
        lan_enabled=True,
        authenticated=True,
        requires_pin=False,
    )


@lan_auth_router.post("/logout")
def logout_lan_session(response: Response) -> dict[str, bool]:
    response.delete_cookie(key=LAN_COOKIE_NAME, path="/")
    return {"ok": True}
