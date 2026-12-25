"""Korean NLP plugin using kiwipiepy (per-volume OOV learning, Eojeol compound phrases & Dice filtering)."""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from typing import Any

from kiwipiepy import Kiwi

from app.services.languages.base import (
    BaseLanguagePlugin,
    ExtractedTerm,
    normalize_term_key,
)

_KO_BRACKET_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"《([^《》\n]{1,45})》"),
    re.compile(r"【([^【】\n]{1,45})】"),
    re.compile(r"〈([^〈〉\n]{1,45})〉"),
    re.compile(r"『([^『』\n]{1,45})』"),
    re.compile(r"「([^「」\n]{1,45})」"),
    re.compile(r"\[([^\[\]\n]{1,45})\]"),
    re.compile(r"<([^<>\n]{1,45})>"),
]

# Author Hanja annotations in Korean novels: e.g. 해연(垓埏), 무인(武人), 도인(道人), 길드 해연(垓埏)
_KO_HANJA_ANNOTATION_RE = re.compile(
    r"([가-힣]{1,12})\s*[(\（]([\u4E00-\u9FFF\u3400-\u4DBF]{1,10})[)\）]"
)

# Trailing rank tags on Korean skill / item / title names: e.g. (S), (SS), (L), (E)
_KO_TRAILING_RANK_RE = re.compile(
    r"\s*[(\（]\s*(?:SSS|SS|EX|[SABCDEFL])\s*[)\）]\s*$"
)

# Multi-line system box header: e.g. "[내 새끼가 최고(L)" on line 1 before description
_KO_MULTILINE_BOX_HEADER_RE = re.compile(
    r"^\s*[\[〈《【『「<]\s*([^\[\]<>『』「」【】《》〈〉\n]{2,36}?)\s*[(\（]\s*(?:SSS|SS|EX|[SABCDEFL])\s*[)\）]"
)

# Rank-tagged skill/item/title phrase: e.g. "불굴의 육체(S)", "재생력(S)", "검은 요정의 이어링(A)",
# "가벼운 천 허리띠(B)", "정신력 업(E)", "마지막 보은(L)", "우리 애가 이렇게나 잘났다(SS)"
_KO_RANK_TAGGED_RE = re.compile(
    r"(?:^|[,，·/:\[\]<>『』「」【】《》〈〉“”\"'‘’–—\-\n])\s*"
    r"([가-힣A-Za-z0-9][가-힣A-Za-z0-9 ]{0,32}?[가-힣A-Za-z0-9])\s*"
    r"[(\（]\s*(?:SSS|SS|EX|[SABCDEFL])\s*[)\）]"
)

# System label followed by skill/title/item name: e.g. "양육자 부가 스킬 – 마지막 보답", "칭호: ..."
_KO_SYSTEM_LABEL_RE = re.compile(
    r"(?:부가\s*스킬|고유\s*스킬|패시브\s*스킬|액티브\s*스킬|스킬|칭호|아이템|특성|어빌리티)"
    r"\s*(?:–|—|-|:|：)\s*"
    r"([^\n,，.!?\[\]<>“”\"'‘’]{2,36})"
)

# Short 1-char Hangul stems allowed inside specific compound slots (materials / body-action / elements)
_KO_ALLOWED_SHORT_FIRST: frozenset[str] = frozenset(
    {"발", "손", "눈", "불", "물", "빛", "피", "검", "창", "활", "용", "신", "천", "철", "금", "은", "흑", "백", "적", "청", "황"}
)
_KO_ALLOWED_SHORT_MIDDLE: frozenset[str] = frozenset(
    {"천", "철", "금", "은", "불", "물", "빛", "피", "얼", "돌", "나무", "가죽"}
)
# Sino-Korean 1-char suffixes that indicate domain compound nouns when word length >= 3
_KO_SINO_DOMAIN_1CHAR_SUFFIXES: dict[str, str] = {
    "력": "Skill",
    "술": "Skill",
    "권": "Skill",
    "법": "Skill",
    "검": "Item",
    "갑": "Item",
    "석": "Item",
    "단": "Organization",
    "제": "Title",
    "황": "Title",
    "왕": "Title",
    "신": "Title",
}

_HAS_HANGUL_OR_ALPHA_RE = re.compile(r"[가-힣A-Za-z]")
_ONLY_PUNCT_DIGITS_RE = re.compile(r"^[\d\W_]+$")
_PURE_SPACE_RE = re.compile(r"^[ \t]+$")

_PUNCT_TAGS: frozenset[str] = frozenset(
    {"SF", "SP", "SS", "SSO", "SSC", "SE", "SO", "SW", "SB"}
)
_NOUN_STEM_TAGS: frozenset[str] = frozenset({"NNG", "NNP", "SL", "SH", "XR"})
_PARTICLE_TAGS: frozenset[str] = frozenset(
    {"JKS", "JKC", "JKG", "JKO", "JKB", "JKV", "JKQ", "JX", "JC"}
)
_COPULA_END_TAGS: frozenset[str] = frozenset({"VCP", "EP", "EF", "EC", "ETN", "ETM"})

