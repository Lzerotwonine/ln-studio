"""SQLite database initialization and connection helpers for LN-Studio."""

from __future__ import annotations

import json
import os
import re
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Generator

PROJECT_ROOT = Path(__file__).resolve().parents[3]
SCHEMA_PATH = PROJECT_ROOT / "docs" / "schema.sql"
DEFAULT_DB_PATH = PROJECT_ROOT / "data" / "app.db"

DEFAULT_MODELS: list[str] = [
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
    "gemini-flash-lite-latest",
]

DEFAULT_MODEL_LIMITS: dict[str, dict[str, int]] = {
    "default": {"rpm": 10, "rpd": 250},
    "gemini-4-hydrogen": {"rpm": 5, "rpd": 100},
    "gemini-3.8-flash": {"rpm": 10, "rpd": 250},
    "gemini-3.6-flash": {"rpm": 10, "rpd": 250},
    "gemini-3.5-flash-lite": {"rpm": 15, "rpd": 1000},
    "gemini-3.1-flash-lite": {"rpm": 15, "rpd": 1000},
    "gemini-3-flash": {"rpm": 10, "rpd": 250},
    "gemini-flash-latest": {"rpm": 10, "rpd": 250},
    "gemini-flash-lite-latest": {"rpm": 15, "rpd": 1000},
}

RETIRED_MODEL_MIGRATION_MAP: dict[str, str] = {
    "gemini-2.0-flash": "gemini-3.5-flash-lite",
    "gemini-2.5-flash": "gemini-3.6-flash",
    "gemini-2.5-pro": "gemini-3.8-flash",
    "gemini-2.5-flash-lite": "gemini-3.5-flash-lite",
    "gemini-3-flash-preview": "gemini-3-flash",
    "gemini-3.1-pro-preview": "gemini-3.8-flash",
}

TASK_MODEL_KEYS: tuple[str, ...] = (
    "glossary_translate",
    "continuity_map",
    "continuity_reduce",
    "translate_main",
    "sensitive_scan",
    "proofread_retranslate",
)

DEFAULT_TASK_MODELS: dict[str, dict[str, Any]] = {
    "glossary_translate": {
        "primary": "gemini-3.5-flash-lite",
        "fallbacks": ["gemini-3.1-flash-lite", "gemini-3-flash", "gemini-flash-lite-latest"],
    },
    "continuity_map": {
        "primary": "gemini-3.5-flash-lite",
        "fallbacks": ["gemini-3.1-flash-lite", "gemini-flash-lite-latest"],
    },
    "continuity_reduce": {
        "primary": "gemini-3.6-flash",
        "fallbacks": ["gemini-3.8-flash", "gemini-flash-latest"],
    },
    "translate_main": {
        "primary": "gemini-3.8-flash",
        "fallbacks": ["gemini-3.6-flash", "gemini-4-hydrogen", "gemini-flash-latest"],
    },
    "sensitive_scan": {
        "primary": "gemini-3.1-flash-lite",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-lite-latest"],
    },
    "proofread_retranslate": {
        "primary": "gemini-3.8-flash",
        "fallbacks": ["gemini-3.6-flash", "gemini-flash-latest"],
    },
}


def compose_structured_prompt(
    role_prompt: str = "",
    task_prompt: str = "",
    style_prompt: str = "",
    fallback: str = "",
) -> str:
    """Compose Role / Task / Style fields cleanly into a unified system_prompt string."""
    parts: list[str] = []
    r = (role_prompt or "").strip()
    t = (task_prompt or "").strip()
    s = (style_prompt or "").strip()
    if r:
        parts.append(f"[VAI TRÒ]\n{r}")
    if t:
        parts.append(f"[NHIỆM VỤ]\n{t}")
    if s:
        parts.append(f"[VĂN PHONG]\n{s}")
    if parts:
        return "\n\n".join(parts)
    return (fallback or "").strip()


_SECTION_HEADER_RE = re.compile(
    r"^\s*\[(VAI TRÒ|NHIỆM VỤ|VĂN PHONG)\]\s*$", re.IGNORECASE | re.MULTILINE
)


