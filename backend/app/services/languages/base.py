"""Abstract language plugin interface and shared NLP utilities."""

from __future__ import annotations

import re
import unicodedata
from abc import ABC, abstractmethod
from dataclasses import dataclass

_HORIZONTAL_SPACE_RE = re.compile(r"[ \t]+")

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


def glossary_term_matches_text(
    source_term: str,
    text_nfkc: str,
    source_lang: str,
    text_nospace: str | None = None,
) -> bool:
    """Check if `source_term` appears in `text_nfkc`, allowing Korean whitespace-insensitive matching.

    For Korean (`source_lang == 'ko'`), a spaced compound term such as ``조각 검술``
    also matches compact text ``조각검술`` via `text_nospace`.
    """
    norm = normalize_term_key(source_term)
    if not norm:
        return False
    if norm in text_nfkc:
        return True
    if (source_lang or "").strip().lower() == "ko" and " " in norm:
        compact_term = strip_horizontal_spaces(norm)
        if compact_term:
            haystack = (
                text_nospace
                if text_nospace is not None
                else strip_horizontal_spaces(text_nfkc)
            )
            return compact_term in haystack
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
