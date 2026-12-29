"""Japanese NLP plugin using SudachiPy (SplitMode.C) + compound nouns, Hiragana/Katakana Ateji, and AのB extractors."""

from __future__ import annotations

import re
from collections import Counter
from typing import Any

from sudachipy import Dictionary, SplitMode

from app.services.languages.base import (
    BaseLanguagePlugin,
    ExtractedTerm,
    normalize_term_key,
)

# Hiragana-only inline furigana attached to Kanji/Japanese text, e.g. 直継（なおつぐ） or 牽制（けんせい）
_HIRA_FURIGANA_RE = re.compile(
    r"(?<=[\u4E00-\u9FFF々ヶ〆〇\u3040-\u309F])[（(][\u3040-\u309Fー\s]{1,24}[）)]"
)

# Katakana ateji/gloss in parentheses (including vertical-print full-size katakana like エンチヤンター, バツドステータス)
_KATA_ATEJI_RE = re.compile(r"[（(]([\u30A0-\u30FFー・]{2,28})[）)]")

# Any parenthesized furigana/ateji (used only when extracting clean inner form)
_ANY_PAREN_GLOSS_RE = re.compile(
    r"[（(][\u3040-\u309F\u30A0-\u30FFー・\s]{1,28}[）)]"
)

# Bracket patterns (preserving inner text including Katakana ateji)
_BRACKET_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"《([^《》\n]{1,60})》"),
    re.compile(r"〈([^〈〉\n]{1,60})〉"),
    re.compile(r"『([^『』\n]{1,60})』"),
    re.compile(r"【([^【】\n]{1,60})】"),
    re.compile(r"≪([^≪≫\n]{1,60})≫"),
    re.compile(r"［([^［］\n]{1,60})］"),
    # Standalone parenthesized terms (not immediately following Kanji/Katakana)
    re.compile(r"(?<![\u4E00-\u9FFF々ヶ〆〇\u30A0-\u30FF])（([^（）\n]{2,40})）"),
]

# POS-independent continuous Katakana scanner
_KATAKANA_RUN_RE = re.compile(r"[\u30A0-\u30FFー・]{2,}")
_HAS_KATAKANA_LETTER_RE = re.compile(r"[\u30A1-\u30FA]")

# Japanese skill/title/buff system patterns
_JA_SYSTEM_LABEL_RE = re.compile(
    r"(?:スキル|固有スキル|パッシブスキル|アクティブスキル|称号|アイテム|魔法|特技)"
    r"\s*[:：―—\-]\s*([^\n、。！？!?「」『』【】《》\[\]<>]{2,28})"
)
_JA_RANK_TAGGED_RE = re.compile(
    r"(?:^|[、。,\s「『【《\[])([^\n、。！？!?「」『』【】《》\[\]<>()（）]{2,24}?)\s*[(\（](?:SSS|SS|EX|[SABCDEFL])[)\）]"
)
_JA_GAME_SUFFIX_RE = re.compile(
    r"[\u4E00-\u9FFF\u30A0-\u30FFー]{1,12}(?:アップ|ダウン|耐性|再生力|強化|回復|無効|軽減|増幅)"
)
_KANJI_HIRA_COMPOUND_RE = re.compile(
    r"(?:"
    r"[\u4E00-\u9FFF々]{1,4}(?:使い|け物|入り|習い|持ち主|使い手|裏切り者|生き物|食べ物|飲み物|落とし物|贈り物|成り上がり|引きこもり|通り魔|見習い)"
    r"|(?:化け物|新入り|見習い|魔法使い|魔物使い|獣使い|人形使い|剣使い|槍使い|弓使い|精霊使い|死霊使い|召喚使い|使い手|持ち主|生き物|食べ物|飲み物|落とし物|贈り物|裏切り者|物語|呼び方|戦い方|作り方|使い方)"
    r")"
)
_MIXED_DOT_COMPOUND_RE = re.compile(
    r"[\u4E00-\u9FFF々]{1,8}・[\u30A0-\u30FFー]{2,16}|[\u30A0-\u30FFー]{2,16}・[\u4E00-\u9FFF々]{1,8}"
)

_ONLY_HIRAGANA_RE = re.compile(r"^[\u3040-\u309Fー]+$")
_ONLY_KATAKANA_RE = re.compile(r"^[\u30A0-\u30FFー・]+$")
_ONLY_DIGITS_PUNCT_RE = re.compile(r"^[\d０-９\W_]+$")
_SINGLE_KANJI_RE = re.compile(r"^[\u4E00-\u9FFF々]$")
_HAS_KANJI_OR_KATA_RE = re.compile(r"[\u4E00-\u9FFF々\u30A1-\u30FA]")
_HAS_KANJI_RE = re.compile(r"[\u4E00-\u9FFF々]")
_BOUNDARY_BEFORE_ATEJI_RE = re.compile(r"[\s\n、。！？!?「」『』〈〉《》【】［］()（）…‥─―—:;,.]")