def split_legacy_prompt_to_parts(raw_text: str) -> tuple[str, str, str]:
    """Parse structured [VAI TRÒ]/[NHIỆM VỤ]/[VĂN PHONG] or gracefully split legacy flat prompts."""
    text = (raw_text or "").strip()
    if not text:
        return "", "", ""
    matches = list(_SECTION_HEADER_RE.finditer(text))
    if matches:
        buckets = {"VAI TRÒ": "", "NHIỆM VỤ": "", "VĂN PHONG": ""}
        for i, m in enumerate(matches):
            label = m.group(1).upper()
            start = m.end()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            buckets[label] = text[start:end].strip()
        return buckets["VAI TRÒ"], buckets["NHIỆM VỤ"], buckets["VĂN PHONG"]
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if len(lines) == 1:
        return lines[0], "", ""
    return lines[0], "", "\n".join(lines[1:])


DEFAULT_PROMPT_PRESETS: list[dict[str, str]] = [
    {
        "name": "LN-VN Nhật chuẩn",
        "source_lang": "ja",
        "mode": "ln_vn",
        "role_prompt": "Bạn là biên dịch viên Light Novel tiếng Nhật chuyên nghiệp sang tiếng Việt chuẩn xuất bản.",
        "task_prompt": (
            "- Dịch đầy đủ 1:1 nguyên văn từng câu, tuyệt đối không tóm tắt hay bỏ sót ý.\n"
            "- Tuân thủ tuyệt đối bảng thuật ngữ, danh sách nhân vật và ma trận xưng hô hai chiều đã chốt.\n"
            "- Giữ nguyên tên riêng theo quy ước đã duyệt; không tự ý đổi cách gọi giữa chừng."
        ),
        "style_prompt": (
            "- Giữ nhịp văn mượt mà, giàu sắc thái nội tâm và dấu câu chuẩn tiểu thuyết Nhật.\n"
            "- Lời thoại tự nhiên đúng tính cách nhân vật và độ thân mật, phân biệt rõ lời thoại với suy nghĩ."
        ),
        "content": compose_structured_prompt(
            "Bạn là biên dịch viên Light Novel tiếng Nhật chuyên nghiệp sang tiếng Việt chuẩn xuất bản.",
            (
                "- Dịch đầy đủ 1:1 nguyên văn từng câu, tuyệt đối không tóm tắt hay bỏ sót ý.\n"
                "- Tuân thủ tuyệt đối bảng thuật ngữ, danh sách nhân vật và ma trận xưng hô hai chiều đã chốt.\n"
                "- Giữ nguyên tên riêng theo quy ước đã duyệt; không tự ý đổi cách gọi giữa chừng."
            ),
            (
                "- Giữ nhịp văn mượt mà, giàu sắc thái nội tâm và dấu câu chuẩn tiểu thuyết Nhật.\n"
                "- Lời thoại tự nhiên đúng tính cách nhân vật và độ thân mật, phân biệt rõ lời thoại với suy nghĩ."
            ),
        ),
    },
    {
        "name": "Nhật Tự Do (Freeform)",
        "source_lang": "ja",
        "mode": "freeform",
        "role_prompt": "Bạn là dịch giả Light Novel và Web Novel tiếng Nhật giàu cảm xúc, dịch mượt mà tự nhiên như người Việt viết.",
        "task_prompt": (
            "- Truyền tải trọn vẹn tình tiết, sắc thái cảm xúc, chơi chữ và từ tượng thanh/tượng hình của bản gốc.\n"
            "- Tuân thủ các thuật ngữ đã chốt và mạch câu nối tiếp từ chương trước."
        ),
        "style_prompt": (
            "- Ưu tiên văn phong sống động, uyển chuyển, thoát khỏi cấu trúc ngữ pháp dịch thô.\n"
            "- Chọn đại từ xưng hô linh hoạt theo cảm xúc, vai vế và hoàn cảnh hội thoại."
        ),
        "content": compose_structured_prompt(
            "Bạn là dịch giả Light Novel và Web Novel tiếng Nhật giàu cảm xúc, dịch mượt mà tự nhiên như người Việt viết.",
            (
                "- Truyền tải trọn vẹn tình tiết, sắc thái cảm xúc, chơi chữ và từ tượng thanh/tượng hình của bản gốc.\n"
                "- Tuân thủ các thuật ngữ đã chốt và mạch câu nối tiếp từ chương trước."
            ),
            (
                "- Ưu tiên văn phong sống động, uyển chuyển, thoát khỏi cấu trúc ngữ pháp dịch thô.\n"
                "- Chọn đại từ xưng hô linh hoạt theo cảm xúc, vai vế và hoàn cảnh hội thoại."
            ),
        ),
    },
    {
        "name": "Tiên hiệp / Huyền huyễn Trung",
        "source_lang": "zh",
        "mode": "hybrid",
        "role_prompt": "Bạn là dịch giả tiểu thuyết Tiên hiệp / Huyền huyễn Trung Quốc sang tiếng Việt giàu khí chất cổ phong.",
        "task_prompt": (
            "- Dịch đầy đủ nguyên văn, giữ chính xác tên cảnh giới tu luyện, công pháp, pháp bảo, tông môn, danh hiệu và chiêu thức.\n"
            "- Nhất quán xưng hô cổ trang (tại hạ, đạo hữu, tiền bối, vãn bối, bản tọa, sư tôn...) theo bảng quan hệ và thuật ngữ."
        ),
        "style_prompt": (
            "- Dùng Hán-Việt chuẩn xác, hào hùng khi miêu tả đại chiến, ngộ đạo hoặc tuyên ngôn nhân vật.\n"
            "- Tránh lạm dụng Hán-Việt tối nghĩa trong hội thoại đời thường để câu văn dễ đọc và giàu nhịp điệu."
        ),
        "content": compose_structured_prompt(
            "Bạn là dịch giả tiểu thuyết Tiên hiệp / Huyền huyễn Trung Quốc sang tiếng Việt giàu khí chất cổ phong.",
            (
                "- Dịch đầy đủ nguyên văn, giữ chính xác tên cảnh giới tu luyện, công pháp, pháp bảo, tông môn, danh hiệu và chiêu thức.\n"
                "- Nhất quán xưng hô cổ trang (tại hạ, đạo hữu, tiền bối, vãn bối, bản tọa, sư tôn...) theo bảng quan hệ và thuật ngữ."
            ),
            (
                "- Dùng Hán-Việt chuẩn xác, hào hùng khi miêu tả đại chiến, ngộ đạo hoặc tuyên ngôn nhân vật.\n"
                "- Tránh lạm dụng Hán-Việt tối nghĩa trong hội thoại đời thường để câu văn dễ đọc và giàu nhịp điệu."
            ),
        ),
    },
    {
        "name": "Hunter / Hệ thống Hàn",
        "source_lang": "ko",
        "mode": "hybrid",
        "role_prompt": "Bạn là dịch giả Web Novel Hàn Quốc thể loại Hunter / Hầm ngục / Hệ thống sang tiếng Việt hiện đại.",
        "task_prompt": (
            "- Dịch đầy đủ nguyên văn, giữ nhất quán tên bang hội, hầm ngục, kỹ năng, vật phẩm và cấp bậc (Rank S/A/B/C/D/E).\n"
            "- Chuyển ngữ tự nhiên kính ngữ Hàn Quốc sang cách xưng hô tiếng Việt hợp bối cảnh hiện đại."
        ),
        "style_prompt": (
            "- Giữ nhịp văn dứt khoát, kịch tính, giàu tốc độ trong các phân đoạn chiến đấu.\n"
            "- Trình bày rõ ràng, gọn gàng các khung thông báo Hệ thống, bảng kỹ năng và chỉ số nhân vật."
        ),
        "content": compose_structured_prompt(
            "Bạn là dịch giả Web Novel Hàn Quốc thể loại Hunter / Hầm ngục / Hệ thống sang tiếng Việt hiện đại.",
            (
                "- Dịch đầy đủ nguyên văn, giữ nhất quán tên bang hội, hầm ngục, kỹ năng, vật phẩm và cấp bậc (Rank S/A/B/C/D/E).\n"
                "- Chuyển ngữ tự nhiên kính ngữ Hàn Quốc sang cách xưng hô tiếng Việt hợp bối cảnh hiện đại."
            ),
            (
                "- Giữ nhịp văn dứt khoát, kịch tính, giàu tốc độ trong các phân đoạn chiến đấu.\n"
                "- Trình bày rõ ràng, gọn gàng các khung thông báo Hệ thống, bảng kỹ năng và chỉ số nhân vật."
            ),
        ),
    },
]