_DICE_MIN_THRESHOLD: float = 0.15

_KO_STOPWORDS: frozenset[str] = frozenset(
    {
        # Pronouns, demonstratives, dependent nouns, generic determiners
        "그",
        "이",
        "저",
        "것",
        "수",
        "때",
        "등",
        "중",
        "곳",
        "뿐",
        "채",
        "듯",
        "데",
        "바",
        "지",
        "쪽",
        "편",
        "측",
        "간",
        "내",
        "외",
        "상",
        "하",
        "전",
        "후",
        "나",
        "너",
        "우리",
        "그녀",
        "그들",
        "자기",
        "자신",
        "모두",
        "누구",
        "무엇",
        "어디",
        "언제",
        "여기",
        "거기",
        "저기",
        "이곳",
        "그곳",
        "저곳",
        "아무",
        "모든",
        "다른",
        "어떤",
        "이런",
        "그런",
        "저런",
        "어느",
        "무슨",
        "여러",
        # Time, abstract, body, generic narrative nouns
        "정도",
        "때문",
        "오늘",
        "내일",
        "어제",
        "아침",
        "점심",
        "저녁",
        "밤",
        "새벽",
        "낮",
        "하루",
        "동안",
        "사이",
        "시간",
        "순간",
        "지금",
        "그때",
        "이번",
        "다음",
        "마지막",
        "처음",
        "이전",
        "이후",
        "당시",
        "현재",
        "과거",
        "미래",
        "사람",
        "인간",
        "남자",
        "여자",
        "아이",
        "녀석",
        "놈",
        "분",
        "명",
        "개",
        "번",
        "생각",
        "마음",
        "모습",
        "소리",
        "목소리",
        "눈빛",
        "표정",
        "기분",
        "느낌",
        "말",
        "일",
        "눈",
        "손",
        "발",
        "몸",
        "얼굴",
        "머리",
        "입",
        "귀",
        "가슴",
        "앞",
        "뒤",
        "안",
        "밖",
        "위",
        "아래",
        "옆",
        "속",
        "끝",
        "앞쪽",
        "뒤쪽",
        "이야기",
        "상황",
        "문제",
        "이유",
        "방법",
        "결과",
        "가능",
        "필요",
        "존재",
        "상태",
        "공간",
        "주변",
        "부분",
        "경우",
        "사실",
        "모양",
        "기억",
        "의미",
        "시작",
        "준비",
        "확인",
        "도착",
        "출발",
        "이동",
        "공격",
        "방어",
        "사용",
        "하나",
        "둘",
        "셋",
        "한",
        "두",
        "세",
        "네",
        "몇",
    }
)

_KO_MODIFIERS: frozenset[str] = frozenset(
    {
        "검은",
        "붉은",
        "푸른",
        "하얀",
        "흰",
        "황금",
        "은빛",
        "금빛",
        "핏빛",
        "고대",
        "암흑",
        "칠흑",
        "신성한",
        "저주받은",
        "전설의",
        "금단의",
        "잊혀진",
        "얼음",
        "불꽃",
        "화염",
        "번개",
        "뇌전",
        "강철",
        "미스릴",
        "아다만티움",
        "어둠의",
        "빛의",
        "피의",
        "죽음의",
        "생명의",
        "혼돈의",
        "파멸의",
        "영원의",
        "태고의",
        "불멸의",
        "최고의",
        "최강의",
        "최후의",
        "최초의",
        "무한의",
        "절대",
        "거대한",
        "찬란한",
        "차가운",
        "뜨거운",
        "사악한",
        "타락한",
        "각성한",
        "봉인된",
        "대",
        "신",
        "진",
        "극",
        "초",
        "흑",
        "백",
        "적",
        "청",
        "황",
    }
)