# Productive noun suffixes that should always bind to the preceding noun compound
_JA_COMPOUND_SUFFIXES: frozenset[str] = frozenset(
    {
        "師", "者", "系", "力", "術", "戦", "法", "館", "園", "街",
        "剣", "盾", "杖", "鎧", "草", "蛾", "鹿", "団", "会", "屋",
        "殿", "城", "宮", "塔", "門", "森", "山", "川", "湖", "島",
        "国", "界", "種", "族", "級", "型", "式", "製", "品", "具",
        "薬", "石", "玉", "書", "巻", "印", "紋", "陣", "弾", "矢",
        "砲", "刃", "刀", "槍", "弓", "斧", "鞭", "鎚", "職", "技",
        "兵", "士", "隊", "軍", "領", "都", "市", "町", "村", "院",
        "堂", "社", "寺", "王", "姫", "帝", "竜", "龍", "獣", "魔",
        "鬼", "神", "霊", "魂", "炎", "氷", "雷", "風", "水", "土",
        "光", "闇", "毒", "罠", "符", "札", "盤", "鏡", "珠", "晶",
    }
)

_EXCLUDED_SUFFIXES: frozenset[str] = frozenset(
    {"的", "さ", "み", "ら", "等", "達", "たち", "ども", "め", "ごと", "ぶり", "ぽい", "げ", "っぽ"}
)

# Narrow whitelist of meaningful 1-char Kanji fantasy/LN nouns allowed outside brackets
_JA_ALLOWED_SINGLE_KANJI: frozenset[str] = frozenset(
    {"剣", "盾", "杖", "鎧", "技", "職", "神", "王", "竜", "龍", "魔", "毒", "罠"}
)

# Domain tails for `AのB` compounds (extracted even at freq=1; other `AのB` require freq >= 2)
_JA_NO_COMPOUND_TAILS: tuple[str, ...] = (
    "薬草園", "騎士団", "ギルド", "迷宮", "王国", "帝国", "大陸", "伝説", "遺跡",
    "神殿", "魔法", "呪文", "指輪", "腕輪", "首飾り", "外套", "洞窟", "渓谷",
    "平原", "砂漠", "都市", "学園", "協会", "教会", "森林", "山脈", "街道",
    "街", "矢", "杖", "剣", "盾", "森", "鎧", "塔", "城", "館", "湖", "山",
    "谷", "島", "村", "都", "書", "門", "海", "森",
)

# Generic left/right words that should not form noisy `AのB` phrases
_NO_LEFT_STOP: frozenset[str] = frozenset(
    {
        "彼", "彼女", "自分", "自身", "私", "俺", "僕", "君", "誰", "みんな",
        "それ", "これ", "あれ", "どれ", "ここ", "そこ", "あそこ", "どこ",
        "今", "今日", "昨日", "明日", "今回", "次回", "前回", "当時", "現在",
        "最初", "最後", "普通", "本当", "全部", "全て", "全員", "一人", "二人",
        "相手", "人間", "男", "女", "人", "方", "他", "別", "元", "次", "先",
        "前", "後", "上", "下", "中", "外", "内", "右", "左", "横", "隣",
    }
)
_NO_RIGHT_STOP: frozenset[str] = frozenset(
    {
        "中", "上", "下", "前", "後", "横", "隣", "側", "奥", "先", "端", "隅",
        "方", "ため", "こと", "もの", "よう", "うち", "とき", "まま", "ほう",
        "せい", "おかげ", "はず", "わけ", "ところ", "あいだ", "とおり", "かわり",
        "一部", "全体", "部分", "程度", "場合", "理由", "意味", "方法", "状態",
        "結果", "問題", "関係", "存在", "様子", "気持ち", "言葉", "声", "顔",
        "目", "手", "足", "体", "心", "気", "力", "音", "色", "形", "数", "名",
        "一人", "一つ", "一方", "一緒", "以上", "以下", "以外", "以内", "以前",
        "以後", "周囲", "辺り", "周り", "目の前", "途中", "瞬間", "時間", "場所",
    }
)

