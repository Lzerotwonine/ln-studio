"""Abstract language plugin interface and shared NLP utilities."""

from __future__ import annotations

import re
import unicodedata
from abc import ABC, abstractmethod
from dataclasses import dataclass

_HORIZONTAL_SPACE_RE = re.compile(r"[ \t]+")
_FURIGANA_BRACKET_RE = re.compile(r"[（(《][^()（）《》\n]{1,24}[）)》]")

VALID_TERM_TYPES: tuple[str, ...] = (
    "Character",
    "Place",
    "Skill",
    "Item",
    "Title",
    "Organization",
    "Race",
    "Creature",
    "Rank",
    "Event",
    "Concept",
    "Language",
    "Currency",
)


def normalize_term_key(term: str) -> str:
    """Normalize a term using NFKC + strip for deduplication in glossary_terms."""
    return unicodedata.normalize("NFKC", term or "").strip()


def strip_horizontal_spaces(text: str) -> str:
    """Strip spaces and tabs while keeping newlines intact."""
    return _HORIZONTAL_SPACE_RE.sub("", text)


def strip_furigana_brackets(text: str) -> str:
    """Strip inline parenthetical/ruby furigana like （む）, (まほう), 《ルビ》 for matching."""
    return _FURIGANA_BRACKET_RE.sub("", text or "")


def glossary_term_matches_text(
    source_term: str,
    text_nfkc: str,
    source_lang: str,
    text_nospace: str | None = None,
    *,
    normalized_key: str = "",
    text_casefold: str | None = None,
    text_no_furigana_casefold: str | None = None,
    text_nospace_casefold: str | None = None,
) -> bool:
    """Check if `source_term` (or `normalized_key`) appears in `text_nfkc`.

    Supports:
    - NFKC + casefold normalization for both terms and text.
    - Inline furigana stripping (e.g. ``無（む）詠（えい）唱（しょう）`` matches ``無詠唱``).
    - Bidirectional Korean whitespace-insensitive matching (both ``조각 검술`` <-> ``조각검술``).
    """
    candidates: list[str] = []
    for raw_cand in (source_term, normalized_key):
        norm = normalize_term_key(raw_cand)
        if norm:
            cf = norm.casefold()
            if cf not in candidates:
                candidates.append(cf)
    if not candidates:
        return False

    base_cf = text_casefold if text_casefold is not None else unicodedata.normalize("NFKC", text_nfkc or "").casefold()
    no_furi_cf = (
        text_no_furigana_casefold
        if text_no_furigana_casefold is not None
        else strip_furigana_brackets(base_cf)
    )

    for cand in candidates:
        if cand in base_cf or cand in no_furi_cf:
            return True

    if (source_lang or "").strip().lower() == "ko":
        if text_nospace_casefold is not None:
            haystack = text_nospace_casefold
        elif text_nospace is not None:
            haystack = unicodedata.normalize("NFKC", text_nospace).casefold()
        else:
            haystack = strip_horizontal_spaces(no_furi_cf)

        for cand in candidates:
            compact_term = strip_horizontal_spaces(cand)
            if len(compact_term) >= 2 and compact_term in haystack:
                return True

    return False


@dataclass
class ExtractedTerm:
    source_term: str
    normalized_key: str
    freq: int
    reading: str = ""
    suggested_type: str = "Concept"
    in_brackets: bool = False


class BaseLanguagePlugin(ABC):
    """Base contract for JA (SudachiPy), ZH (jieba), and KO (kiwipiepy) NLP plugins."""

    lang_code: str = ""

    @abstractmethod
    def extract_terms(
        self, texts: list[str], *, min_freq: int = 1
    ) -> list[ExtractedTerm]:
        """Extract candidate glossary terms and frequencies from raw chapter texts."""

    def clean_for_nlp(self, text: str) -> str:
        """Optional hook to preprocess raw text before NLP tokenization."""
        return text
