import type { GlossaryHighlightItem } from '../types'

export interface GlossaryTextSegment {
  text: string
  term: GlossaryHighlightItem | null
}

export interface GlossaryMatchSpan {
  start: number
  end: number
  term: GlossaryHighlightItem
}

interface TrieNode {
  children: Map<string, TrieNode>
  term: GlossaryHighlightItem | null
}

export interface CompiledGlossaryMatcher {
  root: TrieNode
  isEnglish: boolean
  termCount: number
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  )
}

/**
 * Compile an unlimited-capacity prefix Trie for fast O(L * maxTermLen) longest-leftmost
 * glossary matching without any 400-term truncation or expensive RegExp recompilation.
 */
export function compileGlossaryMatcher(
  highlights: GlossaryHighlightItem[],
  sourceLang?: string,
): CompiledGlossaryMatcher {
  const isEnglish = (sourceLang || '').toLowerCase() === 'en'
  const root: TrieNode = { children: new Map(), term: null }
  let termCount = 0

  for (let i = 0; i < highlights.length; i++) {
    const item = highlights[i]
    const rawKey = item.source_term
    if (!rawKey) continue
    const key = isEnglish ? rawKey.toLowerCase() : rawKey
    let node = root
    for (let j = 0; j < key.length; j++) {
      const ch = key[j]
      let next = node.children.get(ch)
      if (!next) {
        next = { children: new Map(), term: null }
        node.children.set(ch, next)
      }
      node = next
    }
    if (!node.term) {
      node.term = item
      termCount += 1
    } else if (node.term.status !== 'approved' && item.status === 'approved') {
      // Prefer approved term if duplicates exist
      node.term = item
    }
  }

  return { root, isEnglish, termCount }
}

/**
 * Find all non-overlapping greedy longest-leftmost glossary spans in `text`.
 */
export function findGlossarySpans(
  text: string,
  matcher: CompiledGlossaryMatcher | null,
): GlossaryMatchSpan[] {
  if (!text || !matcher || matcher.termCount === 0) return []
  const { root, isEnglish } = matcher
  const scanText = isEnglish ? text.toLowerCase() : text
  const len = scanText.length
  const spans: GlossaryMatchSpan[] = []

  let i = 0
  while (i < len) {
    if (isEnglish && i > 0 && isAsciiAlphaNum(text[i - 1])) {
      i += 1
      continue
    }

    let node: TrieNode | undefined = root
    let bestEnd = -1
    let bestTerm: GlossaryHighlightItem | null = null

    for (let j = i; j < len; j++) {
      node = node.children.get(scanText[j])
      if (!node) break
      if (node.term) {
        const candEnd = j + 1
        if (isEnglish) {
          if (candEnd < len && isAsciiAlphaNum(text[candEnd])) {
            continue
          }
          if (
            node.term.source_term.length <= 3 &&
            text.slice(i, candEnd) !== node.term.source_term
          ) {
            continue
          }
        }
        bestEnd = candEnd
        bestTerm = node.term
      }
    }

    if (bestTerm && bestEnd > i) {
      spans.push({ start: i, end: bestEnd, term: bestTerm })
      i = bestEnd
    } else {
      i += 1
    }
  }

  return spans
}

/**
 * Split `text` into plain & glossary-highlighted segments using a precompiled matcher.
 */
export function tokenizeTextWithMatcher(
  text: string,
  matcher: CompiledGlossaryMatcher | null,
): GlossaryTextSegment[] {
  if (!text) return []
  const spans = findGlossarySpans(text, matcher)
  if (spans.length === 0) {
    return [{ text, term: null }]
  }
  const out: GlossaryTextSegment[] = []
  let cursor = 0
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i]
    if (sp.start > cursor) {
      out.push({ text: text.slice(cursor, sp.start), term: null })
    }
    out.push({ text: text.slice(sp.start, sp.end), term: sp.term })
    cursor = sp.end
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), term: null })
  }
  return out
}
