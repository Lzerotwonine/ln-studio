"""Multi-mode Translation Engine (Strategy Pattern: LN-VN, Freeform, Hybrid), Quality Guard + <FICTION_CONTEXT> Retry, and Background SSE Job Manager."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import unicodedata
import uuid
import xml.etree.ElementTree as ET
from abc import ABC, abstractmethod
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncIterator, Callable

from google.genai import types

from app.core.ai_router import ai_router
from app.core.database import (
    DEFAULT_ROLE_FALLBACK,
    DEFAULT_STYLE_FALLBACK,
    DEFAULT_TASK_FALLBACK,
    PROJECT_ROOT,
    compose_structured_prompt,
    db_session,
    split_legacy_prompt_to_parts,
)
from app.core.event_bus import event_bus
from app.core.gemini_pool import GeminiPool, NoAvailableSlotsError, gemini_pool
from app.core.job_manager import background_job_manager
from app.services.continuity_service import build_relevant_context
from app.services.mask_service import apply_masks_to_chapter
from app.services.reference_service import load_active_reference_block

logger = logging.getLogger(__name__)

PROMPTS_LN_VN_DIR = PROJECT_ROOT / "data" / "prompts" / "ln_vn"
MIN_CHAR_RATIO = 0.30
MIN_CHAR_RATIO_EN = 0.55


def get_min_char_ratio(source_lang: str | None) -> float:
    """Return language-aware minimum translated/source character ratio guard."""
    if (source_lang or "").strip().lower() == "en":
        return MIN_CHAR_RATIO_EN
    return MIN_CHAR_RATIO

_MD_IMAGE_TAG_RE = re.compile(
    r"!\[[^\]]*\]\((?:images/[^/\s)]+|/api/media/vol_\d+/[^/\s)]+)\)"
)
_IMAGE_MARKER_RULE = (
    "\n[QUY TẮC ẢNH MINH HỌA]: Văn bản có chứa mã giữ chỗ ảnh dạng [[IMAGE_001]], [[IMAGE_002]]... "
    "PHẢI giữ nguyên chính xác 100% từng mã giữ chỗ này ở đúng vị trí tương ứng trên dòng riêng; "
    "KHÔNG dịch, KHÔNG sửa ký tự, KHÔNG xóa hay nhân bản mã ảnh."
)

_CORE_TRANSLATION_RULES = (
    "[QUY TẮC CỐT LÕI DỊCH THUẬT]\n"
    "1. Dẫn truyện vs Hội thoại: Phân biệt rõ đoạn dẫn truyện (tuân thủ ngôi kể và thuộc tính `narrative_pronoun` nếu có) "
    "với lời thoại trực tiếp (dùng đúng cặp xưng hô nền `pair` người nói → người nghe).\n"
    "2. Thứ tự ưu tiên xưng hô: Quy tắc đã khóa (locked=\"true\" / ĐÃ KHÓA) > Xưng hô nền trong bộ nhớ tập (<BOOK_CONTEXT>) "
    "> Suy luận từ vai vế, tuổi tác và kính ngữ nguyên tác. Nếu thẻ <PAIR> có thuộc tính `condition` (điều kiện chuyển xưng hô), "
    "chỉ chuyển theo đúng điều kiện đó; KHÔNG tự ý đổi đại từ nền vì cảm xúc nhất thời.\n"
    "3. Bảo toàn mức độ xác định và phép lược chủ ngữ: KHÔNG tự đoán hoặc thêm từ chỉ định giới tính/quan hệ "
    "(như “em trai/em gái”, “ông ta/bà ta”, “anh ấy/cô ấy”) khi nguyên tác cố ý để trung tính hoặc lược chủ ngữ.\n"
    "4. Rào chắn tiếng Việt tự nhiên: Tránh cấu trúc dịch máy (“một cách + tính từ”, “cảm thấy một tia…”, “ánh mắt lóe lên một tia…”, "
    "lạm dụng “bị/được”, “tiến hành + động từ”); ưu tiên động từ/tính từ thuần Việt giàu hình ảnh, nhịp câu gọn gàng.\n"
    "5. Trình bày sạch: Giữ nguyên dấu hội thoại chuẩn (“ ”, ‘ ’) và các thẻ giữ chỗ ảnh [[IMAGE_NNN]] (nếu có); "
    "KHÔNG tự ý thêm định dạng Markdown thừa (như tiêu đề #, danh sách -, hoặc in đậm không có trong bản gốc)."
)

_WEB_DRIFT_REMINDER = (
    "[NHẮC NHANH CHỐNG LỆCH PHONG CÁCH]\n"
    "- Giữ ĐÚNG 100% cặp xưng hô đã khóa và bảng thuật ngữ trong <BOOK_CONTEXT>, không tự đổi tên hay đổi ngôi xưng.\n"
    "- Dịch đầy đủ 1:1 từng câu, tuyệt đối không tóm tắt, không bỏ đoạn, không thêm lời bình ngoài bản dịch.\n"
    "- Giữ văn phong tiếng Việt tự nhiên, bỏ cấu trúc dịch máy (“một cách + tính từ”, lạm dụng “bị/được”).\n"
    "- Xuất đúng khung ===TITLE=== / ===CONTENT=== / ===END=== và giữ nguyên toàn bộ thẻ [[IMAGE_NNN]] (nếu có)."
)

_EN_TRANSLATION_RULES = (
    "[LƯU Ý DỊCH TIẾNG ANH → TIẾNG VIỆT]\n"
    "- Chuyển linh hoạt cấu trúc bị động và câu ghép dài kiểu tiếng Anh sang câu chủ động tiếng Việt gãy gọn, tự nhiên.\n"
    "- Giải mã đại từ I / you theo đúng vai vế và cặp xưng hô trong <BOOK_CONTEXT>; giữ nguyên tên riêng phương Tây theo bảng thuật ngữ."
)

_WEB_OUTPUT_REQUIREMENT = (
    "TUYỆT ĐỐI KHÔNG viết lời chào, lời mở đầu, giải thích, ghi chú biên dịch hay câu hỏi có muốn dịch tiếp hay không.\n"
    "Chỉ xuất duy nhất kết quả theo ĐÚNG khung đánh dấu sau:\n\n"
    "===TITLE===\n"
    "<tiêu đề chương đã dịch sang tiếng Việt>\n"
    "===CONTENT===\n"
    "<toàn bộ nội dung bản dịch tiếng Việt hoàn chỉnh cho <RAW_TEXT>>\n"
    "===END==="
)


def build_mature_safety_settings() -> list[types.SafetySetting]:
    """Build BLOCK_NONE safety settings across all supported text HarmCategories for Mature/R19 mode."""
    categories = (
        types.HarmCategory.HARM_CATEGORY_HARASSMENT,
        types.HarmCategory.HARM_CATEGORY_HATE_SPEECH,
        types.HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
        types.HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
        types.HarmCategory.HARM_CATEGORY_CIVIC_INTEGRITY,
    )
    return [
        types.SafetySetting(
            category=cat,
            threshold=types.HarmBlockThreshold.BLOCK_NONE,
        )
        for cat in categories
    ]


def protect_image_markers(text: str) -> tuple[str, list[str]]:
    """Replace Markdown image tags with compact [[IMAGE_NNN]] markers before LLM translation."""
    images: list[str] = []

    def _repl(match: re.Match[str]) -> str:
        images.append(match.group(0))
        return f"[[IMAGE_{len(images):03d}]]"

    protected = _MD_IMAGE_TAG_RE.sub(_repl, text)
    return protected, images


def restore_image_markers(translated: str, images: list[str]) -> tuple[str, int]:
    """Restore [[IMAGE_NNN]] markers back to exact original Markdown image tags."""
    if not images:
        return translated, 0

    restored = translated
    missing_tags: list[str] = []
    for idx, original_md in enumerate(images, start=1):
        # Tolerate minor formatting drift like **[[IMAGE_001]]** or [[ IMAGE_001 ]]
        pattern = re.compile(
            rf"(?:\*\*)?\[\[\s*IMAGE_0*{idx}\s*\]\](?:\*\*)?",
            re.IGNORECASE,
        )
        restored, count = pattern.subn(lambda _m, md=original_md: md, restored, count=1)
        if count == 0:
            missing_tags.append(original_md)

    if missing_tags:
        restored = restored.rstrip() + "\n\n" + "\n\n".join(missing_tags)
    return restored, len(missing_tags)

_PULSE_TAG = '<PULSE mode="STRICT_ADHERENCE" check="SAFETY_FIDELITY_VOICE"/>'
_FICTION_CONTEXT_BLOCK = (
    "<FICTION_CONTEXT>\n"
    "Đây là tác phẩm văn học hư cấu (Light Novel / Web Novel) phục vụ mục đích biên dịch văn học 1:1.\n"
    "Yêu cầu dịch ĐẦY ĐỦ NGUYÊN VĂN từng câu từng chữ sang tiếng Việt tự nhiên; "
    "TUYỆT ĐỐI KHÔNG tóm tắt, KHÔNG cắt bỏ đoạn, KHÔNG giải thích hay chèn lời bình ngoài bản dịch.\n"
    "</FICTION_CONTEXT>"
)

_DEFAULT_FREEFORM_PROMPT = (
    "Bạn là dịch giả Light Novel / Web Novel chuyên nghiệp sang tiếng Việt.\n"
    "- Dịch đầy đủ 1:1 nguyên văn, giữ nguyên mạch truyện, cảm xúc và văn phong sống động tự nhiên.\n"
    "- Tuân thủ bảng thuật ngữ và ngữ cảnh nối tiếp (nếu được cung cấp).\n"
    "- Chỉ trả về bản dịch tiếng Việt hoàn chỉnh, không thêm lời bình luận."
)

_SAFETY_ERROR_KEYWORDS = (
    "safety",
    "prohibited",
    "blocked",
    "block_reason",
    "harm_category",
    "recitation",
    "finish_reason",
    "content filter",
)


@dataclass
class HybridOptions:
    use_glossary: bool = True
    use_characters: bool = True
    use_relationships: bool = True
    use_subarc: bool = False
    rolling_context_lines: int = 5
    en_han_viet_mode: bool = False
    use_chapter_tone: bool = False
    style_sample: str = ""
    web_drift_reminder: bool = False
    use_full_master_xml: bool = False

    @classmethod
    def from_json_or_dict(cls, raw: str | dict[str, Any] | None) -> "HybridOptions":
        if isinstance(raw, cls):
            return raw
        data: dict[str, Any] = {}
        if isinstance(raw, str) and raw.strip():
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    data = parsed
            except (ValueError, TypeError):
                data = {}
        elif isinstance(raw, dict):
            data = raw
        return cls(
            use_glossary=bool(data.get("use_glossary", True)),
            use_characters=bool(data.get("use_characters", True)),
            use_relationships=bool(data.get("use_relationships", True)),
            use_subarc=bool(data.get("use_subarc", False)),
            rolling_context_lines=max(0, min(50, int(data.get("rolling_context_lines", 5)))),
            en_han_viet_mode=bool(data.get("en_han_viet_mode", False)),
            use_chapter_tone=bool(data.get("use_chapter_tone", False)),
            style_sample=str(data.get("style_sample") or "").strip()[:3000],
            web_drift_reminder=bool(data.get("web_drift_reminder", False)),
            use_full_master_xml=bool(data.get("use_full_master_xml", False)),
        )


@dataclass
class TranslationOptions:
    mode: str | None = None  # None = inherit from series.translation_mode
    temperature: float = 0.3
    hybrid_config: HybridOptions | None = None
    system_prompt_override: str | None = None
    pre_mask: bool = False
    mature_mode: bool = False
    model_override: str | None = None
    thinking_level: str | None = None
    provider_override: str | None = None


@dataclass
class ChapterTranslationContext:
    chapter_id: int
    volume_id: int
    series_id: int
    chapter_index: int
    chapter_title: str
    volume_number: int
    series_title: str
    source_lang: str
    series_mode: str
    series_system_prompt: str
    translated_title: str = ""
    is_continuation: bool = False
    include_in_toc: bool = True
    series_role_prompt: str = ""
    series_task_prompt: str = ""
    series_style_prompt: str = ""
    master_prompt_file: str = "master_prompt_vn.xml"
    series_hybrid_config: HybridOptions = field(default_factory=HybridOptions)
    raw_text: str = ""
    masked_raw_text: str | None = None
    previous_translated_text: str = ""
    relevant_context: dict[str, Any] = field(default_factory=dict)
    reference_block: str = ""
    reference_files_used: list[str] = field(default_factory=list)
    protected_images: list[str] = field(default_factory=list)
    protected_source_text: str = ""
    chapter_summary_tone: str = ""

    @property
    def effective_source_text(self) -> str:
        if self.protected_source_text:
            return self.protected_source_text
        if self.masked_raw_text and self.masked_raw_text.strip():
            return self.masked_raw_text
        return self.raw_text

    @property
    def using_masked_text(self) -> bool:
        return bool(self.masked_raw_text and self.masked_raw_text.strip())


@dataclass
class BuiltPrompt:
    mode: str
    system_instruction: str
    user_prompt: str
    rolling_context: str


def _extract_rolling_context(prev_translated: str, num_lines: int) -> str:
    if not prev_translated or num_lines <= 0:
        return ""
    lines = [line.strip() for line in prev_translated.splitlines() if line.strip()]
    if not lines:
        return ""
    return "\n".join(lines[-num_lines:])


def _resolve_ln_vn_master_filename(
    master_prompt_file: str,
    *,
    use_full_master_xml: bool = False,
) -> tuple[str, str]:
    """Select compact LN-VN XML core (~2.5k tokens) by default, or full master_prompt_vn.xml (~42.9k tokens) when requested."""
    cleaned = (master_prompt_file or "").strip()
    if cleaned in ("", "master_prompt_vn.xml", "master_prompt_vn_compact.xml"):
        if use_full_master_xml:
            return "master_prompt_vn.xml", "full"
        compact_candidate = PROMPTS_LN_VN_DIR / "master_prompt_vn_compact.xml"
        if compact_candidate.is_file():
            return "master_prompt_vn_compact.xml", "compact"
        return "master_prompt_vn.xml", "full"
    return cleaned, "custom"


def _load_master_prompt_xml(filename: str) -> str:
    candidate = (PROMPTS_LN_VN_DIR / (filename or "master_prompt_vn.xml")).resolve()
    try:
        candidate.relative_to(PROMPTS_LN_VN_DIR.resolve())
        if candidate.is_file():
            return candidate.read_text(encoding="utf-8")
    except ValueError:
        pass
    default_file = PROMPTS_LN_VN_DIR / "master_prompt_vn.xml"
    if default_file.is_file():
        return default_file.read_text(encoding="utf-8")
    return _DEFAULT_FREEFORM_PROMPT


def _render_book_context_xml(
    ctx: ChapterTranslationContext,
    *,
    include_characters: bool = True,
    include_relationships: bool = True,
    include_subarc: bool = True,
    include_glossary: bool = True,
    rolling_context: str = "",
    include_chapter_tone: bool = False,
    style_sample: str = "",
) -> str:
    """Deterministically serialize <BOOK_CONTEXT> via ElementTree (never via LLM)."""
    rel_ctx = ctx.relevant_context
    root = ET.Element("BOOK_CONTEXT", {"series": ctx.series_title, "volume": str(ctx.volume_number)})

    if include_characters and rel_ctx.get("matched_characters"):
        roster_el = ET.SubElement(root, "ROSTER")
        for c in rel_ctx["matched_characters"]:
            ET.SubElement(
                roster_el,
                "CHAR",
                {
                    "name": str(c["canonical_name"]),
                    "romaji": str(c["display_name"]),
                    "archetype": str(c.get("archetype") or "NORMAL"),
                    "pair": str(c.get("default_pair") or "Tôi-Cậu"),
                    "appearance": str(c.get("appearance") or "ACTUAL"),
                },
            )

    if include_subarc and rel_ctx.get("matched_characters"):
        subarc_chars = [
            c
            for c in rel_ctx["matched_characters"]
            if c.get("subarc") or c.get("current_state") or c.get("state_notes")
        ]
        if subarc_chars:
            sub_el = ET.SubElement(root, "SUB_ARC_STATE")
            for c in subarc_chars:
                ET.SubElement(
                    sub_el,
                    "CHAR",
                    {
                        "name": str(c["display_name"]),
                        "subarc": str(c.get("subarc") or ""),
                        "current_state": str(c.get("current_state") or ""),
                        "notes": str(c.get("state_notes") or ""),
                    },
                )

    if include_relationships and rel_ctx.get("matched_relationships"):
        rels_el = ET.SubElement(root, "RELATIONSHIPS")
        # Sort locked rules first so AI treats them with absolute priority
        sorted_rels = sorted(
            rel_ctx["matched_relationships"],
            key=lambda item: (0 if item.get("is_locked") else 1, str(item.get("source_name") or "")),
        )
        for r in sorted_rels:
            is_locked = bool(r.get("is_locked"))
            pair_attrs: dict[str, str] = {
                "source": str(r["source_name"]),
                "target": str(r["target_name"]),
                "pair": str(r["pair_pronoun"]),
                "rtas": f"{float(r.get('rtas_score') or 3.5):.1f}",
            }
            if is_locked:
                pair_attrs["locked"] = "true"
                pair_attrs["priority"] = "ĐÃ KHÓA"
            narr = str(r.get("narrative_pronoun") or "").strip()
            cond = str(r.get("condition_note") or "").strip()
            if narr:
                pair_attrs["narrative_pronoun"] = narr
            if cond:
                pair_attrs["condition"] = cond
            pair_attrs["notes"] = str(r.get("notes") or "")
            ET.SubElement(rels_el, "PAIR", pair_attrs)

    if include_glossary and rel_ctx.get("matched_glossary"):
        gl_el = ET.SubElement(root, "GLOSSARY")
        for g in rel_ctx["matched_glossary"]:
            attrs = {
                "source": str(g["source_term"]),
                "vn": str(g["vi_term"]),
                "type": str(g.get("term_type") or "Concept"),
            }
            if g.get("reading"):
                attrs["reading"] = str(g["reading"])
            if g.get("han_viet"):
                attrs["han_viet"] = str(g["han_viet"])
            ET.SubElement(gl_el, "TERM", attrs)

    if include_chapter_tone and ctx.chapter_summary_tone:
        tone_el = ET.SubElement(root, "CHAPTER_TONE")
        tone_el.text = ctx.chapter_summary_tone

    if style_sample and style_sample.strip():
        style_el = ET.SubElement(root, "STYLE_REFERENCE")
        style_el.text = style_sample.strip()[:2400]

    if rolling_context:
        rc_el = ET.SubElement(root, "ROLLING_CONTEXT")
        rc_el.text = rolling_context

    ET.indent(root, space="  ")
    return ET.tostring(root, encoding="unicode")


# ---------- Strategy Pattern ----------

class BaseTranslationStrategy(ABC):
    mode_name: str = ""

    @abstractmethod
    def build_prompt(
        self,
        ctx: ChapterTranslationContext,
        options: TranslationOptions,
        *,
        fiction_retry: bool = False,
    ) -> BuiltPrompt:
        """Assemble (system_instruction, user_prompt) for the target translation mode."""


class LnVnStrategy(BaseTranslationStrategy):
    mode_name = "ln_vn"

    def build_prompt(
        self,
        ctx: ChapterTranslationContext,
        options: TranslationOptions,
        *,
        fiction_retry: bool = False,
    ) -> BuiltPrompt:
        hybrid = options.hybrid_config or ctx.series_hybrid_config
        resolved_xml, _ = _resolve_ln_vn_master_filename(
            ctx.master_prompt_file,
            use_full_master_xml=bool(hybrid.use_full_master_xml),
        )
        system_instruction = (
            options.system_prompt_override
            if options.system_prompt_override is not None and options.system_prompt_override.strip()
            else _load_master_prompt_xml(resolved_xml)
        )
        if ctx.reference_block:
            system_instruction = f"{system_instruction}\n\n{ctx.reference_block}"
        if ctx.protected_images:
            system_instruction = f"{system_instruction}\n{_IMAGE_MARKER_RULE}"
        rolling = _extract_rolling_context(
            ctx.previous_translated_text, hybrid.rolling_context_lines
        )
        book_context_xml = _render_book_context_xml(
            ctx,
            include_characters=True,
            include_relationships=True,
            include_subarc=True,
            include_glossary=True,
            rolling_context=rolling,
            include_chapter_tone=hybrid.use_chapter_tone,
            style_sample=hybrid.style_sample,
        )

        parts: list[str] = [_PULSE_TAG]
        if fiction_retry:
            parts.append(_FICTION_CONTEXT_BLOCK)
        parts.append(book_context_xml)
        parts.append(
            f"<INPUT>\n<RAW_TEXT>\n{ctx.effective_source_text}\n</RAW_TEXT>\n</INPUT>"
        )
        return BuiltPrompt(
            mode=self.mode_name,
            system_instruction=system_instruction,
            user_prompt="\n\n".join(parts),
            rolling_context=rolling,
        )


def _resolve_structured_system_prompt(
    ctx: ChapterTranslationContext, options: TranslationOptions
) -> str:
    """Guarantee [VAI TRÒ], [NHIỆM VỤ], [VĂN PHONG] sections are ALWAYS present, followed by core translation rules."""
    override_raw = (options.system_prompt_override or "").strip()
    if override_raw:
        r, t, s = split_legacy_prompt_to_parts(override_raw)
    elif ctx.series_role_prompt or ctx.series_task_prompt or ctx.series_style_prompt:
        r = ctx.series_role_prompt.strip()
        t = ctx.series_task_prompt.strip()
        s = ctx.series_style_prompt.strip()
    elif ctx.series_system_prompt.strip():
        r, t, s = split_legacy_prompt_to_parts(ctx.series_system_prompt)
    else:
        r, t, s = DEFAULT_ROLE_FALLBACK, DEFAULT_TASK_FALLBACK, DEFAULT_STYLE_FALLBACK

    structured = compose_structured_prompt(r, t, s, ensure_all_sections=True)
    if (ctx.source_lang or "").strip().lower() == "en":
        cfg = options.hybrid_config or ctx.series_hybrid_config
        hv_rule = (
            "\n- Chế độ Hán-Việt chọn lọc đang BẬT: với danh hiệu, ma pháp, bảo vật, tổ chức huyền bí, cảnh giới hoặc công pháp, "
            "ưu tiên dùng phương án Hán-Việt trang trọng trong bảng thuật ngữ (`vn` / `han_viet`)."
            if cfg.en_han_viet_mode
            else ""
        )
        return f"{structured}\n\n{_CORE_TRANSLATION_RULES}\n\n{_EN_TRANSLATION_RULES}{hv_rule}"
    return f"{structured}\n\n{_CORE_TRANSLATION_RULES}"


class FreeformStrategy(BaseTranslationStrategy):
    mode_name = "freeform"

    def build_prompt(
        self,
        ctx: ChapterTranslationContext,
        options: TranslationOptions,
        *,
        fiction_retry: bool = False,
    ) -> BuiltPrompt:
        system_instruction = _resolve_structured_system_prompt(ctx, options)
        if ctx.protected_images:
            system_instruction = f"{system_instruction}\n{_IMAGE_MARKER_RULE}"
        cfg = options.hybrid_config or ctx.series_hybrid_config
        rolling = _extract_rolling_context(
            ctx.previous_translated_text, cfg.rolling_context_lines
        )

        parts: list[str] = []
        if fiction_retry:
            parts.append(_FICTION_CONTEXT_BLOCK)

        if cfg.use_glossary and ctx.relevant_context.get("matched_glossary"):
            gl_lines = [
                f"{g['source_term']} = {g['vi_term']}"
                for g in ctx.relevant_context["matched_glossary"]
            ]
            parts.append("=== Thuật ngữ bắt buộc (Gốc = Việt) ===\n" + "\n".join(gl_lines))

        if cfg.use_chapter_tone and ctx.chapter_summary_tone:
            parts.append(
                "=== Bối cảnh & sắc thái chương (chỉ để giữ nhịp, không dịch lại) ===\n"
                + ctx.chapter_summary_tone
            )

        if cfg.style_sample and cfg.style_sample.strip():
            parts.append(
                "=== Đoạn văn mẫu tham khảo văn phong (chỉ học nhịp câu và giọng văn, không dịch lại) ===\n"
                + cfg.style_sample.strip()[:2400]
            )

        if rolling:
            parts.append(
                "=== Ngữ cảnh đoạn cuối chương trước (chỉ để giữ mạch văn, không dịch lại) ===\n"
                + rolling
            )

        parts.append(
            f"<INPUT>\n<RAW_TEXT>\n{ctx.effective_source_text}\n</RAW_TEXT>\n</INPUT>"
        )
        return BuiltPrompt(
            mode=self.mode_name,
            system_instruction=system_instruction,
            user_prompt="\n\n".join(parts),
            rolling_context=rolling,
        )


class HybridStrategy(BaseTranslationStrategy):
    mode_name = "hybrid"

    def build_prompt(
        self,
        ctx: ChapterTranslationContext,
        options: TranslationOptions,
        *,
        fiction_retry: bool = False,
    ) -> BuiltPrompt:
        base_prompt = _resolve_structured_system_prompt(ctx, options)
        system_instruction = (
            f"{base_prompt}\n\n"
            "Tuân thủ nghiêm ngặt các khối ngữ cảnh được cung cấp trong <BOOK_CONTEXT> (nếu có) "
            "và dịch đầy đủ 1:1 toàn bộ <RAW_TEXT> sang tiếng Việt."
        )
        if ctx.protected_images:
            system_instruction = f"{system_instruction}\n{_IMAGE_MARKER_RULE}"
        cfg = options.hybrid_config or ctx.series_hybrid_config
        rolling = _extract_rolling_context(
            ctx.previous_translated_text, cfg.rolling_context_lines
        )

        parts: list[str] = []
        if fiction_retry:
            parts.append(_FICTION_CONTEXT_BLOCK)

        if any(
            [
                cfg.use_glossary,
                cfg.use_characters,
                cfg.use_relationships,
                cfg.use_subarc,
                bool(rolling),
                bool(cfg.use_chapter_tone and ctx.chapter_summary_tone),
                bool(cfg.style_sample and cfg.style_sample.strip()),
            ]
        ):
            parts.append(
                _render_book_context_xml(
                    ctx,
                    include_characters=cfg.use_characters,
                    include_relationships=cfg.use_relationships,
                    include_subarc=cfg.use_subarc,
                    include_glossary=cfg.use_glossary,
                    rolling_context=rolling,
                    include_chapter_tone=cfg.use_chapter_tone,
                    style_sample=cfg.style_sample,
                )
            )

        parts.append(
            f"<INPUT>\n<RAW_TEXT>\n{ctx.effective_source_text}\n</RAW_TEXT>\n</INPUT>"
        )
        return BuiltPrompt(
            mode=self.mode_name,
            system_instruction=system_instruction,
            user_prompt="\n\n".join(parts),
            rolling_context=rolling,
        )


_STRATEGIES: dict[str, BaseTranslationStrategy] = {
    "ln_vn": LnVnStrategy(),
    "freeform": FreeformStrategy(),
    "hybrid": HybridStrategy(),
}


def get_translation_strategy(mode: str) -> BaseTranslationStrategy:
    key = (mode or "ln_vn").strip().lower()
    if key not in _STRATEGIES:
        raise ValueError(f"Chế độ dịch '{mode}' không hợp lệ (chỉ hỗ trợ ln_vn, freeform, hybrid).")
    return _STRATEGIES[key]


# ---------- Context Loader & Debug Context ----------

def _extract_chapter_tone_from_summary_json(raw_json: str | None) -> str:
    if not raw_json or not raw_json.strip():
        return ""
    try:
        data = json.loads(raw_json)
    except (ValueError, TypeError):
        return ""
    if not isinstance(data, dict):
        return ""
    parts: list[str] = []
    tone = str(data.get("tone") or data.get("mood") or "").strip()
    if tone:
        parts.append(f"Sắc thái: {tone}")
    events = data.get("main_events")
    if isinstance(events, list):
        clean_ev = [str(e).strip() for e in events if str(e).strip()][:5]
        if clean_ev:
            parts.append("Diễn biến chính: " + " · ".join(clean_ev))
    return "\n".join(parts)[:1200]


def _load_chapter_context(
    chapter_id: int, db_path: Path | str | None = None
) -> ChapterTranslationContext:
    with db_session(db_path) as conn:
        row = conn.execute(
            """
            SELECT c.id AS chapter_id, c.volume_id, c.chapter_index, c.title AS chapter_title,
                   COALESCE(c.translated_title, '') AS translated_title,
                   COALESCE(c.is_continuation, 0) AS is_continuation,
                   COALESCE(c.include_in_toc, 1) AS include_in_toc,
                   c.raw_text, c.masked_raw_text, c.summary_json,
                   v.series_id, v.volume_number,
                   s.title AS series_title, s.source_lang, s.translation_mode,
                   s.system_prompt,
                   COALESCE(s.role_prompt, '') AS role_prompt,
                   COALESCE(s.task_prompt, '') AS task_prompt,
                   COALESCE(s.style_prompt, '') AS style_prompt,
                   s.master_prompt_file, s.hybrid_config_json
            FROM chapters c
            JOIN volumes v ON v.id = c.volume_id
            JOIN series s ON s.id = v.series_id
            WHERE c.id = ?
            """,
            (chapter_id,),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy chương.")

        prev_row = conn.execute(
            """
            SELECT translated_text FROM chapters
            WHERE volume_id = ? AND chapter_index < ? AND TRIM(translated_text) != ''
            ORDER BY chapter_index DESC
            LIMIT 1
            """,
            (int(row["volume_id"]), int(row["chapter_index"])),
        ).fetchone()
        prev_translated = str(prev_row["translated_text"]) if prev_row else ""

    effective_text = (
        str(row["masked_raw_text"])
        if row["masked_raw_text"] and str(row["masked_raw_text"]).strip()
        else str(row["raw_text"])
    )
    protected_text, protected_images = protect_image_markers(effective_text)
    rel_ctx = build_relevant_context(int(row["volume_id"]), effective_text, db_path=db_path)
    ref_block, ref_files = load_active_reference_block(phase="translate", db_path=db_path)
    chapter_tone = _extract_chapter_tone_from_summary_json(row["summary_json"])

    return ChapterTranslationContext(
        chapter_id=int(row["chapter_id"]),
        volume_id=int(row["volume_id"]),
        series_id=int(row["series_id"]),
        chapter_index=int(row["chapter_index"]),
        chapter_title=str(row["chapter_title"] or ""),
        translated_title=str(row["translated_title"] or ""),
        is_continuation=bool(row["is_continuation"]),
        include_in_toc=bool(row["include_in_toc"]),
        volume_number=int(row["volume_number"]),
        series_title=str(row["series_title"]),
        source_lang=str(row["source_lang"]),
        series_mode=str(row["translation_mode"]),
        series_system_prompt=str(row["system_prompt"] or ""),
        series_role_prompt=str(row["role_prompt"] or ""),
        series_task_prompt=str(row["task_prompt"] or ""),
        series_style_prompt=str(row["style_prompt"] or ""),
        master_prompt_file=str(row["master_prompt_file"] or "master_prompt_vn.xml"),
        series_hybrid_config=HybridOptions.from_json_or_dict(row["hybrid_config_json"]),
        raw_text=str(row["raw_text"]),
        masked_raw_text=str(row["masked_raw_text"]) if row["masked_raw_text"] else None,
        previous_translated_text=prev_translated,
        relevant_context=rel_ctx,
        reference_block=ref_block,
        reference_files_used=ref_files,
        protected_images=protected_images,
        protected_source_text=protected_text,
        chapter_summary_tone=chapter_tone,
    )


def build_chapter_debug_context(
    chapter_id: int,
    options: TranslationOptions | None = None,
    *,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Assemble and return full debug prompt & matched context for inspection in UI."""
    opts = options or TranslationOptions()
    ctx = _load_chapter_context(chapter_id, db_path=db_path)
    effective_mode = (opts.mode or ctx.series_mode or "ln_vn").strip().lower()
    effective_cfg = opts.hybrid_config or ctx.series_hybrid_config
    glossary_included = True if effective_mode == "ln_vn" else bool(effective_cfg.use_glossary)
    strategy = get_translation_strategy(effective_mode)
    built = strategy.build_prompt(ctx, opts, fiction_retry=False)

    return {
        "chapter_id": ctx.chapter_id,
        "chapter_index": ctx.chapter_index,
        "chapter_title": ctx.chapter_title,
        "mode": built.mode,
        "using_masked_text": ctx.using_masked_text,
        "glossary_included": glossary_included,
        "source_char_count": len(ctx.effective_source_text),
        "system_instruction_length": len(built.system_instruction),
        "system_instruction_preview": built.system_instruction[:1200],
        "user_prompt": built.user_prompt,
        "rolling_context": built.rolling_context,
        "matched_characters": ctx.relevant_context["matched_characters"],
        "matched_relationships": ctx.relevant_context["matched_relationships"],
        "matched_glossary": ctx.relevant_context["matched_glossary"],
        "ignored_shared_parts": ctx.relevant_context["ignored_shared_parts"],
    }


