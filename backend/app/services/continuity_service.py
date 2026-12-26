"""Continuity Pack service: MAP PHASE, REDUCE & MERGE, Deterministic XML Builder, and Shared-Surname-Safe Alias Indexer."""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import unicodedata
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path
from typing import Any, Callable, Iterable

from pydantic import BaseModel, Field

from app.core.ai_router import ai_router
from app.core.database import db_session
from app.core.gemini_pool import GeminiPool, NoAvailableSlotsError, gemini_pool
from app.services.languages.base import (
    glossary_term_matches_text,
    normalize_term_key,
    strip_furigana_brackets,
    strip_horizontal_spaces,
)

logger = logging.getLogger(__name__)

MISSING_REVERSE_PREFIX = "[Thiếu chiều ngược]"

_NAME_PART_SPLIT_RE = re.compile(r"[・·•\s　/]+")
_ASCII_WORD_RE = re.compile(r"^[A-Za-z0-9_\s'’-]+$")


# ---------- Archetype & RTAS Rubrics (2 Compact Branches, ~350-400 tokens) ----------

LN_VN_ARCHETYPES: tuple[str, ...] = (
    "NORMAL",
    "OJOU",
    "GYARU",
    "DELINQ",
    "KANSAI",
    "SAMURAI",
    "CHUUNI",
    "KUUDERE",
    "ONEE",
    "BOKUKKO",
    "LOLIBABA",
)

UNIVERSAL_ARCHETYPES: tuple[str, ...] = (
    "NORMAL",
    "PRAGMATIC",
    "MENTOR",
    "ELDER",
    "ANTAGONIST",
    "NOBLE",
    "MERCHANT",
    "WARRIOR",
    "DELINQ",
    "KUUDERE",
    "TSUNDERE",
    "ONEE",
    "GYARU",
    "CHUUNI",
)

ALL_VALID_ARCHETYPES: frozenset[str] = (
    frozenset(LN_VN_ARCHETYPES) | frozenset(UNIVERSAL_ARCHETYPES) | frozenset({"VILLAIN"})
)


def _clamp_rtas(val: Any, default: float = 3.5) -> float:
    try:
        f = float(val)
    except (TypeError, ValueError):
        return default
    return round(max(1.0, min(5.0, f)), 2)


def _normalize_archetype(val: Any, translation_mode: str = "hybrid") -> str:
    raw = str(val or "").strip().upper()
    if raw in ALL_VALID_ARCHETYPES:
        return raw
    if raw == "VILLAIN":
        return "ANTAGONIST" if translation_mode != "ln_vn" else "DELINQ"
    return "NORMAL"


def _build_scoring_rubric(translation_mode: str) -> str:
    """Return a compact (~350-400 token) Archetype & RTAS rubric tailored to translation_mode."""
    mode = (translation_mode or "hybrid").strip().lower()
    if mode == "ln_vn":
        return (
            "QUY CHUẨN PHÂN LOẠI ARCHETYPE & CHẤM ĐIỂM RTAS (CHUẨN LN-VN):\n"
            "- Danh sách 11 Archetype chuẩn: NORMAL (Bình thường/Trung tính), OJOU (Tiểu thư/Quý tộc), "
            "GYARU (Sành điệu/Phóng khoáng), DELINQ (Ngổ ngáo/Bất hảo), KANSAI (Chất phác/Thẳng thắn kiểu vùng miền), "
            "SAMURAI (Cổ phong/Kiếm sĩ/Trang nghiêm), CHUUNI (Ảo tưởng sức mạnh/Hoa mỹ), KUUDERE (Lạnh lùng/Ít nói), "
            "ONEE (Chị đại/Dịu dàng trưởng thành), BOKUKKO (Nữ tính cách mạnh mẽ xưng boku), LOLIBABA (Ngoại hình nhỏ tuổi nhưng tâm hồn cổ xưa).\n"
            "- Thang điểm RTAS (1.0–5.0): 1.0–1.5 Thù địch/Đối đầu; 1.6–2.5 Xa cách/Khách sáo/Đề phòng; "
            "2.6–3.4 Trung lập/Xã giao; 3.5–4.2 Thân thiện/Hợp tác/Tin cậy; 4.3–5.0 Gia đình ruột thịt/Tri kỷ/Yêu thương sâu sắc.\n"
            "- CẤM gán đồng loạt NORMAL hoặc 3.5 cho tất cả; BẮT BUỘC phân hóa rõ theo hành động, vai vế và lời thoại thực tế."
        )
    return (
        "QUY CHUẨN PHÂN LOẠI TÍNH CÁCH (ARCHETYPE) & ĐỘ GẮN KẾT (RTAS) PHỔ QUÁT:\n"
        "- Chọn 1 mã Archetype sát nhất với từng nhân vật: NORMAL (Bình thường), PRAGMATIC (Thực dụng/Lì lợm/Chịu khó), "
        "MENTOR (Huấn luyện viên/Sư phụ/Chỉ dẫn), ELDER (Trưởng bối/Ông bà/Cha mẹ), ANTAGONIST (Phản diện/Đe dọa/Đối thủ), "
        "NOBLE (Quý tộc/Quyền thế/Lãnh chúa), MERCHANT (Thương nhân/Tính toán/Mặc cả), WARRIOR (Chiến binh/Hiệp sĩ/Cổ trang), "
        "DELINQ (Ngổ ngáo/Côn đồ), KUUDERE (Lạnh lùng/Ít nói), TSUNDERE (Ngoài lạnh trong nóng), ONEE (Chị cả/Đàn chị ấm áp), "
        "GYARU (Năng động/Phóng khoáng), CHUUNI (Kịch tính/Tự phụ).\n"
        "- Thang điểm RTAS / Độ gắn kết (1.0–5.0): 1.0–1.5 Thù địch/Đối đầu/Đe dọa; 1.6–2.5 Xa cách/Khách sáo/Đề phòng; "
        "2.6–3.4 Trung lập/Xã giao/Giao dịch; 3.5–4.2 Thân thiện/Hợp tác/Tôn trọng; 4.3–5.0 Gia đình ruột thịt/Tri kỷ/Gắn bó sâu sắc.\n"
        "- CẤM gán đồng loạt NORMAL hoặc 3.5 cho mọi nhân vật/quan hệ; BẮT BUỘC phân hóa rõ ràng dựa trên hành động, vai vế và lời thoại thực tế."
    )


# ---------- Gemini Structured Response Schemas ----------

_NON_VI_SCRIPT_RE = re.compile(
    r"[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F"
    r"\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF"
    r"\u4E00-\u9FFF\u3400-\u4DBF]"
)
_RAW_SUFFIX_RE = re.compile(r"\s*(\[Raw:[^\]]*\])", re.IGNORECASE)


def _split_raw_suffix(note: str) -> tuple[str, str]:
    """Separate human-readable note body from any trailing/inline [Raw: ...] annotations."""
    text = (note or "").strip()
    if not text:
        return "", ""
    raw_parts = [m.group(1).strip() for m in _RAW_SUFFIX_RE.finditer(text)]
    body = _RAW_SUFFIX_RE.sub("", text).strip()
    return body, " ".join(raw_parts).strip()


def _contains_non_vietnamese_script(text: str) -> bool:
    """Return True if text contains Hangul, Hiragana/Katakana, or CJK Hanzi characters."""
    return bool(_NON_VI_SCRIPT_RE.search(text or ""))


class MapCharacterEntry(BaseModel):
    name: str = Field(description="Tên gốc của nhân vật trong văn bản nguyên tác")
    display_name: str = Field(
        default="",
        description="Tên hiển thị bằng Romaji hoặc tiếng Việt (tránh để nguyên chữ Hàn/Nhật nếu có tên Romaji/Việt)",
    )
    aliases: list[str] = Field(
        default_factory=list,
        description="Danh sách biệt danh, chức danh hoặc tên gọi khác xuất hiện trong chương",
    )
    personality_note: str = Field(
        default="",
        description="BẮT BUỘC 100% tiếng Việt: nhận xét ngắn về tính cách, vai vế hoặc thái độ thể hiện trong chương",
    )
    archetype_hint: str = Field(
        default="",
        description="1 mã Archetype chuẩn sát nhất từ quy chuẩn (VD: PRAGMATIC, WARRIOR, ELDER...), KHÔNG gán NORMAL đồng loạt",
    )


class DialogueInteractionEntry(BaseModel):
    speaker: str = Field(description="Tên người nói (khớp với tên nhân vật trong characters_actual)")
    listener: str = Field(description="Tên người nghe (khớp với tên nhân vật trong characters_actual)")
    self_pronoun_raw: str = Field(
        default="",
        description="Đại từ tự xưng nguyên ngữ trong bản gốc (VD: 俺, 私, 나, 저, 我)",
    )
    address_raw: str = Field(
        default="",
        description="Cách gọi đối phương nguyên ngữ trong bản gốc (VD: お前, 師匠, 당신, 님)",
    )
    suggested_pair_vi: str = Field(
        default="",
        description=(
            "BẮT BUỘC 100% tiếng Việt dạng 'Tự xưng-Gọi đối phương' "
            "(VD: 'Tôi-Ngài', 'Em-Anh', 'Ta-Ngươi', 'Cháu-Bác'). "
            "TUYỆT ĐỐI KHÔNG chứa tiếng Hàn, tiếng Nhật hay chữ Hán."
        ),
    )
    emotion_note: str = Field(
        default="",
        description=(
            "BẮT BUỘC 100% tiếng Việt mô tả ngắn gọn sắc thái quan hệ/cảm xúc "
            "(VD: 'Lịch sự, kính trọng', 'Căng thẳng, đề phòng'). "
            "TUYỆT ĐỐI KHÔNG chứa tiếng Hàn, tiếng Nhật hay chữ Hán."
        ),
    )
    evidence_quote: str = Field(
        default="",
        description="Trích nguyên văn 1 câu thoại ngắn tiêu biểu từ văn bản gốc",
    )
    rtas_score: float = Field(
        default=3.5,
        description="Điểm gắn kết & thái độ thực tế từ 1.0 đến 5.0 theo thang quy chuẩn (KHÔNG để mặc định 3.5 đồng loạt)",
    )


class ChapterMapSchema(BaseModel):
    main_events: list[str] = Field(
        default_factory=list,
        description="3–8 sự kiện chính theo đúng trình tự thời gian, viết 100% bằng tiếng Việt",
    )
    characters_actual: list[MapCharacterEntry] = Field(default_factory=list)
    characters_mentioned: list[MapCharacterEntry] = Field(default_factory=list)
    dialogue_interactions: list[DialogueInteractionEntry] = Field(default_factory=list)


class SubArcStateEntry(BaseModel):
    character_name: str = Field(description="Tên nhân vật khớp với danh sách ACTUAL")
    subarc: str = Field(default="", description="100% tiếng Việt: tên nhánh/chặng phát triển tâm lý hiện tại")
    current_state: str = Field(default="", description="100% tiếng Việt: trạng thái tâm lý/vị thế hiện tại")
    notes: str = Field(default="", description="100% tiếng Việt: ghi chú chuyển biến ngắn gọn")


class CharacterProfileEntry(BaseModel):
    canonical_name: str = Field(
        description="Tên nhân vật khớp chính xác với một nhân vật trong danh sách ACTUAL ở đầu prompt"
    )
    archetype: str = Field(
        default="NORMAL",
        description="Mã Archetype chuẩn phân hóa theo quy chuẩn (KHÔNG gán NORMAL hàng loạt)",
    )
    default_pair: str = Field(
        default="",
        description=(
            "BẮT BUỘC 100% tiếng Việt: cặp xưng hô mặc định tiêu biểu nhất của nhân vật dạng "
            "'Tự xưng-Gọi đối phương' (VD: 'Ta-Ngươi', 'Tôi-Anh', 'Tôi-Ngài', 'Cháu-Bác', 'Anh-Em'). "
            "KHÔNG để trống, KHÔNG chứa tiếng Hàn/Nhật/Trung và KHÔNG gán 'Tôi-Cậu' đồng loạt cho tất cả."
        ),
    )
    rtas_baseline: float = Field(
        default=3.5,
        description=(
            "Điểm gắn kết nền thực tế (1.0–5.0) phản ánh tính cách và mặt bằng quan hệ của nhân vật "
            "(phân hóa rõ từ 1.2 đến 4.8, KHÔNG để mặc định 3.5 hàng loạt)."
        ),
    )


class RelationshipScoreEntry(BaseModel):
    source: str = Field(description="Tên người nói khớp với danh sách ACTUAL")
    target: str = Field(description="Tên người nghe khớp với danh sách ACTUAL")
    pair_pronoun: str = Field(
        default="",
        description=(
            "100% tiếng Việt dạng 'Tự xưng-Gọi đối phương' nếu xưng hô trong tập này đổi rõ rệt "
            "so với các tập trước (VD: 'Anh-Em'). Để trống nếu không đổi."
        ),
    )
    rtas_score: float = Field(
        default=3.5,
        description="Điểm gắn kết thực tế (1.0–5.0), phân hóa rõ theo thái độ hội thoại",
    )
    notes: str = Field(
        default="",
        description="BẮT BUỘC 100% tiếng Việt mô tả ngắn sắc thái quan hệ. TUYỆT ĐỐI KHÔNG chứa tiếng Hàn/Nhật/Trung.",
    )