# Generic Japanese stopwords that should not clutter a Light Novel glossary
_JA_STOPWORDS: frozenset[str] = frozenset(
    {
        "こと", "もの", "ため", "よう", "それ", "これ", "あれ", "どれ",
        "ここ", "そこ", "あそこ", "どこ", "わたし", "ぼく", "おれ", "あなた",
        "きみ", "かれ", "かのじょ", "みんな", "自分", "自身", "相手", "人間",
        "彼", "彼女", "彼ら", "彼女ら", "私達", "私たち", "俺たち", "僕たち",
        "時間", "場所", "意味", "理由", "言葉", "気持ち", "様子", "状態",
        "存在", "方法", "結果", "問題", "関係", "必要", "可能", "不可能",
        "普通", "本当", "大丈夫", "一緒", "最後", "最初", "今回", "今度",
        "次回", "前回", "今日", "明日", "昨日", "現在", "過去", "未来",
        "以上", "以下", "以外", "以内", "以前", "以後", "程度", "場合",
        "瞬間", "途中", "周囲", "辺り", "周り", "目の前", "一人", "二人",
        "三人", "全員", "全部", "全て", "全体", "部分", "一部", "何か",
        "誰か", "何処", "何故", "一応", "普段", "実際", "事実", "基本",
        "基本的", "多少", "一定", "相当", "絶対", "答え", "結論", "考え",
        "思い", "感じ", "先ほど", "当時", "本来", "当然", "特別", "別段",
        "単純", "簡単", "複雑", "十分", "不足", "完全", "完璧", "無理",
        "無駄", "確認", "理解", "想像", "説明", "行動", "状況", "記憶",
        "意識", "視線", "表情", "気分", "具合", "直前", "直後", "同時",
        "同様", "反対", "逆", "普通", "普段", "日常", "通常", "一般",
        "一般的", "具体的", "直接", "間接", "自動", "手動", "連続", "瞬間",
        # Very generic 1-char Kanji words (excluded unless inside brackets)
        "人", "事", "物", "時", "日", "年", "月", "中", "前", "後",
        "上", "下", "左", "右", "内", "外", "手", "目", "口", "顔",
        "声", "気", "心", "体", "方", "今", "何", "私", "俺", "僕",
        "君", "誰", "所", "場", "間", "分", "秒", "回", "度", "本",
        "枚", "匹", "頭", "名", "件", "点", "個", "行", "話", "感",
        "力", "男", "女", "子", "親", "家", "道", "先", "次", "元",
        "別", "他", "全", "各", "数", "一", "二", "三", "四", "五",
        "六", "七", "八", "九", "十", "百", "千", "万", "同", "対",
        "者", "訳", "辺", "実", "形", "色", "差", "歩", "空", "影",
        "地", "足", "腕", "腰", "身", "耳", "瞳", "髪", "肌", "頬",
        "頰", "牙", "脚", "肉", "葉", "草", "苔", "棘", "茨", "鞘",
        "味", "種", "緑", "風", "敵", "街", "森", "直", "継", "太",
    }
)

_GRAMMATICAL_HIRA_NOUNS: frozenset[str] = frozenset(
    {"こと", "もの", "ため", "よう", "の", "ん", "ところ", "わけ", "はず", "つもり", "ほう", "うえ", "うち", "たび", "まま", "せい", "おかげ", "とおり", "かわり", "もと", "なか", "あと", "まえ", "そば", "あいだ"}
)


def _strip_hiragana_furigana(text: str) -> str:
    return _HIRA_FURIGANA_RE.sub("", text)


def _strip_all_paren_gloss(text: str) -> str:
    return _ANY_PAREN_GLOSS_RE.sub("", text)


def _is_valid_term(term: str, *, in_brackets: bool = False, stopwords: frozenset[str] = _JA_STOPWORDS) -> bool:
    if not term:
        return False
    if len(term) > 40:
        return False
    if _ONLY_DIGITS_PUNCT_RE.match(term):
        return False
    if not in_brackets and _ONLY_HIRAGANA_RE.match(term):
        return False
    if not _HAS_KANJI_OR_KATA_RE.search(term) and not in_brackets:
        return False
    if term in stopwords and not in_brackets:
        return False
    return True


def _clean_katakana_run(raw: str) -> str:
    cleaned = raw.strip("・").lstrip("ー")
    if len(cleaned) < 2:
        return ""
    if not _HAS_KATAKANA_LETTER_RE.search(cleaned):
        return ""
    return cleaned


def _iter_safe_chunks(text: str, max_chars: int = 8000) -> list[str]:
    """Chunk text below SudachiPy's ~49KB byte limit while keeping lines intact."""
    chunks: list[str] = []
    buf: list[str] = []
    buf_len = 0
    for line in text.splitlines():
        if buf and buf_len + len(line) + 1 > max_chars:
            chunks.append("\n".join(buf))
            buf = [line]
            buf_len = len(line)
        else:
            buf.append(line)
            buf_len += len(line) + 1
    if buf:
        chunks.append("\n".join(buf))
    return chunks


