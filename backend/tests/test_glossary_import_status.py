"""Tests for preserving per-row glossary status on TSV/CSV import (Export -> Import round-trip + Vietnamese labels)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.database import db_session, init_db
from app.main import create_app
from app.services.glossary_service import (
    export_glossary_tabular,
    import_glossary_tabular,
    parse_glossary_status_cell,
)


@pytest.fixture()
def isolated_db(tmp_path: Path) -> Path:
    db_file = tmp_path / "glossary_status_roundtrip.db"
    init_db(db_file)
    return db_file


def test_parse_glossary_status_cell_en_and_vi() -> None:
    assert parse_glossary_status_cell("approved") == "approved"
    assert parse_glossary_status_cell("APPROVED") == "approved"
    assert parse_glossary_status_cell("Đã duyệt") == "approved"
    assert parse_glossary_status_cell("da duyet") == "approved"

    assert parse_glossary_status_cell("translated") == "translated"
    assert parse_glossary_status_cell("Đã dịch") == "translated"
    assert parse_glossary_status_cell("DA DICH") == "translated"

    assert parse_glossary_status_cell("ignored") == "ignored"
    assert parse_glossary_status_cell("Bỏ qua") == "ignored"
    assert parse_glossary_status_cell("bo qua") == "ignored"

    assert parse_glossary_status_cell("new") == "new"
    assert parse_glossary_status_cell("Chưa dịch") == "new"
    assert parse_glossary_status_cell("chua dich") == "new"

    assert parse_glossary_status_cell("") is None
    assert parse_glossary_status_cell("   ") is None
    assert parse_glossary_status_cell("unknown_label") is None


def test_glossary_export_import_preserve_file_status_roundtrip(isolated_db: Path) -> None:
    """Export mixed statuses (approved + ignored + translated + new) and re-import into a fresh series with 100% status fidelity."""
    with db_session(isolated_db) as conn:
        src_series = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Source Series', 'ko', 'hybrid')"
        ).lastrowid
        dst_series = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('Dest Series', 'ko', 'hybrid')"
        ).lastrowid

        seed_rows = [
            ("로자임 왕국", "Vương quốc Rosenheim", "Place", "approved", 12),
            ("조각 검술", "Điêu Khắc Kiếm Thuật", "Skill", "translated", 9),
            ("흔한 단어", "", "Concept", "ignored", 4),
            ("신규 용어", "", "Concept", "new", 3),
        ]
        for src, vi, ttype, st, freq in seed_rows:
            conn.execute(
                """
                INSERT INTO glossary_terms (
                    series_id, source_term, normalized_key, vi_term,
                    term_type, status, first_seen_vol, total_freq
                )
                VALUES (?, ?, ?, ?, ?, ?, 1, ?)
                """,
                (src_series, src, src, vi, ttype, st, freq),
            )

    exported_tsv, _media = export_glossary_tabular(src_series, fmt="tsv", db_path=isolated_db)

    # Re-import into dst_series with preserve_file_status=True (default_status='keep')
    res = import_glossary_tabular(
        dst_series,
        "exported.tsv",
        exported_tsv.encode("utf-8"),
        default_status="keep",
        preserve_file_status=True,
        force_default_status=False,
        duplicate_mode="upsert",
        db_path=isolated_db,
    )
    assert res == {"imported": 4, "updated": 0, "skipped": 0}

    with db_session(isolated_db) as conn:
        rows = conn.execute(
            "SELECT source_term, vi_term, status FROM glossary_terms WHERE series_id = ?",
            (dst_series,),
        ).fetchall()
    status_by_term = {r["source_term"]: r["status"] for r in rows}
    assert status_by_term == {
        "로자임 왕국": "approved",
        "조각 검술": "translated",
        "흔한 단어": "ignored",
        "신규 용어": "new",
    }


def test_glossary_import_vietnamese_status_and_blank_fallback(isolated_db: Path) -> None:
    """Vietnamese status labels and empty status cells resolve cleanly under preserve_file_status."""
    with db_session(isolated_db) as conn:
        s_id = conn.execute(
            "INSERT INTO series (title, source_lang, translation_mode) VALUES ('VN Status Test', 'ja', 'ln_vn')"
        ).lastrowid

    tsv_content = (
        "Từ gốc\tBản dịch tiếng Việt\tLoại thuật ngữ\tTrạng thái\n"
        "ルーデウス\tRudeus\tCharacter\tĐã duyệt\n"
        "魔術\tMa thuật\tSkill\tda dich\n"
        "雑魚\t\tConcept\tBỏ qua\n"
        "未訳語\t\tConcept\tChưa dịch\n"
        "空欄訳あり\tCó bản dịch\tConcept\t\n"
        "空欄訳なし\t\tConcept\t\n"
    )
    res = import_glossary_tabular(
        s_id,
        "vi_statuses.tsv",
        tsv_content.encode("utf-8"),
        preserve_file_status=True,
        force_default_status=False,
        db_path=isolated_db,
    )
    assert res == {"imported": 6, "updated": 0, "skipped": 0}

    with db_session(isolated_db) as conn:
        rows = conn.execute(
            "SELECT source_term, status FROM glossary_terms WHERE series_id = ?",
            (s_id,),
        ).fetchall()
    by_term = {r["source_term"]: r["status"] for r in rows}
    assert by_term == {
        "ルーデウス": "approved",
        "魔術": "translated",
        "雑魚": "ignored",
        "未訳語": "new",
        # Blank status cell fallback: translated if vi_term present, else new
        "空欄訳あり": "translated",
        "空欄訳なし": "new",
    }


def test_glossary_import_api_preserve_file_status(isolated_db: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """REST endpoint POST /api/series/{id}/glossary/import accepts default_status='keep' & preserve_file_status=true."""
    import app.core.database as db_mod

    monkeypatch.setattr(db_mod, "DEFAULT_DB_PATH", isolated_db)

    app = create_app()
    client = TestClient(app)

    s_resp = client.post(
        "/api/series",
        json={"title": "API Roundtrip", "source_lang": "ko", "translation_mode": "hybrid"},
    )
    assert s_resp.status_code == 201
    s_id = s_resp.json()["id"]

    tsv = (
        "source_term\tvi_term\tstatus\n"
        "세라보그 성\tThành Seraborg\tapproved\n"
        "다크 게이머\tDark Gamer\tĐã dịch\n"
        "무시 단어\t\tBỏ qua\n"
        "새 단어\t\tnew\n"
    ).encode("utf-8")

    # Preview detects status column
    prev_resp = client.post(
        f"/api/series/{s_id}/glossary/import-preview",
        files={"file": ("roundtrip.tsv", tsv, "text/tab-separated-values")},
    )
    assert prev_resp.status_code == 200
    assert prev_resp.json()["suggested_mapping"]["status"] == 2

    imp_resp = client.post(
        f"/api/series/{s_id}/glossary/import",
        files={"file": ("roundtrip.tsv", tsv, "text/tab-separated-values")},
        data={
            "default_status": "keep",
            "preserve_file_status": "true",
            "force_default_status": "false",
            "duplicate_mode": "upsert",
        },
    )
    assert imp_resp.status_code == 200
    assert imp_resp.json() == {"imported": 4, "updated": 0, "skipped": 0}

    list_resp = client.get(f"/api/series/{s_id}/glossary")
    assert list_resp.status_code == 200
    by_term = {item["source_term"]: item["status"] for item in list_resp.json()["items"]}
    assert by_term == {
        "세라보그 성": "approved",
        "다크 게이머": "translated",
        "무시 단어": "ignored",
        "새 단어": "new",
    }


def test_glossary_import_explicit_status_always_forces_all_rows_even_without_vi(
    isolated_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Selecting any explicit status (approved/translated/ignored/new) forces 100% of rows even when vi_term is blank."""
    import app.core.database as db_mod

    monkeypatch.setattr(db_mod, "DEFAULT_DB_PATH", isolated_db)

    app = create_app()
    client = TestClient(app)

    s_resp = client.post(
        "/api/series",
        json={"title": "Force All Test", "source_lang": "ko", "translation_mode": "hybrid"},
    )
    assert s_resp.status_code == 201
    s_id = s_resp.json()["id"]

    tsv = (
        "source_term\tvi_term\tstatus\n"
        "로자임 왕국\tVương quốc Rosenheim\tnew\n"
        "빈 번역 용어\t\tignored\n"
        "무시였던 단어\t\ttranslated\n"
    ).encode("utf-8")

    # Even if file has mixed statuses and empty vi_term, selecting 'approved' forces 100% of rows to 'approved'
    imp_approved = client.post(
        f"/api/series/{s_id}/glossary/import",
        files={"file": ("force_approved.tsv", tsv, "text/tab-separated-values")},
        data={
            "default_status": "approved",
            "preserve_file_status": "false",
            "duplicate_mode": "upsert",
        },
    )
    assert imp_approved.status_code == 200
    assert imp_approved.json() == {"imported": 3, "updated": 0, "skipped": 0}

    rows_approved = client.get(f"/api/series/{s_id}/glossary").json()["items"]
    assert all(item["status"] == "approved" for item in rows_approved)

    # Selecting 'ignored' forces 100% of rows to 'ignored' via upsert
    imp_ignored = client.post(
        f"/api/series/{s_id}/glossary/import",
        files={"file": ("force_ignored.tsv", tsv, "text/tab-separated-values")},
        data={
            "default_status": "ignored",
            "preserve_file_status": "false",
            "duplicate_mode": "upsert",
        },
    )
    assert imp_ignored.status_code == 200
    assert imp_ignored.json() == {"imported": 0, "updated": 3, "skipped": 0}

    rows_ignored = client.get(f"/api/series/{s_id}/glossary").json()["items"]
    assert all(item["status"] == "ignored" for item in rows_ignored)
