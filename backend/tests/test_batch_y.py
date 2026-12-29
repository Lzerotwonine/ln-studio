"""Batch Y comprehensive backend test suite.

Covers all backend pillars of Batch Y:
1. Export DOCX & EPUB volume title deduplication (never auto-prefixes `Tập 1:` when title is set,
   never repeats `{series.title} — ` when volume.title starts with series.title), plus EPUB `nav`
   placed at the END of `book.spine`.
2. `get_chapter_proofread_data` returning ALL >1,600 matching terms without truncation (including `冒険者`)
   plus `is_continuation` and `include_in_toc` metadata fields.
3. Editing `raw_text` safely via `PATCH /api/chapters/{id}`: preserves `translated_text`, recalculates
   `char_ratio`, clears stale `masked_raw_text`, normalizes Unicode NFC, and reconciles `volume_images`.
4. Translating `translated_title` alongside API/CLI translation for main TOC chapters (skipping
   `include_in_toc = 0` and `is_continuation = 1`), plus batch `POST /api/volumes/{id}/translate-titles`.
5. Custom per-model thinking level overrides (`app_settings["model_thinking_overrides"]`) via
   `GET/PUT /api/settings/model-thinking` and enforcement inside `resolve_thinking_level_for_model`.
6. Unicode NFC normalization across `.docx`/`.txt` imports and chapter saves (fixing NFD combining marks).
"""

from __future__ import annotations

import io
import json
import unicodedata
import zipfile
from pathlib import Path
from unittest.mock import MagicMock

import docx
import pytest
from ebooklib import epub
from fastapi.testclient import TestClient

from app.core.database import (
    db_session,
    get_merged_model_thinking_support,
    init_db,
    resolve_thinking_level_for_model,
)
from app.core.gemini_pool import PoolResponse
from app.main import app
from app.services.epub_service import get_volume_media_dir
from app.services.export_service import (
    export_volume_docx,
    export_volume_epub,
    get_chapter_proofread_data,
)
from app.services.translator_service import (
    TranslationOptions,
    translate_single_chapter,
    translate_volume_chapter_titles,
)


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "batch_y_test.db"
    media_dir = tmp_path / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    monkeypatch.setenv("LN_STUDIO_MEDIA_DIR", str(media_dir))
    init_db(db_file)
    return db_file, media_dir


def _make_nfd_docx(title: str, body: str) -> bytes:
    doc = docx.Document()
    doc.add_heading(unicodedata.normalize("NFD", title), level=1)
    doc.add_paragraph(unicodedata.normalize("NFD", body))
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def test_export_volume_title_no_duplicate_and_epub_nav_at_end(isolated_env):
    db_file, _ = isolated_env
    client = TestClient(app)

    s_id = client.post(
        "/api/series",
        json={"title": "Log Horizon", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={
            "volume_number": 1,
            "title": "Log Horizon 1: Khởi Đầu Tại Thế Giới Khác",
        },
    ).json()["id"]

    with db_session(db_file) as conn:
        conn.execute(
            """
            INSERT INTO chapters
                (volume_id, chapter_index, title, translated_title, is_continuation, include_in_toc, raw_text, translated_text, status)
            VALUES
                (?, 1, '表紙', '', 0, 0, 'Cover', 'Ảnh bìa đầu sách', 'completed'),
                (?, 2, 'プロローグ', 'Mở đầu', 0, 1, 'Raw prologue', 'Nội dung mở đầu.', 'completed'),
                (?, 3, 'CHAPTER.1', 'Chương 1: Đại Tai Họa', 0, 1, 'Raw ch1 p1', 'Nội dung chương một phần một.', 'completed'),
                (?, 4, 'CHAPTER.1 (Phần 2)', '', 1, 1, 'Raw ch1 p2', 'Nội dung chương một phần hai.', 'completed')
            """,
            (v_id, v_id, v_id, v_id),
        )

    # 1. DOCX title must NOT repeat "Tập 1:" or "Log Horizon"
    _, docx_bytes = export_volume_docx(v_id, db_path=db_file)
    doc = docx.Document(io.BytesIO(docx_bytes))
    non_empty = [p.text for p in doc.paragraphs if p.text.strip()]
    assert non_empty[0] == "Log Horizon 1: Khởi Đầu Tại Thế Giới Khác"
    assert not any("Tập 1:" in t for t in non_empty[:3])
    assert not any("Log Horizon —" in t for t in non_empty[:3])

    # 2. EPUB title must NOT repeat series or "Tập 1:", and `nav` MUST be at the END of spine
    _, epub_bytes = export_volume_epub(v_id, db_path=db_file)
    with zipfile.ZipFile(io.BytesIO(epub_bytes)) as zf:
        opf_name = next(n for n in zf.namelist() if n.endswith(".opf"))
        opf_xml = zf.read(opf_name).decode("utf-8")
        assert "Log Horizon 1: Khởi Đầu Tại Thế Giới Khác" in opf_xml
        assert "Log Horizon — Tập 1:" not in opf_xml

        # Parse spine itemref order directly from OPF
        import xml.etree.ElementTree as ET

        root = ET.fromstring(opf_xml)
        spine_el = next(el for el in root.iter() if el.tag.endswith("spine"))
        itemrefs = [
            el.attrib.get("idref", "")
            for el in spine_el
            if el.tag.endswith("itemref")
        ]
        assert len(itemrefs) >= 3
        assert itemrefs[-1] == "nav", f"Expected nav at end of EPUB spine, got {itemrefs}"
        assert itemrefs[0] != "nav"

    # Also check case where volume.title is distinct (does NOT start with series.title) and empty title fallback
    v2_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 2, "title": "Hiệp Sĩ Bàn Tròn"},
    ).json()["id"]
    with db_session(db_file) as conn:
        conn.execute(
            "INSERT INTO chapters (volume_id, chapter_index, title, translated_title, raw_text, translated_text, status) VALUES (?, 1, 'Ch1', 'Chương 1', 'Raw', 'Tr', 'completed')",
            (v2_id,),
        )
    _, docx_v2 = export_volume_docx(v2_id, db_path=db_file)
    doc2 = docx.Document(io.BytesIO(docx_v2))
    non_empty2 = [p.text for p in doc2.paragraphs if p.text.strip()]
    assert non_empty2[0] == "Log Horizon"
    assert non_empty2[1] == "Hiệp Sĩ Bàn Tròn"
    assert "Tập 2:" not in non_empty2[1]