def _is_noun_token(m: Any) -> bool:
    pos = m.part_of_speech()
    if not pos or pos[0] != "名詞":
        return False
    pos1 = pos[1] if len(pos) > 1 else ""
    pos2 = pos[2] if len(pos) > 2 else ""
    if pos1 in ("非自立", "助動詞語幹", "数詞", "代名詞") or pos2 == "非自立":
        return False
    surf = m.surface()
    if not surf or surf.isspace():
        return False
    if surf in _GRAMMATICAL_HIRA_NOUNS:
        return False
    return True


def _is_compound_suffix_token(m: Any) -> bool:
    pos = m.part_of_speech()
    if not pos:
        return False
    surf = m.surface()
    if not surf or surf in _EXCLUDED_SUFFIXES:
        return False
    if pos[0] == "接尾辞":
        pos1 = pos[1] if len(pos) > 1 else ""
        pos2 = pos[2] if len(pos) > 2 else ""
        if pos1 == "名詞的" and pos2 not in ("助数詞", "助数詞可能"):
            return True
    if surf in _JA_COMPOUND_SUFFIXES and pos[0] in ("名詞", "接尾辞"):
        return True
    return False


def _is_prefix_token(m: Any) -> bool:
    pos = m.part_of_speech()
    if not pos or pos[0] != "接頭辞":
        return False
    surf = m.surface()
    # Avoid binding honorific お/ご onto generic verbs or standalone kana
    if surf in ("お", "ご") and len(surf) == 1:
        return False
    return bool(surf and _HAS_KANJI_OR_KATA_RE.search(surf))


def _is_kanji_verb_bridge(morphemes: list[Any], idx: int) -> bool:
    """Allow short verb stems embedded inside Kanji compounds (e.g. 人 + 喰い + 草 -> 人喰い草)."""
    if idx <= 0 or idx + 1 >= len(morphemes):
        return False
    m = morphemes[idx]
    pos = m.part_of_speech()
    if not pos or pos[0] != "動詞":
        return False
    surf = m.surface()
    if not surf or len(surf) > 3 or not _HAS_KANJI_RE.search(surf):
        return False
    # Conjugation form should be 連用形 (continuative stem like 喰い, 使い, 狩り, 殺し)
    conj = pos[5] if len(pos) > 5 else ""
    if "連用形" not in conj:
        return False
    nxt = morphemes[idx + 1]
    return _is_noun_token(nxt) or _is_compound_suffix_token(nxt)


def _read_noun_compound(morphemes: list[Any], start: int, *, max_chars: int = 16) -> tuple[str, str, int, list[Any]]:
    """Read a maximal contiguous noun compound starting at `start` (接頭辞 + 名詞+ + 接尾辞, with `・` & verb-stem bridges)."""
    n = len(morphemes)
    collected: list[Any] = []
    idx = start
    cur_len = 0

    # Optional leading prefix (e.g., 再 + 使用 + 規制 + 時間, 小 + 太刀, 大 + 英雄, 第 + 七 + 騎士団)
    if idx < n and _is_prefix_token(morphemes[idx]):
        m0 = morphemes[idx]
        nxt_idx = idx + 1
        if nxt_idx < n:
            nxt = morphemes[nxt_idx]
            nxt_pos = nxt.part_of_speech()
            is_ord = (
                nxt_pos[0] == "名詞"
                and len(nxt_pos) > 1
                and nxt_pos[1] == "数詞"
                and nxt_idx + 1 < n
                and (_is_noun_token(morphemes[nxt_idx + 1]) or _is_compound_suffix_token(morphemes[nxt_idx + 1]))
            )
            if _is_noun_token(nxt) or _is_compound_suffix_token(nxt) or is_ord:
                collected.append(m0)
                cur_len += len(m0.surface())
                idx += 1
                if is_ord:
                    collected.append(nxt)
                    cur_len += len(nxt.surface())
                    idx += 1
            else:
                return "", "", start + 1, []
        else:
            return "", "", start + 1, []

    while idx < n:
        m = morphemes[idx]
        surf = m.surface()
        if not surf or surf.isspace():
            break
        if cur_len + len(surf) > max_chars:
            break

        if _is_noun_token(m) or (collected and _is_compound_suffix_token(m)):
            # Do not attach a single pure-Hiragana token onto a compound unless it's inside a known pattern
            if collected and _ONLY_HIRAGANA_RE.match(surf):
                break
            collected.append(m)
            cur_len += len(surf)
            idx += 1
            continue

        # Middle dot bridge `・` for Katakana・Katakana, Kanji・Katakana, Katakana・Kanji
        if (
            collected
            and surf == "・"
            and idx + 1 < n
            and (_is_noun_token(morphemes[idx + 1]) or _ONLY_KATAKANA_RE.match(morphemes[idx + 1].surface()))
            and cur_len + 1 + len(morphemes[idx + 1].surface()) <= max_chars
        ):
            prev_surf = collected[-1].surface()
            nxt_surf = morphemes[idx + 1].surface()
            if _HAS_KANJI_OR_KATA_RE.search(prev_surf) and _HAS_KANJI_OR_KATA_RE.search(nxt_surf):
                collected.append(m)
                collected.append(morphemes[idx + 1])
                cur_len += 1 + len(nxt_surf)
                idx += 2
                continue

        # Kanji verb-stem bridge inside compound (e.g. 人 + 喰い + 草 -> 人喰い草)
        if collected and _is_kanji_verb_bridge(morphemes, idx):
            nxt = morphemes[idx + 1]
            if cur_len + len(surf) + len(nxt.surface()) <= max_chars:
                collected.append(m)
                collected.append(nxt)
                cur_len += len(surf) + len(nxt.surface())
                idx += 2
                continue

        break

    if not collected:
        return "", "", start + 1, []

    surface = "".join(t.surface() for t in collected)
    reading = "".join((t.reading_form() or "") for t in collected)
    return surface, reading, idx, collected


