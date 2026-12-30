import {
  AlertTriangle,
  Bold,
  BookCopy,
  BookMarked,
  BookOpen,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Columns2,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  FileStack,
  FileText,
  Image as ImageIcon,
  Italic,
  Link2,
  Loader2,
  Plus,
  Quote,
  Rows3,
  Search,
  SlidersHorizontal,
  Sparkles,
  Unlink2,
  X,
} from 'lucide-react'
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { ActionMenu } from '../components/ActionMenu'
import { ImageShelfPanel } from '../components/ImageShelfPanel'
import { MarkdownPreview } from '../components/MarkdownPreview'
import { SafeReaderView } from '../components/SafeReaderView'
import { TableLoadingBar } from '../components/TableLoadingBar'
import {
  type AlignmentWidgetSpec,
  type EditorSelectionRange,
  type SourceLineViewportAnchor,
  TranslationCodeEditor,
  type TranslationCodeEditorHandle,
} from '../components/TranslationCodeEditor'
import {
  createGlossaryTerm,
  extractErrorMessage,
  fetchChapterProofread,
  fetchGlossary,
  fetchVolumeChapters,
  getVolumeDocxExportUrl,
  getVolumeEpubExportUrl,
  isRequestCanceled,
  retranslateChapterSelection,
  saveChapterTranslation,
  transformQuotesBulk,
} from '../lib/api'
import {
  compileGlossaryMatcher,
  tokenizeTextWithMatcher,
  type GlossaryTextSegment,
} from '../lib/glossaryMatcher'
import {
  getCached,
  invalidateCachePrefix,
  isDataEqual,
  setCached,
} from '../lib/viewCache'
import { useViewportLayout } from '../lib/useViewportLayout'
import {
  type RawAlignmentSpacer,
  alignmentSpacersEqual,
  computeSlotAlignment,
} from '../lib/paragraphAlignment'
import { computeParagraphDiff } from '../lib/paragraphDiff'
import {
  CHANGE_CASE_OPTIONS,
  type ChangeCaseMode,
} from '../lib/vietnameseCase'
import type {
  AppNotification,
  ChapterProofreadData,
  ChapterSummary,
  GlobalSaveState,
  GlossaryHighlightItem,
  GlossaryStatus,
  GlossaryTerm,
  ProofreadJumpTarget,
  ProofreadReturnContext,
  ProofreadSearchSnapshot,
  Series,
  Volume,
  VolumeImageItem,
} from '../types'
import {
  GLOSSARY_STATUS_META,
  TERM_TYPES,
  formatChapterDisplayLabel,
} from '../types'

interface ProofreadTabProps {
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onBackToDashboard: () => void
  initialChapterId?: number | null
  onActiveChapterChange?: (volumeId: number, chapterId: number | null) => void
  onOpenTermInGlossary?: (ctx: ProofreadReturnContext) => void
  restoreContext?: ProofreadReturnContext | null
  onRestoreConsumed?: () => void
  modelOverride?: string
  thinkingLevelOverride?: import('../types').ThinkingLevel | null
  onSaveStateChange?: (state: GlobalSaveState) => void
  onNotifySystem?: (
    item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      dedupeKey?: string
    },
  ) => void
  jumpTarget?: ProofreadJumpTarget | null
  onJumpConsumed?: () => void
  silentReloadToken?: number
  globalSearchOpen?: boolean
  onChapterSaved?: (chapterId: number) => void
  onSelectionContextChange?: (
    ctx: { side: 'raw' | 'translated'; text: string } | null,
  ) => void
}

type SaveState = 'saved' | 'dirty' | 'saving' | 'error'
type LayoutMode = 'split' | 'raw' | 'translated' | 'interleaved'
type RawViewMode = 'reader' | 'markdown'
type QuoteTransformKind =
  | 'double_to_curly'
  | 'curly_to_double'
  | 'single_to_curly'
  | 'curly_to_single'
  | 'jp_to_curly'

interface SearchMatchRange {
  from: number
  to: number
  text: string
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileSearchRegex(
  query: string,
  opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean },
): { re: RegExp | null; error: string | null } {
  if (!query) return { re: null, error: null }
  try {
    let pattern = opts.regex ? query : escapeRegExp(query)
    if (opts.wholeWord) {
      pattern = `(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`
    }
    const flags = opts.caseSensitive ? 'gu' : 'giu'
    return { re: new RegExp(pattern, flags), error: null }
  } catch {
    return { re: null, error: 'Regex không hợp lệ' }
  }
}

function findAllMatches(text: string, re: RegExp | null): SearchMatchRange[] {
  if (!text || !re) return []
  const cloned = new RegExp(re.source, re.flags)
  const matches: SearchMatchRange[] = []
  let m: RegExpExecArray | null
  let guard = 0
  while ((m = cloned.exec(text)) !== null && guard < 20000) {
    guard += 1
    if (m[0].length === 0) {
      cloned.lastIndex += 1
      continue
    }
    matches.push({ from: m.index, to: m.index + m[0].length, text: m[0] })
  }
  return matches
}

function applyPreserveCase(matched: string, replacement: string): string {
  if (!matched || !replacement) return replacement
  const upperMatched = matched.toLocaleUpperCase('vi-VN')
  const lowerMatched = matched.toLocaleLowerCase('vi-VN')
  const hasCasedLetters = upperMatched !== lowerMatched

  if (!hasCasedLetters) return replacement
  if (matched === upperMatched) {
    return replacement.toLocaleUpperCase('vi-VN')
  }
  if (matched === lowerMatched) {
    return replacement.toLocaleLowerCase('vi-VN')
  }

  const chars = Array.from(matched)
  const first = chars[0]
  const rest = chars.slice(1).join('')
  if (
    first === first.toLocaleUpperCase('vi-VN') &&
    first !== first.toLocaleLowerCase('vi-VN') &&
    rest === rest.toLocaleLowerCase('vi-VN')
  ) {
    const repChars = Array.from(replacement)
    if (repChars.length === 0) return replacement
    return (
      repChars[0].toLocaleUpperCase('vi-VN') +
      repChars.slice(1).join('').toLocaleLowerCase('vi-VN')
    )
  }

  // Title Case across words
  const words = matched.split(/\s+/).filter(Boolean)
  const isTitleCase =
    words.length > 1 &&
    words.every((w) => {
      const wc = Array.from(w)
      return wc[0] === wc[0].toLocaleUpperCase('vi-VN')
    })
  if (isTitleCase) {
    return replacement
      .split(/(\s+)/)
      .map((part) => {
        if (!part.trim()) return part
        const pc = Array.from(part)
        return (
          pc[0].toLocaleUpperCase('vi-VN') +
          pc.slice(1).join('').toLocaleLowerCase('vi-VN')
        )
      })
      .join('')
  }

  return replacement
}

function transformQuotes(text: string, kind: QuoteTransformKind): string {
  switch (kind) {
    case 'double_to_curly': {
      let open = true
      return text.replace(/"/g, () => {
        const out = open ? '“' : '”'
        open = !open
        return out
      })
    }
    case 'curly_to_double':
      return text.replace(/[“”]/g, '"')
    case 'single_to_curly': {
      // Preserve intra-word English contractions/apostrophes (e.g. don't) while pairing quotes
      let open = true
      return text.replace(/(?<![A-Za-z])'(?![A-Za-z])|(?<=^|[\s(\[{“—-])'|'(?=$|[\s.,!?;:)\]}”])/g, () => {
        const out = open ? '‘' : '’'
        open = !open
        return out
      })
    }
    case 'curly_to_single':
      return text.replace(/[‘’]/g, "'")
    case 'jp_to_curly':
      return text.replace(/「/g, '“').replace(/」/g, '”')
  }
}

type RawSegment = GlossaryTextSegment

const RAW_IMG_DECO_RE =
  /(!\[[^\]\n]*\])(\((?:images\/[^/\s)]+|\/api\/media\/vol_\d+\/[^/\s)]+|https?:\/\/[^\s)]+)\))/g

interface RawLineSearchSpan {
  start: number
  end: number
  matchIdx: number
}

interface RawMarkdownLineData {
  lineNumber: number
  paraIdx: number | null
  rawText: string
  segments: RawSegment[]
}

interface RawMarkdownLineRowProps {
  lineObj: RawMarkdownLineData
  diffInfo?: { severity: 'warning' | 'error'; reason: string }
  isJumpFlashed: boolean
  searchSpans?: RawLineSearchSpan[]
  activeSearchNorm: number
}

const RawMarkdownLineRow = React.memo(function RawMarkdownLineRow({
  lineObj,
  diffInfo,
  isJumpFlashed,
  searchSpans,
  activeSearchNorm,
}: RawMarkdownLineRowProps) {
  if (lineObj.segments.length === 0) {
    return (
      <div
        data-raw-line={lineObj.lineNumber}
        data-source-line={lineObj.lineNumber}
        className="flex items-stretch h-[1.75em]"
      >
        <span
          aria-hidden="true"
          className="w-[44px] shrink-0 pr-2.5 mr-2.5 border-r border-slate-200/90 dark:border-zinc-800 select-none"
        />
        <div className="flex-1 min-w-0" />
      </div>
    )
  }

  const diffCls = diffInfo
    ? diffInfo.severity === 'error'
      ? 'shadow-[inset_3px_0_0_rgba(244,63,94,0.85)] bg-rose-500/[0.08] rounded'
      : 'shadow-[inset_3px_0_0_rgba(245,158,11,0.85)] bg-amber-500/[0.08] rounded'
    : ''

  const fullText = lineObj.rawText
  const imageSpans: Array<{ start: number; end: number; part: 'alt' | 'src' }> = []
  if (fullText && fullText.includes('![')) {
    RAW_IMG_DECO_RE.lastIndex = 0
    let im: RegExpExecArray | null
    while ((im = RAW_IMG_DECO_RE.exec(fullText)) !== null) {
      const altStart = im.index
      const altEnd = altStart + im[1].length
      const srcEnd = altEnd + im[2].length
      if (altEnd > altStart) {
        imageSpans.push({ start: altStart, end: altEnd, part: 'alt' })
      }
      if (srcEnd > altEnd) {
        imageSpans.push({ start: altEnd, end: srcEnd, part: 'src' })
      }
    }
  }

  const hasSearch = Boolean(searchSpans && searchSpans.length > 0)
  let bodyContent: React.ReactNode
  if (!hasSearch && imageSpans.length === 0) {
    bodyContent = lineObj.segments.map((seg, idx) =>
      seg.term ? (
        <mark
          key={idx}
          data-glossary-term={seg.term.source_term}
          data-glossary-id={seg.term.id}
          className="rounded px-0.5 bg-amber-200/60 dark:bg-amber-500/25 text-inherit border-b border-amber-500/70 cursor-pointer transition-colors hover:bg-amber-300/80 dark:hover:bg-amber-500/40"
        >
          {seg.text}
        </mark>
      ) : (
        <span key={idx}>{seg.text}</span>
      ),
    )
  } else {
    const glossarySpans: Array<{
      start: number
      end: number
      term: GlossaryHighlightItem | null
    }> = []
    let pos = 0
    for (const seg of lineObj.segments) {
      const end = pos + seg.text.length
      glossarySpans.push({ start: pos, end, term: seg.term ?? null })
      pos = end
    }
    const cutSet = new Set<number>([0, fullText.length])
    for (const g of glossarySpans) {
      cutSet.add(g.start)
      cutSet.add(g.end)
    }
    if (searchSpans) {
      for (const s of searchSpans) {
        cutSet.add(s.start)
        cutSet.add(s.end)
      }
    }
    for (const im of imageSpans) {
      cutSet.add(im.start)
      cutSet.add(im.end)
    }
    const cuts = Array.from(cutSet).sort((a, b) => a - b)
    const nodes: React.ReactNode[] = []
    for (let i = 0; i < cuts.length - 1; i++) {
      const s = cuts[i]
      const e = cuts[i + 1]
      if (e <= s) continue
      const sliceText = fullText.slice(s, e)
      const gSpan = glossarySpans.find((g) => g.start <= s && g.end >= e)
      const mSpan = searchSpans?.find((m) => m.start <= s && m.end >= e)
      const imSpan = imageSpans.find((im) => im.start <= s && im.end >= e)
      let inner: React.ReactNode = sliceText
      if (mSpan) {
        const isFirstChunk = s === mSpan.start
        const isActive = mSpan.matchIdx === activeSearchNorm
        inner = (
          <mark
            data-raw-search-match={isFirstChunk ? mSpan.matchIdx : undefined}
            className={`rounded px-0.5 ${
              isActive
                ? 'bg-orange-400 text-slate-950 ring-2 ring-orange-500'
                : 'bg-yellow-200 dark:bg-yellow-500/40 text-inherit'
            }`}
          >
            {sliceText}
          </mark>
        )
      }
      if (imSpan) {
        nodes.push(
          <span
            key={`u-${i}`}
            data-raw-img-part={imSpan.part}
            className={
              imSpan.part === 'alt'
                ? 'text-sky-600 dark:text-sky-400 font-semibold'
                : 'text-orange-600 dark:text-orange-400 break-all'
            }
          >
            {inner}
          </span>,
        )
      } else if (gSpan?.term) {
        const termObj = gSpan.term
        nodes.push(
          <mark
            key={`u-${i}`}
            data-glossary-term={termObj.source_term}
            data-glossary-id={termObj.id}
            className="rounded px-0.5 bg-amber-200/60 dark:bg-amber-500/25 text-inherit border-b border-amber-500/70 cursor-pointer transition-colors hover:bg-amber-300/80 dark:hover:bg-amber-500/40"
          >
            {inner}
          </mark>,
        )
      } else {
        nodes.push(<React.Fragment key={`u-${i}`}>{inner}</React.Fragment>)
      }
    }
    bodyContent = nodes
  }

  return (
    <div
      data-raw-line={lineObj.lineNumber}
      data-source-line={lineObj.lineNumber}
      data-raw-para-idx={lineObj.paraIdx ?? undefined}
      data-para-idx={lineObj.paraIdx !== null ? lineObj.paraIdx + 1 : undefined}
      title={diffInfo?.reason}
      className={`flex items-stretch transition-colors ${
        isJumpFlashed ? 'bg-indigo-100/80 dark:bg-indigo-500/25 rounded' : ''
      }`}
    >
      <span
        aria-hidden="true"
        className="w-[44px] shrink-0 pr-2.5 mr-2.5 border-r border-slate-200/90 dark:border-zinc-800 text-right font-mono text-[12px] leading-[1.75] text-slate-400 dark:text-zinc-500 select-none"
      >
        {lineObj.paraIdx !== null ? lineObj.paraIdx + 1 : ''}
      </span>
      <div className={`flex-1 min-w-0 break-words ${diffCls}`}>
        {bodyContent}
      </div>
    </div>
  )
})

interface PopoverAnchorRect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

let _sharedMirrorHost: HTMLDivElement | null = null
const _lineTextHeightCache = new Map<string, Map<string, number>>()

function getMirrorHost(): HTMLDivElement {
  if (_sharedMirrorHost && _sharedMirrorHost.isConnected) {
    return _sharedMirrorHost
  }
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.position = 'fixed'
  host.style.top = '-99999px'
  host.style.left = '-99999px'
  host.style.visibility = 'hidden'
  host.style.pointerEvents = 'none'
  host.style.boxSizing = 'border-box'
  host.style.whiteSpace = 'pre-wrap'
  host.style.overflowWrap = 'break-word'
  host.style.wordBreak = 'break-word'
  host.style.padding = '0'
  host.style.margin = '0'
  document.body.appendChild(host)
  _sharedMirrorHost = host
  return host
}

/**
 * Measures the exact pure wrapped DOM height of every line in a text string at a given
 * column width, fontFamily, fontSize, and lineHeight using a reusable hidden mirror node
 * + per-line text->height incremental cache (only measures lines not seen at this bucket).
 */
function measureLinesOffscreen(
  lines: string[],
  opts: { width: number; fontFamily: string; fontSize: number; lineHeight: string },
): Record<number, number> {
  const out: Record<number, number> = {}
  if (typeof document === 'undefined' || opts.width <= 0 || lines.length === 0) {
    return out
  }
  const bucketKey = `${Math.round(opts.width * 2)}|${opts.fontSize}|${opts.lineHeight}|${opts.fontFamily}`
  let bucket = _lineTextHeightCache.get(bucketKey)
  if (!bucket) {
    if (_lineTextHeightCache.size >= 6) {
      const oldest = _lineTextHeightCache.keys().next().value
      if (oldest !== undefined) _lineTextHeightCache.delete(oldest)
    }
    bucket = new Map<string, number>()
    _lineTextHeightCache.set(bucketKey, bucket)
  }

  const missingIndices: number[] = []
  const missingTexts: string[] = []
  const seenMissing = new Map<string, number>()
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]
    const cached = bucket.get(text)
    if (cached !== undefined) {
      out[i + 1] = cached
    } else {
      missingIndices.push(i)
      if (!seenMissing.has(text)) {
        seenMissing.set(text, missingTexts.length)
        missingTexts.push(text)
      }
    }
  }

  if (missingTexts.length > 0) {
    const host = getMirrorHost()
    host.style.width = `${opts.width}px`
    host.style.fontFamily = opts.fontFamily
    host.style.fontSize = `${opts.fontSize}px`
    host.style.lineHeight = opts.lineHeight
    host.textContent = ''

    const frag = document.createDocumentFragment()
    const nodes: HTMLDivElement[] = []
    for (let i = 0; i < missingTexts.length; i++) {
      const div = document.createElement('div')
      div.style.padding = '0'
      div.style.margin = '0'
      const text = missingTexts[i]
      if (text.length === 0) {
        div.appendChild(document.createElement('br'))
      } else {
        div.textContent = text
      }
      nodes.push(div)
      frag.appendChild(div)
    }
    host.appendChild(frag)
    try {
      for (let i = 0; i < nodes.length; i++) {
        const h = nodes[i].getBoundingClientRect().height
        if (h > 0) {
          if (bucket.size >= 4000) {
            bucket.clear()
          }
          bucket.set(missingTexts[i], h)
        }
      }
    } finally {
      host.textContent = ''
    }
    for (const idx of missingIndices) {
      const h = bucket.get(lines[idx])
      if (h && h > 0) out[idx + 1] = h
    }
  }
  return out
}

const PROOFREAD_FONTSIZE_KEY = 'ln-studio-proofread-fontsize'

function loadSavedProofreadFontSize(): number {
  if (typeof window === 'undefined') return 16
  try {
    const raw = window.localStorage.getItem(PROOFREAD_FONTSIZE_KEY)
    if (!raw) return 16
    const n = Number(raw)
    if (Number.isFinite(n)) {
      return Math.max(13, Math.min(22, Math.round(n)))
    }
  } catch {
    // ignore
  }
  return 16
}

const PROOFREAD_SYNC_SCROLL_KEY = 'ln-studio-proofread-sync-scroll'

function loadSavedProofreadSyncScroll(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(PROOFREAD_SYNC_SCROLL_KEY)
    if (raw === '0' || raw === 'false') return false
    if (raw === '1' || raw === 'true') return true
  } catch {
    // ignore
  }
  return true
}

const PROOFREAD_INCLUDE_UNAPPROVED_KEY = 'ln-studio-proofread-include-unapproved'
const PROOFREAD_RAW_VIEW_MODE_KEY = 'ln-studio-proofread-raw-view-mode'
const PROOFREAD_TR_VIEW_MODE_KEY = 'ln-studio-proofread-tr-view-mode'

function loadSavedIncludeUnapproved(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const raw = window.localStorage.getItem(PROOFREAD_INCLUDE_UNAPPROVED_KEY)
    return raw === '1' || raw === 'true'
  } catch {
    return false
  }
}

function loadSavedRawViewMode(): RawViewMode {
  if (typeof window === 'undefined') return 'markdown'
  try {
    const raw = window.localStorage.getItem(PROOFREAD_RAW_VIEW_MODE_KEY)
    if (raw === 'reader' || raw === 'markdown') return raw
  } catch {
    // ignore
  }
  return 'markdown'
}

function loadSavedTrViewMode(): 'edit' | 'preview' {
  if (typeof window === 'undefined') return 'edit'
  try {
    const raw = window.localStorage.getItem(PROOFREAD_TR_VIEW_MODE_KEY)
    if (raw === 'preview' || raw === 'edit') return raw
  } catch {
    // ignore
  }
  return 'edit'
}

interface SavedChapterScroll {
  rawScrollTop: number
  trScrollTop: number
  anchorParaIdx?: number | null
  anchorOffsetPx?: number
}

