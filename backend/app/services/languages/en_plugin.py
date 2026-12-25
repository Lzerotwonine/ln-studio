"""English (EN) NLP plugin with 3-layer extraction (spaCy NER/Chunks + Fantasy/LitRPG Heuristics + Noise Filter).

Gracefully falls back to pure-Python regex heuristics if `spacy` or `en_core_web_sm` is unavailable,
so backend startup NEVER fails on fresh machines.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections import Counter
from typing import Any

from app.services.languages.base import (
    BaseLanguagePlugin,
    ExtractedTerm,
    normalize_term_key,
)

logger = logging.getLogger(__name__)

# ---------- Constants & Stopwords ----------

_EN_STOPWORDS: frozenset[str] = frozenset(
    {
        # Articles, pronouns, determiners
        "a", "an", "the", "i", "me", "my", "mine", "myself",
        "you", "your", "yours", "yourself", "yourselves",
        "he", "him", "his", "himself", "she", "her", "hers", "herself",
        "it", "its", "itself", "we", "us", "our", "ours", "ourselves",
        "they", "them", "their", "theirs", "themselves",
        "this", "that", "these", "those", "who", "whom", "whose", "which", "what",
        "whoever", "whatever", "whichever",
        # Prepositions & conjunctions
        "in", "on", "at", "to", "for", "of", "with", "by", "from", "up", "down",
        "out", "off", "over", "under", "again", "further", "then", "once",
        "and", "but", "or", "nor", "so", "yet", "as", "if", "than", "because",
        "while", "although", "though", "unless", "until", "since", "before", "after",
        "during", "through", "between", "among", "against", "within", "without",
        "into", "onto", "upon", "about", "above", "below", "behind", "beside",
        "besides", "beyond", "inside", "outside", "toward", "towards", "across",
        "along", "around", "near", "past", "throughout", "despite", "except",
        # Common sentence-initial adverbs, transitions, interjections
        "suddenly", "however", "finally", "meanwhile", "instead", "perhaps",
        "actually", "indeed", "therefore", "moreover", "furthermore", "otherwise",
        "nevertheless", "nonetheless", "consequently", "fortunately", "unfortunately",
        "obviously", "clearly", "certainly", "surely", "probably", "possibly",
        "slowly", "quickly", "quietly", "softly", "loudly", "gently", "calmly",
        "immediately", "instantly", "eventually", "gradually", "barely", "hardly",
        "nearly", "almost", "already", "always", "never", "often", "sometimes",
        "usually", "rarely", "seldom", "still", "even", "just", "only", "also",
        "too", "very", "quite", "rather", "really", "truly", "simply", "merely",
        "maybe", "please", "sorry", "thanks", "thank", "hello", "hey", "hi",
        "goodbye", "bye", "yes", "no", "yeah", "yep", "nope", "nah", "okay", "ok",
        "well", "now", "here", "there", "where", "when", "why", "how",
        "wait", "stop", "look", "listen", "come", "go", "let", "lets", "run",
        "watch", "careful", "silence", "enough", "fine", "good", "great", "right",
        "wrong", "true", "false", "sure", "hmm", "huh", "ugh", "ahh", "oh", "ah",
        "heh", "hmph", "tsk", "whoa", "wow", "alas",
        # Indefinite pronouns & common quantifiers
        "all", "any", "both", "each", "few", "more", "most", "other", "others",
        "some", "such", "many", "much", "several", "every", "either", "neither",
        "everyone", "everybody", "everything", "everywhere",
        "someone", "somebody", "something", "somewhere",
        "anyone", "anybody", "anything", "anywhere",
        "no one", "nobody", "nothing", "nowhere", "none",
        # Common auxiliary/modal/linking verbs that appear capitalized at sentence start
        "is", "are", "was", "were", "be", "been", "being",
        "have", "has", "had", "do", "does", "did", "done",
        "will", "would", "shall", "should", "can", "could", "may", "might", "must",
        "don't", "doesn't", "didn't", "won't", "wouldn't", "can't", "couldn't",
        "shouldn't", "isn't", "aren't", "wasn't", "weren't", "haven't", "hasn't",
        "hadn't", "i'm", "i've", "i'll", "i'd", "you're", "you've", "you'll", "you'd",
        "he's", "she's", "it's", "we're", "they're", "that's", "there's", "what's",
        # Structural novel labels, days, months, numbers
        "chapter", "prologue", "epilogue", "interlude", "volume", "part", "book",
        "act", "scene", "section", "appendix", "afterword", "foreword", "note",
        "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
        "january", "february", "march", "april", "june", "july", "august",
        "september", "october", "november", "december",
        "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
        "first", "second", "third", "fourth", "fifth", "next", "last", "final",
        "today", "tomorrow", "yesterday", "tonight", "morning", "afternoon", "evening", "night",
        "time", "day", "days", "year", "years", "moment", "hour", "hours", "minute", "minutes",
        "man", "woman", "boy", "girl", "child", "people", "person", "voice", "eyes", "hand",
    }
)

# Proper names that naturally end in 's' and must NEVER be singularized by stripping 's'
_KEEP_TRAILING_S: frozenset[str] = frozenset(
    {
        "james", "charles", "thomas", "marcus", "lucas", "nicholas", "tobias",
        "elias", "matthias", "silas", "cyrus", "darius", "julius", "lucius",
        "sirius", "severus", "albus", "remus", "draco", "zeus", "ares", "hades",
        "hermes", "artemis", "eris", "iris", "isis", "osiris", "anubis", "chronos",
        "thanatos", "helios", "atlas", "midas", "icarus", "orpheus", "perseus",
        "theseus", "odysseus", "achilles", "paris", "mars", "venus", "polaris",
        "wales", "thames", "andes", "alps", "athens", "naples", "brussels",
        "kansas", "texas", "illinois", "arkansas", "louis", "dennis", "travis",
        "curtis", "lewis", "davis", "harris", "morris", "ellis", "willis",
        "alexis", "doris", "phyllis", "gladys", "mavis", "agnes", "ines", "dolores",
        "mercedes", "genesis", "nemesis", "aegis", "solaris", "valeris", "magnus",
        "titus", "brutus", "cassius", "gaius", "marius", "cornelius", "aurelius",
        "octavius", "cladius", "claudius", "tiberius", "justus", "festus", "linus",
        "rufus", "finn", "status", "chaos", "abyss", "cosmos", "nexus", "focus",
        "bonus", "class", "boss", "princess", "empress", "duchess", "countess",
        "baroness", "saintess", "goddess", "mistress", "fortress", "wilderness",
        "darkness", "madness", "weakness", "kindness", "witness", "business",
    }
)

_HONORIFICS = (
    r"Sect\s+Master|Guild\s+Master|Demon\s+Lord|Demon\s+King|Dark\s+Lord|"
    r"Grand\s+Duke|High\s+Priest|High\s+Priestess|Crown\s+Prince|Crown\s+Princess|"
    r"Archmage|Grandmaster|Patriarch|Matriarch|Emperor|Empress|Duchess|Marquis|"
    r"Countess|Baroness|Princess|Commander|Professor|Saintess|General|Captain|"
    r"Master|Elder|Prince|Queen|Duke|Count|Baron|King|Lord|Lady|Mage|Sage|"
    r"Saint|Sir|Dame|Hero|Doctor"
)

_ORG_HEAD_WORDS: frozenset[str] = frozenset(
    {
        "order", "guild", "sect", "clan", "house", "kingdom", "empire", "republic",
        "federation", "alliance", "league", "council", "church", "temple", "academy",
        "institute", "association", "legion", "company", "faction", "dynasty",
        "pavilion", "hall", "palace", "tower", "union", "syndicate", "brotherhood",
        "sisterhood", "ministry", "department", "division", "corps", "army", "knights",
    }
)

_PLACE_HEAD_WORDS: frozenset[str] = frozenset(
    {
        "city", "town", "village", "forest", "woods", "mountain", "mountains",
        "peak", "valley", "river", "lake", "sea", "ocean", "island", "continent",
        "realm", "domain", "world", "land", "lands", "plains", "desert", "swamp",
        "dungeon", "labyrinth", "ruins", "castle", "fortress", "citadel", "keep",
        "capital", "harbor", "port", "gate", "bridge", "road", "street", "square",
        "manor", "estate", "shire", "province", "region", "territory", "abyss",
    }
)

_ITEM_HEAD_WORDS: frozenset[str] = frozenset(
    {
        "sword", "blade", "spear", "staff", "wand", "bow", "dagger", "axe", "hammer",
        "shield", "armor", "helm", "crown", "ring", "amulet", "necklace", "bracelet",
        "orb", "crystal", "stone", "gem", "pearl", "elixir", "potion", "pill",
        "scroll", "tome", "grimoire", "codex", "book", "mirror", "lantern", "bell",
        "cauldron", "chalice", "cloak", "robe", "boots", "gauntlets", "artifact",
        "relic", "talisman", "seal", "token", "key", "chalice", "horcrux",
    }
)

_SKILL_HEAD_WORDS: frozenset[str] = frozenset(
    {
        "art", "arts", "technique", "skill", "spell", "magic", "curse", "charm",
        "hex", "blessing", "aura", "domain", "step", "slash", "strike", "fist",
        "palm", "kick", "gaze", "breath", "burst", "nova", "storm", "wave",
        "shield", "barrier", "bolt", "arrow", "lance", "beam", "forging", "alchemy",
        "cultivation", "method", "scripture", "sutra", "manual", "formation", "array",
    }
)

_RANK_HEAD_WORDS: frozenset[str] = frozenset(
    {
        "realm", "stage", "tier", "rank", "grade", "level", "core", "soul",
        "foundation", "condensation", "ascension", "immortal", "saint", "sovereign",
        "monarch", "emperor", "king", "lord", "master", "grandmaster", "novice",
        "apprentice", "adept", "archmage", "nascent", "golden", "transcendent",
    }
)

_BRIDGE_PREPS: frozenset[str] = frozenset(
    {"of", "the", "in", "on", "at", "for", "to", "and", "de", "von", "van", "le", "la", "du"}
)

_SPACY_LABEL_TO_TERM_TYPE: dict[str, str] = {
    "PERSON": "Character",
    "ORG": "Organization",
    "GPE": "Place",
    "LOC": "Place",
    "FAC": "Place",
    "EVENT": "Event",
    "NORP": "Race",
    "PRODUCT": "Item",
    "WORK_OF_ART": "Concept",
    "LAW": "Concept",
    "LANGUAGE": "Language",
}

# ---------- Compiled Patterns ----------

_MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]+\)")
_BRACKET_RE = re.compile(
    r"(\[[^\[\]\n]{2,60}\]|<[^<>\n]{2,60}>|«[^«»\n]{2,60}»|【[^【】\n]{2,60}】)"
)
_HONORIFIC_NAME_RE = re.compile(
    rf"\b(?:{_HONORIFICS})\s+[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){{0,2}}\b"
)
_PREP_COMPOUND_RE = re.compile(
    r"\b[A-Z][a-zA-Z'’-]+(?:\s+(?:of|the|in|on|at|for|to|and|de|von|van|le|la|du))+"
    r"\s+[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){0,2}\b"
)
_TITLE_MULTI_RE = re.compile(
    r"\b[A-Z][a-zA-Z'’-]{1,24}(?:\s+[A-Z][a-zA-Z'’-]{1,24}){1,3}\b"
)
_SINGLE_CAP_RE = re.compile(r"\b[A-Z][a-z]{2,24}(?:['’]s)?\b")
_ACRONYM_RE = re.compile(r"\b(?:HP|MP|XP|EXP|SP|STR|AGI|INT|VIT|DEX|LUK|DEF|ATK|Qi)\b")
_SENTENCE_BOUNDARY_BEFORE_RE = re.compile(
    r'(?:^|[\n.!?…:;\u2014\u2013]|["“‘\'(\[]\s*)$'
)
_POSSESSIVE_SUFFIX_RE = re.compile(r"(?:['’]s|['’])$")
_LEADING_ARTICLE_RE = re.compile(r"^(?:The|A|An)\s+", re.IGNORECASE)
_PURE_NUMERIC_OR_CODE_RE = re.compile(r"^(?:IMAGE_\d+|[\d\s.,:%+-]+|https?://.*)$", re.IGNORECASE)

_NLP_SINGLETON: Any = None
_NLP_LOAD_ATTEMPTED: bool = False


def _load_spacy_en() -> Any | None:
    """Lazy-load spaCy `en_core_web_sm` once; return None gracefully if missing."""
    global _NLP_SINGLETON, _NLP_LOAD_ATTEMPTED
    if _NLP_LOAD_ATTEMPTED:
        return _NLP_SINGLETON
    _NLP_LOAD_ATTEMPTED = True
    try:
        import spacy  # type: ignore

        _NLP_SINGLETON = spacy.load("en_core_web_sm")
        logger.info("Loaded spaCy model 'en_core_web_sm' for English NLP plugin.")
    except Exception as exc:
        logger.warning(
            "spaCy 'en_core_web_sm' unavailable (%s); falling back to regex heuristic extractor.",
            exc,
        )
        _NLP_SINGLETON = None
    return _NLP_SINGLETON


def _strip_possessive(text: str) -> str:
    return _POSSESSIVE_SUFFIX_RE.sub("", text).strip()


def _singularize_word_fallback(word: str) -> str:
    """Conservative English plural -> singular normalization for fallback mode."""
    low = word.lower()
    if len(word) <= 3 or low in _KEEP_TRAILING_S:
        return word
    if low.endswith("ies") and len(word) > 4:
        return word[:-3] + "y"
    if low in ("elves", "dwarves", "wolves", "knives", "thieves", "halves", "selves"):
        return word[:-3] + "f"
    if re.search(r"(?:ch|sh|x|z)es$", low):
        return word[:-2]
    if low.endswith("s") and not low.endswith(("ss", "us", "is", "os", "as", "es")):
        return word[:-1]
    return word


def _canonicalize_term(
    raw: str,
    *,
    spacy_lemma: str | None = None,
    strip_leading_article: bool = True,
) -> str:
    """Normalize an English candidate: NFKC, strip quotes/possessives, normalize plurals."""
    cleaned = unicodedata.normalize("NFKC", raw or "").strip()
    cleaned = cleaned.strip(" \t\r\n\"'“”‘’.,;:!?()[]<>«»【】—–-")
    cleaned = re.sub(r"\s+", " ", cleaned)
    if not cleaned:
        return ""
    if strip_leading_article:
        m = _LEADING_ARTICLE_RE.match(cleaned)
        if m:
            rest = cleaned[m.end() :].strip()
            if rest and rest[0].isupper():
                cleaned = rest
    cleaned = _strip_possessive(cleaned)
    if not cleaned:
        return ""

    # Preserve exact acronyms (HP, MP, Qi)
    if cleaned.isupper() and len(cleaned) <= 5:
        return cleaned

    words = cleaned.split(" ")
    last = words[-1]
    last_low = last.lower()

    if spacy_lemma:
        lem = _strip_possessive(spacy_lemma.strip())
        if (
            lem
            and last_low not in _KEEP_TRAILING_S
            and len(lem) >= 2
            and lem.lower() != last_low
            and last_low.endswith("s")
            and lem[0].lower() == last[0].lower()
        ):
            # Keep original capitalization of last word
            if last[0].isupper():
                lem = lem[0].upper() + lem[1:]
            words[-1] = lem
            return " ".join(words)

    if last_low not in _KEEP_TRAILING_S and last_low.endswith("s"):
        words[-1] = _singularize_word_fallback(last)
    return " ".join(words)


def _is_sentence_initial(text: str, match_start: int) -> bool:
    """Heuristic check whether character index `match_start` begins a sentence/quote/line."""
    if match_start <= 0:
        return True
    prefix = text[max(0, match_start - 12) : match_start]
    if not prefix.strip():
        return True
    trimmed = prefix.rstrip(" \t")
    if not trimmed:
        return True
    return bool(_SENTENCE_BOUNDARY_BEFORE_RE.search(trimmed))


def _infer_term_type(term: str, default_type: str = "Concept") -> str:
    """Infer a LN-Studio term_type from English Fantasy/LitRPG head words."""
    if default_type != "Concept":
        return default_type
    words = [w.lower() for w in re.findall(r"[A-Za-z]+", term)]
    if not words:
        return default_type
    if _HONORIFIC_NAME_RE.fullmatch(term):
        return "Character"
    first, last = words[0], words[-1]
    if first in _ORG_HEAD_WORDS or last in _ORG_HEAD_WORDS:
        return "Organization"
    if first in _PLACE_HEAD_WORDS or last in _PLACE_HEAD_WORDS:
        return "Place"
    if last in _ITEM_HEAD_WORDS:
        return "Item"
    if last in _SKILL_HEAD_WORDS:
        return "Skill"
    if last in _RANK_HEAD_WORDS or first in ("golden", "nascent", "immortal", "transcendent"):
        return "Rank"
    return default_type


def _is_valid_en_candidate(term: str, *, in_brackets: bool = False) -> bool:
    if not term or len(term) < 2 or len(term) > 60:
        return False
    if _PURE_NUMERIC_OR_CODE_RE.match(term):
        return False
    if not re.search(r"[A-Za-z]", term):
        return False
    low = term.lower()
    if low in _EN_STOPWORDS:
        return False
    words = term.split(" ")
    if len(words) > 6:
        return False
    if not in_brackets:
        # Reject phrases where ALL words are stopwords
        meaningful = [w for w in words if w.lower() not in _EN_STOPWORDS and w.lower() not in _BRIDGE_PREPS]
        if not meaningful:
            return False
        # Reject phrases starting or ending with a bridge preposition
        if words[0].lower() in _BRIDGE_PREPS or words[-1].lower() in _BRIDGE_PREPS:
            return False
    return True


def _count_term_occurrences(term: str, texts: list[str]) -> int:
    """Count exact word-boundary occurrences across texts (including possessive 's and simple plural)."""
    escaped = re.escape(term)
    # Match exact term, possessive ('s / ’s), or regular plural s/es for single-word or trailing word
    if len(term) <= 3:
        pattern = re.compile(rf"(?<![A-Za-z0-9]){escaped}(?:['’]s)?(?![A-Za-z0-9])")
    else:
        plural_suffix = r"(?:['’]s|e?s)?"
        if term.lower().endswith("y") and len(term) > 3:
            stem = re.escape(term[:-1])
            pattern = re.compile(
                rf"(?<![A-Za-z0-9])(?:{escaped}(?:['’]s)?|{stem}ies)(?![A-Za-z0-9])",
                re.IGNORECASE,
            )
        else:
            pattern = re.compile(
                rf"(?<![A-Za-z0-9]){escaped}{plural_suffix}(?![A-Za-z0-9])",
                re.IGNORECASE,
            )
    total = 0
    for txt in texts:
        total += len(pattern.findall(txt))
    return total


_EN_GAME_HEAD_RE = re.compile(
    r"\b([A-Z][A-Za-z'\-]+(?:\s+[A-Z][A-Za-z'\-]+){0,3}\s+"
    r"(?:Up|Boost|Down|Resistance|Regeneration|Stomp|Mastery|Aura|Strike|Slash|Shield|Body|Step))\b"
)
_EN_RANK_TAGGED_RE = re.compile(
    r"(?:^|[,;\n\[\(\":—\-]\s*)([A-Z][A-Za-z0-9' \-]{1,34}?)\s*\((?:SSS|SS|EX|[SABCDEFL])\)"
)

class EnglishPlugin(BaseLanguagePlugin):
    """3-layer English glossary extractor (spaCy NER/Chunks + Fantasy/LitRPG Heuristics + Noise Filter)."""

    lang_code = "en"

    def __init__(self, *, use_spacy: bool = True) -> None:
        self._use_spacy = use_spacy

    def clean_for_nlp(self, text: str) -> str:
        cleaned = unicodedata.normalize("NFKC", text or "")
        cleaned = _MD_IMAGE_RE.sub(" ", cleaned)
        return cleaned

    def _get_nlp(self) -> Any | None:
        if not self._use_spacy:
            return None
        return _load_spacy_en()

    def extract_terms(
        self,
        texts: list[str],
        *,
        min_freq: int = 1,
        custom_heads: set[str] | None = None,
        custom_stopwords: set[str] | None = None,
    ) -> list[ExtractedTerm]:
        cleaned_texts = [self.clean_for_nlp(t) for t in texts if t and t.strip()]
        if not cleaned_texts:
            return []

        extra_stop_cf = {s.strip().casefold() for s in (custom_stopwords or set()) if s.strip()}
        extra_heads = [h.strip() for h in (custom_heads or set()) if h.strip()]

        # Keyed by lowercase canonical form -> metadata accumulator
        records: dict[str, dict[str, Any]] = {}

        def _register(
            raw_cand: str,
            *,
            spacy_lemma: str | None = None,
            suggested_type: str = "Concept",
            in_brackets: bool = False,
            is_mid_sentence: bool = True,
            from_ner: bool = False,
            strip_article: bool = True,
        ) -> None:
            canon = _canonicalize_term(
                raw_cand,
                spacy_lemma=spacy_lemma,
                strip_leading_article=strip_article,
            )
            if not _is_valid_en_candidate(canon, in_brackets=in_brackets):
                return
            key = canon.casefold()
            if key in extra_stop_cf and not in_brackets:
                return
            inferred = _infer_term_type(canon, suggested_type)
            rec = records.get(key)
            if rec is None:
                rec = {
                    "forms": Counter(),
                    "types": Counter(),
                    "in_brackets": in_brackets,
                    "mid_hits": 0,
                    "start_hits": 0,
                    "ner_hits": 0,
                }
                records[key] = rec
            rec["forms"][canon] += 1
            if inferred != "Concept":
                rec["types"][inferred] += 2 if from_ner or in_brackets else 1
            if in_brackets:
                rec["in_brackets"] = True
            if is_mid_sentence:
                rec["mid_hits"] += 1
            else:
                rec["start_hits"] += 1
            if from_ner:
                rec["ner_hits"] += 1

        # ---------- Layer 1: spaCy NER & Proper Noun Chunks ----------
        nlp = self._get_nlp()
        if nlp is not None:
            # Split very large chapters to stay well within spaCy max_length
            spacy_segments: list[str] = []
            for txt in cleaned_texts:
                if len(txt) <= 45000:
                    spacy_segments.append(txt)
                else:
                    for i in range(0, len(txt), 45000):
                        spacy_segments.append(txt[i : i + 45000])

            for doc in nlp.pipe(spacy_segments, batch_size=8):
                for ent in doc.ents:
                    mapped_type = _SPACY_LABEL_TO_TERM_TYPE.get(ent.label_)
                    if not mapped_type:
                        continue
                    ent_text = ent.text.strip()
                    # Skip purely lowercase false-positive NER (e.g. verb "fed" misclassified as ORG "Fed")
                    if not any(ch.isupper() for ch in ent_text):
                        continue
                    is_mid = not _is_sentence_initial(doc.text, ent.start_char)
                    last_tok = ent[-1]
                    spacy_lem = (
                        last_tok.lemma_
                        if last_tok.tag_ in ("NNS", "NNPS")
                        else None
                    )
                    _register(
                        ent.text,
                        spacy_lemma=spacy_lem,
                        suggested_type=mapped_type,
                        is_mid_sentence=is_mid,
                        from_ner=True,
                    )

                # Proper noun chunks & contiguous PROPN spans not caught by NER
                for chunk in doc.noun_chunks:
                    propns = [t for t in chunk if t.pos_ == "PROPN" and t.text[0:1].isupper()]
                    if not propns:
                        continue
                    # Extract contiguous PROPN / bridge-prep span inside chunk
                    span_tokens = list(chunk)
                    while span_tokens and span_tokens[0].pos_ in ("DET", "PRON", "PUNCT"):
                        span_tokens.pop(0)
                    while span_tokens and span_tokens[-1].pos_ in ("PART", "PUNCT"):
                        span_tokens.pop()
                    if not span_tokens:
                        continue
                    if all(
                        (t.pos_ in ("PROPN", "NOUN") and t.text[0:1].isupper())
                        or t.text.lower() in _BRIDGE_PREPS
                        for t in span_tokens
                    ):
                        span_text = doc[span_tokens[0].i : span_tokens[-1].i + 1].text
                        is_mid = not _is_sentence_initial(doc.text, span_tokens[0].idx)
                        last_t = span_tokens[-1]
                        spacy_lem = last_t.lemma_ if last_t.tag_ in ("NNS", "NNPS") else None
                        _register(
                            span_text,
                            spacy_lemma=spacy_lem,
                            suggested_type="Concept",
                            is_mid_sentence=is_mid,
                            from_ner=False,
                        )

        # ---------- Layer 2: Fantasy / LitRPG / Bridge-Translation Heuristics ----------
        for txt in cleaned_texts:
            # 2a. Bracketed system/skill/title/item markers: [Skill], <Title>, «...», 【...】
            for m in _BRACKET_RE.finditer(txt):
                raw_br = m.group(1)
                inner = raw_br[1:-1].strip()
                if not inner or ":" in inner and len(inner.split()) > 5:
                    # Skip long key:value stat lines like [HP: 100/100, MP: 50/50]
                    continue
                br_type = "Skill" if raw_br.startswith("[") else ("Title" if raw_br.startswith("<") else "Concept")
                _register(
                    inner,
                    suggested_type=br_type,
                    in_brackets=True,
                    is_mid_sentence=True,
                    strip_article=False,
                )

            # 2b. Honorific / Title + Proper Name (Lord Alistair, Elder Lin, Archmage Merlin)
            for m in _HONORIFIC_NAME_RE.finditer(txt):
                _register(
                    m.group(0),
                    suggested_type="Character",
                    is_mid_sentence=not _is_sentence_initial(txt, m.start()),
                    strip_article=False,
                )

            # 2c. Preposition-bridged Title Case compounds (Order of the Silver Dawn, Sword of Light)
            for m in _PREP_COMPOUND_RE.finditer(txt):
                _register(
                    m.group(0),
                    suggested_type="Concept",
                    is_mid_sentence=not _is_sentence_initial(txt, m.start()),
                )

            # 2d. Multi-word Title Case compounds (Golden Core, Death Eater, Harry Potter)
            for m in _TITLE_MULTI_RE.finditer(txt):
                span = m.group(0)
                is_mid = not _is_sentence_initial(txt, m.start())
                # If sentence-initial multi-word starts with a stopword (e.g. "Then Arthur"), drop leading stopword
                if not is_mid:
                    parts = span.split(" ")
                    while len(parts) > 1 and parts[0].lower() in _EN_STOPWORDS:
                        parts.pop(0)
                    span = " ".join(parts)
                    if len(parts) == 1:
                        # Single proper name right after sentence-start stopword -> treat as mid-sentence!
                        is_mid = True
                _register(
                    span,
                    suggested_type="Concept",
                    is_mid_sentence=is_mid,
                )

            # 2e. Mid-sentence standalone capitalized words (catches Dragon, Hogwarts, Horcrux, Mithril, Arthur)
            for m in _SINGLE_CAP_RE.finditer(txt):
                is_mid = not _is_sentence_initial(txt, m.start())
                _register(
                    m.group(0),
                    suggested_type="Concept",
                    is_mid_sentence=is_mid,
                )

            # 2f. Known LitRPG / Cultivation short acronyms (HP, MP, XP, Qi)
            for m in _ACRONYM_RE.finditer(txt):
                _register(
                    m.group(0),
                    suggested_type="Concept",
                    is_mid_sentence=True,
                    strip_article=False,
                )

            # 2g. Game/Fantasy buff & skill headwords (Up/Boost/Resistance/Regeneration/Stomp) & Rank-tagged skills (Batch V)
            for m in _EN_GAME_HEAD_RE.finditer(txt):
                _register(
                    m.group(1),
                    suggested_type="Skill",
                    in_brackets=True,
                    is_mid_sentence=True,
                    strip_article=False,
                )
            for m in _EN_RANK_TAGGED_RE.finditer(txt):
                cand = m.group(1).strip()
                if 2 <= len(cand) <= 34 and len(cand.split()) <= 5:
                    _register(
                        cand,
                        suggested_type="Skill",
                        in_brackets=True,
                        is_mid_sentence=True,
                        strip_article=False,
                    )
            if extra_heads:
                eh_re = re.compile(
                    r"\b([A-Z][A-Za-z'\-]+(?:\s+[A-Z][A-Za-z'\-]+){0,3}\s+(?:"
                    + "|".join(re.escape(h) for h in sorted(extra_heads, key=len, reverse=True))
                    + r"))\b",
                    re.IGNORECASE,
                )
                for m in eh_re.finditer(txt):
                    _register(
                        m.group(1),
                        suggested_type="Concept",
                        in_brackets=True,
                        is_mid_sentence=True,
                        strip_article=False,
                    )

        # ---------- Layer 3: Sentence-Initial Capitalization Filter & Sub-span Pruning ----------
        survivors: list[dict[str, Any]] = []
        for _key, rec in records.items():
            best_form: str = rec["forms"].most_common(1)[0][0]
            word_count = len(best_form.split(" "))
            in_br = bool(rec["in_brackets"])
            mid_hits = int(rec["mid_hits"])
            start_hits = int(rec["start_hits"])
            ner_hits = int(rec["ner_hits"])

            # Drop single-word candidates that ONLY ever appear at sentence start (e.g. Suddenly, However, Darkness)
            if word_count == 1 and not in_br:
                if mid_hits == 0:
                    continue
                # If overwhelmingly sentence-initial (>85%) and never recognized by NER, likely common capitalized word
                total_obs = mid_hits + start_hits
                if ner_hits == 0 and total_obs >= 4 and (mid_hits / total_obs) < 0.15:
                    continue

            # Drop multi-word candidates whose first word is a common sentence-starter and only seen at sentence start
            if word_count >= 2 and not in_br and mid_hits == 0 and ner_hits == 0:
                first_w = best_form.split(" ")[0].lower()
                if first_w in _EN_STOPWORDS:
                    continue

            best_type = (
                rec["types"].most_common(1)[0][0]
                if rec["types"]
                else _infer_term_type(best_form, "Concept")
            )
            freq = _count_term_occurrences(best_form, cleaned_texts)
            if freq < min_freq:
                continue

            survivors.append(
                {
                    "term": best_form,
                    "norm": normalize_term_key(best_form),
                    "freq": freq,
                    "type": best_type,
                    "in_brackets": in_br,
                    "word_count": word_count,
                }
            )

        # Sub-span pruning: drop noisy single-word fragments that live >= 85% inside a longer compound
        multi_words = [s for s in survivors if s["word_count"] >= 2]
        pruned: list[ExtractedTerm] = []
        for item in survivors:
            if item["word_count"] == 1 and not item["in_brackets"]:
                low_w = item["term"].lower()
                covering_freq = 0
                for mw in multi_words:
                    mw_words = [w.lower() for w in re.findall(r"[A-Za-z]+", mw["term"])]
                    if low_w in mw_words:
                        covering_freq = max(covering_freq, mw["freq"])
                if covering_freq > 0 and (covering_freq / max(1, item["freq"])) >= 0.85:
                    # Keep standalone names when the longer phrase is just "Honorific + Name" (e.g. keep "Alistair" alongside "Lord Alistair" if Alistair appears independently, already covered by ratio < 0.85)
                    continue

            pruned.append(
                ExtractedTerm(
                    source_term=item["term"],
                    normalized_key=item["norm"],
                    freq=item["freq"],
                    reading="",
                    suggested_type=item["type"],
                    in_brackets=item["in_brackets"],
                )
            )

        # Deduplicate by normalized_key (keep highest freq)
        dedup: dict[str, ExtractedTerm] = {}
        for et in pruned:
            existing = dedup.get(et.normalized_key)
            if existing is None or et.freq > existing.freq:
                dedup[et.normalized_key] = et

        result = list(dedup.values())
        result.sort(key=lambda x: (-x.freq, -len(x.source_term), x.source_term))
        return result
