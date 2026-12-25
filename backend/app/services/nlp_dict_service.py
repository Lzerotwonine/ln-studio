"""Controlled Custom NLP Dictionary & Versioned Rollback service (Batch V).

Allows users to inspect, customize, save versioned snapshots, and roll back
extra domain headwords/suffixes and stopwords either globally or per-series,
without ever mutating extraction rules silently.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from app.core.database import db_session

VALID_NLP_LANGS: frozenset[str] = frozenset({"ko", "ja", "zh", "en"})
MAX_VERSIONS_PER_SCOPE = 25


def _scope_key(series_id: int | None) -> str:
    return f"series:{int(series_id)}" if series_id is not None else "global"


def _clean_word_list(items: list[str] | None) -> list[str]:
    if not items:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for raw in items:
        w = str(raw or "").strip()
        if not w or len(w) > 40:
            continue
        key = w.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(w)
    return out


def _latest_row(conn: Any, scope_key: str, lang: str) -> Any | None:
    return conn.execute(
        """
        SELECT id, custom_heads_json, custom_stopwords_json, note, created_at
        FROM nlp_dict_versions
        WHERE scope_key = ? AND lang = ?
        ORDER BY id DESC
        LIMIT 1
        """,
        (scope_key, lang),
    ).fetchone()


def _parse_json_list(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(x) for x in parsed if str(x).strip()]
    except (ValueError, TypeError):
        pass
    return []


def get_effective_nlp_overrides(
    lang: str,
    series_id: int | None = None,
    *,
    db_path: Path | str | None = None,
) -> tuple[set[str], set[str]]:
    """Return merged (custom_heads, custom_stopwords) from global + series scope."""
    norm_lang = (lang or "").strip().lower()
    if norm_lang not in VALID_NLP_LANGS:
        return set(), set()

    heads: set[str] = set()
    stops: set[str] = set()
    with db_session(db_path) as conn:
        for sk in ("global", _scope_key(series_id)) if series_id is not None else ("global",):
            row = _latest_row(conn, sk, norm_lang)
            if row is not None:
                heads.update(_parse_json_list(row["custom_heads_json"]))
                stops.update(_parse_json_list(row["custom_stopwords_json"]))
    return heads, stops


def get_nlp_dict_state(
    lang: str,
    series_id: int | None = None,
    *,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Return current custom heads/stopwords and version history for UI editing & rollback."""
    norm_lang = (lang or "ko").strip().lower()
    if norm_lang not in VALID_NLP_LANGS:
        raise ValueError(f"Ngôn ngữ không hỗ trợ từ điển NLP: {lang}")

    sk = _scope_key(series_id)
    with db_session(db_path) as conn:
        rows = conn.execute(
            """
            SELECT id, custom_heads_json, custom_stopwords_json, note, created_at
            FROM nlp_dict_versions
            WHERE scope_key = ? AND lang = ?
            ORDER BY id DESC
            LIMIT ?
            """,
            (sk, norm_lang, MAX_VERSIONS_PER_SCOPE),
        ).fetchall()

    versions = [
        {
            "id": int(r["id"]),
            "custom_heads": _parse_json_list(r["custom_heads_json"]),
            "custom_stopwords": _parse_json_list(r["custom_stopwords_json"]),
            "note": str(r["note"] or ""),
            "created_at": str(r["created_at"] or ""),
        }
        for r in rows
    ]
    current = versions[0] if versions else None
    return {
        "lang": norm_lang,
        "scope_key": sk,
        "series_id": series_id,
        "custom_heads": current["custom_heads"] if current else [],
        "custom_stopwords": current["custom_stopwords"] if current else [],
        "current_version_id": current["id"] if current else None,
        "versions": versions,
    }


def save_nlp_dict_version(
    lang: str,
    custom_heads: list[str],
    custom_stopwords: list[str],
    *,
    series_id: int | None = None,
    note: str = "",
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Persist a new versioned snapshot of custom NLP heads & stopwords."""
    norm_lang = (lang or "ko").strip().lower()
    if norm_lang not in VALID_NLP_LANGS:
        raise ValueError(f"Ngôn ngữ không hỗ trợ từ điển NLP: {lang}")

    clean_heads = _clean_word_list(custom_heads)
    clean_stops = _clean_word_list(custom_stopwords)
    sk = _scope_key(series_id)

    with db_session(db_path) as conn:
        conn.execute(
            """
            INSERT INTO nlp_dict_versions (scope_key, lang, custom_heads_json, custom_stopwords_json, note)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                sk,
                norm_lang,
                json.dumps(clean_heads, ensure_ascii=False),
                json.dumps(clean_stops, ensure_ascii=False),
                (note or "").strip()[:160],
            ),
        )
        # Keep only the latest MAX_VERSIONS_PER_SCOPE snapshots per (scope_key, lang)
        old_rows = conn.execute(
            """
            SELECT id FROM nlp_dict_versions
            WHERE scope_key = ? AND lang = ?
            ORDER BY id DESC
            LIMIT -1 OFFSET ?
            """,
            (sk, norm_lang, MAX_VERSIONS_PER_SCOPE),
        ).fetchall()
        if old_rows:
            ids = [int(r["id"]) for r in old_rows]
            ph = ",".join("?" for _ in ids)
            conn.execute(f"DELETE FROM nlp_dict_versions WHERE id IN ({ph})", ids)

    return get_nlp_dict_state(norm_lang, series_id=series_id, db_path=db_path)


def rollback_nlp_dict_version(
    lang: str,
    *,
    series_id: int | None = None,
    version_id: int | None = None,
    to_default: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Roll back custom NLP dictionary to default (empty), previous version, or a specific version_id."""
    norm_lang = (lang or "ko").strip().lower()
    if norm_lang not in VALID_NLP_LANGS:
        raise ValueError(f"Ngôn ngữ không hỗ trợ từ điển NLP: {lang}")

    if to_default:
        return save_nlp_dict_version(
            norm_lang,
            [],
            [],
            series_id=series_id,
            note="Khôi phục về mặc định",
            db_path=db_path,
        )

    sk = _scope_key(series_id)
    with db_session(db_path) as conn:
        rows = conn.execute(
            """
            SELECT id, custom_heads_json, custom_stopwords_json
            FROM nlp_dict_versions
            WHERE scope_key = ? AND lang = ?
            ORDER BY id DESC
            """,
            (sk, norm_lang),
        ).fetchall()

    if not rows:
        return get_nlp_dict_state(norm_lang, series_id=series_id, db_path=db_path)

    target_row = None
    if version_id is not None:
        target_row = next((r for r in rows if int(r["id"]) == int(version_id)), None)
        if target_row is None:
            raise LookupError("Không tìm thấy phiên bản từ điển cần khôi phục.")
    elif len(rows) >= 2:
        target_row = rows[1]
    else:
        # Only 1 version exists -> rolling back previous restores empty default
        return save_nlp_dict_version(
            norm_lang,
            [],
            [],
            series_id=series_id,
            note="Khôi phục về mặc định",
            db_path=db_path,
        )

    return save_nlp_dict_version(
        norm_lang,
        _parse_json_list(target_row["custom_heads_json"]),
        _parse_json_list(target_row["custom_stopwords_json"]),
        series_id=series_id,
        note=f"Khôi phục từ phiên bản #{int(target_row['id'])}",
        db_path=db_path,
    )
