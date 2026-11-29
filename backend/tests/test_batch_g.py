"""Batch G backend tests:
1. 3-block prompt structure ([VAI TRÒ]/[NHIỆM VỤ]/[VĂN PHONG] never missing), <PAIR locked="true">,
   core translation rules, Web prompt (<CHAPTER_TITLE> + ===TITLE===/===CONTENT===/===END===),
   and Web import marker parser (with extraneous chatter stripping, optional title update, and fallback).
2. 6 built-in curated Prompt Presets with descriptions + safe migration.
3. Sensitive Masks bulk-delete & bulk-update (language + scope with conflict merge).
4. Enhanced DOCX/EPUB chapter heading detection & auto_split_long at paragraph boundaries.
5. Task Model Routing Profiles CRUD & activation without overwriting "Cấu hình của tôi".
"""
from __future__ import annotations

import io
import sys
from pathlib import Path

from docx import Document
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.core import database
from app.main import app


def _setup_isolated_db(monkeypatch, tmp_path: Path) -> Path:
    db_file = tmp_path / "batch_g_test.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    database.init_db(db_file)
    return db_file


def test_six_curated_prompt_presets_and_descriptions(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    res = client.get("/api/presets")
    assert res.status_code == 200
    presets = res.json()
    names = {p["name"] for p in presets}
    expected = {
        "Sát nguyên tác",
        "Cân bằng chuẩn mực",
        "Văn chương giàu cảm xúc",
        "Light Novel Nhật hiện đại",
        "Tiên hiệp / Huyền huyễn Trung",
        "Hunter / Hệ thống Hàn",
    }
    assert expected.issubset(names)
    for p in presets:
        if p["name"] in expected:
            assert p["description"].strip() != ""
            assert p["role_prompt"].strip() != ""
            assert p["task_prompt"].strip() != ""
            assert p["style_prompt"].strip() != ""
            assert "[VAI TRÒ]" in p["content"]
            assert "[NHIỆM VỤ]" in p["content"]
            assert "[VĂN PHONG]" in p["content"]


def test_web_prompt_three_blocks_locked_pairs_and_marker_parser(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    # Create series with only role_prompt set -> backend MUST still guarantee [NHIỆM VỤ] & [VĂN PHONG]
    s = client.post(
        "/api/series",
        json={
            "title": "Hệ Thống Hắc Ám",
            "source_lang": "ko",
            "translation_mode": "hybrid",
            "role_prompt": "Dịch giả tiểu thuyết mạng Hàn Quốc chuyên nghiệp.",
        },
    ).json()
    v = client.post(
        f"/api/series/{s['id']}/volumes",
        json={"volume_number": 1, "title": "Quyển 1"},
    ).json()

    with database.db_session() as conn:
        ch_id = conn.execute(
            """
            INSERT INTO chapters (volume_id, chapter_index, title, raw_text, status)
            VALUES (?, 1, 'Chapter 1: Awakening', ?, 'pending')
            """,
            (v["id"], "Jinwoo nhìn Cha Haein và mỉm cười.\n\n![image:hero.jpg](images/hero.jpg)\n\nTrận chiến bắt đầu."),
        ).lastrowid
        c1 = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, 'Jinwoo', 'Jinwoo')",
            (s["id"],),
        ).lastrowid
        c2 = conn.execute(
            "INSERT INTO characters (series_id, canonical_name, display_name) VALUES (?, 'Cha Haein', 'Cha Haein')",
            (s["id"],),
        ).lastrowid
        conn.execute(
            """
            INSERT INTO relationships (series_id, source_char_id, target_char_id, pair_pronoun, is_locked, needs_review)
            VALUES (?, ?, ?, 'Tôi-Cô', 1, 0)
            """,
            (s["id"], c1, c2),
        )

    wp_res = client.post(
        f"/api/chapters/{ch_id}/web-prompt",
        json={"mode": "hybrid"},
    )
    assert wp_res.status_code == 200, wp_res.text
    wp = wp_res.json()
    combined = wp["combined_prompt"]

    # Exact 3 blocks
    assert "=== SYSTEM INSTRUCTIONS ===" in combined
    assert "=== INPUT TO TRANSLATE ===" in combined
    assert "=== OUTPUT REQUIREMENT ===" in combined

    # All 3 sections guaranteed even when series only provided role_prompt
    assert "[VAI TRÒ]" in wp["system_instruction"]
    assert "[NHIỆM VỤ]" in wp["system_instruction"]
    assert "[VĂN PHONG]" in wp["system_instruction"]
    assert "[QUY TẮC CỐT LÕI DỊCH THUẬT]" in wp["system_instruction"]

    # Locked relationship explicitly flagged in <BOOK_CONTEXT>
    assert 'locked="true"' in wp["user_prompt"]
    assert "ĐÃ KHÓA" in wp["user_prompt"]

    # <CHAPTER_TITLE> and output markers present
    assert "<CHAPTER_TITLE>Chapter 1: Awakening</CHAPTER_TITLE>" in wp["user_prompt"]
    assert "===TITLE===" in combined
    assert "===CONTENT===" in combined
    assert "===END===" in combined

    # 1. Import with full markers + extraneous AI chatter before/after
    noisy_ai_reply = (
        "Dạ đây là bản dịch theo yêu cầu của bạn:\n\n"
        "===TITLE===\n"
        "Chương 1: Thức Tỉnh\n"
        "===CONTENT===\n"
        "Jinwoo nhìn Cha Haein và khẽ mỉm cười.\n\n"
        "[[IMAGE_001]]\n\n"
        "Trận chiến chính thức mở màn.\n"
        "===END===\n\n"
        "Bạn có muốn mình dịch tiếp chương 2 không?"
    )
    imp_res = client.post(
        f"/api/chapters/{ch_id}/web-import",
        json={
            "translated_text": noisy_ai_reply,
            "protected_images": wp["protected_images"],
            "update_title": True,
        },
    )
    assert imp_res.status_code == 200, imp_res.text
    imp = imp_res.json()
    assert imp["marker_parsed"] is True
    assert imp["extracted_title"] == "Chương 1: Thức Tỉnh"
    assert imp["title_updated"] is True
    assert imp["restored_images_count"] == 1
    assert imp["missing_images_count"] == 0

    ch_detail = client.get(f"/api/chapters/{ch_id}").json()
    assert ch_detail["title"] == "Chương 1: Thức Tỉnh"
    assert "Dạ đây là bản dịch" not in ch_detail["translated_text"]
    assert "dịch tiếp chương 2" not in ch_detail["translated_text"]
    assert "![image:hero.jpg](images/hero.jpg)" in ch_detail["translated_text"]

    # 2. Fallback when AI forgets markers
    fb_res = client.post(
        f"/api/chapters/{ch_id}/web-import",
        json={
            "translated_text": "```\nBản dịch không có marker nhưng vẫn lưu an toàn.\n[[IMAGE_001]]\n```",
            "protected_images": wp["protected_images"],
            "update_title": True,
        },
    )
    assert fb_res.status_code == 200
    fb = fb_res.json()
    assert fb["marker_parsed"] is False
    assert fb["title_updated"] is False
    assert fb["restored_images_count"] == 1