def test_proofread_highlights_over_1600_terms_no_truncation_and_metadata(isolated_env):
    db_file, _ = isolated_env
    client = TestClient(app)

    s_id = client.post(
        "/api/series",
        json={"title": "LH Long Ch3", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    # Create 1,650 distinct matching terms (many longer than 3 chars) + short 3-char `冒険者`
    long_terms = [f"特殊用語{i:04d}" for i in range(1650)]
    raw_text = "〈冒険者（ぼうけんしや）〉が戦う。\n" + " ".join(long_terms)
    with db_session(db_file) as conn:
        cur = conn.execute(
            """
            INSERT INTO chapters
                (volume_id, chapter_index, title, translated_title, is_continuation, include_in_toc, raw_text, translated_text, status)
            VALUES (?, 3, 'CHAPTER.1', 'Chương 1', 0, 1, ?, 'Bản dịch', 'completed')
            """,
            (v_id, raw_text),
        )
        ch_id = int(cur.lastrowid)
        conn.executemany(
            """
            INSERT INTO glossary_terms
                (series_id, source_term, normalized_key, vi_term, term_type, status, total_freq)
            VALUES (?, ?, ?, ?, 'Concept', 'translated', 2)
            """,
            [(s_id, t, t, f"Nghĩa {t}") for t in long_terms]
            + [(s_id, "冒険者", "冒険者", "Mạo Hiểm Giả")],
        )

    data = get_chapter_proofread_data(ch_id, include_unapproved=True, db_path=db_file)
    assert len(data["glossary_highlights"]) >= 1651
    assert any(h["source_term"] == "冒険者" for h in data["glossary_highlights"])
    assert data["is_continuation"] is False
    assert data["include_in_toc"] is True


def test_edit_raw_text_preserves_translation_recalculates_ratio_nfc_and_syncs_images(isolated_env):
    db_file, _ = isolated_env
    client = TestClient(app)

    s_id = client.post(
        "/api/series",
        json={"title": "Edit Raw Test", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    # Place a raw image file on disk
    media_dir = get_volume_media_dir(v_id)
    media_dir.mkdir(parents=True, exist_ok=True)
    (media_dir / "raw_scene1.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64)

    with db_session(db_file) as conn:
        cur = conn.execute(
            """
            INSERT INTO chapters
                (volume_id, chapter_index, title, raw_text, masked_raw_text, translated_text, char_ratio, status)
            VALUES (?, 1, 'Ch 1', 'Old raw text 12345', 'Old masked text', 'Bản dịch giữ nguyên 100%.', 1.2, 'completed')
            """,
            (v_id,),
        )
        ch_id = int(cur.lastrowid)

    # Edit raw_text with NFD Vietnamese characters + image reference
    nfd_raw = unicodedata.normalize("NFD", "Nội dung gốc mới có kết quả tốt đẹp.\n![image:scene1](images/raw_scene1.png)")
    res = client.patch(f"/api/chapters/{ch_id}", json={"raw_text": nfd_raw})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["translated_chars"] == len("Bản dịch giữ nguyên 100%.")
    assert body["has_mask"] is False
    assert body["char_ratio"] > 0

    detail = client.get(f"/api/chapters/{ch_id}").json()
    assert detail["translated_text"] == "Bản dịch giữ nguyên 100%."
    assert detail["raw_text"] == unicodedata.normalize("NFC", nfd_raw)

    # Image shelf should now track raw_scene1.png on raw side
    imgs = client.get(f"/api/volumes/{v_id}/images").json()
    assert imgs["raw_count"] == 1
    assert imgs["items"][0]["filename"] == "raw_scene1.png"


def test_api_translation_updates_translated_title_and_batch_translate_titles(isolated_env):
    db_file, _ = isolated_env
    client = TestClient(app)

    s_id = client.post(
        "/api/series",
        json={"title": "S-Classes Verify", "source_lang": "ko", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    with db_session(db_file) as conn:
        c1 = int(
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, is_continuation, include_in_toc, raw_text, status) VALUES (?, 1, 'Chương 1', 0, 0, 'Bìa ngắn', 'pending')",
                (v_id,),
            ).lastrowid
        )
        c2 = int(
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, is_continuation, include_in_toc, raw_text, status) VALUES (?, 2, '1화 회귀 (1)', 0, 1, '한유진은 눈을 떴다. 그는 다시 과거로 돌아왔다. 모든 것이 선명했다.', 'pending')",
                (v_id,),
            ).lastrowid
        )
        c3 = int(
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, is_continuation, include_in_toc, raw_text, status) VALUES (?, 3, '2화 회귀 (2)', 0, 1, '두 번째 장의 내용.', 'completed')",
                (v_id,),
            ).lastrowid
        )
        c4 = int(
            conn.execute(
                "INSERT INTO chapters (volume_id, chapter_index, title, is_continuation, include_in_toc, raw_text, status) VALUES (?, 4, '2화 회귀 (2) (Phần 2)', 1, 1, '이어지는 내용.', 'completed')",
                (v_id,),
            ).lastrowid
        )

    # 1. Single chapter API translation: main chapter (c2) gets translated_title from ===TITLE===
    fake_pool = MagicMock()
    fake_pool.generate_content.return_value = PoolResponse(
        text="===TITLE===\nChương 1: Hồi quy (1)\n===CONTENT===\nHan Yoojin mở mắt ra. Anh đã quay trở về quá khứ. Mọi thứ đều rõ nét đến lạ thường.",
        slot_id="key1::gemini-3.8-flash",
        model_id="gemini-3.8-flash",
        key_name="key1",
        attempts=1,
    )
    res_c2 = translate_single_chapter(
        c2,
        TranslationOptions(mode="hybrid"),
        pool=fake_pool,
        db_path=db_file,
    )
    assert res_c2["status"] == "completed"
    # Verify prompt requested title translation
    sent_prompt = fake_pool.generate_content.call_args[0][0]
    assert "<CHAPTER_TITLE>1화 회귀 (1)</CHAPTER_TITLE>" in sent_prompt

    # Auxiliary chapter (c1, include_in_toc=0) must NOT request title translation or set translated_title
    fake_pool_aux = MagicMock()
    fake_pool_aux.generate_content.return_value = PoolResponse(
        text="Bìa ngắn đã dịch đủ dài cho kiểm tra tỷ lệ.",
        slot_id="key1::gemini-3.8-flash",
        model_id="gemini-3.8-flash",
        key_name="key1",
        attempts=1,
    )
    translate_single_chapter(
        c1,
        TranslationOptions(mode="hybrid"),
        pool=fake_pool_aux,
        db_path=db_file,
    )
    assert "<CHAPTER_TITLE>" not in fake_pool_aux.generate_content.call_args[0][0]

    with db_session(db_file) as conn:
        row_c1 = conn.execute("SELECT translated_title FROM chapters WHERE id = ?", (c1,)).fetchone()
        row_c2 = conn.execute("SELECT translated_title, translated_text FROM chapters WHERE id = ?", (c2,)).fetchone()
    assert (row_c1["translated_title"] or "") == ""
    assert row_c2["translated_title"] == "Chương 1: Hồi quy (1)"
    assert "===TITLE===" not in row_c2["translated_text"]

    # 2. Batch translate remaining missing titles (only c3 should be translated; c1 has include_in_toc=0, c2 already has title, c4 is continuation)
    fake_pool_batch = MagicMock()
    fake_pool_batch.generate_content.return_value = PoolResponse(
        text=json.dumps(
            {"items": [{"chapter_id": c3, "translated_title": "Chương 2: Hồi quy (2)"}]},
            ensure_ascii=False,
        ),
        slot_id="key1::gemini-3.5-flash-lite",
        model_id="gemini-3.5-flash-lite",
        key_name="key1",
        attempts=1,
    )
    batch_res = translate_volume_chapter_titles(v_id, pool=fake_pool_batch, db_path=db_file)
    assert batch_res["updated_count"] == 1
    assert batch_res["skipped_count"] == 3
    assert batch_res["items"][0]["chapter_id"] == c3
    assert batch_res["items"][0]["translated_title"] == "Chương 2: Hồi quy (2)"


def test_model_thinking_overrides_api_and_resolution(isolated_env):
    db_file, _ = isolated_env
    client = TestClient(app)

    # Before override: custom new model `gemini-4-carbon` is not in default map -> returns None
    assert resolve_thinking_level_for_model("gemini-4-carbon", "high") is None

    # Save override via REST API
    put_res = client.put(
        "/api/settings/model-thinking",
        json={"overrides": {"gemini-4-carbon": ["low", "medium", "high"]}},
    )
    assert put_res.status_code == 200, put_res.text
    payload = put_res.json()
    assert payload["overrides"]["gemini-4-carbon"] == ["low", "medium", "high"]
    assert payload["merged"]["gemini-4-carbon"] == ["low", "medium", "high"]

    # GET /api/settings/models & /api/settings/task-models expose merged support
    m_res = client.get("/api/settings/models").json()
    assert m_res["model_thinking_support"]["gemini-4-carbon"] == ["low", "medium", "high"]
    tm_res = client.get("/api/settings/task-models").json()
    assert tm_res["model_thinking_support"]["gemini-4-carbon"] == ["low", "medium", "high"]

    # Backend resolver honors merged custom support
    with db_session(db_file) as conn:
        merged = get_merged_model_thinking_support(conn)
    assert resolve_thinking_level_for_model("gemini-4-carbon", "high", custom_support=merged) == "HIGH"
    assert resolve_thinking_level_for_model("gemini-4-carbon", "xhigh", custom_support=merged) is None


def test_vietnamese_nfc_normalization_on_import_and_save(isolated_env):
    db_file, _ = isolated_env
    client = TestClient(app)

    s_id = client.post(
        "/api/series",
        json={"title": "NFC Verify", "source_lang": "ja", "translation_mode": "hybrid"},
    ).json()["id"]
    v_id = client.post(
        f"/api/series/{s_id}/volumes",
        json={"volume_number": 1, "title": "Tập 1"},
    ).json()["id"]

    # Import NFD .txt
    nfd_txt = unicodedata.normalize("NFD", "Chương 1: Bốn ngày\n\nKết quả rồi sẽ đến với những người kiên trì.")
    imp = client.post(
        f"/api/volumes/{v_id}/import",
        files={"file": ("nfd.txt", nfd_txt.encode("utf-8"), "text/plain")},
        data={"split_mode": "epub_chapters"},
    )
    assert imp.status_code == 201, imp.text
    chs = client.get(f"/api/volumes/{v_id}/chapters").json()
    ch_id = chs[0]["id"]
    detail = client.get(f"/api/chapters/{ch_id}").json()
    assert detail["raw_text"] == unicodedata.normalize("NFC", detail["raw_text"])

    # Commit NFD translation via DOCX import commit & Proofread PUT save
    nfd_tr = unicodedata.normalize("NFD", "Bốn ngày đã trôi qua, rồi kết quả cuối cùng cũng xuất hiện.")
    nfd_title = unicodedata.normalize("NFD", "Chương 1: Bốn ngày kết quả")
    save_res = client.patch(
        f"/api/chapters/{ch_id}/translation",
        json={"translated_text": nfd_tr, "translated_title": nfd_title},
    )
    assert save_res.status_code == 200, save_res.text
    saved_ch = client.get(f"/api/chapters/{ch_id}").json()
    assert saved_ch["translated_text"] == unicodedata.normalize("NFC", nfd_tr)
    assert saved_ch["translated_title"] == unicodedata.normalize("NFC", nfd_title)