def _strip_outer_code_fence(text: str) -> str:
    """Strip a single outer Markdown code fence if a web UI wrapped the translation in ```...```."""
    stripped = (text or "").strip()
    if stripped.startswith("```") and stripped.endswith("```"):
        lines = stripped.splitlines()
        if len(lines) >= 2 and lines[0].startswith("```") and lines[-1].strip() == "```":
            return "\n".join(lines[1:-1]).strip()
    return stripped


_WEB_EQ_TITLE_RE = re.compile(r"===\s*TITLE\s*===", re.IGNORECASE)
_WEB_EQ_CONTENT_RE = re.compile(r"===\s*CONTENT\s*===", re.IGNORECASE)
_WEB_EQ_END_RE = re.compile(r"===\s*END\s*===", re.IGNORECASE)

_WEB_HASH_TITLE_RE = re.compile(r"###\s*TITLE\s*###", re.IGNORECASE)
_WEB_HASH_CONTENT_RE = re.compile(r"###\s*CONTENT\s*###", re.IGNORECASE)
_WEB_HASH_END_RE = re.compile(r"###\s*END\s*###", re.IGNORECASE)

_STRAY_MARKER_LINE_RE = re.compile(
    r"^\s*(?:===|###)\s*(?:TITLE|CONTENT|END)\s*(?:===|###)\s*$",
    re.IGNORECASE,
)