_KO_DOMAIN_HEAD_TYPES: dict[str, str] = {
    # Place
    "왕국": "Place",
    "제국": "Place",
    "공국": "Place",
    "황국": "Place",
    "성": "Place",
    "요새": "Place",
    "성채": "Place",
    "대륙": "Place",
    "마을": "Place",
    "도시": "Place",
    "수도": "Place",
    "항구": "Place",
    "던전": "Place",
    "수련장": "Place",
    "수련관": "Place",
    "도장": "Place",
    "탑": "Place",
    "마탑": "Place",
    "유적": "Place",
    "미궁": "Place",
    "신전": "Place",
    "사원": "Place",
    "교회": "Place",
    "성당": "Place",
    "궁전": "Place",
    "왕궁": "Place",
    "황궁": "Place",
    "영지": "Place",
    "평원": "Place",
    "산맥": "Place",
    "숲": "Place",
    "호수": "Place",
    "바다": "Place",
    "섬": "Place",
    "계곡": "Place",
    "동굴": "Place",
    "광산": "Place",
    "학원": "Place",
    "아카데미": "Place",
    "광장": "Place",
    "주점": "Place",
    "여관": "Place",
    "대장간": "Place",
    "경매장": "Place",
    "투기장": "Place",
    "콜로세움": "Place",
    "감옥": "Place",
    "묘지": "Place",
    "제단": "Place",
    "쇼핑몰": "Place",
    "상점": "Place",
    "시장": "Place",
    # Organization
    "길드": "Organization",
    "협회": "Organization",
    "교단": "Organization",
    "가문": "Organization",
    "문파": "Organization",
    "기사단": "Organization",
    "마법단": "Organization",
    "용병단": "Organization",
    "상단": "Organization",
    "연맹": "Organization",
    "연합": "Organization",
    "동맹": "Organization",
    "제국군": "Organization",
    "왕국군": "Organization",
    "군단": "Organization",
    "부대": "Organization",
    "학파": "Organization",
    "방파": "Organization",
    "세가": "Organization",
    "종문": "Organization",
    "위원회": "Organization",
    "평의회": "Organization",
    "원로원": "Organization",
    # Skill
    "검술": "Skill",
    "검법": "Skill",
    "마법": "Skill",
    "스킬": "Skill",
    "조각술": "Skill",
    "무공": "Skill",
    "권법": "Skill",
    "창술": "Skill",
    "창법": "Skill",
    "궁술": "Skill",
    "도법": "Skill",
    "보법": "Skill",
    "심법": "Skill",
    "내공": "Skill",
    "결계": "Skill",
    "비급": "Skill",
    "비기": "Skill",
    "오의": "Skill",
    "절초": "Skill",
    "초식": "Skill",
    "주문": "Skill",
    "술법": "Skill",
    "주술": "Skill",
    "연금술": "Skill",
    "대장술": "Skill",
    "재봉술": "Skill",
    "요리술": "Skill",
    "소환술": "Skill",
    "강령술": "Skill",
    "치유술": "Skill",
    "축복": "Skill",
    "저주": "Skill",
    "기공": "Skill",
    "투기": "Skill",
    "오러": "Skill",
    "어빌리티": "Skill",
    "특성": "Skill",
    "육체": "Skill",
    "업": "Skill",
    "다운": "Skill",
    "강화": "Skill",
    "저항": "Skill",
    "재생": "Skill",
    "재생력": "Skill",
    "회복": "Skill",
    "폭발": "Skill",
    "보호": "Skill",
    "방패": "Skill",
    "구르기": "Skill",
    "보답": "Skill",
    "보은": "Skill",
    # Item
    "갑옷": "Item",
    "갑주": "Item",
    "방패": "Item",
    "검": "Item",
    "대검": "Item",
    "장검": "Item",
    "단검": "Item",
    "도검": "Item",
    "창": "Item",
    "활": "Item",
    "지팡이": "Item",
    "스태프": "Item",
    "완드": "Item",
    "반지": "Item",
    "목걸이": "Item",
    "귀걸이": "Item",
    "이어링": "Item",
    "허리띠": "Item",
    "벨트": "Item",
    "장갑": "Item",
    "팔찌": "Item",
    "투구": "Item",
    "건틀릿": "Item",
    "부츠": "Item",
    "망토": "Item",
    "로브": "Item",
    "조각칼": "Item",
    "마정석": "Item",
    "마석": "Item",
    "보석": "Item",
    "포션": "Item",
    "영약": "Item",
    "단약": "Item",
    "비약": "Item",
    "스크롤": "Item",
    "주문서": "Item",
    "마도구": "Item",
    "아티팩트": "Item",
    "성물": "Item",
    "유물": "Item",
    "무기": "Item",
    "장비": "Item",
    "방어구": "Item",
    "열쇠": "Item",
    "인장": "Item",
    "마도서": "Item",
    "조각상": "Item",
    "조각품": "Item",
    # Title / Profession
    "마법사": "Title",
    "대마법사": "Title",
    "조각사": "Title",
    "대장장이": "Title",
    "연금술사": "Title",
    "강령술사": "Title",
    "소환사": "Title",
    "성기사": "Title",
    "기사": "Title",
    "검사": "Title",
    "검성": "Title",
    "검제": "Title",
    "검황": "Title",
    "무신": "Title",
    "무제": "Title",
    "교관": "Title",
    "장로": "Title",
    "단장": "Title",
    "길드장": "Title",
    "협회장": "Title",
    "교황": "Title",
    "추기경": "Title",
    "성녀": "Title",
    "용사": "Title",
    "마왕": "Title",
    "군주": "Title",
    "영주": "Title",
    "공작": "Title",
    "후작": "Title",
    "백작": "Title",
    "자작": "Title",
    "남작": "Title",
    "왕자": "Title",
    "공주": "Title",
    "황제": "Title",
    "황후": "Title",
    "국왕": "Title",
    "여왕": "Title",
    "대공": "Title",
    "게이머": "Title",
    "로드": "Title",
    "헌터": "Title",
    "플레이어": "Title",
    "모험가": "Title",
    "탐험가": "Title",
    "암살자": "Title",
    "궁수": "Title",
    "사제": "Title",
    "신관": "Title",
    "현자": "Title",
    "전사": "Title",
    "광전사": "Title",
    "수호자": "Title",
    "지배자": "Title",
    "계승자": "Title",
    "랭커": "Title",
    # Creature
    "드래곤": "Creature",
    "용": "Creature",
    "몬스터": "Creature",
    "마수": "Creature",
    "마물": "Creature",
    "마족": "Creature",
    "요정": "Creature",
    "엘프": "Creature",
    "드워프": "Creature",
    "오크": "Creature",
    "고블린": "Creature",
    "언데드": "Creature",
    "리치": "Creature",
    "뱀파이어": "Creature",
    "골렘": "Creature",
    "정령": "Creature",
    "신수": "Creature",
    "영수": "Creature",
    "마신": "Creature",
    "악마": "Creature",
    "천사": "Creature",
    "슬라임": "Creature",
    "늑대": "Creature",
    "거인": "Creature",
    "트롤": "Creature",
    "와이번": "Creature",
    "그리폰": "Creature",
    "피닉스": "Creature",
    # System / Concept
    "퀘스트": "Concept",
    "스탯": "Concept",
    "레벨": "Concept",
    "칭호": "Concept",
    "직업": "Concept",
    "클래스": "Concept",
    "등급": "Concept",
    "랭크": "Concept",
    "시스템": "Concept",
    "상태창": "Concept",
    "인벤토리": "Concept",
    "업적": "Concept",
}

