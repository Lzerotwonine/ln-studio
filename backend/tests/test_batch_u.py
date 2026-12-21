"""Batch U verification tests:
1. Proofread endpoint defaults strictly to status='approved' glossary terms (shared across volumes)
   and only includes status='translated' when include_unapproved=true (always excluding new/ignored).
2. POST /api/settings/models/discover persists model_display_names in app_settings and exposes
   display_names via GET /api/settings/models, /task-models, and /task-model-profiles.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from app.api import settings as settings_api
from app.core.database import db_session, init_db
from app.main import app


def test_proofread_locks_to_approved_terms_by_default(tmp_path: Path, monkeypatch):
    db_file = tmp_path / "proofread_approved_only.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)

    with db_session(db_file) as conn:
        cur = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Test Saga', 'en', 'hybrid')"
        )
        sid = int(cur.lastrowid)
        cur = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
            (sid,),
        )
        _v1 = int(cur.lastrowid)
        cur = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 2, 'Vol 2')",
            (sid,),
        )
        v2 = int(cur.lastrowid)
        cur = conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, translated_text, status)
            VALUES (?, 1, 'Ch 1', ?, ?, 'done')
            """,
            (
                v2,
                "Arthur met Horcrux near Ravenhold and spoke to IgnoredWizard.",
                "Arthur gặp Trường Sinh Linh Giá gần Ravenhold và nói chuyện với IgnoredWizard.",
            ),
        )
        ch_id = int(cur.lastrowid)

        terms = [
            # Approved in Vol 1 -> must appear in Vol 2 proofread by default
            (sid, "Arthur", "arthur", "Arthur", "", "", "", "Character", "approved", 1, 10),
            # Translated (pending approval) -> must NOT appear by default, only when include_unapproved=true
            (sid, "Horcrux", "horcrux", "Trường Sinh Linh Giá", "", "Trường Sinh Linh Giá", "", "Item", "translated", 2, 4),
            # New (untranslated) -> must NEVER appear
            (sid, "Ravenhold", "ravenhold", "", "", "", "", "Location", "new", 2, 2),
            # Ignored -> must NEVER appear
            (sid, "IgnoredWizard", "ignoredwizard", "Pháp sư bị bỏ qua", "", "", "", "Character", "ignored", 1, 1),
        ]
        conn.executemany(
            """
            INSERT INTO glossary_terms
              (series_id, source_term, normalized_key, vi_term, reading, han_viet,
               english_meaning, term_type, status, first_seen_vol, total_freq)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            terms,
        )

    client = TestClient(app)

    # Default mode: ONLY 'approved'
    resp_default = client.get(f"/api/chapters/{ch_id}/proofread")
    assert resp_default.status_code == 200, resp_default.text
    default_terms = {t["source_term"]: t["status"] for t in resp_default.json()["glossary_highlights"]}
    assert default_terms == {"Arthur": "approved"}

    # Explicit include_unapproved=true: 'approved' + 'translated', still excluding 'new' and 'ignored'
    resp_with_unapproved = client.get(
        f"/api/chapters/{ch_id}/proofread",
        params={"include_unapproved": "true"},
    )
    assert resp_with_unapproved.status_code == 200, resp_with_unapproved.text
    expanded_terms = {
        t["source_term"]: t["status"]
        for t in resp_with_unapproved.json()["glossary_highlights"]
    }
    assert expanded_terms == {
        "Arthur": "approved",
        "Horcrux": "translated",
    }
    assert "Ravenhold" not in expanded_terms
    assert "IgnoredWizard" not in expanded_terms


def test_discover_models_persists_display_names_across_endpoints(tmp_path: Path, monkeypatch):
    db_file = tmp_path / "model_display_names.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)

    with db_session(db_file) as conn:
        conn.execute(
            "INSERT INTO api_keys (name, api_key, is_active) VALUES ('KeyMain', 'AIzaSyTESTKEY123', 1)"
        )

    fake_items = [
        SimpleNamespace(
            name="models/gemini-4-carbon",
            display_name="Gemini 4 Carbon",
            description="Next-gen carbon reasoning model",
            input_token_limit=1048576,
            output_token_limit=65536,
            supported_actions=["generateContent"],
        ),
        SimpleNamespace(
            name="models/gemini-3.8-flash",
            display_name="Gemini 3.8 Flash",
            description="Fast balanced model",
            input_token_limit=1048576,
            output_token_limit=65536,
            supported_actions=["generateContent"],
        ),
    ]

    class _FakeGenAIClient:
        def __init__(self) -> None:
            self.models = SimpleNamespace(list=lambda: iter(fake_items))

    monkeypatch.setattr(settings_api, "_build_genai_client", lambda _raw_key: _FakeGenAIClient())

    client = TestClient(app)

    disc_resp = client.post("/api/settings/models/discover")
    assert disc_resp.status_code == 200, disc_resp.text
    disc_data = disc_resp.json()
    ids = [m["id"] for m in disc_data["models"]]
    assert "gemini-4-carbon" in ids

    # Persisted display_names must be returned by /models, /task-models, and /task-model-profiles
    models_resp = client.get("/api/settings/models")
    assert models_resp.status_code == 200
    assert models_resp.json()["display_names"]["gemini-4-carbon"] == "Gemini 4 Carbon"
    assert models_resp.json()["display_names"]["gemini-3.8-flash"] == "Gemini 3.8 Flash"

    task_models_resp = client.get("/api/settings/task-models")
    assert task_models_resp.status_code == 200
    assert task_models_resp.json()["display_names"]["gemini-4-carbon"] == "Gemini 4 Carbon"

    profiles_resp = client.get("/api/settings/task-model-profiles")
    assert profiles_resp.status_code == 200
    assert profiles_resp.json()["display_names"]["gemini-4-carbon"] == "Gemini 4 Carbon"