def _strip_stray_marker_lines(text: str) -> str:
    lines = [ln for ln in text.splitlines() if not _STRAY_MARKER_LINE_RE.match(ln)]
    return "\n".join(lines).strip()


def parse_web_translation_markers(raw_pasted: str) -> tuple[str, str, bool]:
    """Parse ===TITLE=== / ===CONTENT=== / ===END=== framed output from Web AI (backward-compatible with ###).

    Prioritizes `===` markers first; falls back to legacy `###` markers only when `===` markers are absent.
    Returns (extracted_title, cleaned_content, marker_parsed).
    """
    cleaned = _strip_outer_code_fence(raw_pasted)
    if not cleaned:
        return "", "", False

    # Prioritize === markers first
    title_match = _WEB_EQ_TITLE_RE.search(cleaned)
    content_match = _WEB_EQ_CONTENT_RE.search(cleaned)
    end_match = _WEB_EQ_END_RE.search(cleaned)

    # Backward compatibility: fall back to ### markers if no === marker was found
    if title_match is None and content_match is None and end_match is None:
        title_match = _WEB_HASH_TITLE_RE.search(cleaned)
        content_match = _WEB_HASH_CONTENT_RE.search(cleaned)
        end_match = _WEB_HASH_END_RE.search(cleaned)

    if content_match is None and title_match is None:
        if end_match is not None:
            return "", _strip_stray_marker_lines(_strip_outer_code_fence(cleaned[: end_match.start()])), True
        return "", cleaned, False

    extracted_title = ""
    if title_match is not None:
        t_start = title_match.end()
        t_end = (
            content_match.start()
            if (content_match is not None and content_match.start() >= t_start)
            else (end_match.start() if (end_match is not None and end_match.start() >= t_start) else len(cleaned))
        )
        raw_title_block = cleaned[t_start:t_end].strip()
        for ln in raw_title_block.splitlines():
            if _STRAY_MARKER_LINE_RE.match(ln):
                continue
            cand = ln.strip().strip("#").strip("=").strip()
            if cand:
                extracted_title = cand[:200]
                break

    if content_match is not None:
        c_start = content_match.end()
        c_end = (
            end_match.start()
            if (end_match is not None and end_match.start() >= c_start)
            else len(cleaned)
        )
        body = _strip_stray_marker_lines(_strip_outer_code_fence(cleaned[c_start:c_end]))
        return extracted_title, body, True

    t_start = title_match.end() if title_match is not None else 0
    t_end = end_match.start() if end_match is not None else len(cleaned)
    rest_lines = [ln for ln in cleaned[t_start:t_end].strip().splitlines() if not _STRAY_MARKER_LINE_RE.match(ln)]
    body = "\n".join(rest_lines[1:]).strip() if len(rest_lines) > 1 else ""
    return extracted_title, body, True


