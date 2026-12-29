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

VALID_THINKING_LEVELS: tuple[str, ...] = (
    "auto",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
)

VALID_AI_PROVIDERS: tuple[str, ...] = ("auto", "gemini_api", "agy_cli")

# Per-model supported thinking levels and recommended default (empty list => only 'auto', never send ThinkingConfig)
MODEL_THINKING_SUPPORT: dict[str, dict[str, Any]] = {
    "gemini-4-hydrogen": {
        "levels": ["low", "medium", "high", "xhigh"],
        "default": "high",
    },
    "gemini-3.8-flash": {
        "levels": ["low", "medium", "high"],
        "default": "medium",
    },
    "gemini-3.6-flash": {
        "levels": ["minimal", "low", "medium", "high"],
        "default": "medium",
    },
}


def get_merged_model_thinking_support(
    conn: sqlite3.Connection | None = None,
) -> dict[str, list[str]]:
    """Return merged {model_id_lower: [levels...]} combining built-in defaults and user overrides."""
    merged: dict[str, list[str]] = {
        k.lower(): list(v.get("levels") or [])
        for k, v in MODEL_THINKING_SUPPORT.items()
    }
    if conn is not None:
        raw = get_setting(conn, "model_thinking_overrides", None)
        if isinstance(raw, dict):
            valid_non_auto = {lvl for lvl in VALID_THINKING_LEVELS if lvl != "auto"}
            for mk, lvls in raw.items():
                key = str(mk or "").strip().lower()
                if not key or not isinstance(lvls, list):
                    continue
                cleaned = [
                    str(x).strip().lower()
                    for x in lvls
                    if str(x).strip().lower() in valid_non_auto
                ]
                # Deduplicate preserving canonical order
                order = ["minimal", "low", "medium", "high", "xhigh"]
                merged[key] = [lvl for lvl in order if lvl in cleaned]
    return merged


def resolve_thinking_level_for_model(
    model_id: str,
    requested: str | None = None,
    *,
    custom_support: dict[str, list[str]] | None = None,
) -> str | None:
    """Resolve effective SDK thinking_level string for `model_id`, or None if it should not be sent.

    Returns uppercase SDK level ('MINIMAL'|'LOW'|'MEDIUM'|'HIGH'|'XHIGH') only when supported
    by `model_id` and not 'auto'; otherwise returns None to avoid HTTP 400 on unsupported models.
    """
    key = (model_id or "").strip().lower()
    if not key:
        return None
    allowed: list[str] | None = None
    if custom_support is not None and key in custom_support:
        allowed = custom_support[key]
    else:
        spec = MODEL_THINKING_SUPPORT.get(key)
        allowed = list(spec.get("levels") or []) if spec else None
    if not allowed:
        return None
    req = (requested or "auto").strip().lower()
    if req == "auto":
        return None
    if req in allowed:
        return req.upper()
    return None


DEFAULT_AI_SOURCES_CONFIG: dict[str, Any] = {
    "default_provider": "gemini_api",  # gemini_api | agy_cli
    "gemini_max_output_tokens": 65536,
    "agy_path": "",
    "agy_reasoning": "auto",  # auto | low | medium | high
    "agy_timeout_sec": 600,
    "agy_retries": 2,
    "web_ai_url": "https://gemini.google.com/app",
    "web_file_threshold_chars": 18000,
    "web_file_attach_instruction": (
        "Hãy đọc toàn bộ hướng dẫn và nguyên tác trong tệp prompt.md đính kèm, "
        "sau đó dịch đầy đủ sang tiếng Việt theo đúng yêu cầu trình bày ở cuối tệp."
    ),
}