class VolumeReduceSchema(BaseModel):
    volume_summary: str = Field(
        default="",
        description="Đoạn tóm tắt mạch truyện chính của cả tập bằng 100% tiếng Việt (5–10 câu, súc tích)",
    )
    rtas_current_avg: float = Field(
        default=3.5,
        description="Điểm trung bình mức độ gắn kết/sắc thái cảm xúc thực tế của cả tập (1.0–5.0)",
    )
    rtas_drift: str = Field(
        default="",
        description="100% tiếng Việt: nhận xét ngắn về xu hướng biến động cảm xúc/quan hệ so với nền",
    )
    sub_arc_states: list[SubArcStateEntry] = Field(default_factory=list)
    character_profiles: list[CharacterProfileEntry] = Field(
        default_factory=list,
        description="Hồ sơ tổng hợp cho TẤT CẢ nhân vật ACTUAL xuất hiện trong tập (đủ archetype, default_pair tiếng Việt, rtas_baseline phân hóa)",
    )
    relationship_scores: list[RelationshipScoreEntry] = Field(default_factory=list)


class RepairRelationshipEntry(BaseModel):
    rel_id: int = Field(description="ID của bản ghi quan hệ cần chuẩn hóa")
    pair_pronoun_vi: str = Field(
        default="",
        description=(
            "Cặp xưng hô chuẩn 100% tiếng Việt dạng 'Tự xưng-Gọi đối phương' "
            "(VD: 'Tôi-Ngài', 'Ta-Ngươi', 'Tôi-Anh', 'Chúng tôi-Các người'). "
            "TUYỆT ĐỐI KHÔNG chứa tiếng Hàn, tiếng Nhật hay chữ Hán."
        ),
    )
    notes_vi: str = Field(
        default="",
        description=(
            "Ghi chú sắc thái quan hệ 100% tiếng Việt ngắn gọn, tự nhiên "
            "(KHÔNG viết lại hậu tố [Raw: ...], hệ thống sẽ tự giữ nguyên)."
        ),
    )


class RepairRelationshipsSchema(BaseModel):
    items: list[RepairRelationshipEntry] = Field(default_factory=list)


_MAP_SYSTEM_PROMPT = """Bạn là chuyên gia phân tích cốt truyện, tính cách nhân vật và xưng hô Light Novel / Web Novel.
Nhiệm vụ: Đọc chương truyện gốc và trích xuất JSON chính xác theo schema yêu cầu.

QUY TẮC NGÔN NGỮ TUYỆT ĐỐI:
- CÁC TRƯỜNG PHẢI VIẾT 100% BẰNG TIẾNG VIỆT (TUYỆT ĐỐI CẤM chữ Hàn/Hangul, chữ Nhật/Kana, chữ Hán): `main_events`, `personality_note`, `suggested_pair_vi`, `emotion_note`.
- CHỈ được giữ nguyên ngữ bản gốc ở đúng 3 trường: `evidence_quote`, `self_pronoun_raw`, `address_raw` (và tên gốc ở `name`).

QUY TẮC TRÍCH XUẤT BẮT BUỘC:
1. `main_events`: 3–8 sự kiện chính theo đúng trình tự thời gian, viết ngắn gọn bằng 100% tiếng Việt.
2. `characters_actual`: danh sách nhân vật trực tiếp có mặt/hành động/thoại trong chương:
   - `name`: tên gốc trong raw
   - `display_name`: tên Romaji/Việt
   - `aliases`: biệt danh xuất hiện trong chương
   - `personality_note`: nhận xét ngắn bằng 100% tiếng Việt về tính cách, vai vế hoặc thái độ thể hiện trong chương
   - `archetype_hint`: 1 mã Archetype sát nhất theo quy chuẩn (KHÔNG gán đồng loạt NORMAL)
3. `characters_mentioned`: nhân vật chỉ được nhắc tên gián tiếp, không xuất hiện trực tiếp trong cảnh.
4. `dialogue_interactions`: trích xuất MỌI cặp tương tác hội thoại trực tiếp giữa 2 nhân vật cụ thể trong chương:
   - `speaker`: tên người nói (khớp với tên trong `characters_actual`)
   - `listener`: tên người nghe (khớp với tên trong `characters_actual`)
   - `self_pronoun_raw`: đại từ tự xưng trong bản gốc (VD: 俺, 私, 僕, わし, 我, 나, 저...)
   - `address_raw`: cách gọi đối phương trong bản gốc (VD: お前, 貴様, ルディ, 師匠, 선배, 당신...)
   - `suggested_pair_vi`: gợi ý cặp xưng hô **100% tiếng Việt** theo ĐÚNG CHIỀU `speaker → listener` dạng `Tự xưng của speaker - Cách speaker gọi listener` (VD: nếu em trai `나` gọi anh trai `형`, cặp đúng của chiều `Em → Anh` BẮT BUỘC là `"Em-Anh"`, TUYỆT ĐỐI KHÔNG đảo ngược thành `"Anh-Em"`; tương tự `"Tôi-Ngài"`, `"Ta-Ngươi"`, `"Tôi-Ông chủ"`). CẤM để sót tiếng Hàn/Nhật/Trung như "나-당신" hay "저-마구간지기님".
   - `emotion_note`: sắc thái quan hệ/cảm xúc ngắn gọn bằng **100% tiếng Việt**. CẤM viết tiếng Hàn/Nhật/Trung.
   - `evidence_quote`: trích nguyên văn 1 câu thoại ngắn tiêu biểu từ văn bản gốc
   - `rtas_score`: điểm gắn kết & thái độ thực tế từ 1.0 đến 5.0 theo thang quy chuẩn (KHÔNG để mặc định 3.5 hàng loạt).
5. Trả về đúng JSON hợp lệ, không thêm lời giải thích ngoài JSON."""


_REDUCE_SYSTEM_PROMPT = """Bạn là biên tập viên tổng hợp Continuity Pack cho Light Novel / Web Novel tiếng Việt.
Dựa trên tóm tắt sự kiện các chương, ghi chú tính cách nhân vật và các cặp tương tác của tập, hãy trả về JSON gồm:
- `volume_summary`: đoạn tóm tắt mạch truyện chính của cả tập bằng 100% tiếng Việt (5–10 câu, súc tích, chính xác).
- `rtas_current_avg`: điểm trung bình mức độ gắn kết/sắc thái cảm xúc của tập (1.0–5.0).
- `rtas_drift`: nhận xét ngắn bằng 100% tiếng Việt về xu hướng biến động cảm xúc/quan hệ so với nền.
- `sub_arc_states`: trạng thái phát triển tâm lý/arc bằng 100% tiếng Việt (`character_name`, `subarc`, `current_state`, `notes`) cho các nhân vật có chuyển biến trong tập.
- `character_profiles`: hồ sơ tổng hợp cho **TẤT CẢ** nhân vật trong danh sách ACTUAL (`canonical_name`, `archetype`, `default_pair`, `rtas_baseline`):
  + `canonical_name`: giữ đúng tên gốc hoặc tên hiển thị trong danh sách ACTUAL để khớp chính xác.
  + `archetype`: phân hóa rõ theo quy chuẩn, KHÔNG gán NORMAL đồng loạt.
  + `default_pair`: **BẮT BUỘC 100% tiếng Việt** phản ánh cách xưng hô mặc định đặc trưng nhất của nhân vật (VD: "Tôi-Anh", "Tôi-Ngài", "Ta-Ngươi", "Lão-Cậu", "Em-Anh", "Tôi-Cô", "Cháu-Bác"), KHÔNG để trống và KHÔNG lặp "Tôi-Cậu" cho tất cả.
  + `rtas_baseline`: điểm nền thực tế 1.0–5.0 dựa trên tính cách và các cặp quan hệ thực tế của nhân vật (phân hóa rõ, KHÔNG để 3.5 hàng loạt).
- `relationship_scores`: điểm gắn kết thực tế (`source`, `target`, `rtas_score`, `notes`, và `pair_pronoun` nếu thực sự đổi cách xưng hô) cho các cặp tương tác trong tập (phân hóa thực tế 1.0–5.0, `notes` **100% tiếng Việt**).
  + **BẮT BUỘC KIỂM TRA CHIỀU `source → target` TRƯỚC KHI ĐỀ XUẤT `pair_pronoun`:** Vế trước dấu `-` PHẢI là cách `source` (người nói) TỰ XƯNG, vế sau dấu `-` PHẢI là cách `source` GỌI `target` (người nghe). Ví dụ với tiếng Hàn `나 -> 형` (em nói chuyện với anh trai), chiều `Em → Anh` BẮT BUỘC là `"Em-Anh"`, TUYỆT ĐỐI KHÔNG đảo ngược thành `"Anh-Em"`. Nếu không có bằng chứng đổi cách xưng hô rõ rệt, giữ đúng cặp hiện hành hoặc để trống `pair_pronoun`.

QUY TẮC NGÔN NGỮ TUYỆT ĐỐI: Mọi trường mô tả (`volume_summary`, `rtas_drift`, `sub_arc_states`, `default_pair`, `notes`) PHẢI viết **100% bằng tiếng Việt**, TUYỆT ĐỐI KHÔNG chứa chữ Hàn/Nhật/Trung.
TUYỆT ĐỐI KHÔNG xuất XML và KHÔNG liệt kê Glossary."""


_REPAIR_VI_SYSTEM_PROMPT = """Bạn là biên tập viên chuẩn hóa tiếng Việt cho bảng Xưng hô Light Novel / Web Novel.
Bạn sẽ nhận danh sách JSON các bản ghi quan hệ đang bị lẫn tiếng Hàn/Nhật/Trung ở cột `pair_pronoun` hoặc `notes`.
Nhiệm vụ:
1. Chuyển `pair_pronoun_vi` sang cặp xưng hô **100% tiếng Việt** tự nhiên dạng "Tự xưng-Gọi đối phương" (VD: "우리-너희" -> "Chúng ta-Các ngươi", "나-당신" -> "Tôi-Ngài" hoặc "Tôi-Anh", "저-후작 각하" -> "Tôi-Hầu tước đại nhân" hoặc "Thần-Ngài", "저-마구간지기님" -> "Tôi-Bác giữ ngựa", "내-자네" -> "Ta-Cậu"). Dựa vào ngữ cảnh nhân vật, câu thoại và phần ghi chú đi kèm.
2. Chuyển `notes_vi` sang **100% tiếng Việt** ngắn gọn, sát sắc thái gốc (KHÔNG kèm hậu tố `[Raw: ...]`, hệ thống sẽ tự giữ lại nguyên vẹn).
3. TUYỆT ĐỐI KHÔNG để sót bất kỳ ký tự Hàn (Hangul), Nhật (Kana) hay Hán tự nào trong `pair_pronoun_vi` và `notes_vi`.
4. Trả về đúng JSON hợp lệ theo schema với đầy đủ `rel_id` đầu vào."""


def _norm_key(value: str) -> str:
    return unicodedata.normalize("NFKC", value or "").strip().lower()


_SENIOR_ADDRESS_RE = re.compile(
    r"(?:형(?:님)?|오빠|누나|누님|언니|선배(?:님)?|お兄(?:ちゃん|さん)|兄(?:さん|上|貴)|お姉(?:ちゃん|さん)|姉(?:さん|上)|先輩|师兄|师姐|師兄|師姐|师父|師父|스승님|사부|師匠|先生|선생님)",
    re.IGNORECASE,
)
_JUNIOR_SELF_RE = re.compile(
    r"(?:^|[\s/])(?:나|저|내|제|僕|俺|私|あたし|わたくし|我|弟|弟子|小弟|小妹)(?:$|[\s/])"
)
_RAW_HINT_RE = re.compile(r"\[Raw:\s*([^\]]+?)\s*->\s*([^\]]+?)\]")
_SENIOR_VI_HEADS: frozenset[str] = frozenset(
    {"anh", "chị", "tiền bối", "sư huynh", "sư tỷ", "sư phụ", "thầy", "cô giáo", "ngài"}
)
_JUNIOR_VI_TAILS: frozenset[str] = frozenset(
    {"em", "hậu bối", "sư đệ", "sư muội", "đệ tử", "đồ đệ", "cháu", "con"}
)