def get_db_path(db_path: Path | str | None = None) -> Path:
    """Resolve the active SQLite database path."""
    if db_path is not None:
        return Path(db_path)
    env_path = os.environ.get("LN_STUDIO_DB_PATH")
    if env_path:
        return Path(env_path)
    return DEFAULT_DB_PATH


def get_connection(db_path: Path | str | None = None) -> sqlite3.Connection:
    """Open a SQLite connection configured with WAL mode and foreign keys ON."""
    path = get_db_path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    return conn


@contextmanager
def db_session(
    db_path: Path | str | None = None,
) -> Generator[sqlite3.Connection, None, None]:
    """Context manager yielding a transactional SQLite connection."""
    conn = get_connection(db_path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def seed_default_presets(conn: sqlite3.Connection) -> int:
    """Insert built-in prompt presets (with 3-part Role/Task/Style) if absent, and backfill 3-part fields."""
    inserted = 0
    for preset in DEFAULT_PROMPT_PRESETS:
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO prompt_presets (
                name, source_lang, mode, content, role_prompt, task_prompt, style_prompt
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                preset["name"],
                preset["source_lang"],
                preset["mode"],
                preset["content"],
                preset.get("role_prompt", ""),
                preset.get("task_prompt", ""),
                preset.get("style_prompt", ""),
            ),
        )
        inserted += cur.rowcount
        # Backfill structured 3-part fields for existing default presets that were seeded before Batch F
        conn.execute(
            """
            UPDATE prompt_presets
            SET role_prompt = ?, task_prompt = ?, style_prompt = ?
            WHERE name = ?
              AND TRIM(COALESCE(role_prompt, '')) = ''
              AND TRIM(COALESCE(task_prompt, '')) = ''
              AND TRIM(COALESCE(style_prompt, '')) = ''
            """,
            (
                preset.get("role_prompt", ""),
                preset.get("task_prompt", ""),
                preset.get("style_prompt", ""),
                preset["name"],
            ),
        )
    return inserted