_KO_DOMAIN_HEADS: frozenset[str] = frozenset(_KO_DOMAIN_HEAD_TYPES.keys())
_KO_DOMAIN_SUFFIXES_MULTI: tuple[tuple[str, str], ...] = tuple(
    sorted(
        ((head, ttype) for head, ttype in _KO_DOMAIN_HEAD_TYPES.items() if len(head) >= 2),
        key=lambda item: -len(item[0]),
    )
)


@dataclass(slots=True)
class _EojeolInfo:
    kind: str  # "bare_noun" | "noun_with_jkg" | "noun_with_particle" | "modifier"
    surface: str
    stem: str
    stem_norm: str
    display: str
    has_nnp: bool
    is_domain_head: bool


def _match_domain_head(
    component_norm: str, extra_heads: set[str] | None = None
) -> str | None:
    """Return suggested_type if component matches or ends with a known Korean domain head or Sino-Korean suffix."""
    if not component_norm:
        return None
    exact = _KO_DOMAIN_HEAD_TYPES.get(component_norm)
    if exact is not None:
        return exact
    if extra_heads:
        if component_norm in extra_heads:
            return "Concept"
        for eh in extra_heads:
            if len(eh) >= 2 and component_norm.endswith(eh):
                return "Concept"
    for suffix, ttype in _KO_DOMAIN_SUFFIXES_MULTI:
        if component_norm.endswith(suffix):
            return ttype
    if len(component_norm) >= 3:
        last_ch = component_norm[-1]
        if last_ch in _KO_SINO_DOMAIN_1CHAR_SUFFIXES:
            return _KO_SINO_DOMAIN_1CHAR_SUFFIXES[last_ch]
    return None


def _is_punct_token(tok: Any) -> bool:
    tag = str(getattr(tok, "tag", "") or "")
    return tag in _PUNCT_TAGS or (tag.startswith("S") and tag not in ("SL", "SH", "SN"))


def _split_line_into_clauses(tokens: list[Any], line: str) -> list[list[list[Any]]]:
    """Group Kiwi tokens into whitespace-separated Eojeols split at punctuation/clause boundaries."""
    clauses: list[list[list[Any]]] = []
    current_clause: list[list[Any]] = []
    current_eojeol: list[Any] = []
    prev_end: int | None = None

    def flush_eojeol() -> None:
        nonlocal current_eojeol
        if current_eojeol:
            current_clause.append(current_eojeol)
            current_eojeol = []

    def flush_clause() -> None:
        nonlocal current_clause
        flush_eojeol()
        if current_clause:
            clauses.append(current_clause)
            current_clause = []

    for tok in tokens:
        if _is_punct_token(tok):
            flush_clause()
            prev_end = None
            continue

        tok_start = int(tok.start)
        tok_end = tok_start + int(tok.len)

        if prev_end is None:
            current_eojeol = [tok]
        elif tok_start == prev_end:
            current_eojeol.append(tok)
        elif tok_start > prev_end:
            gap = line[prev_end:tok_start]
            if _PURE_SPACE_RE.match(gap):
                flush_eojeol()
                current_eojeol = [tok]
            else:
                flush_clause()
                current_eojeol = [tok]
        else:
            # Overlapping offsets (rare Kiwi split inside fused syllable) belong to same eojeol
            current_eojeol.append(tok)

        prev_end = max(prev_end or 0, tok_end)

    flush_clause()
    return clauses


