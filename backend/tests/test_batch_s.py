"""Comprehensive unit & API tests for Batch S (Đợt S):
- 8 upgraded built-in presets + safe non-destructive migration preserving user-edited presets
- POST /api/presets/suggest (Prompt Suggestion from Sample Chapter / Pasted text)
- Web Translate ===TITLE===/===CONTENT===/===END=== parser (+ ### backward compatibility + stray marker stripping)
- Per-model ThinkingConfig resolution & GeminiPool thinking_level dispatch
- Antigravity CLI (agy_provider) & AIRouter provider dispatch (mocked subprocess)
- AI Sources settings (GET/PUT /api/settings/ai-sources) + TaskModelAssignment thinking_level & provider persistence
- Pure-Python QR SVG generator + LAN Guard Middleware (loopback bypass, LAN disabled 403, PIN required 401, verify cookie 200, PIN change invalidation)
- Optimistic concurrency guard (expected_updated_at -> 409 Conflict)
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.agy_provider import generate_with_agy
from app.core.ai_router import AIRouter
from app.core.database import (
    DEFAULT_PROMPT_PRESETS,
    db_session,
    init_db,
    resolve_thinking_level_for_model,
    seed_default_presets,
)
from app.core.gemini_pool import GeminiPool, PoolResponse
from app.core.lan_auth import LAN_COOKIE_NAME, save_lan_config
from app.core.qr_svg import generate_qr_matrix, generate_qr_svg
from app.main import create_app
from app.services.translator_service import (
    build_chapter_web_prompt,
    parse_web_translation_markers,
    suggest_prompt_from_sample,
)


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_file = tmp_path / "test_batch_s.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)
    return db_file


@pytest.fixture()
def client(isolated_db: Path) -> TestClient:
    app = create_app()
    with TestClient(app) as tc:
        yield tc


# ---------- 1. Upgraded 8 Presets & Safe Migration ----------


def test_eight_default_presets_with_guardrails_and_safe_migration(isolated_db: Path) -> None:
    assert len(DEFAULT_PROMPT_PRESETS) == 11
    names = {p["name"] for p in DEFAULT_PROMPT_PRESETS}
    assert "LN-VN Nhật chuẩn" in names
    assert "Nhật Tự Do (Freeform)" in names
    for p in DEFAULT_PROMPT_PRESETS:
        assert p["description"].strip(), f"Preset {p['name']} must have non-empty description"
        assert "một cách" in p["style_prompt"] or "thành ngữ" in p["style_prompt"]

    # Insert a user-customized preset and modify a built-in preset by hand -> re-seeding must NOT overwrite either
    with db_session(isolated_db) as conn:
        conn.execute(
            "UPDATE prompt_presets SET style_prompt = 'USER CUSTOM STYLE' WHERE name = 'Sát nguyên tác'"
        )
        conn.execute(
            """
            INSERT INTO prompt_presets (name, source_lang, mode, description, content, role_prompt, task_prompt, style_prompt)
            VALUES ('LMS Gamer', 'ko', 'hybrid', 'Custom', 'Custom content', 'Role', 'Task', 'Style')
            """
        )
        seed_default_presets(conn)
        edited = conn.execute(
            "SELECT style_prompt FROM prompt_presets WHERE name = 'Sát nguyên tác'"
        ).fetchone()
        custom = conn.execute(
            "SELECT name, style_prompt FROM prompt_presets WHERE name = 'LMS Gamer'"
        ).fetchone()

    assert edited["style_prompt"] == "USER CUSTOM STYLE"
    assert custom is not None and custom["style_prompt"] == "Style"


# ---------- 2. Web Markers === + ### Backward Compatibility ----------


def test_web_markers_prioritize_equals_and_keep_hash_compat() -> None:
    raw_eq = (
        "Xin chào! Đây là bản dịch:\n"
        "===TITLE===\n"
        "Chương 1: Bình minh mới\n"
        "===CONTENT===\n"
        "### Tiêu đề phụ trong truyện\n"
        "“Đi thôi nào,” cô nói.\n"
        "===END===\n"
        "Bạn có muốn dịch tiếp không?"
    )
    title, body, parsed = parse_web_translation_markers(raw_eq)
    assert parsed is True
    assert title == "Chương 1: Bình minh mới"
    assert "### Tiêu đề phụ trong truyện" in body
    assert "===END===" not in body
    assert "Bạn có muốn dịch tiếp" not in body

    raw_hash = (
        "###TITLE###\n"
        "Chương 2: Hồi ức\n"
        "###CONTENT###\n"
        "Nội dung bản dịch cũ.\n"
        "###END###"
    )
    t2, b2, p2 = parse_web_translation_markers(raw_hash)
    assert p2 is True
    assert t2 == "Chương 2: Hồi ức"
    assert b2 == "Nội dung bản dịch cũ."


def test_web_prompt_contains_equals_markers_not_hash_headers(isolated_db: Path) -> None:
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Test', 'ja', 'freeform')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        ch_id = conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 1, 'Ch1', 'おはようございます。')",
            (v_id,),
        ).lastrowid

    pkg = build_chapter_web_prompt(int(ch_id), db_path=isolated_db)
    assert "===TITLE===" in pkg["combined_prompt"]
    assert "===CONTENT===" in pkg["combined_prompt"]
    assert "===END===" in pkg["combined_prompt"]
    assert "###TITLE###" not in pkg["combined_prompt"]


# ---------- 3. Prompt Suggestion from Sample ----------


class _FakeSuggestPool:
    def __init__(self, reply: str) -> None:
        self.reply = reply
        self.calls: list[dict[str, Any]] = []

    def generate_content(self, prompt: str, **kwargs: Any) -> PoolResponse:
        self.calls.append({"prompt": prompt, **kwargs})
        return PoolResponse(
            text=self.reply,
            slot_id="FAKE:gemini-3.8-flash",
            key_name="FAKE",
            model_id="gemini-3.8-flash",
            attempts=1,
        )


def test_suggest_prompt_from_sample_reads_early_chapters(isolated_db: Path) -> None:
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Dark Dungeon', 'ko', 'hybrid')"
        ).lastrowid
        v_id = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Tập 1')",
            (s_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, raw_text) VALUES (?, 1, 'Mở đầu', '[Hệ thống đã kích hoạt]')",
            (v_id,),
        )

    fake_json = json.dumps(
        {
            "suggested_name": "Dark Dungeon Hệ thống",
            "description": "Hầm ngục u ám kèm khung thông báo sắc gọn.",
            "role_prompt": "Bạn là dịch giả chuyên dòng hầm ngục sinh tồn.",
            "task_prompt": "Giữ nguyên bố cục khung [Hệ thống].",
            "style_prompt": "Văn phong dứt khoát, không chế thành ngữ lạ.",
        },
        ensure_ascii=False,
    )
    pool = _FakeSuggestPool(fake_json)
    res = suggest_prompt_from_sample(
        volume_id=int(v_id),
        genre_hint="Dark fantasy, hệ thống",
        thinking_level="medium",
        pool=pool,  # type: ignore[arg-type]
        db_path=isolated_db,
    )
    assert res["suggested_name"] == "Dark Dungeon Hệ thống"
    assert "[Hệ thống]" in res["task_prompt"]
    assert len(pool.calls) == 1
    assert "[Hệ thống đã kích hoạt]" in pool.calls[0]["prompt"]
    assert pool.calls[0]["thinking_level"] == "medium"


# ---------- 4. Per-Model Thinking Level & GeminiPool ThinkingConfig ----------


def test_resolve_thinking_level_per_model() -> None:
    assert resolve_thinking_level_for_model("gemini-4-hydrogen", "xhigh") == "XHIGH"
    assert resolve_thinking_level_for_model("gemini-4-hydrogen", "minimal") is None  # unsupported -> omit safely
    assert resolve_thinking_level_for_model("gemini-3.8-flash", "high") == "HIGH"
    assert resolve_thinking_level_for_model("gemini-3.8-flash", "xhigh") is None
    assert resolve_thinking_level_for_model("gemini-3.6-flash", "minimal") == "MINIMAL"
    assert resolve_thinking_level_for_model("gemini-3.8-flash", "auto") is None
    assert resolve_thinking_level_for_model("gemini-3.5-flash-lite", "high") is None


def test_gemini_pool_attaches_thinking_config_only_for_supported_models(isolated_db: Path) -> None:
    with db_session(isolated_db) as conn:
        conn.execute(
            "INSERT INTO api_keys (name, api_key, is_active) VALUES ('KEY_1', 'sk-test-1234', 1)"
        )

    captured_configs: list[tuple[str, Any]] = []

    class _FakeModelsApi:
        def generate_content(self, *, model: str, contents: str, config: Any = None) -> Any:
            captured_configs.append((model, config))

            class _Resp:
                text = "Xin chào"

            return _Resp()

    class _FakeClient:
        models = _FakeModelsApi()

    pool = GeminiPool(db_path=isolated_db, client_factory=lambda _key: _FakeClient())
    pool.generate_content(
        "Hello",
        models=["gemini-3.8-flash"],
        thinking_level="high",
    )
    pool.generate_content(
        "Hello",
        models=["gemini-3.5-flash-lite"],
        thinking_level="high",
    )

    assert len(captured_configs) == 2
    assert captured_configs[0][0] == "gemini-3.8-flash"
    assert captured_configs[0][1].thinking_config is not None
    assert str(captured_configs[0][1].thinking_config.thinking_level).upper().endswith("HIGH")

    assert captured_configs[1][0] == "gemini-3.5-flash-lite"
    assert captured_configs[1][1] is None or captured_configs[1][1].thinking_config is None


# ---------- 5. Antigravity CLI (agy) & AIRouter ----------


def test_agy_provider_and_ai_router_dispatch(isolated_db: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[dict[str, Any]] = []

    def _fake_runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append({"cmd": cmd, "input": kwargs.get("input"), "timeout": kwargs.get("timeout")})
        return subprocess.CompletedProcess(args=cmd, returncode=0, stdout="Bản dịch từ CLI", stderr="")

    monkeypatch.setattr("app.core.agy_provider.resolve_agy_binary", lambda _custom="": "C:/mock/agy.exe")
    resp = generate_with_agy(
        "Dịch câu này",
        system_instruction="Vai trò dịch giả",
        model_id="gemini-3.8-flash",
        thinking_level="high",
        timeout_sec=120,
        retries=1,
        runner=_fake_runner,
    )
    assert resp.text == "Bản dịch từ CLI"
    assert resp.slot_id == "AGY|gemini-3.8-flash"
    assert "--effort" in calls[0]["cmd"]
    assert "high" in calls[0]["cmd"]
    assert "Dịch câu này" in str(calls[0]["input"])

    # Verify AIRouter routes to agy_cli when provider_override='agy_cli'
    monkeypatch.setattr(
        "app.core.ai_router.generate_with_agy",
        lambda prompt, **_kw: PoolResponse(
            text=f"ROUTED:{prompt[:10]}",
            slot_id="AGY|mock",
            key_name="AGY_CLI",
            model_id="mock",
            attempts=1,
        ),
    )
    router = AIRouter(pool=GeminiPool(db_path=isolated_db))
    routed = router.generate_content("Test router", provider_override="agy_cli", db_path=isolated_db)
    assert routed.slot_id == "AGY|mock"
    assert routed.text == "ROUTED:Test route"


# ---------- 6. AI Sources & TaskModelAssignment API ----------


def test_ai_sources_and_task_models_thinking_persistence(client: TestClient) -> None:
    res = client.get("/api/settings/ai-sources")
    assert res.status_code == 200
    cfg = res.json()
    assert cfg["default_provider"] == "gemini_api"
    assert cfg["web_file_threshold_chars"] == 18000

    cfg["agy_timeout_sec"] = 900
    cfg["web_ai_url"] = "https://gemini.google.com/gem/custom-123"
    upd = client.put("/api/settings/ai-sources", json=cfg)
    assert upd.status_code == 200
    assert upd.json()["agy_timeout_sec"] == 900
    assert upd.json()["web_ai_url"] == "https://gemini.google.com/gem/custom-123"

    # Task models preserve thinking_level & provider
    tm = client.get("/api/settings/task-models").json()["tasks"]
    tm["translate_main"]["primary"] = "gemini-4-hydrogen"
    tm["translate_main"]["thinking_level"] = "xhigh"
    tm["translate_main"]["provider"] = "agy_cli"
    put_tm = client.put("/api/settings/task-models", json={"tasks": tm})
    assert put_tm.status_code == 200
    saved_main = put_tm.json()["tasks"]["translate_main"]
    assert saved_main["thinking_level"] == "xhigh"
    assert saved_main["provider"] == "agy_cli"

    # GET /api/settings/agy/status must return HTTP 200 even when agy is not installed
    agy_st = client.get("/api/settings/agy/status", params={"custom_path": ""})
    assert agy_st.status_code == 200
    agy_body = agy_st.json()
    assert "installed" in agy_body and "binary_path" in agy_body and "models" in agy_body


# ---------- 7. QR SVG & LAN Guard Middleware ----------


def test_pure_python_qr_svg_valid_matrix() -> None:
    url = "http://192.168.1.42:8000"
    mat = generate_qr_matrix(url)
    size = len(mat)
    assert size in (21, 25, 29, 33, 37, 41)
    # Check top-left 7x7 finder outer border is dark
    for i in range(7):
        assert mat[0][i] is True
        assert mat[6][i] is True
        assert mat[i][0] is True
        assert mat[i][6] is True
    svg = generate_qr_svg(url)
    assert svg.startswith("<svg ")
    assert "</svg>" in svg
    assert "<rect " in svg


def test_lan_guard_middleware_loopback_disabled_pin_and_invalidation(isolated_db: Path) -> None:
    app = create_app()

    # 1. Loopback client always bypasses LAN guard even when disabled
    with TestClient(app, client=("127.0.0.1", 50000)) as local_tc:
        assert local_tc.get("/api/series").status_code == 200
        lan_info = local_tc.get("/api/settings/lan").json()
        assert lan_info["enabled"] is False
        assert len(lan_info["pin"]) == 6
        assert "<svg " in lan_info["qr_svg"]

    # 2. Non-loopback client blocked with 403 while LAN disabled
    with TestClient(app, client=("192.168.1.55", 50001)) as phone_tc:
        r_disabled = phone_tc.get("/api/series")
        assert r_disabled.status_code == 403

    # 3. Enable LAN with custom PIN 654321
    with db_session(isolated_db) as conn:
        save_lan_config(conn, enabled=True, pin="654321")

    with TestClient(app, client=("192.168.1.55", 50002)) as phone_tc:
        # Health & auth status allowed
        assert phone_tc.get("/api/health").status_code == 200
        st = phone_tc.get("/api/auth/lan/status").json()
        assert st["requires_pin"] is True
        assert st["authenticated"] is False

        # Protected API returns 401 LAN_PIN_REQUIRED
        r_unauth = phone_tc.get("/api/series")
        assert r_unauth.status_code == 401
        assert r_unauth.json()["detail"] == "LAN_PIN_REQUIRED"

        # Wrong PIN rejected with 401
        r_wrong = phone_tc.post("/api/auth/lan/verify", json={"pin": "000000"})
        assert r_wrong.status_code == 401

        # Correct PIN sets HttpOnly cookie and grants access
        r_ok = phone_tc.post("/api/auth/lan/verify", json={"pin": "654321"})
        assert r_ok.status_code == 200
        assert LAN_COOKIE_NAME in r_ok.cookies
        assert phone_tc.get("/api/series").status_code == 200

        # Changing PIN invalidates existing phone session cookie immediately!
        with db_session(isolated_db) as conn:
            save_lan_config(conn, pin="987654")
        assert phone_tc.get("/api/series").status_code == 401


# ---------- 8. Optimistic Concurrency Guard ----------


def test_save_chapter_translation_optimistic_concurrency(client: TestClient) -> None:
    s = client.post(
        "/api/series",
        json={"title": "Sync Test", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()
    v = client.post(
        f"/api/series/{s['id']}/volumes",
        json={"volume_number": 1, "title": "Tập 1", "volume_summary": "", "rtas_baseline": 3.5},
    ).json()
    ch = client.post(
        f"/api/volumes/{v['id']}/chapters",
        json={"title": "Ch 1", "raw_text": "こんにちは"},
    ).json()

    # First save succeeds
    r1 = client.patch(
        f"/api/chapters/{ch['id']}/translation",
        json={"translated_text": "Xin chào lần 1"},
    )
    assert r1.status_code == 200
    ts1 = r1.json()["updated_at"]

    # Second save with matching expected_updated_at succeeds
    r2 = client.patch(
        f"/api/chapters/{ch['id']}/translation",
        json={"translated_text": "Xin chào lần 2", "expected_updated_at": ts1},
    )
    assert r2.status_code == 200

    # Stale save with old ts1 returns 409 Conflict with server_text & server_updated_at
    r3 = client.patch(
        f"/api/chapters/{ch['id']}/translation",
        json={"translated_text": "Ghi đè cũ", "expected_updated_at": ts1},
    )
    assert r3.status_code == 409
    detail = r3.json()["detail"]
    assert detail["code"] == "TRANSLATION_CONFLICT"
    assert detail["server_text"] == "Xin chào lần 2"