def test_sensitive_masks_bulk_update_and_delete(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    s = client.post(
        "/api/series",
        json={"title": "Test Masks", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()

    m1 = client.post(
        "/api/masks",
        json={"series_id": None, "source_lang": "ja", "raw_phrase": "A", "safe_replacement": "a1"},
    ).json()
    m2 = client.post(
        "/api/masks",
        json={"series_id": None, "source_lang": "ja", "raw_phrase": "B", "safe_replacement": "b1"},
    ).json()
    # Conflicting entry already in series scope for phrase "A"
    m3 = client.post(
        "/api/masks",
        json={"series_id": s["id"], "source_lang": "all", "raw_phrase": "A", "safe_replacement": "old_a"},
    ).json()

    # Bulk update language + move m1 & m2 to series scope (m1 merges safely into m3!)
    upd = client.post(
        "/api/masks/bulk-update",
        json={
            "mask_ids": [m1["id"], m2["id"]],
            "source_lang": "ko",
            "update_scope": True,
            "series_id": s["id"],
        },
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["updated"] == 2
    assert upd.json()["merged"] == 1

    remaining = client.get("/api/masks", params={"series_id": s["id"], "include_global": False}).json()
    assert len(remaining) == 2
    assert all(r["source_lang"] == "ko" and r["series_id"] == s["id"] for r in remaining)

    # Bulk delete
    del_res = client.post(
        "/api/masks/bulk-delete",
        json={"mask_ids": [r["id"] for r in remaining]},
    )
    assert del_res.status_code == 200
    assert del_res.json()["deleted"] == 2
    assert client.get("/api/masks").json() == []


def test_docx_heading_detection_and_auto_split_long_chapters(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    s = client.post(
        "/api/series",
        json={"title": "DOCX Split Test", "source_lang": "zh", "translation_mode": "hybrid"},
    ).json()
    v = client.post(
        f"/api/series/{s['id']}/volumes",
        json={"volume_number": 1, "title": "Quyển 1"},
    ).json()

    doc = Document()
    doc.add_heading("Hồi 1: Khởi hành", level=1)
    # Create 4 paragraphs of ~400 chars each (~1600 chars total > 1000 threshold)
    for idx in range(4):
        doc.add_paragraph(f"Đoạn văn số {idx + 1} " + ("nội dung truyện dài " * 20))
    doc.add_paragraph("Hồi 2: Gặp gỡ")
    doc.add_paragraph("Chương ngắn thứ hai chỉ có một đoạn ngắn gọn.")

    buf = io.BytesIO()
    doc.save(buf)
    docx_bytes = buf.getvalue()

    # 1. With auto_split_long=True and threshold=1000 -> Hồi 1 splits cleanly on paragraph boundary
    res = client.post(
        f"/api/volumes/{v['id']}/import",
        files={"file": ("novel.docx", docx_bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
        data={
            "split_mode": "epub_chapters",
            "auto_split_long": "true",
            "long_chapter_threshold": "1000",
            "replace_existing": "true",
        },
    )
    assert res.status_code == 201, res.text
    chapters = res.json()["chapters"]
    assert len(chapters) == 3
    assert chapters[0]["title"] == "Hồi 1: Khởi hành"
    assert chapters[1]["title"] == "Hồi 1: Khởi hành (Phần 2)"
    assert chapters[2]["title"] == "Hồi 2: Gặp gỡ"

    # 2. With auto_split_long=False -> keeps exactly 2 original chapters
    res2 = client.post(
        f"/api/volumes/{v['id']}/import",
        files={"file": ("novel.docx", docx_bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
        data={
            "split_mode": "epub_chapters",
            "auto_split_long": "false",
            "replace_existing": "true",
        },
    )
    assert res2.status_code == 201
    assert len(res2.json()["chapters"]) == 2


def test_task_model_profiles_preserve_custom_profile(monkeypatch, tmp_path):
    _setup_isolated_db(monkeypatch, tmp_path)
    client = TestClient(app)

    init_res = client.get("/api/settings/task-model-profiles")
    assert init_res.status_code == 200
    data = init_res.json()
    assert data["active_profile_id"] == "custom"
    ids = {p["id"] for p in data["profiles"]}
    assert {"custom", "economy", "quality"}.issubset(ids)

    # Customize "Cấu hình của tôi" (custom)
    custom_tasks = next(p["tasks"] for p in data["profiles"] if p["id"] == "custom")
    custom_tasks["translate_main"] = {"primary": "gemini-4-hydrogen", "fallbacks": ["gemini-3.8-flash"]}
    upd_res = client.put(
        "/api/settings/task-model-profiles/custom",
        json={"tasks": custom_tasks},
    )
    assert upd_res.status_code == 200

    # Switch to "economy" -> active changes, task_models updates, BUT "custom" is NEVER overwritten!
    act_eco = client.post("/api/settings/task-model-profiles/economy/activate")
    assert act_eco.status_code == 200
    assert act_eco.json()["active_profile_id"] == "economy"
    active_tm = client.get("/api/settings/task-models").json()["tasks"]
    assert active_tm["translate_main"]["primary"] == "gemini-3.6-flash"

    # Switch back to "custom" -> user's gemini-4-hydrogen is still intact!
    act_custom = client.post("/api/settings/task-model-profiles/custom/activate")
    assert act_custom.status_code == 200
    custom_after = next(p for p in act_custom.json()["profiles"] if p["id"] == "custom")
    assert custom_after["tasks"]["translate_main"]["primary"] == "gemini-4-hydrogen"

    # Create a new custom profile, rename it, and delete it
    created = client.post(
        "/api/settings/task-model-profiles",
        json={"name": "Dịch nhanh đêm khuya", "clone_from_profile_id": "economy"},
    )
    assert created.status_code == 201
    new_pid = created.json()["active_profile_id"]

    renamed = client.put(
        f"/api/settings/task-model-profiles/{new_pid}",
        json={"name": "Dịch tốc độ cao"},
    )
    assert renamed.status_code == 200
    assert any(p["id"] == new_pid and p["name"] == "Dịch tốc độ cao" for p in renamed.json()["profiles"])

    # Built-in / custom cannot be deleted
    assert client.delete("/api/settings/task-model-profiles/custom").status_code == 400
    assert client.delete("/api/settings/task-model-profiles/economy").status_code == 400

    # Custom user-created profile can be deleted and falls back cleanly
    deleted = client.delete(f"/api/settings/task-model-profiles/{new_pid}")
    assert deleted.status_code == 200
    assert all(p["id"] != new_pid for p in deleted.json()["profiles"])