DEFAULT_LAN_CONFIG: dict[str, Any] = {
    "enabled": False,
    "pin": "",
    "session_secret": "",
    "port": 8000,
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
        "thinking_level": "auto",
        "provider": "auto",
    },
    "continuity_map": {
        "primary": "gemini-3.5-flash-lite",
        "fallbacks": ["gemini-3.1-flash-lite", "gemini-flash-lite-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "continuity_reduce": {
        "primary": "gemini-3.6-flash",
        "fallbacks": ["gemini-3.8-flash", "gemini-flash-latest"],
        "thinking_level": "medium",
        "provider": "auto",
    },
    "translate_main": {
        "primary": "gemini-3.8-flash",
        "fallbacks": ["gemini-3.6-flash", "gemini-4-hydrogen", "gemini-flash-latest"],
        "thinking_level": "medium",
        "provider": "auto",
    },
    "sensitive_scan": {
        "primary": "gemini-3.1-flash-lite",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-lite-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "proofread_retranslate": {
        "primary": "gemini-3.8-flash",
        "fallbacks": ["gemini-3.6-flash", "gemini-flash-latest"],
        "thinking_level": "medium",
        "provider": "auto",
    },
}

ECONOMY_TASK_MODELS: dict[str, dict[str, Any]] = {
    "translate_main": {
        "primary": "gemini-3.6-flash",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-latest"],
        "thinking_level": "low",
        "provider": "auto",
    },
    "glossary_translate": {
        "primary": "gemini-3.1-flash-lite",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-lite-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "continuity_map": {
        "primary": "gemini-3.1-flash-lite",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-lite-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "continuity_reduce": {
        "primary": "gemini-3.5-flash-lite",
        "fallbacks": ["gemini-3.6-flash", "gemini-flash-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "sensitive_scan": {
        "primary": "gemini-3.1-flash-lite",
        "fallbacks": ["gemini-flash-lite-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "proofread_retranslate": {
        "primary": "gemini-3.6-flash",
        "fallbacks": ["gemini-3-flash", "gemini-flash-latest"],
        "thinking_level": "low",
        "provider": "auto",
    },
}

QUALITY_TASK_MODELS: dict[str, dict[str, Any]] = {
    "translate_main": {
        "primary": "gemini-4-hydrogen",
        "fallbacks": ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-flash-latest"],
        "thinking_level": "high",
        "provider": "auto",
    },
    "glossary_translate": {
        "primary": "gemini-3.6-flash",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-latest"],
        "thinking_level": "low",
        "provider": "auto",
    },
    "continuity_map": {
        "primary": "gemini-3.6-flash",
        "fallbacks": ["gemini-3.5-flash-lite", "gemini-flash-latest"],
        "thinking_level": "low",
        "provider": "auto",
    },
    "continuity_reduce": {
        "primary": "gemini-3.8-flash",
        "fallbacks": ["gemini-4-hydrogen", "gemini-3.6-flash"],
        "thinking_level": "high",
        "provider": "auto",
    },
    "sensitive_scan": {
        "primary": "gemini-3.5-flash-lite",
        "fallbacks": ["gemini-3.1-flash-lite", "gemini-flash-lite-latest"],
        "thinking_level": "auto",
        "provider": "auto",
    },
    "proofread_retranslate": {
        "primary": "gemini-4-hydrogen",
        "fallbacks": ["gemini-3.8-flash", "gemini-flash-latest"],
        "thinking_level": "high",
        "provider": "auto",
    },
}


def build_default_task_model_profiles(
    custom_tasks: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Build the 3 canonical Task Model Routing profiles (2 standard + 1 personal)."""
    personal = {
        k: {
            "primary": str((custom_tasks or {}).get(k, DEFAULT_TASK_MODELS[k]).get("primary") or DEFAULT_TASK_MODELS[k]["primary"]),
            "fallbacks": list((custom_tasks or {}).get(k, DEFAULT_TASK_MODELS[k]).get("fallbacks") or DEFAULT_TASK_MODELS[k]["fallbacks"]),
            "thinking_level": str((custom_tasks or {}).get(k, DEFAULT_TASK_MODELS[k]).get("thinking_level") or DEFAULT_TASK_MODELS[k].get("thinking_level", "auto")),
            "provider": str((custom_tasks or {}).get(k, DEFAULT_TASK_MODELS[k]).get("provider") or DEFAULT_TASK_MODELS[k].get("provider", "auto")),
        }
        for k in TASK_MODEL_KEYS
    }
    return [
        {
            "id": "custom",
            "name": "Cấu hình của tôi",
            "is_builtin": False,
            "is_protected": True,
            "tasks": personal,
        },
        {
            "id": "economy",
            "name": "Tiết kiệm hạn mức",
            "is_builtin": True,
            "is_protected": True,
            "tasks": {
                k: {
                    "primary": v["primary"],
                    "fallbacks": list(v["fallbacks"]),
                    "thinking_level": v.get("thinking_level", "auto"),
                    "provider": v.get("provider", "auto"),
                }
                for k, v in ECONOMY_TASK_MODELS.items()
            },
        },
        {
            "id": "quality",
            "name": "Chất lượng tối đa",
            "is_builtin": True,
            "is_protected": True,
            "tasks": {
                k: {
                    "primary": v["primary"],
                    "fallbacks": list(v["fallbacks"]),
                    "thinking_level": v.get("thinking_level", "auto"),
                    "provider": v.get("provider", "auto"),
                }
                for k, v in QUALITY_TASK_MODELS.items()
            },
        },
    ]


DEFAULT_ROLE_FALLBACK = "Bạn là dịch giả tiểu thuyết chuyên nghiệp sang tiếng Việt."
DEFAULT_TASK_FALLBACK = (
    "- Dịch đầy đủ toàn bộ văn bản gốc sang tiếng Việt, không tóm tắt hay bỏ sót câu đoạn.\n"
    "- Tuân thủ chặt chẽ bảng thuật ngữ, danh sách nhân vật và các cặp xưng hô đã khóa trong ngữ cảnh."
)
DEFAULT_STYLE_FALLBACK = (
    "- Diễn đạt tiếng Việt tự nhiên, mạch lạc, giữ đúng sắc thái cảm xúc và nhịp kể của nguyên tác."
)


def compose_structured_prompt(
    role_prompt: str = "",
    task_prompt: str = "",
    style_prompt: str = "",
    fallback: str = "",
    *,
    ensure_all_sections: bool = False,
) -> str:
    """Compose Role / Task / Style fields cleanly into a unified system_prompt string."""
    parts: list[str] = []
    r = (role_prompt or "").strip()
    t = (task_prompt or "").strip()
    s = (style_prompt or "").strip()
    if ensure_all_sections:
        r = r or DEFAULT_ROLE_FALLBACK
        t = t or DEFAULT_TASK_FALLBACK
        s = s or DEFAULT_STYLE_FALLBACK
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


def _preset_entry(
    *,
    name: str,
    source_lang: str,
    mode: str,
    description: str,
    role_prompt: str,
    task_prompt: str,
    style_prompt: str,
) -> dict[str, str]:
    return {
        "name": name,
        "source_lang": source_lang,
        "mode": mode,
        "description": description,
        "role_prompt": role_prompt,
        "task_prompt": task_prompt,
        "style_prompt": style_prompt,
        "content": compose_structured_prompt(role_prompt, task_prompt, style_prompt),
    }


_VIETNAMESE_GUARDRAIL_V1 = (
    "- Giữ tiếng Việt chuẩn mực: cấm tự chế thành ngữ lạ hoặc lệch âm tiết; tránh lối dịch máy “một cách + tính từ” và hạn chế lạm dụng thể bị động.\n"
    "- Dùng dấu ngoặc kép cong “...” thống nhất cho lời thoại trực tiếp."
)

_VIETNAMESE_GUARDRAIL = (
    "- Giữ tiếng Việt chuẩn mực: cấm tự chế thành ngữ lạ, sai loại từ hoặc sai chính tả từ láy/thành ngữ (tránh kiểu “vỡ vạc”, “ròn rã”, “một mống độ thân thiết”); tránh lối dịch máy “một cách + tính từ” và hạn chế lạm dụng thể bị động.\n"
    "- Phân biệt sắc nét lời nói lịch sự bên ngoài với độc thoại nội tâm sắc sảo bên trong; hạn chế tiếng lóng quá trẻ trong bối cảnh giả tưởng cổ điển.\n"
    "- Dùng dấu ngoặc kép cong “...” thống nhất cho lời thoại trực tiếp."
)

# Legacy signatures of untouched built-in presets (used by safe upgrade migration so user edits are NEVER overwritten)
_LEGACY_UNMODIFIED_PRESET_SIGNATURES: dict[str, set[tuple[str, str, str]]] = {
    "LN-VN Nhật chuẩn": {
        (
            "Bạn là biên dịch viên Light Novel tiếng Nhật chuyên nghiệp sang tiếng Việt chuẩn xuất bản.",
            "- Dịch đầy đủ 1:1 nguyên văn từng câu, tuyệt đối không tóm tắt hay bỏ sót ý.\n- Tuân thủ tuyệt đối bảng thuật ngữ, danh sách nhân vật và ma trận xưng hô hai chiều đã chốt.\n- Giữ nguyên tên riêng theo quy ước đã duyệt; không tự ý đổi cách gọi giữa chừng.",
            "- Giữ nhịp văn mượt mà, giàu sắc thái nội tâm và dấu câu chuẩn tiểu thuyết Nhật.\n- Lời thoại tự nhiên đúng tính cách nhân vật và độ thân mật, phân biệt rõ lời thoại với suy nghĩ.",
        ),
    },
    "Nhật Tự Do (Freeform)": {
        (
            "Bạn là dịch giả Light Novel và Web Novel tiếng Nhật giàu cảm xúc, dịch mượt mà tự nhiên như người Việt viết.",
            "- Truyền tải trọn vẹn tình tiết, sắc thái cảm xúc, chơi chữ và từ tượng thanh/tượng hình của bản gốc.\n- Tuân thủ các thuật ngữ đã chốt và mạch câu nối tiếp từ chương trước.",
            "- Ưu tiên văn phong sống động, uyển chuyển, thoát khỏi cấu trúc ngữ pháp dịch thô.\n- Chọn đại từ xưng hô linh hoạt theo cảm xúc, vai vế và hoàn cảnh hội thoại.",
        ),
    },
    "Sát nguyên tác": {
        (
            "Bạn là biên dịch viên văn học đề cao tính trung thực học thuật và độ chính xác từng lớp nghĩa của bản gốc.",
            "- Chuyển ngữ đầy đủ 1:1 toàn bộ câu chữ, mệnh đề và chi tiết nhỏ trong nguyên tác; không gộp ý, không thêm chi tiết suy diễn.\n- Giữ đúng thứ tự trình bày thông tin, phép lặp nhấn mạnh và mức độ mơ hồ có chủ ý của tác giả.\n- Bám sát bảng thuật ngữ, hồ sơ nhân vật và các cặp xưng hô đã khóa trong ngữ cảnh.",
            "- Câu văn tiếng Việt sáng rõ, mạch lạc, không dịch word-by-word cứng nhắc nhưng hạn chế tối đa phóng tác.\n- Giữ nguyên sắc thái trang trọng, lạnh lùng hay hài hước vốn có của từng phân đoạn.",
        ),
    },
    "Cân bằng chuẩn mực": {
        (
            "Bạn là dịch giả tiểu thuyết chuyên nghiệp, cân bằng hài hòa giữa độ trung thực nguyên tác và độ mượt mà của tiếng Việt chuẩn xuất bản.",
            "- Dịch trọn vẹn mọi tình tiết, cảm xúc và ngụ ý của bản gốc mà không cắt bỏ hay tóm lược.\n- Chuyển đổi tự nhiên cấu trúc ngữ pháp ngoại ngữ sang câu tiếng Việt gọn gàng, dễ theo dõi.\n- Tuân thủ tuyệt đối bảng thuật ngữ và ma trận xưng hô đã khóa xuyên suốt tập truyện.",
            "- Văn phong chuẩn mực, trôi chảy, giàu nhịp điệu khi đọc liền mạch nhiều chương.\n- Lời thoại phản ánh đúng tính cách, tuổi tác và khoảng cách tâm lý giữa các nhân vật.",
        ),
    },
    "Văn chương giàu cảm xúc": {
        (
            "Bạn là dịch giả văn học giàu mỹ cảm ngôn từ, chuyên chuyển ngữ tiểu thuyết theo phong cách giàu hình ảnh và chiều sâu nội tâm.",
            "- Chuyển tải trọn vẹn nội dung, bầu không khí và ẩn ý tinh tế của nguyên tác mà không làm sai lệch sự kiện.\n- Biến hóa linh hoạt từ tượng thanh, từ tượng hình, thành ngữ và chơi chữ sang cách diễn đạt tiếng Việt đắt giá.\n- Giữ chặt tên riêng, thuật ngữ và đại từ xưng hô nền đã khóa trong bộ nhớ tập.",
            "- Câu văn uyển chuyển, chọn lọc động từ và tính từ gợi hình, có độ lắng ở các đoạn độc thoại nội tâm.\n- Tạo nhịp kéo-buông rõ rệt giữa cảnh trữ tình sâu lắng và cao trào đối đầu.",
        ),
    },
    "Light Novel Nhật hiện đại": {
        (
            "Bạn là biên dịch viên Light Novel và Web Novel tiếng Nhật chuyên nghiệp sang tiếng Việt hiện đại.",
            "- Dịch đầy đủ nguyên văn, truyền tải chính xác sắc thái kính ngữ, cách gọi tên, độc thoại hài hước và dòng suy nghĩ của nhân vật.\n- Phân tách rõ lời thoại trực tiếp với độc thoại nội tâm, giữ nguyên nhịp xuống dòng đặc trưng của Light Novel.\n- Tuân thủ tuyệt đối bảng thuật ngữ, nhân vật và các cặp xưng hô đã khóa.",
            "- Văn phong trẻ trung, sống động, gần gũi với độc giả tiểu thuyết Nhật tại Việt Nam.\n- Xử lý tự nhiên các thán từ, câu bỏ lửng và từ láy tiếng Nhật mà không gây sượng.",
        ),
    },
    "Tiên hiệp / Huyền huyễn Trung": {
        (
            "Bạn là dịch giả tiểu thuyết Tiên hiệp / Huyền huyễn Trung Quốc sang tiếng Việt giàu khí chất cổ phong.",
            "- Dịch trọn vẹn từng câu chữ, giữ chuẩn tên cảnh giới tu luyện, công pháp, pháp bảo, đan dược, tông môn và chiêu thức.\n- Giữ nhất quán xưng hô cổ trang (tại hạ, đạo hữu, tiền bối, vãn bối, bản tọa, sư tôn...) theo hồ sơ quan hệ đã chốt.\n- Bảo toàn các câu thơ, khẩu quyết và thành ngữ cổ điển với chú giải ngữ nghĩa tự nhiên trong câu.",
            "- Sử dụng Hán-Việt chọn lọc, hào sảng ở các phân đoạn đại chiến, độ kiếp, ngộ đạo và tuyên ngôn khí thế.\n- Giữ hội thoại thường ngày gọn sáng, tránh lạm dụng Hán-Việt sống sượng hay khó hiểu.",
        ),
    },
    "Hunter / Hệ thống Hàn": {
        (
            "Bạn là dịch giả Web Novel Hàn Quốc thể loại Hunter / Hầm ngục / Hệ thống sang tiếng Việt hiện đại.",
            "- Dịch đầy đủ nguyên văn, giữ nhất quán tên bang hội, hầm ngục, kỹ năng, vật phẩm và thứ hạng (Rank S/A/B/C/D/E).\n- Chuyển ngữ tự nhiên kính ngữ Hàn Quốc sang cách xưng hô tiếng Việt hợp bối cảnh đô thị và đồng đội.\n- Giữ nguyên cấu trúc khung thông báo Hệ thống [ ... ], chỉ số và tên kỹ năng theo bảng thuật ngữ.",
            "- Nhịp câu dứt khoát, tốc độ nhanh, đẩy cao kịch tính trong các pha giao chiến và mở cổng hầm ngục.\n- Lời thoại gọn gàng, hiện đại, tránh kéo dài lê thê hay cổ trang hóa không phù hợp.",
        ),
    },
}

DEFAULT_PROMPT_PRESETS: list[dict[str, str]] = [
    # 2 mẫu chuyên biệt cho chế độ LN-VN chuẩn và Tự do tiếng Nhật
    _preset_entry(
        name="LN-VN Nhật chuẩn",
        source_lang="ja",
        mode="ln_vn",
        description="Dành riêng cho chế độ Chuẩn xuất bản (ưu tiên bộ quy tắc master_prompt_vn.xml) với văn phong Light Novel chuẩn mực.",
        role_prompt=(
            "Bạn là biên dịch viên Light Novel tiếng Nhật chuyên nghiệp sang tiếng Việt chuẩn xuất bản."
        ),
        task_prompt=(
            "- Dịch đầy đủ 1:1 nguyên văn từng câu, tuyệt đối không tóm tắt hay bỏ sót ý.\n"
            "- Tuân thủ tuyệt đối bảng thuật ngữ, danh sách nhân vật và ma trận xưng hô hai chiều đã chốt.\n"
            "- Giữ nguyên tên riêng theo quy ước đã duyệt; không tự ý đổi cách gọi giữa chừng."
        ),
        style_prompt=(
            "- Giữ nhịp văn mượt mà, giàu sắc thái nội tâm, lược chủ ngữ tự nhiên khi văn cảnh đã rõ.\n"
            "- Lời thoại đúng tính cách nhân vật và độ thân mật, phân biệt rõ lời thoại với suy nghĩ.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Nhật Tự Do (Freeform)",
        source_lang="ja",
        mode="freeform",
        description="Dịch linh hoạt, giàu cảm xúc cho Light Novel / Web Novel Nhật ở chế độ Dịch tự do gọn nhẹ.",
        role_prompt=(
            "Bạn là dịch giả Light Novel và Web Novel tiếng Nhật giàu cảm xúc, diễn đạt tự nhiên như văn xuôi tiếng Việt hiện đại."
        ),
        task_prompt=(
            "- Truyền tải trọn vẹn tình tiết, sắc thái cảm xúc, chơi chữ và từ tượng thanh/tượng hình của bản gốc.\n"
            "- Tuân thủ các thuật ngữ đã chốt và giữ liền mạch với đoạn cuối chương trước."
        ),
        style_prompt=(
            "- Ưu tiên văn phong sống động, uyển chuyển, lược chủ ngữ hợp lý để thoát khỏi cấu trúc dịch thô.\n"
            "- Chọn đại từ xưng hô linh hoạt theo cảm xúc, vai vế và hoàn cảnh hội thoại.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    # 3 mẫu theo triết lý dịch (dùng được cho mọi ngôn ngữ)
    _preset_entry(
        name="Sát nguyên tác",
        source_lang="any",
        mode="hybrid",
        description="Ưu tiên độ chính xác tối đa về lượng thông tin, cấu trúc câu và sắc thái gốc.",
        role_prompt=(
            "Bạn là biên dịch viên văn học đề cao tính trung thực học thuật và độ chính xác từng lớp nghĩa của bản gốc."
        ),
        task_prompt=(
            "- Chuyển ngữ đầy đủ 1:1 toàn bộ câu chữ, mệnh đề và chi tiết nhỏ trong nguyên tác; không gộp ý, không thêm chi tiết suy diễn.\n"
            "- Giữ đúng thứ tự trình bày thông tin, phép lặp nhấn mạnh và mức độ mơ hồ có chủ ý của tác giả.\n"
            "- Bám sát bảng thuật ngữ, hồ sơ nhân vật và các cặp xưng hô đã khóa trong ngữ cảnh."
        ),
        style_prompt=(
            "- Câu văn tiếng Việt sáng rõ, mạch lạc, không dịch word-by-word cứng nhắc nhưng hạn chế tối đa phóng tác.\n"
            "- Giữ nguyên sắc thái trang trọng, lạnh lùng hay hài hước vốn có của từng phân đoạn.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Cân bằng chuẩn mực",
        source_lang="any",
        mode="hybrid",
        description="Trung thực nội dung gốc nhưng diễn đạt mượt mà, tự nhiên theo ngữ pháp tiếng Việt.",
        role_prompt=(
            "Bạn là dịch giả tiểu thuyết chuyên nghiệp, cân bằng hài hòa giữa độ trung thực nguyên tác và độ mượt mà của tiếng Việt chuẩn xuất bản."
        ),
        task_prompt=(
            "- Dịch trọn vẹn mọi tình tiết, cảm xúc và ngụ ý của bản gốc mà không cắt bỏ hay tóm lược.\n"
            "- Chuyển đổi tự nhiên cấu trúc ngữ pháp ngoại ngữ sang câu tiếng Việt gọn gàng, dễ theo dõi.\n"
            "- Tuân thủ tuyệt đối bảng thuật ngữ và ma trận xưng hô đã khóa xuyên suốt tập truyện."
        ),
        style_prompt=(
            "- Văn phong chuẩn mực, trôi chảy, giàu nhịp điệu khi đọc liền mạch nhiều chương.\n"
            "- Lời thoại phản ánh đúng tính cách, tuổi tác và khoảng cách tâm lý giữa các nhân vật.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Văn chương giàu cảm xúc",
        source_lang="any",
        mode="hybrid",
        description="Trau chuốt nhịp điệu, hình ảnh và chiều sâu cảm xúc nhưng tuyệt đối không thêm ý hay chế từ.",
        role_prompt=(
            "Bạn là dịch giả văn học giàu mỹ cảm ngôn từ, chuyên chuyển ngữ tiểu thuyết giàu hình ảnh và chiều sâu nội tâm."
        ),
        task_prompt=(
            "- Chuyển tải trọn vẹn nội dung, bầu không khí và ẩn ý tinh tế của nguyên tác; trau chuốt câu chữ nhưng tuyệt đối không tự thêm ý, không phóng tác tình tiết hay chế từ.\n"
            "- Chuyển hóa tự nhiên từ tượng thanh, từ tượng hình, thành ngữ và chơi chữ sang cách diễn đạt tiếng Việt tinh tế.\n"
            "- Giữ chặt tên riêng, thuật ngữ và đại từ xưng hô nền đã khóa trong bộ nhớ tập."
        ),
        style_prompt=(
            "- Câu văn uyển chuyển, chọn lọc động từ và tính từ gợi hình, có độ lắng ở các đoạn độc thoại nội tâm.\n"
            "- Tạo nhịp kéo-buông rõ rệt giữa cảnh trữ tình sâu lắng và cao trào đối đầu.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    # 3 mẫu chuyên theo thể loại / ngôn ngữ
    _preset_entry(
        name="Light Novel Nhật hiện đại",
        source_lang="ja",
        mode="hybrid",
        description="Văn phong Light Novel Nhật hiện đại giàu nội tâm, lược chủ ngữ tự nhiên và giữ trọn sắc thái kính ngữ.",
        role_prompt=(
            "Bạn là biên dịch viên Light Novel và Web Novel tiếng Nhật chuyên nghiệp sang tiếng Việt hiện đại."
        ),
        task_prompt=(
            "- Dịch đầy đủ nguyên văn, truyền tải chính xác sắc thái kính ngữ, cách gọi tên, độc thoại hài hước và dòng suy nghĩ của nhân vật.\n"
            "- Phân tách rõ lời thoại trực tiếp với độc thoại nội tâm, giữ nguyên nhịp xuống dòng đặc trưng của Light Novel.\n"
            "- Tuân thủ tuyệt đối bảng thuật ngữ, nhân vật và các cặp xưng hô đã khóa."
        ),
        style_prompt=(
            "- Văn phong trẻ trung, sống động; lược chủ ngữ tự nhiên trong các câu kể liên tiếp thay vì lặp lại đại từ gượng gạo.\n"
            "- Xử lý tự nhiên các thán từ, câu bỏ lửng và từ láy tiếng Nhật mà không gây sượng.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Tiên hiệp / Huyền huyễn Trung",
        source_lang="zh",
        mode="hybrid",
        description="Hán-Việt hào hùng chuẩn xác cho cảnh giới và công pháp, xử lý tự nhiên thành ngữ 4 chữ, tuyệt đối tránh văn Convert.",
        role_prompt=(
            "Bạn là dịch giả tiểu thuyết Tiên hiệp / Huyền huyễn Trung Quốc sang tiếng Việt giàu khí chất cổ phong nhưng sáng nghĩa."
        ),
        task_prompt=(
            "- Dịch trọn vẹn từng câu chữ, giữ chuẩn tên cảnh giới tu luyện, công pháp, pháp bảo, đan dược, tông môn và chiêu thức.\n"
            "- Giữ nhất quán xưng hô cổ trang (tại hạ, đạo hữu, tiền bối, vãn bối, bản tọa, sư tôn...) theo hồ sơ quan hệ đã chốt.\n"
            "- Xử lý thành ngữ 4 chữ tiếng Trung sang thành ngữ tương đương hoặc diễn đạt tiếng Việt tự nhiên, tuyệt đối tránh lối văn Convert (đích, liễu, bất quá, cánh nhiên, nhất phiến...)."
        ),
        style_prompt=(
            "- Sử dụng Hán-Việt chọn lọc, hào sảng ở các phân đoạn đại chiến, độ kiếp, ngộ đạo và tuyên ngôn khí thế.\n"
            "- Giữ hội thoại thường ngày gọn sáng, dễ hiểu, không lạm dụng Hán-Việt sống sượng.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Hunter / Hệ thống Hàn",
        source_lang="ko",
        mode="hybrid",
        description="Nhịp văn dứt khoát, kịch tính, giữ nguyên bố cục khung thông báo Hệ thống và thuật ngữ game tự nhiên.",
        role_prompt=(
            "Bạn là dịch giả Web Novel Hàn Quốc thể loại Hunter / Hầm ngục / Hệ thống sang tiếng Việt hiện đại."
        ),
        task_prompt=(
            "- Dịch đầy đủ nguyên văn, giữ nhất quán tên bang hội, hầm ngục, kỹ năng, vật phẩm, chỉ số và thứ hạng (Rank S/A/B/C/D/E).\n"
            "- Chuyển ngữ tự nhiên kính ngữ Hàn Quốc sang cách xưng hô tiếng Việt hợp bối cảnh đô thị và đồng đội.\n"
            "- Giữ nguyên bố cục khung thông báo Hệ thống [ ... ], xuống dòng bảng chỉ số và dùng thuật ngữ game tự nhiên, dễ đọc theo bảng thuật ngữ."
        ),
        style_prompt=(
            "- Nhịp câu dứt khoát, tốc độ nhanh, đẩy cao kịch tính trong các pha giao chiến và mở cổng hầm ngục.\n"
            "- Lời thoại gọn gàng, hiện đại, tránh kéo dài lê thê hay cổ trang hóa không phù hợp.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Văn học Hiện đại Anh",
        source_lang="en",
        mode="hybrid",
        description="Câu văn thuần Việt tự nhiên, bỏ cấu trúc bị động và câu ghép rườm rà kiểu tiếng Anh.",
        role_prompt=(
            "Bạn là dịch giả tiểu thuyết và văn học hiện đại tiếng Anh sang tiếng Việt chuyên nghiệp, "
            "am hiểu văn hóa phương Tây và sắc thái khẩu ngữ tự nhiên."
        ),
        task_prompt=(
            "- Dịch đầy đủ nguyên văn, tuyệt đối không tóm tắt hay bỏ câu; tuân thủ bảng thuật ngữ và xưng hô đã khóa.\n"
            "- Chủ động chuyển các câu bị động tiếng Anh (was done by...) sang câu chủ động tiếng Việt tự nhiên, "
            "tách các câu ghép dài nhiều mệnh đề quan hệ thành câu gọn mạch lạc.\n"
            "- Chuyển đại từ I / you sang cặp xưng hô tiếng Việt hợp tuổi tác, vai vế và sắc thái tình cảm giữa hai nhân vật."
        ),
        style_prompt=(
            "- Văn phong thuần Việt hiện đại, mượt mà, giàu nhịp điệu, tránh dịch word-by-word kiểu sách giáo khoa.\n"
            "- Giữ nguyên tên riêng phương Tây theo bảng thuật ngữ, lời thoại tự nhiên sát tính cách nhân vật.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Giả tưởng / LitRPG Anh",
        source_lang="en",
        mode="hybrid",
        description="Văn phong giả tưởng hiện đại kèm từ Hán-Việt chọn lọc cho danh hiệu, ma pháp, bảo vật huyền bí và khung [ ... ].",
        role_prompt=(
            "Bạn là dịch giả tiểu thuyết Giả tưởng (Fantasy), Ma pháp và LitRPG tiếng Anh sang tiếng Việt giàu màu sắc kỳ ảo."
        ),
        task_prompt=(
            "- Dịch đầy đủ nguyên văn; giữ nhất quán tên nhân vật, địa danh, chủng tộc, kỹ năng, vật phẩm và tổ chức theo bảng thuật ngữ.\n"
            "- Với danh hiệu, ma pháp, bảo vật, tổ chức huyền bí (như Tử Thần Thực Tử, Trường Sinh Linh Giá, Phúc Lạc Dược), "
            "chủ động dùng từ Hán-Việt chọn lọc trang trọng khi phù hợp và bám sát cột `vn` / `han_viet` trong bảng thuật ngữ.\n"
            "- Giữ nguyên bố cục khung thông báo hệ thống [ ... ], < ... >, bảng chỉ số và cấp độ LitRPG gọn gàng, dễ đọc."
        ),
        style_prompt=(
            "- Nhịp văn phiêu lưu giả tưởng cuốn hút, mô tả ma pháp và giao chiến sinh động, rõ hình ảnh.\n"
            "- Hội thoại đời thường giữ thuần Việt tự nhiên; chỉ dùng sắc thái trang trọng/Hán-Việt cho thuật ngữ huyền bí và danh xưng quý tộc.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
    _preset_entry(
        name="Tiên hiệp / Dịch bắc cầu Anh",
        source_lang="en",
        mode="hybrid",
        description="Dành cho truyện tu luyện viết bằng tiếng Anh hoặc dịch bắc cầu Trung/Nhật → Anh → Việt; ưu tiên phục nguyên Hán-Việt chuẩn.",
        role_prompt=(
            "Bạn là dịch giả chuyên nghiệp cho tiểu thuyết Tu tiên / Huyền huyễn viết bằng tiếng Anh "
            "và truyện dịch bắc cầu Trung/Nhật → Anh → Việt."
        ),
        task_prompt=(
            "- Dịch đầy đủ nguyên văn, tuyệt đối giữ nhất quán tên nhân vật, tông môn, cảnh giới, công pháp và pháp bảo theo bảng thuật ngữ.\n"
            "- Chủ động phục nguyên thuật ngữ Hán-Việt chuẩn mực cho cảnh giới tu luyện (Kim Đan, Nguyên Anh, Luyện Khí...), "
            "công pháp, linh thú, pháp bảo và danh xưng cổ trang (Trưởng Lão, Tông Chủ, Tiền Bối, Đạo Hữu) thay vì dịch sát nghĩa tiếng Anh.\n"
            "- Chuyển đại từ I / you thành cặp xưng hô cổ trang chuẩn mực (ta-ngươi, tại hạ-các hạ, vãn bối-tiền bối, sư huynh-sư muội) theo hồ sơ quan hệ."
        ),
        style_prompt=(
            "- Văn phong hào sảng, cổ kính nhưng mạch lạc, thoát hoàn toàn cấu trúc câu dịch ngược từ tiếng Anh.\n"
            "- Tránh lạm dụng khẩu ngữ hiện đại trong hội thoại cổ trang; câu văn gãy gọn, giàu khí thế tu luyện.\n"
            f"{_VIETNAMESE_GUARDRAIL}"
        ),
    ),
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
    """Open a SQLite connection configured with WAL mode, foreign keys ON, and 30s busy timeout."""
    path = get_db_path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA busy_timeout = 30000;")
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
    """Insert 8 built-in prompt presets if absent, and safely upgrade untouched legacy built-ins
    without EVER overwriting user-customized presets."""
    inserted = 0
    for preset in DEFAULT_PROMPT_PRESETS:
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO prompt_presets (
                name, source_lang, mode, description, content, role_prompt, task_prompt, style_prompt
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                preset["name"],
                preset["source_lang"],
                preset["mode"],
                preset.get("description", ""),
                preset["content"],
                preset.get("role_prompt", ""),
                preset.get("task_prompt", ""),
                preset.get("style_prompt", ""),
            ),
        )
        inserted += cur.rowcount

        existing = conn.execute(
            "SELECT id, description, role_prompt, task_prompt, style_prompt FROM prompt_presets WHERE name = ?",
            (preset["name"],),
        ).fetchone()
        if existing is None:
            continue

        cur_desc = str(existing["description"] or "").strip()
        cur_role = str(existing["role_prompt"] or "").strip()
        cur_task = str(existing["task_prompt"] or "").strip()
        cur_style = str(existing["style_prompt"] or "").strip()

        is_empty_parts = not (cur_role or cur_task or cur_style)
        legacy_sigs = _LEGACY_UNMODIFIED_PRESET_SIGNATURES.get(preset["name"], set())
        v1_style = preset.get("style_prompt", "").replace(
            _VIETNAMESE_GUARDRAIL, _VIETNAMESE_GUARDRAIL_V1
        ).strip()
        is_v1_unmodified = (
            cur_role == preset.get("role_prompt", "").strip()
            and cur_task == preset.get("task_prompt", "").strip()
            and cur_style == v1_style
        )
        is_untouched_legacy = (
            (cur_role, cur_task, cur_style) in legacy_sigs or is_v1_unmodified
        )

        if is_empty_parts or is_untouched_legacy:
            conn.execute(
                """
                UPDATE prompt_presets
                SET description = ?,
                    content = ?,
                    role_prompt = ?,
                    task_prompt = ?,
                    style_prompt = ?
                WHERE id = ?
                """,
                (
                    preset.get("description", ""),
                    preset["content"],
                    preset.get("role_prompt", ""),
                    preset.get("task_prompt", ""),
                    preset.get("style_prompt", ""),
                    int(existing["id"]),
                ),
            )
        elif not cur_desc and preset.get("description"):
            conn.execute(
                "UPDATE prompt_presets SET description = ? WHERE id = ?",
                (preset["description"], int(existing["id"])),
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


def _migrate_series_allow_en(resolved_path: Path) -> None:
    """Safely rebuild `series` table in a single atomic transaction (with FK OFF outside TX)
    so legacy DBs with CHECK (source_lang IN ('ja', 'zh', 'ko')) accept 'en' without losing any rows."""
    conn = sqlite3.connect(str(resolved_path), timeout=30.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'series'"
        ).fetchone()
        if row is None:
            return
        create_sql = str(row["sql"] or "")
        if "'en'" in create_sql or '"en"' in create_sql:
            return

        existing_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(series)").fetchall()
        }
        sel_role = "COALESCE(role_prompt, '')" if "role_prompt" in existing_cols else "''"
        sel_task = "COALESCE(task_prompt, '')" if "task_prompt" in existing_cols else "''"
        sel_style = "COALESCE(style_prompt, '')" if "style_prompt" in existing_cols else "''"
        sel_mp = (
            "COALESCE(master_prompt_file, 'master_prompt_vn.xml')"
            if "master_prompt_file" in existing_cols
            else "'master_prompt_vn.xml'"
        )
        sel_hyb = (
            "COALESCE(hybrid_config_json, '{\"use_glossary\":true,\"use_characters\":true,\"use_relationships\":true,\"use_subarc\":false,\"rolling_context_lines\":5,\"en_han_viet_mode\":false}')"
            if "hybrid_config_json" in existing_cols
            else "'{\"use_glossary\":true,\"use_characters\":true,\"use_relationships\":true,\"use_subarc\":false,\"rolling_context_lines\":5,\"en_han_viet_mode\":false}'"
        )
        sel_created = (
            "created_at"
            if "created_at" in existing_cols
            else ("updated_at" if "updated_at" in existing_cols else "CURRENT_TIMESTAMP")
        )

        conn.execute("PRAGMA foreign_keys = OFF;")
        conn.execute("BEGIN IMMEDIATE;")
        try:
            conn.execute(
                """
                CREATE TABLE series_v2 (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    source_lang TEXT NOT NULL DEFAULT 'ja' CHECK (source_lang IN ('ja', 'zh', 'ko', 'en')),
                    translation_mode TEXT NOT NULL DEFAULT 'ln_vn' CHECK (translation_mode IN ('ln_vn', 'freeform', 'hybrid')),
                    system_prompt TEXT DEFAULT '',
                    role_prompt TEXT DEFAULT '',
                    task_prompt TEXT DEFAULT '',
                    style_prompt TEXT DEFAULT '',
                    master_prompt_file TEXT DEFAULT 'master_prompt_vn.xml',
                    hybrid_config_json TEXT DEFAULT '{"use_glossary":true,"use_characters":true,"use_relationships":true,"use_subarc":false,"rolling_context_lines":5,"en_han_viet_mode":false}',
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP
                )
                """
            )
            conn.execute(
                f"""
                INSERT INTO series_v2 (
                    id, title, source_lang, translation_mode, system_prompt,
                    role_prompt, task_prompt, style_prompt,
                    master_prompt_file, hybrid_config_json, created_at
                )
                SELECT
                    id, title, source_lang, translation_mode, COALESCE(system_prompt, ''),
                    {sel_role}, {sel_task}, {sel_style},
                    {sel_mp}, {sel_hyb}, {sel_created}
                FROM series
                """
            )
            conn.execute("DROP TABLE series;")
            conn.execute("ALTER TABLE series_v2 RENAME TO series;")
            conn.execute("COMMIT;")
        except Exception:
            conn.execute("ROLLBACK;")
            raise
        finally:
            conn.execute("PRAGMA foreign_keys = ON;")

        fk_issues = conn.execute("PRAGMA foreign_key_check;").fetchall()
        if fk_issues:
            raise RuntimeError(f"Foreign key check failed after series 'en' migration: {len(fk_issues)} issues")
    finally:
        conn.close()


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

    # Idempotent table-rebuild migration (Batch T): expand series.source_lang CHECK to include 'en'
    _migrate_series_allow_en(resolved_path)

    with db_session(resolved_path) as conn:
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

        # Seed / ensure persistent Task Model Routing Profiles (economy, quality, custom)
        current_task_models = get_setting(conn, "task_models", DEFAULT_TASK_MODELS)
        if not isinstance(current_task_models, dict):
            current_task_models = dict(DEFAULT_TASK_MODELS)
        existing_profiles = get_setting(conn, "task_model_profiles")
        if not isinstance(existing_profiles, list) or len(existing_profiles) == 0:
            default_profiles = build_default_task_model_profiles(current_task_models)
            set_setting(conn, "task_model_profiles", default_profiles)
            set_setting(conn, "active_task_profile_id", "custom")
        else:
            # Ensure the 3 core profiles always exist and have no retired 2.5/preview models
            by_id = {str(p.get("id")): p for p in existing_profiles if isinstance(p, dict) and p.get("id")}
            changed_profiles = False
            for core_prof in build_default_task_model_profiles(current_task_models):
                if core_prof["id"] not in by_id:
                    existing_profiles.append(core_prof)
                    changed_profiles = True
            if changed_profiles:
                set_setting(conn, "task_model_profiles", existing_profiles)
            if not get_setting(conn, "active_task_profile_id"):
                set_setting(conn, "active_task_profile_id", "custom")

        # Idempotent schema migration: 3-part prompts on series & prompt_presets (+ description)
        series_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(series)").fetchall()
        }
        for col in ("role_prompt", "task_prompt", "style_prompt"):
            if col not in series_cols:
                conn.execute(f"ALTER TABLE series ADD COLUMN {col} TEXT DEFAULT ''")

        preset_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(prompt_presets)").fetchall()
        }
        for col in ("description", "role_prompt", "task_prompt", "style_prompt"):
            if col not in preset_cols:
                conn.execute(f"ALTER TABLE prompt_presets ADD COLUMN {col} TEXT DEFAULT ''")

        # Idempotent schema migration: chapters.source_html & chapters.translated_title (Batch W)
        ch_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(chapters)").fetchall()
        }
        if "source_html" not in ch_cols:
            conn.execute(
                "ALTER TABLE chapters ADD COLUMN source_html TEXT DEFAULT ''"
            )
        if "translated_title" not in ch_cols:
            conn.execute(
                "ALTER TABLE chapters ADD COLUMN translated_title TEXT NOT NULL DEFAULT ''"
            )

        # Idempotent schema migration: sensitive_masks.source_lang
        sm_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(sensitive_masks)").fetchall()
        }
        if "source_lang" not in sm_cols:
            conn.execute(
                "ALTER TABLE sensitive_masks ADD COLUMN source_lang TEXT NOT NULL DEFAULT 'all'"
            )

        # Idempotent schema migration: characters.ai_display_name + ai_canonical_name + backfill
        char_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(characters)").fetchall()
        }
        if "ai_display_name" not in char_cols:
            conn.execute(
                "ALTER TABLE characters ADD COLUMN ai_display_name TEXT DEFAULT ''"
            )
        if "ai_canonical_name" not in char_cols:
            conn.execute(
                "ALTER TABLE characters ADD COLUMN ai_canonical_name TEXT DEFAULT ''"
            )
        conn.execute(
            """
            UPDATE characters
            SET ai_display_name = display_name
            WHERE TRIM(COALESCE(ai_display_name, '')) = ''
            """
        )
        conn.execute(
            """
            UPDATE characters
            SET ai_canonical_name = canonical_name
            WHERE TRIM(COALESCE(ai_canonical_name, '')) = ''
            """
        )

        # Idempotent schema migration: characters.first_seen_vol + backfill from earliest volume_character_states
        if "first_seen_vol" not in char_cols:
            conn.execute(
                "ALTER TABLE characters ADD COLUMN first_seen_vol INTEGER NOT NULL DEFAULT 1"
            )
            conn.execute(
                """
                UPDATE characters
                SET first_seen_vol = COALESCE(
                    (
                        SELECT MIN(v.volume_number)
                        FROM volume_character_states vcs
                        JOIN volumes v ON v.id = vcs.volume_id
                        WHERE vcs.character_id = characters.id
                    ),
                    1
                )
                """
            )

        # Idempotent schema migration: relationships evolution (valid_from_vol + proposed_* + multi-milestone UNIQUE)
        rel_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(relationships)").fetchall()
        }
        if "valid_from_vol" not in rel_cols:
            conn.execute(
                """
                CREATE TABLE relationships_v2 (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
                    source_char_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
                    target_char_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
                    valid_from_vol INTEGER NOT NULL DEFAULT 1,
                    pair_pronoun TEXT NOT NULL DEFAULT '',
                    rtas_score REAL DEFAULT 3.5,
                    notes TEXT DEFAULT '',
                    evidence_quote TEXT DEFAULT '',
                    needs_review INTEGER DEFAULT 1,
                    is_locked INTEGER DEFAULT 0,
                    last_updated_vol INTEGER DEFAULT 1,
                    proposed_pair TEXT DEFAULT '',
                    proposed_rtas REAL,
                    proposed_reason TEXT DEFAULT '',
                    proposed_vol INTEGER,
                    UNIQUE(series_id, source_char_id, target_char_id, valid_from_vol)
                )
                """
            )
            conn.execute(
                """
                INSERT INTO relationships_v2 (
                    id, series_id, source_char_id, target_char_id, valid_from_vol,
                    pair_pronoun, rtas_score, notes, evidence_quote,
                    needs_review, is_locked, last_updated_vol
                )
                SELECT
                    id, series_id, source_char_id, target_char_id, 1,
                    pair_pronoun, rtas_score, notes, evidence_quote,
                    needs_review, is_locked, COALESCE(last_updated_vol, 1)
                FROM relationships
                """
            )
            conn.execute("DROP TABLE relationships")
            conn.execute("ALTER TABLE relationships_v2 RENAME TO relationships")
        else:
            for col_name, col_def in (
                ("proposed_pair", "TEXT DEFAULT ''"),
                ("proposed_rtas", "REAL"),
                ("proposed_reason", "TEXT DEFAULT ''"),
                ("proposed_vol", "INTEGER"),
                ("narrative_pronoun", "TEXT NOT NULL DEFAULT ''"),
                ("condition_note", "TEXT NOT NULL DEFAULT ''"),
            ):
                if col_name not in rel_cols:
                    conn.execute(
                        f"ALTER TABLE relationships ADD COLUMN {col_name} {col_def}"
                    )

        # Ensure new Batch V columns exist even right after relationships_v2 rebuild
        rel_cols_after = {
            r["name"] for r in conn.execute("PRAGMA table_info(relationships)").fetchall()
        }
        for col_name, col_def in (
            ("narrative_pronoun", "TEXT NOT NULL DEFAULT ''"),
            ("condition_note", "TEXT NOT NULL DEFAULT ''"),
        ):
            if col_name not in rel_cols_after:
                conn.execute(
                    f"ALTER TABLE relationships ADD COLUMN {col_name} {col_def}"
                )

        # Idempotent schema migration (Batch V): glossary_terms.source_note (author's Hanja/origin annotation)
        gl_cols = {
            r["name"] for r in conn.execute("PRAGMA table_info(glossary_terms)").fetchall()
        }
        if "source_note" not in gl_cols:
            conn.execute(
                "ALTER TABLE glossary_terms ADD COLUMN source_note TEXT NOT NULL DEFAULT ''"
            )

        # Idempotent schema migration (Batch V): replace_history & nlp_dict_versions tables
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS replace_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
                scope TEXT NOT NULL DEFAULT 'translated',
                find_text TEXT NOT NULL,
                replace_text TEXT NOT NULL,
                chapters_affected INTEGER NOT NULL DEFAULT 0,
                total_matches INTEGER NOT NULL DEFAULT 0,
                snapshot_json TEXT NOT NULL,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS nlp_dict_versions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scope_key TEXT NOT NULL,
                lang TEXT NOT NULL,
                custom_heads_json TEXT NOT NULL DEFAULT '[]',
                custom_stopwords_json TEXT NOT NULL DEFAULT '[]',
                note TEXT DEFAULT '',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
            """
        )

        # Idempotent repair (Batch R): if a relationship has valid_from_vol earlier than
        # MAX(source.first_seen_vol, target.first_seen_vol) (caused by legacy DEFAULT 1 migration),
        # bump valid_from_vol to that minimum physically possible volume when no conflict exists.
        mismatched_rels = conn.execute(
            """
            SELECT r.id, r.series_id, r.source_char_id, r.target_char_id,
                   MAX(COALESCE(sc.first_seen_vol, 1), COALESCE(tc.first_seen_vol, 1)) AS min_vol
            FROM relationships r
            JOIN characters sc ON sc.id = r.source_char_id
            JOIN characters tc ON tc.id = r.target_char_id
            WHERE COALESCE(r.valid_from_vol, 1) < MAX(COALESCE(sc.first_seen_vol, 1), COALESCE(tc.first_seen_vol, 1))
            """
        ).fetchall()
        for mr in mismatched_rels:
            exists_target = conn.execute(
                """
                SELECT 1 FROM relationships
                WHERE series_id = ? AND source_char_id = ? AND target_char_id = ? AND valid_from_vol = ?
                """,
                (mr["series_id"], mr["source_char_id"], mr["target_char_id"], mr["min_vol"]),
            ).fetchone()
            if exists_target is None:
                conn.execute(
                    "UPDATE relationships SET valid_from_vol = ? WHERE id = ?",
                    (int(mr["min_vol"]), int(mr["id"])),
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
        ja_modern_default = next(
            (p for p in DEFAULT_PROMPT_PRESETS if p["name"] == "Light Novel Nhật hiện đại"),
            DEFAULT_PROMPT_PRESETS[0],
        )
        legacy_row = conn.execute(
            "SELECT id FROM prompt_presets WHERE name LIKE '%-style Nhật tự do' AND name != ?",
            (ja_modern_default["name"],),
        ).fetchone()
        if legacy_row is not None:
            exists_new = conn.execute(
                "SELECT id FROM prompt_presets WHERE name = ?",
                (ja_modern_default["name"],),
            ).fetchone()
            if exists_new is not None:
                conn.execute("DELETE FROM prompt_presets WHERE id = ?", (legacy_row["id"],))
            else:
                conn.execute(
                    """
                    UPDATE prompt_presets
                    SET name = ?, description = ?, content = ?, role_prompt = ?, task_prompt = ?, style_prompt = ?
                    WHERE id = ?
                    """,
                    (
                        ja_modern_default["name"],
                        ja_modern_default.get("description", ""),
                        ja_modern_default["content"],
                        ja_modern_default.get("role_prompt", ""),
                        ja_modern_default.get("task_prompt", ""),
                        ja_modern_default.get("style_prompt", ""),
                        legacy_row["id"],
                    ),
                )

        # Seed 6 curated default prompt presets
        seed_default_presets(conn)

        # Idempotent schema migration (Batch W): volume_images table
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS volume_images (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
                chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
                side TEXT NOT NULL DEFAULT 'raw' CHECK (side IN ('raw', 'translated')),
                filename TEXT NOT NULL,
                original_name TEXT NOT NULL DEFAULT '',
                display_order INTEGER NOT NULL DEFAULT 0,
                width INTEGER NOT NULL DEFAULT 0,
                height INTEGER NOT NULL DEFAULT 0,
                orientation TEXT NOT NULL DEFAULT 'portrait' CHECK (orientation IN ('portrait', 'landscape', 'square')),
                mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
                file_size INTEGER NOT NULL DEFAULT 0,
                caption TEXT NOT NULL DEFAULT '',
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(volume_id, filename)
            )
            """
        )

        # Idempotent schema migration (Batch X): chapters.is_continuation + chapters.include_in_toc
        ch_cols_x = {
            r["name"] for r in conn.execute("PRAGMA table_info(chapters)").fetchall()
        }
        added_is_cont = False
        added_inc_toc = False
        if "is_continuation" not in ch_cols_x:
            conn.execute(
                "ALTER TABLE chapters ADD COLUMN is_continuation INTEGER NOT NULL DEFAULT 0"
            )
            added_is_cont = True
        if "include_in_toc" not in ch_cols_x:
            conn.execute(
                "ALTER TABLE chapters ADD COLUMN include_in_toc INTEGER NOT NULL DEFAULT 1"
            )
            added_inc_toc = True
        if added_is_cont or added_inc_toc:
            import re as _re

            _split_cont_re = _re.compile(
                r"\s*(?:\((?:phần|part)\s*([2-9]|\d{2,})(?:\s*/\s*\d+)?\)|\(([2-9]|\d{2,})\s*/\s*\d+\)|-\s*(?:phần|part)\s*([2-9]|\d{2,}))\s*$",
                _re.IGNORECASE,
            )
            _aux_title_re = _re.compile(
                r"^(?:表紙|カバー|口絵|扉|目次|奥付|本扉|カラー口絵|cover|title\s*page|table\s*of\s*contents|toc|colophon|copyright|bìa(?:\s*sách|\s*&\s*.*)?|mục\s*lục)$",
                _re.IGNORECASE,
            )
            _img_tag_re = _re.compile(r"!\[[^\]]*\]\([^)\n]+\)")
            rows_ch = conn.execute(
                "SELECT id, title, raw_text, COALESCE(translated_title, '') AS translated_title FROM chapters"
            ).fetchall()
            for row_ch in rows_ch:
                ch_id = int(row_ch["id"])
                ch_title = str(row_ch["title"] or "").strip()
                tr_title = str(row_ch["translated_title"] or "").strip()
                raw_txt = str(row_ch["raw_text"] or "")
                pure_len = len(_img_tag_re.sub("", raw_txt).strip())
                is_cont = 1 if (added_is_cont and _split_cont_re.search(ch_title)) else 0
                inc_toc = 1
                if added_inc_toc:
                    if _aux_title_re.match(ch_title) or (
                        pure_len < 50 and not tr_title
                    ):
                        inc_toc = 0
                if is_cont == 1 or inc_toc == 0:
                    conn.execute(
                        "UPDATE chapters SET is_continuation = ?, include_in_toc = ? WHERE id = ?",
                        (is_cont, inc_toc, ch_id),
                    )

        # Idempotent composite indexes for heavy filter/sort queries (Batch P, V & W)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_glossary_terms_series_status ON glossary_terms(series_id, status)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_volume_glossary_freq_vol_term ON volume_glossary_freq(volume_id, term_id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chapters_volume_index ON chapters(volume_id, chapter_index)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_relationships_series_valid_vol ON relationships(series_id, valid_from_vol)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_replace_history_vol_id ON replace_history(volume_id, id DESC)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_nlp_dict_versions_scope ON nlp_dict_versions(scope_key, lang, id DESC)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_volume_images_vol_order ON volume_images(volume_id, display_order ASC, id ASC)"
        )

    return resolved_path