function loadChapterScrollPositions(
  chapterId: number | null,
  volumeId?: number | null,
): SavedChapterScroll | null {
  if (typeof window === 'undefined' || !chapterId) return null
  try {
    const raw =
      (volumeId
        ? window.sessionStorage.getItem(
            `ln-studio-proofread-scroll:${volumeId}:${chapterId}`,
          )
        : null) ??
      window.sessionStorage.getItem(`ln-studio-proofread-scroll:${chapterId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as {
      rawScrollTop?: unknown
      trScrollTop?: unknown
      anchorParaIdx?: unknown
      anchorOffsetPx?: unknown
    }
    const r = Number(parsed.rawScrollTop)
    const t = Number(parsed.trScrollTop)
    const p =
      parsed.anchorParaIdx !== undefined && parsed.anchorParaIdx !== null
        ? Number(parsed.anchorParaIdx)
        : null
    const off =
      parsed.anchorOffsetPx !== undefined ? Number(parsed.anchorOffsetPx) : 0
    if (Number.isFinite(r) && Number.isFinite(t)) {
      return {
        rawScrollTop: Math.max(0, r),
        trScrollTop: Math.max(0, t),
        anchorParaIdx: p !== null && Number.isFinite(p) && p >= 1 ? p : null,
        anchorOffsetPx: Number.isFinite(off) ? off : 0,
      }
    }
  } catch {
    // ignore
  }
  return null
}

function saveChapterScrollPositions(
  chapterId: number | null,
  rawScrollTop: number,
  trScrollTop: number,
  anchorParaIdx?: number | null,
  anchorOffsetPx?: number,
  volumeId?: number | null,
): void {
  if (typeof window === 'undefined' || !chapterId) return
  try {
    const payload = JSON.stringify({
      rawScrollTop: Math.round(Math.max(0, rawScrollTop)),
      trScrollTop: Math.round(Math.max(0, trScrollTop)),
      anchorParaIdx:
        anchorParaIdx && Number.isFinite(anchorParaIdx) && anchorParaIdx >= 1
          ? Math.round(anchorParaIdx)
          : null,
      anchorOffsetPx: Number.isFinite(anchorOffsetPx ?? 0)
        ? Math.round(anchorOffsetPx ?? 0)
        : 0,
    })
    if (volumeId) {
      window.sessionStorage.setItem(
        `ln-studio-proofread-scroll:${volumeId}:${chapterId}`,
        payload,
      )
    }
    window.sessionStorage.setItem(
      `ln-studio-proofread-scroll:${chapterId}`,
      payload,
    )
  } catch {
    // ignore
  }
}

function loadChapterSearchState(
  chapterId: number | null,
): ProofreadSearchSnapshot | null {
  if (typeof window === 'undefined' || !chapterId) return null
  try {
    const raw = window.sessionStorage.getItem(
      `ln-studio-proofread-search:${chapterId}`,
    )
    if (!raw) return null
    return JSON.parse(raw) as ProofreadSearchSnapshot
  } catch {
    return null
  }
}

function saveChapterSearchState(
  chapterId: number | null,
  snap: ProofreadSearchSnapshot,
): void {
  if (typeof window === 'undefined' || !chapterId) return
  try {
    window.sessionStorage.setItem(
      `ln-studio-proofread-search:${chapterId}`,
      JSON.stringify(snap),
    )
  } catch {
    // ignore
  }
}

function captureDomParaAnchor(
  container: HTMLElement | null,
  root?: HTMLElement | null,
): { paraIdx: number; offsetInViewport: number } | null {
  if (!container) return null
  const host = root ?? container
  const cRect = container.getBoundingClientRect()
  const nodes = host.querySelectorAll<HTMLElement>(
    '[data-para-idx], [data-raw-para-idx]',
  )
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]
    const r = el.getBoundingClientRect()
    if (r.bottom > cRect.top + 4) {
      const p1 = el.dataset.paraIdx ? Number(el.dataset.paraIdx) : NaN
      if (Number.isFinite(p1) && p1 >= 1) {
        return { paraIdx: p1, offsetInViewport: r.top - cRect.top }
      }
      const p0 = el.dataset.rawParaIdx ? Number(el.dataset.rawParaIdx) : NaN
      if (Number.isFinite(p0) && p0 >= 0) {
        return { paraIdx: p0 + 1, offsetInViewport: r.top - cRect.top }
      }
    }
  }
  return null
}

function scrollDomContainerToParaIdx(
  container: HTMLElement | null,
  paraIdx: number,
  opts?: {
    root?: HTMLElement | null
    offsetInViewport?: number
    center?: boolean
  },
): boolean {
  if (!container) return false
  const host = opts?.root ?? container
  const targetPara = Math.max(1, Math.round(paraIdx))
  let target =
    host.querySelector<HTMLElement>(`[data-para-idx="${targetPara}"]`) ??
    host.querySelector<HTMLElement>(`[data-raw-para-idx="${targetPara - 1}"]`)
  if (!target) {
    // Fallback to nearest available paragraph element
    const all = host.querySelectorAll<HTMLElement>(
      '[data-para-idx], [data-raw-para-idx]',
    )
    let best: HTMLElement | null = null
    let bestDist = Infinity
    all.forEach((el) => {
      const val = el.dataset.paraIdx
        ? Number(el.dataset.paraIdx)
        : el.dataset.rawParaIdx
          ? Number(el.dataset.rawParaIdx) + 1
          : NaN
      if (Number.isFinite(val)) {
        const d = Math.abs(val - targetPara)
        if (d < bestDist) {
          bestDist = d
          best = el
        }
      }
    })
    target = best
  }
  if (!target) return false
  const cRect = container.getBoundingClientRect()
  const elRect = target.getBoundingClientRect()
  const desiredOffset = opts?.center
    ? Math.max(130, Math.round(container.clientHeight * 0.45))
    : (opts?.offsetInViewport ?? 0)
  const nextTop = container.scrollTop + (elRect.top - cRect.top) - desiredOffset
  container.scrollTop = Math.max(0, Math.round(nextTop))
  return true
}

function captureDomSourceLineAnchor(
  container: HTMLElement | null,
  root?: HTMLElement | null,
): SourceLineViewportAnchor | null {
  if (!container) return null
  const host = root ?? container
  const cRect = container.getBoundingClientRect()
  const nodes = host.querySelectorAll<HTMLElement>('[data-source-line]')
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]
    const r = el.getBoundingClientRect()
    if (r.bottom > cRect.top + 3) {
      const ln = Number(el.dataset.sourceLine)
      if (Number.isFinite(ln) && ln >= 1) {
        const h = Math.max(1, r.height)
        const scrolledPast = Math.max(0, cRect.top - r.top)
        return {
          sourceLine: ln,
          ratioInBlock: Math.min(1, scrolledPast / h),
          offsetInViewport: r.top - cRect.top,
        }
      }
    }
  }
  return null
}

function scrollDomContainerToSourceLineAnchor(
  container: HTMLElement | null,
  anchor: SourceLineViewportAnchor,
  root?: HTMLElement | null,
): boolean {
  if (!container) return false
  const host = root ?? container
  const targetLine = Math.max(1, Math.round(anchor.sourceLine))
  let target = host.querySelector<HTMLElement>(
    `[data-source-line="${targetLine}"]`,
  )
  if (!target) {
    const all = host.querySelectorAll<HTMLElement>('[data-source-line]')
    let best: HTMLElement | null = null
    let bestDist = Infinity
    all.forEach((el) => {
      const ln = Number(el.dataset.sourceLine)
      if (Number.isFinite(ln)) {
        const d = Math.abs(ln - targetLine)
        if (d < bestDist) {
          bestDist = d
          best = el
        }
      }
    })
    target = best
  }
  if (!target) return false
  const cRect = container.getBoundingClientRect()
  const elRect = target.getBoundingClientRect()
  const extra =
    anchor.ratioInBlock > 0
      ? Math.round(elRect.height * Math.min(1, anchor.ratioInBlock))
      : -Math.max(0, Math.round(anchor.offsetInViewport))
  const nextTop = container.scrollTop + (elRect.top - cRect.top) + extra
  container.scrollTop = Math.max(0, Math.round(nextTop))
  return true
}

function getActiveSearchWidgetClearance(
  container: HTMLElement | null,
  side?: 'raw' | 'translated',
): number {
  let maxWidgetH = 0
  const root = container?.parentElement ?? document
  const selector =
    side === 'raw'
      ? '[aria-label="Hộp tìm kiếm Bản gốc"]'
      : side === 'translated'
        ? '[aria-label="Hộp tìm và thay thế Bản dịch"]'
        : '[role="search"]'
  const widget = root.querySelector<HTMLElement>(selector) ?? document.querySelector<HTMLElement>(selector)
  if (widget) {
    maxWidgetH = Math.max(maxWidgetH, widget.getBoundingClientRect().height)
  }
  return Math.max(136, Math.round(maxWidgetH + 40))
}

function scrollChildIntoLocalContainer(
  container: HTMLElement | null,
  child: HTMLElement | null,
  opts?: { side?: 'raw' | 'translated'; center?: boolean },
) {
  if (!container || !child) return
  const cRect = container.getBoundingClientRect()
  const elRect = child.getBoundingClientRect()
  const minClearance = getActiveSearchWidgetClearance(container, opts?.side)
  const offsetFromTop = Math.max(
    minClearance,
    Math.round(container.clientHeight * (opts?.center === false ? 0.35 : 0.45)),
  )
  const targetTop = container.scrollTop + (elRect.top - cRect.top) - offsetFromTop
  container.scrollTop = Math.max(0, Math.round(targetTop))
}

export function ProofreadTab({
  selectedSeries,
  selectedVolume,
  onBackToDashboard,
  initialChapterId = null,
  onActiveChapterChange,
  onOpenTermInGlossary,
  restoreContext = null,
  onRestoreConsumed,
  modelOverride = '',
  thinkingLevelOverride = null,
  onSaveStateChange,
  onNotifySystem,
  jumpTarget = null,
  onJumpConsumed,
  silentReloadToken = 0,
  globalSearchOpen = false,
  onChapterSaved,
  onSelectionContextChange,
}: ProofreadTabProps) {
  const initialIncludeUnapproved = loadSavedIncludeUnapproved()
  const initialCachedChapters = selectedVolume
    ? getCached<ChapterSummary[]>(`proofread:chapters:${selectedVolume.id}`)
    : undefined
  const resolvedInitialChapterId = (() => {
    if (!initialCachedChapters || initialCachedChapters.length === 0) return null
    if (
      initialChapterId &&
      initialCachedChapters.some((ch) => ch.id === initialChapterId)
    ) {
      return initialChapterId
    }
    return initialCachedChapters[0].id
  })()
  const initialCachedChapterData = resolvedInitialChapterId
    ? getCached<ChapterProofreadData>(
        `proofread:ch:${resolvedInitialChapterId}:${initialIncludeUnapproved ? 'with_translated' : 'approved'}`,
      )
    : undefined

  const [chapters, setChapters] = useState<ChapterSummary[]>(
    () => initialCachedChapters ?? [],
  )
  const [chaptersLoaded, setChaptersLoaded] = useState<boolean>(
    () => initialCachedChapters !== undefined,
  )
  const [activeChapterId, setActiveChapterId] = useState<number | null>(
    () => resolvedInitialChapterId,
  )
  const activeChapterIdRef = useRef<number | null>(resolvedInitialChapterId)
  activeChapterIdRef.current = activeChapterId
  const initialChapterIdRef = useRef<number | null>(initialChapterId)
  initialChapterIdRef.current = initialChapterId
  const [chapterData, setChapterData] = useState<ChapterProofreadData | null>(
    () => initialCachedChapterData ?? null,
  )
  const chapterDataIdRef = useRef<number | null>(
    initialCachedChapterData?.id ?? null,
  )
  chapterDataIdRef.current = chapterData?.id ?? null
  const [externalDocRev, setExternalDocRev] = useState(0)
  const [loadingChapter, setLoadingChapter] = useState(false)
  const chapterLoadSeqRef = useRef(0)
  const chapterAbortRef = useRef<AbortController | null>(null)
  const prevVolumeIdRef = useRef<number | null>(selectedVolume?.id ?? null)

  const viewport = useViewportLayout()
  // Layout & View modes — open Song song from >= 640px (Foldables, Landscape phones, Tablets, Desktop); single-pane on portrait phones (< 640px)
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    restoreContext
      ? restoreContext.layoutMode
      : typeof window !== 'undefined' && window.innerWidth < 640
        ? 'translated'
        : 'split',
  )

  // Keep layoutMode compatible with viewport width transitions (e.g. phone rotation / DevTools resize)
  useEffect(() => {
    if (!viewport.canSideBySideProofread && layoutMode === 'split') {
      setLayoutMode('interleaved')
    } else if (viewport.canSideBySideProofread && layoutMode === 'interleaved') {
      setLayoutMode('split')
    }
  }, [viewport.canSideBySideProofread, layoutMode])
  const [showDiffMarkers, setShowDiffMarkers] = useState(true)
  const [diffIssueCursor, setDiffIssueCursor] = useState(-1)
  const [rawViewMode, setRawViewMode] = useState<RawViewMode>(() =>
    restoreContext ? restoreContext.rawViewMode : loadSavedRawViewMode(),
  )
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>(() =>
    restoreContext?.viewMode ?? loadSavedTrViewMode(),
  )
  const [syncScroll, setSyncScroll] = useState<boolean>(
    loadSavedProofreadSyncScroll,
  )
  const [fontSize, setFontSize] = useState<number>(loadSavedProofreadFontSize)

  useEffect(() => {
    try {
      window.localStorage.setItem(PROOFREAD_RAW_VIEW_MODE_KEY, rawViewMode)
    } catch {
      // ignore
    }
  }, [rawViewMode])

  useEffect(() => {
    try {
      window.localStorage.setItem(PROOFREAD_TR_VIEW_MODE_KEY, viewMode)
    } catch {
      // ignore
    }
  }, [viewMode])

  useEffect(() => {
    try {
      window.localStorage.setItem(PROOFREAD_FONTSIZE_KEY, String(fontSize))
    } catch {
      // ignore
    }
  }, [fontSize])

  useEffect(() => {
    try {
      window.localStorage.setItem(
        PROOFREAD_SYNC_SCROLL_KEY,
        syncScroll ? '1' : '0',
      )
    } catch {
      // ignore
    }
  }, [syncScroll])

  // Paragraph alignment spacers & Phase 2 real-DOM compensation (active in Split + Sync + Markdown + Edit)
  const [rawSpacersByLine, setRawSpacersByLine] = useState<
    Record<number, RawAlignmentSpacer[]>
  >({})
  const [trAlignmentWidgets, setTrAlignmentWidgets] = useState<
    AlignmentWidgetSpec[]
  >([])
  const [rawTopPadPx, setRawTopPadPx] = useState(0)
  const [trTopPadPx, setTrTopPadPx] = useState(0)
  const rawTopPadRef = useRef(0)
  const trTopPadRef = useRef(0)
  const rawSpacersRef = useRef<Record<number, RawAlignmentSpacer[]>>({})
  const trWidgetsRef = useRef<AlignmentWidgetSpec[]>([])
  const rawMeasuredCacheRef = useRef<{
    sig: string
    heights: Record<number, number>
  }>({ sig: '', heights: {} })
  const trMeasuredCacheRef = useRef<{
    sig: string
    heights: Record<number, number>
  }>({ sig: '', heights: {} })
  const alignDebounceTimerRef = useRef<number | null>(null)
  const verifyRafRef = useRef<number | null>(null)
  const verifyCorrectionCountRef = useRef(0)
  const sharedScrollRef = useRef<HTMLDivElement | null>(null)
  const rawContentRef = useRef<HTMLDivElement | null>(null)
  const pendingAnchorRef = useRef<{
    paraIdx: number
    offsetInViewport: number
    fallbackScrollTop: number
  } | null>(null)
  const lastStableAnchorRef = useRef<{
    paraIdx: number
    offsetInViewport: number
    fallbackScrollTop: number
  } | null>(null)
  const lastObservedWidthRef = useRef<number>(0)
  const computeAlignmentSpacersRef = useRef<() => void>(() => {})

  // Synchronized scroll lock refs & scroll persistence refs
  const scrollSyncDriverRef = useRef<'raw' | 'tr' | 'programmatic' | null>(null)
  const scrollSyncTimerRef = useRef<number | null>(null)
  const scrollSaveRafRef = useRef<number | null>(null)
  const lastScrolledSideRef = useRef<'raw' | 'tr'>('raw')
  const pendingScrollRestoreRef = useRef<{
    chapterId: number | null
    rawScrollTop: number
    trScrollTop: number
    anchorParaIdx?: number | null
    anchorOffsetPx?: number
    rawSourceAnchor?: SourceLineViewportAnchor | null
    trSourceAnchor?: SourceLineViewportAnchor | null
    target?: 'both' | 'raw' | 'tr'
  } | null>(
    (() => {
      if (restoreContext) {
        return {
          chapterId: restoreContext.chapterId,
          rawScrollTop: restoreContext.rawScrollTop,
          trScrollTop: restoreContext.trScrollTop,
          anchorParaIdx: restoreContext.anchorParaIdx ?? null,
          anchorOffsetPx: restoreContext.anchorOffsetPx ?? 0,
          target: 'both' as const,
        }
      }
      const savedInit = loadChapterScrollPositions(
        resolvedInitialChapterId,
        selectedVolume?.id ?? null,
      )
      if (
        savedInit &&
        (savedInit.rawScrollTop > 0 ||
          savedInit.trScrollTop > 0 ||
          (savedInit.anchorParaIdx ?? 1) > 1)
      ) {
        return {
          chapterId: resolvedInitialChapterId,
          rawScrollTop: savedInit.rawScrollTop,
          trScrollTop: savedInit.trScrollTop,
          anchorParaIdx: savedInit.anchorParaIdx ?? null,
          anchorOffsetPx: savedInit.anchorOffsetPx ?? 0,
          target: 'both' as const,
        }
      }
      return null
    })(),
  )
  const userInteractedRef = useRef(false)
  const autoSaveTimerRef = useRef<number | null>(null)
  const saveSeqRef = useRef(0)
  const lastSelfSaveRef = useRef<{ chapterId: number | null; at: number }>({
    chapterId: null,
    at: 0,
  })
  const explicitChapterSwitchRef = useRef(false)
  const [jumpFlashRawLine, setJumpFlashRawLine] = useState<number | null>(null)
  const jumpFlashTimerRef = useRef<number | null>(null)

  // Keep layout usable when viewport narrows below 768px (Android / portrait phone)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)')
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        setLayoutMode((prev) => (prev === 'split' ? 'translated' : prev))
      }
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  // Editor & Auto-save state (hydrated from SWR cache to prevent empty editor flash)
  const [draftText, setDraftText] = useState(
    () => initialCachedChapterData?.translated_text ?? '',
  )
  const [savedText, setSavedText] = useState(
    () => initialCachedChapterData?.translated_text ?? '',
  )
  const [draftTitle, setDraftTitle] = useState(
    () => initialCachedChapterData?.translated_title ?? '',
  )
  const [savedTitle, setSavedTitle] = useState(
    () => initialCachedChapterData?.translated_title ?? '',
  )
  const draftTextRef = useRef(draftText)
  draftTextRef.current = draftText
  const savedTextRef = useRef(savedText)
  savedTextRef.current = savedText
  const draftTitleRef = useRef(draftTitle)
  draftTitleRef.current = draftTitle
  const savedTitleRef = useRef(savedTitle)
  savedTitleRef.current = savedTitle
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const pendingJumpRef = useRef<ProofreadJumpTarget | null>(null)
  const [localJumpNonce, setLocalJumpNonce] = useState(0)
  const lastExecutedJumpTokenRef = useRef<number>(0)
  const activeJumpCancelRef = useRef<(() => void) | null>(null)
  const prevSilentReloadRef = useRef<number>(silentReloadToken)
  const rawFindInputRef = useRef<HTMLInputElement | null>(null)

  // Quote transform scope (chapter default, or bulk volume / series)
  const [quoteScope, setQuoteScope] = useState<'chapter' | 'volume' | 'series'>(
    'chapter',
  )
  const [quoteBusy, setQuoteBusy] = useState(false)

  // 2-tier Raw Selection Popover (Quick Glossary Lookup + Quick Add Term)
  const [rawSelPopover, setRawSelPopover] = useState<{
    text: string
    anchorRect: PopoverAnchorRect
    mode: 'actions' | 'lookup' | 'add'
  } | null>(null)
  const [rawLookupLoading, setRawLookupLoading] = useState(false)
  const [rawLookupItems, setRawLookupItems] = useState<GlossaryTerm[]>([])
  const [rawLookupError, setRawLookupError] = useState<string | null>(null)
  const [quickTermForm, setQuickTermForm] = useState<{
    source_term: string
    vi_term: string
    reading: string
    han_viet: string
    english_meaning: string
    term_type: string
    status: GlossaryStatus
  }>({
    source_term: '',
    vi_term: '',
    reading: '',
    han_viet: '',
    english_meaning: '',
    term_type: 'Character',
    status: 'approved',
  })
  const [quickTermSaving, setQuickTermSaving] = useState(false)
  const [quickTermError, setQuickTermError] = useState<string | null>(null)
  const rawSelPopoverRef = useRef<HTMLDivElement | null>(null)
  const [rawSelPopoverPos, setRawSelPopoverPos] = useState<{
    left: number
    top: number
  } | null>(null)

  // In-chapter Search (Left: Bản gốc) — Aa / ab / .* (restored from returnContext / sessionStorage)
  const initialSearchSnap =
    restoreContext?.searchState ??
    loadChapterSearchState(resolvedInitialChapterId)
  const [rawSearchOpen, setRawSearchOpen] = useState(
    () => initialSearchSnap?.rawOpen ?? false,
  )
  const [rawSearchQuery, setRawSearchQuery] = useState(
    () => initialSearchSnap?.rawQuery ?? '',
  )
  const [rawSearchCase, setRawSearchCase] = useState(
    () => initialSearchSnap?.rawCase ?? false,
  )
  const [rawSearchWholeWord, setRawSearchWholeWord] = useState(
    () => initialSearchSnap?.rawWholeWord ?? false,
  )
  const [rawSearchRegex, setRawSearchRegex] = useState(
    () => initialSearchSnap?.rawRegex ?? false,
  )
  const [rawSearchIdx, setRawSearchIdx] = useState(0)
  const [rawMatchCount, setRawMatchCount] = useState(0)
  const rawScrollRef = useRef<HTMLDivElement | null>(null)
  const rawAnchorYRef = useRef<number | null>(null)
  const rawUseAnchorOnNextSearchRef = useRef<boolean>(false)

  // In-chapter Find & Replace (Right: Bản dịch tiếng Việt) — Aa / ab / .* / AB
  const [trSearchOpen, setTrSearchOpen] = useState(
    () => initialSearchSnap?.trOpen ?? false,
  )
  const [trReplaceExpanded, setTrReplaceExpanded] = useState(
    () => initialSearchSnap?.trReplaceExpanded ?? false,
  )
  const [trFind, setTrFind] = useState(() => initialSearchSnap?.trFind ?? '')
  const [trReplace, setTrReplace] = useState(
    () => initialSearchSnap?.trReplace ?? '',
  )
  const [trCase, setTrCase] = useState(() => initialSearchSnap?.trCase ?? false)
  const [trWholeWord, setTrWholeWord] = useState(
    () => initialSearchSnap?.trWholeWord ?? false,
  )
  const [trRegex, setTrRegex] = useState(
    () => initialSearchSnap?.trRegex ?? false,
  )
  const [trPreserveCase, setTrPreserveCase] = useState(
    () => initialSearchSnap?.trPreserveCase ?? false,
  )
  const [trSearchIdx, setTrSearchIdx] = useState(0)
  const [trFindFeedback, setTrFindFeedback] = useState<string | null>(null)
  const trFindFeedbackTimerRef = useRef<number | null>(null)
  const trFindInputRef = useRef<HTMLInputElement | null>(null)
  const trReplaceInputRef = useRef<HTMLInputElement | null>(null)
  const previewScrollRef = useRef<HTMLDivElement | null>(null)
  const hydratedSearchChapterRef = useRef<number | null>(
    resolvedInitialChapterId,
  )

  // Change Case dropdown (Aa ▾) & Secondary tools dropdown (Quotes + Font size) — rendered via Portal
  const [caseMenuOpen, setCaseMenuOpen] = useState(false)
  const caseBtnRef = useRef<HTMLButtonElement | null>(null)
  const casePortalRef = useRef<HTMLDivElement | null>(null)
  const [caseMenuPos, setCaseMenuPos] = useState<{
    left: number
    top: number
    openUp: boolean
  } | null>(null)
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false)
  const [imageShelfOpen, setImageShelfOpen] = useState(false)
  const jumpLockUntilRef = useRef<number>(0)
  const [includeUnapprovedTerms, setIncludeUnapprovedTerms] = useState<boolean>(
    () => initialIncludeUnapproved,
  )
  const includeUnapprovedRef = useRef(includeUnapprovedTerms)
  includeUnapprovedRef.current = includeUnapprovedTerms
  useEffect(() => {
    try {
      window.localStorage.setItem(
        PROOFREAD_INCLUDE_UNAPPROVED_KEY,
        includeUnapprovedTerms ? '1' : '0',
      )
    } catch {
      // ignore
    }
  }, [includeUnapprovedTerms])
  const toolsBtnRef = useRef<HTMLButtonElement | null>(null)
  const toolsPortalRef = useRef<HTMLDivElement | null>(null)
  const [toolsMenuPos, setToolsMenuPos] = useState<{
    left: number
    top: number
    openUp: boolean
  } | null>(null)

  // Smart Portal Glossary Popover state (auto-flips above/below, hoverable + pinnable)
  const [hoveredTerm, setHoveredTerm] = useState<{
    term: GlossaryHighlightItem
    anchorRect: PopoverAnchorRect
    pinned: boolean
  } | null>(null)
  const [popoverPos, setPopoverPos] = useState<{
    left: number
    top: number
    placement: 'above' | 'below'
  } | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const hoverCloseTimerRef = useRef<number | null>(null)

  // CodeMirror 6 editor handle & selection state for "Dịch lại đoạn đang bôi đen"
  const editorRef = useRef<TranslationCodeEditorHandle | null>(null)
  const [selectionInfo, setSelectionInfo] = useState<{
    text: string
    side: 'raw' | 'translated'
    start: number
    end: number
  } | null>(null)
  const [retransModalOpen, setRetransModalOpen] = useState(false)
  const [retransInstruction, setRetransInstruction] = useState('')
  const [retransLoading, setRetransLoading] = useState(false)
  const [retransResult, setRetransResult] = useState<string | null>(null)
  const [retransSlot, setRetransSlot] = useState<string | null>(null)

  useEffect(() => {
    if (!retransModalOpen && !imageShelfOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (retransModalOpen && !retransLoading) {
        setRetransModalOpen(false)
      } else if (imageShelfOpen) {
        setImageShelfOpen(false)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [retransModalOpen, retransLoading, imageShelfOpen])

  // Feedback
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  const notify = (msg: string) => {
    if (onNotifySystem) {
      onNotifySystem({ level: 'success', title: 'Hiệu đính', message: msg })
      return
    }
    setToastMsg(msg)
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr))
    }, 4000)
  }

  const showTrFindFeedback = (msg: string) => {
    setTrFindFeedback(msg)
    if (trFindFeedbackTimerRef.current) {
      window.clearTimeout(trFindFeedbackTimerRef.current)
    }
    trFindFeedbackTimerRef.current = window.setTimeout(() => {
      setTrFindFeedback(null)
      trFindFeedbackTimerRef.current = null
    }, 2600)
  }

  const applySearchSnapshot = useCallback((snap: ProofreadSearchSnapshot) => {
    setRawSearchOpen(snap.rawOpen)
    setRawSearchQuery(snap.rawQuery)
    setRawSearchCase(snap.rawCase)
    setRawSearchWholeWord(snap.rawWholeWord)
    setRawSearchRegex(snap.rawRegex)
    setTrSearchOpen(snap.trOpen)
    setTrReplaceExpanded(snap.trReplaceExpanded)
    setTrFind(snap.trFind)
    setTrReplace(snap.trReplace)
    setTrCase(snap.trCase)
    setTrWholeWord(snap.trWholeWord)
    setTrRegex(snap.trRegex)
    setTrPreserveCase(snap.trPreserveCase)
  }, [])

  // Hydrate saved search state when activeChapterId first becomes known (e.g. cold load / tab switch)
  useEffect(() => {
    if (!activeChapterId) return
    if (hydratedSearchChapterRef.current === activeChapterId) return
    hydratedSearchChapterRef.current = activeChapterId
    const saved = loadChapterSearchState(activeChapterId)
    if (saved) {
      applySearchSnapshot(saved)
    }
  }, [activeChapterId, applySearchSnapshot])

  // Persist internal search boxes state to sessionStorage per chapter
  useEffect(() => {
    if (!activeChapterId) return
    saveChapterSearchState(activeChapterId, {
      rawOpen: rawSearchOpen,
      rawQuery: rawSearchQuery,
      rawCase: rawSearchCase,
      rawWholeWord: rawSearchWholeWord,
      rawRegex: rawSearchRegex,
      trOpen: trSearchOpen,
      trReplaceExpanded,
      trFind,
      trReplace,
      trCase,
      trWholeWord,
      trRegex,
      trPreserveCase,
    })
  }, [
    activeChapterId,
    rawSearchOpen,
    rawSearchQuery,
    rawSearchCase,
    rawSearchWholeWord,
    rawSearchRegex,
    trSearchOpen,
    trReplaceExpanded,
    trFind,
    trReplace,
    trCase,
    trWholeWord,
    trRegex,
    trPreserveCase,
  ])

  // Consume return-from-Glossary restoreContext if passed
  useEffect(() => {
    if (!restoreContext) return
    setLayoutMode(restoreContext.layoutMode)
    setRawViewMode(restoreContext.rawViewMode)
    if (restoreContext.viewMode) {
      setViewMode(restoreContext.viewMode)
    }
    if (restoreContext.searchState) {
      applySearchSnapshot(restoreContext.searchState)
    }
    pendingScrollRestoreRef.current = {
      chapterId: restoreContext.chapterId,
      rawScrollTop: restoreContext.rawScrollTop,
      trScrollTop: restoreContext.trScrollTop,
      anchorParaIdx: restoreContext.anchorParaIdx ?? null,
      anchorOffsetPx: restoreContext.anchorOffsetPx ?? 0,
      target: 'both',
    }
    if (
      restoreContext.chapterId !== null &&
      restoreContext.chapterId !== activeChapterId
    ) {
      hydratedSearchChapterRef.current = restoreContext.chapterId
      setActiveChapterId(restoreContext.chapterId)
    }
    onRestoreConsumed?.()
  }, [restoreContext, activeChapterId, onRestoreConsumed, applySearchSnapshot])

  // Position portal menus (Aa & Tools) dynamically so overflow-hidden headers never clip them
  const computePortalMenuPos = useCallback(
    (btn: HTMLButtonElement | null, menuWidth: number, approxHeight: number) => {
      if (!btn) return null
      const r = btn.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const pad = 8
      const gap = 6
      const left = Math.max(pad, Math.min(r.right - menuWidth, vw - menuWidth - pad))
      const spaceBelow = vh - r.bottom - gap - pad
      const spaceAbove = r.top - gap - pad
      const openUp = spaceBelow < approxHeight && spaceAbove > spaceBelow
      const top = openUp ? Math.max(pad, r.top - gap) : r.bottom + gap
      return { left: Math.round(left), top: Math.round(top), openUp }
    },
    [],
  )

  useLayoutEffect(() => {
    if (!caseMenuOpen) {
      setCaseMenuPos(null)
      return
    }
    const update = () => setCaseMenuPos(computePortalMenuPos(caseBtnRef.current, 240, 230))
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [caseMenuOpen, computePortalMenuPos])

  useLayoutEffect(() => {
    if (!toolsMenuOpen) {
      setToolsMenuPos(null)
      return
    }
    const update = () => setToolsMenuPos(computePortalMenuPos(toolsBtnRef.current, 260, 325))
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [toolsMenuOpen, computePortalMenuPos])

  // Close dropdown menus, pinned glossary popover, and Raw selection popover on outside click / Escape
  useEffect(() => {
    if (!toolsMenuOpen && !caseMenuOpen && !hoveredTerm?.pinned && !rawSelPopover) return
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        toolsMenuOpen &&
        !toolsBtnRef.current?.contains(target) &&
        !toolsPortalRef.current?.contains(target)
      ) {
        setToolsMenuOpen(false)
      }
      if (
        caseMenuOpen &&
        !caseBtnRef.current?.contains(target) &&
        !casePortalRef.current?.contains(target)
      ) {
        setCaseMenuOpen(false)
      }
      if (
        hoveredTerm?.pinned &&
        popoverRef.current &&
        !popoverRef.current.contains(target)
      ) {
        setHoveredTerm(null)
      }
      if (
        rawSelPopover &&
        rawSelPopoverRef.current &&
        !rawSelPopoverRef.current.contains(target)
      ) {
        setRawSelPopover(null)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (toolsMenuOpen) setToolsMenuOpen(false)
        if (caseMenuOpen) setCaseMenuOpen(false)
        if (hoveredTerm) setHoveredTerm(null)
        if (rawSelPopover) setRawSelPopover(null)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [toolsMenuOpen, caseMenuOpen, hoveredTerm, rawSelPopover])

  // Position 2-tier Raw selection popover inside viewport cleanly
  useLayoutEffect(() => {
    if (!rawSelPopover) {
      setRawSelPopoverPos(null)
      return
    }
    const pop = rawSelPopoverRef.current
    const popW =
      pop?.offsetWidth || (rawSelPopover.mode === 'actions' ? 275 : 340)
    const popH =
      pop?.offsetHeight ||
      (rawSelPopover.mode === 'actions'
        ? 44
        : rawSelPopover.mode === 'lookup'
          ? 240
          : 340)
    const pad = 12
    const gap = 8
    const { anchorRect } = rawSelPopover
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = Math.max(pad, Math.min(vw - popW - pad, anchorRect.left))
    let top = anchorRect.bottom + gap
    if (top + popH > vh - pad) {
      const aboveTop = anchorRect.top - popH - gap
      top = aboveTop >= pad ? aboveTop : Math.max(pad, vh - popH - pad)
    }
    setRawSelPopoverPos({ left: Math.round(left), top: Math.round(top) })
  }, [rawSelPopover, rawLookupItems.length, rawLookupLoading])

  // Measure real popover dimensions & auto-flip above anchor when near bottom viewport edge
  useLayoutEffect(() => {
    if (!hoveredTerm) {
      setPopoverPos(null)
      return
    }
    const pop = popoverRef.current
    const popW = pop?.offsetWidth || 300
    const popH = pop?.offsetHeight || 170
    const pad = 12
    const gap = 8
    const { anchorRect } = hoveredTerm
    const vw = window.innerWidth
    const vh = window.innerHeight

    let left = Math.max(pad, Math.min(vw - popW - pad, anchorRect.left))
    let top = anchorRect.bottom + gap
    let placement: 'above' | 'below' = 'below'

    if (top + popH > vh - pad) {
      const aboveTop = anchorRect.top - popH - gap
      if (aboveTop >= pad) {
        top = aboveTop
        placement = 'above'
      } else {
        top = Math.max(pad, vh - popH - pad)
        placement = anchorRect.top > vh / 2 ? 'above' : 'below'
      }
    }
    left = Math.round(left)
    top = Math.round(top)
    setPopoverPos({ left, top, placement })
  }, [hoveredTerm])

  useEffect(() => {
    return () => {
      if (scrollSyncTimerRef.current) {
        window.clearTimeout(scrollSyncTimerRef.current)
      }
      if (scrollSaveRafRef.current) {
        window.cancelAnimationFrame(scrollSaveRafRef.current)
      }
      if (hoverCloseTimerRef.current) {
        window.clearTimeout(hoverCloseTimerRef.current)
      }
      if (trFindFeedbackTimerRef.current) {
        window.clearTimeout(trFindFeedbackTimerRef.current)
      }
      if (verifyRafRef.current) {
        window.cancelAnimationFrame(verifyRafRef.current)
      }
      if (jumpFlashTimerRef.current) {
        window.clearTimeout(jumpFlashTimerRef.current)
      }
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current)
      }
      activeJumpCancelRef.current?.()
      activeJumpCancelRef.current = null
    }
  }, [])

  const volumeId = selectedVolume?.id ?? null

  // Load / revalidate chapters cleanly whenever active volume changes (SWR cache prevents flicker on tab switch)
  useEffect(() => {
    chapterLoadSeqRef.current += 1
    chapterAbortRef.current?.abort()
    const volumeChanged = prevVolumeIdRef.current !== volumeId
    prevVolumeIdRef.current = volumeId

    if (!volumeId) {
      setChapters([])
      setChaptersLoaded(true)
      setActiveChapterId(null)
      setChapterData(null)
      setDraftText('')
      setSavedText('')
      setSaveState('saved')
      setSelectionInfo(null)
      setHoveredTerm(null)
      setErrorMsg(null)
      return
    }

    const chListKey = `proofread:chapters:${volumeId}`
    const cachedList = getCached<ChapterSummary[]>(chListKey)
    if (volumeChanged) {
      setSelectionInfo(null)
      setHoveredTerm(null)
      rawSpacersRef.current = {}
      trWidgetsRef.current = []
      rawTopPadRef.current = 0
      trTopPadRef.current = 0
      trMeasuredCacheRef.current = { sig: '', heights: {} }
      setRawSpacersByLine({})
      setTrAlignmentWidgets([])
      setRawTopPadPx(0)
      setTrTopPadPx(0)
      setErrorMsg(null)
      if (cachedList) {
        setChapters(cachedList)
        setChaptersLoaded(true)
        const preferred = initialChapterIdRef.current
        const matched = preferred
          ? cachedList.find((ch) => ch.id === preferred)
          : undefined
        const nextId = matched
          ? matched.id
          : cachedList.length > 0
            ? cachedList[0].id
            : null
        setActiveChapterId(nextId)
        if (nextId) {
          const suffix = includeUnapprovedRef.current
            ? 'with_translated'
            : 'approved'
          const cachedCh = getCached<ChapterProofreadData>(
            `proofread:ch:${nextId}:${suffix}`,
          )
          if (cachedCh) {
            chapterDataIdRef.current = cachedCh.id
            setChapterData(cachedCh)
            setDraftText(cachedCh.translated_text)
            setSavedText(cachedCh.translated_text)
            setDraftTitle(cachedCh.translated_title ?? '')
            setSavedTitle(cachedCh.translated_title ?? '')
            setExternalDocRev((r) => r + 1)
            setSaveState('saved')
          }
        }
      } else {
        setChaptersLoaded(false)
      }
    }

    const ctrl = new AbortController()
    let cancelled = false
    fetchVolumeChapters(volumeId, { signal: ctrl.signal })
      .then((list) => {
        if (cancelled) return
        setCached(chListKey, list)
        setChapters((prev) => (isDataEqual(prev, list) ? prev : list))
        setChaptersLoaded(true)
        const preferred = initialChapterIdRef.current
        const matched = preferred
          ? list.find((ch) => ch.id === preferred)
          : undefined
        const nextId = matched ? matched.id : list.length > 0 ? list[0].id : null
        setActiveChapterId((prevId) => {
          if (prevId !== null && list.some((ch) => ch.id === prevId)) {
            return prevId
          }
          return nextId
        })
        onActiveChapterChange?.(volumeId, nextId)
      })
      .catch((err) => {
        if (!cancelled && !isRequestCanceled(err)) {
          setErrorMsg(extractErrorMessage(err))
        }
      })

    return () => {
      cancelled = true
      ctrl.abort()
    }
  }, [volumeId, onActiveChapterChange])

  const loadChapterData = useCallback(
    async (
      chapterId: number,
      opts?: { silent?: boolean; includeUnapproved?: boolean },
    ) => {
      const silent = Boolean(opts?.silent)
      const useUnapproved =
        opts?.includeUnapproved ?? includeUnapprovedRef.current
      chapterAbortRef.current?.abort()
      const ctrl = new AbortController()
      chapterAbortRef.current = ctrl
      const seq = ++chapterLoadSeqRef.current
      const chKey = `proofread:ch:${chapterId}:${useUnapproved ? 'with_translated' : 'approved'}`
      const alreadyHydratedThisChapter =
        chapterDataIdRef.current === chapterId
      const cached = !silent ? getCached<ChapterProofreadData>(chKey) : undefined
      if (!silent) {
        userInteractedRef.current = false
      }
      const isSameChapterPayload = (
        a: ChapterProofreadData | null,
        b: ChapterProofreadData,
      ) =>
        a !== null &&
        a.id === b.id &&
        a.updated_at === b.updated_at &&
        a.raw_text === b.raw_text &&
        a.translated_text === b.translated_text &&
        a.translated_title === b.translated_title &&
        a.glossary_highlights.length === b.glossary_highlights.length
      if (cached && !alreadyHydratedThisChapter) {
        chapterDataIdRef.current = cached.id
        setChapterData((prev) =>
          isSameChapterPayload(prev, cached) ? prev : cached,
        )
        setDraftText(cached.translated_text)
        setSavedText(cached.translated_text)
        setDraftTitle(cached.translated_title ?? '')
        setSavedTitle(cached.translated_title ?? '')
        setExternalDocRev((r) => r + 1)
        setSaveState('saved')
      }
      if (!silent && !alreadyHydratedThisChapter && !cached) {
        setLoadingChapter(true)
        setSelectionInfo(null)
        setHoveredTerm(null)
        setRawSelPopover(null)
        rawTopPadRef.current = 0
        trTopPadRef.current = 0
        setRawTopPadPx(0)
        setTrTopPadPx(0)
        rawSpacersRef.current = {}
        trWidgetsRef.current = []
        trMeasuredCacheRef.current = { sig: '', heights: {} }
        setRawSpacersByLine({})
        setTrAlignmentWidgets([])
      } else if (!silent) {
        setLoadingChapter(true)
        setSelectionInfo(null)
        setHoveredTerm(null)
        setRawSelPopover(null)
        if (!alreadyHydratedThisChapter) {
          rawTopPadRef.current = 0
          trTopPadRef.current = 0
          setRawTopPadPx(0)
          setTrTopPadPx(0)
        }
      }
      // If cached chapter data is present immediately, schedule synchronous scroll restore BEFORE network finishes
      if (!silent && (cached || alreadyHydratedThisChapter) && !pendingJumpRef.current) {
        if (explicitChapterSwitchRef.current) {
          explicitChapterSwitchRef.current = false
          pendingScrollRestoreRef.current = {
            chapterId,
            rawScrollTop: 0,
            trScrollTop: 0,
            anchorParaIdx: 1,
            anchorOffsetPx: 0,
            target: 'both',
          }
        } else if (
          !pendingScrollRestoreRef.current ||
          (pendingScrollRestoreRef.current.chapterId !== null &&
            pendingScrollRestoreRef.current.chapterId !== chapterId)
        ) {
          const saved = loadChapterScrollPositions(chapterId, volumeId)
          if (saved) {
            pendingScrollRestoreRef.current = {
              chapterId,
              rawScrollTop: saved.rawScrollTop,
              trScrollTop: saved.trScrollTop,
              anchorParaIdx: saved.anchorParaIdx ?? null,
              anchorOffsetPx: saved.anchorOffsetPx ?? 0,
              target: 'both',
            }
          }
        }
      }
      setErrorMsg(null)
      try {
        const data = await fetchChapterProofread(chapterId, {
          signal: ctrl.signal,
          includeUnapproved: useUnapproved,
        })
        if (seq !== chapterLoadSeqRef.current || ctrl.signal.aborted) return
        setCached(chKey, data)
        const isSameLoadedChapter = chapterDataIdRef.current === chapterId
        const userHasUnsavedEdits =
          isSameLoadedChapter &&
          (draftTextRef.current !== savedTextRef.current ||
            draftTitleRef.current !== savedTitleRef.current)
        chapterDataIdRef.current = data.id
        setChapterData((prev) =>
          isSameChapterPayload(prev, data) ? prev : data,
        )
        if (!userHasUnsavedEdits) {
          const textChanged = draftTextRef.current !== data.translated_text
          setDraftText((prev) =>
            prev === data.translated_text ? prev : data.translated_text,
          )
          setSavedText((prev) =>
            prev === data.translated_text ? prev : data.translated_text,
          )
          const nextT = data.translated_title ?? ''
          setDraftTitle((prev) => (prev === nextT ? prev : nextT))
          setSavedTitle((prev) => (prev === nextT ? prev : nextT))
          if (textChanged || !isSameLoadedChapter) {
            setExternalDocRev((r) => r + 1)
          }
          setSaveState('saved')
        }

        // Only queue post-network scroll restore on true cold load (never yank scroll if already hydrated or user scrolled!)
        if (
          !silent &&
          !cached &&
          !alreadyHydratedThisChapter &&
          !userInteractedRef.current &&
          !pendingJumpRef.current
        ) {
          if (explicitChapterSwitchRef.current) {
            explicitChapterSwitchRef.current = false
            pendingScrollRestoreRef.current = {
              chapterId,
              rawScrollTop: 0,
              trScrollTop: 0,
              anchorParaIdx: 1,
              anchorOffsetPx: 0,
              target: 'both',
            }
          } else if (
            !pendingScrollRestoreRef.current ||
            (pendingScrollRestoreRef.current.chapterId !== null &&
              pendingScrollRestoreRef.current.chapterId !== chapterId)
          ) {
            const saved = loadChapterScrollPositions(chapterId, volumeId)
            if (saved) {
              pendingScrollRestoreRef.current = {
                chapterId,
                rawScrollTop: saved.rawScrollTop,
                trScrollTop: saved.trScrollTop,
                anchorParaIdx: saved.anchorParaIdx ?? null,
                anchorOffsetPx: saved.anchorOffsetPx ?? 0,
                target: 'both',
              }
            }
          }
        }
      } catch (err) {
        if (isRequestCanceled(err) || seq !== chapterLoadSeqRef.current) return
        setErrorMsg(extractErrorMessage(err))
      } finally {
        if (!silent && seq === chapterLoadSeqRef.current) {
          setLoadingChapter(false)
        }
      }
    },
    [volumeId],
  )

  useEffect(() => {
    if (activeChapterId !== null) {
      void loadChapterData(activeChapterId)
    }
  }, [activeChapterId, loadChapterData])

  // Persist helper (saves translated_text & translated_title together, race-safe against concurrent edits)
  const commitSave = useCallback(
    async (
      chapterId: number,
      textToSave: string,
      titleToSave?: string,
    ) => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current)
        autoSaveTimerRef.current = null
      }
      const effectiveTitle =
        titleToSave !== undefined ? titleToSave : draftTitleRef.current
      const thisSeq = ++saveSeqRef.current
      lastSelfSaveRef.current = { chapterId, at: Date.now() }
      setSaveState('saving')
      try {
        const res = await saveChapterTranslation(
          chapterId,
          textToSave,
          null,
          effectiveTitle,
        )
        lastSelfSaveRef.current = { chapterId, at: Date.now() }
        const persistedTitle = res.translated_title ?? effectiveTitle.trim()
        if (activeChapterIdRef.current === chapterId) {
          savedTextRef.current = textToSave
          savedTitleRef.current = persistedTitle
          setSavedText(textToSave)
          setSavedTitle(persistedTitle)
          const stillClean =
            thisSeq === saveSeqRef.current &&
            draftTextRef.current === textToSave &&
            (draftTitleRef.current === effectiveTitle ||
              draftTitleRef.current === persistedTitle)
          setSaveState(stillClean ? 'saved' : 'dirty')
        }
        setChapterData((prev) => {
          if (!prev || prev.id !== chapterId) return prev
          const updated = {
            ...prev,
            translated_text:
              draftTextRef.current === textToSave
                ? textToSave
                : prev.translated_text,
            translated_title: persistedTitle,
            char_ratio: res.char_ratio,
            status: res.status as ChapterProofreadData['status'],
          }
          const suffix = includeUnapprovedRef.current
            ? 'with_translated'
            : 'approved'
          setCached(
            `proofread:ch:${chapterId}:${suffix}`,
            { ...updated, translated_text: textToSave },
          )
          return updated
        })
        setChapters((prev) =>
          prev.map((ch) =>
            ch.id === chapterId
              ? { ...ch, translated_title: persistedTitle }
              : ch,
          ),
        )
        if (volumeId) {
          invalidateCachePrefix(`translate:${volumeId}`)
          invalidateCachePrefix(`chapters:${volumeId}`)
        }
        onChapterSaved?.(chapterId)
      } catch (err) {
        if (thisSeq === saveSeqRef.current) {
          setSaveState('error')
          setErrorMsg(extractErrorMessage(err))
        }
      }
    },
    [volumeId, onChapterSaved],
  )

  const flushSaveNow = useCallback(() => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
    const chId = activeChapterIdRef.current
    if (chId === null) return
    const curText = draftTextRef.current
    const curTitle = draftTitleRef.current
    if (
      curText !== savedTextRef.current ||
      curTitle !== savedTitleRef.current ||
      saveState === 'dirty' ||
      saveState === 'error'
    ) {
      void commitSave(chId, curText, curTitle)
    }
  }, [commitSave, saveState])

  // Debounced auto-save after 1.5s of idle typing (stored in autoSaveTimerRef so Lưu ngay cancels it cleanly)
  useEffect(() => {
    if (activeChapterId === null) return
    if (draftText === savedText && draftTitle === savedTitle) return

    setSaveState('dirty')
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current)
    }
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null
      const chId = activeChapterIdRef.current
      if (chId !== null) {
        void commitSave(chId, draftTextRef.current, draftTitleRef.current)
      }
    }, 1500)

    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current)
        autoSaveTimerRef.current = null
      }
    }
  }, [draftText, savedText, draftTitle, savedTitle, activeChapterId, commitSave])

  // Sync save state to Global Save Indicator in TopHeader (always ref-fresh, zero stale closure)
  const manualSaveNowRef = useRef<() => void>(() => {})
  manualSaveNowRef.current = flushSaveNow
  useEffect(() => {
    if (!onSaveStateChange) return
    if (saveState === 'saving') {
      onSaveStateChange({ status: 'saving', label: 'Đang lưu...' })
    } else if (saveState === 'dirty') {
      onSaveStateChange({
        status: 'dirty',
        label: 'Chưa lưu · Lưu ngay',
        onSaveNow: () => manualSaveNowRef.current(),
      })
    } else if (saveState === 'error') {
      onSaveStateChange({
        status: 'error',
        label: 'Lỗi lưu',
        onSaveNow: () => manualSaveNowRef.current(),
      })
    } else {
      onSaveStateChange({ status: 'saved', label: 'Đã lưu' })
    }
  }, [saveState, onSaveStateChange])

  // Keyboard Ctrl+S instant save & context-aware Ctrl+F (opens Raw vs Translated find with selected text)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        if (
          activeChapterIdRef.current !== null &&
          (draftTextRef.current !== savedTextRef.current ||
            draftTitleRef.current !== savedTitleRef.current)
        ) {
          e.preventDefault()
          manualSaveNowRef.current()
        }
        return
      }
      // Isolate Ctrl+A inside Raw pane so it only selects Raw text (never sidebar/header/translated)
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
        const activeEl = document.activeElement as HTMLElement | null
        const tag = activeEl?.tagName?.toLowerCase() ?? ''
        const isEditable =
          tag === 'input' ||
          tag === 'textarea' ||
          Boolean(activeEl?.isContentEditable) ||
          Boolean(activeEl?.closest('.cm-editor'))
        if (!isEditable) {
          const winSel = window.getSelection()
          const anchorNode = winSel?.anchorNode ?? activeEl
          const anchorEl =
            anchorNode?.nodeType === Node.ELEMENT_NODE
              ? (anchorNode as HTMLElement)
              : anchorNode?.parentElement ?? null
          const inRaw = Boolean(anchorEl?.closest('[data-proofread-side="raw"]'))
          const targetRawNode = rawContentRef.current ?? rawScrollRef.current
          if ((inRaw || layoutMode === 'raw') && targetRawNode) {
            e.preventDefault()
            const range = document.createRange()
            range.selectNodeContents(targetRawNode)
            winSel?.removeAllRanges()
            winSel?.addRange(range)
            return
          }
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f') {
        const winSel = window.getSelection()
        const activeEl = document.activeElement as HTMLElement | null
        const activeSideHost = activeEl?.closest<HTMLElement>('[data-proofread-side]')
        const selAnchorNode = winSel?.anchorNode ?? null
        const selAnchorEl =
          selAnchorNode?.nodeType === Node.ELEMENT_NODE
            ? (selAnchorNode as HTMLElement)
            : selAnchorNode?.parentElement ?? null
        const selSideHost = selAnchorEl?.closest<HTMLElement>('[data-proofread-side]')
        const activeSide =
          activeSideHost?.dataset.proofreadSide ??
          selSideHost?.dataset.proofreadSide
        const selSide = selSideHost?.dataset.proofreadSide
        const selText = winSel?.toString().trim() ?? ''

        if (activeSide === 'raw' || (layoutMode === 'raw' && activeSide !== 'translated')) {
          e.preventDefault()
          setRawSearchOpen(true)
          if (selSide === 'raw' && selText && !selText.includes('\n') && selText.length <= 80) {
            setRawSearchQuery(selText)
            setRawSearchIdx(0)
          }
          window.requestAnimationFrame(() => {
            rawFindInputRef.current?.focus()
            rawFindInputRef.current?.select()
          })
          return
        }

        if (activeSide === 'translated' || layoutMode !== 'raw') {
          e.preventDefault()
          setTrSearchOpen(true)
          setTrReplaceExpanded(false)
          const cmSel = editorRef.current?.getSelection()
          const chosen =
            (cmSel && cmSel.text.trim()
              ? cmSel.text.trim()
              : selSide === 'translated'
                ? selText
                : '') || ''
          if (chosen && !chosen.includes('\n') && chosen.length <= 80) {
            setTrFind(chosen)
            setTrSearchIdx(0)
          }
          window.requestAnimationFrame(() => {
            trFindInputRef.current?.focus()
            trFindInputRef.current?.select()
          })
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeChapterId, draftText, savedText, draftTitle, savedTitle, commitSave, layoutMode])

  // Compile unlimited prefix-Trie glossary matcher ONCE per (highlights, source_lang)
  const compiledGlossaryMatcher = useMemo(
    () =>
      compileGlossaryMatcher(
        chapterData?.glossary_highlights ?? [],
        selectedSeries?.source_lang,
      ),
    [chapterData?.glossary_highlights, selectedSeries?.source_lang],
  )

  const rawMarkdownLines = useMemo<RawMarkdownLineData[]>(() => {
    if (!chapterData) return []
    const lines = (chapterData.raw_text || '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .split('\n')
    let paraIdx = 0
    return lines.map((line, idx) => {
      const trimmed = line.trim()
      const currentParaIdx = trimmed ? paraIdx++ : null
      return {
        lineNumber: idx + 1,
        paraIdx: currentParaIdx,
        rawText: line,
        segments: trimmed
          ? tokenizeTextWithMatcher(line, compiledGlossaryMatcher)
          : [],
      }
    })
  }, [chapterData?.raw_text, compiledGlossaryMatcher])

  // Real-time paragraph alignment & anomaly analysis (runs in Split mode)
  const diffAnalysis = useMemo(
    () => computeParagraphDiff(chapterData?.raw_text ?? '', draftText),
    [chapterData?.raw_text, draftText],
  )

  // Reset diff jump cursor when chapter changes
  useEffect(() => {
    setDiffIssueCursor(-1)
  }, [activeChapterId])

  // Compile search regexes safely
  const rawSearchCompiled = useMemo(
    () =>
      compileSearchRegex(rawSearchQuery, {
        caseSensitive: rawSearchCase,
        wholeWord: rawSearchWholeWord,
        regex: rawSearchRegex,
      }),
    [rawSearchQuery, rawSearchCase, rawSearchWholeWord, rawSearchRegex],
  )

  const trSearchCompiled = useMemo(
    () =>
      compileSearchRegex(trFind, {
        caseSensitive: trCase,
        wholeWord: trWholeWord,
        regex: trRegex,
      }),
    [trFind, trCase, trWholeWord, trRegex],
  )

  const unifiedScrollActive =
    layoutMode === 'split' &&
    syncScroll &&
    rawViewMode === 'markdown' &&
    viewMode === 'edit'

  const alignmentActive = unifiedScrollActive && Boolean(chapterData)

  const getActiveRawScrollContainer = useCallback((): HTMLElement | null => {
    if (unifiedScrollActive) return sharedScrollRef.current
    return rawScrollRef.current
  }, [unifiedScrollActive])

  const captureViewportAnchor = useCallback(() => {
    const scroller = getActiveRawScrollContainer()
    const rawHost = rawContentRef.current ?? scroller
    if (!scroller || !rawHost) return null
    const cRect = scroller.getBoundingClientRect()
    const paras = rawHost.querySelectorAll<HTMLElement>('[data-raw-para-idx]')
    for (let i = 0; i < paras.length; i++) {
      const el = paras[i]
      const r = el.getBoundingClientRect()
      if (r.bottom > cRect.top + 4) {
        const paraIdx = Number(el.dataset.rawParaIdx)
        if (Number.isFinite(paraIdx)) {
          return {
            paraIdx,
            offsetInViewport: r.top - cRect.top,
            fallbackScrollTop: scroller.scrollTop,
          }
        }
      }
    }
    return {
      paraIdx: -1,
      offsetInViewport: 0,
      fallbackScrollTop: scroller.scrollTop,
    }
  }, [getActiveRawScrollContainer])

  const restoreViewportAnchorIfPending = useCallback(() => {
    const anchor = pendingAnchorRef.current
    if (!anchor) return
    const scroller = getActiveRawScrollContainer()
    const rawHost = rawContentRef.current ?? scroller
    if (!scroller || !rawHost) return
    pendingAnchorRef.current = null
    if (anchor.paraIdx >= 0) {
      const target = rawHost.querySelector<HTMLElement>(
        `[data-raw-para-idx="${anchor.paraIdx}"]`,
      )
      if (target) {
        const cRect = scroller.getBoundingClientRect()
        const tRect = target.getBoundingClientRect()
        const delta = tRect.top - cRect.top - anchor.offsetInViewport
        if (Math.abs(delta) > 1) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + delta)
        }
        return
      }
    }
    scroller.scrollTop = Math.max(0, anchor.fallbackScrollTop)
  }, [getActiveRawScrollContainer])

  // Phase 2: Self-verify real DOM Y-positions of visible matched pairs and directly compensate
  // any CM6 virtual heightMap offset above viewport so visible pairs stay within <= 1.5px!
  const verifyAndCompensateAlignmentRef = useRef<() => void>(() => {})

  // Phase 1: Compute exact slot-based paragraph alignment spacers from pure DOM heights + offscreen mirror
  const computeAlignmentSpacers = useCallback(() => {
    if (!alignmentActive || !chapterData) {
      if (
        Object.keys(rawSpacersRef.current).length > 0 ||
        trWidgetsRef.current.length > 0 ||
        rawTopPadRef.current !== 0 ||
        trTopPadRef.current !== 0
      ) {
        rawSpacersRef.current = {}
        trWidgetsRef.current = []
        rawTopPadRef.current = 0
        trTopPadRef.current = 0
        setRawSpacersByLine({})
        setTrAlignmentWidgets([])
        setRawTopPadPx(0)
        setTrTopPadPx(0)
      }
      return
    }
    const rawHost = rawContentRef.current ?? rawScrollRef.current
    const editor = editorRef.current
    if (!rawHost || !editor || rawHost.clientWidth < 100) return

    // 1. Measure pure Raw line heights via cached offscreen mirror + live in-viewport DOM overrides
    //    (avoids 1,261 forced layout reflows on every chapter switch / scroll!)
    const rawLines = rawMarkdownLines.map((l) => l.rawText)
    if (rawLines.length === 0) return
    const rawCS = window.getComputedStyle(rawHost)
    const rawPadL = Number.parseFloat(rawCS.paddingLeft) || 4
    const rawPadR = Number.parseFloat(rawCS.paddingRight) || 18
    // 44px gutter + 10px mr-2.5 = 54px before text body
    const rawTextWidth = Math.max(
      120,
      rawHost.getBoundingClientRect().width - rawPadL - rawPadR - 54,
    )
    const rawWidthBucket = Math.round(rawTextWidth)
    const rawCacheSig = `${chapterData.id}|${fontSize}|${rawWidthBucket}|${rawLines.length}`
    if (rawMeasuredCacheRef.current.sig !== rawCacheSig) {
      rawMeasuredCacheRef.current = { sig: rawCacheSig, heights: {} }
    }
    const rawLineHeights: Record<number, number> = measureLinesOffscreen(
      rawLines,
      {
        width: rawTextWidth,
        fontFamily: rawCS.fontFamily,
        fontSize,
        lineHeight: rawCS.lineHeight || '1.75',
      },
    )
    const rawCachedMap = rawMeasuredCacheRef.current.heights
    for (const key of Object.keys(rawCachedMap)) {
      rawLineHeights[Number(key)] = rawCachedMap[Number(key)]
    }
    // Override only visible viewport Raw lines from live DOM (~35 rows max -> < 1ms)
    const scrollerForRaw = sharedScrollRef.current ?? rawScrollRef.current
    if (scrollerForRaw) {
      const cRect = scrollerForRaw.getBoundingClientRect()
      const rawLineEls =
        rawHost.querySelectorAll<HTMLElement>('[data-raw-line]')
      for (let i = 0; i < rawLineEls.length; i++) {
        const el = rawLineEls[i]
        const r = el.getBoundingClientRect()
        if (r.bottom < cRect.top - 120) continue
        if (r.top > cRect.bottom + 120) break
        const ln = Number(el.dataset.rawLine)
        if (Number.isFinite(ln) && ln >= 1 && r.height > 1) {
          rawLineHeights[ln] = r.height
          rawCachedMap[ln] = r.height
        }
      }
    }

    // 2. Measure ALL Translated line heights using exact width-matched offscreen DOM mirror,
    //    then merge cached & live real CM6 DOM line heights so every visited line is 100% exact
    const trLines = draftText
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .split('\n')
    const contentMetrics = editor.getContentMetrics()
    if (!contentMetrics || contentMetrics.width < 100) return
    const widthBucket = contentMetrics ? Math.round(contentMetrics.width) : 0
    const cacheSig = `${chapterData.id}|${fontSize}|${widthBucket}|${draftText.length}|${trLines.length}`
    if (trMeasuredCacheRef.current.sig !== cacheSig) {
      trMeasuredCacheRef.current = { sig: cacheSig, heights: {} }
    }

    const trLineHeights: Record<number, number> = contentMetrics
      ? measureLinesOffscreen(trLines, {
          width: contentMetrics.width,
          fontFamily: contentMetrics.fontFamily,
          fontSize,
          lineHeight: contentMetrics.lineHeight || '1.75',
        })
      : {}
    // Merge previously observed real CM6 line heights
    const cachedMap = trMeasuredCacheRef.current.heights
    for (const key of Object.keys(cachedMap)) {
      const ln = Number(key)
      trLineHeights[ln] = cachedMap[ln]
    }
    // Override with current live in-viewport real CM6 DOM line heights
    const liveViewportHeights = editor.getViewportTextLineHeights()
    for (const key of Object.keys(liveViewportHeights)) {
      const ln = Number(key)
      trLineHeights[ln] = liveViewportHeights[ln]
      cachedMap[ln] = liveViewportHeights[ln]
    }

    const fallbackLineHeight = fontSize * 1.75
    const result = computeSlotAlignment({
      alignedRows: diffAnalysis.alignedRows,
      rawLineHeights,
      trLineHeights,
      rawTotalLines: rawMarkdownLines.length,
      trTotalLines: trLines.length,
      fallbackLineHeight,
      epsilonPx: 2,
    })

    const changed = !alignmentSpacersEqual(
      rawSpacersRef.current,
      result.rawSpacersByLine,
      trWidgetsRef.current,
      result.trWidgets,
      1,
    )
    if (changed) {
      rawSpacersRef.current = result.rawSpacersByLine
      trWidgetsRef.current = result.trWidgets
      setRawSpacersByLine(result.rawSpacersByLine)
      setTrAlignmentWidgets(result.trWidgets)
    }

    // Schedule Phase 2 real-DOM verification & compensation after React/CM6 commit.
    // Wait 2 rAFs when spacers actually changed so CM6 finishes updating widget heights first.
    if (verifyRafRef.current) {
      window.cancelAnimationFrame(verifyRafRef.current)
    }
    verifyCorrectionCountRef.current = 0
    verifyRafRef.current = window.requestAnimationFrame(() => {
      if (changed) {
        verifyRafRef.current = window.requestAnimationFrame(() => {
          verifyRafRef.current = null
          verifyAndCompensateAlignmentRef.current()
        })
      } else {
        verifyRafRef.current = null
        verifyAndCompensateAlignmentRef.current()
      }
    })
  }, [
    alignmentActive,
    chapterData,
    diffAnalysis.alignedRows,
    draftText,
    fontSize,
    rawMarkdownLines.length,
  ])
  computeAlignmentSpacersRef.current = computeAlignmentSpacers

  verifyAndCompensateAlignmentRef.current = () => {
    if (!alignmentActive || !chapterData) return
    const scroller = sharedScrollRef.current
    const rawHost = rawContentRef.current
    const editor = editorRef.current
    if (!scroller || !rawHost || !editor) return

    // Step 2a: Check if any newly rendered visible CM6 line differs from cached height -> re-run Phase 1 once
    const liveHeights = editor.getViewportTextLineHeights()
    const cachedMap = trMeasuredCacheRef.current.heights
    let foundNewRealHeight = false
    for (const key of Object.keys(liveHeights)) {
      const ln = Number(key)
      const prev = cachedMap[ln]
      if (prev === undefined || Math.abs(prev - liveHeights[ln]) >= 1.5) {
        cachedMap[ln] = liveHeights[ln]
        foundNewRealHeight = true
      }
    }
    if (foundNewRealHeight && verifyCorrectionCountRef.current < 2) {
      verifyCorrectionCountRef.current += 1
      computeAlignmentSpacers()
      return
    }

    // Step 2b: Stateless, idempotent DOM alignment verification.
    // Compare pure unpadded offsets relative to each column's own content top so repeated calls
    // before React commits can NEVER cause positive-feedback drift, and iterating by visible CM6
    // lines guarantees Raw (always mounted) is found even if previously offset.
    if (scroller.scrollTop <= 80) {
      if (rawTopPadRef.current !== 0 || trTopPadRef.current !== 0) {
        rawTopPadRef.current = 0
        trTopPadRef.current = 0
        setRawTopPadPx(0)
        setTrTopPadPx(0)
      }
      restoreViewportAnchorIfPending()
      return
    }

    const cRect = scroller.getBoundingClientRect()
    const trTops = editor.getDomLineTops()
    const trScrollEl = editor.getScrollElement()
    if (!trScrollEl) {
      editor.requestMeasure()
      return
    }

    const rawBaseTop = rawHost.getBoundingClientRect().top
    const trBaseTop = trScrollEl.getBoundingClientRect().top

    let pureDiff: number | null = null
    let matchedRawOffset = 0
    let matchedTrOffset = 0
    for (const row of diffAnalysis.alignedRows) {
      if (row.kind !== 'match' || row.rawLine === null || row.trLine === null) {
        continue
      }
      const trTop = trTops[row.trLine]
      if (trTop === undefined) continue
      if (trTop < cRect.top - 20) continue
      if (trTop > cRect.bottom + 40) break
      const rawEl = rawHost.querySelector<HTMLElement>(
        `[data-raw-line="${row.rawLine}"]`,
      )
      if (!rawEl) continue
      const rawOffset = rawEl.getBoundingClientRect().top - rawBaseTop
      const trOffset = trTop - trBaseTop
      matchedRawOffset = Math.max(0, rawOffset)
      matchedTrOffset = Math.max(0, trOffset)
      pureDiff = Math.round(rawOffset - trOffset)
      break
    }

    // Self-healing white-view guard: if CM6 rendered 0 lines inside the visible viewport
    // (e.g. after returning from Glossary or switching volumes straight to a deep scrollTop where
    // CM6's unvisited virtual heightMap ended above the viewport), anchor off the first visible
    // Raw matched row and query CM6's heightMap directly via getLineTopInContainer -> pulls CM6
    // immediately into viewport at 0px delta!
    if (pureDiff === null) {
      const trBaseInScroller = trBaseTop - cRect.top + scroller.scrollTop
      for (const row of diffAnalysis.alignedRows) {
        if (row.kind !== 'match' || row.rawLine === null || row.trLine === null) {
          continue
        }
        const rawEl = rawHost.querySelector<HTMLElement>(
          `[data-raw-line="${row.rawLine}"]`,
        )
        if (!rawEl) continue
        const rawRect = rawEl.getBoundingClientRect()
        if (rawRect.bottom < cRect.top - 20) continue
        if (rawRect.top > cRect.bottom + 40) break
        const trLineInScroller = editor.getLineTopInContainer(
          row.trLine,
          scroller,
        )
        if (trLineInScroller === null) continue
        const rawOffset = rawRect.top - rawBaseTop
        const trOffset = trLineInScroller - trBaseInScroller
        matchedRawOffset = Math.max(0, rawOffset)
        matchedTrOffset = Math.max(0, trOffset)
        pureDiff = Math.round(rawOffset - trOffset)
        break
      }
      if (pureDiff === null) {
        editor.requestMeasure()
      }
    }

    if (pureDiff !== null) {
      // CM6 heightMap underestimates unvisited wrapped lines above viewport when jumping deep
      // into a long chapter, so positive trTopPadPx can legitimately be up to ~85% of rawOffset,
      // while negative rawTopPadPx is strictly bounded so Raw is never pushed off-screen.
      const minNet = -Math.min(240, Math.round(matchedTrOffset * 0.25))
      const maxNet = Math.max(400, Math.round(matchedRawOffset * 0.85))
      let nextNet = Math.max(minNet, Math.min(maxNet, pureDiff))
      if (Math.abs(nextNet) <= 1) {
        nextNet = 0
      }
      const nextTrPad = Math.max(0, nextNet)
      const nextRawPad = Math.max(0, -nextNet)
      if (
        nextTrPad !== trTopPadRef.current ||
        nextRawPad !== rawTopPadRef.current
      ) {
        trTopPadRef.current = nextTrPad
        rawTopPadRef.current = nextRawPad
        setTrTopPadPx(nextTrPad)
        setRawTopPadPx(nextRawPad)
      } else if (Object.keys(trTops).length === 0) {
        editor.requestMeasure()
      }
    }

    // Step 2c: Restore pending viewport anchor after Replace All / Volume Replace
    restoreViewportAnchorIfPending()
  }

  // Whenever top compensation pad changes, tell CM6 to re-measure its viewport inside sharedScrollRef
  // and run one bounded convergence pass so newly visible lines align within <= 1.5px immediately.
  useEffect(() => {
    if (!alignmentActive) return
    let raf2 = 0
    const raf1 = window.requestAnimationFrame(() => {
      editorRef.current?.requestMeasure()
      raf2 = window.requestAnimationFrame(() => {
        if (verifyCorrectionCountRef.current < 3) {
          verifyCorrectionCountRef.current += 1
          verifyAndCompensateAlignmentRef.current()
        }
      })
    })
    return () => {
      window.cancelAnimationFrame(raf1)
      if (raf2) window.cancelAnimationFrame(raf2)
    }
  }, [alignmentActive, trTopPadPx, rawTopPadPx])

  const scheduleDomAlignmentVerify = useCallback(() => {
    if (!alignmentActive) return
    verifyCorrectionCountRef.current = 0
    if (verifyRafRef.current) {
      window.cancelAnimationFrame(verifyRafRef.current)
    }
    verifyRafRef.current = window.requestAnimationFrame(() => {
      verifyRafRef.current = null
      verifyAndCompensateAlignmentRef.current()
    })
  }, [alignmentActive])

  const scheduleAlignmentRecompute = useCallback(
    (delayMs = 120) => {
      if (!alignmentActive) return
      if (alignDebounceTimerRef.current) {
        window.clearTimeout(alignDebounceTimerRef.current)
      }
      alignDebounceTimerRef.current = window.setTimeout(() => {
        alignDebounceTimerRef.current = null
        computeAlignmentSpacers()
      }, delayMs)
    },
    [alignmentActive, computeAlignmentSpacers],
  )

  // Alignment recomputation on chapter/text/font changes (decoupled from ResizeObserver)
  useEffect(() => {
    if (!alignmentActive) {
      rawSpacersRef.current = {}
      trWidgetsRef.current = []
      rawTopPadRef.current = 0
      trTopPadRef.current = 0
      setRawSpacersByLine({})
      setTrAlignmentWidgets([])
      setRawTopPadPx(0)
      setTrTopPadPx(0)
      return
    }
    const rafId = window.requestAnimationFrame(() => {
      computeAlignmentSpacersRef.current()
    })
    const timer = window.setTimeout(() => {
      computeAlignmentSpacersRef.current()
    }, 180)
    return () => {
      window.cancelAnimationFrame(rafId)
      window.clearTimeout(timer)
      if (alignDebounceTimerRef.current) {
        window.clearTimeout(alignDebounceTimerRef.current)
        alignDebounceTimerRef.current = null
      }
    }
  }, [alignmentActive, computeAlignmentSpacers])

  // Stable ResizeObserver (never recreated per keystroke; preserves reading line on sidebar/window resize)
  useEffect(() => {
    if (!alignmentActive) return
    const watchEl = sharedScrollRef.current ?? rawScrollRef.current
    if (!watchEl) return
    lastObservedWidthRef.current = Math.round(watchEl.getBoundingClientRect().width)
    let timer = 0
    const ro = new ResizeObserver((entries) => {
      const nextWidth = Math.round(
        entries[0]?.contentRect?.width ?? watchEl.getBoundingClientRect().width,
      )
      if (nextWidth < 100 || Math.abs(nextWidth - lastObservedWidthRef.current) < 2) {
        return
      }
      lastObservedWidthRef.current = nextWidth
      if (!pendingAnchorRef.current) {
        pendingAnchorRef.current =
          lastStableAnchorRef.current ?? captureViewportAnchor()
      }
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        computeAlignmentSpacersRef.current()
      }, 120)
    })
    ro.observe(watchEl)
    return () => {
      window.clearTimeout(timer)
      ro.disconnect()
    }
  }, [alignmentActive, captureViewportAnchor])

  // Preserve reading line cleanly when Global Search sidebar opens/closes
  const prevGlobalSearchOpenRef = useRef(globalSearchOpen)
  useEffect(() => {
    if (prevGlobalSearchOpenRef.current === globalSearchOpen) return
    prevGlobalSearchOpenRef.current = globalSearchOpen
    if (!chapterData) return
    const anchor = lastStableAnchorRef.current ?? captureViewportAnchor()
    if (anchor) {
      pendingAnchorRef.current = anchor
    }
    if (!alignmentActive) {
      // Independent panes also re-wrap when width changes -> restore anchor cleanly
      const scroller = getActiveRawScrollContainer()
      const trEl =
        viewMode === 'preview'
          ? previewScrollRef.current
          : editorRef.current?.getScrollElement() ?? null
      const trAnchor =
        viewMode === 'edit'
          ? editorRef.current?.getFirstVisibleParaAnchor(trEl)
          : captureDomParaAnchor(previewScrollRef.current)
      window.requestAnimationFrame(() => {
        if (anchor && anchor.paraIdx >= 0 && scroller) {
          scrollDomContainerToParaIdx(scroller, anchor.paraIdx + 1, {
            root: rawViewMode === 'markdown' ? rawContentRef.current : scroller,
            offsetInViewport: anchor.offsetInViewport,
          })
        }
        if (trAnchor && trAnchor.paraIdx >= 1) {
          if (viewMode === 'edit') {
            editorRef.current?.scrollToParaIdx(trAnchor.paraIdx, trEl, {
              offsetInViewport: trAnchor.offsetInViewport,
            })
          } else if (previewScrollRef.current) {
            scrollDomContainerToParaIdx(previewScrollRef.current, trAnchor.paraIdx, {
              offsetInViewport: trAnchor.offsetInViewport,
            })
          }
        }
      })
    }
  }, [
    globalSearchOpen,
    alignmentActive,
    chapterData,
    captureViewportAnchor,
    getActiveRawScrollContainer,
    rawViewMode,
    viewMode,
  ])

  // Sync actual rendered match count in left Raw pane and scroll active match locally (cursor-aware)
  useEffect(() => {
    const container = getActiveRawScrollContainer()
    const rawHost = rawContentRef.current ?? container
    if (
      !rawSearchOpen ||
      !container ||
      !rawHost ||
      !rawSearchQuery ||
      rawSearchCompiled.error
    ) {
      setRawMatchCount(0)
      return
    }
    const matches = Array.from(
      rawHost.querySelectorAll<HTMLElement>('[data-raw-search-match]'),
    )
    setRawMatchCount(matches.length)
    if (matches.length === 0) return

    if (rawUseAnchorOnNextSearchRef.current && rawAnchorYRef.current !== null) {
      rawUseAnchorOnNextSearchRef.current = false
      const cRect = container.getBoundingClientRect()
      const anchorY = rawAnchorYRef.current
      let chosenIdx = matches.findIndex((el) => {
        const y = el.getBoundingClientRect().top - cRect.top + container.scrollTop
        return y >= anchorY - 4
      })
      if (chosenIdx < 0) chosenIdx = 0
      setRawSearchIdx(chosenIdx)
      scrollChildIntoLocalContainer(container, matches[chosenIdx], { side: 'raw' })
      return
    }

    const clamped =
      ((rawSearchIdx % matches.length) + matches.length) % matches.length
    scrollChildIntoLocalContainer(container, matches[clamped], { side: 'raw' })
  }, [
    rawSearchOpen,
    rawSearchQuery,
    rawSearchCase,
    rawSearchWholeWord,
    rawSearchRegex,
    rawSearchCompiled.error,
    rawSearchIdx,
    rawViewMode,
    chapterData?.id,
    chapterData?.raw_text,
    getActiveRawScrollContainer,
  ])

  // Translation in-chapter search match positions
  const trMatches = useMemo(
    () => findAllMatches(draftText, trSearchCompiled.re),
    [draftText, trSearchCompiled.re],
  )

  const clampedTrIdx =
    trMatches.length > 0
      ? ((trSearchIdx % trMatches.length) + trMatches.length) % trMatches.length
      : -1

  const trSearchHighlightSpec = useMemo(
    () => ({
      ranges: trMatches.map((m) => ({ from: m.from, to: m.to })),
      activeIndex: clampedTrIdx,
    }),
    [trMatches, clampedTrIdx],
  )

  const jumpToTrMatch = useCallback(
    (nextIdx: number, opts?: { focus?: boolean }) => {
      if (trMatches.length === 0) return
      const clamped =
        ((nextIdx % trMatches.length) + trMatches.length) % trMatches.length
      setTrSearchIdx(clamped)
      if (viewMode === 'edit' && editorRef.current) {
        const m = trMatches[clamped]
        const scroller = unifiedScrollActive
          ? sharedScrollRef.current
          : editorRef.current.getScrollElement()
        const minClearance = getActiveSearchWidgetClearance(
          scroller,
          'translated',
        )
        editorRef.current.selectRange(m.from, m.to, {
          focus: opts?.focus ?? false,
          scrollIntoView: false,
        })
        editorRef.current.scrollRangeToSafeView(
          m.from,
          m.to,
          scroller,
          minClearance,
        )
        if (unifiedScrollActive) {
          window.requestAnimationFrame(() => scheduleDomAlignmentVerify())
        }
      } else if (viewMode === 'preview' && previewScrollRef.current) {
        const els = previewScrollRef.current.querySelectorAll<HTMLElement>(
          '[data-search-match]',
        )
        if (els[clamped]) {
          scrollChildIntoLocalContainer(previewScrollRef.current, els[clamped], {
            side: 'translated',
          })
        }
      }
    },
    [trMatches, viewMode, unifiedScrollActive, scheduleDomAlignmentVerify],
  )

  // Cursor-aware forward/backward search in Translated pane
  const navigateTrSearch = useCallback(
    (direction: 1 | -1, keepFindFocus = false) => {
      if (trMatches.length === 0) return
      if (viewMode === 'edit' && editorRef.current) {
        const sel = editorRef.current.getSelection()
        const curMatch = clampedTrIdx >= 0 ? trMatches[clampedTrIdx] : null
        const isAtCurrentMatch =
          curMatch !== null &&
          sel.from === curMatch.from &&
          sel.to === curMatch.to

        if (!isAtCurrentMatch) {
          let targetIdx = 0
          if (direction === 1) {
            const found = trMatches.findIndex((m) => m.from >= sel.to)
            targetIdx = found >= 0 ? found : 0
          } else {
            let found = -1
            for (let i = trMatches.length - 1; i >= 0; i--) {
              if (trMatches[i].to <= sel.from) {
                found = i
                break
              }
            }
            targetIdx = found >= 0 ? found : trMatches.length - 1
          }
          jumpToTrMatch(targetIdx, { focus: !keepFindFocus })
          return
        }
      }
      jumpToTrMatch(clampedTrIdx + direction, { focus: !keepFindFocus })
    },
    [trMatches, clampedTrIdx, viewMode, jumpToTrMatch],
  )

  const computeReplacementForMatch = (matchedText: string): string => {
    let resolved = trReplace
    if (trRegex && trSearchCompiled.re) {
      try {
        const singleFlags = trCase ? 'u' : 'iu'
        const singleRe = new RegExp(trSearchCompiled.re.source, singleFlags)
        resolved = matchedText.replace(singleRe, trReplace)
      } catch {
        resolved = trReplace
      }
    }
    return trPreserveCase
      ? applyPreserveCase(matchedText, resolved)
      : resolved
  }

  const handleTrReplaceOne = () => {
    if (!trFind || trMatches.length === 0 || trSearchCompiled.error) return
    const idx =
      ((trSearchIdx % trMatches.length) + trMatches.length) % trMatches.length
    const m = trMatches[idx]
    const rep = computeReplacementForMatch(m.text)

    // Pre-compute next match position in updated text so we jump smoothly in one step
    const updated = draftText.slice(0, m.from) + rep + draftText.slice(m.to)
    const nextMatches = findAllMatches(updated, trSearchCompiled.re)
    let nextIdx = nextMatches.findIndex((nm) => nm.from >= m.from + rep.length)
    if (nextIdx < 0 && nextMatches.length > 0) {
      nextIdx = 0
    }
    const nextMatch = nextIdx >= 0 ? nextMatches[nextIdx] : null

    if (viewMode === 'edit' && editorRef.current) {
      if (!nextMatch) {
        pendingAnchorRef.current = captureViewportAnchor()
      }
      editorRef.current.replaceRange(m.from, m.to, rep, nextMatch, {
        scrollIntoView: false,
      })
      if (nextMatch) {
        window.requestAnimationFrame(() => {
          const scroller = unifiedScrollActive
            ? sharedScrollRef.current
            : editorRef.current?.getScrollElement()
          const minClearance = getActiveSearchWidgetClearance(
            scroller ?? null,
            'translated',
          )
          editorRef.current?.scrollRangeToSafeView(
            nextMatch.from,
            nextMatch.to,
            scroller,
            minClearance,
          )
          if (unifiedScrollActive) {
            scheduleDomAlignmentVerify()
          }
        })
      }
    } else {
      setDraftText(updated)
      if (nextIdx >= 0 && previewScrollRef.current) {
        window.requestAnimationFrame(() => {
          const els = previewScrollRef.current?.querySelectorAll<HTMLElement>(
            '[data-search-match]',
          )
          if (els && els[nextIdx]) {
            scrollChildIntoLocalContainer(previewScrollRef.current, els[nextIdx], {
              side: 'translated',
            })
          }
        })
      }
    }
    setTrSearchIdx(Math.max(0, nextIdx))
    showTrFindFeedback(
      nextMatches.length > 0
        ? `Đã thay 1 · còn ${nextMatches.length}`
        : 'Đã thay vị trí cuối',
    )
  }

  const handleTrReplaceAll = () => {
    if (!trFind || trMatches.length === 0 || !trSearchCompiled.re) return
    pendingAnchorRef.current =
      lastStableAnchorRef.current ?? captureViewportAnchor()
    const count = trMatches.length
    const changes = trMatches.map((m) => ({
      from: m.from,
      to: m.to,
      insert: computeReplacementForMatch(m.text),
    }))
    if (viewMode === 'edit' && editorRef.current) {
      editorRef.current.replaceMatches(changes)
    } else {
      let nextText = ''
      let cursor = 0
      for (const ch of changes) {
        nextText += draftText.slice(cursor, ch.from) + ch.insert
        cursor = ch.to
      }
      nextText += draftText.slice(cursor)
      setDraftText(nextText)
    }
    setTrSearchIdx(0)
    showTrFindFeedback(`Đã thay ${count} vị trí`)
  }

  // Wrap or unwrap selection with ** (bold) or * (italic) via CodeMirror 6
  const applyMarkdownWrap = useCallback(
    (marker: '**' | '*') => {
      if (viewMode !== 'edit') return
      editorRef.current?.wrapSelection(marker)
    },
    [viewMode],
  )

  const pushQuoteNotification = (
    level: 'info' | 'success' | 'error',
    title: string,
    message: string,
  ) => {
    if (onNotifySystem) {
      onNotifySystem({ level, title, message })
    } else {
      notify(message)
    }
  }

  const handleApplyQuoteTransform = async (
    kind: QuoteTransformKind,
    label: string,
  ) => {
    if (quoteBusy) return
    setToolsMenuOpen(false)

    // Bulk volume / series scope -> execute safely on backend & notify via Notification Center
    if (quoteScope === 'volume' || quoteScope === 'series') {
      if (quoteScope === 'volume' && !selectedVolume) return
      if (quoteScope === 'series' && !selectedSeries) return
      const scopeLabel =
        quoteScope === 'volume' ? 'toàn bộ tập hiện tại' : 'toàn bộ bộ truyện'
      if (activeChapterId !== null && draftText !== savedText) {
        await commitSave(activeChapterId, draftText)
      }
      setQuoteBusy(true)
      try {
        const res = await transformQuotesBulk({
          scope: quoteScope,
          kind,
          volume_id: selectedVolume?.id,
          series_id: selectedSeries?.id,
        })
        invalidateCachePrefix('proofread:')
        invalidateCachePrefix('chapters:')
        invalidateCachePrefix('translate:')
        if (activeChapterId !== null) {
          pendingAnchorRef.current = captureViewportAnchor()
          await loadChapterData(activeChapterId, { silent: true })
        }
        if (res.replacements_count === 0) {
          pushQuoteNotification(
            'info',
            'Đổi dấu ngoặc',
            `Không tìm thấy dấu ngoặc phù hợp trong ${scopeLabel}.`,
          )
        } else {
          pushQuoteNotification(
            'success',
            'Đổi dấu ngoặc hoàn tất',
            `Đã áp dụng “${label}” trên ${res.chapters_modified}/${res.chapters_scanned} chương (${res.replacements_count.toLocaleString('vi-VN')} dấu) trong ${scopeLabel}.`,
          )
        }
      } catch (err) {
        pushQuoteNotification(
          'error',
          'Lỗi đổi dấu ngoặc',
          extractErrorMessage(err),
        )
      } finally {
        setQuoteBusy(false)
      }
      return
    }

    // Chapter scope (prefers active selection if any)
    const trScroller = getTranslatedScrollElement()
    const rawScroller = getActiveRawScrollContainer()
    const savedTrTop = trScroller?.scrollTop ?? 0
    const savedRawTop = rawScroller?.scrollTop ?? 0
    const savedAnchor = captureViewportAnchor()
    const trParaAnchor =
      viewMode === 'edit'
        ? editorRef.current?.getFirstVisibleParaAnchor(trScroller)
        : captureDomParaAnchor(previewScrollRef.current)

    const restoreAfterTransform = () => {
      window.requestAnimationFrame(() => {
        lockScrollDriver('programmatic', 160)
        if (unifiedScrollActive && sharedScrollRef.current) {
          if (savedAnchor && savedAnchor.paraIdx >= 0) {
            scrollDomContainerToParaIdx(
              sharedScrollRef.current,
              savedAnchor.paraIdx + 1,
              {
                root: rawContentRef.current,
                offsetInViewport: savedAnchor.offsetInViewport,
              },
            )
          } else {
            sharedScrollRef.current.scrollTop = savedRawTop
          }
          editorRef.current?.requestMeasure()
          scheduleDomAlignmentVerify()
          return
        }
        if (trScroller) {
          if (trParaAnchor) {
            if (viewMode === 'edit') {
              editorRef.current?.scrollToParaIdx(
                trParaAnchor.paraIdx,
                trScroller,
                {
                  offsetInViewport: trParaAnchor.offsetInViewport,
                },
              )
            } else {
              scrollDomContainerToParaIdx(
                previewScrollRef.current,
                trParaAnchor.paraIdx,
                {
                  offsetInViewport: trParaAnchor.offsetInViewport,
                },
              )
            }
          } else {
            trScroller.scrollTop = savedTrTop
          }
        }
        editorRef.current?.requestMeasure()
      })
    }

    const sel = viewMode === 'edit' ? editorRef.current?.getSelection() : null
    if (sel && sel.to > sel.from) {
      const chunk = draftText.slice(sel.from, sel.to)
      const converted = transformQuotes(chunk, kind)
      if (converted === chunk) {
        pushQuoteNotification(
          'info',
          'Đổi dấu ngoặc',
          'Không tìm thấy dấu ngoặc phù hợp trong đoạn bôi đen.',
        )
        return
      }
      pendingAnchorRef.current = savedAnchor
      editorRef.current?.replaceRange(sel.from, sel.to, converted, null, {
        scrollIntoView: false,
      })
      restoreAfterTransform()
      pushQuoteNotification(
        'success',
        'Đổi dấu ngoặc hoàn tất',
        `Đã áp dụng “${label}” cho đoạn đang bôi đen.`,
      )
    } else {
      const converted = transformQuotes(draftText, kind)
      if (converted === draftText) {
        pushQuoteNotification(
          'info',
          'Đổi dấu ngoặc',
          'Không tìm thấy dấu ngoặc phù hợp trong toàn chương hiện tại.',
        )
        return
      }
      pendingAnchorRef.current = savedAnchor
      if (viewMode === 'edit' && editorRef.current) {
        editorRef.current.replaceDocument(converted, { addToHistory: true })
      } else {
        setDraftText(converted)
      }
      restoreAfterTransform()
      pushQuoteNotification(
        'success',
        'Đổi dấu ngoặc hoàn tất',
        `Đã áp dụng “${label}” cho toàn bộ chương hiện tại.`,
      )
    }
  }

  const activeIndexInList = chapters.findIndex((c) => c.id === activeChapterId)

  const handleSwitchChapter = async (nextChapterId: number) => {
    if (nextChapterId === activeChapterId) return
    if (
      activeChapterId !== null &&
      (draftText !== savedText || draftTitle !== savedTitle)
    ) {
      await commitSave(activeChapterId, draftText, draftTitle)
    }
    // Switching to another chapter resets panes to top while preserving chosen reading/edit modes
    explicitChapterSwitchRef.current = true
    saveChapterScrollPositions(nextChapterId, 0, 0, 1, 0, volumeId)
    lastStableAnchorRef.current = null
    if (sharedScrollRef.current) sharedScrollRef.current.scrollTop = 0
    if (rawScrollRef.current) rawScrollRef.current.scrollTop = 0
    editorRef.current?.setScrollTop(0)
    if (previewScrollRef.current) previewScrollRef.current.scrollTop = 0

    setActiveChapterId(nextChapterId)
    if (volumeId !== null) {
      onActiveChapterChange?.(volumeId, nextChapterId)
    }
  }

  // Capture selection from CodeMirror 6 editor
  const handleEditorSelectionChange = useCallback(
    (sel: EditorSelectionRange | null) => {
      if (sel && sel.text.trim().length >= 2) {
        const cleaned = sel.text.trim()
        setSelectionInfo({
          text: cleaned,
          side: 'translated',
          start: sel.from,
          end: sel.to,
        })
        if (!cleaned.includes('\n') && cleaned.length <= 80) {
          onSelectionContextChange?.({ side: 'translated', text: cleaned })
        }
      }
    },
    [onSelectionContextChange],
  )

  const handleRequestEditorFind = useCallback((withReplace: boolean) => {
    setTrSearchOpen(true)
    setTrReplaceExpanded(withReplace)
    const sel = editorRef.current?.getSelection()
    if (sel && sel.text.trim() && !sel.text.includes('\n') && sel.text.length <= 60) {
      setTrFind(sel.text)
      setTrSearchIdx(0)
    }
    window.requestAnimationFrame(() => {
      if (withReplace) {
        trReplaceInputRef.current?.focus()
      } else {
        trFindInputRef.current?.focus()
      }
    })
  }, [])

  const handleRequestEditorSave = useCallback(() => {
    manualSaveNowRef.current()
  }, [])

  const getTranslatedScrollElement = useCallback((): HTMLElement | null => {
    if (unifiedScrollActive) return sharedScrollRef.current
    if (viewMode === 'preview') return previewScrollRef.current
    return editorRef.current?.getScrollElement() ?? null
  }, [unifiedScrollActive, viewMode])

  const lockScrollDriver = useCallback(
    (driver: 'raw' | 'tr' | 'programmatic', releaseMs = 24) => {
      scrollSyncDriverRef.current = driver
      if (scrollSyncTimerRef.current) {
        window.clearTimeout(scrollSyncTimerRef.current)
      }
      scrollSyncTimerRef.current = window.setTimeout(() => {
        if (scrollSyncDriverRef.current === driver) {
          scrollSyncDriverRef.current = null
        }
        scrollSyncTimerRef.current = null
      }, releaseMs)
    },
    [],
  )

  // Keep viewport anchored at the start of the pasted/inserted block when inserting multi-line text near line 1 (e.g. before ▼1)
  const handleMultiLinePasteNearTop = useCallback(
    (startLine: number) => {
      pendingAnchorRef.current = null
      lastStableAnchorRef.current = null
      jumpLockUntilRef.current = Date.now() + 360
      if (rawTopPadRef.current !== 0 || trTopPadRef.current !== 0) {
        rawTopPadRef.current = 0
        trTopPadRef.current = 0
        setRawTopPadPx(0)
        setTrTopPadPx(0)
      }
      const targetAnchor: SourceLineViewportAnchor = {
        sourceLine: Math.max(1, startLine),
        ratioInBlock: 0,
        offsetInViewport: 0,
      }
      const pinToPasteTop = () => {
        lockScrollDriver('programmatic', 240)
        if (unifiedScrollActive && sharedScrollRef.current) {
          if (startLine <= 1) {
            sharedScrollRef.current.scrollTop = 0
          } else {
            editorRef.current?.scrollToSourceLineAnchor(
              targetAnchor,
              sharedScrollRef.current,
            )
          }
          editorRef.current?.requestMeasure()
        } else if (startLine <= 1) {
          editorRef.current?.setScrollTop(0)
        } else {
          editorRef.current?.scrollToSourceLineAnchor(targetAnchor)
        }
      }
      pinToPasteTop()
      window.requestAnimationFrame(() => {
        pinToPasteTop()
        window.requestAnimationFrame(() => {
          computeAlignmentSpacersRef.current()
          pinToPasteTop()
        })
      })
      window.setTimeout(() => {
        pinToPasteTop()
      }, 180)
    },
    [unifiedScrollActive, lockScrollDriver],
  )

  const scheduleScrollPersist = useCallback(() => {
    if (
      activeChapterId === null ||
      scrollSyncDriverRef.current === 'programmatic'
    ) {
      return
    }
    if (scrollSaveRafRef.current) {
      window.cancelAnimationFrame(scrollSaveRafRef.current)
    }
    scrollSaveRafRef.current = window.requestAnimationFrame(() => {
      scrollSaveRafRef.current = null
      if (unifiedScrollActive && sharedScrollRef.current) {
        const top = sharedScrollRef.current.scrollTop
        const anchor = captureDomParaAnchor(
          sharedScrollRef.current,
          rawContentRef.current,
        )
        if (anchor) {
          lastStableAnchorRef.current = {
            paraIdx: Math.max(0, anchor.paraIdx - 1),
            offsetInViewport: anchor.offsetInViewport,
            fallbackScrollTop: top,
          }
        }
        saveChapterScrollPositions(
          activeChapterId,
          top,
          top,
          anchor?.paraIdx ?? null,
          anchor?.offsetInViewport ?? 0,
          volumeId,
        )
        return
      }
      const rawTop = rawScrollRef.current?.scrollTop ?? 0
      const trEl = getTranslatedScrollElement()
      const trTop = trEl?.scrollTop ?? 0
      const anchor =
        lastScrolledSideRef.current === 'tr'
          ? viewMode === 'edit'
            ? editorRef.current?.getFirstVisibleParaAnchor(trEl)
            : captureDomParaAnchor(previewScrollRef.current)
          : captureDomParaAnchor(rawScrollRef.current, rawContentRef.current)
      if (anchor) {
        lastStableAnchorRef.current = {
          paraIdx: Math.max(0, anchor.paraIdx - 1),
          offsetInViewport: anchor.offsetInViewport,
          fallbackScrollTop: rawTop,
        }
      }
      saveChapterScrollPositions(
        activeChapterId,
        rawTop,
        trTop,
        anchor?.paraIdx ?? null,
        anchor?.offsetInViewport ?? 0,
        volumeId,
      )
    })
  }, [activeChapterId, volumeId, unifiedScrollActive, viewMode, getTranslatedScrollElement])

  // Switch layoutMode (Song song / Bản gốc / Bản dịch / Đan xen) while preserving exact paragraph position
  const handleChangeLayoutMode = useCallback(
    (nextMode: LayoutMode) => {
      if (nextMode === layoutMode) return
      const trEl = getTranslatedScrollElement()
      const currentRawTop = unifiedScrollActive
        ? (sharedScrollRef.current?.scrollTop ?? 0)
        : (rawScrollRef.current?.scrollTop ?? 0)
      const currentTrTop = unifiedScrollActive
        ? currentRawTop
        : (trEl?.scrollTop ?? currentRawTop)
      let anchor: { paraIdx: number; offsetInViewport: number } | null = null
      if (unifiedScrollActive && sharedScrollRef.current) {
        anchor = captureDomParaAnchor(
          sharedScrollRef.current,
          rawContentRef.current,
        )
      } else if (layoutMode === 'translated') {
        anchor =
          viewMode === 'edit'
            ? (editorRef.current?.getFirstVisibleParaAnchor(trEl) ?? null)
            : captureDomParaAnchor(previewScrollRef.current)
      } else {
        anchor = captureDomParaAnchor(
          rawScrollRef.current,
          rawViewMode === 'markdown' ? rawContentRef.current : rawScrollRef.current,
        )
      }
      pendingScrollRestoreRef.current = {
        chapterId: activeChapterId,
        rawScrollTop: currentRawTop,
        trScrollTop: currentTrTop,
        anchorParaIdx: anchor?.paraIdx ?? null,
        anchorOffsetPx: anchor?.offsetInViewport ?? 0,
        target: 'both',
      }
      setLayoutMode(nextMode)
    },
    [
      layoutMode,
      unifiedScrollActive,
      activeChapterId,
      rawViewMode,
      viewMode,
      getTranslatedScrollElement,
    ],
  )

  const handleToggleSyncScroll = useCallback(() => {
    const trEl = getTranslatedScrollElement()
    const currentRawTop = unifiedScrollActive
      ? (sharedScrollRef.current?.scrollTop ?? 0)
      : (rawScrollRef.current?.scrollTop ?? 0)
    const currentTrTop = unifiedScrollActive
      ? (sharedScrollRef.current?.scrollTop ?? 0)
      : (trEl?.scrollTop ?? currentRawTop)

    let anchor: { paraIdx: number; offsetInViewport: number } | null = null
    if (unifiedScrollActive && sharedScrollRef.current) {
      // Turning sync OFF: preserve exact current paragraph for BOTH independent panes
      anchor =
        captureDomParaAnchor(sharedScrollRef.current, rawContentRef.current) ??
        editorRef.current?.getFirstVisibleParaAnchor(sharedScrollRef.current) ??
        null
    } else if (lastScrolledSideRef.current === 'tr') {
      // Turning sync ON after user scrolled Translated pane: anchor BOTH panes to Translated's paragraph!
      anchor =
        viewMode === 'edit'
          ? (editorRef.current?.getFirstVisibleParaAnchor(trEl) ?? null)
          : captureDomParaAnchor(previewScrollRef.current)
    } else {
      // Turning sync ON after user scrolled Raw pane: anchor BOTH panes to Raw's paragraph!
      anchor = captureDomParaAnchor(rawScrollRef.current, rawContentRef.current)
    }

    pendingScrollRestoreRef.current = {
      chapterId: activeChapterId,
      rawScrollTop: currentRawTop,
      trScrollTop: currentTrTop,
      anchorParaIdx: anchor?.paraIdx ?? null,
      anchorOffsetPx: anchor?.offsetInViewport ?? 0,
      target: 'both',
    }
    setSyncScroll((prev) => !prev)
  }, [
    unifiedScrollActive,
    activeChapterId,
    viewMode,
    getTranslatedScrollElement,
  ])

  // Switch Translated viewMode (Soạn thảo <-> Xem trước) while preserving exact data-source-line position
  const handleChangeViewMode = useCallback(
    (nextMode: 'edit' | 'preview') => {
      if (nextMode === viewMode) return
      const trEl = getTranslatedScrollElement()
      const rawScroller = unifiedScrollActive
        ? sharedScrollRef.current
        : rawScrollRef.current
      const trSourceAnchor =
        viewMode === 'edit'
          ? (editorRef.current?.getFirstVisibleSourceLineAnchor(
              unifiedScrollActive ? sharedScrollRef.current : trEl,
            ) ?? null)
          : captureDomSourceLineAnchor(previewScrollRef.current)
      const rawSourceAnchor = captureDomSourceLineAnchor(
        rawScroller,
        rawViewMode === 'markdown' ? rawContentRef.current : rawScroller,
      )
      const anchor =
        viewMode === 'edit'
          ? (editorRef.current?.getFirstVisibleParaAnchor(
              unifiedScrollActive ? sharedScrollRef.current : trEl,
            ) ?? null)
          : captureDomParaAnchor(previewScrollRef.current)
      const rawTop = unifiedScrollActive
        ? (sharedScrollRef.current?.scrollTop ?? 0)
        : (rawScrollRef.current?.scrollTop ?? 0)
      const trTop = unifiedScrollActive
        ? rawTop
        : (trEl?.scrollTop ?? 0)
      userInteractedRef.current = false
      pendingScrollRestoreRef.current = {
        chapterId: activeChapterId,
        rawScrollTop: rawTop,
        trScrollTop: trTop,
        anchorParaIdx: anchor?.paraIdx ?? null,
        anchorOffsetPx: anchor?.offsetInViewport ?? 0,
        rawSourceAnchor,
        trSourceAnchor,
        target: unifiedScrollActive || nextMode === 'edit' ? 'both' : 'tr',
      }
      setViewMode(nextMode)
    },
    [viewMode, rawViewMode, unifiedScrollActive, activeChapterId, getTranslatedScrollElement],
  )

  // Switch Raw viewMode (Markdown <-> Bản đọc) while preserving exact data-source-line position
  const handleChangeRawViewMode = useCallback(
    (nextMode: RawViewMode) => {
      if (nextMode === rawViewMode) return
      const rawScroller = unifiedScrollActive
        ? sharedScrollRef.current
        : rawScrollRef.current
      const trEl = getTranslatedScrollElement()
      const rawSourceAnchor = captureDomSourceLineAnchor(
        rawScroller,
        rawViewMode === 'markdown' ? rawContentRef.current : rawScroller,
      )
      const trSourceAnchor =
        viewMode === 'edit'
          ? (editorRef.current?.getFirstVisibleSourceLineAnchor(
              unifiedScrollActive ? sharedScrollRef.current : trEl,
            ) ?? null)
          : captureDomSourceLineAnchor(previewScrollRef.current)
      const anchor = captureDomParaAnchor(
        rawScroller,
        rawViewMode === 'markdown' ? rawContentRef.current : rawScroller,
      )
      const rawTop = rawScroller?.scrollTop ?? 0
      const trTop = unifiedScrollActive
        ? rawTop
        : (trEl?.scrollTop ?? rawTop)
      userInteractedRef.current = false
      pendingScrollRestoreRef.current = {
        chapterId: activeChapterId,
        rawScrollTop: rawTop,
        trScrollTop: trTop,
        anchorParaIdx: anchor?.paraIdx ?? null,
        anchorOffsetPx: anchor?.offsetInViewport ?? 0,
        rawSourceAnchor,
        trSourceAnchor,
        target: unifiedScrollActive || nextMode === 'markdown' ? 'both' : 'raw',
      }
      setRawViewMode(nextMode)
    },
    [rawViewMode, viewMode, unifiedScrollActive, activeChapterId, getTranslatedScrollElement],
  )

  // Apply pending scroll restoration synchronously before paint (useLayoutEffect -> 0 flash at line 1!)
  useLayoutEffect(() => {
    if (!chapterData || pendingJumpRef.current) return
    const pending = pendingScrollRestoreRef.current
    if (!pending) return
    if (pending.chapterId !== null && pending.chapterId !== chapterData.id) {
      return
    }
    pendingScrollRestoreRef.current = null
    userInteractedRef.current = false

    const apply = (triggerVerify: boolean) => {
      if (pendingJumpRef.current || userInteractedRef.current) return
      lockScrollDriver('programmatic', 220)

      if (unifiedScrollActive && sharedScrollRef.current) {
        const scroller = sharedScrollRef.current
        let positioned = false
        if (pending.rawSourceAnchor) {
          positioned = scrollDomContainerToSourceLineAnchor(
            scroller,
            pending.rawSourceAnchor,
            rawContentRef.current,
          )
        } else if (pending.trSourceAnchor && editorRef.current) {
          positioned = editorRef.current.scrollToSourceLineAnchor(
            pending.trSourceAnchor,
            scroller,
          )
        }
        if (!positioned && pending.anchorParaIdx && pending.anchorParaIdx >= 1) {
          positioned = scrollDomContainerToParaIdx(
            scroller,
            pending.anchorParaIdx,
            {
              root: rawContentRef.current,
              offsetInViewport: pending.anchorOffsetPx ?? 0,
            },
          )
        }
        if (!positioned) {
          scroller.scrollTop = Math.max(0, pending.rawScrollTop)
        }
        editorRef.current?.requestMeasure()
        if (triggerVerify) {
          computeAlignmentSpacers()
          scheduleDomAlignmentVerify()
        }
        return
      }

      // Independent panes (Sync OFF, Reader, Preview, or single-pane)
      const applyRaw = pending.target !== 'tr'
      const applyTr = pending.target !== 'raw'

      if (applyRaw && rawScrollRef.current) {
        const rawRoot =
          rawViewMode === 'markdown' ? rawContentRef.current : rawScrollRef.current
        let positioned = false
        if (pending.rawSourceAnchor) {
          positioned = scrollDomContainerToSourceLineAnchor(
            rawScrollRef.current,
            pending.rawSourceAnchor,
            rawRoot,
          )
        }
        if (!positioned && pending.anchorParaIdx && pending.anchorParaIdx >= 1) {
          positioned = scrollDomContainerToParaIdx(
            rawScrollRef.current,
            pending.anchorParaIdx,
            {
              root: rawRoot,
              offsetInViewport: pending.anchorOffsetPx ?? 0,
            },
          )
        }
        if (!positioned) {
          rawScrollRef.current.scrollTop = Math.max(0, pending.rawScrollTop)
        }
      }

      if (applyTr) {
        const trEl = getTranslatedScrollElement()
        let positioned = false
        if (pending.trSourceAnchor) {
          if (viewMode === 'edit' && editorRef.current) {
            positioned = editorRef.current.scrollToSourceLineAnchor(
              pending.trSourceAnchor,
              trEl,
            )
          } else if (viewMode === 'preview' && previewScrollRef.current) {
            positioned = scrollDomContainerToSourceLineAnchor(
              previewScrollRef.current,
              pending.trSourceAnchor,
            )
          }
        }
        if (!positioned && pending.anchorParaIdx && pending.anchorParaIdx >= 1) {
          if (viewMode === 'edit' && editorRef.current) {
            positioned = editorRef.current.scrollToParaIdx(
              pending.anchorParaIdx,
              trEl,
              { offsetInViewport: pending.anchorOffsetPx ?? 0 },
            )
          } else if (viewMode === 'preview' && previewScrollRef.current) {
            positioned = scrollDomContainerToParaIdx(
              previewScrollRef.current,
              pending.anchorParaIdx,
              { offsetInViewport: pending.anchorOffsetPx ?? 0 },
            )
          }
        }
        if (!positioned && trEl) {
          trEl.scrollTop = Math.max(0, pending.trScrollTop)
          editorRef.current?.requestMeasure()
        }
      }
    }

    // Apply scrollTop synchronously BEFORE browser paint (never block first paint with spacer computation!)
    const isTopReset =
      !pending.rawSourceAnchor &&
      !pending.trSourceAnchor &&
      pending.rawScrollTop <= 0 &&
      pending.trScrollTop <= 0 &&
      (pending.anchorParaIdx ?? 1) <= 1
    apply(false)
    if (isTopReset) {
      return
    }

    const raf1 = window.requestAnimationFrame(() => {
      apply(true)
    })
    const t1 = window.setTimeout(() => {
      apply(true)
    }, 120)
    // Self-healing second pass: guarantee CM6 never stays blank after deep scroll restore
    const t2 = window.setTimeout(() => {
      if (pendingJumpRef.current || userInteractedRef.current) return
      if (unifiedScrollActive && sharedScrollRef.current && editorRef.current) {
        if (editorRef.current.getVisibleLineCount(sharedScrollRef.current) === 0) {
          computeAlignmentSpacers()
          editorRef.current.requestMeasure()
          verifyAndCompensateAlignmentRef.current()
        }
      }
    }, 280)
    return () => {
      window.cancelAnimationFrame(raf1)
      window.clearTimeout(t1)
      window.clearTimeout(t2)
    }
  }, [
    chapterData,
    unifiedScrollActive,
    rawViewMode,
    viewMode,
    layoutMode,
    getTranslatedScrollElement,
    lockScrollDriver,
    computeAlignmentSpacers,
    scheduleDomAlignmentVerify,
  ])

  const markUserInteracted = useCallback(() => {
    userInteractedRef.current = true
  }, [])

  const handleSharedPaneScroll = useCallback(() => {
    if (scrollSyncDriverRef.current !== 'programmatic') {
      userInteractedRef.current = true
    }
    editorRef.current?.requestMeasure()
    scheduleScrollPersist()
    scheduleDomAlignmentVerify()
  }, [scheduleScrollPersist, scheduleDomAlignmentVerify])

  // Silent reload when Global Search / external LAN peer updates a chapter (skip our own recent save echo!)
  useEffect(() => {
    if (silentReloadToken === prevSilentReloadRef.current) return
    prevSilentReloadRef.current = silentReloadToken
    if (activeChapterId !== null) {
      if (
        lastSelfSaveRef.current.chapterId === activeChapterId &&
        Date.now() - lastSelfSaveRef.current.at < 2500
      ) {
        return
      }
      pendingAnchorRef.current = captureViewportAnchor()
      void loadChapterData(activeChapterId, { silent: true })
    }
  }, [silentReloadToken, activeChapterId, captureViewportAnchor, loadChapterData])

  // Accept incoming jump target from GlobalSearchSidebar
  useEffect(() => {
    if (!jumpTarget) return
    // Cancel any pending scroll restore so chapter load NEVER overrides jumpTarget back to top!
    pendingScrollRestoreRef.current = null
    explicitChapterSwitchRef.current = false
    pendingJumpRef.current = jumpTarget
    if (jumpTarget.side === 'raw') {
      if (rawViewMode !== 'markdown') setRawViewMode('markdown')
      if (layoutMode === 'translated') setLayoutMode('split')
    } else {
      if (viewMode !== 'edit') setViewMode('edit')
      if (layoutMode === 'raw') setLayoutMode('split')
    }
    if (jumpTarget.chapterId !== activeChapterId) {
      setActiveChapterId(jumpTarget.chapterId)
      if (volumeId !== null) {
        onActiveChapterChange?.(volumeId, jumpTarget.chapterId)
      }
    }
  }, [
    jumpTarget,
    activeChapterId,
    layoutMode,
    rawViewMode,
    viewMode,
    volumeId,
    onActiveChapterChange,
  ])

  // Execute pending jump once target chapter AND CM6 EditorState are fully ready
  // (1-click guaranteed convergence: aligns spacers first, centers target, selects + flashes range!)
  useEffect(() => {
    const target = pendingJumpRef.current ?? jumpTarget
    if (!target || loadingChapter || !chapterData) return
    if (chapterData.id !== target.chapterId) return
    if (target.token === lastExecutedJumpTokenRef.current) return

    // Cancel any previous in-flight jump BEFORE starting this one; store cleanup in ref so
    // calling onJumpConsumed() (which flips jumpTarget -> null) NEVER cancels this jump!
    activeJumpCancelRef.current?.()
    activeJumpCancelRef.current = null

    const expectedDocKey = `${volumeId ?? 0}:${chapterData.id}`
    let cancelled = false
    let waitRaf = 0
    let waitAttempts = 0
    let innerRaf1 = 0
    let settleTimer = 0

    const performJumpNow = () => {
      if (cancelled) return
      lastExecutedJumpTokenRef.current = target.token
      pendingJumpRef.current = null
      pendingScrollRestoreRef.current = null
      onJumpConsumed?.()

      // Resolve exact line & character range dynamically if jumping from Image Shelf by imageFilename
      let resolvedSide = target.side
      let resolvedLine = target.lineNumber
      let resolvedStart = target.matchStart
      let resolvedEnd = target.matchEnd
      if (target.imageFilename) {
        const fname = target.imageFilename
        const findInText = (txt: string) => {
          const idx = txt.indexOf(fname)
          if (idx < 0) return null
          const lineStart = txt.lastIndexOf('\n', idx) + 1
          const nextNl = txt.indexOf('\n', idx)
          const lineEnd = nextNl >= 0 ? nextNl : txt.length
          let ln = 1
          for (let i = 0; i < lineStart; i++) {
            if (txt.charCodeAt(i) === 10) ln += 1
          }
          return { lineNumber: ln, matchStart: lineStart, matchEnd: lineEnd }
        }
        const trHit = findInText(draftTextRef.current)
        const rawHit = findInText(chapterData.raw_text || '')
        if (target.side === 'translated' && trHit) {
          resolvedSide = 'translated'
          resolvedLine = trHit.lineNumber
          resolvedStart = trHit.matchStart
          resolvedEnd = trHit.matchEnd
        } else if (rawHit) {
          resolvedSide = 'raw'
          resolvedLine = rawHit.lineNumber
          resolvedStart = rawHit.matchStart
          resolvedEnd = rawHit.matchEnd
        } else if (trHit) {
          resolvedSide = 'translated'
          resolvedLine = trHit.lineNumber
          resolvedStart = trHit.matchStart
          resolvedEnd = trHit.matchEnd
        }
      }

      // Lock out spontaneous alignment recomputes during the jump convergence window
      jumpLockUntilRef.current = Date.now() + 380

      // Ensure alignment spacers exist BEFORE computing line Y in unified scroll mode
      if (
        unifiedScrollActive &&
        Object.keys(rawSpacersRef.current).length === 0 &&
        trWidgetsRef.current.length === 0
      ) {
        computeAlignmentSpacers()
      }

      if (resolvedSide === 'raw') {
        const scroller = unifiedScrollActive
          ? sharedScrollRef.current
          : rawScrollRef.current
        const lineEl = (
          rawContentRef.current ?? scroller
        )?.querySelector<HTMLElement>(`[data-raw-line="${resolvedLine}"]`)
        if (scroller && lineEl) {
          lockScrollDriver('programmatic', 280)
          const cRect = scroller.getBoundingClientRect()
          const lRect = lineEl.getBoundingClientRect()
          const lineTop = lRect.top - cRect.top + scroller.scrollTop
          const centerOffset = Math.max(
            136,
            Math.round(scroller.clientHeight * 0.45),
          )
          scroller.scrollTop = Math.max(0, Math.round(lineTop - centerOffset))
          editorRef.current?.requestMeasure()
          setJumpFlashRawLine(resolvedLine)
          if (jumpFlashTimerRef.current) {
            window.clearTimeout(jumpFlashTimerRef.current)
          }
          jumpFlashTimerRef.current = window.setTimeout(() => {
            setJumpFlashRawLine(null)
            jumpFlashTimerRef.current = null
          }, 2200)
          innerRaf1 = window.requestAnimationFrame(() => {
            if (cancelled) return
            editorRef.current?.requestMeasure()
            if (unifiedScrollActive) {
              scheduleDomAlignmentVerify()
            }
          })
        }
        return
      }

      // resolvedSide === 'translated'
      const textLen = draftTextRef.current.length
      const from = Math.max(0, Math.min(resolvedStart, textLen))
      const to = Math.max(from, Math.min(resolvedEnd, textLen))
      const scroller = unifiedScrollActive
        ? sharedScrollRef.current
        : getTranslatedScrollElement()

      if (viewMode === 'edit' && editorRef.current && scroller) {
        lockScrollDriver('programmatic', 340)
        // Highlight & select immediately so user sees the match on click #1
        editorRef.current.flashRange(from, to, 2400)
        editorRef.current.selectRange(from, to, {
          focus: true,
          scrollIntoView: false,
        })
        editorRef.current.scrollRangeToSafeView(from, to, scroller, 136)

        // Second convergence pass after CM6 finishes measuring/painting DOM at target scrollTop
        settleTimer = window.setTimeout(() => {
          if (cancelled || !editorRef.current) return
          editorRef.current.requestMeasure()
          editorRef.current.selectRange(from, to, {
            focus: true,
            scrollIntoView: false,
          })
          editorRef.current.scrollRangeToSafeView(from, to, scroller, 136)
          if (unifiedScrollActive) {
            scheduleDomAlignmentVerify()
          }
        }, 170)
      }
    }

    const waitUntilEditorReady = () => {
      if (cancelled) return
      waitAttempts += 1
      if (target.side === 'translated' && viewMode === 'edit') {
        const synced = editorRef.current?.isDocSynced(
          expectedDocKey,
          draftTextRef.current.length,
        )
        if (!synced && waitAttempts < 14) {
          waitRaf = window.requestAnimationFrame(waitUntilEditorReady)
          return
        }
      }
      performJumpNow()
    }

    waitRaf = window.requestAnimationFrame(waitUntilEditorReady)

    activeJumpCancelRef.current = () => {
      cancelled = true
      if (waitRaf) window.cancelAnimationFrame(waitRaf)
      if (innerRaf1) window.cancelAnimationFrame(innerRaf1)
      if (settleTimer) window.clearTimeout(settleTimer)
    }
  }, [
    jumpTarget,
    chapterData,
    loadingChapter,
    unifiedScrollActive,
    viewMode,
    volumeId,
    lockScrollDriver,
    computeAlignmentSpacers,
    scheduleDomAlignmentVerify,
    getTranslatedScrollElement,
    onJumpConsumed,
    localJumpNonce,
  ])

  const handleRawPaneScroll = useCallback(() => {
    if (scrollSyncDriverRef.current === 'programmatic') return
    userInteractedRef.current = true
    if (!unifiedScrollActive) {
      lastScrolledSideRef.current = 'raw'
    }
    if (
      layoutMode === 'split' &&
      syncScroll &&
      !unifiedScrollActive &&
      scrollSyncDriverRef.current !== 'tr'
    ) {
      const rawEl = rawScrollRef.current
      const trEl = getTranslatedScrollElement()
      if (rawEl && trEl) {
        const rawMax = Math.max(0, rawEl.scrollHeight - rawEl.clientHeight)
        const trMax = Math.max(0, trEl.scrollHeight - trEl.clientHeight)
        if (rawMax > 0 && trMax > 0) {
          lockScrollDriver('raw', 24)
          const ratio = rawEl.scrollTop / rawMax
          trEl.scrollTop = Math.round(ratio * trMax)
        }
      }
    }
    scheduleScrollPersist()
  }, [
    layoutMode,
    syncScroll,
    unifiedScrollActive,
    getTranslatedScrollElement,
    lockScrollDriver,
    scheduleScrollPersist,
  ])

  const handleTrPaneScroll = useCallback(
    (trEl: HTMLElement) => {
      if (scrollSyncDriverRef.current === 'programmatic') return
      userInteractedRef.current = true
      if (!unifiedScrollActive) {
        lastScrolledSideRef.current = 'tr'
      }
      if (
        layoutMode === 'split' &&
        syncScroll &&
        !unifiedScrollActive &&
        scrollSyncDriverRef.current !== 'raw'
      ) {
        const rawEl = rawScrollRef.current
        if (rawEl) {
          const trMax = Math.max(0, trEl.scrollHeight - trEl.clientHeight)
          const rawMax = Math.max(0, rawEl.scrollHeight - rawEl.clientHeight)
          if (trMax > 0 && rawMax > 0) {
            lockScrollDriver('tr', 24)
            const ratio = trEl.scrollTop / trMax
            rawEl.scrollTop = Math.round(ratio * rawMax)
          }
        }
      }
      scheduleScrollPersist()
    },
    [
      layoutMode,
      syncScroll,
      unifiedScrollActive,
      lockScrollDriver,
      scheduleScrollPersist,
    ],
  )

  const handleJumpToNextDiffIssue = useCallback(() => {
    if (diffAnalysis.issues.length === 0) return
    setShowDiffMarkers(true)
    const nextIdx = (diffIssueCursor + 1) % diffAnalysis.issues.length
    setDiffIssueCursor(nextIdx)
    const issue = diffAnalysis.issues[nextIdx]
    lockScrollDriver('programmatic', 250)

    if (unifiedScrollActive && sharedScrollRef.current) {
      const scroller = sharedScrollRef.current
      if (issue.rawParaIdx !== null && rawContentRef.current) {
        const target = rawContentRef.current.querySelector<HTMLElement>(
          `[data-raw-para-idx="${issue.rawParaIdx}"]`,
        )
        if (target) {
          scrollChildIntoLocalContainer(scroller, target)
          scheduleDomAlignmentVerify()
          return
        }
      }
      if (issue.trLine !== null) {
        const trEl = scroller.querySelector<HTMLElement>(
          `[data-tr-line="${issue.trLine}"]`,
        )
        if (trEl) {
          scrollChildIntoLocalContainer(scroller, trEl)
          scheduleDomAlignmentVerify()
          return
        }
        const totalTrLines = Math.max(1, draftText.split('\n').length)
        const ratio = (issue.trLine - 1) / Math.max(1, totalTrLines - 1)
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        scroller.scrollTop = Math.round(ratio * maxTop)
        scheduleDomAlignmentVerify()
      }
      return
    }

    const trEl = getTranslatedScrollElement()
    const rawEl = rawScrollRef.current

    if (issue.trLine !== null && viewMode === 'edit') {
      editorRef.current?.scrollToLine(issue.trLine)
    } else if (issue.rawParaIdx !== null && trEl && diffAnalysis.rawCount > 0) {
      const ratio = issue.rawParaIdx / Math.max(1, diffAnalysis.rawCount - 1)
      const trMax = Math.max(0, trEl.scrollHeight - trEl.clientHeight)
      trEl.scrollTop = Math.round(ratio * trMax)
    }

    if (issue.rawParaIdx !== null && rawEl) {
      const target = rawEl.querySelector<HTMLElement>(
        `[data-raw-para-idx="${issue.rawParaIdx}"]`,
      )
      if (target) {
        scrollChildIntoLocalContainer(rawEl, target)
      }
    } else if (issue.trLine !== null && rawEl) {
      const totalTrLines = Math.max(1, draftText.split('\n').length)
      const ratio = (issue.trLine - 1) / Math.max(1, totalTrLines - 1)
      const rawMax = Math.max(0, rawEl.scrollHeight - rawEl.clientHeight)
      rawEl.scrollTop = Math.round(ratio * rawMax)
    }
  }, [
    diffAnalysis.issues,
    diffAnalysis.rawCount,
    diffIssueCursor,
    draftText,
    getTranslatedScrollElement,
    lockScrollDriver,
    scheduleDomAlignmentVerify,
    unifiedScrollActive,
    viewMode,
  ])

  const handleApplyChangeCase = useCallback(
    (mode: ChangeCaseMode) => {
      setCaseMenuOpen(false)
      if (viewMode !== 'edit') return
      editorRef.current?.changeCase(mode)
    },
    [viewMode],
  )

  // Capture selection & click anchor inside Raw pane for cursor-aware search & 2-tier Glossary Popover
  const captureRawSelection = (e?: React.MouseEvent<HTMLDivElement>) => {
    const scroller = getActiveRawScrollContainer()
    if (e && scroller) {
      const cRect = scroller.getBoundingClientRect()
      rawAnchorYRef.current = e.clientY - cRect.top + scroller.scrollTop
      rawUseAnchorOnNextSearchRef.current = true
    }
    const winSel = window.getSelection()
    const sel = winSel?.toString().trim() ?? ''
    if (sel.length >= 1) {
      if (sel.length >= 2) {
        setSelectionInfo({ text: sel, side: 'raw', start: -1, end: -1 })
      }
      if (!sel.includes('\n') && sel.length <= 80) {
        onSelectionContextChange?.({ side: 'raw', text: sel })
        if (winSel && winSel.rangeCount > 0) {
          const rect = winSel.getRangeAt(0).getBoundingClientRect()
          if (rect.width > 0 || rect.height > 0) {
            setHoveredTerm(null)
            setRawLookupError(null)
            setQuickTermError(null)
            setRawSelPopover({
              text: sel,
              anchorRect: {
                left: rect.left,
                right: rect.right,
                top: rect.top,
                bottom: rect.bottom,
                width: rect.width,
                height: rect.height,
              },
              mode: 'actions',
            })
          }
        }
      }
    }
  }

  const handleOpenRawQuickLookup = async () => {
    if (!rawSelPopover || !selectedSeries) return
    const q = rawSelPopover.text.trim()
    setRawSelPopover((prev) => (prev ? { ...prev, mode: 'lookup' } : null))
    setRawLookupLoading(true)
    setRawLookupError(null)
    try {
      const res = await fetchGlossary(selectedSeries.id, {
        search: q,
        limit: 12,
      })
      setRawLookupItems(res.items)
    } catch (err) {
      setRawLookupError(extractErrorMessage(err))
      setRawLookupItems([])
    } finally {
      setRawLookupLoading(false)
    }
  }

  const handleOpenRawQuickAdd = () => {
    if (!rawSelPopover) return
    setQuickTermError(null)
    setQuickTermForm({
      source_term: rawSelPopover.text.trim(),
      vi_term: '',
      reading: '',
      han_viet: '',
      english_meaning: '',
      term_type: 'Character',
      status: 'approved',
    })
    setRawSelPopover((prev) => (prev ? { ...prev, mode: 'add' } : null))
  }

  const handleSaveQuickTerm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedSeries || !quickTermForm.source_term.trim() || quickTermSaving) {
      return
    }
    setQuickTermSaving(true)
    setQuickTermError(null)
    try {
      const created = await createGlossaryTerm(selectedSeries.id, {
        source_term: quickTermForm.source_term.trim(),
        vi_term: quickTermForm.vi_term.trim(),
        reading: quickTermForm.reading.trim(),
        han_viet: quickTermForm.han_viet.trim(),
        english_meaning: quickTermForm.english_meaning.trim(),
        term_type: quickTermForm.term_type,
        status: quickTermForm.status,
        first_seen_vol: selectedVolume?.volume_number ?? 1,
      })
      invalidateCachePrefix('glossary:')
      invalidateCachePrefix('proofread:ch:')
      setRawSelPopover(null)
      // Optimistically highlight newly added term in Raw pane immediately without jumping CM6
      const shouldHighlight =
        created.status === 'approved' ||
        (includeUnapprovedRef.current && created.status === 'translated')
      if (shouldHighlight) {
        setChapterData((prev) => {
          if (!prev) return prev
          const exists = prev.glossary_highlights.some((g) => g.id === created.id)
          if (exists) return prev
          const nextHighlights = [
            ...prev.glossary_highlights,
            {
              id: created.id,
              source_term: created.source_term,
              vi_term: created.vi_term,
              reading: created.reading,
              han_viet: created.han_viet,
              english_meaning: created.english_meaning,
              term_type: created.term_type,
              status: created.status,
              source_note: created.source_note ?? '',
            },
          ]
          return { ...prev, glossary_highlights: nextHighlights }
        })
      }
      if (activeChapterId !== null) {
        void loadChapterData(activeChapterId, { silent: true })
      }
      pushQuoteNotification(
        'success',
        'Đã thêm thuật ngữ mới',
        `Đã thêm “${created.source_term}”${created.vi_term ? ` → ${created.vi_term}` : ''} vào Kho thuật ngữ.`,
      )
    } catch (err) {
      setQuickTermError(extractErrorMessage(err))
    } finally {
      setQuickTermSaving(false)
    }
  }

  const handleOpenQueryInGlossary = (searchText: string) => {
    if (!selectedVolume || !onOpenTermInGlossary) return
    setRawSelPopover(null)
    handleOpenTermInGlossary({
      id: 0,
      source_term: searchText,
      vi_term: '',
      reading: '',
      han_viet: '',
      english_meaning: '',
      term_type: 'Term',
      status: 'new',
    })
  }

  const openRetranslateModal = () => {
    if (!selectionInfo) {
      setErrorMsg(
        'Hãy bôi đen một đoạn văn bản ở cột Bản gốc hoặc cột Bản dịch trước khi bấm “Dịch lại đoạn đang bôi đen”.',
      )
      return
    }
    setRetransResult(null)
    setRetransSlot(null)
    setRetransInstruction('')
    setRetransModalOpen(true)
  }

  const handleRunSelectionRetranslate = async () => {
    if (!activeChapterId || !selectionInfo) return
    setRetransLoading(true)
    setErrorMsg(null)
    try {
      const res = await retranslateChapterSelection(activeChapterId, {
        selected_text: selectionInfo.text,
        source_side: selectionInfo.side,
        instruction: retransInstruction,
        temperature: 0.5,
        model_override: modelOverride || null,
        thinking_level: thinkingLevelOverride || null,
      })
      setRetransResult(res.retranslated_text)
      setRetransSlot(res.used_slot)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setRetransLoading(false)
    }
  }

  const handleApplyRetranslatedSelection = () => {
    if (!retransResult || !selectionInfo) return
    if (
      selectionInfo.side === 'translated' &&
      selectionInfo.start >= 0 &&
      selectionInfo.end > selectionInfo.start
    ) {
      if (viewMode === 'edit' && editorRef.current) {
        editorRef.current.replaceRange(
          selectionInfo.start,
          selectionInfo.end,
          retransResult,
        )
      } else {
        const updated =
          draftText.slice(0, selectionInfo.start) +
          retransResult +
          draftText.slice(selectionInfo.end)
        setDraftText(updated)
      }
      notify('Đã thay thế đoạn bôi đen trong bản dịch (sẽ tự lưu sau 1,5 giây).')
    } else {
      const sel = editorRef.current?.getSelection()
      const pos = sel ? sel.from : draftText.length
      if (viewMode === 'edit' && editorRef.current) {
        editorRef.current.replaceRange(pos, pos, retransResult)
      } else {
        const updated =
          draftText.slice(0, pos) + retransResult + draftText.slice(pos)
        setDraftText(updated)
      }
      notify('Đã chèn đoạn dịch mới vào vị trí con trỏ.')
    }
    setRetransModalOpen(false)
  }

  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current) {
      window.clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
  }, [])

  const handleHoverTerm = useCallback(
    (term: GlossaryHighlightItem, rect: DOMRect, pinned = false) => {
      cancelHoverClose()
      const anchorRect: PopoverAnchorRect = {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      }
      setHoveredTerm((prev) => ({
        term,
        anchorRect,
        pinned: pinned || (prev?.pinned && prev.term.id === term.id ? true : false),
      }))
    },
    [cancelHoverClose],
  )

  const handleLeaveTerm = useCallback(() => {
    cancelHoverClose()
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoveredTerm((curr) => (curr && curr.pinned ? curr : null))
      hoverCloseTimerRef.current = null
    }, 180)
  }, [cancelHoverClose])

  const handleOpenTermInGlossary = useCallback(
    (term: GlossaryHighlightItem) => {
      if (!selectedVolume || !onOpenTermInGlossary) return
      const rawScroller = unifiedScrollActive
        ? sharedScrollRef.current
        : rawScrollRef.current
      const rawTop = rawScroller?.scrollTop ?? 0
      const trTop = unifiedScrollActive
        ? rawTop
        : (getTranslatedScrollElement()?.scrollTop ?? 0)
      const anchor = captureDomParaAnchor(
        rawScroller,
        rawViewMode === 'markdown' ? rawContentRef.current : rawScroller,
      )
      const searchState: ProofreadSearchSnapshot = {
        rawOpen: rawSearchOpen,
        rawQuery: rawSearchQuery,
        rawCase: rawSearchCase,
        rawWholeWord: rawSearchWholeWord,
        rawRegex: rawSearchRegex,
        trOpen: trSearchOpen,
        trReplaceExpanded,
        trFind,
        trReplace,
        trCase,
        trWholeWord,
        trRegex,
        trPreserveCase,
      }
      saveChapterScrollPositions(
        activeChapterId,
        rawTop,
        trTop,
        anchor?.paraIdx ?? null,
        anchor?.offsetInViewport ?? 0,
        volumeId,
      )
      saveChapterSearchState(activeChapterId, searchState)
      setHoveredTerm(null)
      onOpenTermInGlossary({
        volumeId: selectedVolume.id,
        chapterId: activeChapterId,
        layoutMode,
        rawViewMode,
        viewMode,
        rawScrollTop: rawTop,
        trScrollTop: trTop,
        anchorParaIdx: anchor?.paraIdx ?? null,
        anchorOffsetPx: anchor?.offsetInViewport ?? 0,
        searchTerm: term.source_term,
        searchState,
      })
    },
    [
      selectedVolume,
      onOpenTermInGlossary,
      activeChapterId,
      layoutMode,
      rawViewMode,
      viewMode,
      unifiedScrollActive,
      getTranslatedScrollElement,
      rawSearchOpen,
      rawSearchQuery,
      rawSearchCase,
      rawSearchWholeWord,
      rawSearchRegex,
      trSearchOpen,
      trReplaceExpanded,
      trFind,
      trReplace,
      trCase,
      trWholeWord,
      trRegex,
      trPreserveCase,
    ],
  )

  const renderRawSpacerNodes = (afterLine: number) => {
    if (!alignmentActive) return null
    const items = rawSpacersByLine[afterLine]
    if (!items || items.length === 0) return null
    return items.map((sp, idx) =>
      sp.kind === 'extra' ? (
        <div
          key={`raw-sp-${afterLine}-${idx}`}
          aria-hidden="true"
          style={{ height: `${sp.height}px`, margin: 0, boxSizing: 'border-box' }}
          className="flex items-stretch select-none pointer-events-none"
        >
          <span className="w-[44px] shrink-0 pr-2.5 mr-2.5 border-r border-slate-200/90 dark:border-zinc-800" />
          <div
            style={{
              backgroundImage:
                'repeating-linear-gradient(-45deg, rgba(245, 158, 11, 0.05), rgba(245, 158, 11, 0.05) 6px, rgba(245, 158, 11, 0.12) 6px, rgba(245, 158, 11, 0.12) 12px)',
            }}
            className="flex-1 min-w-0 rounded-md border border-dashed border-amber-400/60 dark:border-amber-500/40 flex items-center justify-center text-[11px] italic font-sans text-amber-800/75 dark:text-amber-300/75"
          >
            {sp.label || 'Bản dịch tách thêm đoạn'}
          </div>
        </div>
      ) : (
        <div
          key={`raw-sp-${afterLine}-${idx}`}
          aria-hidden="true"
          style={{ height: `${sp.height}px`, margin: 0, padding: 0 }}
          className="flex items-stretch select-none pointer-events-none"
        >
          <span className="w-[44px] shrink-0 pr-2.5 mr-2.5 border-r border-slate-200/90 dark:border-zinc-800" />
          <div className="flex-1 min-w-0" />
        </div>
      ),
    )
  }

  // Precompute per-line Raw search spans ONCE when rawSearch changes (never on hover/typing!)
  const rawSearchSpansByLine = useMemo(() => {
    const map = new Map<number, RawLineSearchSpan[]>()
    const baseRe = rawSearchCompiled.re
    if (!rawSearchOpen || !baseRe) return map
    let matchIdx = 0
    for (let li = 0; li < rawMarkdownLines.length; li++) {
      const lineObj = rawMarkdownLines[li]
      const fullText = lineObj.rawText
      if (!fullText) continue
      const re = new RegExp(baseRe.source, baseRe.flags)
      let m: RegExpExecArray | null
      let step = 0
      let list: RawLineSearchSpan[] | null = null
      while ((m = re.exec(fullText)) !== null && step < 4000) {
        step += 1
        if (m[0].length === 0) {
          re.lastIndex += 1
          continue
        }
        if (!list) list = []
        list.push({
          start: m.index,
          end: m.index + m[0].length,
          matchIdx: matchIdx++,
        })
      }
      if (list) map.set(lineObj.lineNumber, list)
    }
    return map
  }, [rawSearchOpen, rawSearchCompiled.re, rawMarkdownLines])

  // Fast O(1) lookup map for event-delegated glossary tooltips on Raw pane (eliminates 12,000 per-mark closures!)
  const glossaryTermById = useMemo(() => {
    const map = new Map<number, GlossaryHighlightItem>()
    for (const item of chapterData?.glossary_highlights ?? []) {
      map.set(item.id, item)
    }
    return map
  }, [chapterData?.glossary_highlights])

  const handleRawContainerMouseOver = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        'mark[data-glossary-id]',
      )
      if (!mark) return
      const id = Number(mark.dataset.glossaryId)
      const term = glossaryTermById.get(id)
      if (term) {
        handleHoverTerm(term, mark.getBoundingClientRect(), false)
      }
    },
    [glossaryTermById, handleHoverTerm],
  )

  const handleRawContainerMouseOut = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        'mark[data-glossary-id]',
      )
      if (!mark) return
      const related = e.relatedTarget as HTMLElement | null
      if (related && mark.contains(related)) return
      handleLeaveTerm()
    },
    [handleLeaveTerm],
  )

  const handleRawContainerClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        'mark[data-glossary-id]',
      )
      if (!mark) return
      const id = Number(mark.dataset.glossaryId)
      const term = glossaryTermById.get(id)
      if (term) {
        e.stopPropagation()
        handleHoverTerm(term, mark.getBoundingClientRect(), true)
      }
    },
    [glossaryTermById, handleHoverTerm],
  )

  // Render Raw Markdown mode with memoized rows + unlimited Trie Glossary highlights + Search + Spacers
  const renderRawMarkdownWithSearch = () => {
    const activeDiff = showDiffMarkers && layoutMode === 'split'
    const activeSearchNorm =
      rawMatchCount > 0
        ? ((rawSearchIdx % rawMatchCount) + rawMatchCount) % rawMatchCount
        : -1
    return (
      <>
        {renderRawSpacerNodes(0)}
        {rawMarkdownLines.map((lineObj) => {
          const diffInfo = activeDiff
            ? diffAnalysis.rawLineHighlights[lineObj.lineNumber]
            : undefined
          return (
            <React.Fragment key={lineObj.lineNumber}>
              <RawMarkdownLineRow
                lineObj={lineObj}
                diffInfo={diffInfo}
                isJumpFlashed={jumpFlashRawLine === lineObj.lineNumber}
                searchSpans={rawSearchSpansByLine.get(lineObj.lineNumber)}
                activeSearchNorm={activeSearchNorm}
              />
              {renderRawSpacerNodes(lineObj.lineNumber)}
            </React.Fragment>
          )
        })}
      </>
    )
  }

  const interleavedRawLines = useMemo(
    () =>
      (chapterData?.raw_text || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n'),
    [chapterData?.raw_text],
  )
  const interleavedTrLines = useMemo(
    () =>
      (draftText || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n'),
    [draftText],
  )

  const handleInterleavedEdit = useCallback(
    (
      trLine: number | null,
      prevTrLine: number | null,
      nextValue: string,
    ) => {
      const cleaned = nextValue.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      const lines = (draftTextRef.current || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
      if (trLine !== null && trLine >= 1 && trLine <= lines.length) {
        lines[trLine - 1] = cleaned
      } else if (cleaned.trim().length > 0) {
        if (prevTrLine !== null && prevTrLine >= 1 && prevTrLine <= lines.length) {
          lines.splice(prevTrLine, 0, '', cleaned)
        } else if (lines.length === 1 && lines[0] === '') {
          lines[0] = cleaned
        } else {
          lines.push('', cleaned)
        }
      } else {
        return
      }
      setDraftText(lines.join('\n'))
    },
    [],
  )

  if (!selectedSeries || !selectedVolume) {
    return (
      <div className="max-w-3xl mx-auto py-12 px-6">
        <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center space-y-3">
          <CheckCheck className="w-8 h-8 mx-auto text-indigo-500" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
            Chọn Bộ truyện & Tập để Hiệu đính và Xuất bản
          </h2>
          <p className="text-sm text-slate-500 dark:text-zinc-400">
            Hãy chọn một bộ truyện và tập đã nhập/dịch ở Dashboard để mở không
            gian hiệu đính song song và xuất file `.docx` / `.epub`.
          </p>
          <button
            type="button"
            onClick={onBackToDashboard}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
          >
            Đi tới Quản lý Truyện
          </button>
        </div>
      </div>
    )
  }

  const liveRatio =
    chapterData && chapterData.raw_text.trim().length > 0
      ? draftText.trim().length / chapterData.raw_text.trim().length
      : 0

  const showRawPane = layoutMode === 'split' || layoutMode === 'raw'
  const showTranslatedPane =
    layoutMode === 'split' || layoutMode === 'translated'

  const rawHeaderBar = (
    <div className="@container h-11 shrink-0 px-2.5 @[420px]:px-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-1.5 text-xs bg-white/80 dark:bg-zinc-900/80 whitespace-nowrap">
      <div className="min-w-0 flex items-center gap-1.5 overflow-hidden">
        <span className="font-semibold text-slate-700 dark:text-zinc-200 shrink-0">
          Bản gốc
        </span>
        {chapterData && (
          <span className="hidden @[360px]:inline font-normal text-slate-400 truncate text-[11px]">
            {chapterData.raw_text.length.toLocaleString('vi-VN')} ký tự ·{' '}
            <span className="text-amber-600 dark:text-amber-400 font-medium">
              {chapterData.glossary_highlights.length} thuật ngữ
            </span>
          </span>
        )}
      </div>

      <div className="shrink-0 flex items-center gap-1 text-[11px]">
        <button
          type="button"
          onClick={() => setRawSearchOpen((o) => !o)}
          title="Tìm trong Bản gốc"
          aria-label="Mở hộp tìm kiếm trong Bản gốc"
          className={`inline-flex items-center gap-1 px-1.5 @[380px]:px-2 py-1 rounded-lg border cursor-pointer ${
            rawSearchOpen
              ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-semibold'
              : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
          }`}
        >
          <Search className="w-3 h-3" />
          <span className="hidden @[400px]:inline">Tìm</span>
        </button>

        {/* Reader vs Markdown switcher */}
        <div className="inline-flex rounded-lg bg-slate-100 dark:bg-zinc-950 p-0.5 font-medium">
          <button
            type="button"
            title="Bản đọc"
            onClick={() => handleChangeRawViewMode('reader')}
            className={`inline-flex items-center gap-1 px-1.5 @[360px]:px-2 py-0.5 rounded-md cursor-pointer ${
              rawViewMode === 'reader'
                ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                : 'text-slate-500 dark:text-zinc-400'
            }`}
          >
            <BookOpen className="w-3 h-3" />
            <span className="hidden @[340px]:inline">Bản đọc</span>
          </button>
          <button
            type="button"
            title="Markdown"
            onClick={() => handleChangeRawViewMode('markdown')}
            className={`inline-flex items-center gap-1 px-1.5 @[360px]:px-2 py-0.5 rounded-md cursor-pointer ${
              rawViewMode === 'markdown'
                ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                : 'text-slate-500 dark:text-zinc-400'
            }`}
          >
            <Code2 className="w-3 h-3" />
            <span className="hidden @[340px]:inline">Markdown</span>
          </button>
        </div>
      </div>
    </div>
  )

  const rawSearchOverlay = rawSearchOpen ? (
    <div
      role="search"
      aria-label="Hộp tìm kiếm Bản gốc"
      style={{ position: 'absolute', top: '8px', right: '12px', zIndex: 30 }}
      className="pointer-events-auto w-[min(360px,calc(100%-24px))] rounded-xl border border-slate-200 dark:border-zinc-700 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-xl px-2 py-1.5 flex items-center gap-1 text-xs"
    >
      <div className="flex-1 min-w-0 flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 px-2 py-0.5 focus-within:border-indigo-500">
        <input
          ref={rawFindInputRef}
          type="text"
          autoFocus
          value={rawSearchQuery}
          onChange={(e) => {
            setRawSearchQuery(e.target.value)
            setRawSearchIdx(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && rawMatchCount > 0) {
              e.preventDefault()
              setRawSearchIdx((i) => (e.shiftKey ? i - 1 : i + 1))
            } else if (e.key === 'Escape') {
              setRawSearchOpen(false)
            }
          }}
          placeholder="Tìm Bản gốc..."
          className="flex-1 min-w-0 bg-transparent py-0.5 text-xs focus:outline-none"
        />
        <div className="flex items-center gap-0.5 ml-1 shrink-0">
          <button
            type="button"
            onClick={() => {
              setRawSearchCase((v) => !v)
              setRawSearchIdx(0)
            }}
            title="Phân biệt chữ HOA / thường (Aa)"
            aria-pressed={rawSearchCase}
            className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
              rawSearchCase
                ? 'bg-indigo-600 text-white'
                : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
            }`}
          >
            Aa
          </button>
          <button
            type="button"
            onClick={() => {
              setRawSearchWholeWord((v) => !v)
              setRawSearchIdx(0)
            }}
            title="Khớp nguyên từ (Whole Word)"
            aria-pressed={rawSearchWholeWord}
            className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
              rawSearchWholeWord
                ? 'bg-indigo-600 text-white'
                : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
            }`}
          >
            <span className="border-b border-current leading-none pb-[1px]">
              ab
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setRawSearchRegex((v) => !v)
              setRawSearchIdx(0)
            }}
            title="Dùng biểu thức chính quy (Regex)"
            aria-pressed={rawSearchRegex}
            className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
              rawSearchRegex
                ? 'bg-indigo-600 text-white'
                : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
            }`}
          >
            .*
          </button>
        </div>
      </div>
      {rawSearchCompiled.error ? (
        <span
          className="text-[10px] font-medium text-rose-600 dark:text-rose-400 shrink-0"
          title={rawSearchCompiled.error}
        >
          Lỗi
        </span>
      ) : (
        <span className="font-mono text-[10px] text-slate-500 min-w-[34px] text-center shrink-0">
          {rawMatchCount > 0
            ? `${(((rawSearchIdx % rawMatchCount) + rawMatchCount) % rawMatchCount) + 1}/${rawMatchCount}`
            : '0/0'}
        </span>
      )}
      <button
        type="button"
        disabled={rawMatchCount === 0}
        onClick={() => setRawSearchIdx((i) => i - 1)}
        title="Kết quả trước"
        className="!min-h-0 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
      >
        <ChevronUp className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        disabled={rawMatchCount === 0}
        onClick={() => setRawSearchIdx((i) => i + 1)}
        title="Kết quả tiếp theo"
        className="!min-h-0 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => {
          setRawSearchQuery('')
          setRawSearchOpen(false)
        }}
        title="Đóng tìm kiếm (Esc)"
        className="!min-h-0 p-1 text-slate-400 hover:text-slate-600 cursor-pointer shrink-0"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  ) : null

  const trHeaderBar = (
    <div className="@container h-11 shrink-0 px-2.5 @[420px]:px-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-1.5 text-xs whitespace-nowrap bg-white dark:bg-zinc-900">
      <div className="min-w-0 flex items-center gap-1.5 overflow-hidden">
        <span
          data-proofread-tr-header-label="1"
          className="font-semibold text-slate-700 dark:text-zinc-200 shrink-0"
        >
          Bản dịch
        </span>
        <span
          data-proofread-tr-compact-stats="1"
          title={`${draftText.length.toLocaleString('vi-VN')} ký tự · Tỷ lệ Dịch/Gốc: ${liveRatio.toFixed(2)}×`}
          className="hidden @[280px]:inline font-mono font-normal text-slate-400 shrink-0 text-[11px]"
        >
          {draftText.length.toLocaleString('vi-VN')} · {liveRatio.toFixed(2)}×
        </span>
      </div>

      <div className="shrink-0 flex items-center gap-1 text-[11px] text-slate-500 dark:text-zinc-400">
        {/* Find & Replace in chapter */}
        <button
          type="button"
          onClick={() => setTrSearchOpen((o) => !o)}
          title="Tìm và thay thế trong chương (Ctrl+F / Ctrl+H)"
          aria-label="Mở hộp tìm và thay thế trong Bản dịch"
          className={`inline-flex items-center gap-1 px-1.5 @[440px]:px-2 py-1 rounded-lg border cursor-pointer ${
            trSearchOpen
              ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-semibold'
              : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
          }`}
        >
          <Search className="w-3 h-3" />
          <span className="hidden @[620px]:inline">Tìm</span>
        </button>

        {/* Bold / Italic + Change Case (Aa ▾) */}
        {viewMode === 'edit' && (
          <>
            <div className="hidden @[350px]:inline-flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 overflow-hidden">
              <button
                type="button"
                title="In đậm (**...**) — Ctrl+B"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyMarkdownWrap('**')}
                className="px-1.5 py-1 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 cursor-pointer"
              >
                <Bold className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="In nghiêng (*...*) — Ctrl+I"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyMarkdownWrap('*')}
                className="px-1.5 py-1 border-l border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 cursor-pointer"
              >
                <Italic className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Change Case Dropdown trigger (menu rendered via Portal to avoid overflow-hidden clipping) */}
            <button
              ref={caseBtnRef}
              type="button"
              title="Đổi kiểu chữ"
              aria-label="Đổi kiểu chữ"
              aria-expanded={caseMenuOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setToolsMenuOpen(false)
                setCaseMenuOpen((o) => !o)
              }}
              className={`inline-flex items-center gap-0.5 px-1.5 @[420px]:px-2 py-1 rounded-lg border font-semibold cursor-pointer ${
                caseMenuOpen
                  ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                  : 'border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800'
              }`}
            >
              <span className="font-serif text-xs leading-none">Aa</span>
              <ChevronDown className="w-3 h-3 opacity-75" />
            </button>
          </>
        )}

        {/* Soạn thảo vs Xem trước */}
        <div className="inline-flex rounded-lg bg-slate-100 dark:bg-zinc-950 p-0.5 font-medium">
          <button
            type="button"
            title="Soạn thảo"
            onClick={() => handleChangeViewMode('edit')}
            className={`inline-flex items-center gap-1 px-1.5 @[440px]:px-2 py-0.5 rounded-md cursor-pointer ${
              viewMode === 'edit'
                ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                : 'text-slate-500 dark:text-zinc-400'
            }`}
          >
            <Edit3 className="w-3 h-3" />
            <span className="hidden @[440px]:inline">Soạn thảo</span>
          </button>
          <button
            type="button"
            title="Xem trước"
            onClick={() => handleChangeViewMode('preview')}
            className={`inline-flex items-center gap-1 px-1.5 @[440px]:px-2 py-0.5 rounded-md cursor-pointer ${
              viewMode === 'preview'
                ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                : 'text-slate-500 dark:text-zinc-400'
            }`}
          >
            <Eye className="w-3 h-3" />
            <span className="hidden @[440px]:inline">Xem trước</span>
          </button>
        </div>

        {/* Secondary Tools Dropdown trigger (Quotes + Font Size — rendered via Portal) */}
        <button
          ref={toolsBtnRef}
          type="button"
          data-proofread-tools-btn="1"
          aria-expanded={toolsMenuOpen}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setCaseMenuOpen(false)
            setToolsMenuOpen((o) => !o)
          }}
          title="Đổi dấu ngoặc và cỡ chữ"
          aria-label="Công cụ dấu ngoặc và cỡ chữ"
          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border cursor-pointer ${
            toolsMenuOpen
              ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
              : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  )

  const trSearchOverlay = trSearchOpen ? (
    <div
      role="search"
      aria-label="Hộp tìm và thay thế Bản dịch"
      style={{ position: 'absolute', top: '8px', right: '12px', zIndex: 30 }}
      className="pointer-events-auto w-[min(390px,calc(100%-24px))] rounded-xl border border-slate-200 dark:border-zinc-700 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-xl px-2 py-1.5 flex items-start gap-1 text-xs"
    >
      {/* Expand/collapse Replace row chevron (VS Code style) */}
      <button
        type="button"
        onClick={() => setTrReplaceExpanded((v) => !v)}
        title={
          trReplaceExpanded
            ? 'Thu gọn dòng Thay thế'
            : 'Mở rộng dòng Thay thế'
        }
        aria-label="Mở rộng hoặc thu gọn dòng Thay thế"
        aria-expanded={trReplaceExpanded}
        className="!min-h-0 mt-0.5 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-500 dark:text-zinc-400 cursor-pointer shrink-0"
      >
        {trReplaceExpanded ? (
          <ChevronDown className="w-3.5 h-3.5" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5" />
        )}
      </button>

      <div className="flex-1 min-w-0 space-y-1.5">
        {/* Row 1: Find input + Aa / ab / .* + count + prev/next + close */}
        <div className="flex items-center gap-1">
          <div className="flex-1 min-w-0 flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 px-2 py-0.5 focus-within:border-indigo-500">
            <input
              ref={trFindInputRef}
              type="text"
              autoFocus
              value={trFind}
              onChange={(e) => {
                setTrFind(e.target.value)
                setTrSearchIdx(0)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && trMatches.length > 0) {
                  e.preventDefault()
                  navigateTrSearch(e.shiftKey ? -1 : 1, true)
                } else if (e.key === 'Escape') {
                  setTrSearchOpen(false)
                }
              }}
              placeholder="Tìm Bản dịch..."
              className="flex-1 min-w-0 bg-transparent py-0.5 text-xs focus:outline-none"
            />
            <div className="flex items-center gap-0.5 ml-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setTrCase((v) => !v)
                  setTrSearchIdx(0)
                }}
                title="Phân biệt chữ HOA / thường (Aa)"
                aria-pressed={trCase}
                className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
                  trCase
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
                }`}
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => {
                  setTrWholeWord((v) => !v)
                  setTrSearchIdx(0)
                }}
                title="Khớp nguyên từ (Whole Word)"
                aria-pressed={trWholeWord}
                className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
                  trWholeWord
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
                }`}
              >
                <span className="border-b border-current leading-none pb-[1px]">
                  ab
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setTrRegex((v) => !v)
                  setTrSearchIdx(0)
                }}
                title="Dùng biểu thức chính quy (Regex)"
                aria-pressed={trRegex}
                className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
                  trRegex
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
                }`}
              >
                .*
              </button>
            </div>
          </div>

          {trSearchCompiled.error ? (
            <span
              className="text-[10px] font-medium text-rose-600 dark:text-rose-400 shrink-0"
              title={trSearchCompiled.error}
            >
              Lỗi
            </span>
          ) : (
            <span className="font-mono text-[10px] text-slate-500 min-w-[34px] text-center shrink-0">
              {trMatches.length > 0
                ? `${clampedTrIdx + 1}/${trMatches.length}`
                : '0/0'}
            </span>
          )}

          <button
            type="button"
            disabled={trMatches.length === 0}
            onClick={() => navigateTrSearch(-1, true)}
            title="Kết quả trước"
            className="!min-h-0 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={trMatches.length === 0}
            onClick={() => navigateTrSearch(1, true)}
            title="Kết quả tiếp theo"
            className="!min-h-0 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setTrFind('')
              setTrSearchOpen(false)
            }}
            title="Đóng tìm kiếm (Esc)"
            className="!min-h-0 p-1 text-slate-400 hover:text-slate-600 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Row 2 (collapsible): Replace input + AB (Preserve Case) + Replace 1 / All */}
        {trReplaceExpanded && (
          <div className="flex items-center gap-1">
            <div className="flex-1 min-w-0 flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 px-2 py-0.5 focus-within:border-indigo-500">
              <input
                ref={trReplaceInputRef}
                type="text"
                value={trReplace}
                onChange={(e) => setTrReplace(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && trMatches.length > 0) {
                    e.preventDefault()
                    handleTrReplaceOne()
                  } else if (e.key === 'Escape') {
                    setTrSearchOpen(false)
                  }
                }}
                placeholder="Thay thế bằng..."
                className="flex-1 min-w-0 bg-transparent py-0.5 text-xs focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setTrPreserveCase((v) => !v)}
                title="Giữ kiểu chữ HOA / thường khi thay thế (anh → hắn, Anh → Hắn, ANH → HẮN)"
                aria-pressed={trPreserveCase}
                className={`!min-h-0 ml-1 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer shrink-0 ${
                  trPreserveCase
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
                }`}
              >
                AB
              </button>
            </div>
            <button
              type="button"
              disabled={
                trMatches.length === 0 || Boolean(trSearchCompiled.error)
              }
              onClick={handleTrReplaceOne}
              className="!min-h-0 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 text-[11px] font-medium cursor-pointer shrink-0"
            >
              Thay 1
            </button>
            <button
              type="button"
              disabled={
                trMatches.length === 0 || Boolean(trSearchCompiled.error)
              }
              onClick={handleTrReplaceAll}
              className="!min-h-0 px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-35 text-white text-[11px] font-medium cursor-pointer shrink-0"
            >
              Thay hết
            </button>
          </div>
        )}

        {/* Compact inline Replace feedback (zero layout shift!) */}
        {trFindFeedback && (
          <div className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400 px-1">
            {trFindFeedback}
          </div>
        )}
      </div>
    </div>
  ) : null

  return (
    <div
      className={
        viewport.unlockViewportHeight
          ? 'min-h-full flex flex-col'
          : 'h-full min-h-0 flex flex-col overflow-hidden'
      }
    >
      {/* Compact 1-Row @container Toolbar: Left (Chapter Nav + Layout + Sync + Diff) | Right (Retranslate + Export) — NEVER wraps onto 2nd row */}
      <header className="@container shrink-0 border-b border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-3 py-2 space-y-1.5">
        <div
          data-proofread-toolbar-row="1"
          className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-1.5 text-xs min-w-0"
        >
          {/* Left Group */}
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 min-w-0 flex-1 sm:overflow-hidden">
            {chapters.length > 0 && (
              <div className="inline-flex items-center gap-1 min-w-0 flex-1 sm:flex-initial shrink">
                <button
                  type="button"
                  disabled={activeIndexInList <= 0}
                  onClick={() =>
                    void handleSwitchChapter(chapters[activeIndexInList - 1].id)
                  }
                  title="Chương trước"
                  className="!min-h-0 p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 disabled:opacity-35 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>

                <select
                  aria-label="Chọn chương"
                  value={activeChapterId ?? ''}
                  onChange={(e) =>
                    void handleSwitchChapter(Number(e.target.value))
                  }
                  className="!min-h-0 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-medium flex-1 sm:flex-initial min-w-[90px] sm:max-w-[120px] @[680px]:max-w-[138px] @[860px]:max-w-[175px] @[1040px]:max-w-[220px] truncate"
                >
                  {chapters.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      {formatChapterDisplayLabel(ch)}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  disabled={
                    activeIndexInList < 0 ||
                    activeIndexInList >= chapters.length - 1
                  }
                  onClick={() =>
                    void handleSwitchChapter(chapters[activeIndexInList + 1].id)
                  }
                  title="Chương sau"
                  className="!min-h-0 p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 disabled:opacity-35 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="order-3 sm:order-none w-full sm:w-auto grid grid-cols-3 sm:inline-flex items-center rounded-lg bg-slate-100 dark:bg-zinc-800 p-0.5 shrink-0">
              <button
                type="button"
                onClick={() => handleChangeLayoutMode('split')}
                title="Chế độ xem song song Bản gốc và Bản dịch"
                className={`hidden sm:inline-flex !min-h-0 items-center gap-1 px-2 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'split'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                <Columns2 className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[740px]:inline">Song song</span>
              </button>
              <button
                type="button"
                onClick={() => handleChangeLayoutMode('raw')}
                className={`!min-h-0 px-2 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'raw'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                Bản gốc
              </button>
              <button
                type="button"
                onClick={() => handleChangeLayoutMode('translated')}
                className={`!min-h-0 px-2 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'translated'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                Bản dịch
              </button>
              <button
                type="button"
                data-proofread-interleaved-btn="1"
                onClick={() => handleChangeLayoutMode('interleaved')}
                title="Xem Bản gốc phía trên và sửa Bản dịch ngay phía dưới từng đoạn"
                className={`sm:hidden inline-flex !min-h-0 items-center gap-1 px-2 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'interleaved'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                <Rows3 className="w-3.5 h-3.5 shrink-0" />
                Đan xen
              </button>
            </div>

            {layoutMode === 'split' && (
              <button
                type="button"
                data-proofread-sync-btn="1"
                onClick={handleToggleSyncScroll}
                aria-pressed={syncScroll}
                aria-label={
                  syncScroll
                    ? 'Tắt Đồng bộ cuộn'
                    : 'Bật Đồng bộ cuộn'
                }
                title={
                  syncScroll
                    ? 'Đồng bộ cuộn đang BẬT — đối chiếu thẳng hàng từng đoạn (bấm để tắt và cuộn 2 khung độc lập)'
                    : 'Đồng bộ cuộn đang TẮT — hai khung cuộn độc lập (bấm để bật đối chiếu thẳng hàng và cuộn cứng)'
                }
                className={`hidden sm:inline-flex !min-h-0 items-center justify-center w-8 h-8 rounded-lg border transition-colors cursor-pointer shrink-0 ${
                  syncScroll
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-500 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800'
                }`}
              >
                {syncScroll ? (
                  <Link2 className="w-4 h-4" />
                ) : (
                  <Unlink2 className="w-4 h-4" />
                )}
              </button>
            )}

            {layoutMode === 'split' && chapterData && (
              <div className="hidden sm:inline-flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50/80 dark:bg-zinc-950/70 overflow-hidden text-[11px] shrink-0">
                <button
                  type="button"
                  onClick={() => setShowDiffMarkers((v) => !v)}
                  aria-pressed={showDiffMarkers}
                  title={`Gốc: ${diffAnalysis.rawCount} đoạn · Dịch: ${diffAnalysis.trCount} đoạn${diffAnalysis.warningCount > 0 ? ` · ${diffAnalysis.warningCount} cảnh báo` : ''} (bấm để bật/tắt vạch màu đối chiếu)`}
                  className={`!min-h-0 inline-flex items-center gap-1 px-2 py-1 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    showDiffMarkers
                      ? diffAnalysis.warningCount > 0
                        ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200'
                        : 'bg-emerald-50/80 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {diffAnalysis.warningCount > 0 && (
                    <AlertTriangle className="w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0" />
                  )}
                  <span className="hidden @[920px]:inline">
                    Gốc: <strong>{diffAnalysis.rawCount}</strong> · Dịch:{' '}
                    <strong>{diffAnalysis.trCount}</strong>
                    {diffAnalysis.warningCount > 0 && (
                      <>
                        {' '}
                        ·{' '}
                        <strong className="text-amber-700 dark:text-amber-300">
                          {diffAnalysis.warningCount} cảnh báo
                        </strong>
                      </>
                    )}
                  </span>
                  <span className="@[920px]:hidden">
                    <strong>{diffAnalysis.rawCount}</strong>/<strong>{diffAnalysis.trCount}</strong>
                    {diffAnalysis.warningCount > 0 && (
                      <strong className="ml-1 text-amber-700 dark:text-amber-300">
                        ({diffAnalysis.warningCount})
                      </strong>
                    )}
                  </span>
                </button>
                {diffAnalysis.warningCount > 0 && (
                  <button
                    type="button"
                    onClick={handleJumpToNextDiffIssue}
                    title="Nhảy tới điểm lệch tiếp theo"
                    aria-label="Nhảy tới điểm lệch tiếp theo"
                    className="!min-h-0 px-1.5 py-1 border-l border-slate-200 dark:border-zinc-700 text-amber-700 dark:text-amber-300 hover:bg-amber-100/70 dark:hover:bg-amber-500/20 cursor-pointer"
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Right Group: Image Shelf + Retranslate Selection + Export */}
          <div className="flex flex-nowrap items-center gap-1.5 ml-auto shrink-0">
            <button
              type="button"
              data-proofread-image-shelf-btn="1"
              onClick={() => setImageShelfOpen((o) => !o)}
              aria-pressed={imageShelfOpen}
              title="Mở Kho ảnh để sao chép hoặc chèn mã ảnh vào bản dịch"
              className={`!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                imageShelfOpen
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden @[1120px]:inline">Kho ảnh</span>
            </button>

            <button
              type="button"
              disabled={!activeChapterId}
              onClick={openRetranslateModal}
              title="Dịch lại đoạn đang bôi đen"
              className={`!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap shrink-0 ${
                selectionInfo
                  ? 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs'
                  : 'border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden @[1020px]:inline">Dịch lại đoạn chọn</span>
              <span className="hidden @[780px]:inline @[1020px]:hidden">Dịch lại</span>
            </button>

            <div className="shrink-0">
              <ActionMenu
                compact
                label="Xuất bản"
                labelClassName="hidden @[660px]:inline"
                icon={<Download className="w-3.5 h-3.5" />}
                items={[
                  {
                    label: 'Xuất Docx',
                    icon: <FileText className="w-3.5 h-3.5 text-sky-600" />,
                    href: getVolumeDocxExportUrl(
                      selectedVolume.id,
                      'Times New Roman',
                    ),
                  },
                  {
                    label: 'Xuất Epub',
                    icon: <Download className="w-3.5 h-3.5 text-emerald-600" />,
                    href: getVolumeEpubExportUrl(selectedVolume.id),
                  },
                ]}
              />
            </div>
          </div>
        </div>

        {/* Error banner (only on real error) */}
        {errorMsg && (
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30 text-xs">
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </header>

      <TableLoadingBar active={loadingChapter} />

      {/* Main Workspace */}
      {chaptersLoaded && chapters.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-8">
          <div className="text-center space-y-2 text-sm text-slate-500 dark:text-zinc-400">
            <BookOpen className="w-8 h-8 mx-auto text-slate-300 dark:text-zinc-600" />
            <p>
              Tập này chưa có chương nào. Hãy nhập tệp EPUB / TXT / Word ở mục
              Quản lý truyện trước.
            </p>
          </div>
        </div>
      ) : layoutMode === 'interleaved' ? (
        /* INTERLEAVED PARAGRAPH-BY-PARAGRAPH MODE (Portrait Phones < 640px) with full toolbar */
        <div
          data-proofread-interleaved="1"
          className="relative flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5 bg-slate-50/40 dark:bg-zinc-950/30"
        >
          {trSearchOverlay}
          <div className="flex flex-wrap items-center justify-between gap-2 px-1 py-1 text-[11px] text-slate-500 dark:text-zinc-400 bg-white/90 dark:bg-zinc-900/90 rounded-xl border border-slate-200 dark:border-zinc-800">
            <span className="pl-1.5">
              Đan xen · Gốc{' '}
              <strong className="text-slate-700 dark:text-zinc-200">
                {diffAnalysis.rawCount}
              </strong>{' '}
              · Dịch{' '}
              <strong className="text-slate-700 dark:text-zinc-200">
                {diffAnalysis.trCount}
              </strong>
            </span>
            <div className="inline-flex items-center gap-1 pr-1">
              <button
                type="button"
                data-interleaved-find-btn="1"
                onClick={() => setTrSearchOpen((o) => !o)}
                title="Tìm và thay thế trong chương"
                className={`!min-h-0 p-1.5 rounded-lg border cursor-pointer ${
                  trSearchOpen
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300'
                }`}
              >
                <Search className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                data-interleaved-preview-btn="1"
                onClick={() =>
                  setViewMode((m) => (m === 'edit' ? 'preview' : 'edit'))
                }
                title={viewMode === 'preview' ? 'Chuyển sang Soạn thảo' : 'Xem trước định dạng'}
                className={`!min-h-0 p-1.5 rounded-lg border cursor-pointer ${
                  viewMode === 'preview'
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300'
                }`}
              >
                {viewMode === 'preview' ? (
                  <Edit3 className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setFontSize((s) => Math.max(13, s - 1))}
                className="!min-h-0 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-semibold cursor-pointer"
              >
                A-
              </button>
              <span className="font-mono w-6 text-center">{fontSize}</span>
              <button
                type="button"
                onClick={() => setFontSize((s) => Math.min(22, s + 1))}
                className="!min-h-0 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-semibold cursor-pointer"
              >
                A+
              </button>
              <button
                ref={toolsBtnRef}
                type="button"
                data-proofread-tools-btn="1"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setCaseMenuOpen(false)
                  setToolsMenuOpen((o) => !o)
                }}
                title="Đổi dấu ngoặc, cỡ chữ & hiển thị"
                className={`!min-h-0 p-1.5 rounded-lg border cursor-pointer ${
                  toolsMenuOpen
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300'
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {loadingChapter && !chapterData ? (
            <div className="space-y-2.5">
              {Array.from({ length: 5 }).map((_, i) => (
                <div
                  key={i}
                  className="h-28 rounded-2xl bg-slate-100 dark:bg-zinc-800/70 animate-pulse"
                />
              ))}
            </div>
          ) : (
            (() => {
              let lastSeenTrLine: number | null = null
              return diffAnalysis.alignedRows.map((row, rowIdx) => {
                const rawTextLine =
                  row.rawLine !== null
                    ? (interleavedRawLines[row.rawLine - 1] ?? '')
                    : ''
                const trTextLine =
                  row.trLine !== null
                    ? (interleavedTrLines[row.trLine - 1] ?? '')
                    : ''
                const prevTrLine = lastSeenTrLine
                if (row.trLine !== null) {
                  lastSeenTrLine = row.trLine
                }
                const segments =
                  rawTextLine && chapterData
                    ? tokenizeTextWithMatcher(
                        rawTextLine,
                        compiledGlossaryMatcher,
                      )
                    : []
                const cardKey =
                  row.rawLine !== null
                    ? `raw-${row.rawLine}`
                    : `tr-${row.trLine ?? rowIdx}`
                const estRows = Math.max(
                  2,
                  Math.min(12, Math.ceil((trTextLine.length || 30) / 36)),
                )
                return (
                  <div
                    key={cardKey}
                    data-interleaved-pair={rowIdx + 1}
                    className={`rounded-2xl border bg-white dark:bg-zinc-900 overflow-hidden shadow-xs ${
                      row.severity === 'error'
                        ? 'border-rose-300 dark:border-rose-500/40'
                        : row.severity === 'warning'
                          ? 'border-amber-300 dark:border-amber-500/40'
                          : 'border-slate-200 dark:border-zinc-800'
                    }`}
                  >
                    <div className="px-3 py-2 bg-slate-50/90 dark:bg-zinc-950/70 border-b border-slate-100 dark:border-zinc-800/90 space-y-1">
                      <div className="flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                        <span className="font-mono text-indigo-600 dark:text-indigo-400">
                          Đoạn #{row.rawParaIdx !== null ? row.rawParaIdx + 1 : rowIdx + 1}
                        </span>
                        {row.reason && (
                          <span className="text-amber-600 dark:text-amber-400 truncate">
                            {row.reason}
                          </span>
                        )}
                      </div>
                      {rawTextLine ? (
                        <div
                          style={{
                            fontSize: `${Math.max(13, fontSize - 1)}px`,
                            lineHeight: 1.65,
                            fontFamily: 'var(--app-font-family)',
                          }}
                          className="text-slate-700 dark:text-zinc-300 break-words select-text"
                        >
                          {segments.map((seg, sIdx) =>
                            seg.term ? (
                              <mark
                                key={sIdx}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleHoverTerm(
                                    seg.term!,
                                    e.currentTarget.getBoundingClientRect(),
                                    true,
                                  )
                                }}
                                className="rounded px-0.5 bg-amber-200/60 dark:bg-amber-500/25 text-inherit border-b border-amber-500/70 cursor-pointer"
                              >
                                {seg.text}
                              </mark>
                            ) : (
                              <span key={sIdx}>{seg.text}</span>
                            ),
                          )}
                        </div>
                      ) : (
                        <div className="text-[11px] italic text-amber-700/80 dark:text-amber-300/80">
                          Bản dịch tách thêm đoạn so với bản gốc
                        </div>
                      )}
                    </div>

                    <div className="p-2.5">
                      {viewMode === 'preview' ? (
                        <div className="rounded-xl border border-slate-100 dark:border-zinc-800 bg-white dark:bg-zinc-950/40">
                          <MarkdownPreview
                            content={trTextLine}
                            volumeId={selectedVolume.id}
                            fontSize={fontSize}
                            searchQuery={trFind}
                            searchCaseSensitive={trCase}
                            searchWholeWord={trWholeWord}
                            searchRegex={trRegex}
                            emptyPlaceholder="(Chưa dịch)"
                          />
                        </div>
                      ) : (
                        <textarea
                          data-interleaved-tr-input={rowIdx + 1}
                          aria-label={`Bản dịch đoạn ${rowIdx + 1}`}
                          rows={estRows}
                          value={trTextLine}
                          onChange={(e) =>
                            handleInterleavedEdit(
                              row.trLine,
                              prevTrLine,
                              e.target.value,
                            )
                          }
                          placeholder="Nhập bản dịch..."
                          style={{
                            fontSize: `${fontSize}px`,
                            lineHeight: 1.65,
                            fontFamily: 'var(--app-font-family)',
                          }}
                          className="w-full px-2.5 py-1.5 rounded-xl border border-slate-200/80 dark:border-zinc-700/80 bg-white dark:bg-zinc-950/50 text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 resize-y"
                        />
                      )}
                    </div>
                  </div>
                )
              })
            })()
          )}
        </div>
      ) : unifiedScrollActive ? (
        /* UNIFIED SINGLE-SCROLL DIFF ARCHITECTURE (Split + Đồng bộ cuộn ON + Markdown + Edit) */
        <div
          className={
            viewport.unlockViewportHeight
              ? 'flex-1 min-h-[280px] p-2.5 flex flex-col bg-slate-50/40 dark:bg-zinc-950/30'
              : 'flex-1 min-h-0 p-3 flex flex-col overflow-hidden bg-slate-50/40 dark:bg-zinc-950/30'
          }
        >
          {/* Fixed 2-column rounded card headers + matching fixed-height title strip (keeps Row #1 at exact Y=0) */}
          <div className="shrink-0 grid grid-cols-2 gap-3 pr-[10px]">
            <div className="rounded-t-2xl border border-b-0 border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
              {rawHeaderBar}
              {chapterData && (
                <div className="h-9 px-3.5 border-b border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 flex items-center gap-2 text-xs min-w-0">
                  <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-zinc-500">
                    Tiêu đề gốc
                  </span>
                  <span
                    title={chapterData.title || '(Trống)'}
                    className="truncate text-slate-700 dark:text-zinc-300 font-medium"
                  >
                    {chapterData.title || '(Không có tiêu đề gốc)'}
                  </span>
                </div>
              )}
            </div>
            <div className="rounded-t-2xl border border-b-0 border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
              {trHeaderBar}
              {chapterData && (
                <div className="h-9 px-3.5 border-b border-slate-200/80 dark:border-zinc-800 bg-emerald-50/35 dark:bg-zinc-950/50 flex items-center gap-2 text-xs min-w-0">
                  <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-emerald-700/80 dark:text-emerald-400/90">
                    Tiêu đề dịch
                  </span>
                  {chapterData.is_continuation ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-200/70 dark:bg-zinc-800 text-[11px] font-medium text-slate-600 dark:text-zinc-400 truncate">
                      Đoạn nối tiếp · không tạo tiêu đề mục lục riêng
                    </span>
                  ) : (
                    <input
                      type="text"
                      data-proofread-tr-title-input="1"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      placeholder="Nhập tiêu đề chương bản dịch (hiện ở mục lục xuất bản)..."
                      className="flex-1 min-w-0 h-7 px-2 rounded-md border border-transparent hover:border-emerald-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-white/75 dark:bg-zinc-900 text-xs font-semibold text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none"
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Relative wrapper keeps floating Find/Replace boxes pinned while sharedScrollRef scrolls */}
          <div className="relative flex-1 min-h-[240px] flex flex-col overflow-hidden">
            {(rawSearchOpen || trSearchOpen) && (
              <div className="pointer-events-none absolute inset-x-0 top-0 z-30 grid grid-cols-2 gap-3 pr-[10px]">
                <div className="relative">{rawSearchOverlay}</div>
                <div className="relative">{trSearchOverlay}</div>
              </div>
            )}

            <div
              ref={sharedScrollRef}
              data-proofread-shared-scroll="1"
              onWheel={markUserInteracted}
              onTouchMove={markUserInteracted}
              onPointerDown={markUserInteracted}
              onScroll={handleSharedPaneScroll}
              className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable]"
            >
              <div className="grid grid-cols-2 gap-3 items-stretch min-h-full">
                {/* LEFT COLUMN: BẢN GỐC (NO overflow-hidden so CM6 & sharedScrollRef stay 100% consistent) */}
                <section
                  data-proofread-side="raw"
                  className="min-w-0 min-h-full rounded-b-2xl border border-t-0 border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-900/75 shadow-xs overflow-visible"
                >
                  {rawTopPadPx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{ height: `${rawTopPadPx}px` }}
                    />
                  )}
                  {loadingChapter && !chapterData ? (
                    <div className="p-6 space-y-3">
                      <div className="h-4 w-3/4 rounded bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
                      <div className="h-4 w-5/6 rounded bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
                      <div className="h-4 w-2/3 rounded bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
                    </div>
                  ) : (
                    <div
                      ref={rawContentRef}
                      onMouseUp={captureRawSelection}
                      onMouseOver={handleRawContainerMouseOver}
                      onMouseOut={handleRawContainerMouseOut}
                      onClick={handleRawContainerClick}
                      style={{
                        fontSize: `${fontSize}px`,
                        lineHeight: 1.75,
                        padding: '16px 18px 16px 4px',
                        fontFamily: 'var(--app-font-family)',
                      }}
                      className="text-slate-800 dark:text-zinc-200 select-text"
                    >
                      {renderRawMarkdownWithSearch()}
                    </div>
                  )}
                </section>

                {/* RIGHT COLUMN: BẢN DỊCH TIẾNG VIỆT (NO overflow-hidden so CM6 resolves sharedScrollRef as scrollAncestor!) */}
                <section
                  data-proofread-side="translated"
                  className="min-w-0 min-h-full rounded-b-2xl border border-t-0 border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xs overflow-visible"
                >
                  {trTopPadPx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{ height: `${trTopPadPx}px` }}
                    />
                  )}
                  <TranslationCodeEditor
                    ref={editorRef}
                    docKey={
                      chapterData
                        ? `${volumeId ?? 0}:${chapterData.id}`
                        : `empty:${volumeId ?? 0}`
                    }
                    externalRevision={externalDocRev}
                    value={draftText}
                    fontSize={fontSize}
                    autoHeight
                    searchHighlight={trSearchHighlightSpec}
                    diffLineHighlights={
                      showDiffMarkers
                        ? diffAnalysis.trLineHighlights
                        : undefined
                    }
                    alignmentWidgets={
                      alignmentActive ? trAlignmentWidgets : undefined
                    }
                    onChange={setDraftText}
                    onMultiLinePasteNearTop={handleMultiLinePasteNearTop}
                    onSelectionChange={handleEditorSelectionChange}
                    onRequestFind={handleRequestEditorFind}
                    onRequestSave={handleRequestEditorSave}
                    onGeometryChange={() => {
                      if (Date.now() < jumpLockUntilRef.current) return
                      scheduleAlignmentRecompute(100)
                      scheduleDomAlignmentVerify()
                    }}
                  />
                </section>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* INDEPENDENT-PANE ARCHITECTURE (Sync OFF, Single-pane, Reader or Preview mode) */
        <div
          className={`${
            viewport.unlockViewportHeight
              ? 'flex-1 min-h-[280px] p-2.5 grid gap-3 bg-slate-50/40 dark:bg-zinc-950/30'
              : 'flex-1 min-h-0 p-3 grid gap-3 overflow-hidden bg-slate-50/40 dark:bg-zinc-950/30'
          } ${
            layoutMode === 'split'
              ? 'grid-cols-2'
              : 'grid-cols-1'
          }`}
        >
          {/* LEFT COLUMN: BẢN GỐC */}
          {showRawPane && (
            <section
              data-proofread-side="raw"
              className="flex flex-col min-h-0 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-900/75 overflow-hidden shadow-xs"
            >
              {rawHeaderBar}
              {chapterData && (
                <div className="shrink-0 h-9 px-3.5 border-b border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 flex items-center gap-2 text-xs min-w-0">
                  <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-zinc-500">
                    Tiêu đề gốc
                  </span>
                  <span
                    title={chapterData.title || '(Trống)'}
                    className="truncate text-slate-700 dark:text-zinc-300 font-medium"
                  >
                    {chapterData.title || '(Không có tiêu đề gốc)'}
                  </span>
                </div>
              )}

              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                {rawSearchOverlay}

                <div
                  ref={rawScrollRef}
                  data-proofread-raw-scroll="1"
                  onWheel={markUserInteracted}
                  onTouchMove={markUserInteracted}
                  onScroll={handleRawPaneScroll}
                  onMouseUp={captureRawSelection}
                  className="flex-1 overflow-y-auto [scrollbar-gutter:stable]"
                >
                  {loadingChapter && !chapterData ? (
                    <div className="p-6 space-y-3">
                      <div className="h-4 w-3/4 rounded bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
                      <div className="h-4 w-5/6 rounded bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
                      <div className="h-4 w-2/3 rounded bg-slate-200/70 dark:bg-zinc-800 animate-pulse" />
                    </div>
                  ) : chapterData && rawViewMode === 'reader' ? (
                    <SafeReaderView
                      sourceHtml={chapterData.source_html}
                      rawText={chapterData.raw_text}
                      sourceLang={selectedSeries?.source_lang}
                      volumeId={selectedVolume.id}
                      fontSize={fontSize}
                      glossaryHighlights={chapterData.glossary_highlights}
                      compiledMatcher={compiledGlossaryMatcher}
                      diffHighlights={
                        showDiffMarkers && layoutMode === 'split'
                          ? diffAnalysis.rawHighlights
                          : undefined
                      }
                      searchQuery={rawSearchQuery}
                      searchCaseSensitive={rawSearchCase}
                      searchWholeWord={rawSearchWholeWord}
                      searchRegex={rawSearchRegex}
                      activeSearchIndex={
                        rawMatchCount > 0
                          ? ((rawSearchIdx % rawMatchCount) + rawMatchCount) %
                            rawMatchCount
                          : -1
                      }
                      onHoverTerm={handleHoverTerm}
                      onLeaveTerm={handleLeaveTerm}
                    />
                  ) : (
                    <div
                      ref={rawContentRef}
                      onMouseOver={handleRawContainerMouseOver}
                      onMouseOut={handleRawContainerMouseOut}
                      onClick={handleRawContainerClick}
                      style={{
                        fontSize: `${fontSize}px`,
                        lineHeight: 1.75,
                        padding: '16px 18px 16px 4px',
                        fontFamily: 'var(--app-font-family)',
                      }}
                      className="text-slate-800 dark:text-zinc-200 select-text"
                    >
                      {renderRawMarkdownWithSearch()}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* RIGHT COLUMN: BẢN DỊCH TIẾNG VIỆT */}
          {showTranslatedPane && (
            <section
              data-proofread-side="translated"
              className="flex flex-col min-h-0 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs"
            >
              {trHeaderBar}
              {chapterData && (
                <div className="shrink-0 h-9 px-3.5 border-b border-slate-200/80 dark:border-zinc-800 bg-emerald-50/35 dark:bg-zinc-950/50 flex items-center gap-2 text-xs min-w-0">
                  <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-emerald-700/80 dark:text-emerald-400/90">
                    Tiêu đề dịch
                  </span>
                  {chapterData.is_continuation ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-200/70 dark:bg-zinc-800 text-[11px] font-medium text-slate-600 dark:text-zinc-400 truncate">
                      Đoạn nối tiếp · không tạo tiêu đề mục lục riêng
                    </span>
                  ) : (
                    <input
                      type="text"
                      data-proofread-tr-title-input="1"
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      placeholder="Nhập tiêu đề chương bản dịch (hiện ở mục lục xuất bản)..."
                      className="flex-1 min-w-0 h-7 px-2 rounded-md border border-transparent hover:border-emerald-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-white/75 dark:bg-zinc-900 text-xs font-semibold text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none"
                    />
                  )}
                </div>
              )}

              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                {trSearchOverlay}

                {viewMode === 'preview' ? (
                  <div
                    ref={previewScrollRef}
                    onWheel={markUserInteracted}
                    onTouchMove={markUserInteracted}
                    onScroll={(e) => handleTrPaneScroll(e.currentTarget)}
                    className="flex-1 overflow-y-auto [scrollbar-gutter:stable]"
                  >
                    <MarkdownPreview
                      content={draftText}
                      volumeId={selectedVolume.id}
                      fontSize={fontSize}
                      searchQuery={trFind}
                      searchCaseSensitive={trCase}
                      searchWholeWord={trWholeWord}
                      searchRegex={trRegex}
                      activeSearchIndex={clampedTrIdx}
                      emptyPlaceholder="Chưa có bản dịch."
                    />
                  </div>
                ) : (
                  <div className="flex-1 min-h-0 flex flex-col">
                    <TranslationCodeEditor
                      ref={editorRef}
                      docKey={
                        chapterData
                          ? `${volumeId ?? 0}:${chapterData.id}`
                          : `empty:${volumeId ?? 0}`
                      }
                      externalRevision={externalDocRev}
                      value={draftText}
                      fontSize={fontSize}
                      autoHeight={false}
                      searchHighlight={trSearchHighlightSpec}
                      diffLineHighlights={
                        showDiffMarkers && layoutMode === 'split'
                          ? diffAnalysis.trLineHighlights
                          : undefined
                      }
                      alignmentWidgets={undefined}
                      onChange={setDraftText}
                      onMultiLinePasteNearTop={handleMultiLinePasteNearTop}
                      onSelectionChange={handleEditorSelectionChange}
                      onRequestFind={handleRequestEditorFind}
                      onRequestSave={handleRequestEditorSave}
                      onScroll={handleTrPaneScroll}
                    />
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      )}

      {/* Image Shelf Slide-over Drawer (non-intrusive overlay, preserves Split scroll) */}
      {imageShelfOpen && selectedVolume && (
        <div
          data-proofread-image-drawer="1"
          className="fixed inset-0 z-40 flex justify-end"
        >
          <div
            className="flex-1 bg-slate-950/35 backdrop-blur-[1px]"
            onClick={() => setImageShelfOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-[min(460px,94vw)] h-full shadow-2xl border-l border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
            <ImageShelfPanel
              volume={selectedVolume}
              variant="drawer"
              activeChapterId={activeChapterId}
              onClose={() => setImageShelfOpen(false)}
              onOpenChapter={(imgItem: VolumeImageItem) => {
                const targetChId =
                  imgItem.chapter_id ??
                  chapters.find(
                    (c) =>
                      c.chapter_index ===
                      (imgItem.chapter_index ?? imgItem.used_in_chapters[0]),
                  )?.id ??
                  null
                if (!targetChId) return
                setImageShelfOpen(false)
                const preferredSide: 'translated' | 'raw' =
                  imgItem.side === 'translated' ||
                  (imgItem.used_in_tr_chapters?.length ?? 0) > 0
                    ? 'translated'
                    : 'raw'
                const nextJump: ProofreadJumpTarget = {
                  chapterId: targetChId,
                  side: preferredSide,
                  lineNumber: 1,
                  matchStart: 0,
                  matchEnd: 0,
                  imageFilename: imgItem.filename,
                  token: Date.now(),
                }
                pendingScrollRestoreRef.current = null
                explicitChapterSwitchRef.current = false
                pendingJumpRef.current = nextJump
                if (preferredSide === 'raw') {
                  if (rawViewMode !== 'markdown') setRawViewMode('markdown')
                  if (layoutMode === 'translated') setLayoutMode('split')
                } else {
                  if (viewMode !== 'edit') setViewMode('edit')
                  if (layoutMode === 'raw') setLayoutMode('split')
                }
                if (targetChId !== activeChapterId) {
                  setActiveChapterId(targetChId)
                  if (volumeId !== null) {
                    onActiveChapterChange?.(volumeId, targetChId)
                  }
                } else {
                  // Trigger jump effect immediately for same-chapter jump
                  setLocalJumpNonce((n) => n + 1)
                }
              }}
              onInsertMarkdown={(mdTag) => {
                if (viewMode !== 'edit') setViewMode('edit')
                editorRef.current?.insertAtCursor(mdTag, { asBlockLine: true })
                if (onNotifySystem) {
                  onNotifySystem({
                    level: 'success',
                    title: 'Kho ảnh',
                    message: 'Đã chèn mã ảnh vào bản dịch.',
                  })
                }
              }}
              onNotify={(msg) =>
                onNotifySystem?.({
                  level: 'success',
                  title: 'Kho ảnh',
                  message: msg,
                })
              }
              onError={setErrorMsg}
            />
          </div>
        </div>
      )}

      {/* Non-intrusive floating toast (never shifts header or editor layout) */}
      {toastMsg && (
        <div className="fixed bottom-4 right-4 z-50 pointer-events-none px-3.5 py-2 rounded-xl bg-emerald-600 text-white shadow-lg text-xs font-medium max-w-sm">
          {toastMsg}
        </div>
      )}

      {/* Portal Dropdown: Change Case (Aa) */}
      {caseMenuOpen &&
        caseMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={casePortalRef}
            role="menu"
            data-proofread-case-menu="1"
            aria-label="Chọn kiểu chữ"
            style={{
              position: 'fixed',
              left: `${caseMenuPos.left}px`,
              top: `${caseMenuPos.top}px`,
              transform: caseMenuPos.openUp ? 'translateY(-100%)' : undefined,
              width: '240px',
              zIndex: 60,
            }}
            className="rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl py-1.5 text-xs whitespace-normal"
          >
            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Đổi kiểu chữ (bôi đen / từ hiện tại)
            </div>
            {CHANGE_CASE_OPTIONS.map((opt) => (
              <button
                key={opt.mode}
                type="button"
                role="menuitem"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleApplyChangeCase(opt.mode)}
                className="w-full !min-h-0 flex items-center gap-2.5 px-3 py-1.5 text-left text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 transition-colors cursor-pointer"
              >
                <span className="w-7 text-center font-mono text-[11px] font-bold px-1 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-indigo-600 dark:text-indigo-300 shrink-0">
                  {opt.badge}
                </span>
                <span className="font-medium truncate">{opt.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}

      {/* Portal Dropdown: Quotes & Font Size */}
      {toolsMenuOpen &&
        toolsMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={toolsPortalRef}
            role="menu"
            data-proofread-tools-menu="1"
            aria-label="Công cụ dấu ngoặc và cỡ chữ"
            style={{
              position: 'fixed',
              left: `${toolsMenuPos.left}px`,
              top: `${toolsMenuPos.top}px`,
              transform: toolsMenuPos.openUp ? 'translateY(-100%)' : undefined,
              width: '260px',
              zIndex: 60,
            }}
            className="rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl py-2 text-xs whitespace-normal"
          >
            <div className="px-3 pb-2 mb-1.5 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-600 dark:text-zinc-300">
                Cỡ chữ ({fontSize}px)
              </span>
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setFontSize((s) => Math.max(13, s - 1))}
                  className="!min-h-0 px-2 py-0.5 rounded border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 font-semibold cursor-pointer text-slate-700 dark:text-zinc-200"
                >
                  A-
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setFontSize((s) => Math.min(22, s + 1))}
                  className="!min-h-0 px-2 py-0.5 rounded border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 font-semibold cursor-pointer text-slate-700 dark:text-zinc-200"
                >
                  A+
                </button>
              </div>
            </div>

            <label
              className="px-3 pb-2 mb-1.5 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2 cursor-pointer select-none"
              title="Mặc định chỉ tô sáng thuật ngữ ở trạng thái Đã duyệt. Bật tùy chọn này để xem thêm các từ Đã dịch chờ duyệt."
            >
              <span className="text-[11px] font-medium text-slate-700 dark:text-zinc-300">
                Hiện cả từ chờ duyệt
              </span>
              <input
                type="checkbox"
                data-include-unapproved-toggle="1"
                checked={includeUnapprovedTerms}
                onChange={(e) => {
                  const next = e.target.checked
                  setIncludeUnapprovedTerms(next)
                  includeUnapprovedRef.current = next
                  if (activeChapterId !== null) {
                    void loadChapterData(activeChapterId, {
                      silent: true,
                      includeUnapproved: next,
                    })
                  }
                }}
                className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
              />
            </label>

            <div className="px-3 py-1 flex items-center justify-between gap-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1">
                <Quote className="w-3 h-3" />
                <span>Đổi dấu ngoặc</span>
              </div>
              <div
                className="inline-flex items-center rounded-md bg-slate-100 dark:bg-zinc-800 p-0.5 gap-0.5"
                role="group"
                aria-label="Phạm vi đổi dấu ngoặc"
              >
                <button
                  type="button"
                  data-quote-scope="chapter"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuoteScope('chapter')}
                  title="Toàn chương (ưu tiên đoạn đang bôi đen)"
                  aria-label="Phạm vi toàn chương"
                  aria-pressed={quoteScope === 'chapter'}
                  className={`!min-h-0 p-1 rounded cursor-pointer transition-colors ${
                    quoteScope === 'chapter'
                      ? 'bg-white dark:bg-zinc-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-quote-scope="volume"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuoteScope('volume')}
                  title="Toàn tập hiện tại"
                  aria-label="Phạm vi toàn tập"
                  aria-pressed={quoteScope === 'volume'}
                  className={`!min-h-0 p-1 rounded cursor-pointer transition-colors ${
                    quoteScope === 'volume'
                      ? 'bg-white dark:bg-zinc-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                  }`}
                >
                  <FileStack className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-quote-scope="series"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuoteScope('series')}
                  title="Toàn bộ truyện"
                  aria-label="Phạm vi toàn bộ truyện"
                  aria-pressed={quoteScope === 'series'}
                  className={`!min-h-0 p-1 rounded cursor-pointer transition-colors ${
                    quoteScope === 'series'
                      ? 'bg-white dark:bg-zinc-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                  }`}
                >
                  <BookCopy className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            {(
              [
                ['double_to_curly', '"" → “” (Ngoặc kép cong)'],
                ['curly_to_double', '“” → "" (Ngoặc kép thẳng)'],
                ['single_to_curly', "'' → ‘’ (Ngoặc đơn cong)"],
                ['curly_to_single', "‘’ → '' (Ngoặc đơn thẳng)"],
                ['jp_to_curly', '「」 → “” (Ngoặc Nhật sang cong)'],
              ] as Array<[QuoteTransformKind, string]>
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                role="menuitem"
                disabled={quoteBusy}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleApplyQuoteTransform(kind, label)}
                className="w-full !min-h-0 text-left px-3 py-1.5 text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 disabled:opacity-45 cursor-pointer"
              >
                {label}
              </button>
            ))}
          </div>,
          document.body,
        )}

      {/* 2-Tier Portal Popover when highlighting text in Raw pane (Quick Lookup + Quick Add Term) */}
      {rawSelPopover &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={rawSelPopoverRef}
            data-raw-selection-popover="1"
            role="dialog"
            aria-label="Tra nhanh hoặc thêm thuật ngữ từ Bản gốc"
            style={{
              position: 'fixed',
              left: `${rawSelPopoverPos?.left ?? rawSelPopover.anchorRect.left}px`,
              top: `${rawSelPopoverPos?.top ?? rawSelPopover.anchorRect.bottom + 8}px`,
              zIndex: 70,
            }}
            className="rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl text-xs"
          >
            {rawSelPopover.mode === 'actions' && (
              <div className="p-1.5 flex items-center gap-1 whitespace-nowrap">
                <button
                  type="button"
                  data-raw-sel-lookup-btn="1"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleOpenRawQuickLookup()}
                  className="!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 hover:text-indigo-700 dark:hover:text-indigo-300 font-medium cursor-pointer"
                >
                  <BookMarked className="w-3.5 h-3.5 text-indigo-500" />
                  Tra kho thuật ngữ
                </button>
                <div className="w-px h-4 bg-slate-200 dark:bg-zinc-700" />
                <button
                  type="button"
                  data-raw-sel-add-btn="1"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleOpenRawQuickAdd}
                  className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-500/15 font-semibold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Thêm thuật ngữ
                </button>
              </div>
            )}

            {rawSelPopover.mode === 'lookup' && (
              <div className="w-[340px] max-w-[92vw] p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-zinc-800">
                  <div className="min-w-0 flex items-center gap-1.5">
                    <BookMarked className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                    <span className="font-semibold text-slate-800 dark:text-zinc-100 truncate">
                      Tra: “{rawSelPopover.text}”
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {onOpenTermInGlossary && (
                      <button
                        type="button"
                        onClick={() =>
                          handleOpenQueryInGlossary(rawSelPopover.text)
                        }
                        title="Mở trong Thuật ngữ"
                        aria-label="Mở trong Thuật ngữ"
                        className="!min-h-0 p-1 rounded text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setRawSelPopover(null)}
                      aria-label="Đóng"
                      className="!min-h-0 p-1 rounded text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {rawLookupLoading ? (
                  <div className="py-4 flex items-center justify-center gap-2 text-slate-500">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500" />
                    Đang tra Kho thuật ngữ...
                  </div>
                ) : rawLookupError ? (
                  <div className="text-rose-600 dark:text-rose-400 text-[11px]">
                    {rawLookupError}
                  </div>
                ) : rawLookupItems.length === 0 ? (
                  <div className="py-2 space-y-2 text-center">
                    <p className="text-slate-500 dark:text-zinc-400 text-[11px]">
                      Chưa có thuật ngữ nào khớp với “{rawSelPopover.text}”.
                    </p>
                    <button
                      type="button"
                      onClick={handleOpenRawQuickAdd}
                      className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Thêm thuật ngữ này
                    </button>
                  </div>
                ) : (
                  <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800 space-y-1">
                    {rawLookupItems.map((item) => (
                      <div key={item.id} className="pt-1.5 first:pt-0 space-y-0.5">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                            {item.source_term}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                              {item.term_type}
                            </span>
                            {onOpenTermInGlossary && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleOpenQueryInGlossary(item.source_term)
                                }
                                title="Mở trong Thuật ngữ"
                                className="!min-h-0 p-0.5 rounded text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                              >
                                <ExternalLink className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="text-indigo-700 dark:text-indigo-300 font-medium">
                          {item.vi_term || '(Chưa dịch)'}
                        </div>
                        {(item.han_viet || item.reading) && (
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                            {[
                              item.han_viet ? `HV: ${item.han_viet}` : '',
                              item.reading ? `Âm: ${item.reading}` : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {rawSelPopover.mode === 'add' && (
              <form
                onSubmit={(e) => void handleSaveQuickTerm(e)}
                className="w-[350px] max-w-[92vw] p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-zinc-800">
                  <span className="font-semibold text-slate-800 dark:text-zinc-100 flex items-center gap-1">
                    <Plus className="w-3.5 h-3.5 text-emerald-600" />
                    Thêm thuật ngữ nhanh
                  </span>
                  <button
                    type="button"
                    onClick={() => setRawSelPopover(null)}
                    aria-label="Đóng"
                    className="!min-h-0 p-1 rounded text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {quickTermError && (
                  <div className="px-2 py-1 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 text-[11px]">
                    {quickTermError}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-1.5">
                  <label className="col-span-2 block space-y-0.5">
                    <span className="text-[10px] font-semibold text-slate-500">
                      Từ gốc *
                    </span>
                    <input
                      type="text"
                      required
                      value={quickTermForm.source_term}
                      onChange={(e) =>
                        setQuickTermForm((f) => ({
                          ...f,
                          source_term: e.target.value,
                        }))
                      }
                      className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs"
                    />
                  </label>
                  <label className="col-span-2 block space-y-0.5">
                    <span className="text-[10px] font-semibold text-slate-500">
                      Nghĩa Việt
                    </span>
                    <input
                      type="text"
                      autoFocus
                      value={quickTermForm.vi_term}
                      onChange={(e) =>
                        setQuickTermForm((f) => ({
                          ...f,
                          vi_term: e.target.value,
                        }))
                      }
                      placeholder="Nhập nghĩa tiếng Việt..."
                      className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                    />
                  </label>
                  {selectedSeries?.source_lang !== 'en' && (
                    <label className="block space-y-0.5">
                      <span className="text-[10px] font-semibold text-slate-500">
                        Phiên âm
                      </span>
                      <input
                        type="text"
                        value={quickTermForm.reading}
                        onChange={(e) =>
                          setQuickTermForm((f) => ({
                            ...f,
                            reading: e.target.value,
                          }))
                        }
                        className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                      />
                    </label>
                  )}
                  <label
                    className={`${
                      selectedSeries?.source_lang === 'en' ? 'col-span-2 ' : ''
                    }block space-y-0.5`}
                  >
                    <span className="text-[10px] font-semibold text-slate-500">
                      {selectedSeries?.source_lang === 'en'
                        ? 'Hán-Việt (tùy chọn)'
                        : 'Hán-Việt'}
                    </span>
                    <input
                      type="text"
                      value={quickTermForm.han_viet}
                      placeholder={
                        selectedSeries?.source_lang === 'en'
                          ? 'VD: Tử Thần Thực Tử, Kim Đan...'
                          : undefined
                      }
                      onChange={(e) =>
                        setQuickTermForm((f) => ({
                          ...f,
                          han_viet: e.target.value,
                        }))
                      }
                      className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                    />
                  </label>
                  {selectedSeries?.source_lang !== 'en' && (
                    <label className="col-span-2 block space-y-0.5">
                      <span className="text-[10px] font-semibold text-slate-500">
                        Tiếng Anh
                      </span>
                      <input
                        type="text"
                        value={quickTermForm.english_meaning}
                        onChange={(e) =>
                          setQuickTermForm((f) => ({
                            ...f,
                            english_meaning: e.target.value,
                          }))
                        }
                        className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                      />
                    </label>
                  )}
                  <label className="block space-y-0.5">
                    <span className="text-[10px] font-semibold text-slate-500">
                      Loại
                    </span>
                    <select
                      value={quickTermForm.term_type}
                      onChange={(e) =>
                        setQuickTermForm((f) => ({
                          ...f,
                          term_type: e.target.value,
                        }))
                      }
                      className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                    >
                      {TERM_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-0.5">
                    <span className="text-[10px] font-semibold text-slate-500">
                      Trạng thái
                    </span>
                    <select
                      value={quickTermForm.status}
                      onChange={(e) =>
                        setQuickTermForm((f) => ({
                          ...f,
                          status: e.target.value as GlossaryStatus,
                        }))
                      }
                      className="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs"
                    >
                      {(
                        ['approved', 'translated', 'new', 'ignored'] as GlossaryStatus[]
                      ).map((st) => (
                        <option key={st} value={st}>
                          {GLOSSARY_STATUS_META[st].label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="pt-1 flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setRawSelPopover(null)}
                    className="!min-h-0 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={quickTermSaving || !quickTermForm.source_term.trim()}
                    className="!min-h-0 inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white font-semibold cursor-pointer"
                  >
                    {quickTermSaving && (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    )}
                    Lưu
                  </button>
                </div>
              </form>
            )}
          </div>,
          document.body,
        )}

      {/* Smart Portal Glossary Popover (auto-flips above/below, hoverable + pinnable, deep-link to Glossary) */}
      {hoveredTerm &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`Thuật ngữ ${hoveredTerm.term.source_term}`}
            onMouseEnter={cancelHoverClose}
            onMouseLeave={handleLeaveTerm}
            style={{
              left: popoverPos?.left ?? hoveredTerm.anchorRect.left,
              top: popoverPos?.top ?? hoveredTerm.anchorRect.bottom + 8,
              visibility: popoverPos ? 'visible' : 'hidden',
            }}
            data-placement={popoverPos?.placement ?? 'below'}
            className="fixed z-50 w-76 pointer-events-auto rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl p-3 text-xs space-y-1.5"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="font-bold text-sm text-slate-900 dark:text-zinc-100 break-words">
                {hoveredTerm.term.source_term}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                {hoveredTerm.term.status === 'translated' && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 text-[10px] font-semibold">
                    Chờ duyệt
                  </span>
                )}
                <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 text-[10px] font-semibold">
                  {hoveredTerm.term.term_type}
                </span>
                {onOpenTermInGlossary && (
                  <button
                    type="button"
                    title="Mở trong Thuật ngữ"
                    aria-label="Mở trong Thuật ngữ"
                    onClick={() => handleOpenTermInGlossary(hoveredTerm.term)}
                    className="!min-h-0 p-1 rounded-md text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/20 cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" />
                  </button>
                )}
                {hoveredTerm.pinned && (
                  <button
                    type="button"
                    aria-label="Đóng chú giải thuật ngữ"
                    onClick={() => setHoveredTerm(null)}
                    className="!min-h-0 p-0.5 rounded text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
            <div className="text-emerald-700 dark:text-emerald-400 font-semibold">
              Việt: {hoveredTerm.term.vi_term || '(Chưa dịch)'}
            </div>
            {hoveredTerm.term.han_viet && (
              <div className="text-slate-600 dark:text-zinc-300">
                Hán-Việt: <strong>{hoveredTerm.term.han_viet}</strong>
              </div>
            )}
            {hoveredTerm.term.reading && (
              <div className="text-slate-500 dark:text-zinc-400 font-mono text-[11px]">
                Phiên âm: {hoveredTerm.term.reading}
              </div>
            )}
            {hoveredTerm.term.english_meaning && (
              <div className="text-slate-400 text-[11px]">
                EN: {hoveredTerm.term.english_meaning}
              </div>
            )}
          </div>,
          document.body,
        )}

      {/* Retranslate Selection Modal (3-tier fixed header/body/footer + Esc/backdrop) */}
      {retransModalOpen && selectionInfo && (
        <div
          onClick={() => {
            if (!retransLoading) setRetransModalOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-indigo-500" />
                <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                  Dịch lại đoạn đang bôi đen
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!retransLoading) setRetransModalOpen(false)
                }}
                aria-label="Đóng"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-4 text-xs">
              <div>
                <div className="font-semibold text-slate-500 mb-1">
                  Đoạn đang bôi đen (
                  {selectionInfo.side === 'raw'
                    ? 'từ cột Bản gốc'
                    : 'từ cột Bản dịch'}
                  ):
                </div>
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 max-h-32 overflow-y-auto whitespace-pre-wrap text-sm">
                  {selectionInfo.text}
                </div>
              </div>

              <div>
                <label className="block font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Ghi chú cho AI (tùy chọn)
                </label>
                <input
                  type="text"
                  value={retransInstruction}
                  onChange={(e) => setRetransInstruction(e.target.value)}
                  placeholder="Nhập yêu cầu chỉnh sửa..."
                  className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                />
              </div>

              {retransResult !== null && (
                <div>
                  <div className="flex items-center justify-between font-semibold text-emerald-700 dark:text-emerald-400 mb-1">
                    <span>Đoạn dịch mới đề xuất:</span>
                    {retransSlot && (
                      <span className="font-mono text-[10px] text-slate-400">
                        via {retransSlot}
                      </span>
                    )}
                  </div>
                  <textarea
                    rows={5}
                    value={retransResult}
                    onChange={(e) => setRetransResult(e.target.value)}
                    className="w-full resize-y p-3 rounded-xl bg-emerald-50/40 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-sm leading-relaxed"
                  />
                </div>
              )}
            </div>

            <div className="shrink-0 px-6 py-4 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!retransLoading) setRetransModalOpen(false)
                }}
                className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={retransLoading}
                onClick={() => void handleRunSelectionRetranslate()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {retransLoading ? 'Đang dịch lại...' : 'Dịch lại bằng Gemini'}
              </button>
              {retransResult !== null && (
                <button
                  type="button"
                  onClick={handleApplyRetranslatedSelection}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                >
                  Thay thế vào bản dịch
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