def _classify_eojeol(
    ej_tokens: list[Any],
    line: str,
    *,
    extra_heads: set[str] | None = None,
    stopwords: frozenset[str] = _KO_STOPWORDS,
) -> _EojeolInfo | None:
    """Classify one Eojeol into bare_noun, noun_with_jkg, noun_with_particle, verbal_noun, modifier, or None."""
    if not ej_tokens:
        return None

    start = int(ej_tokens[0].start)
    end = max(int(t.start) + int(t.len) for t in ej_tokens)
    surface = line[start:end].strip()
    surface_norm = normalize_term_key(surface)
    if not surface_norm:
        return None

    # Step A: Check noun stem (+ optional trailing JKG '의', particles, or copula)
    idx = 0
    n = len(ej_tokens)
    if idx < n and ej_tokens[idx].tag == "XPN":
        idx += 1

    noun_count = 0
    has_nnp = False
    while idx < n:
        tag = ej_tokens[idx].tag
        if tag in _NOUN_STEM_TAGS:
            noun_count += 1
            if tag == "NNP":
                has_nnp = True
            idx += 1
        elif tag == "XSN" and noun_count > 0 and ej_tokens[idx].form != "들":
            idx += 1
        else:
            break

    if noun_count > 0:
        stem_end = max(int(t.start) + int(t.len) for t in ej_tokens[:idx])
        stem_surface = line[start:stem_end].strip()
        stem_norm = normalize_term_key(stem_surface)
        if stem_norm:
            tail = ej_tokens[idx:]
            is_domain = _match_domain_head(stem_norm, extra_heads) is not None
            if not tail:
                return _EojeolInfo(
                    kind="bare_noun",
                    surface=surface,
                    stem=stem_surface,
                    stem_norm=stem_norm,
                    display=stem_surface,
                    has_nnp=has_nnp,
                    is_domain_head=is_domain,
                )
            if len(tail) == 1 and tail[0].tag == "JKG" and tail[0].form == "의":
                return _EojeolInfo(
                    kind="noun_with_jkg",
                    surface=surface,
                    stem=stem_surface,
                    stem_norm=stem_norm,
                    display=f"{stem_surface}의",
                    has_nnp=has_nnp,
                    is_domain_head=is_domain,
                )

            # Allow optional plural suffix '들'(XSN) before particles/copula
            tail_check = tail[1:] if (tail[0].tag == "XSN" and tail[0].form == "들") else tail
            if tail_check and (
                all(t.tag in _PARTICLE_TAGS for t in tail_check)
                or (
                    tail_check[0].tag == "VCP"
                    and all(t.tag in _COPULA_END_TAGS for t in tail_check)
                )
            ):
                return _EojeolInfo(
                    kind="noun_with_particle",
                    surface=surface,
                    stem=stem_surface,
                    stem_norm=stem_norm,
                    display=stem_surface,
                    has_nnp=has_nnp,
                    is_domain_head=is_domain,
                )

    # Step A2: Nominalized action verb (VV / VV-I + ETN '기' [+ optional particles/copula]), e.g. '구르기', '베기'
    if (
        len(ej_tokens) >= 2
        and ej_tokens[0].tag.startswith("VV")
        and ej_tokens[1].tag == "ETN"
        and ej_tokens[1].form == "기"
    ):
        v_end = max(int(t.start) + int(t.len) for t in ej_tokens[:2])
        v_stem = line[start:v_end].strip()
        v_norm = normalize_term_key(v_stem)
        v_tail = ej_tokens[2:]
        tail_ok = not v_tail or (
            all(t.tag in _PARTICLE_TAGS for t in v_tail)
            or (v_tail[0].tag == "VCP" and all(t.tag in _COPULA_END_TAGS for t in v_tail))
        )
        if v_norm and len(v_norm) >= 2 and tail_ok:
            return _EojeolInfo(
                kind="verbal_noun",
                surface=surface,
                stem=v_stem,
                stem_norm=v_norm,
                display=v_stem,
                has_nnp=False,
                is_domain_head=_match_domain_head(v_norm, extra_heads) is not None,
            )

    # Step B: Short literary / fantasy modifiers (surface allowlist, VA+ETM adnominals like '가벼운'/'검은', or safe MM)
    if surface_norm in _KO_MODIFIERS:
        return _EojeolInfo(
            kind="modifier",
            surface=surface,
            stem=surface,
            stem_norm=surface_norm,
            display=surface,
            has_nnp=False,
            is_domain_head=False,
        )
    if (
        len(ej_tokens) == 2
        and ej_tokens[0].tag.startswith("VA")
        and ej_tokens[1].tag == "ETM"
        and 2 <= len(surface_norm) <= 4
        and surface_norm not in stopwords
    ):
        return _EojeolInfo(
            kind="modifier",
            surface=surface,
            stem=surface,
            stem_norm=surface_norm,
            display=surface,
            has_nnp=False,
            is_domain_head=False,
        )
    if (
        len(ej_tokens) == 1
        and ej_tokens[0].tag == "MM"
        and len(surface_norm) >= 2
        and surface_norm not in stopwords
    ):
        return _EojeolInfo(
            kind="modifier",
            surface=surface,
            stem=surface,
            stem_norm=surface_norm,
            display=surface,
            has_nnp=False,
            is_domain_head=False,
        )

    return None


def _can_end_phrase(ej: _EojeolInfo | None) -> bool:
    return ej is not None and ej.kind in ("bare_noun", "noun_with_particle", "noun_with_jkg", "verbal_noun")