def _extract_ateji_base(before_text: str, tokenizer: Any) -> str:
    """Extract the exact Japanese noun compound immediately preceding a `（Katakana）` ateji gloss."""
    if not before_text:
        return ""
    # Trim up to the nearest sentence/clause boundary or whitespace
    tail = before_text[-32:]
    parts = _BOUNDARY_BEFORE_ATEJI_RE.split(tail)
    frag = parts[-1] if parts else ""
    if not frag:
        return ""
    # Strip any earlier Hiragana furigana in the preceding fragment
    frag = _strip_hiragana_furigana(frag).strip()
    if not frag:
        return ""

    morphemes = list(tokenizer.tokenize(frag, SplitMode.C))
    if not morphemes:
        return ""

    # Walk backwards from the final token to collect the maximal contiguous noun/compound base
    kept: list[Any] = []
    idx = len(morphemes) - 1
    total_len = 0
    while idx >= 0 and total_len < 16:
        m = morphemes[idx]
        surf = m.surface()
        pos = m.part_of_speech()
        pos0 = pos[0] if pos else ""
        if _is_noun_token(m) or _is_compound_suffix_token(m):
            if _ONLY_HIRAGANA_RE.match(surf):
                break
            kept.append(m)
            total_len += len(surf)
            idx -= 1
            continue
        if _is_prefix_token(m) and kept:
            kept.append(m)
            total_len += len(surf)
            idx -= 1
            continue
        # Handle Kanji verb stem sandwiched in compound (e.g. 人 + 喰い + 草)
        if (
            kept
            and pos0 == "動詞"
            and len(surf) <= 3
            and _HAS_KANJI_RE.search(surf)
            and idx - 1 >= 0
            and (_is_noun_token(morphemes[idx - 1]) or _is_prefix_token(morphemes[idx - 1]))
        ):
            kept.append(m)
            total_len += len(surf)
            idx -= 1
            continue
        # Handle `・` inside base before ateji
        if kept and surf == "・" and idx - 1 >= 0 and _HAS_KANJI_OR_KATA_RE.search(morphemes[idx - 1].surface()):
            kept.append(m)
            total_len += 1
            idx -= 1
            continue
        # Single-token verb nominalized with Katakana ateji (e.g. 観相（イメージ） if tagged as verb/noun)
        if not kept and pos0 in ("名詞", "動詞", "形容詞", "形状詞") and _HAS_KANJI_RE.search(surf) and len(surf) <= 6:
            kept.append(m)
            total_len += len(surf)
        break

    if not kept:
        return ""
    kept.reverse()
    base = "".join(t.surface() for t in kept).strip("・")
    # Remove any leading pure-hiragana stray char if somehow present
    base = re.sub(r"^[\u3040-\u309F]+", "", base)
    return base if base and _HAS_KANJI_OR_KATA_RE.search(base) else ""