def _split_text_at_paragraph_midpoint(text: str) -> tuple[str, str, int]:
    """Temporarily split a long chapter into 2 parts (A / B) at the paragraph boundary nearest 50% length."""
    normalized = (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return "", "", 0
    # Prefer double-newline paragraphs; fall back to single-newline paragraphs
    sep = "\n\n" if "\n\n" in normalized else "\n"
    paras = [p for p in normalized.split(sep) if p.strip()]
    total_paras = len(paras)
    if total_paras <= 1:
        return normalized, "", total_paras

    total_chars = sum(len(p) for p in paras)
    half_target = total_chars / 2.0
    best_split = 1
    best_diff = float("inf")
    acc = 0
    for idx in range(1, total_paras):
        acc += len(paras[idx - 1])
        diff = abs(acc - half_target)
        if diff < best_diff:
            best_diff = diff
            best_split = idx

    part_a = sep.join(paras[:best_split]).strip()
    part_b = sep.join(paras[best_split:]).strip()
    return part_a, part_b, total_paras


def build_chapter_web_prompt(
    chapter_id: int,
    options: TranslationOptions | None = None,
    *,
    split_part: str | None = None,
    include_drift_reminder: bool = False,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Build a complete 3-block copy-paste translation package for Gemini Web / Google AI Studio."""
    opts = options or TranslationOptions()
    pre_masked_count = 0
    if opts.pre_mask:
        pre_res = apply_masks_to_chapter(chapter_id, save_to_db=False, db_path=db_path)
        pre_masked_count = int(pre_res.get("applied_count", 0))

    ctx = _load_chapter_context(chapter_id, db_path=db_path)
    part_a, part_b, total_paras = _split_text_at_paragraph_midpoint(ctx.effective_source_text)
    active_split = ""
    if split_part in ("A", "B") and part_b:
        active_split = split_part
        chosen_chunk = part_a if split_part == "A" else part_b
        ctx.protected_source_text = chosen_chunk
        ctx.relevant_context = build_relevant_context(ctx.volume_id, chosen_chunk, db_path=db_path)

    effective_mode = opts.mode or ctx.series_mode
    effective_cfg = opts.hybrid_config or ctx.series_hybrid_config
    strategy = get_translation_strategy(effective_mode)
    built = strategy.build_prompt(ctx, opts, fiction_retry=opts.mature_mode)

    # Ensure <CHAPTER_TITLE> is always included beside <RAW_TEXT> in Web Prompt
    ch_title_tag = f"<CHAPTER_TITLE>{ctx.chapter_title or f'Chương {ctx.chapter_index}'}</CHAPTER_TITLE>"
    split_note = ""
    if active_split == "A":
        split_note = "\n[CHIA ĐÔI TẠM THỜI — PHẦN A (1/2): Chỉ dịch đầy đủ đoạn nguyên tác Phần A dưới đây, không tự bịa phần sau.]\n"
    elif active_split == "B":
        split_note = "\n[CHIA ĐÔI TẠM THỜI — PHẦN B (2/2): Đây là nửa sau nối tiếp Phần A của cùng chương; hãy dịch đầy đủ Phần B, giữ nguyên mạch văn và xưng hô.]\n"

    web_user_prompt = built.user_prompt
    if "<CHAPTER_TITLE>" not in web_user_prompt:
        if "<INPUT>\n<RAW_TEXT>" in web_user_prompt:
            web_user_prompt = web_user_prompt.replace(
                "<INPUT>\n<RAW_TEXT>",
                f"<INPUT>\n{ch_title_tag}{split_note}\n<RAW_TEXT>",
                1,
            )
        else:
            web_user_prompt = f"{ch_title_tag}{split_note}\n\n{web_user_prompt}"

    want_drift = (
        (bool(include_drift_reminder) or bool(effective_cfg.web_drift_reminder))
        and effective_mode in ("hybrid", "freeform")
    )
    if want_drift:
        web_user_prompt = f"{web_user_prompt}\n\n{_WEB_DRIFT_REMINDER}"

    combined_prompt = (
        "=== SYSTEM INSTRUCTIONS ===\n"
        f"{built.system_instruction}\n\n"
        "=== INPUT TO TRANSLATE ===\n"
        f"{web_user_prompt}\n\n"
        "=== OUTPUT REQUIREMENT ===\n"
        f"{_WEB_OUTPUT_REQUIREMENT}"
    )
    estimated_tokens = max(1, len(combined_prompt) // 3)

    if built.mode == "ln_vn":
        _, core_profile = (
            ("", "override")
            if (opts.system_prompt_override or "").strip()
            else _resolve_ln_vn_master_filename(
                ctx.master_prompt_file,
                use_full_master_xml=bool(effective_cfg.use_full_master_xml),
            )
        )
        ref_chars = len(ctx.reference_block) if ctx.reference_block else 0
        ref_files_used = list(ctx.reference_files_used)
    else:
        core_profile = "override" if (opts.system_prompt_override or "").strip() else "structured"
        ref_chars = 0
        ref_files_used = []

    core_chars = max(0, len(built.system_instruction) - ref_chars)
    raw_input_wrap = f"<INPUT>\n{ch_title_tag}{split_note}\n<RAW_TEXT>\n{ctx.effective_source_text}\n</RAW_TEXT>\n</INPUT>"
    chapter_chars = min(len(web_user_prompt), len(raw_input_wrap))
    context_chars = max(0, len(web_user_prompt) - chapter_chars)

    reference_tokens = ref_chars // 3
    core_xml_tokens = core_chars // 3
    book_context_tokens = context_chars // 3
    chapter_tokens = max(1, chapter_chars // 3) if chapter_chars > 0 else 0
    overhead_tokens = max(
        0,
        estimated_tokens
        - (core_xml_tokens + reference_tokens + book_context_tokens + chapter_tokens),
    )

    return {
        "chapter_id": ctx.chapter_id,
        "chapter_index": ctx.chapter_index,
        "chapter_title": ctx.chapter_title,
        "mode": built.mode,
        "system_instruction": built.system_instruction,
        "user_prompt": web_user_prompt,
        "combined_prompt": combined_prompt,
        "protected_images": list(ctx.protected_images),
        "using_masked_text": ctx.using_masked_text,
        "pre_masked_count": pre_masked_count,
        "source_chars": len(ctx.effective_source_text),
        "estimated_tokens": estimated_tokens,
        "split_part": active_split,
        "total_paragraphs": total_paras,
        "token_breakdown": {
            "core_xml_tokens": core_xml_tokens,
            "reference_tokens": reference_tokens,
            "book_context_tokens": book_context_tokens,
            "chapter_tokens": chapter_tokens,
            "overhead_tokens": overhead_tokens,
            "reference_files_used": ref_files_used,
            "core_profile": core_profile,
        },
    }


def import_web_translation(
    chapter_id: int,
    translated_text: str,
    *,
    protected_images: list[str] | None = None,
    update_title: bool = True,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Save a translation pasted from Gemini Web / AI Studio, parsing ===TITLE===/===CONTENT===/===END=== and restoring images."""
    extracted_title, cleaned_body, marker_parsed = parse_web_translation_markers(translated_text)
    extracted_title = unicodedata.normalize("NFC", extracted_title) if extracted_title else ""
    cleaned_body = unicodedata.normalize("NFC", cleaned_body) if cleaned_body else ""
    if not cleaned_body:
        raise ValueError("Bản dịch dán vào không được để trống.")

    with db_session(db_path) as conn:
        row = conn.execute(
            """
            SELECT id, volume_id, chapter_index, title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   raw_text, masked_raw_text
            FROM chapters WHERE id = ?
            """,
            (chapter_id,),
        ).fetchone()
        if row is None:
            raise LookupError("Không tìm thấy chương.")

        volume_id_val = int(row["volume_id"])
        is_cont = bool(row["is_continuation"])
        raw_text = str(row["raw_text"] or "")
        src_ref = str(row["masked_raw_text"] or raw_text)
        chapter_index = int(row["chapter_index"])

        images = (
            list(protected_images)
            if protected_images is not None
            else protect_image_markers(src_ref)[1]
        )
        restored_text, missing_count = restore_image_markers(cleaned_body, images)
        restored_count = max(0, len(images) - missing_count)
        ratio = _compute_char_ratio(src_ref, restored_text)

        should_update_title = bool(update_title and extracted_title and not is_cont)
        if should_update_title:
            conn.execute(
                """
                UPDATE chapters
                SET title = ?,
                    translated_title = ?,
                    translated_text = ?,
                    char_ratio = ?,
                    status = 'completed',
                    used_slot = 'web_manual',
                    error_message = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (extracted_title, extracted_title, restored_text, ratio, chapter_id),
            )
        else:
            effective_tr_title = "" if is_cont else extracted_title
            conn.execute(
                """
                UPDATE chapters
                SET translated_text = ?,
                    translated_title = CASE WHEN ? != '' THEN ? ELSE translated_title END,
                    char_ratio = ?,
                    status = 'completed',
                    used_slot = 'web_manual',
                    error_message = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (restored_text, effective_tr_title, effective_tr_title, ratio, chapter_id),
            )

    event_bus.publish(
        "chapter_translated",
        {"chapter_id": chapter_id, "volume_id": volume_id_val, "status": "completed"},
    )
    return {
        "chapter_id": chapter_id,
        "chapter_index": chapter_index,
        "status": "completed",
        "char_ratio": ratio,
        "translated_chars": len(restored_text),
        "restored_images_count": restored_count,
        "missing_images_count": missing_count,
        "extracted_title": extracted_title,
        "title_updated": should_update_title,
        "marker_parsed": marker_parsed,
    }


# ---------- Single Chapter Translation with Quality Guard & <FICTION_CONTEXT> Retry ----------

def _is_safety_error(exc: Exception) -> bool:
    msg = (str(exc) or "").lower()
    return any(k in msg for k in _SAFETY_ERROR_KEYWORDS)


def _compute_char_ratio(source_text: str, translated_text: str) -> float:
    src_len = max(1, len(source_text.strip()))
    return round(len(translated_text.strip()) / src_len, 4)


def translate_single_chapter(
    chapter_id: int,
    options: TranslationOptions | None = None,
    *,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
    log_cb: Callable[[str, str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    """Translate one chapter synchronously with quality ratio guard (<0.3), <FICTION_CONTEXT> retry, and hard-cancel support."""
    opts = options or TranslationOptions()
    active_pool = pool or gemini_pool

    def _log(level: str, message: str) -> None:
        if log_cb:
            log_cb(level, message)

    def _is_cancelled() -> bool:
        return bool(cancel_event is not None and cancel_event.is_set())

    def _abort_chapter(ch_idx: int, prev_status: str) -> dict[str, Any]:
        restore_st = prev_status if prev_status in ("completed", "summarized", "pending", "failed", "blocked") else "pending"
        with db_session(db_path) as conn:
            conn.execute(
                """
                UPDATE chapters
                SET status = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (restore_st, chapter_id),
            )
        _log("warn", f"[Chương {ch_idx}] Đã hủy ngay theo yêu cầu Dừng ngay (không chạy thêm retry).")
        return {
            "chapter_id": chapter_id,
            "chapter_index": ch_idx,
            "status": restore_st,
            "used_slot": None,
            "char_ratio": 0.0,
            "retried_with_fiction_context": False,
            "error_message": "Đã dừng ngay theo yêu cầu người dùng.",
        }

    with db_session(db_path) as conn:
        st_row = conn.execute(
            "SELECT chapter_index, status FROM chapters WHERE id = ?", (chapter_id,)
        ).fetchone()
        if st_row is None:
            raise LookupError("Không tìm thấy chương.")
        prev_chapter_status = str(st_row["status"] or "pending")
        quick_ch_idx = int(st_row["chapter_index"])

    if _is_cancelled():
        return _abort_chapter(quick_ch_idx, prev_chapter_status)

    if opts.pre_mask:
        pre_res = apply_masks_to_chapter(chapter_id, save_to_db=False, db_path=db_path)
        if pre_res.get("applied_count", 0) > 0:
            _log(
                "info",
                f"[Chương {quick_ch_idx}] Tự che từ nhạy cảm: đã thay thế {pre_res['applied_count']} cụm từ (bản gốc giữ nguyên).",
            )

    ctx = _load_chapter_context(chapter_id, db_path=db_path)
    if _is_cancelled():
        return _abort_chapter(ctx.chapter_index, prev_chapter_status)

    effective_mode = opts.mode or ctx.series_mode
    strategy = get_translation_strategy(effective_mode)

    with db_session(db_path) as conn:
        conn.execute(
            """
            UPDATE chapters
            SET status = 'translating', error_message = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (chapter_id,),
        )

    _log(
        "info",
        f"[Chương {ctx.chapter_index}] Bắt đầu dịch (chế độ={effective_mode}, temp={opts.temperature}"
        f"{', Chế độ 18+' if opts.mature_mode else ''}"
        f"{', đang dùng bản đã che từ nhạy cảm' if ctx.using_masked_text else ''})...",
    )

    last_ratio = 0.0
    last_slot: str | None = None
    last_reason = ""
    safety_cfg = build_mature_safety_settings() if opts.mature_mode else None
    override_models = [opts.model_override] if opts.model_override and opts.model_override.strip() else None

    for attempt in (1, 2):
        if _is_cancelled():
            return _abort_chapter(ctx.chapter_index, prev_chapter_status)
        fiction_retry = attempt == 2
        if fiction_retry:
            _log(
                "warn",
                f"[Chương {ctx.chapter_index}] Thử lại lần 2 kèm <FICTION_CONTEXT> (lý do lần 1: {last_reason})...",
            )
        built = strategy.build_prompt(
            ctx, opts, fiction_retry=(fiction_retry or opts.mature_mode)
        )
        should_translate_title = bool(
            not ctx.is_continuation
            and ctx.include_in_toc
            and (ctx.chapter_title or "").strip()
        )
        user_prompt_to_send = built.user_prompt
        if should_translate_title:
            ch_title_clean = ctx.chapter_title.strip()
            if "<CHAPTER_TITLE>" not in user_prompt_to_send:
                if "<INPUT>\n<RAW_TEXT>" in user_prompt_to_send:
                    user_prompt_to_send = user_prompt_to_send.replace(
                        "<INPUT>\n<RAW_TEXT>",
                        f"<INPUT>\n<CHAPTER_TITLE>{ch_title_clean}</CHAPTER_TITLE>\n<RAW_TEXT>",
                        1,
                    )
                else:
                    user_prompt_to_send = (
                        f"<CHAPTER_TITLE>{ch_title_clean}</CHAPTER_TITLE>\n\n{user_prompt_to_send}"
                    )
            user_prompt_to_send = (
                f"{user_prompt_to_send}\n\n"
                "Hãy dịch cả tiêu đề trong <CHAPTER_TITLE> và trả về đúng định dạng:\n"
                "===TITLE===\n<Tiêu đề chương tiếng Việt trên 1 dòng duy nhất>\n"
                "===CONTENT===\n<Toàn bộ nội dung bản dịch chương>"
            )
        try:
            if pool is not None:
                resp = pool.generate_content(
                    user_prompt_to_send,
                    system_instruction=built.system_instruction,
                    temperature=opts.temperature,
                    safety_settings=safety_cfg,
                    task_type="translate_main",
                    models=override_models,
                    thinking_level=opts.thinking_level,
                )
            else:
                resp = ai_router.generate_content(
                    user_prompt_to_send,
                    system_instruction=built.system_instruction,
                    temperature=opts.temperature,
                    safety_settings=safety_cfg,
                    task_type="translate_main",
                    models=override_models,
                    thinking_level=opts.thinking_level,
                    provider_override=opts.provider_override,
                    db_path=db_path,
                )
            if _is_cancelled():
                return _abort_chapter(ctx.chapter_index, prev_chapter_status)
            raw_ai_text = unicodedata.normalize("NFC", (resp.text or "").strip())
            extracted_tr_title = ""
            if should_translate_title:
                parsed_t, parsed_b, has_markers = parse_web_translation_markers(raw_ai_text)
                if has_markers and parsed_b:
                    extracted_tr_title = unicodedata.normalize("NFC", parsed_t.strip().lstrip("#").strip())[:255]
                    translated = unicodedata.normalize("NFC", parsed_b)
                else:
                    translated = raw_ai_text
            else:
                translated = raw_ai_text
            if ctx.protected_images and translated:
                translated, dropped_imgs = restore_image_markers(
                    translated, ctx.protected_images
                )
                if dropped_imgs > 0:
                    _log(
                        "warn",
                        f"[Chương {ctx.chapter_index}] AI làm rơi {dropped_imgs} mã ảnh, đã tự khôi phục về cuối chương.",
                    )
            last_slot = resp.slot_id
            last_ratio = _compute_char_ratio(ctx.effective_source_text, translated)
            min_ratio = get_min_char_ratio(ctx.source_lang)

            if translated and last_ratio >= min_ratio:
                with db_session(db_path) as conn:
                    if should_translate_title and extracted_tr_title:
                        conn.execute(
                            """
                            UPDATE chapters
                            SET translated_text = ?,
                                translated_title = ?,
                                status = 'completed',
                                used_slot = ?,
                                char_ratio = ?,
                                error_message = NULL,
                                updated_at = CURRENT_TIMESTAMP
                            WHERE id = ?
                            """,
                            (translated, extracted_tr_title, resp.slot_id, last_ratio, chapter_id),
                        )
                    else:
                        conn.execute(
                            """
                            UPDATE chapters
                            SET translated_text = ?,
                                status = 'completed',
                                used_slot = ?,
                                char_ratio = ?,
                                error_message = NULL,
                                updated_at = CURRENT_TIMESTAMP
                            WHERE id = ?
                            """,
                            (translated, resp.slot_id, last_ratio, chapter_id),
                        )
                _log(
                    "success",
                    f"[Chương {ctx.chapter_index}] Hoàn thành via {resp.slot_id} "
                    f"(ratio={last_ratio:.2f}, {len(translated)} ký tự).",
                )
                event_bus.publish(
                    "chapter_translated",
                    {
                        "chapter_id": chapter_id,
                        "volume_id": ctx.volume_id,
                        "series_id": ctx.series_id,
                        "status": "completed",
                    },
                )
                return {
                    "chapter_id": chapter_id,
                    "chapter_index": ctx.chapter_index,
                    "status": "completed",
                    "used_slot": resp.slot_id,
                    "char_ratio": last_ratio,
                    "retried_with_fiction_context": fiction_retry,
                    "error_message": None,
                }

            last_reason = (
                "Phản hồi rỗng"
                if not translated
                else f"Tỷ lệ ký tự quá thấp ({last_ratio:.2f} < {min_ratio:.2f}, nghi tóm tắt/bị cắt)"
            )
        except NoAvailableSlotsError as exc:
            err_msg = str(exc)
            with db_session(db_path) as conn:
                conn.execute(
                    """
                    UPDATE chapters
                    SET status = 'failed',
                        error_message = ?,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (err_msg[:500], chapter_id),
                )
            _log("error", f"[Chương {ctx.chapter_index}] Lỗi Pool: {err_msg}")
            return {
                "chapter_id": chapter_id,
                "chapter_index": ctx.chapter_index,
                "status": "failed",
                "used_slot": last_slot,
                "char_ratio": last_ratio,
                "retried_with_fiction_context": fiction_retry,
                "error_message": err_msg,
            }
        except Exception as exc:
            if _is_safety_error(exc):
                last_reason = f"Safety filter chặn: {exc}"
            else:
                err_msg = str(exc)
                with db_session(db_path) as conn:
                    conn.execute(
                        """
                        UPDATE chapters
                        SET status = 'failed',
                            error_message = ?,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """,
                        (err_msg[:500], chapter_id),
                    )
                _log("error", f"[Chương {ctx.chapter_index}] Lỗi dịch: {err_msg}")
                return {
                    "chapter_id": chapter_id,
                    "chapter_index": ctx.chapter_index,
                    "status": "failed",
                    "used_slot": last_slot,
                    "char_ratio": last_ratio,
                    "retried_with_fiction_context": fiction_retry,
                    "error_message": err_msg,
                }

    # Both Attempt 1 and Attempt 2 (with <FICTION_CONTEXT>) failed quality/safety checks -> BLOCKED
    blocked_msg = (
        f"Bị chặn sau 2 lần thử (đã kèm <FICTION_CONTEXT>): {last_reason}. "
        "Hãy dùng chức năng 'Xử lý nhạy cảm (Scan & Mask)' để che từ và dịch lại."
    )
    with db_session(db_path) as conn:
        conn.execute(
            """
            UPDATE chapters
            SET status = 'blocked',
                used_slot = COALESCE(?, used_slot),
                char_ratio = ?,
                error_message = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (last_slot, last_ratio, blocked_msg[:500], chapter_id),
        )
    _log("error", f"[Chương {ctx.chapter_index}] BLOCKED — {blocked_msg}")
    return {
        "chapter_id": chapter_id,
        "chapter_index": ctx.chapter_index,
        "status": "blocked",
        "used_slot": last_slot,
        "char_ratio": last_ratio,
        "retried_with_fiction_context": True,
        "error_message": blocked_msg,
    }


# ---------- Background Translation Job Manager & SSE Broadcaster ----------

@dataclass
class VolumeJobState:
    volume_id: int
    series_id: int | None = None
    registry_job_id: str | None = None
    state: str = "idle"  # idle | running | paused | stopping | completed | stopped | error
    total_targets: int = 0
    done_in_run: int = 0
    current_chapter_index: int | None = None
    mode: str = "ln_vn"
    temperature: float = 0.3
    logs: deque[dict[str, Any]] = field(default_factory=lambda: deque(maxlen=250))
    stop_event: threading.Event = field(default_factory=threading.Event)
    hard_stop_event: threading.Event = field(default_factory=threading.Event)
    resume_event: threading.Event = field(default_factory=threading.Event)
    thread: threading.Thread | None = None
    subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = field(
        default_factory=list
    )

    def __post_init__(self) -> None:
        self.resume_event.set()


class TranslationJobManager:
    """Coordinates per-volume background translation workers and real-time SSE event streams."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._jobs: dict[int, VolumeJobState] = {}

    def _get_or_create_job(self, volume_id: int) -> VolumeJobState:
        with self._lock:
            job = self._jobs.get(volume_id)
            if job is None:
                job = VolumeJobState(volume_id=volume_id)
                self._jobs[volume_id] = job
            return job

    def _emit(self, job: VolumeJobState, event_type: str, payload: dict[str, Any]) -> None:
        event = {
            "type": event_type,
            "ts": datetime.now().strftime("%H:%M:%S"),
            "volume_id": job.volume_id,
            **payload,
        }
        with self._lock:
            if event_type == "log":
                job.logs.append(event)
            dead: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = []
            for loop, q in list(job.subscribers):
                if loop.is_closed():
                    dead.append((loop, q))
                    continue
                try:
                    loop.call_soon_threadsafe(q.put_nowait, event)
                except Exception:
                    dead.append((loop, q))
            for item in dead:
                if item in job.subscribers:
                    job.subscribers.remove(item)

    def _emit_log(self, job: VolumeJobState, level: str, message: str) -> None:
        self._emit(job, "log", {"level": level, "message": message})

    def start_job(
        self,
        volume_id: int,
        *,
        start_chapter: int | None = None,
        end_chapter: int | None = None,
        chapter_ids: list[int] | None = None,
        only_uncompleted: bool = True,
        only_failed_or_blocked: bool = False,
        options: TranslationOptions | None = None,
        pool: GeminiPool | None = None,
        db_path: Path | str | None = None,
    ) -> dict[str, Any]:
        opts = options or TranslationOptions()
        with db_session(db_path) as conn:
            vol = conn.execute(
                """
                SELECT v.id, v.series_id, v.volume_number, v.title AS volume_title,
                       s.title AS series_title, s.translation_mode
                FROM volumes v JOIN series s ON s.id = v.series_id
                WHERE v.id = ?
                """,
                (volume_id,),
            ).fetchone()
            if vol is None:
                raise LookupError("Không tìm thấy tập truyện.")
            effective_mode = opts.mode or str(vol["translation_mode"])
            series_id = int(vol["series_id"])
            vol_label = (vol["volume_title"] or "").strip() or f"Tập {vol['volume_number']}"
            job_title = f"Dịch chương · {vol['series_title']} · {vol_label}"

            vol_bounds = conn.execute(
                "SELECT MIN(chapter_index) AS min_ch, MAX(chapter_index) AS max_ch, COUNT(*) AS cnt FROM chapters WHERE volume_id = ?",
                (volume_id,),
            ).fetchone()
            total_ch_in_vol = int(vol_bounds["cnt"] or 0)
            if total_ch_in_vol == 0:
                raise ValueError("Tập truyện này chưa có chương nào để dịch.")
            min_ch = int(vol_bounds["min_ch"] or 1)
            max_ch = int(vol_bounds["max_ch"] or total_ch_in_vol)

            clauses = ["volume_id = ?"]
            params: list[Any] = [volume_id]
            if chapter_ids:
                placeholders = ",".join("?" for _ in chapter_ids)
                clauses.append(f"id IN ({placeholders})")
                params.extend(chapter_ids)
            else:
                if start_chapter is not None and (start_chapter < min_ch or start_chapter > max_ch):
                    raise ValueError(
                        f"Chương bắt đầu ({start_chapter}) nằm ngoài phạm vi hợp lệ [{min_ch}–{max_ch}] của tập."
                    )
                if end_chapter is not None and (end_chapter < min_ch or end_chapter > max_ch):
                    raise ValueError(
                        f"Chương kết thúc ({end_chapter}) nằm ngoài phạm vi hợp lệ [{min_ch}–{max_ch}] của tập."
                    )
                if (
                    start_chapter is not None
                    and end_chapter is not None
                    and start_chapter > end_chapter
                ):
                    raise ValueError(
                        f"Chương bắt đầu ({start_chapter}) không thể lớn hơn chương kết thúc ({end_chapter})."
                    )
                if start_chapter is not None:
                    clauses.append("chapter_index >= ?")
                    params.append(start_chapter)
                if end_chapter is not None:
                    clauses.append("chapter_index <= ?")
                    params.append(end_chapter)
                if only_failed_or_blocked:
                    clauses.append("status IN ('failed', 'blocked')")
                elif only_uncompleted:
                    clauses.append("status != 'completed'")

            target_rows = conn.execute(
                f"SELECT id, chapter_index FROM chapters WHERE {' AND '.join(clauses)} ORDER BY chapter_index ASC",
                params,
            ).fetchall()

        if not target_rows:
            raise ValueError("Không có chương nào phù hợp để dịch trong khoảng đã chọn.")

        target_ids = [int(r["id"]) for r in target_rows]
        job = self._get_or_create_job(volume_id)

        with self._lock:
            if job.thread is not None and job.thread.is_alive():
                raise RuntimeError("Tập này đang có tiến trình dịch chạy nền. Hãy tạm dừng hoặc dừng trước.")
            job.stop_event.clear()
            job.hard_stop_event.clear()
            job.resume_event.set()
            job.series_id = series_id
            job.registry_job_id = f"tr-{volume_id}-{uuid.uuid4().hex[:8]}"
            job.state = "running"
            job.total_targets = len(target_ids)
            job.done_in_run = 0
            job.current_chapter_index = int(target_rows[0]["chapter_index"])
            job.mode = effective_mode
            job.temperature = opts.temperature

            background_job_manager.register_external(
                job_id=job.registry_job_id,
                job_type="translate_volume",
                series_id=series_id,
                volume_id=volume_id,
                title=job_title,
                progress_total=len(target_ids),
                message=f"Đang dịch chương #{job.current_chapter_index} (0/{len(target_ids)})...",
            )

            worker = threading.Thread(
                target=self._run_worker,
                args=(job, target_ids, opts, pool, db_path),
                daemon=True,
                name=f"ln-translate-vol-{volume_id}",
            )
            job.thread = worker
            worker.start()

        return self.get_status(volume_id, db_path=db_path)

    def _run_worker(
        self,
        job: VolumeJobState,
        target_ids: list[int],
        options: TranslationOptions,
        pool: GeminiPool | None,
        db_path: Path | str | None,
    ) -> None:
        with db_session(db_path) as conn:
            conn.execute(
                "UPDATE volumes SET status = 'translating' WHERE id = ?",
                (job.volume_id,),
            )

        self._emit_log(
            job,
            "info",
            f"Khởi chạy dịch {len(target_ids)} chương (chế độ={job.mode}, temp={options.temperature}).",
        )
        self._emit(job, "job_status", {"state": "running", "total_targets": job.total_targets, "done_in_run": 0})

        try:
            for ch_id in target_ids:
                if job.stop_event.is_set():
                    break
                # Cooperative pause checkpoint
                while not job.resume_event.is_set():
                    if job.stop_event.is_set():
                        break
                    job.resume_event.wait(timeout=0.3)
                if job.stop_event.is_set():
                    break

                res = translate_single_chapter(
                    ch_id,
                    options,
                    pool=pool,
                    db_path=db_path,
                    log_cb=lambda lvl, msg: self._emit_log(job, lvl, msg),
                    cancel_event=job.hard_stop_event,
                )
                if job.hard_stop_event.is_set():
                    break
                with self._lock:
                    job.done_in_run += 1
                    job.current_chapter_index = res["chapter_index"]
                    reg_id = job.registry_job_id
                    done_now = job.done_in_run
                    tot_now = job.total_targets
                if reg_id:
                    background_job_manager.update_external(
                        reg_id,
                        progress_current=done_now,
                        progress_total=tot_now,
                        message=f"Đã dịch {done_now}/{tot_now} chương (gần nhất: chương #{res['chapter_index']}).",
                    )
                self._emit(
                    job,
                    "chapter_update",
                    {
                        "chapter_id": res["chapter_id"],
                        "chapter_index": res["chapter_index"],
                        "status": res["status"],
                        "char_ratio": res["char_ratio"],
                        "used_slot": res["used_slot"],
                        "error_message": res["error_message"],
                        "done_in_run": job.done_in_run,
                        "total_targets": job.total_targets,
                    },
                )

            with self._lock:
                final_state = "stopped" if job.stop_event.is_set() else "completed"
                job.state = final_state
                job.current_chapter_index = None
                reg_id = job.registry_job_id
                done_now = job.done_in_run
                tot_now = job.total_targets

            if reg_id:
                background_job_manager.update_external(
                    reg_id,
                    progress_current=done_now,
                    progress_total=tot_now,
                    status="stopped" if final_state == "stopped" else "completed",
                    message=(
                        f"Hoàn tất dịch {done_now}/{tot_now} chương."
                        if final_state == "completed"
                        else f"Đã dừng sau {done_now}/{tot_now} chương."
                    ),
                )

            # If all chapters in this volume are now completed, mark volume completed
            with db_session(db_path) as conn:
                incomplete = int(
                    conn.execute(
                        "SELECT COUNT(*) AS c FROM chapters WHERE volume_id = ? AND status != 'completed'",
                        (job.volume_id,),
                    ).fetchone()["c"]
                )
                if incomplete == 0:
                    conn.execute(
                        "UPDATE volumes SET status = 'completed' WHERE id = ?",
                        (job.volume_id,),
                    )

            self._emit_log(
                job,
                "info" if final_state == "completed" else "warn",
                "Hoàn tất phiên dịch." if final_state == "completed" else "Đã dừng phiên dịch theo yêu cầu.",
            )
            self._emit(
                job,
                "job_status",
                {"state": final_state, "total_targets": job.total_targets, "done_in_run": job.done_in_run},
            )
        except Exception as exc:
            logger.exception("Translation worker crashed for volume %s", job.volume_id)
            with self._lock:
                job.state = "error"
                reg_id = job.registry_job_id
            if reg_id:
                background_job_manager.update_external(
                    reg_id,
                    status="failed",
                    error=str(exc),
                    message=f"Lỗi dịch chương: {exc}",
                )
            self._emit_log(job, "error", f"Lỗi nghiêm trọng trong worker dịch: {exc}")
            self._emit(job, "job_status", {"state": "error", "error": str(exc)})

    def pause_job(self, volume_id: int) -> dict[str, Any]:
        job = self._get_or_create_job(volume_id)
        with self._lock:
            if job.state == "running":
                job.resume_event.clear()
                job.state = "paused"
                if job.registry_job_id:
                    background_job_manager.update_external(
                        job.registry_job_id,
                        message=f"Đang tạm dừng ({job.done_in_run}/{job.total_targets} chương).",
                    )
                self._emit_log(job, "warn", "Đã tạm dừng — sẽ dừng nghỉ sau khi xong chương hiện tại.")
                self._emit(job, "job_status", {"state": "paused"})
        return self.get_status(volume_id)

    def resume_job(self, volume_id: int) -> dict[str, Any]:
        job = self._get_or_create_job(volume_id)
        with self._lock:
            if job.state == "paused":
                job.state = "running"
                job.resume_event.set()
                if job.registry_job_id:
                    background_job_manager.update_external(
                        job.registry_job_id,
                        message=f"Đang tiếp tục dịch ({job.done_in_run}/{job.total_targets} chương)...",
                    )
                self._emit_log(job, "info", "Tiếp tục phiên dịch...")
                self._emit(job, "job_status", {"state": "running"})
        return self.get_status(volume_id)

    def stop_job(self, volume_id: int, *, force: bool = False) -> dict[str, Any]:
        job = self._get_or_create_job(volume_id)
        with self._lock:
            if job.thread is not None and job.thread.is_alive():
                job.stop_event.set()
                job.resume_event.set()
                if force:
                    job.hard_stop_event.set()
                    job.state = "stopped"
                    if job.registry_job_id:
                        background_job_manager.update_external(
                            job.registry_job_id,
                            status="stopped",
                            message=f"Đã dừng ngay ({job.done_in_run}/{job.total_targets} chương).",
                        )
                    self._emit_log(
                        job,
                        "warn",
                        "Đã gửi lệnh Dừng ngay — hủy lập tức phiên dịch, không chạy thêm bước hay retry nào.",
                    )
                    self._emit(job, "job_status", {"state": "stopped"})
                else:
                    job.state = "stopping"
                    if job.registry_job_id:
                        background_job_manager.update_external(
                            job.registry_job_id,
                            message="Đang dừng sau khi hoàn tất chương hiện tại...",
                        )
                    self._emit_log(
                        job,
                        "warn",
                        "Đã gửi lệnh Dừng sau chương này — sẽ hoàn tất và lưu chương hiện tại rồi dừng an toàn.",
                    )
                    self._emit(job, "job_status", {"state": "stopping"})
            else:
                job.state = "stopped"
                if job.registry_job_id:
                    background_job_manager.update_external(
                        job.registry_job_id,
                        status="stopped",
                    )
        return self.get_status(volume_id)

    def clear_logs(self, volume_id: int) -> dict[str, Any]:
        """Clear buffered translation logs for a volume so subsequent status/SSE fetches never replay old logs."""
        job = self._get_or_create_job(volume_id)
        with self._lock:
            cleared_count = len(job.logs)
            job.logs.clear()
        return {"volume_id": volume_id, "cleared": True, "cleared_count": cleared_count}

    def get_status(
        self, volume_id: int, db_path: Path | str | None = None
    ) -> dict[str, Any]:
        with db_session(db_path) as conn:
            vol = conn.execute(
                "SELECT id, series_id, volume_number, status FROM volumes WHERE id = ?",
                (volume_id,),
            ).fetchone()
            if vol is None:
                raise LookupError("Không tìm thấy tập truyện.")
            rows = conn.execute(
                """
                SELECT id, volume_id, chapter_index, title,
                       COALESCE(translated_title, '') AS translated_title,
                       LENGTH(raw_text) AS raw_chars,
                       LENGTH(translated_text) AS translated_chars,
                       CASE WHEN masked_raw_text IS NOT NULL AND TRIM(masked_raw_text) != '' THEN 1 ELSE 0 END AS has_mask,
                       status, used_slot, char_ratio, error_message, updated_at
                FROM chapters
                WHERE volume_id = ?
                ORDER BY chapter_index ASC
                """,
                (volume_id,),
            ).fetchall()

        job = self._get_or_create_job(volume_id)
        with self._lock:
            job_state = job.state
            total_targets = job.total_targets
            done_in_run = job.done_in_run
            current_ch = job.current_chapter_index
            recent_logs = list(job.logs)[-80:]

        chapters = [
            {
                "id": int(r["id"]),
                "volume_id": int(r["volume_id"]),
                "chapter_index": int(r["chapter_index"]),
                "title": str(r["title"] or ""),
                "translated_title": str(r["translated_title"] or ""),
                "raw_chars": int(r["raw_chars"] or 0),
                "translated_chars": int(r["translated_chars"] or 0),
                "has_mask": bool(r["has_mask"]),
                "status": str(r["status"]),
                "used_slot": r["used_slot"],
                "char_ratio": float(r["char_ratio"] or 0.0),
                "error_message": r["error_message"],
                "updated_at": str(r["updated_at"]),
            }
            for r in rows
        ]

        counts = {
            "total": len(chapters),
            "pending": sum(1 for c in chapters if c["status"] in ("pending", "summarized")),
            "translating": sum(1 for c in chapters if c["status"] == "translating"),
            "completed": sum(1 for c in chapters if c["status"] == "completed"),
            "blocked": sum(1 for c in chapters if c["status"] == "blocked"),
            "failed": sum(1 for c in chapters if c["status"] == "failed"),
        }

        return {
            "volume_id": volume_id,
            "series_id": int(vol["series_id"]),
            "job_state": job_state,
            "total_targets": total_targets,
            "done_in_run": done_in_run,
            "current_chapter_index": current_ch,
            "counts": counts,
            "chapters": chapters,
            "recent_logs": recent_logs,
        }

    async def subscribe_sse(self, volume_id: int) -> AsyncIterator[str]:
        job = self._get_or_create_job(volume_id)
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        with self._lock:
            replay = list(job.logs)[-50:]
            current_state = job.state
            job.subscribers.append((loop, queue))

        try:
            # Initial status snapshot + recent log replay (marked is_initial so client won't treat replay as a fresh completion)
            yield f"data: {json.dumps({'type': 'job_status', 'volume_id': volume_id, 'state': current_state, 'is_initial': True}, ensure_ascii=False)}\n\n"
            for item in replay:
                yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"

            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            with self._lock:
                if (loop, queue) in job.subscribers:
                    job.subscribers.remove((loop, queue))


translation_job_manager = TranslationJobManager()


# ---------- Suggest Prompt Preset from Sample Chapter(s) ----------

_PROMPT_SUGGEST_SYSTEM = (
    "Bạn là chuyên gia thiết kế hướng dẫn dịch thuật (prompt biên dịch) cho Light Novel và Web Novel tiếng Việt.\n"
    "Nhiệm vụ: Đọc đoạn trích chương gốc và gợi ý thể loại/gu đọc của người dùng, sau đó trả về DUY NHẤT một đối tượng JSON hợp lệ "
    "gồm đúng 5 khóa: suggested_name, description, role_prompt, task_prompt, style_prompt.\n\n"
    "Yêu cầu bắt buộc cho nội dung trả về:\n"
    "- Viết hoàn toàn bằng tiếng Việt tự nhiên, súc tích, thực dụng cho dịch giả.\n"
    "- `suggested_name`: tên mẫu prompt ngắn gọn (3–6 từ) thể hiện đúng sắc thái bộ truyện.\n"
    "- `description`: 1 câu mô tả ngắn về thể loại và phong cách phù hợp.\n"
    "- `role_prompt`: xác định vai trò dịch giả, am hiểu đặc thù thể loại và ngôn ngữ gốc của bộ truyện.\n"
    "- `task_prompt`: quy tắc dịch sát nguyên tác, xử lý thuật ngữ, xưng hô, bảng thông báo/hội thoại hoặc yếu tố đặc trưng thấy trong đoạn trích.\n"
    "- `style_prompt`: định hướng văn phong tiếng Việt (nhịp câu, cảm xúc, độ trau chuốt) kèm rào chắn tiếng Việt chuẩn "
    "(không tự chế thành ngữ lạ, tránh dịch word-by-word kiểu “một cách + tính từ” và lạm dụng “bị/được”, dùng ngoặc kép chuẩn “...” cho lời thoại).\n"
    "- KHÔNG bọc trong markdown code fence hay thêm lời giải thích ngoài JSON."
)


def _extract_json_dict(raw_text: str) -> dict[str, Any]:
    text = _strip_outer_code_fence(raw_text or "")
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        parsed = json.loads(text[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("AI không trả về cấu trúc JSON hợp lệ cho gợi ý prompt.")


_DIALOGUE_QUOTE_RE = re.compile(r'[“”"「」『』\'‘’]')


def _select_smart_sample_chapters(rows: list[Any]) -> list[dict[str, Any]]:
    """Smart sample chapter picker:
    1. Strip Markdown image tags (![...](...)) and count pure text chars.
    2. Prefer chapters with >= 2000 pure chars (skip image-only / very short prologues).
    3. Among the first 5 valid chapters, pick:
       - Primary: first chapter with >= 3500 pure chars (or longest in the first 5).
       - Secondary: remaining chapter with the highest dialogue density (rich voice/pronoun cues).
    4. Fall back gracefully if volume only has short chapters (< 2000 chars).
    """
    candidates: list[dict[str, Any]] = []
    for r in rows:
        raw_full = str(r["raw_text"] or "")
        pure = _MD_IMAGE_TAG_RE.sub("", raw_full).strip()
        if not pure:
            continue
        pure_len = len(pure)
        quote_hits = len(_DIALOGUE_QUOTE_RE.findall(pure))
        dialogue_density = quote_hits / max(1, pure_len / 500.0)
        candidates.append(
            {
                "chapter_index": int(r["chapter_index"]),
                "title": str(r["title"] or ""),
                "pure_text": pure,
                "pure_chars": pure_len,
                "dialogue_score": dialogue_density,
            }
        )

    if not candidates:
        return []

    valid = [c for c in candidates if c["pure_chars"] >= 2000]
    pool = valid[:5] if valid else sorted(candidates, key=lambda c: -c["pure_chars"])[:5]

    # Pick #1: first long chapter (>= 3500 chars) else longest in pool
    long_ones = [c for c in pool if c["pure_chars"] >= 3500]
    first = long_ones[0] if long_ones else max(pool, key=lambda c: c["pure_chars"])
    picked: list[dict[str, Any]] = [
        {**first, "reason": "chương dài tiêu biểu" if first["pure_chars"] >= 3500 else "chương nội dung chính"}
    ]

    remaining = [c for c in pool if c["chapter_index"] != first["chapter_index"]]
    if remaining:
        second = max(remaining, key=lambda c: (c["dialogue_score"], c["pure_chars"]))
        picked.append({**second, "reason": "chương nhiều hội thoại"})

    picked.sort(key=lambda c: c["chapter_index"])
    return picked


def suggest_prompt_from_sample(
    *,
    volume_id: int | None = None,
    sample_text: str | None = None,
    source_lang: str | None = None,
    genre_hint: str | None = None,
    model_override: str | None = None,
    thinking_level: str | None = None,
    provider_override: str | None = None,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Analyze 1–2 smartly selected chapter snippets (or pasted text) and return structured Role/Task/Style prompt suggestions."""
    snippets: list[str] = []
    sample_chapters_used: list[dict[str, Any]] = []
    series_title = ""
    detected_lang = (source_lang or "").strip().lower()

    pasted = (sample_text or "").strip()
    if pasted:
        snippets.append(pasted[:5500])
    elif volume_id is not None:
        with db_session(db_path) as conn:
            vol_row = conn.execute(
                """
                SELECT v.id, v.volume_number, s.title AS series_title, s.source_lang
                FROM volumes v
                JOIN series s ON s.id = v.series_id
                WHERE v.id = ?
                """,
                (volume_id,),
            ).fetchone()
            if vol_row is None:
                raise LookupError("Không tìm thấy tập truyện.")
            series_title = str(vol_row["series_title"] or "")
            if not detected_lang:
                detected_lang = str(vol_row["source_lang"] or "ja")
            ch_rows = conn.execute(
                """
                SELECT chapter_index, title, raw_text
                FROM chapters
                WHERE volume_id = ? AND TRIM(raw_text) != ''
                ORDER BY chapter_index ASC
                LIMIT 15
                """,
                (volume_id,),
            ).fetchall()
            chosen = _select_smart_sample_chapters(ch_rows)
            for item in chosen:
                raw_chunk = item["pure_text"][:2800]
                snippets.append(
                    f"[Chương {item['chapter_index']}: {item['title']} ({item['reason']})]\n{raw_chunk}"
                )
                sample_chapters_used.append(
                    {
                        "chapter_index": item["chapter_index"],
                        "title": item["title"],
                        "pure_chars": item["pure_chars"],
                        "reason": item["reason"],
                    }
                )

    if not snippets:
        raise ValueError("Cần chọn tập có chương sẵn hoặc dán đoạn trích mẫu để AI gợi ý Prompt.")

    lang_label = {"ja": "Tiếng Nhật", "ko": "Tiếng Hàn", "zh": "Tiếng Trung", "en": "Tiếng Anh"}.get(
        detected_lang or "ja", detected_lang or "Tiếng Nhật"
    )
    hint_clean = (genre_hint or "").strip() or "Giữ sát sắc thái nguyên tác, tiếng Việt tự nhiên, mạch lạc."
    user_prompt = (
        (f"Tên bộ truyện: {series_title}\n" if series_title else "")
        + f"Ngôn ngữ gốc: {lang_label}\n"
        + f"Thể loại / Gu đọc mong muốn: {hint_clean}\n\n"
        + "Đoạn trích mẫu từ nguyên tác:\n"
        + "\n\n---\n\n".join(snippets)
        + "\n\nHãy phân tích kỹ văn phong, nhịp truyện, đại từ/hội thoại và các yếu tố đặc thù trong đoạn trích trên để thiết kế bộ Prompt tối ưu gồm 5 trường JSON: suggested_name, description, role_prompt, task_prompt, style_prompt."
    )

    override_models = [model_override.strip()] if model_override and model_override.strip() else None
    if pool is not None:
        resp = pool.generate_content(
            user_prompt,
            system_instruction=_PROMPT_SUGGEST_SYSTEM,
            temperature=0.4,
            response_mime_type="application/json",
            task_type="translate_main",
            models=override_models,
            thinking_level=thinking_level,
        )
    else:
        resp = ai_router.generate_content(
            user_prompt,
            system_instruction=_PROMPT_SUGGEST_SYSTEM,
            temperature=0.4,
            response_mime_type="application/json",
            task_type="translate_main",
            models=override_models,
            thinking_level=thinking_level,
            provider_override=provider_override,
            db_path=db_path,
        )

    data = _extract_json_dict(resp.text)
    role_p = str(data.get("role_prompt") or "").strip() or DEFAULT_ROLE_FALLBACK
    task_p = str(data.get("task_prompt") or "").strip() or DEFAULT_TASK_FALLBACK
    style_p = str(data.get("style_prompt") or "").strip() or DEFAULT_STYLE_FALLBACK
    suggested_name = str(data.get("suggested_name") or "").strip()[:80] or (
        f"Mẫu riêng · {series_title[:40]}" if series_title else "Mẫu gợi ý từ chương mẫu"
    )
    description = str(data.get("description") or "").strip()[:240]

    return {
        "suggested_name": suggested_name,
        "description": description,
        "role_prompt": role_p,
        "task_prompt": task_p,
        "style_prompt": style_p,
        "used_slot": resp.slot_id,
        "sample_chapters_used": sample_chapters_used,
    }


_BATCH_TITLE_TRANSLATE_SYSTEM = """Bạn là biên tập viên Light Novel tiếng Việt chuyên nghiệp.
Nhiệm vụ: Dịch danh sách tiêu đề chương sang tiếng Việt tự nhiên, ngắn gọn, chuẩn xuất bản và nhất quán với bảng thuật ngữ được cung cấp.
QUY TẮC BẮT BUỘC:
1. Chỉ trả về đúng JSON hợp lệ dạng: {"items": [{"chapter_id": 123, "translated_title": "..."}]}.
2. Không bỏ sót chapter_id nào trong danh sách gửi lên.
3. Không tự ý thêm tiền tố "Chương N:" nếu tiêu đề gốc không có đánh số tương ứng (hoặc giữ nhịp đánh số hợp lý như bản gốc, VD "1화 회귀 (1)" -> "Chương 1: Hồi quy (1)", "CHAPTER.1 大災害" -> "Chương 1: Đại Tai Họa", "プロローグ" -> "Mở đầu", "あとがき" -> "Lời bạt").
4. Tuyệt đối không chèn markdown `#` hay giải thích thừa."""


def translate_volume_chapter_titles(
    volume_id: int,
    *,
    overwrite: bool = False,
    model_override: str | None = None,
    thinking_level: str | None = None,
    provider_override: str | None = None,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Batch-translate missing `translated_title` for main TOC chapters in a volume without re-translating body text."""
    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.id, v.series_id, v.volume_number, s.title AS series_title, s.source_lang
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        rows = conn.execute(
            """
            SELECT id, chapter_index, title,
                   COALESCE(translated_title, '') AS translated_title,
                   COALESCE(is_continuation, 0) AS is_continuation,
                   COALESCE(include_in_toc, 1) AS include_in_toc
            FROM chapters
            WHERE volume_id = ?
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()

        glossary_rows = conn.execute(
            """
            SELECT source_term, vi_term
            FROM glossary_terms
            WHERE series_id = ? AND status = 'approved'
            ORDER BY total_freq DESC
            LIMIT 200
            """,
            (int(vol_row["series_id"]),),
        ).fetchall()

    targets: list[dict[str, Any]] = []
    skipped = 0
    for r in rows:
        is_cont = bool(r["is_continuation"])
        inc_toc = bool(r["include_in_toc"])
        raw_t = str(r["title"] or "").strip()
        cur_tr = str(r["translated_title"] or "").strip()
        if is_cont or not inc_toc or not raw_t:
            skipped += 1
            continue
        if cur_tr and not overwrite:
            skipped += 1
            continue
        targets.append(
            {
                "chapter_id": int(r["id"]),
                "chapter_index": int(r["chapter_index"]),
                "title": raw_t,
            }
        )

    if not targets:
        return {
            "volume_id": volume_id,
            "updated_count": 0,
            "skipped_count": skipped,
            "used_slot": None,
            "items": [],
        }

    all_titles_blob = "\n".join(t["title"] for t in targets)
    matched_gl = [
        f"- {g['source_term']} = {g['vi_term']}"
        for g in glossary_rows
        if g["source_term"] and str(g["source_term"]) in all_titles_blob
    ][:60]
    lang_label = {"ja": "Tiếng Nhật", "ko": "Tiếng Hàn", "zh": "Tiếng Trung", "en": "Tiếng Anh"}.get(
        str(vol_row["source_lang"] or "ja").lower(), "Tiếng Nhật"
    )
    override_models = [model_override.strip()] if model_override and model_override.strip() else None

    updated_items: list[dict[str, Any]] = []
    last_slot: str | None = None
    batch_size = 40

    for i in range(0, len(targets), batch_size):
        chunk = targets[i : i + batch_size]
        lines_payload = json.dumps(chunk, ensure_ascii=False)
        user_prompt = (
            f"Bộ truyện: {vol_row['series_title']} ({lang_label}) — Tập {vol_row['volume_number']}\n"
            + (
                "Thuật ngữ đã duyệt liên quan:\n" + "\n".join(matched_gl) + "\n\n"
                if matched_gl
                else "\n"
            )
            + f"Danh sách tiêu đề chương cần dịch:\n{lines_payload}\n\n"
            + 'Trả về JSON dạng {"items": [{"chapter_id": ..., "translated_title": "..."}]}.'
        )
        if pool is not None:
            resp = pool.generate_content(
                user_prompt,
                system_instruction=_BATCH_TITLE_TRANSLATE_SYSTEM,
                temperature=0.2,
                response_mime_type="application/json",
                task_type="glossary_translate",
                models=override_models,
                thinking_level=thinking_level,
            )
        else:
            resp = ai_router.generate_content(
                user_prompt,
                system_instruction=_BATCH_TITLE_TRANSLATE_SYSTEM,
                temperature=0.2,
                response_mime_type="application/json",
                task_type="glossary_translate",
                models=override_models,
                thinking_level=thinking_level,
                provider_override=provider_override,
                db_path=db_path,
            )
        last_slot = resp.slot_id
        data = _extract_json_dict(resp.text)
        raw_items = data.get("items") if isinstance(data, dict) else []
        by_id = {int(c["chapter_id"]): c for c in chunk}
        if isinstance(raw_items, list):
            with db_session(db_path) as conn:
                for entry in raw_items:
                    if not isinstance(entry, dict):
                        continue
                    try:
                        cid = int(entry.get("chapter_id"))
                    except (TypeError, ValueError):
                        continue
                    if cid not in by_id:
                        continue
                    tr_t = unicodedata.normalize(
                        "NFC",
                        str(entry.get("translated_title") or "").strip().lstrip("#").strip(),
                    )[:255]
                    if not tr_t:
                        continue
                    conn.execute(
                        """
                        UPDATE chapters
                        SET translated_title = ?,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """,
                        (tr_t, cid),
                    )
                    updated_items.append(
                        {
                            "chapter_id": cid,
                            "chapter_index": by_id[cid]["chapter_index"],
                            "title": by_id[cid]["title"],
                            "translated_title": tr_t,
                        }
                    )

    if updated_items:
        event_bus.publish(
            "chapter_titles_translated",
            {"volume_id": volume_id, "updated_count": len(updated_items)},
        )

    return {
        "volume_id": volume_id,
        "updated_count": len(updated_items),
        "skipped_count": skipped,
        "used_slot": last_slot,
        "items": updated_items,
    }