def _clean_structured_term(raw: str) -> str:
    """Strip outer quotes/brackets and trailing rank tags like (S), (SS), (L) from a structured skill/item name."""
    cleaned = unicodedata.normalize("NFKC", raw or "").strip()
    cleaned = cleaned.strip(" \t[]<>『』「」【】《》〈〉“”\"'‘’–—-:")
    cleaned = _KO_TRAILING_RANK_RE.sub("", cleaned).strip()
    cleaned = cleaned.strip(" \t[]<>『』「」【】《》〈〉“”\"'‘’–—-:")
    return cleaned


class KoreanPlugin(BaseLanguagePlugin):
    """Korean glossary term extractor with per-volume OOV learning, Hanja notes, structured skill/title capture & compound phrases."""

    lang_code = "ko"

    def extract_terms(
        self,
        texts: list[str],
        *,
        min_freq: int = 1,
        custom_heads: set[str] | None = None,
        custom_stopwords: set[str] | None = None,
    ) -> list[ExtractedTerm]:
        full_text = "\n".join(t for t in texts if t)
        if not full_text.strip():
            return []

        extra_heads = {normalize_term_key(h) for h in (custom_heads or set()) if normalize_term_key(h)}
        effective_stopwords = (
            _KO_STOPWORDS | {normalize_term_key(s) for s in custom_stopwords if normalize_term_key(s)}
            if custom_stopwords
            else _KO_STOPWORDS
        )

        bracket_counts: Counter[str] = Counter()
        bracket_originals: dict[str, str] = {}
        in_brackets_keys: set[str] = set()
        hanja_notes: dict[str, str] = {}
        suggested_types: dict[str, str] = {}

        def _record_structured(raw_term: str, *, default_type: str | None = None) -> None:
            term = _clean_structured_term(raw_term)
            if not term or len(term) < 2 or len(term) > 35:
                return
            if any(p in term for p in (".", "!", "?", "…")) and len(term) > 20:
                return
            if not _HAS_HANGUL_OR_ALPHA_RE.search(term) or _ONLY_PUNCT_DIGITS_RE.match(term):
                return
            norm = normalize_term_key(term)
            if not norm or norm in effective_stopwords:
                return
            bracket_counts[norm] += 1
            bracket_originals.setdefault(norm, term)
            in_brackets_keys.add(norm)
            if default_type:
                suggested_types.setdefault(norm, default_type)

        # Pass 0: Author Hanja annotations (e.g. 길드 해연(垓埏), 무인(武人), 도인(道人))
        for m in _KO_HANJA_ANNOTATION_RE.finditer(full_text):
            ko_word = m.group(1).strip()
            hanja_str = m.group(2).strip()
            norm = normalize_term_key(ko_word)
            if norm and len(norm) >= 2 and hanja_str:
                hanja_notes.setdefault(norm, hanja_str)
                bracket_counts[norm] += 1
                bracket_originals.setdefault(norm, ko_word)
                in_brackets_keys.add(norm)

        # Strip inline (Hanja) for subsequent matching passes so plain Hangul counts unify across chapters
        clean_text = _KO_HANJA_ANNOTATION_RE.sub(r"\1", full_text)

        # Pass 1a: Bracketed terms (Skills, System boxes, Titles, etc.) — auto-strip trailing (S/A/B/L) rank tag
        for pattern in _KO_BRACKET_PATTERNS:
            for match in pattern.finditer(clean_text):
                _record_structured(match.group(1))

        # Pass 1b: Multi-line system box headers like "[내 새끼가 최고(L)"
        for line in clean_text.splitlines():
            m_box = _KO_MULTILINE_BOX_HEADER_RE.match(line)
            if m_box:
                _record_structured(m_box.group(1), default_type="Skill")

        # Pass 1c: Rank-tagged skills / items / titles: "불굴의 육체(S)", "우리 애가 이렇게나 잘났다(SS)"
        for match in _KO_RANK_TAGGED_RE.finditer(clean_text):
            cand = re.sub(
                r"^(?:과|와|및|의|은|는|이|가|을|를|에|도|로|으로|에서|부터|까지)\s+",
                "",
                match.group(1).strip(),
            ).strip()
            # Avoid capturing long dialogue clauses before rank tags; keep <= 28 chars & <= 5 words
            if cand and len(cand) <= 28 and len(cand.split()) <= 5:
                _record_structured(cand)

        # Pass 1d: System labels ("스킬 – 마지막 보답", "칭호: ...", "아이템: ...")
        for match in _KO_SYSTEM_LABEL_RE.finditer(clean_text):
            cand = match.group(1).strip()
            if len(cand) <= 28 and len(cand.split()) <= 5:
                _record_structured(cand, default_type="Skill")

        lines = [line.strip() for line in clean_text.splitlines() if line.strip()]

        # Layer 1: Fresh per-volume local Kiwi instance + OOV proper-noun learning
        kiwi = Kiwi()
        dynamic_min_cnt = 5 if len(lines) >= 200 else 3
        if len(lines) >= 3:
            try:
                kiwi.extract_add_words(
                    lines,
                    min_cnt=dynamic_min_cnt,
                    max_word_len=10,
                    min_score=0.25,
                    pos_score=-3.0,
                    lm_filter=True,
                )
            except Exception:
                # Never abort extraction on short/edge-case inputs
                pass

        single_counts: Counter[str] = Counter()
        single_originals: dict[str, str] = {}

        phrase_counts: Counter[str] = Counter()
        phrase_originals: dict[str, str] = {}
        phrase_components: dict[str, tuple[str, ...]] = {}
        component_counts: Counter[str] = Counter()

        def record_phrase(
            display_parts: tuple[str, ...],
            stem_norms: tuple[str, ...],
            first_ej: _EojeolInfo,
            last_ej: _EojeolInfo,
        ) -> None:
            phrase_text = " ".join(display_parts)
            phrase_norm = normalize_term_key(phrase_text)
            if not phrase_norm or len(phrase_norm) > 35:
                return
            if not _HAS_HANGUL_OR_ALPHA_RE.search(phrase_norm) or _ONLY_PUNCT_DIGITS_RE.match(
                phrase_norm
            ):
                return

            in_br = phrase_norm in in_brackets_keys
            first_stem = stem_norms[0]
            last_stem = stem_norms[-1]
            last_is_domain = _match_domain_head(last_stem, extra_heads) is not None
            is_action_skill = (
                last_ej.kind == "verbal_noun" and first_stem in _KO_ALLOWED_SHORT_FIRST
            )

            if not in_br:
                if first_stem in effective_stopwords and not is_action_skill:
                    return
                if last_stem in effective_stopwords:
                    return
                if (
                    len(first_stem) < 2
                    and first_ej.kind != "modifier"
                    and not (first_stem in _KO_ALLOWED_SHORT_FIRST and (last_is_domain or is_action_skill))
                ):
                    return
                if len(last_stem) < 2 and not last_is_domain:
                    return

            phrase_counts[phrase_norm] += 1
            phrase_originals.setdefault(phrase_norm, phrase_text)
            phrase_components.setdefault(phrase_norm, stem_norms)

        # Pass 2: Single-word extraction + Layer 2 Eojeol compound phrase extraction
        for line in lines:
            tokens = kiwi.tokenize(line)
            if not tokens:
                continue

            # 2a. Single-word NNG/NNP (+ attached Sino-Korean XSN suffix like 력/제/술/권/화, excluding plural 들)
            i = 0
            n = len(tokens)
            while i < n:
                tok = tokens[i]
                if tok.tag in ("NNG", "NNP"):
                    form = tok.form
                    end_pos = tok.start + tok.len
                    has_nnp = tok.tag == "NNP"
                    j = i + 1
                    while j < n:
                        nxt = tokens[j]
                        if nxt.start == end_pos and (
                            nxt.tag in ("NNG", "NNP")
                            or (nxt.tag == "XSN" and nxt.form != "들")
                        ):
                            form += nxt.form
                            end_pos = nxt.start + nxt.len
                            has_nnp = has_nnp or (nxt.tag == "NNP")
                            j += 1
                        else:
                            break

                    cleaned = form.strip()
                    norm = normalize_term_key(cleaned)
                    in_br = norm in in_brackets_keys
                    if (
                        norm
                        and (len(norm) >= 2 or in_br)
                        and not _ONLY_PUNCT_DIGITS_RE.match(norm)
                        and (norm not in effective_stopwords or in_br)
                    ):
                        single_counts[norm] += 1
                        single_originals.setdefault(norm, cleaned)
                        if has_nnp:
                            suggested_types.setdefault(norm, "Character")
                    i = j
                    continue
                i += 1

            # 2b. Group tokens into Eojeol clauses and extract 2–3 Eojeol compound phrases
            clauses = _split_line_into_clauses(tokens, line)
            for raw_clause in clauses:
                classified = [
                    _classify_eojeol(
                        ej,
                        line,
                        extra_heads=extra_heads,
                        stopwords=effective_stopwords,
                    )
                    for ej in raw_clause
                ]
                for ej in classified:
                    if ej is not None:
                        component_counts[ej.stem_norm] += 1

                c_len = len(classified)
                for idx in range(c_len):
                    e1 = classified[idx]
                    if e1 is None:
                        continue

                    # 2-eojeol compound phrases
                    if idx + 1 < c_len:
                        e2 = classified[idx + 1]
                        if _can_end_phrase(e2):
                            assert e2 is not None
                            if e1.kind == "bare_noun":
                                if not (e1.is_domain_head and not e1.has_nnp and e2.has_nnp):
                                    record_phrase(
                                        (e1.stem, e2.stem),
                                        (e1.stem_norm, e2.stem_norm),
                                        e1,
                                        e2,
                                    )
                            elif e1.kind == "noun_with_jkg":
                                record_phrase(
                                    (e1.display, e2.stem),
                                    (e1.stem_norm, e2.stem_norm),
                                    e1,
                                    e2,
                                )
                            elif e1.kind == "modifier":
                                record_phrase(
                                    (e1.display, e2.stem),
                                    (e1.stem_norm, e2.stem_norm),
                                    e1,
                                    e2,
                                )

                    # 3-eojeol compound phrases
                    if idx + 2 < c_len:
                        e2 = classified[idx + 1]
                        e3 = classified[idx + 2]
                        if e2 is not None and _can_end_phrase(e3):
                            assert e3 is not None
                            if e1.kind == "bare_noun" and e2.kind == "bare_noun":
                                preceded_by_jkg = (
                                    idx > 0
                                    and classified[idx - 1] is not None
                                    and classified[idx - 1].kind == "noun_with_jkg"
                                )
                                appositive_boundary = (
                                    (preceded_by_jkg and e1.is_domain_head)
                                    or (e1.is_domain_head and not e1.has_nnp and e2.has_nnp)
                                )
                                if not appositive_boundary:
                                    record_phrase(
                                        (e1.stem, e2.stem, e3.stem),
                                        (e1.stem_norm, e2.stem_norm, e3.stem_norm),
                                        e1,
                                        e3,
                                    )
                            elif e1.kind == "noun_with_jkg" and e2.kind == "bare_noun":
                                record_phrase(
                                    (e1.display, e2.stem, e3.stem),
                                    (e1.stem_norm, e2.stem_norm, e3.stem_norm),
                                    e1,
                                    e3,
                                )
                            elif e1.kind == "bare_noun" and e2.kind == "noun_with_jkg":
                                if not (e1.is_domain_head and not e1.has_nnp and e2.has_nnp):
                                    record_phrase(
                                        (e1.stem, e2.display, e3.stem),
                                        (e1.stem_norm, e2.stem_norm, e3.stem_norm),
                                        e1,
                                        e3,
                                    )
                            elif e1.kind == "modifier" and e2.kind == "bare_noun":
                                if len(e2.stem_norm) >= 2 or e2.stem_norm in _KO_ALLOWED_SHORT_MIDDLE:
                                    record_phrase(
                                        (e1.display, e2.stem, e3.stem),
                                        (e1.stem_norm, e2.stem_norm, e3.stem_norm),
                                        e1,
                                        e3,
                                    )
                            elif e1.kind == "modifier" and e2.kind == "noun_with_jkg":
                                # e.g. 검은 요정의 이어링
                                record_phrase(
                                    (e1.display, e2.display, e3.stem),
                                    (e1.stem_norm, e2.stem_norm, e3.stem_norm),
                                    e1,
                                    e3,
                                )

        # Layer 3: Anti-noise filtering (Domain Heads vs Dice cohesion) + Sub-phrase pruning
        kept_phrases: dict[str, int] = {}
        for p_norm, p_freq in phrase_counts.items():
            in_br = p_norm in in_brackets_keys
            comps = phrase_components[p_norm]
            domain_type = _match_domain_head(comps[-1], extra_heads)

            if domain_type is not None or in_br:
                if p_freq >= min_freq:
                    kept_phrases[p_norm] = p_freq
                    if domain_type is not None:
                        suggested_types[p_norm] = domain_type
            else:
                if p_freq < max(2, min_freq):
                    continue
                denom = sum(component_counts.get(c, 0) for c in comps)
                dice = (len(comps) * p_freq / denom) if denom > 0 else 0.0
                if dice >= _DICE_MIN_THRESHOLD:
                    kept_phrases[p_norm] = p_freq

        # Sub-phrase pruning: drop 2-eojeol sub-phrases completely subsumed by a kept 3-eojeol phrase
        kept_3 = [(p, freq) for p, freq in kept_phrases.items() if len(p.split()) == 3]
        if kept_3:
            to_prune: list[str] = []
            for p2, f2 in kept_phrases.items():
                if len(p2.split()) != 2 or p2 in in_brackets_keys:
                    continue
                needle = f" {p2} "
                for p3, f3 in kept_3:
                    if needle in f" {p3} " and f2 <= f3:
                        to_prune.append(p2)
                        break
            for p2 in to_prune:
                kept_phrases.pop(p2, None)

        # Merge bracketed terms, single-word terms, and surviving compound phrases
        all_keys = set(bracket_counts) | set(single_counts) | set(kept_phrases)
        results: list[ExtractedTerm] = []
        for norm in all_keys:
            freq = max(
                bracket_counts.get(norm, 0),
                single_counts.get(norm, 0),
                kept_phrases.get(norm, 0),
            )
            if freq < min_freq:
                continue
            original = (
                bracket_originals.get(norm)
                or phrase_originals.get(norm)
                or single_originals.get(norm)
                or norm
            )
            stype = suggested_types.get(norm)
            if stype is None:
                last_part = norm.split()[-1] if norm else ""
                stype = _match_domain_head(last_part, extra_heads) or "Concept"

            results.append(
                ExtractedTerm(
                    source_term=original,
                    normalized_key=norm,
                    freq=freq,
                    reading="",
                    suggested_type=stype,
                    in_brackets=norm in in_brackets_keys,
                    source_note=hanja_notes.get(norm, ""),
                )
            )

        results.sort(key=lambda item: (-item.freq, item.normalized_key))
        return results