class JapanesePlugin(BaseLanguagePlugin):
    """Japanese glossary term extractor built on SudachiPy SplitMode.C with compound nouns, Katakana ateji, and AのB."""

    lang_code = "ja"
    _tokenizer: Any = None

    @classmethod
    def _get_tokenizer(cls) -> Any:
        if cls._tokenizer is None:
            dictionary = Dictionary()
            cls._tokenizer = (
                dictionary.tokenizer()
                if hasattr(dictionary, "tokenizer")
                else dictionary.create()
            )
        return cls._tokenizer

    def clean_for_nlp(self, text: str) -> str:
        # NEVER delete dialogue inside 「...」 — only replace quotation marks with spaces
        text = text.replace("「", " ").replace("」", " ")
        # Strip ONLY Hiragana furigana so Katakana ateji remains intact for Pass 1a!
        return _strip_hiragana_furigana(text)

    def extract_terms(
        self,
        texts: list[str],
        *,
        min_freq: int = 1,
        custom_heads: set[str] | None = None,
        custom_stopwords: set[str] | None = None,
    ) -> list[ExtractedTerm]:
        full_raw = "\n".join(t for t in texts if t)
        if not full_raw.strip():
            return []

        tokenizer = self._get_tokenizer()
        custom_stop_set = (
            {normalize_term_key(s) for s in custom_stopwords if normalize_term_key(s)}
            if custom_stopwords
            else set()
        )
        effective_stopwords = (
            _JA_STOPWORDS | custom_stop_set if custom_stop_set else _JA_STOPWORDS
        )
        extra_heads = {
            normalize_term_key(h)
            for h in (custom_heads or set())
            if normalize_term_key(h)
        }

        bracket_counts: Counter[str] = Counter()
        bracket_originals: dict[str, str] = {}
        in_brackets_keys: set[str] = set()
        ateji_base_keys: set[str] = set()
        readings: dict[str, str] = {}
        suggested_types: dict[str, str] = {}

        # Preserve 「...」 dialogue content; strip ONLY Hiragana furigana so Katakana ateji stays intact
        nlp_with_ateji = self.clean_for_nlp(full_raw)

        # Pass 1a: Katakana Ateji compounds `Base（Katakana）` + Base + standalone Katakana
        for match in _KATA_ATEJI_RE.finditer(nlp_with_ateji):
            kata_raw = match.group(1).strip()
            kata_clean = _clean_katakana_run(kata_raw)
            if not kata_clean:
                continue

            # Always record standalone Katakana gloss (e.g. エンチヤンター, スタツフ, バツドステータス)
            kata_norm = normalize_term_key(kata_clean)
            if kata_norm and kata_norm not in effective_stopwords:
                bracket_counts[kata_norm] += 1
                bracket_originals.setdefault(kata_norm, kata_clean)
                in_brackets_keys.add(kata_norm)

            # Extract exact preceding noun compound base (e.g. 付与術師, 杖, 人喰い草, 棘茨イタチ, 再使用規制時間)
            base = _extract_ateji_base(nlp_with_ateji[: match.start()], tokenizer)
            if base and not _ONLY_HIRAGANA_RE.match(base) and len(base) <= 20:
                full_ateji = f"{base}（{kata_clean}）"
                full_norm = normalize_term_key(full_ateji)
                if full_norm:
                    bracket_counts[full_norm] += 1
                    bracket_originals.setdefault(full_norm, full_ateji)
                    in_brackets_keys.add(full_norm)
                    readings.setdefault(full_norm, kata_clean)

                base_norm = normalize_term_key(base)
                if base_norm and base_norm not in custom_stop_set:
                    # Keep base if >= 2 chars OR 1-char noun with explicit Katakana ateji (e.g. 杖（スタツフ）)
                    if len(base_norm) >= 2 or (
                        _SINGLE_KANJI_RE.match(base_norm)
                        and base_norm not in _JA_STOPWORDS
                    ):
                        bracket_counts[base_norm] += 1
                        bracket_originals.setdefault(base_norm, base)
                        ateji_base_keys.add(base_norm)
                        in_brackets_keys.add(base_norm)
                        readings.setdefault(base_norm, kata_clean)

        # Pass 1b: Special brackets (《》, 〈〉, 『』, 【】, ≪≫, ［］, standalone （）)
        for pattern in _BRACKET_PATTERNS:
            for match in pattern.finditer(nlp_with_ateji):
                inner = match.group(1).strip()
                if not inner or len(inner) > 35 or "。" in inner or "、" in inner:
                    continue
                if _ONLY_DIGITS_PUNCT_RE.match(inner):
                    continue
                # Extract clean version without parenthesized gloss (e.g. 〈人喰い草（トリフイド）〉 -> 人喰い草)
                cleaned_no_gloss = _strip_all_paren_gloss(inner).strip()
                candidates = [cleaned_no_gloss] if cleaned_no_gloss else []
                # Also keep full inner if it had no Katakana ateji (ateji form was already captured by Pass 1a)
                if inner != cleaned_no_gloss and not _KATA_ATEJI_RE.search(inner):
                    candidates.append(inner)
                for cand in candidates:
                    if not cand or len(cand) > 30:
                        continue
                    if _ONLY_HIRAGANA_RE.match(cand) and len(cand) > 12:
                        continue
                    norm = normalize_term_key(cand)
                    if not norm or norm in effective_stopwords:
                        continue
                    bracket_counts[norm] += 1
                    bracket_originals.setdefault(norm, cand)
                    in_brackets_keys.add(norm)

        # Build plain NLP text with parenthesized Katakana glosses replaced by spaces (for clean compound/AのB parsing)
        nlp_plain = _KATA_ATEJI_RE.sub(" ", nlp_with_ateji)

        # Pass 1c: Japanese system labels, rank-tagged skills, game buff suffixes, and user custom_heads
        for pat in (_JA_SYSTEM_LABEL_RE, _JA_RANK_TAGGED_RE):
            for match in pat.finditer(nlp_plain):
                cleaned = match.group(1).strip(" ・:：-―—「」『』【】《》")
                if not cleaned or len(cleaned) < 2 or len(cleaned) > 28 or _ONLY_DIGITS_PUNCT_RE.match(cleaned):
                    continue
                norm = normalize_term_key(cleaned)
                if not norm or norm in effective_stopwords:
                    continue
                bracket_counts[norm] += 1
                bracket_originals.setdefault(norm, cleaned)
                in_brackets_keys.add(norm)

        for match in _JA_GAME_SUFFIX_RE.finditer(nlp_plain):
            cleaned = match.group(0).strip()
            norm = normalize_term_key(cleaned)
            if norm and len(norm) >= 3 and norm not in effective_stopwords:
                bracket_counts[norm] += 1
                bracket_originals.setdefault(norm, cleaned)
                in_brackets_keys.add(norm)

        if extra_heads:
            eh_pat = re.compile(
                r"[\u4E00-\u9FFF\u30A0-\u30FFー]{1,10}(?:"
                + "|".join(re.escape(h) for h in sorted(extra_heads, key=len, reverse=True))
                + r")"
            )
            for match in eh_pat.finditer(nlp_plain):
                cleaned = match.group(0).strip()
                norm = normalize_term_key(cleaned)
                if norm and norm not in effective_stopwords:
                    bracket_counts[norm] += 1
                    bracket_originals.setdefault(norm, cleaned)
                    in_brackets_keys.add(norm)

        # Pass 2: POS-independent continuous Katakana scanner (on nlp_plain so ateji isn't double-counted inconsistently)
        katakana_counts: Counter[str] = Counter()
        katakana_originals: dict[str, str] = {}
        for match in _KATAKANA_RUN_RE.finditer(nlp_plain):
            cleaned = _clean_katakana_run(match.group(0))
            if not cleaned:
                continue
            norm = normalize_term_key(cleaned)
            if not norm or norm in effective_stopwords:
                continue
            katakana_counts[norm] += 1
            katakana_originals.setdefault(norm, cleaned)

        # Pass 3: Common Kanji+Hiragana & Kanji・Katakana lexical compound catchers
        lexical_counts: Counter[str] = Counter()
        lexical_originals: dict[str, str] = {}
        for pat in (_KANJI_HIRA_COMPOUND_RE, _MIXED_DOT_COMPOUND_RE):
            for match in pat.finditer(nlp_plain):
                term = match.group(0).strip()
                norm = normalize_term_key(term)
                if not norm or norm in effective_stopwords:
                    continue
                lexical_counts[norm] += 1
                lexical_originals.setdefault(norm, term)

        # Pass 4: SudachiPy SplitMode.C contiguous noun compounds + `AのB` phrase scanner
        sudachi_counts: Counter[str] = Counter()
        sudachi_originals: dict[str, str] = {}
        no_counts: Counter[str] = Counter()
        no_originals: dict[str, str] = {}

        for chunk in _iter_safe_chunks(nlp_plain):
            if not chunk.strip():
                continue
            morphemes = list(tokenizer.tokenize(chunk, SplitMode.C))
            n = len(morphemes)

            # 4A: Contiguous noun compounds (`_read_noun_compound`)
            i = 0
            while i < n:
                m = morphemes[i]
                if not (_is_noun_token(m) or _is_prefix_token(m)):
                    i += 1
                    continue

                surface, reading, next_i, tokens_used = _read_noun_compound(morphemes, i)
                i = next_i
                if not surface:
                    continue

                norm = normalize_term_key(surface)
                # Pure Katakana runs are already captured intact by Pass 2
                if _ONLY_KATAKANA_RE.match(norm):
                    continue
                in_br = norm in in_brackets_keys
                if _is_valid_term(norm, in_brackets=in_br, stopwords=effective_stopwords):
                    sudachi_counts[norm] += 1
                    sudachi_originals.setdefault(norm, surface)
                    if reading and norm not in readings:
                        readings[norm] = reading
                    # Infer suggested_type from constituent proper-noun tags
                    for tok in tokens_used:
                        tpos = tok.part_of_speech()
                        if len(tpos) > 2 and tpos[1] == "固有名詞":
                            if tpos[2] == "人名":
                                suggested_types.setdefault(norm, "Character")
                            elif tpos[2] == "地名":
                                suggested_types.setdefault(norm, "Place")
                            break

            # 4B: `AのB` (Noun-compound + の + Noun-compound) extractor
            for idx, tok in enumerate(morphemes):
                if tok.surface() != "の" or idx == 0 or idx + 1 >= n:
                    continue
                tpos = tok.part_of_speech()
                if not tpos or tpos[0] != "助詞":
                    continue
                if not _is_noun_token(morphemes[idx - 1]) and not _is_compound_suffix_token(morphemes[idx - 1]):
                    continue
                if not (_is_noun_token(morphemes[idx + 1]) or _is_prefix_token(morphemes[idx + 1])):
                    continue

                # Expand left noun compound backwards
                left_start = idx - 1
                while left_start > 0 and (
                    _is_noun_token(morphemes[left_start - 1])
                    or _is_prefix_token(morphemes[left_start - 1])
                    or (
                        morphemes[left_start - 1].surface() == "・"
                        and left_start - 2 >= 0
                        and _HAS_KANJI_OR_KATA_RE.search(morphemes[left_start - 2].surface())
                    )
                ):
                    left_start -= 1
                left_str = "".join(t.surface() for t in morphemes[left_start:idx]).strip("・")
                if not left_str or len(left_str) > 14 or left_str in _NO_LEFT_STOP:
                    continue
                if _ONLY_HIRAGANA_RE.match(left_str) or not _HAS_KANJI_OR_KATA_RE.search(left_str):
                    continue

                # Expand right noun compound forwards
                right_str, _r_read, right_end_excl, _r_toks = _read_noun_compound(
                    morphemes, idx + 1, max_chars=12
                )
                if not right_str or right_str in _NO_RIGHT_STOP:
                    continue
                if _ONLY_HIRAGANA_RE.match(right_str) or not _HAS_KANJI_OR_KATA_RE.search(right_str):
                    continue

                # Check right boundary: avoid slicing mid-phrase unless followed by punctuation/space/particle/auxiliary
                if right_end_excl < n:
                    nxt = morphemes[right_end_excl]
                    nxt_surf = nxt.surface()
                    nxt_pos0 = nxt.part_of_speech()[0] if nxt.part_of_speech() else ""
                    if not (
                        nxt_surf.isspace()
                        or nxt_surf in "、。！？!?…‥:;」』〉》）】］.,()（）"
                        or nxt_pos0 in ("助詞", "助動詞", "補助記号", "空白")
                    ):
                        continue

                phrase = f"{left_str}の{right_str}"
                if len(phrase) > 24:
                    continue
                p_norm = normalize_term_key(phrase)
                if p_norm and p_norm not in effective_stopwords:
                    no_counts[p_norm] += 1
                    no_originals.setdefault(p_norm, phrase)

        # Keep `AのB` phrases appearing >= 2 times OR ending with a high-signal domain tail (街, 矢, 杖, 薬草園...)
        kept_no_counts: Counter[str] = Counter()
        for p_norm, cnt in no_counts.items():
            right_part = p_norm.rsplit("の", 1)[-1]
            has_domain_tail = any(right_part.endswith(tail) for tail in _JA_NO_COMPOUND_TAILS)
            if cnt >= 2 or has_domain_tail:
                kept_no_counts[p_norm] = cnt

        # Reconcile counts across all passes using max() to avoid double counting
        all_keys = (
            set(bracket_counts)
            | set(katakana_counts)
            | set(lexical_counts)
            | set(sudachi_counts)
            | set(kept_no_counts)
        )

        results: list[ExtractedTerm] = []
        for norm in all_keys:
            in_br = norm in in_brackets_keys
            freq = max(
                bracket_counts.get(norm, 0),
                katakana_counts.get(norm, 0),
                lexical_counts.get(norm, 0),
                sudachi_counts.get(norm, 0),
                kept_no_counts.get(norm, 0),
            )
            if freq < min_freq:
                continue

            # Strict 1-char Kanji gate: allow ONLY inside special brackets, with Katakana ateji, or domain whitelist
            if _SINGLE_KANJI_RE.match(norm):
                if norm in custom_stop_set:
                    continue
                if not (in_br or norm in ateji_base_keys or norm in _JA_ALLOWED_SINGLE_KANJI):
                    continue
            elif not in_br and norm in effective_stopwords:
                continue

            original = (
                bracket_originals.get(norm)
                or no_originals.get(norm)
                or lexical_originals.get(norm)
                or katakana_originals.get(norm)
                or sudachi_originals.get(norm)
                or norm
            )

            results.append(
                ExtractedTerm(
                    source_term=original,
                    normalized_key=norm,
                    freq=freq,
                    reading=readings.get(norm, ""),
                    suggested_type=suggested_types.get(norm, "Concept"),
                    in_brackets=in_br,
                )
            )

        results.sort(key=lambda item: (-item.freq, item.normalized_key))
        return results