def sanitize_pronoun_direction(
    pair_vi: str,
    *,
    raw_self: str = "",
    raw_address: str = "",
    note_or_reason: str = "",
) -> str:
    """Deterministic direction guard: ensures `speaker → listener` pair isn't inverted
    when raw dialogue evidence proves speaker calls listener by a senior honorific (e.g. `나 -> 형` -> `Em-Anh`, never `Anh-Em`)."""
    cleaned = (pair_vi or "").strip()
    if not cleaned or "-" not in cleaned:
        return cleaned
    parts = [p.strip() for p in cleaned.split("-", 1)]
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return cleaned
    left, right = parts[0], parts[1]

    eff_self = (raw_self or "").strip()
    eff_addr = (raw_address or "").strip()
    if (not eff_self or not eff_addr) and note_or_reason:
        m = _RAW_HINT_RE.search(note_or_reason)
        if m:
            eff_self = eff_self or m.group(1).strip()
            eff_addr = eff_addr or m.group(2).strip()

    if eff_addr and _SENIOR_ADDRESS_RE.search(eff_addr):
        # Speaker addresses listener as older sibling / senior / master -> speaker CANNOT self-refer as senior while calling listener junior!
        left_low = left.lower()
        right_low = right.lower()
        if left_low in _SENIOR_VI_HEADS and right_low in _JUNIOR_VI_TAILS:
            # Flip back to true speaker -> listener direction (preserving Title Case)
            if not eff_self or _JUNIOR_SELF_RE.search(eff_self) or eff_self == "?":
                return f"{right}-{left}"
    return cleaned