def get_setting(
    conn: sqlite3.Connection, key: str, default: Any = None
) -> Any:
    """Read and JSON-decode a value from app_settings."""
    row = conn.execute(
        "SELECT value FROM app_settings WHERE key = ?", (key,)
    ).fetchone()
    if row is None:
        return default
    try:
        return json.loads(row["value"])
    except (ValueError, TypeError):
        return row["value"]


def set_setting(conn: sqlite3.Connection, key: str, value: Any) -> None:
    """JSON-encode and upsert a value into app_settings."""
    serialized = json.dumps(value, ensure_ascii=False)
    conn.execute(
        """
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = CURRENT_TIMESTAMP
        """,
        (key, serialized),
    )


def init_db(db_path: Path | str | None = None) -> Path:
    """Initialize data/app.db from docs/schema.sql, enable WAL + FK, and seed defaults."""
    resolved_path = get_db_path(db_path)
    if not SCHEMA_PATH.exists():
        raise FileNotFoundError(f"Schema SQL not found at: {SCHEMA_PATH}")

    schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")

    with db_session(resolved_path) as conn:
        conn.executescript(schema_sql)
        # Re-assert pragmas because executescript resets implicit transaction state
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA foreign_keys = ON;")

        # Application settings table for model priority & reference quota limits
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
            """
        )

        # Seed default model priority list, limits, and task-based routing if absent
        existing_priority = get_setting(conn, "model_priority")
        if existing_priority is None:
            set_setting(conn, "model_priority", DEFAULT_MODELS)
        elif isinstance(existing_priority, list) and any(
            m in RETIRED_MODEL_MIGRATION_MAP for m in existing_priority
        ):
            migrated_priority: list[str] = []
            for m in existing_priority:
                mapped = RETIRED_MODEL_MIGRATION_MAP.get(str(m), str(m)).strip()
                if mapped and mapped not in migrated_priority:
                    migrated_priority.append(mapped)
            set_setting(conn, "model_priority", migrated_priority or DEFAULT_MODELS)

        existing_limits = get_setting(conn, "model_limits")
        if existing_limits is None:
            set_setting(conn, "model_limits", DEFAULT_MODEL_LIMITS)
        elif isinstance(existing_limits, dict):
            next_limits = {
                k: v
                for k, v in existing_limits.items()
                if k not in RETIRED_MODEL_MIGRATION_MAP
            }
            for k, v in DEFAULT_MODEL_LIMITS.items():
                next_limits.setdefault(k, v)
            if next_limits != existing_limits:
                set_setting(conn, "model_limits", next_limits)

        existing_task_models = get_setting(conn, "task_models")
        if existing_task_models is None:
            set_setting(conn, "task_models", DEFAULT_TASK_MODELS)
        elif isinstance(existing_task_models, dict):
            changed = False
            migrated_tasks: dict[str, dict[str, Any]] = {}
            for key in TASK_MODEL_KEYS:
                entry = existing_task_models.get(key)
                if not isinstance(entry, dict):
                    migrated_tasks[key] = dict(DEFAULT_TASK_MODELS[key])
                    changed = True
                    continue
                raw_primary = str(entry.get("primary") or "").strip()
                raw_fbs = entry.get("fallbacks") if isinstance(entry.get("fallbacks"), list) else []
                if raw_primary in RETIRED_MODEL_MIGRATION_MAP or any(
                    str(fb) in RETIRED_MODEL_MIGRATION_MAP for fb in raw_fbs
                ):
                    new_primary = RETIRED_MODEL_MIGRATION_MAP.get(
                        raw_primary, raw_primary or DEFAULT_TASK_MODELS[key]["primary"]
                    )
                    new_fbs: list[str] = []
                    for fb in raw_fbs:
                        m_fb = RETIRED_MODEL_MIGRATION_MAP.get(str(fb), str(fb)).strip()
                        if m_fb and m_fb != new_primary and m_fb not in new_fbs:
                            new_fbs.append(m_fb)
                    migrated_tasks[key] = {
                        "primary": new_primary,
                        "fallbacks": new_fbs or list(DEFAULT_TASK_MODELS[key]["fallbacks"]),
                    }
                    changed = True
                else:
                    migrated_tasks[key] = entry
            if changed:
                set_setting(conn, "task_models", migrated_tasks)

        # Idempotent schema migration: 3-part prompts on series & prompt_presets
        series_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(series)").fetchall()
        }
        for col in ("role_prompt", "task_prompt", "style_prompt"):
            if col not in series_cols:
                conn.execute(f"ALTER TABLE series ADD COLUMN {col} TEXT DEFAULT ''")

        preset_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(prompt_presets)").fetchall()
        }
        for col in ("role_prompt", "task_prompt", "style_prompt"):
            if col not in preset_cols:
                conn.execute(f"ALTER TABLE prompt_presets ADD COLUMN {col} TEXT DEFAULT ''")

        # Idempotent schema migration: chapters.source_html
        ch_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(chapters)").fetchall()
        }
        if "source_html" not in ch_cols:
            conn.execute(
                "ALTER TABLE chapters ADD COLUMN source_html TEXT DEFAULT ''"
            )

        # Idempotent schema migration: sensitive_masks.source_lang
        sm_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(sensitive_masks)").fetchall()
        }
        if "source_lang" not in sm_cols:
            conn.execute(
                "ALTER TABLE sensitive_masks ADD COLUMN source_lang TEXT NOT NULL DEFAULT 'all'"
            )

        # Idempotent schema migration: reference_files table
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS reference_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                pack_name TEXT NOT NULL DEFAULT 'LN-VN Core',
                filename TEXT NOT NULL,
                content TEXT NOT NULL,
                use_in_summary INTEGER NOT NULL DEFAULT 0,
                use_in_translate INTEGER NOT NULL DEFAULT 1,
                is_active INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(pack_name, filename)
            )
            """
        )

        # Auto-seed LN-VN reference files from data/prompts/ln_vn/references/ if table is empty
        from app.services.reference_service import seed_reference_files_from_disk

        seed_reference_files_from_disk(conn, force_sync=False)

        # Migrate legacy preset naming cleanly if an existing DB has the old default name
        freeform_default = DEFAULT_PROMPT_PRESETS[1]
        legacy_row = conn.execute(
            "SELECT id FROM prompt_presets WHERE name LIKE '%-style Nhật tự do' AND name != ?",
            (freeform_default["name"],),
        ).fetchone()
        if legacy_row is not None:
            exists_new = conn.execute(
                "SELECT id FROM prompt_presets WHERE name = ?",
                (freeform_default["name"],),
            ).fetchone()
            if exists_new is not None:
                conn.execute("DELETE FROM prompt_presets WHERE id = ?", (legacy_row["id"],))
            else:
                conn.execute(
                    "UPDATE prompt_presets SET name = ?, content = ? WHERE id = ?",
                    (freeform_default["name"], freeform_default["content"], legacy_row["id"]),
                )

        # Seed 4 default prompt presets
        seed_default_presets(conn)

    return resolved_path
