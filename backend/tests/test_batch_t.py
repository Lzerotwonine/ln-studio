"""Batch T verification tests: English ('en') DB migration, 3 EN presets, 3-layer EN NLP plugin
(spaCy + fallback), strict word-boundary matching, selective Hán-Việt glossary translation,
XML export, char_ratio threshold, and REST API en_han_viet_mode persistence.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.main import app
from app.services.continuity_service import build_relevant_context
from app.services.glossary_service import (
    build_glossary_term_xml_attrs,
    extract_volume_glossary,
    render_glossary_xml,
    translate_new_glossary_terms,
)
from app.services.languages import get_language_plugin
from app.services.languages.base import glossary_term_matches_text
from app.services.languages.en_plugin import EnglishPlugin
from app.services.translator_service import (
    MIN_CHAR_RATIO,
    MIN_CHAR_RATIO_EN,
    get_min_char_ratio,
)


class _StubGeminiPool:
    """Deterministic stub pool for testing English glossary batch translation + CJK repair."""

    def __init__(self, responses: list[str]) -> None:
        self._responses = list(responses)
        self.calls: list[dict] = []

    def generate_content(
        self,
        prompt: str,
        *,
        system_instruction: str | None = None,
        temperature: float = 0.2,
        **kwargs,
    ):
        self.calls.append(
            {
                "prompt": prompt,
                "system_instruction": system_instruction or "",
                "temperature": temperature,
                "kwargs": kwargs,
            }
        )
        text = self._responses.pop(0) if self._responses else "[]"
        return SimpleNamespace(text=text, slot_id="TEST_KEY|gemini-3.5-flash-lite")


def test_legacy_db_migration_allows_en_and_preserves_all_data(tmp_path: Path):
    """Simulate a pre-Batch-T DB with CHECK (source_lang IN ('ja','zh','ko')), migrate with init_db(),
    and verify existing series/volumes/chapters remain 100% intact while 'en' inserts succeed."""
    db_file = tmp_path / "legacy_pre_t.db"
    conn = sqlite3.connect(str(db_file))
    conn.executescript(
        """
        PRAGMA foreign_keys = ON;
        CREATE TABLE series (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            source_lang TEXT NOT NULL DEFAULT 'ja' CHECK (source_lang IN ('ja', 'zh', 'ko')),
            translation_mode TEXT NOT NULL DEFAULT 'ln_vn' CHECK (translation_mode IN ('ln_vn', 'freeform', 'hybrid')),
            system_prompt TEXT DEFAULT '',
            role_prompt TEXT DEFAULT '',
            task_prompt TEXT DEFAULT '',
            style_prompt TEXT DEFAULT '',
            master_prompt_file TEXT DEFAULT 'master_prompt_vn.xml',
            hybrid_config_json TEXT DEFAULT '{"use_glossary":true,"use_characters":true,"use_relationships":true,"use_subarc":false,"rolling_context_lines":5}',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE volumes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
            volume_number INTEGER NOT NULL,
            title TEXT NOT NULL,
            volume_summary TEXT DEFAULT '',
            rtas_baseline REAL DEFAULT 3.0,
            rtas_current_avg REAL DEFAULT 3.0,
            rtas_drift TEXT DEFAULT '',
            status TEXT DEFAULT 'imported',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(series_id, volume_number)
        );
        CREATE TABLE chapters (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
            chapter_index INTEGER NOT NULL,
            title TEXT DEFAULT '',
            raw_text TEXT NOT NULL,
            source_html TEXT DEFAULT '',
            masked_raw_text TEXT,
            translated_text TEXT DEFAULT '',
            summary_json TEXT,
            status TEXT DEFAULT 'pending',
            used_slot TEXT,
            char_ratio REAL DEFAULT 0.0,
            error_message TEXT,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(volume_id, chapter_index)
        );
        INSERT INTO series (id, title, source_lang, translation_mode) VALUES (7, 'Legacy JA Series', 'ja', 'ln_vn');
        INSERT INTO volumes (id, series_id, volume_number, title) VALUES (11, 7, 1, 'Vol 1');
        INSERT INTO chapters (id, volume_id, chapter_index, title, raw_text) VALUES (101, 11, 1, 'Ch 1', 'テスト本文');
        """
    )
    conn.commit()
    conn.close()

    # Run Batch T migration via init_db
    init_db(db_file)

    with db_session(db_file) as c:
        # 1. Existing data preserved verbatim
        legacy_s = c.execute("SELECT title, source_lang FROM series WHERE id = 7").fetchone()
        assert legacy_s is not None and legacy_s["title"] == "Legacy JA Series"
        legacy_v = c.execute("SELECT title FROM volumes WHERE id = 11").fetchone()
        assert legacy_v is not None and legacy_v["title"] == "Vol 1"
        legacy_ch = c.execute("SELECT raw_text FROM chapters WHERE id = 101").fetchone()
        assert legacy_ch is not None and legacy_ch["raw_text"] == "テスト本文"

        # 2. Foreign key check is completely clean
        assert c.execute("PRAGMA foreign_key_check").fetchall() == []

        # 3. Inserting 'en' series now succeeds
        c.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES (?, 'en', 'hybrid')",
            ("Shadow Slave",),
        )
        en_s = c.execute("SELECT source_lang FROM series WHERE title = 'Shadow Slave'").fetchone()
        assert en_s["source_lang"] == "en"

        # 4. All 3 new English default presets are seeded
        en_presets = {
            r["name"]
            for r in c.execute(
                "SELECT name FROM prompt_presets WHERE source_lang = 'en'"
            ).fetchall()
        }
        assert en_presets == {
            "Văn học Hiện đại Anh",
            "Giả tưởng / LitRPG Anh",
            "Tiên hiệp / Dịch bắc cầu Anh",
        }


@pytest.mark.parametrize("use_spacy", [True, False])
def test_english_plugin_3_layer_extraction(use_spacy: bool):
    """Verify EnglishPlugin in BOTH spaCy and regex-fallback modes:
    - Extracts [Skill], <Title>, Honorific + Name, Preposition compounds, Fantasy compounds
    - Lemmatizes/strips possessive & plural (Dragon's / Dragons -> Dragon)
    - Rejects sentence-initial noise (Suddenly, However, Finally, The)
    """
    sample_text = (
        "Suddenly, the sky darkened over Hogwarts. However, Arthur did not flinch.\n"
        "Finally, Lord Alistair drew the Sword of Light and rallied the Order of the Silver Dawn.\n"
        "He activated [Shadow Step] and unlocked <Shadow Monarch> while battling the Death Eaters.\n"
        "The Dragon's roar shook the cavern, and two Dragons swooped down toward Elder Lin.\n"
        "Meanwhile, Arthur condensed his Golden Core and fed his Spirit Beast near London.\n"
        "Arthur watched Lord Alistair unleash [Shadow Step] again against the Order of the Silver Dawn.\n"
    )
    plugin = EnglishPlugin(use_spacy=use_spacy)
    extracted = plugin.extract_terms([sample_text], min_freq=1)
    by_norm = {t.source_term: t for t in extracted}
    lower_names = {t.source_term.lower() for t in extracted}

    # Layer 1 & 2 extractions
    assert "Shadow Step" in by_norm and by_norm["Shadow Step"].in_brackets is True
    assert "Shadow Monarch" in by_norm and by_norm["Shadow Monarch"].in_brackets is True
    assert "Order of the Silver Dawn" in by_norm
    assert "Lord Alistair" in by_norm
    assert "Arthur" in by_norm
    assert "Golden Core" in by_norm or "golden core" in lower_names
    assert "Spirit Beast" in by_norm or "spirit beast" in lower_names

    # Possessive & plural collapsed to singular 'Dragon' with freq >= 2
    assert "Dragon" in by_norm
    assert by_norm["Dragon"].freq >= 2
    assert "Dragon's" not in by_norm
    assert "Dragons" not in by_norm

    # Layer 3 sentence-initial noise rejected
    for noise in ("Suddenly", "However", "Finally", "Meanwhile", "The", "He"):
        assert noise not in by_norm


def test_registry_returns_en_plugin():
    plugin = get_language_plugin("en")
    assert plugin.lang_code == "en"


def test_word_boundary_matching_for_english(tmp_path: Path):
    """Ensure `Art` NEVER matches inside `heart` or `start`, short tokens <= 3 are case-sensitive,
    and longer tokens match possessives like `Dragon's`."""
    text = "He felt a warmth in his heart before the start of the test. His HP dropped, and Dragon's breath burned."

    assert glossary_term_matches_text("Art", text, "en") is False
    assert glossary_term_matches_text("Art", "He mastered the Art of war.", "en") is True
    assert glossary_term_matches_text("Art", "He loved art class.", "en") is False  # <=3 chars case-sensitive
    assert glossary_term_matches_text("HP", text, "en") is True
    assert glossary_term_matches_text("HP", "his hp dropped", "en") is False  # <=3 chars case-sensitive
    assert glossary_term_matches_text("Dragon", text, "en") is True  # matches inside Dragon's
    assert glossary_term_matches_text("dragon", text, "en") is True  # >=4 chars case-insensitive

    # Also verify via build_relevant_context end-to-end on SQLite
    db_file = tmp_path / "en_ctx.db"
    init_db(db_file)
    with db_session(db_file) as conn:
        sid = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('EN Fantasy', 'en', 'hybrid')"
        ).lastrowid
        vid = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
            (sid,),
        ).lastrowid
        conn.execute(
            """
            INSERT INTO glossary_terms (series_id, source_term, normalized_key, vi_term, term_type, status)
            VALUES (?, 'Art', 'Art', 'Kỹ Nghệ', 'Skill', 'approved'),
                   (?, 'Dragon', 'Dragon', 'Cự Long', 'Creature', 'approved')
            """,
            (sid, sid),
        )

    rel = build_relevant_context(
        int(vid),
        "She held her heart at the start of the Dragon's attack.",
        db_path=db_file,
    )
    matched_sources = {g["source_term"] for g in rel["matched_glossary"]}
    assert "Dragon" in matched_sources
    assert "Art" not in matched_sources


def test_en_glossary_translation_selective_han_viet_cjk_guard_and_xml(tmp_path: Path):
    """Verify EN glossary translation:
    - Requests only 4 keys (no reading / english_meaning)
    - Keeps han_viet empty for Arthur/London, Title Case Vietnamese for Death Eater / Golden Core
    - Rejects & repairs CJK garbage in han_viet
    - XML output emits <TERM source="..." vn="..." type="..." [han_viet="..."] /> without reading=""
    """
    db_file = tmp_path / "en_gl.db"
    init_db(db_file)
    with db_session(db_file) as conn:
        sid = conn.execute(
            """
            INSERT INTO series (title, source_lang, translation_mode, hybrid_config_json)
            VALUES ('Harry & Cultivation', 'en', 'hybrid', ?)
            """,
            (json.dumps({"use_glossary": True, "en_han_viet_mode": True}),),
        ).lastrowid
        vid = conn.execute(
            "INSERT INTO volumes (series_id, volume_number, title) VALUES (?, 1, 'Vol 1')",
            (sid,),
        ).lastrowid
        for term in ("Arthur", "London", "Death Eater", "Golden Core"):
            tid = conn.execute(
                """
                INSERT INTO glossary_terms (series_id, source_term, normalized_key, status, first_seen_vol, total_freq)
                VALUES (?, ?, ?, 'new', 1, 5)
                """,
                (sid, term, term),
            ).lastrowid
            conn.execute(
                "INSERT INTO volume_glossary_freq (volume_id, term_id, freq) VALUES (?, ?, 5)",
                (vid, tid),
            )

    # First response intentionally puts CJK in Golden Core's han_viet to verify CJK guard + repair pass!
    batch_json = json.dumps(
        [
            {"source_term": "Arthur", "vi_term": "Arthur", "han_viet": "", "term_type": "Character"},
            {"source_term": "London", "vi_term": "London", "han_viet": "", "term_type": "Place"},
            {
                "source_term": "Death Eater",
                "vi_term": "Tử Thần Thực Tử",
                "han_viet": "tử thần thực tử",
                "term_type": "Organization",
            },
            {
                "source_term": "Golden Core",
                "vi_term": "Kim Đan",
                "han_viet": "金丹",  # Invalid CJK -> must be rejected & repaired!
                "term_type": "Rank",
            },
        ],
        ensure_ascii=False,
    )
    repair_json = json.dumps(
        [{"source_term": "Golden Core", "han_viet": "kim đan"}],
        ensure_ascii=False,
    )
    stub = _StubGeminiPool([batch_json, repair_json])

    res = translate_new_glossary_terms(int(sid), volume_id=int(vid), pool=stub, db_path=db_file)
    assert res["translated_count"] == 4
    assert res["missing_count"] == 0
    # Verify EN 4-key prompt & en_han_viet_mode hint were sent
    assert "4 khóa" in stub.calls[0]["prompt"]
    assert "Chế độ ưu tiên Hán-Việt đang BẬT" in stub.calls[0]["prompt"]

    with db_session(db_file) as conn:
        rows = {
            r["source_term"]: dict(r)
            for r in conn.execute(
                "SELECT source_term, vi_term, reading, han_viet, english_meaning, term_type FROM glossary_terms WHERE series_id = ?",
                (sid,),
            ).fetchall()
        }

    assert rows["Arthur"]["han_viet"] == ""
    assert rows["Arthur"]["reading"] == ""
    assert rows["Arthur"]["english_meaning"] == ""
    assert rows["London"]["han_viet"] == ""
    assert rows["Death Eater"]["han_viet"] == "Tử Thần Thực Tử"
    assert rows["Golden Core"]["han_viet"] == "Kim Đan"  # Repaired from 金丹 -> Title Case!

    # Verify XML attrs for 'en' omit reading="" and include optional han_viet
    attrs_arthur = build_glossary_term_xml_attrs("en", rows["Arthur"])
    assert "reading" not in attrs_arthur
    assert "han_viet" not in attrs_arthur
    assert attrs_arthur == {"source": "Arthur", "vn": "Arthur", "type": "Character"}

    attrs_de = build_glossary_term_xml_attrs("en", rows["Death Eater"])
    assert "reading" not in attrs_de
    assert attrs_de["han_viet"] == "Tử Thần Thực Tử"

    xml_str = render_glossary_xml(int(sid), volume_id=int(vid), db_path=db_file)
    assert 'lang="en"' in xml_str
    assert 'reading=' not in xml_str
    assert 'han_viet="Tử Thần Thực Tử"' in xml_str
    assert 'han_viet="Kim Đan"' in xml_str


def test_en_char_ratio_and_series_api_en_han_viet_mode(tmp_path: Path, monkeypatch):
    """Verify EN min char ratio (0.55 vs 0.30) and REST API create/update with en + en_han_viet_mode."""
    assert get_min_char_ratio("en") == MIN_CHAR_RATIO_EN == 0.55
    assert get_min_char_ratio("ja") == MIN_CHAR_RATIO == 0.30
    assert get_min_char_ratio("ko") == MIN_CHAR_RATIO == 0.30

    db_file = tmp_path / "api_en.db"
    monkeypatch.setenv("LN_STUDIO_DB_PATH", str(db_file))
    init_db(db_file)

    client = TestClient(app)
    resp = client.post(
        "/api/series",
        json={
            "title": "Mother of Learning",
            "source_lang": "en",
            "translation_mode": "hybrid",
            "hybrid_config": {
                "use_glossary": True,
                "use_characters": True,
                "use_relationships": True,
                "use_subarc": False,
                "rolling_context_lines": 5,
                "en_han_viet_mode": True,
            },
        },
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["source_lang"] == "en"
    assert data["hybrid_config"]["en_han_viet_mode"] is True

    # Create volume + chapter + extract glossary via REST API
    v_resp = client.post(
        f"/api/series/{data['id']}/volumes",
        json={"volume_number": 1, "title": "Arc 1"},
    )
    assert v_resp.status_code == 201
    vid = v_resp.json()["id"]

    ch_resp = client.post(
        f"/api/volumes/{vid}/chapters",
        json={
            "title": "Chapter 1",
            "raw_text": (
                "Suddenly, Zorian woke up in Cyoria.\n"
                "He practiced [Mind Blank] with Lord Zach near the Order of the Silver Dawn.\n"
                "Zorian watched the Dragon's shadow pass over Cyoria."
            ),
        },
    )
    assert ch_resp.status_code == 201

    ext_res = extract_volume_glossary(vid, min_freq=1, db_path=db_file)
    assert ext_res["source_lang"] == "en"
    assert ext_res["total_extracted"] >= 3