def _parse_json_object(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, re.IGNORECASE)
    if fence:
        text = fence.group(1).strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start == -1 or end == -1 or end <= start:
            raise ValueError("Phản hồi Gemini không chứa JSON object hợp lệ.")
        parsed = json.loads(text[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("Phản hồi Gemini không phải dạng JSON object.")
    return parsed


def _coerce_map_result(raw_dict: dict[str, Any]) -> ChapterMapSchema:
    """Normalize slightly loose LLM JSON shapes into strict ChapterMapSchema."""
    def _coerce_char_list(raw_list: Any) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        if not isinstance(raw_list, list):
            return out
        for item in raw_list:
            if isinstance(item, str) and item.strip():
                out.append({"name": item.strip(), "display_name": "", "aliases": []})
            elif isinstance(item, dict):
                name = str(item.get("name") or item.get("canonical_name") or item.get("display_name") or "").strip()
                if not name:
                    continue
                display = str(item.get("display_name") or item.get("romaji") or "").strip()
                raw_aliases = item.get("aliases") or []
                if isinstance(raw_aliases, str):
                    aliases = [a.strip() for a in re.split(r"[|,、]", raw_aliases) if a.strip()]
                elif isinstance(raw_aliases, list):
                    aliases = [str(a).strip() for a in raw_aliases if str(a).strip()]
                else:
                    aliases = []
                out.append(
                    {
                        "name": name,
                        "display_name": display,
                        "aliases": aliases,
                        "personality_note": str(item.get("personality_note") or "").strip(),
                        "archetype_hint": str(item.get("archetype_hint") or "").strip().upper(),
                    }
                )
        return out

    interactions: list[dict[str, Any]] = []
    raw_inter = raw_dict.get("dialogue_interactions") or []
    if isinstance(raw_inter, list):
        for item in raw_inter:
            if not isinstance(item, dict):
                continue
            speaker = str(item.get("speaker") or "").strip()
            listener = str(item.get("listener") or "").strip()
            if not speaker or not listener:
                continue
            interactions.append(
                {
                    "speaker": speaker,
                    "listener": listener,
                    "self_pronoun_raw": str(item.get("self_pronoun_raw") or "").strip(),
                    "address_raw": str(item.get("address_raw") or "").strip(),
                    "suggested_pair_vi": str(item.get("suggested_pair_vi") or "").strip(),
                    "emotion_note": str(item.get("emotion_note") or "").strip(),
                    "evidence_quote": str(item.get("evidence_quote") or "").strip(),
                    "rtas_score": _clamp_rtas(item.get("rtas_score"), 3.5),
                }
            )

    raw_events = raw_dict.get("main_events") or []
    events = [str(e).strip() for e in raw_events if str(e).strip()] if isinstance(raw_events, list) else []

    return ChapterMapSchema(
        main_events=events,
        characters_actual=[MapCharacterEntry(**c) for c in _coerce_char_list(raw_dict.get("characters_actual"))],
        characters_mentioned=[MapCharacterEntry(**c) for c in _coerce_char_list(raw_dict.get("characters_mentioned"))],
        dialogue_interactions=[DialogueInteractionEntry(**d) for d in interactions],
    )


def _load_existing_aliases(aliases_json: str | None) -> list[str]:
    if not aliases_json:
        return []
    try:
        parsed = json.loads(aliases_json)
        if isinstance(parsed, list):
            return [str(x).strip() for x in parsed if str(x).strip()]
    except (ValueError, TypeError):
        pass
    return []


def _merge_aliases(existing: Iterable[str], additions: Iterable[str], exclude_names: set[str]) -> list[str]:
    seen: set[str] = {_norm_key(n) for n in exclude_names if n}
    merged: list[str] = []
    for raw in list(existing) + list(additions):
        cleaned = raw.strip()
        key = _norm_key(cleaned)
        if not key or key in seen:
            continue
        seen.add(key)
        merged.append(cleaned)
    return merged


# ---------- 1. MAP PHASE ----------

def run_map_phase(
    volume_id: int,
    *,
    force_rerun: bool = False,
    chapter_ids: list[int] | None = None,
    model_override: str | None = None,
    thinking_level: str | None = None,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
    progress_cb: Callable[[int, int, str], None] | None = None,
) -> dict[str, Any]:
    """Run MAP PHASE per chapter using GeminiPool/AIRouter + structured JSON response_schema, caching in chapters.summary_json."""

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.id, v.series_id, v.volume_number, v.title,
                   s.title AS series_title, s.source_lang, s.translation_mode
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        series_id = int(vol_row["series_id"])
        source_lang = str(vol_row["source_lang"])
        series_title = str(vol_row["series_title"])

        if chapter_ids:
            placeholders = ",".join("?" for _ in chapter_ids)
            chapters = conn.execute(
                f"""
                SELECT id, chapter_index, title, raw_text, summary_json, status
                FROM chapters
                WHERE volume_id = ? AND id IN ({placeholders})
                ORDER BY chapter_index ASC
                """,
                [volume_id, *chapter_ids],
            ).fetchall()
        else:
            chapters = conn.execute(
                """
                SELECT id, chapter_index, title, raw_text, summary_json, status
                FROM chapters
                WHERE volume_id = ?
                ORDER BY chapter_index ASC
                """,
                (volume_id,),
            ).fetchall()

        if not chapters:
            raise ValueError("Tập này chưa có chương nào để chạy MAP PHASE.")

        # Gather known character hints from existing Roster & approved Glossary
        known_chars = conn.execute(
            "SELECT canonical_name, display_name FROM characters WHERE series_id = ? ORDER BY id ASC LIMIT 80",
            (series_id,),
        ).fetchall()
        approved_char_terms = conn.execute(
            """
            SELECT source_term, vi_term FROM glossary_terms
            WHERE series_id = ? AND status = 'approved' AND term_type = 'Character'
            ORDER BY total_freq DESC LIMIT 80
            """,
            (series_id,),
        ).fetchall()

    hint_lines: list[str] = []
    seen_hints: set[str] = set()
    for r in known_chars:
        k = _norm_key(r["canonical_name"])
        if k not in seen_hints:
            seen_hints.add(k)
            hint_lines.append(f"- {r['canonical_name']} ({r['display_name']})")
    for r in approved_char_terms:
        k = _norm_key(r["source_term"])
        if k not in seen_hints:
            seen_hints.add(k)
            hint_lines.append(f"- {r['source_term']} ({r['vi_term']})")

    hints_block = (
        "Danh sách nhân vật đã biết của bộ truyện (ưu tiên dùng đúng tên chuẩn nếu khớp):\n"
        + "\n".join(hint_lines[:60])
        + "\n\n"
        if hint_lines
        else ""
    )

    processed = 0
    skipped_cached = 0
    used_slots: list[str] = []
    chapter_results: list[dict[str, Any]] = []
    total_chapters = len(chapters)

    if progress_cb:
        progress_cb(0, total_chapters, f"Đang phân tích 0/{total_chapters} chương...")

    for idx_in_run, ch in enumerate(chapters, start=1):
        ch_id = int(ch["id"])
        existing_json = ch["summary_json"]
        if not force_rerun and existing_json:
            try:
                cached = json.loads(existing_json)
                if isinstance(cached, dict) and "main_events" in cached:
                    skipped_cached += 1
                    chapter_results.append(
                        {
                            "chapter_id": ch_id,
                            "chapter_index": int(ch["chapter_index"]),
                            "title": str(ch["title"] or ""),
                            "cached": True,
                            "events_count": len(cached.get("main_events") or []),
                            "interactions_count": len(cached.get("dialogue_interactions") or []),
                        }
                    )
                    if progress_cb:
                        progress_cb(
                            idx_in_run,
                            total_chapters,
                            f"Đã dùng cache chương #{ch['chapter_index']} ({idx_in_run}/{total_chapters})...",
                        )
                    continue
            except (ValueError, TypeError):
                pass

        if progress_cb:
            progress_cb(
                idx_in_run - 1,
                total_chapters,
                f"Đang phân tích chương #{ch['chapter_index']} ({idx_in_run}/{total_chapters})...",
            )

        en_map_hint = (
            "\nLưu ý ngôn ngữ Tiếng Anh (EN): Vì tiếng Anh chỉ dùng I/you, hãy suy luận cặp xưng hô tiếng Việt "
            "(pair_pronoun / suggested_pair_vi) tự nhiên dựa trên tuổi tác, vai vế, chức danh và sắc thái hội thoại; "
            "giữ nguyên tên phương Tây cho display_name.\n"
            if (source_lang or "").strip().lower() == "en"
            else ""
        )
        prompt = (
            f"Bộ truyện: {series_title} (Ngôn ngữ gốc: {source_lang.upper()})\n"
            f"Tập {vol_row['volume_number']} — Chương {ch['chapter_index']}: {ch['title']}\n"
            f"{en_map_hint}\n"
            f"{hints_block}"
            f"Nội dung chương gốc:\n{ch['raw_text']}"
        )

        translation_mode = str(vol_row["translation_mode"] or "hybrid")
        map_system = f"{_MAP_SYSTEM_PROMPT}\n\n{_build_scoring_rubric(translation_mode)}"

        try:
            if pool is not None:
                resp = pool.generate_content(
                    prompt,
                    system_instruction=map_system,
                    temperature=0.2,
                    response_mime_type="application/json",
                    response_schema=ChapterMapSchema,
                    task_type="continuity_map",
                    models=[model_override] if model_override and model_override.strip() else None,
                    thinking_level=thinking_level,
                )
            else:
                resp = ai_router.generate_content(
                    prompt,
                    system_instruction=map_system,
                    temperature=0.2,
                    response_mime_type="application/json",
                    response_schema=ChapterMapSchema,
                    task_type="continuity_map",
                    models=[model_override] if model_override and model_override.strip() else None,
                    thinking_level=thinking_level,
                    db_path=db_path,
                )
            if resp.slot_id not in used_slots:
                used_slots.append(resp.slot_id)

            raw_obj = _parse_json_object(resp.text)
            validated = _coerce_map_result(raw_obj)
            serialized = validated.model_dump_json()
        except Exception as exc:
            done_so_far = processed + skipped_cached
            if done_so_far > 0:
                msg = (
                    f"Đã lưu {done_so_far}/{total_chapters} chương trước khi gián đoạn tại "
                    f"chương #{ch['chapter_index']}: {exc}. Bấm “Tiếp tục phân tích” để chạy phần còn lại."
                )
                if progress_cb:
                    progress_cb(done_so_far, total_chapters, msg)
                if isinstance(exc, NoAvailableSlotsError):
                    raise NoAvailableSlotsError(msg) from exc
                raise RuntimeError(msg) from exc
            raise

        with db_session(db_path) as conn:
            conn.execute(
                """
                UPDATE chapters
                SET summary_json = ?,
                    status = CASE WHEN status IN ('pending', 'failed') THEN 'summarized' ELSE status END,
                    used_slot = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (serialized, resp.slot_id, ch_id),
            )

        processed += 1
        chapter_results.append(
            {
                "chapter_id": ch_id,
                "chapter_index": int(ch["chapter_index"]),
                "title": str(ch["title"] or ""),
                "cached": False,
                "events_count": len(validated.main_events),
                "interactions_count": len(validated.dialogue_interactions),
            }
        )
        if progress_cb:
            progress_cb(
                idx_in_run,
                total_chapters,
                f"Đã phân tích xong chương #{ch['chapter_index']} ({idx_in_run}/{total_chapters})...",
            )

    if progress_cb:
        progress_cb(
            total_chapters,
            total_chapters,
            f"Hoàn tất: phân tích {processed} chương mới, dùng lại cache {skipped_cached} chương.",
        )

    return {
        "volume_id": volume_id,
        "total_chapters": total_chapters,
        "processed_chapters": processed,
        "skipped_cached": skipped_cached,
        "used_slots": used_slots,
        "chapters": chapter_results,
    }


def _norm_pronoun_pair(val: str) -> str:
    """Normalize pronoun pair for comparison (e.g. 'Tôi - Cậu' == 'tôi-cậu')."""
    cleaned = unicodedata.normalize("NFKC", val or "").strip().casefold()
    cleaned = re.sub(r"\s*[-–—/→>]+\s*", "-", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned


def resolve_relationships_for_volume(
    conn: Any,
    series_id: int,
    volume_number: int,
) -> list[Any]:
    """Return the effective relationship row per directed pair (source -> target) for `volume_number`,
    picking the milestone with the greatest `valid_from_vol <= volume_number` and excluding pairs
    involving characters that do not appear until a later volume.
    """
    return conn.execute(
        """
        SELECT r.*,
               sc.display_name AS source_name,
               sc.canonical_name AS source_canonical,
               tc.display_name AS target_name,
               tc.canonical_name AS target_canonical
        FROM relationships r
        JOIN characters sc ON sc.id = r.source_char_id
        JOIN characters tc ON tc.id = r.target_char_id
        WHERE r.series_id = ?
          AND COALESCE(sc.first_seen_vol, 1) <= ?
          AND COALESCE(tc.first_seen_vol, 1) <= ?
          AND r.valid_from_vol <= ?
          AND r.valid_from_vol = (
              SELECT MAX(r2.valid_from_vol)
              FROM relationships r2
              WHERE r2.series_id = r.series_id
                AND r2.source_char_id = r.source_char_id
                AND r2.target_char_id = r.target_char_id
                AND r2.valid_from_vol <= ?
          )
        ORDER BY r.needs_review DESC, r.is_locked DESC, r.id ASC
        """,
        (series_id, volume_number, volume_number, volume_number, volume_number),
    ).fetchall()


def _get_effective_relationship(
    conn: Any,
    series_id: int,
    source_char_id: int,
    target_char_id: int,
    volume_number: int,
) -> Any:
    """Lookup the single effective relationship milestone (valid_from_vol <= volume_number) for a directed pair."""
    return conn.execute(
        """
        SELECT * FROM relationships
        WHERE series_id = ?
          AND source_char_id = ?
          AND target_char_id = ?
          AND valid_from_vol <= ?
        ORDER BY valid_from_vol DESC
        LIMIT 1
        """,
        (series_id, source_char_id, target_char_id, volume_number),
    ).fetchone()


# ---------- 2. REDUCE & MERGE ----------

def run_reduce_and_merge(
    volume_id: int,
    *,
    skip_ai_summary: bool = False,
    model_override: str | None = None,
    thinking_level: str | None = None,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
    progress_cb: Callable[[int, int, str], None] | None = None,
) -> dict[str, Any]:
    """Reconcile MAP PHASE results in Python (characters, relationships, lock protection, symmetry check) + 1 compact AI summary call."""
    if progress_cb:
        progress_cb(0, 2, "Đang tổng hợp nhân vật và kiểm tra xưng hô hai chiều...")

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.id, v.series_id, v.volume_number, v.title, v.rtas_baseline,
                   s.title AS series_title, s.source_lang, s.translation_mode
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        series_id = int(vol_row["series_id"])
        volume_number = int(vol_row["volume_number"])
        series_title = str(vol_row["series_title"])

        chapter_rows = conn.execute(
            """
            SELECT id, chapter_index, title, summary_json
            FROM chapters
            WHERE volume_id = ? AND summary_json IS NOT NULL AND TRIM(summary_json) != ''
            ORDER BY chapter_index ASC
            """,
            (volume_id,),
        ).fetchall()
        if not chapter_rows:
            raise ValueError(
                "Chưa có chương nào có dữ liệu MAP PHASE (summary_json). Hãy chạy MAP PHASE trước."
            )

        # Load glossary for character reconciliation (prefer 'approved', then 'translated')
        glossary_rows = conn.execute(
            """
            SELECT source_term, normalized_key, vi_term, reading, term_type, status
            FROM glossary_terms
            WHERE series_id = ? AND status IN ('approved', 'translated')
            ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, total_freq DESC
            """,
            (series_id,),
        ).fetchall()
        glossary_by_key: dict[str, dict[str, Any]] = {}
        for g in glossary_rows:
            k_src = _norm_key(g["source_term"])
            glossary_by_key.setdefault(k_src, dict(g))
            if (g["vi_term"] or "").strip():
                glossary_by_key.setdefault(_norm_key(g["vi_term"]), dict(g))

        # Load existing series characters and build lookup map
        char_rows = conn.execute(
            "SELECT * FROM characters WHERE series_id = ? ORDER BY id ASC",
            (series_id,),
        ).fetchall()
        chars_by_id: dict[int, dict[str, Any]] = {}
        name_to_char_id: dict[str, int] = {}

        def _register_char_in_index(char_dict: dict[str, Any]) -> None:
            cid = int(char_dict["id"])
            chars_by_id[cid] = char_dict
            for cand in [
                char_dict["canonical_name"],
                char_dict["display_name"],
                char_dict.get("ai_display_name", ""),
                *_load_existing_aliases(char_dict.get("aliases_json")),
            ]:
                nk = _norm_key(cand)
                if nk and nk not in name_to_char_id:
                    name_to_char_id[nk] = cid

        for cr in char_rows:
            _register_char_in_index(dict(cr))

        def _upsert_character(
            raw_name: str,
            display_hint: str = "",
            extra_aliases: list[str] | None = None,
        ) -> int:
            extra_aliases = extra_aliases or []
            candidates = [raw_name, display_hint, *extra_aliases]

            matched_id: int | None = None
            for cand in candidates:
                nk = _norm_key(cand)
                if nk and nk in name_to_char_id:
                    matched_id = name_to_char_id[nk]
                    break

            # Cross-check with glossary_terms (approved first, then translated)
            gl_match = None
            for cand in candidates:
                nk = _norm_key(cand)
                if nk and nk in glossary_by_key:
                    gl_match = glossary_by_key[nk]
                    break

            if matched_id is not None:
                c = chars_by_id[matched_id]
                new_aliases = _merge_aliases(
                    _load_existing_aliases(c["aliases_json"]),
                    [raw_name, display_hint, *extra_aliases],
                    {c["canonical_name"], c["display_name"]},
                )
                new_aliases_json = json.dumps(new_aliases, ensure_ascii=False)
                char_updates: list[str] = []
                char_params: list[Any] = []
                if new_aliases_json != c["aliases_json"]:
                    char_updates.append("aliases_json = ?")
                    char_params.append(new_aliases_json)
                    c["aliases_json"] = new_aliases_json
                # Populate ai_display_name if missing
                if not str(c.get("ai_display_name") or "").strip():
                    inferred_ai = display_hint.strip() or c["display_name"]
                    char_updates.append("ai_display_name = ?")
                    char_params.append(inferred_ai)
                    c["ai_display_name"] = inferred_ai
                # If display_name is still untouched (equals ai_display_name) and glossary has a vi_term, sync display_name
                gl_vi = str(gl_match["vi_term"]).strip() if gl_match and (gl_match.get("vi_term") or "").strip() else ""
                if (
                    gl_vi
                    and c["display_name"] == str(c.get("ai_display_name") or "")
                    and c["display_name"] != gl_vi
                ):
                    char_updates.append("display_name = ?")
                    char_params.append(gl_vi)
                    c["display_name"] = gl_vi
                # Ensure first_seen_vol tracks the earliest volume where this character appears
                cur_first_vol = int(c.get("first_seen_vol") or 1)
                if volume_number < cur_first_vol:
                    char_updates.append("first_seen_vol = ?")
                    char_params.append(volume_number)
                    c["first_seen_vol"] = volume_number
                if char_updates:
                    char_params.append(matched_id)
                    conn.execute(
                        f"UPDATE characters SET {', '.join(char_updates)} WHERE id = ?",
                        char_params,
                    )
                    _register_char_in_index(c)
                return matched_id

            canonical = (
                str(gl_match["source_term"]).strip()
                if gl_match and (gl_match.get("term_type") == "Character")
                else raw_name.strip()
            )
            ai_display = (
                display_hint.strip()
                or (
                    str(gl_match["reading"]).strip()
                    if gl_match and (gl_match.get("reading") or "").strip()
                    else ""
                )
                or canonical
            )
            gl_vi = (
                str(gl_match["vi_term"]).strip()
                if gl_match and (gl_match.get("vi_term") or "").strip()
                else ""
            )
            display = gl_vi or ai_display
            aliases = _merge_aliases(
                [],
                [raw_name, display_hint, *extra_aliases],
                {canonical, display, ai_display},
            )
            aliases_json = json.dumps(aliases, ensure_ascii=False)

            cur = conn.execute(
                """
                INSERT INTO characters (
                    series_id, canonical_name, display_name, ai_display_name, ai_canonical_name,
                    aliases_json, archetype, default_pair, rtas_baseline, first_seen_vol
                )
                VALUES (?, ?, ?, ?, ?, ?, 'NORMAL', 'Tôi-Cậu', 3.5, ?)
                """,
                (series_id, canonical, display, ai_display, canonical, aliases_json, volume_number),
            )
            new_id = int(cur.lastrowid)
            new_dict = {
                "id": new_id,
                "series_id": series_id,
                "canonical_name": canonical,
                "display_name": display,
                "ai_display_name": ai_display,
                "ai_canonical_name": canonical,
                "aliases_json": aliases_json,
                "archetype": "NORMAL",
                "default_pair": "Tôi-Cậu",
                "rtas_baseline": 3.5,
                "first_seen_vol": volume_number,
            }
            _register_char_in_index(new_dict)
            return new_id

        # Aggregate MAP data across all summarized chapters
        actual_char_ids: set[int] = set()
        mentioned_char_ids: set[int] = set()
        chapter_events_for_ai: list[str] = []
        all_interactions: list[DialogueInteractionEntry] = []
        char_map_notes: dict[int, list[str]] = defaultdict(list)
        char_arch_hints: dict[int, list[str]] = defaultdict(list)

        for ch in chapter_rows:
            try:
                parsed = _coerce_map_result(json.loads(ch["summary_json"]))
            except Exception:
                continue

            if parsed.main_events:
                chapter_events_for_ai.append(
                    f"Chương {ch['chapter_index']} ({ch['title']}): "
                    + "; ".join(parsed.main_events)
                )

            for c_entry in parsed.characters_actual:
                cid = _upsert_character(c_entry.name, c_entry.display_name, c_entry.aliases)
                actual_char_ids.add(cid)
                if c_entry.personality_note:
                    char_map_notes[cid].append(c_entry.personality_note)
                if c_entry.archetype_hint and c_entry.archetype_hint in ALL_VALID_ARCHETYPES:
                    char_arch_hints[cid].append(c_entry.archetype_hint)

            for c_entry in parsed.characters_mentioned:
                cid = _upsert_character(c_entry.name, c_entry.display_name, c_entry.aliases)
                mentioned_char_ids.add(cid)

            all_interactions.extend(parsed.dialogue_interactions)

        # Apply non-NORMAL MAP archetype hints to untouched NORMAL characters as baseline before REDUCE
        translation_mode = str(vol_row["translation_mode"] or "hybrid")
        for cid, hints in char_arch_hints.items():
            non_normal = [h for h in hints if h != "NORMAL"]
            if non_normal and cid in chars_by_id and str(chars_by_id[cid].get("archetype") or "NORMAL") == "NORMAL":
                top_hint = max(set(non_normal), key=non_normal.count)
                norm_arch = _normalize_archetype(top_hint, translation_mode)
                if norm_arch != "NORMAL":
                    conn.execute(
                        "UPDATE characters SET archetype = ? WHERE id = ?",
                        (norm_arch, cid),
                    )
                    chars_by_id[cid]["archetype"] = norm_arch

        # Upsert volume_character_states (ACTUAL takes precedence over MENTIONED)
        for cid in actual_char_ids:
            conn.execute(
                """
                INSERT INTO volume_character_states (volume_id, character_id, appearance)
                VALUES (?, ?, 'ACTUAL')
                ON CONFLICT(volume_id, character_id) DO UPDATE SET appearance = 'ACTUAL'
                """,
                (volume_id, cid),
            )
        for cid in mentioned_char_ids - actual_char_ids:
            conn.execute(
                """
                INSERT INTO volume_character_states (volume_id, character_id, appearance)
                VALUES (?, ?, 'MENTIONED')
                ON CONFLICT(volume_id, character_id) DO NOTHING
                """,
                (volume_id, cid),
            )

        # Merge dialogue interactions into relationships (respecting is_locked = 1!)
        relationships_added = 0
        relationships_updated = 0
        locked_preserved = 0
        active_pairs_in_vol: set[tuple[int, int]] = set()
        pair_rtas_samples: dict[tuple[int, int], list[float]] = defaultdict(list)

        for inter in all_interactions:
            src_id = _upsert_character(inter.speaker)
            tgt_id = _upsert_character(inter.listener)
            if src_id == tgt_id:
                continue

            # Speakers/listeners in direct dialogue are ACTUAL in this volume
            for cid in (src_id, tgt_id):
                if cid not in actual_char_ids:
                    actual_char_ids.add(cid)
                    conn.execute(
                        """
                        INSERT INTO volume_character_states (volume_id, character_id, appearance)
                        VALUES (?, ?, 'ACTUAL')
                        ON CONFLICT(volume_id, character_id) DO UPDATE SET appearance = 'ACTUAL'
                        """,
                        (volume_id, cid),
                    )

            active_pairs_in_vol.add((src_id, tgt_id))
            inter_rtas = _clamp_rtas(inter.rtas_score, 3.5)
            pair_rtas_samples[(src_id, tgt_id)].append(inter_rtas)

            raw_hint = ""
            if inter.self_pronoun_raw or inter.address_raw:
                raw_hint = f"[Raw: {inter.self_pronoun_raw or '?'} -> {inter.address_raw or '?'}]"
            note_combined = " ".join(p for p in [inter.emotion_note, raw_hint] if p).strip()

            existing_rel = _get_effective_relationship(
                conn, series_id, src_id, tgt_id, volume_number
            )

            if existing_rel is not None:
                is_locked_rel = int(existing_rel["is_locked"]) == 1
                if is_locked_rel:
                    # NEVER overwrite or disturb locked relationships from single-chapter MAP noise;
                    # volume-level REDUCE synthesis below handles genuine evolution proposals.
                    locked_preserved += 1
                    continue

                existing_valid_vol = int(existing_rel["valid_from_vol"] or 1)
                cur_pair = str(existing_rel["pair_pronoun"] or "").strip()
                cur_rtas = float(existing_rel["rtas_score"] or 3.5)
                sug_pair = sanitize_pronoun_direction(
                    (inter.suggested_pair_vi or "").strip(),
                    raw_self=inter.self_pronoun_raw or "",
                    raw_address=inter.address_raw or "",
                    note_or_reason=note_combined,
                )
                valid_sug_pair = (
                    sug_pair if (sug_pair and not _contains_non_vietnamese_script(sug_pair)) else ""
                )

                pair_shifted = bool(
                    cur_pair
                    and valid_sug_pair
                    and _norm_pronoun_pair(cur_pair) != _norm_pronoun_pair(valid_sug_pair)
                )
                rtas_shifted = abs(inter_rtas - cur_rtas) >= 1.0

                if (pair_shifted or rtas_shifted) and volume_number > existing_valid_vol:
                    # NEVER overwrite earlier-volume relationships — record a review proposal!
                    reason_parts: list[str] = []
                    if note_combined:
                        reason_parts.append(note_combined)
                    if inter.evidence_quote:
                        reason_parts.append(f"“{inter.evidence_quote.strip()[:160]}”")
                    reason_text = " · ".join(reason_parts).strip() or (
                        f"Phát hiện biến động ở Tập {volume_number}"
                    )
                    conn.execute(
                        """
                        UPDATE relationships
                        SET proposed_pair = ?,
                            proposed_rtas = ?,
                            proposed_reason = ?,
                            proposed_vol = ?,
                            needs_review = 1
                        WHERE id = ?
                        """,
                        (
                            valid_sug_pair or cur_pair,
                            inter_rtas,
                            reason_text,
                            volume_number,
                            int(existing_rel["id"]),
                        ),
                    )
                    continue

                updates: list[str] = ["last_updated_vol = ?"]
                params: list[Any] = [volume_number]
                if not cur_pair and inter.suggested_pair_vi:
                    updates.append("pair_pronoun = ?")
                    params.append(inter.suggested_pair_vi)
                    updates.append("needs_review = 1")
                if not (existing_rel["evidence_quote"] or "").strip() and inter.evidence_quote:
                    updates.append("evidence_quote = ?")
                    params.append(inter.evidence_quote)
                if (
                    not (existing_rel["notes"] or "").strip()
                    or str(existing_rel["notes"] or "").startswith(MISSING_REVERSE_PREFIX)
                ) and note_combined:
                    updates.append("notes = ?")
                    params.append(note_combined)
                if abs(cur_rtas - 3.5) < 0.01 and abs(inter_rtas - 3.5) >= 0.05:
                    updates.append("rtas_score = ?")
                    params.append(inter_rtas)
                params.append(int(existing_rel["id"]))
                conn.execute(
                    f"UPDATE relationships SET {', '.join(updates)} WHERE id = ?",
                    params,
                )
                relationships_updated += 1
            else:
                eff_valid_vol = max(
                    volume_number,
                    int((chars_by_id.get(src_id) or {}).get("first_seen_vol") or 1),
                    int((chars_by_id.get(tgt_id) or {}).get("first_seen_vol") or 1),
                )
                sanitized_new_pair = sanitize_pronoun_direction(
                    (inter.suggested_pair_vi or "").strip(),
                    raw_self=inter.self_pronoun_raw or "",
                    raw_address=inter.address_raw or "",
                    note_or_reason=note_combined,
                )
                conn.execute(
                    """
                    INSERT INTO relationships (
                        series_id, source_char_id, target_char_id, valid_from_vol,
                        pair_pronoun, rtas_score, notes, evidence_quote,
                        needs_review, is_locked, last_updated_vol
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
                    """,
                    (
                        series_id,
                        src_id,
                        tgt_id,
                        eff_valid_vol,
                        sanitized_new_pair,
                        inter_rtas,
                        note_combined,
                        inter.evidence_quote,
                        volume_number,
                    ),
                )
                relationships_added += 1

        # Automatic Symmetry Check (resolved for current volume milestone):
        all_series_rels = resolve_relationships_for_volume(conn, series_id, volume_number)
        existing_pair_set = {
            (int(r["source_char_id"]), int(r["target_char_id"])) for r in all_series_rels
        }
        missing_reverse_created = 0

        for rel in all_series_rels:
            a = int(rel["source_char_id"])
            b = int(rel["target_char_id"])
            if a == b:
                continue
            if a in actual_char_ids and b in actual_char_ids and (b, a) not in existing_pair_set:
                src_name = chars_by_id[a]["display_name"] if a in chars_by_id else str(a)
                tgt_name = chars_by_id[b]["display_name"] if b in chars_by_id else str(b)
                warning_note = (
                    f"{MISSING_REVERSE_PREFIX} Đã có chiều {src_name} → {tgt_name} "
                    f"({rel['pair_pronoun'] or 'chưa chốt'}), cần duyệt chiều ngược {tgt_name} → {src_name}."
                )
                eff_rev_vol = max(
                    volume_number,
                    int((chars_by_id.get(a) or {}).get("first_seen_vol") or 1),
                    int((chars_by_id.get(b) or {}).get("first_seen_vol") or 1),
                )
                conn.execute(
                    """
                    INSERT INTO relationships (
                        series_id, source_char_id, target_char_id, valid_from_vol,
                        pair_pronoun, rtas_score, notes, evidence_quote,
                        needs_review, is_locked, last_updated_vol
                    )
                    VALUES (?, ?, ?, ?, '', ?, ?, ?, 1, 0, ?)
                    """,
                    (
                        series_id,
                        b,
                        a,
                        eff_rev_vol,
                        float(rel["rtas_score"] or 3.5),
                        warning_note,
                        str(rel["evidence_quote"] or ""),
                        volume_number,
                    ),
                )
                existing_pair_set.add((b, a))
                missing_reverse_created += 1

        # Build per-character relationship summary from DB (resolved for this volume) to enrich the REDUCE prompt
        all_rels_after_merge = resolve_relationships_for_volume(
            conn, series_id, volume_number
        )
        char_rel_scores: dict[int, list[float]] = defaultdict(list)
        char_out_pairs: dict[int, list[str]] = defaultdict(list)
        for rel_r in all_rels_after_merge:
            s_id = int(rel_r["source_char_id"])
            t_id = int(rel_r["target_char_id"])
            sc = _clamp_rtas(rel_r["rtas_score"], 3.5)
            char_rel_scores[s_id].append(sc)
            char_rel_scores[t_id].append(sc)
            pp = str(rel_r["pair_pronoun"] or "").strip()
            if pp and not _contains_non_vietnamese_script(pp):
                char_out_pairs[s_id].append(pp)

        # Prepare compact input for ALL ACTUAL characters in the single AI REDUCE call
        actual_char_lines: list[str] = []
        for cid in sorted(actual_char_ids):
            if cid not in chars_by_id:
                continue
            c_info = chars_by_id[cid]
            notes_sample = "; ".join(char_map_notes.get(cid, [])[:2])
            hints_sample = ", ".join(sorted(set(char_arch_hints.get(cid, []))))
            scores_list = char_rel_scores.get(cid, [])
            pairs_list = char_out_pairs.get(cid, [])
            extra_parts: list[str] = []
            if hints_sample:
                extra_parts.append(f"Gợi ý: {hints_sample}")
            if scores_list:
                avg_c = sum(scores_list) / len(scores_list)
                extra_parts.append(f"TB quan hệ: {avg_c:.2f}")
            if pairs_list:
                uniq_pairs = list(dict.fromkeys(pairs_list))[:3]
                extra_parts.append(f"Xưng hô: {' / '.join(uniq_pairs)}")
            if notes_sample:
                extra_parts.append(f"Ghi chú: {notes_sample}")
            extra = (" | " + " | ".join(extra_parts)) if extra_parts else ""
            actual_char_lines.append(
                f"- {c_info['canonical_name']} ({c_info['display_name']}){extra}"
            )

        active_rel_lines: list[str] = []
        for src_id, tgt_id in sorted(active_pairs_in_vol):
            if src_id in chars_by_id and tgt_id in chars_by_id:
                samples = pair_rtas_samples.get((src_id, tgt_id), [3.5])
                avg_s = sum(samples) / len(samples)
                active_rel_lines.append(
                    f"- {chars_by_id[src_id]['canonical_name']} ({chars_by_id[src_id]['display_name']}) -> "
                    f"{chars_by_id[tgt_id]['canonical_name']} ({chars_by_id[tgt_id]['display_name']}) [MAP RTAS≈{avg_s:.1f}]"
                )

    # Step C: Single compact AI request for volume_summary, character_profiles, relationship_scores, sub_arc_state
    ai_used_slot: str | None = None
    volume_summary = ""
    rtas_current_avg = float(vol_row["rtas_baseline"] or 3.0)
    rtas_drift = ""
    sub_arc_updated = 0
    profiles_updated = 0
    rel_scores_updated = 0
    relationships_repaired = 0

    def _resolve_char_id_fuzzy(raw_label: str) -> int | None:
        raw_clean = (raw_label or "").strip()
        nk = _norm_key(raw_clean)
        if not nk:
            return None

        # 1. Exact NFKC lookup across canonical_name, display_name, ai_display_name, aliases_json
        cid = name_to_char_id.get(nk)
        if cid is not None:
            return cid

        # 2. Extract parenthetical segments like "위드 (Weed)" or "Lee Hyun (이현)"
        sub_tokens: list[str] = [nk]
        if "(" in raw_clean or ")" in raw_clean:
            for part in re.split(r"[()（）]", raw_clean):
                pk = _norm_key(part)
                if pk and pk not in sub_tokens:
                    sub_tokens.append(pk)
                    hit = name_to_char_id.get(pk)
                    if hit is not None:
                        return hit

        # 3. Substring / alias NFKC scan across canonical_name, display_name, ai_display_name, and aliases_json
        for cand_id, c_info in chars_by_id.items():
            cand_keys = [
                _norm_key(c_info.get("canonical_name", "")),
                _norm_key(c_info.get("display_name", "")),
                _norm_key(c_info.get("ai_display_name", "")),
                *[_norm_key(a) for a in _load_existing_aliases(c_info.get("aliases_json"))],
            ]
            cand_keys = [ck for ck in cand_keys if ck]
            for tk in sub_tokens:
                if any(tk == ck for ck in cand_keys):
                    return cand_id
            for tk in sub_tokens:
                if len(tk) < 2:
                    continue
                if any(tk in ck or (len(ck) >= 2 and ck in tk) for ck in cand_keys):
                    return cand_id
        return None

    if not skip_ai_summary:
        reduce_prompt = (
            f"Bộ truyện: {series_title} — Tập {volume_number}: {vol_row['title']}\n"
            f"RTAS nền đầu tập: {vol_row['rtas_baseline']}\n\n"
            f"Nhân vật xuất hiện chính (ACTUAL — {len(actual_char_lines)} nhân vật, "
            f"hãy chấm đủ character_profiles với archetype, default_pair tiếng Việt và rtas_baseline phân hóa):\n"
            + ("\n".join(actual_char_lines) or "(Không có)")
            + "\n\nCác cặp tương tác hội thoại chính trong tập:\n"
            + ("\n".join(active_rel_lines[:150]) or "(Không có)")
            + "\n\nDiễn biến chính theo từng chương:\n"
            + "\n".join(chapter_events_for_ai)
        )
        reduce_system = f"{_REDUCE_SYSTEM_PROMPT}\n\n{_build_scoring_rubric(translation_mode)}"

        if pool is not None:
            resp = pool.generate_content(
                reduce_prompt,
                system_instruction=reduce_system,
                temperature=0.3,
                response_mime_type="application/json",
                response_schema=VolumeReduceSchema,
                task_type="continuity_reduce",
                models=[model_override] if model_override and model_override.strip() else None,
                thinking_level=thinking_level,
            )
        else:
            resp = ai_router.generate_content(
                reduce_prompt,
                system_instruction=reduce_system,
                temperature=0.3,
                response_mime_type="application/json",
                response_schema=VolumeReduceSchema,
                task_type="continuity_reduce",
                models=[model_override] if model_override and model_override.strip() else None,
                thinking_level=thinking_level,
                db_path=db_path,
            )
        ai_used_slot = resp.slot_id
        raw_reduce = _parse_json_object(resp.text)
        reduce_obj = VolumeReduceSchema.model_validate(raw_reduce)
        volume_summary = reduce_obj.volume_summary.strip()
        rtas_current_avg = _clamp_rtas(reduce_obj.rtas_current_avg, 3.5)
        rtas_drift = reduce_obj.rtas_drift.strip()

        with db_session(db_path) as conn:
            conn.execute(
                """
                UPDATE volumes
                SET volume_summary = ?,
                    rtas_current_avg = ?,
                    rtas_drift = ?,
                    status = 'continuity_done'
                WHERE id = ?
                """,
                (volume_summary, rtas_current_avg, rtas_drift, volume_id),
            )
            for item in reduce_obj.sub_arc_states:
                cid = _resolve_char_id_fuzzy(item.character_name)
                if cid is not None:
                    conn.execute(
                        """
                        INSERT INTO volume_character_states (
                            volume_id, character_id, appearance, subarc, current_state, notes
                        )
                        VALUES (?, ?, 'ACTUAL', ?, ?, ?)
                        ON CONFLICT(volume_id, character_id) DO UPDATE SET
                            subarc = excluded.subarc,
                            current_state = excluded.current_state,
                            notes = excluded.notes
                        """,
                        (
                            volume_id,
                            cid,
                            item.subarc.strip(),
                            item.current_state.strip(),
                            item.notes.strip(),
                        ),
                    )
                    sub_arc_updated += 1

            # Apply REDUCE character_profiles (protect user-edited non-default values!)
            for prof in reduce_obj.character_profiles:
                cid = _resolve_char_id_fuzzy(prof.canonical_name)
                if cid is None or cid not in chars_by_id:
                    continue
                cur_row = conn.execute(
                    "SELECT archetype, default_pair, rtas_baseline FROM characters WHERE id = ?",
                    (cid,),
                ).fetchone()
                if cur_row is None:
                    continue
                c_updates: list[str] = []
                c_params: list[Any] = []
                new_arch = _normalize_archetype(prof.archetype, translation_mode)
                cur_arch = str(cur_row["archetype"] or "NORMAL").strip().upper()
                if cur_arch == "NORMAL" and new_arch != "NORMAL":
                    c_updates.append("archetype = ?")
                    c_params.append(new_arch)
                new_pair = (prof.default_pair or "").strip()
                cur_pair = str(cur_row["default_pair"] or "").strip()
                if (
                    new_pair
                    and not _contains_non_vietnamese_script(new_pair)
                    and cur_pair in ("", "Tôi-Cậu")
                    and new_pair != cur_pair
                ):
                    c_updates.append("default_pair = ?")
                    c_params.append(new_pair)
                new_base = _clamp_rtas(prof.rtas_baseline, 3.5)
                cur_base = float(cur_row["rtas_baseline"] or 3.5)
                if abs(cur_base - 3.5) < 0.01 and abs(new_base - 3.5) >= 0.05:
                    c_updates.append("rtas_baseline = ?")
                    c_params.append(new_base)
                if c_updates:
                    c_params.append(cid)
                    conn.execute(
                        f"UPDATE characters SET {', '.join(c_updates)} WHERE id = ?",
                        c_params,
                    )
                    profiles_updated += 1

            # Apply REDUCE relationship_scores (STRICTLY protect is_locked = 1 and earlier milestones; emit proposal on >= 1.0 RTAS shift!)
            for rs in reduce_obj.relationship_scores:
                src_id = _resolve_char_id_fuzzy(rs.source)
                tgt_id = _resolve_char_id_fuzzy(rs.target)
                if src_id is None or tgt_id is None or src_id == tgt_id:
                    continue
                rel_row = _get_effective_relationship(
                    conn, series_id, src_id, tgt_id, volume_number
                )
                if rel_row is None:
                    continue
                new_score = _clamp_rtas(rs.rtas_score, 3.5)
                new_note = (rs.notes or "").strip()
                cur_score = float(rel_row["rtas_score"] or 3.5)
                is_locked_rel = int(rel_row["is_locked"]) == 1
                existing_valid_vol = int(rel_row["valid_from_vol"] or 1)

                if is_locked_rel or volume_number > existing_valid_vol:
                    existing_notes_hint = " ".join(
                        p
                        for p in (
                            str(rel_row["notes"] or ""),
                            str(rel_row["proposed_reason"] or ""),
                            new_note,
                        )
                        if p
                    )
                    rs_pair = sanitize_pronoun_direction(
                        (rs.pair_pronoun or "").strip(),
                        note_or_reason=existing_notes_hint,
                    )
                    valid_rs_pair = (
                        rs_pair if (rs_pair and not _contains_non_vietnamese_script(rs_pair)) else ""
                    )
                    cur_pair_str = str(rel_row["pair_pronoun"] or "").strip()
                    pair_changed = bool(
                        valid_rs_pair
                        and cur_pair_str
                        and _norm_pronoun_pair(valid_rs_pair) != _norm_pronoun_pair(cur_pair_str)
                    )
                    rtas_changed = abs(new_score - cur_score) >= 1.0
                    if pair_changed or rtas_changed:
                        existing_prop_pair = str(rel_row["proposed_pair"] or "").strip()
                        existing_prop_reason = str(rel_row["proposed_reason"] or "").strip()
                        conn.execute(
                            """
                            UPDATE relationships
                            SET proposed_pair = ?,
                                proposed_rtas = ?,
                                proposed_reason = ?,
                                proposed_vol = ?,
                                needs_review = 1
                            WHERE id = ?
                            """,
                            (
                                valid_rs_pair or existing_prop_pair or cur_pair_str,
                                new_score,
                                new_note or existing_prop_reason or f"Biến động quan hệ ở Tập {volume_number}",
                                volume_number,
                                int(rel_row["id"]),
                            ),
                        )
                    continue

                cur_note = str(rel_row["notes"] or "").strip()
                if new_note and (not cur_note or cur_note.startswith(MISSING_REVERSE_PREFIX)):
                    conn.execute(
                        "UPDATE relationships SET rtas_score = ?, notes = ? WHERE id = ?",
                        (new_score, new_note, int(rel_row["id"])),
                    )
                else:
                    conn.execute(
                        "UPDATE relationships SET rtas_score = ? WHERE id = ?",
                        (new_score, int(rel_row["id"])),
                    )
                rel_scores_updated += 1

        # Step D: Post-processing Vietnamese sanitizer for unlocked relationships
        # (fixes Hangul/Kana/Hanzi leaks including ones from cached MAP summary_json)
        relationships_repaired = _repair_non_vietnamese_relationships(
            series_id,
            model_override=model_override,
            thinking_level=thinking_level,
            pool=pool,
            db_path=db_path,
        )

        # Step E: Deterministic fallback derivation for ACTUAL characters still stuck at default
        # (uses actual relationships in DB if AI skipped a character in character_profiles)
        with db_session(db_path) as conn:
            fresh_rels = conn.execute(
                """
                SELECT source_char_id, target_char_id, pair_pronoun, rtas_score
                FROM relationships
                WHERE series_id = ?
                """,
                (series_id,),
            ).fetchall()
            fb_scores: dict[int, list[float]] = defaultdict(list)
            fb_pairs: dict[int, list[str]] = defaultdict(list)
            for rr in fresh_rels:
                sid = int(rr["source_char_id"])
                tid = int(rr["target_char_id"])
                sc = _clamp_rtas(rr["rtas_score"], 3.5)
                fb_scores[sid].append(sc)
                fb_scores[tid].append(sc)
                pp = str(rr["pair_pronoun"] or "").strip()
                if pp and pp != "Tôi-Cậu" and not _contains_non_vietnamese_script(pp):
                    fb_pairs[sid].append(pp)

            for cid in sorted(actual_char_ids):
                cur_row = conn.execute(
                    "SELECT default_pair, rtas_baseline FROM characters WHERE id = ?",
                    (cid,),
                ).fetchone()
                if cur_row is None:
                    continue
                fb_updates: list[str] = []
                fb_params: list[Any] = []
                cur_pair = str(cur_row["default_pair"] or "").strip()
                cur_base = float(cur_row["rtas_baseline"] or 3.5)

                if cur_pair in ("", "Tôi-Cậu") and fb_pairs.get(cid):
                    candidates = fb_pairs[cid]
                    best_pair = max(dict.fromkeys(candidates), key=candidates.count)
                    fb_updates.append("default_pair = ?")
                    fb_params.append(best_pair)

                if abs(cur_base - 3.5) < 0.01 and fb_scores.get(cid):
                    scores_for_char = fb_scores[cid]
                    non_default = [s for s in scores_for_char if abs(s - 3.5) >= 0.05]
                    pool_scores = non_default or scores_for_char
                    avg_sc = round(sum(pool_scores) / len(pool_scores), 2)
                    if abs(avg_sc - 3.5) >= 0.05:
                        fb_updates.append("rtas_baseline = ?")
                        fb_params.append(avg_sc)

                if fb_updates:
                    fb_params.append(cid)
                    conn.execute(
                        f"UPDATE characters SET {', '.join(fb_updates)} WHERE id = ?",
                        fb_params,
                    )
                    profiles_updated += 1
    else:
        with db_session(db_path) as conn:
            conn.execute(
                "UPDATE volumes SET status = 'continuity_done' WHERE id = ?",
                (volume_id,),
            )

    if progress_cb:
        progress_cb(
            2,
            2,
            f"Hoàn tất tổng hợp: {len(actual_char_ids)} nhân vật, {relationships_added} quan hệ mới, "
            f"chuẩn hóa {relationships_repaired} cặp ngoại ngữ, bảo toàn {locked_preserved} cặp đã khóa.",
        )

    return {
        "volume_id": volume_id,
        "series_id": series_id,
        "chapters_reduced": len(chapter_rows),
        "actual_characters": len(actual_char_ids),
        "mentioned_characters": len(mentioned_char_ids - actual_char_ids),
        "relationships_added": relationships_added,
        "relationships_updated": relationships_updated,
        "locked_preserved": locked_preserved,
        "missing_reverse_created": missing_reverse_created,
        "sub_arc_updated": sub_arc_updated,
        "profiles_updated": profiles_updated,
        "rel_scores_updated": rel_scores_updated,
        "relationships_repaired": relationships_repaired,
        "volume_summary": volume_summary,
        "rtas_current_avg": rtas_current_avg,
        "rtas_drift": rtas_drift,
        "used_slot": ai_used_slot,
    }


def _repair_non_vietnamese_relationships(
    series_id: int,
    rel_ids: list[int] | None = None,
    *,
    model_override: str | None = None,
    thinking_level: str | None = None,
    pool: GeminiPool | None = None,
    db_path: Path | str | None = None,
) -> int:
    """Detect Hangul/Kana/Hanzi in unlocked relationships (pair_pronoun or notes outside [Raw: ...]) and batch-repair to Vietnamese."""

    with db_session(db_path) as conn:
        if rel_ids is not None:
            if not rel_ids:
                return 0
            placeholders = ",".join("?" for _ in rel_ids)
            rows = conn.execute(
                f"""
                SELECT r.id, r.pair_pronoun, r.notes, r.evidence_quote, r.is_locked,
                       sc.display_name AS source_name, tc.display_name AS target_name
                FROM relationships r
                JOIN characters sc ON sc.id = r.source_char_id
                JOIN characters tc ON tc.id = r.target_char_id
                WHERE r.series_id = ? AND r.is_locked = 0 AND r.id IN ({placeholders})
                ORDER BY r.id ASC
                """,
                [series_id, *rel_ids],
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT r.id, r.pair_pronoun, r.notes, r.evidence_quote, r.is_locked,
                       sc.display_name AS source_name, tc.display_name AS target_name
                FROM relationships r
                JOIN characters sc ON sc.id = r.source_char_id
                JOIN characters tc ON tc.id = r.target_char_id
                WHERE r.series_id = ? AND r.is_locked = 0
                ORDER BY r.id ASC
                """,
                (series_id,),
            ).fetchall()

    dirty_items: list[dict[str, Any]] = []
    meta_by_id: dict[int, dict[str, Any]] = {}
    for r in rows:
        rid = int(r["id"])
        pair_val = str(r["pair_pronoun"] or "").strip()
        notes_val = str(r["notes"] or "").strip()
        note_body, raw_suffix = _split_raw_suffix(notes_val)
        pair_bad = _contains_non_vietnamese_script(pair_val)
        note_bad = _contains_non_vietnamese_script(note_body)
        if not (pair_bad or note_bad):
            continue
        meta_by_id[rid] = {
            "pair_bad": pair_bad,
            "note_bad": note_bad,
            "raw_suffix": raw_suffix,
        }
        dirty_items.append(
            {
                "rel_id": rid,
                "speaker": str(r["source_name"] or ""),
                "listener": str(r["target_name"] or ""),
                "pair_pronoun": pair_val,
                "notes": note_body,
                "raw_hint": raw_suffix,
                "evidence_quote": str(r["evidence_quote"] or "")[:200],
            }
        )

    if not dirty_items:
        return 0

    repaired_count = 0
    chunk_size = 50
    for start in range(0, len(dirty_items), chunk_size):
        batch = dirty_items[start : start + chunk_size]
        prompt = (
            "Hãy chuẩn hóa toàn bộ danh sách quan hệ sau sang 100% tiếng Việt "
            "(trả về đúng JSON schema `items` với đầy đủ `rel_id`):\n\n"
            + json.dumps(batch, ensure_ascii=False, indent=2)
        )
        try:
            if pool is not None:
                resp = pool.generate_content(
                    prompt,
                    system_instruction=_REPAIR_VI_SYSTEM_PROMPT,
                    temperature=0.2,
                    response_mime_type="application/json",
                    response_schema=RepairRelationshipsSchema,
                    task_type="continuity_repair",
                    models=[model_override] if model_override and model_override.strip() else None,
                    thinking_level=thinking_level,
                )
            else:
                resp = ai_router.generate_content(
                    prompt,
                    system_instruction=_REPAIR_VI_SYSTEM_PROMPT,
                    temperature=0.2,
                    response_mime_type="application/json",
                    response_schema=RepairRelationshipsSchema,
                    task_type="continuity_repair",
                    models=[model_override] if model_override and model_override.strip() else None,
                    thinking_level=thinking_level,
                    db_path=db_path,
                )
            parsed = RepairRelationshipsSchema.model_validate(_parse_json_object(resp.text))
        except Exception as exc:
            logger.warning("Vietnamese post-repair skipped for batch due to error: %s", exc)
            continue

        with db_session(db_path) as conn:
            for item in parsed.items:
                meta = meta_by_id.get(int(item.rel_id))
                if meta is None:
                    continue
                updates: list[str] = []
                params: list[Any] = []
                if meta["pair_bad"]:
                    clean_pair = (item.pair_pronoun_vi or "").strip()
                    if clean_pair and not _contains_non_vietnamese_script(clean_pair):
                        updates.append("pair_pronoun = ?")
                        params.append(clean_pair)
                if meta["note_bad"]:
                    clean_body, _ = _split_raw_suffix(item.notes_vi or "")
                    if clean_body and not _contains_non_vietnamese_script(clean_body):
                        final_note = (
                            f"{clean_body} {meta['raw_suffix']}".strip()
                            if meta["raw_suffix"]
                            else clean_body
                        )
                        updates.append("notes = ?")
                        params.append(final_note)
                if updates:
                    params.extend([int(item.rel_id), series_id])
                    cur = conn.execute(
                        f"UPDATE relationships SET {', '.join(updates)} "
                        f"WHERE id = ? AND series_id = ? AND is_locked = 0",
                        params,
                    )
                    if cur.rowcount > 0:
                        repaired_count += 1

    return repaired_count


def sync_characters_from_glossary(
    series_id: int,
    *,
    db_path: Path | str | None = None,
) -> dict[str, int]:
    """Bulk update characters.display_name from approved glossary_terms.vi_term while preserving ai_display_name."""
    with db_session(db_path) as conn:
        if conn.execute("SELECT id FROM series WHERE id = ?", (series_id,)).fetchone() is None:
            raise LookupError("Không tìm thấy bộ truyện.")

        glossary_rows = conn.execute(
            """
            SELECT source_term, vi_term
            FROM glossary_terms
            WHERE series_id = ? AND status = 'approved' AND TRIM(vi_term) != ''
            ORDER BY total_freq DESC
            """,
            (series_id,),
        ).fetchall()
        vi_by_key: dict[str, str] = {}
        for g in glossary_rows:
            nk = _norm_key(str(g["source_term"] or ""))
            if nk and nk not in vi_by_key:
                vi_by_key[nk] = str(g["vi_term"]).strip()

        chars = conn.execute(
            "SELECT id, canonical_name, display_name, ai_display_name FROM characters WHERE series_id = ?",
            (series_id,),
        ).fetchall()

        updated = 0
        for c in chars:
            nk = _norm_key(str(c["canonical_name"] or ""))
            new_vi = vi_by_key.get(nk)
            if not new_vi:
                continue
            ai_name = str(c["ai_display_name"] or "").strip() or str(c["display_name"] or "")
            if str(c["display_name"] or "") != new_vi or not str(c["ai_display_name"] or "").strip():
                conn.execute(
                    "UPDATE characters SET display_name = ?, ai_display_name = ? WHERE id = ?",
                    (new_vi, ai_name, int(c["id"])),
                )
                if str(c["display_name"] or "") != new_vi:
                    updated += 1

    return {"updated": updated, "total_characters": len(chars)}


# ---------- 3. DETERMINISTIC XML BUILDER ----------

def render_continuity_xml(
    volume_id: int, db_path: Path | str | None = None
) -> tuple[str, str]:
    """Deterministically build vol{N}_continuity_pack.xml strictly from SQLite via ElementTree.

    Returns (filename, xml_string).
    """
    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.*, s.title AS series_title, s.source_lang
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        series_id = int(vol_row["series_id"])
        vol_num = int(vol_row["volume_number"])
        source_lang = str(vol_row["source_lang"])

        last_ch_row = conn.execute(
            "SELECT COALESCE(MAX(chapter_index), 0) AS last_ch FROM chapters WHERE volume_id = ?",
            (volume_id,),
        ).fetchone()
        last_chapter = int(last_ch_row["last_ch"])

        # Roster & Sub-Arc for this volume (join series characters with volume_character_states)
        char_rows = conn.execute(
            """
            SELECT c.*,
                   COALESCE(vcs.appearance, 'MENTIONED') AS appearance,
                   COALESCE(vcs.subarc, '') AS subarc,
                   COALESCE(vcs.current_state, '') AS current_state,
                   COALESCE(vcs.notes, '') AS state_notes,
                   CASE WHEN vcs.volume_id IS NOT NULL THEN 1 ELSE 0 END AS in_volume
            FROM characters c
            LEFT JOIN volume_character_states vcs
                ON vcs.character_id = c.id AND vcs.volume_id = ?
            WHERE c.series_id = ?
            ORDER BY
                CASE WHEN vcs.appearance = 'ACTUAL' THEN 0
                     WHEN vcs.appearance = 'MENTIONED' THEN 1
                     ELSE 2 END,
                c.id ASC
            """,
            (volume_id, series_id),
        ).fetchall()

        # Relationships resolved for this volume milestone (valid_from_vol <= vol_num)
        rel_rows = resolve_relationships_for_volume(conn, series_id, vol_num)

        # ONLY approved glossary terms that appear in THIS volume (via volume_glossary_freq)
        glossary_rows = conn.execute(
            """
            SELECT g.source_term, g.vi_term, g.reading, g.han_viet, g.term_type, vgf.freq
            FROM glossary_terms g
            JOIN volume_glossary_freq vgf ON vgf.term_id = g.id
            WHERE g.series_id = ?
              AND vgf.volume_id = ?
              AND g.status = 'approved'
              AND TRIM(g.vi_term) != ''
            ORDER BY vgf.freq DESC, g.id ASC
            """,
            (series_id, volume_id),
        ).fetchall()

    root = ET.Element("CONTINUITY_DATA_PACK", {"version": "1.0"})

    # 1. META
    meta_el = ET.SubElement(root, "META")
    ET.SubElement(meta_el, "SERIES").text = str(vol_row["series_title"])
    ET.SubElement(meta_el, "VOLUME_END").text = str(vol_num)
    ET.SubElement(meta_el, "LAST_CHAPTER").text = str(last_chapter)

    # 2. SUB_ARC_STATE
    subarc_el = ET.SubElement(root, "SUB_ARC_STATE")
    for c in char_rows:
        if c["subarc"] or c["current_state"] or c["state_notes"]:
            ET.SubElement(
                subarc_el,
                "CHAR",
                {
                    "name": str(c["display_name"]),
                    "subarc": str(c["subarc"]),
                    "current_state": str(c["current_state"]),
                    "notes": str(c["state_notes"]),
                },
            )

    # 3. ROSTER
    roster_el = ET.SubElement(root, "ROSTER")
    for c in char_rows:
        aliases_list = _load_existing_aliases(c["aliases_json"])
        ET.SubElement(
            roster_el,
            "CHAR",
            {
                "name": str(c["canonical_name"]),
                "romaji": str(c["display_name"]),
                "aliases": "|".join(aliases_list),
                "archetype": str(c["archetype"] or "NORMAL"),
                "pair": str(c["default_pair"] or "Tôi-Cậu"),
                "rtas_baseline": f"{float(c['rtas_baseline'] or 3.5):.1f}",
                "appearance": str(c["appearance"]),
            },
        )

    # 4. RELATIONSHIPS
    rels_el = ET.SubElement(root, "RELATIONSHIPS")
    for r in rel_rows:
        if not (r["pair_pronoun"] or "").strip():
            continue
        pair_attrs: dict[str, str] = {
            "source": str(r["source_name"]),
            "target": str(r["target_name"]),
            "rtas": f"{float(r['rtas_score'] or 3.5):.1f}",
            "pair": str(r["pair_pronoun"]),
        }
        r_keys = r.keys() if hasattr(r, "keys") else ()
        narr = str(r["narrative_pronoun"] or "").strip() if "narrative_pronoun" in r_keys else ""
        cond = str(r["condition_note"] or "").strip() if "condition_note" in r_keys else ""
        if narr:
            pair_attrs["narrative_pronoun"] = narr
        if cond:
            pair_attrs["condition"] = cond
        pair_attrs["notes"] = str(r["notes"] or "")
        ET.SubElement(rels_el, "PAIR", pair_attrs)

    # 5. GLOSSARY (strictly approved terms present in this volume)
    from app.services.glossary_service import build_glossary_term_xml_attrs

    glossary_el = ET.SubElement(root, "GLOSSARY")
    for g in glossary_rows:
        ET.SubElement(glossary_el, "TERM", build_glossary_term_xml_attrs(source_lang, g))

    # 6. RTAS_ANALYTICS
    rtas_el = ET.SubElement(root, "RTAS_ANALYTICS")
    ET.SubElement(rtas_el, "BASELINE").text = f"{float(vol_row['rtas_baseline'] or 3.0):.1f}"
    ET.SubElement(rtas_el, "CURRENT_AVG").text = f"{float(vol_row['rtas_current_avg'] or 3.0):.1f}"
    ET.SubElement(rtas_el, "DRIFT").text = str(vol_row["rtas_drift"] or "")

    # 7. VOLUME_SUMMARY
    summary_el = ET.SubElement(root, "VOLUME_SUMMARY")
    summary_el.text = str(vol_row["volume_summary"] or "")

    ET.indent(root, space="  ")
    xml_text = ET.tostring(root, encoding="unicode")
    filename = f"vol{vol_num}_continuity_pack.xml"
    return filename, xml_text


# ---------- 4. ALIAS INDEXER (SHARED-SURNAME-SAFE) & RELEVANT CONTEXT ----------

def _build_unambiguous_alias_index(
    characters: list[dict[str, Any]],
) -> tuple[dict[int, list[str]], list[str]]:
    """Build per-character search aliases while EXCLUDING any split name part shared by >= 2 characters.

    Fixes shared surname false positives (e.g., 'Greyrat' / 'グレイラット').
    Returns (char_id -> unambiguous_aliases, sorted_ignored_shared_parts).
    """
    raw_candidates_per_char: dict[int, set[str]] = {}
    owner_counts: dict[str, set[int]] = defaultdict(set)
    norm_to_original: dict[str, str] = {}

    for c in characters:
        cid = int(c["id"])
        full_names = [
            str(c.get("canonical_name") or "").strip(),
            str(c.get("display_name") or "").strip(),
            *_load_existing_aliases(c.get("aliases_json")),
        ]
        cands: set[str] = set()
        for name in full_names:
            if not name:
                continue
            cands.add(name)
            # Split by middle dot (・) or whitespace to auto-generate component aliases
            parts = [p.strip() for p in _NAME_PART_SPLIT_RE.split(name) if p.strip()]
            for part in parts:
                # Avoid tiny 1-char fragments from splits
                if len(part) >= 2:
                    cands.add(part)

        raw_candidates_per_char[cid] = cands
        for cand in cands:
            nk = _norm_key(cand)
            if not nk:
                continue
            owner_counts[nk].add(cid)
            norm_to_original.setdefault(nk, cand)

    # Identify all shared components owned by >= 2 distinct characters (e.g., family names)
    shared_norms = {nk for nk, owners in owner_counts.items() if len(owners) >= 2}
    ignored_shared = sorted(norm_to_original[nk] for nk in shared_norms)

    clean_index: dict[int, list[str]] = {}
    for cid, cands in raw_candidates_per_char.items():
        filtered = [
            cand
            for cand in cands
            if _norm_key(cand) not in shared_norms and len(cand.strip()) >= 2
        ]
        # Sort longest first for clean matching
        filtered.sort(key=lambda s: (-len(s), s))
        clean_index[cid] = filtered

    return clean_index, ignored_shared


def _alias_matches_text(alias: str, text_nfkc: str, text_lower: str) -> bool:
    alias_nfkc = unicodedata.normalize("NFKC", alias).strip()
    if not alias_nfkc:
        return False
    if _ASCII_WORD_RE.match(alias_nfkc):
        # Word-boundary match for Latin/Romaji names (case-insensitive)
        pattern = r"(?<![A-Za-z0-9])" + re.escape(alias_nfkc.lower()) + r"(?![A-Za-z0-9])"
        return re.search(pattern, text_lower) is not None
    return alias_nfkc in text_nfkc


def build_relevant_context(
    volume_id: int,
    chapter_text: str,
    *,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Filter Continuity Pack to ONLY characters, relationships, sub-arcs, and approved glossary relevant to `chapter_text`.

    Automatically ignores split name parts shared across >= 2 characters (e.g. 'Greyrat' / 'グレイラット').
    """
    text_nfkc = unicodedata.normalize("NFKC", chapter_text or "")
    text_no_furigana = strip_furigana_brackets(text_nfkc)
    text_cf = text_nfkc.casefold()
    text_no_furigana_cf = text_no_furigana.casefold()

    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT v.id, v.series_id, v.volume_number, s.source_lang
            FROM volumes v
            JOIN series s ON s.id = v.series_id
            WHERE v.id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")
        series_id = int(vol_row["series_id"])
        vol_num = int(vol_row["volume_number"] or 1)
        source_lang = str(vol_row["source_lang"] or "ja").lower()

        char_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT c.*,
                       COALESCE(vcs.appearance, 'MENTIONED') AS appearance,
                       COALESCE(vcs.subarc, '') AS subarc,
                       COALESCE(vcs.current_state, '') AS current_state,
                       COALESCE(vcs.notes, '') AS state_notes
                FROM characters c
                LEFT JOIN volume_character_states vcs
                    ON vcs.character_id = c.id AND vcs.volume_id = ?
                WHERE c.series_id = ?
                ORDER BY c.id ASC
                """,
                (volume_id, series_id),
            ).fetchall()
        ]

        rel_rows = [
            dict(r)
            for r in resolve_relationships_for_volume(conn, series_id, vol_num)
        ]

        glossary_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT id, source_term, normalized_key, vi_term, reading, han_viet, term_type
                FROM glossary_terms
                WHERE series_id = ? AND status = 'approved' AND TRIM(vi_term) != ''
                ORDER BY LENGTH(source_term) DESC, total_freq DESC
                """,
                (series_id,),
            ).fetchall()
        ]

    alias_index, ignored_shared_parts = _build_unambiguous_alias_index(char_rows)

    matched_chars: list[dict[str, Any]] = []
    matched_char_ids: set[int] = set()

    for c in char_rows:
        cid = int(c["id"])
        hits = [
            alias
            for alias in alias_index.get(cid, [])
            if _alias_matches_text(alias, text_nfkc, text_cf)
            or _alias_matches_text(alias, text_no_furigana, text_no_furigana_cf)
        ]
        if hits:
            matched_char_ids.add(cid)
            matched_chars.append(
                {
                    "id": cid,
                    "canonical_name": c["canonical_name"],
                    "display_name": c["display_name"],
                    "archetype": c["archetype"],
                    "default_pair": c["default_pair"],
                    "appearance": c["appearance"],
                    "subarc": c["subarc"],
                    "current_state": c["current_state"],
                    "state_notes": c["state_notes"],
                    "matched_aliases": hits,
                }
            )

    matched_rels = [
        {
            "id": int(r["id"]),
            "source_char_id": int(r["source_char_id"]),
            "target_char_id": int(r["target_char_id"]),
            "source_name": r["source_name"],
            "target_name": r["target_name"],
            "pair_pronoun": r["pair_pronoun"],
            "narrative_pronoun": str(r.get("narrative_pronoun") or ""),
            "condition_note": str(r.get("condition_note") or ""),
            "rtas_score": float(r["rtas_score"] or 3.5),
            "notes": r["notes"] or "",
            "is_locked": bool(r["is_locked"]),
        }
        for r in rel_rows
        if int(r["source_char_id"]) in matched_char_ids
        and int(r["target_char_id"]) in matched_char_ids
        and (r["pair_pronoun"] or "").strip()
    ]

    text_nospace_cf = strip_horizontal_spaces(text_no_furigana_cf) if source_lang == "ko" else None
    raw_matched_terms = [
        {
            "id": int(g["id"]),
            "source_term": g["source_term"],
            "normalized_key": g.get("normalized_key") or "",
            "vi_term": g["vi_term"],
            "reading": g["reading"] or "",
            "han_viet": g["han_viet"] or "",
            "term_type": g["term_type"] or "Concept",
        }
        for g in glossary_rows
        if glossary_term_matches_text(
            g["source_term"],
            text_nfkc,
            source_lang,
            normalized_key=g.get("normalized_key") or "",
            text_casefold=text_cf,
            text_no_furigana_casefold=text_no_furigana_cf,
            text_nospace_casefold=text_nospace_cf,
        )
    ]
    matched_terms = _filter_maximal_span_glossary(
        raw_matched_terms, text_no_furigana_cf, source_lang
    )

    return {
        "volume_id": volume_id,
        "matched_characters": matched_chars,
        "matched_relationships": matched_rels,
        "matched_glossary": matched_terms,
        "ignored_shared_parts": ignored_shared_parts,
    }


def _find_term_spans_in_text(
    source_term: str,
    text_cf: str,
    source_lang: str,
    *,
    nospace_text: str | None = None,
    nospace_to_orig: list[int] | None = None,
) -> list[tuple[int, int]]:
    """Return all character spans [start, end) where source_term matches inside text_cf."""
    term_nfkc = unicodedata.normalize("NFKC", source_term or "").strip()
    if not term_nfkc or not text_cf:
        return []
    term_cf = term_nfkc.casefold()
    spans: list[tuple[int, int]] = []

    if source_lang == "en":
        pat = re.compile(
            r"(?<![A-Za-z0-9])" + re.escape(term_cf) + r"(?![A-Za-z0-9])"
        )
        for m in pat.finditer(text_cf):
            if m.end() > m.start():
                spans.append((m.start(), m.end()))
        return spans

    # Direct casefold occurrences
    start = 0
    tlen = len(term_cf)
    while True:
        pos = text_cf.find(term_cf, start)
        if pos == -1:
            break
        spans.append((pos, pos + tlen))
        start = pos + 1

    # Korean space-collapsed occurrences mapped back to text_cf coordinates
    if source_lang == "ko" and nospace_text is not None and nospace_to_orig is not None:
        term_ns = strip_horizontal_spaces(term_cf)
        if term_ns and len(term_ns) >= 2:
            ns_len = len(term_ns)
            pos = 0
            existing = set(spans)
            while True:
                hit = nospace_text.find(term_ns, pos)
                if hit == -1:
                    break
                orig_s = nospace_to_orig[hit]
                orig_e = nospace_to_orig[hit + ns_len - 1] + 1
                if (orig_s, orig_e) not in existing:
                    spans.append((orig_s, orig_e))
                    existing.add((orig_s, orig_e))
                pos = hit + 1

    return spans


def _filter_maximal_span_glossary(
    candidates: list[dict[str, Any]],
    text_cf: str,
    source_lang: str,
) -> list[dict[str, Any]]:
    """Maximal-Match Span Covering: drop a shorter term iff EVERY occurrence is strictly covered by longer kept terms."""
    if len(candidates) <= 1 or not text_cf:
        return [
            {k: v for k, v in item.items() if k != "normalized_key"}
            for item in candidates
        ]

    nospace_text: str | None = None
    nospace_to_orig: list[int] | None = None
    if source_lang == "ko":
        ns_chars: list[str] = []
        ns_map: list[int] = []
        for idx, ch in enumerate(text_cf):
            if ch in (" ", "\t", "\u3000"):
                continue
            ns_chars.append(ch)
            ns_map.append(idx)
        nospace_text = "".join(ns_chars)
        nospace_to_orig = ns_map

    # Sort longest effective term first so compound phrases claim spans before sub-components
    ordered = sorted(
        candidates,
        key=lambda g: (
            -len(unicodedata.normalize("NFKC", str(g["source_term"])).strip()),
            -len(str(g["source_term"])),
            int(g["id"]),
        ),
    )

    covered = bytearray(len(text_cf))
    kept: list[dict[str, Any]] = []

    for item in ordered:
        spans = _find_term_spans_in_text(
            str(item["source_term"]),
            text_cf,
            source_lang,
            nospace_text=nospace_text,
            nospace_to_orig=nospace_to_orig,
        )
        if not spans:
            # Conservative fallback: if matched via raw text variant not in text_cf, keep it
            kept.append({k: v for k, v in item.items() if k != "normalized_key"})
            continue

        # Keep if at least one occurrence has any uncovered character
        has_uncovered = any(
            any(covered[pos] == 0 for pos in range(s, min(e, len(covered))))
            for s, e in spans
            if e > s
        )
        if has_uncovered:
            kept.append({k: v for k, v in item.items() if k != "normalized_key"})
            for s, e in spans:
                clamped_e = min(e, len(covered))
                if clamped_e > s:
                    covered[s:clamped_e] = b"\x01" * (clamped_e - s)

    return kept


def get_continuity_status(
    volume_id: int, db_path: Path | str | None = None
) -> dict[str, Any]:
    """Return pipeline readiness & review queue counts for a volume."""
    with db_session(db_path) as conn:
        vol_row = conn.execute(
            """
            SELECT id, series_id, volume_number, title, volume_summary,
                   rtas_baseline, rtas_current_avg, rtas_drift, status
            FROM volumes
            WHERE id = ?
            """,
            (volume_id,),
        ).fetchone()
        if vol_row is None:
            raise LookupError("Không tìm thấy tập truyện.")

        series_id = int(vol_row["series_id"])
        ch_stats = conn.execute(
            """
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN summary_json IS NOT NULL AND TRIM(summary_json) != '' THEN 1 ELSE 0 END) AS summarized
            FROM chapters
            WHERE volume_id = ?
            """,
            (volume_id,),
        ).fetchone()
        char_count = int(
            conn.execute(
                "SELECT COUNT(*) AS c FROM characters WHERE series_id = ?",
                (series_id,),
            ).fetchone()["c"]
        )
        vol_num = int(vol_row["volume_number"] or 1)
        effective_rels = resolve_relationships_for_volume(conn, series_id, vol_num)
        rel_total = len(effective_rels)
        rel_needs_review = sum(1 for r in effective_rels if int(r["needs_review"] or 0) == 1)
        rel_locked = sum(1 for r in effective_rels if int(r["is_locked"] or 0) == 1)
        rel_missing_rev = sum(
            1
            for r in effective_rels
            if str(r["notes"] or "").startswith(MISSING_REVERSE_PREFIX)
        )

    return {
        "volume_id": volume_id,
        "series_id": series_id,
        "volume_number": vol_num,
        "status": str(vol_row["status"]),
        "total_chapters": int(ch_stats["total"] or 0),
        "summarized_chapters": int(ch_stats["summarized"] or 0),
        "characters_count": char_count,
        "relationships_total": rel_total,
        "relationships_needs_review": rel_needs_review,
        "relationships_locked": rel_locked,
        "relationships_missing_reverse": rel_missing_rev,
        "volume_summary": str(vol_row["volume_summary"] or ""),
        "rtas_baseline": float(vol_row["rtas_baseline"] or 3.0),
        "rtas_current_avg": float(vol_row["rtas_current_avg"] or 3.0),
        "rtas_drift": str(vol_row["rtas_drift"] or ""),
    }
