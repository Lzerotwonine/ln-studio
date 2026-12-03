import {
  AlertTriangle,
  Bold,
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
  Eye,
  FileText,
  Italic,
  Link2,
  Quote,
  Replace,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Unlink2,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActionMenu } from '../components/ActionMenu'
import { MarkdownPreview } from '../components/MarkdownPreview'
import { SafeReaderView } from '../components/SafeReaderView'
import { TaskModelSelector } from '../components/TaskModelSelector'
import {
  type EditorSelectionRange,
  TranslationCodeEditor,
  type TranslationCodeEditorHandle,
} from '../components/TranslationCodeEditor'
import {
  extractErrorMessage,
  fetchChapterProofread,
  fetchVolumeChapters,
  findReplaceVolume,
  getVolumeDocxExportUrl,
  getVolumeEpubExportUrl,
  retranslateChapterSelection,
  saveChapterTranslation,
} from '../lib/api'
import { computeParagraphDiff } from '../lib/paragraphDiff'
import {
  CHANGE_CASE_OPTIONS,
  type ChangeCaseMode,
} from '../lib/vietnameseCase'
import type {
  ChapterProofreadData,
  ChapterSummary,
  FindReplaceResponse,
  GlossaryHighlightItem,
  Series,
  Volume,
} from '../types'
import { formatChapterDisplayTitle, formatVolumeLabel } from '../types'

interface ProofreadTabProps {
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onBackToDashboard: () => void
  initialChapterId?: number | null
  onActiveChapterChange?: (volumeId: number, chapterId: number | null) => void
}

type SaveState = 'saved' | 'dirty' | 'saving' | 'error'
type LayoutMode = 'split' | 'raw' | 'translated'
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

interface RawSegment {
  text: string
  term: GlossaryHighlightItem | null
}

function tokenizeRawWithGlossary(
  rawText: string,
  highlights: GlossaryHighlightItem[],
): RawSegment[] {
  if (!rawText || highlights.length === 0) {
    return [{ text: rawText, term: null }]
  }

  const termMap = new Map<string, GlossaryHighlightItem>()
  const uniqueTerms: string[] = []
  const sorted = [...highlights].sort(
    (a, b) => b.source_term.length - a.source_term.length,
  )
  for (const item of sorted) {
    const key = item.source_term
    if (!key || termMap.has(key)) continue
    termMap.set(key, item)
    uniqueTerms.push(escapeRegExp(key))
    if (uniqueTerms.length >= 400) break
  }

  if (uniqueTerms.length === 0) {
    return [{ text: rawText, term: null }]
  }

  const regex = new RegExp(`(${uniqueTerms.join('|')})`, 'g')
  const parts = rawText.split(regex)
  return parts
    .filter((p) => p.length > 0)
    .map((p) => ({
      text: p,
      term: termMap.get(p) ?? null,
    }))
}

function scrollChildIntoLocalContainer(
  container: HTMLElement | null,
  child: HTMLElement | null,
) {
  if (!container || !child) return
  const cRect = container.getBoundingClientRect()
  const elRect = child.getBoundingClientRect()
  const targetTop =
    container.scrollTop + (elRect.top - cRect.top) - container.clientHeight / 3
  container.scrollTo({
    top: Math.max(0, targetTop),
    behavior: 'smooth',
  })
}

export function ProofreadTab({
  selectedSeries,
  selectedVolume,
  onBackToDashboard,
  initialChapterId = null,
  onActiveChapterChange,
}: ProofreadTabProps) {
  const [chapters, setChapters] = useState<ChapterSummary[]>([])
  const [activeChapterId, setActiveChapterId] = useState<number | null>(null)
  const initialChapterIdRef = useRef<number | null>(initialChapterId)
  initialChapterIdRef.current = initialChapterId
  const [chapterData, setChapterData] = useState<ChapterProofreadData | null>(
    null,
  )
  const [loadingChapter, setLoadingChapter] = useState(false)
  const chapterLoadSeqRef = useRef(0)

  // Layout & View modes — auto-default to single-pane on narrow screens (< 768px)
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768
      ? 'translated'
      : 'split',
  )
  const [syncScroll, setSyncScroll] = useState(true)
  const [showDiffMarkers, setShowDiffMarkers] = useState(true)
  const [diffIssueCursor, setDiffIssueCursor] = useState(-1)
  const [rawViewMode, setRawViewMode] = useState<RawViewMode>('reader')
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>('edit')
  const [fontSize, setFontSize] = useState<number>(16)

  // Synchronized scroll lock refs (prevent scroll echo loops)
  const scrollSyncDriverRef = useRef<'raw' | 'tr' | 'programmatic' | null>(null)
  const scrollSyncTimerRef = useRef<number | null>(null)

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

  // Editor & Auto-save state
  const [draftText, setDraftText] = useState('')
  const [savedText, setSavedText] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [retransModelOverride, setRetransModelOverride] = useState<string>('')

  // In-chapter Search (Left: Bản gốc) — Aa / ab / .*
  const [rawSearchOpen, setRawSearchOpen] = useState(false)
  const [rawSearchQuery, setRawSearchQuery] = useState('')
  const [rawSearchCase, setRawSearchCase] = useState(false)
  const [rawSearchWholeWord, setRawSearchWholeWord] = useState(false)
  const [rawSearchRegex, setRawSearchRegex] = useState(false)
  const [rawSearchIdx, setRawSearchIdx] = useState(0)
  const [rawMatchCount, setRawMatchCount] = useState(0)
  const rawScrollRef = useRef<HTMLDivElement | null>(null)

  // In-chapter Find & Replace (Right: Bản dịch tiếng Việt) — Aa / ab / .* / AB
  const [trSearchOpen, setTrSearchOpen] = useState(false)
  const [trReplaceExpanded, setTrReplaceExpanded] = useState(false)
  const [trFind, setTrFind] = useState('')
  const [trReplace, setTrReplace] = useState('')
  const [trCase, setTrCase] = useState(false)
  const [trWholeWord, setTrWholeWord] = useState(false)
  const [trRegex, setTrRegex] = useState(false)
  const [trPreserveCase, setTrPreserveCase] = useState(false)
  const [trSearchIdx, setTrSearchIdx] = useState(0)
  const trFindInputRef = useRef<HTMLInputElement | null>(null)
  const trReplaceInputRef = useRef<HTMLInputElement | null>(null)
  const previewScrollRef = useRef<HTMLDivElement | null>(null)

  // Change Case dropdown (Aa ▾) & Secondary tools dropdown (Quotes + Font size)
  const [caseMenuOpen, setCaseMenuOpen] = useState(false)
  const caseMenuRef = useRef<HTMLDivElement | null>(null)
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false)
  const toolsMenuRef = useRef<HTMLDivElement | null>(null)

  // Hover tooltip state for Raw glossary highlights
  const [hoveredTerm, setHoveredTerm] = useState<{
    term: GlossaryHighlightItem
    x: number
    y: number
  } | null>(null)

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

  // Find & Replace Volume Modal state
  const [frModalOpen, setFrModalOpen] = useState(false)
  const [frFind, setFrFind] = useState('')
  const [frReplace, setFrReplace] = useState('')
  const [frRegex, setFrRegex] = useState(false)
  const [frCaseSensitive, setFrCaseSensitive] = useState(true)
  const [frBusy, setFrBusy] = useState(false)
  const [frPreview, setFrPreview] = useState<FindReplaceResponse | null>(null)

  // Feedback
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  const notify = (msg: string) => {
    setToastMsg(msg)
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr))
    }, 4000)
  }

  // Close dropdown menus on outside click
  useEffect(() => {
    if (!toolsMenuOpen && !caseMenuOpen) return
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (toolsMenuOpen && toolsMenuRef.current && !toolsMenuRef.current.contains(target)) {
        setToolsMenuOpen(false)
      }
      if (caseMenuOpen && caseMenuRef.current && !caseMenuRef.current.contains(target)) {
        setCaseMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [toolsMenuOpen, caseMenuOpen])

  useEffect(() => {
    return () => {
      if (scrollSyncTimerRef.current) {
        window.clearTimeout(scrollSyncTimerRef.current)
      }
    }
  }, [])

  const volumeId = selectedVolume?.id ?? null

  // Reset all state & reload chapters cleanly whenever active volume changes
  useEffect(() => {
    chapterLoadSeqRef.current += 1
    setChapters([])
    setActiveChapterId(null)
    setChapterData(null)
    setDraftText('')
    setSavedText('')
    setSaveState('saved')
    setSelectionInfo(null)
    setHoveredTerm(null)
    setFrPreview(null)
    setErrorMsg(null)

    if (!volumeId) return

    let cancelled = false
    fetchVolumeChapters(volumeId)
      .then((list) => {
        if (cancelled) return
        setChapters(list)
        const preferred = initialChapterIdRef.current
        const matched = preferred
          ? list.find((ch) => ch.id === preferred)
          : undefined
        const nextId = matched ? matched.id : list.length > 0 ? list[0].id : null
        setActiveChapterId(nextId)
        onActiveChapterChange?.(volumeId, nextId)
      })
      .catch((err) => {
        if (!cancelled) setErrorMsg(extractErrorMessage(err))
      })

    return () => {
      cancelled = true
    }
  }, [volumeId, onActiveChapterChange])

  const loadChapterData = useCallback(async (chapterId: number) => {
    const seq = ++chapterLoadSeqRef.current
    setLoadingChapter(true)
    setErrorMsg(null)
    setSelectionInfo(null)
    setHoveredTerm(null)
    try {
      const data = await fetchChapterProofread(chapterId)
      if (seq !== chapterLoadSeqRef.current) return
      setChapterData(data)
      setDraftText(data.translated_text)
      setSavedText(data.translated_text)
      setSaveState('saved')
    } catch (err) {
      if (seq !== chapterLoadSeqRef.current) return
      setErrorMsg(extractErrorMessage(err))
    } finally {
      if (seq === chapterLoadSeqRef.current) {
        setLoadingChapter(false)
      }
    }
  }, [])

  useEffect(() => {
    if (activeChapterId !== null) {
      void loadChapterData(activeChapterId)
    }
  }, [activeChapterId, loadChapterData])

  // Persist helper
  const commitSave = useCallback(
    async (chapterId: number, textToSave: string) => {
      setSaveState('saving')
      try {
        const res = await saveChapterTranslation(chapterId, textToSave)
        setSavedText(textToSave)
        setSaveState('saved')
        setChapterData((prev) =>
          prev && prev.id === chapterId
            ? {
                ...prev,
                translated_text: textToSave,
                char_ratio: res.char_ratio,
                status: res.status as ChapterProofreadData['status'],
              }
            : prev,
        )
      } catch (err) {
        setSaveState('error')
        setErrorMsg(extractErrorMessage(err))
      }
    },
    [],
  )

  // Debounced auto-save after 1.5s of idle typing
  useEffect(() => {
    if (activeChapterId === null) return
    if (draftText === savedText) return

    setSaveState('dirty')
    const timer = window.setTimeout(() => {
      void commitSave(activeChapterId, draftText)
    }, 1500)

    return () => window.clearTimeout(timer)
  }, [draftText, savedText, activeChapterId, commitSave])

  // Keyboard Ctrl+S instant save
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (activeChapterId !== null && draftText !== savedText) {
          e.preventDefault()
          void commitSave(activeChapterId, draftText)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeChapterId, draftText, savedText, commitSave])

  const rawMarkdownLines = useMemo(() => {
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
        segments: trimmed
          ? tokenizeRawWithGlossary(line, chapterData.glossary_highlights)
          : [],
      }
    })
  }, [chapterData])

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

  // Sync actual rendered match count in left Raw pane and scroll active match locally
  useEffect(() => {
    const container = rawScrollRef.current
    if (!container || !rawSearchQuery || rawSearchCompiled.error) {
      setRawMatchCount(0)
      return
    }
    const matches = container.querySelectorAll<HTMLElement>(
      '[data-raw-search-match]',
    )
    setRawMatchCount(matches.length)
    if (matches.length > 0) {
      const clamped =
        ((rawSearchIdx % matches.length) + matches.length) % matches.length
      scrollChildIntoLocalContainer(container, matches[clamped])
    }
  }, [
    rawSearchQuery,
    rawSearchCase,
    rawSearchWholeWord,
    rawSearchRegex,
    rawSearchCompiled.error,
    rawSearchIdx,
    rawViewMode,
    chapterData,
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
    (nextIdx: number) => {
      if (trMatches.length === 0) return
      const clamped =
        ((nextIdx % trMatches.length) + trMatches.length) % trMatches.length
      setTrSearchIdx(clamped)
      if (viewMode === 'edit' && editorRef.current) {
        const m = trMatches[clamped]
        editorRef.current.selectRange(m.from, m.to)
      } else if (viewMode === 'preview' && previewScrollRef.current) {
        const els = previewScrollRef.current.querySelectorAll<HTMLElement>(
          '[data-search-match]',
        )
        if (els[clamped]) {
          scrollChildIntoLocalContainer(previewScrollRef.current, els[clamped])
        }
      }
    },
    [trMatches, viewMode],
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
    if (viewMode === 'edit' && editorRef.current) {
      editorRef.current.replaceRange(m.from, m.to, rep)
    } else {
      const updated = draftText.slice(0, m.from) + rep + draftText.slice(m.to)
      setDraftText(updated)
    }
    notify('Đã thay 1 vị trí trong chương.')
  }

  const handleTrReplaceAll = () => {
    if (!trFind || trMatches.length === 0 || !trSearchCompiled.re) return
    const re = new RegExp(trSearchCompiled.re.source, trSearchCompiled.re.flags)
    const count = trMatches.length
    setDraftText((prev) =>
      prev.replace(re, (...args) => {
        const matched = String(args[0])
        if (trRegex) {
          try {
            const singleRe = new RegExp(
              trSearchCompiled.re!.source,
              trCase ? 'u' : 'iu',
            )
            const resolved = matched.replace(singleRe, trReplace)
            return trPreserveCase
              ? applyPreserveCase(matched, resolved)
              : resolved
          } catch {
            return trPreserveCase
              ? applyPreserveCase(matched, trReplace)
              : trReplace
          }
        }
        return trPreserveCase ? applyPreserveCase(matched, trReplace) : trReplace
      }),
    )
    notify(`Đã thay tất cả ${count} vị trí trong chương hiện tại.`)
  }

  // Wrap or unwrap selection with ** (bold) or * (italic) via CodeMirror 6
  const applyMarkdownWrap = useCallback(
    (marker: '**' | '*') => {
      if (viewMode !== 'edit') return
      editorRef.current?.wrapSelection(marker)
    },
    [viewMode],
  )

  const handleApplyQuoteTransform = (
    kind: QuoteTransformKind,
    label: string,
  ) => {
    setToolsMenuOpen(false)
    const sel = viewMode === 'edit' ? editorRef.current?.getSelection() : null
    if (sel && sel.to > sel.from) {
      const chunk = draftText.slice(sel.from, sel.to)
      const converted = transformQuotes(chunk, kind)
      if (converted === chunk) {
        notify('Không tìm thấy dấu ngoặc phù hợp trong đoạn bôi đen.')
        return
      }
      editorRef.current?.replaceRange(sel.from, sel.to, converted)
      notify(`Đã áp dụng “${label}” cho đoạn đang bôi đen.`)
    } else {
      const converted = transformQuotes(draftText, kind)
      if (converted === draftText) {
        notify('Không tìm thấy dấu ngoặc phù hợp trong toàn chương.')
        return
      }
      setDraftText(converted)
      notify(`Đã áp dụng “${label}” cho toàn bộ chương hiện tại.`)
    }
  }

  const activeIndexInList = chapters.findIndex((c) => c.id === activeChapterId)

  const handleSwitchChapter = async (nextChapterId: number) => {
    if (activeChapterId !== null && draftText !== savedText) {
      await commitSave(activeChapterId, draftText)
    }
    setActiveChapterId(nextChapterId)
    if (volumeId !== null) {
      onActiveChapterChange?.(volumeId, nextChapterId)
    }
  }

  // Capture selection from CodeMirror 6 editor
  const handleEditorSelectionChange = useCallback(
    (sel: EditorSelectionRange | null) => {
      if (sel && sel.text.trim().length >= 2) {
        setSelectionInfo({
          text: sel.text.trim(),
          side: 'translated',
          start: sel.from,
          end: sel.to,
        })
      }
    },
    [],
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
    if (activeChapterId !== null && draftText !== savedText) {
      void commitSave(activeChapterId, draftText)
    }
  }, [activeChapterId, draftText, savedText, commitSave])

  const getTranslatedScrollElement = useCallback((): HTMLElement | null => {
    if (viewMode === 'preview') return previewScrollRef.current
    return editorRef.current?.getScrollElement() ?? null
  }, [viewMode])

  const lockScrollDriver = useCallback(
    (driver: 'raw' | 'tr' | 'programmatic', releaseMs = 70) => {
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

  const handleRawPaneScroll = useCallback(() => {
    if (!syncScroll || layoutMode !== 'split') return
    if (
      scrollSyncDriverRef.current === 'tr' ||
      scrollSyncDriverRef.current === 'programmatic'
    ) {
      return
    }
    const rawEl = rawScrollRef.current
    const trEl = getTranslatedScrollElement()
    if (!rawEl || !trEl) return
    const rawMax = rawEl.scrollHeight - rawEl.clientHeight
    const trMax = trEl.scrollHeight - trEl.clientHeight
    if (rawMax <= 0 || trMax <= 0) return
    lockScrollDriver('raw')
    const ratio = rawEl.scrollTop / rawMax
    trEl.scrollTop = Math.round(ratio * trMax)
  }, [syncScroll, layoutMode, getTranslatedScrollElement, lockScrollDriver])

  const handleTrPaneScroll = useCallback(
    (trEl: HTMLElement) => {
      if (!syncScroll || layoutMode !== 'split') return
      if (
        scrollSyncDriverRef.current === 'raw' ||
        scrollSyncDriverRef.current === 'programmatic'
      ) {
        return
      }
      const rawEl = rawScrollRef.current
      if (!rawEl) return
      const trMax = trEl.scrollHeight - trEl.clientHeight
      const rawMax = rawEl.scrollHeight - rawEl.clientHeight
      if (trMax <= 0 || rawMax <= 0) return
      lockScrollDriver('tr')
      const ratio = trEl.scrollTop / trMax
      rawEl.scrollTop = Math.round(ratio * rawMax)
    },
    [syncScroll, layoutMode, lockScrollDriver],
  )

  const handleJumpToNextDiffIssue = useCallback(() => {
    if (diffAnalysis.issues.length === 0) return
    setShowDiffMarkers(true)
    const nextIdx = (diffIssueCursor + 1) % diffAnalysis.issues.length
    setDiffIssueCursor(nextIdx)
    const issue = diffAnalysis.issues[nextIdx]
    lockScrollDriver('programmatic', 450)

    const trEl = getTranslatedScrollElement()
    const rawEl = rawScrollRef.current

    if (issue.trLine !== null && viewMode === 'edit') {
      editorRef.current?.scrollToLine(issue.trLine)
    } else if (issue.rawParaIdx !== null && trEl && diffAnalysis.rawCount > 0) {
      const ratio = issue.rawParaIdx / Math.max(1, diffAnalysis.rawCount - 1)
      const trMax = Math.max(0, trEl.scrollHeight - trEl.clientHeight)
      trEl.scrollTo({ top: Math.round(ratio * trMax), behavior: 'smooth' })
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
      rawEl.scrollTo({ top: Math.round(ratio * rawMax), behavior: 'smooth' })
    }
  }, [
    diffAnalysis.issues,
    diffAnalysis.rawCount,
    diffIssueCursor,
    draftText,
    getTranslatedScrollElement,
    lockScrollDriver,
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

  // Capture selection in Raw pane
  const captureRawSelection = () => {
    const sel = window.getSelection()?.toString().trim() ?? ''
    if (sel.length >= 2) {
      setSelectionInfo({ text: sel, side: 'raw', start: -1, end: -1 })
    }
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
        model_override: retransModelOverride || null,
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

  // Find & Replace across Volume
  const handleFindReplace = async (dryRun: boolean) => {
    if (!selectedVolume || !frFind) return
    setFrBusy(true)
    setErrorMsg(null)
    try {
      if (!dryRun && activeChapterId !== null && draftText !== savedText) {
        await commitSave(activeChapterId, draftText)
      }
      const res = await findReplaceVolume(selectedVolume.id, {
        find_text: frFind,
        replace_text: frReplace,
        use_regex: frRegex,
        case_sensitive: frCaseSensitive,
        dry_run: dryRun,
      })
      setFrPreview(res)
      if (!dryRun) {
        notify(
          `Đã thay thế ${res.total_matches} vị trí trên ${res.chapters_affected} chương của ${formatVolumeLabel(selectedVolume)}.`,
        )
        if (activeChapterId !== null) {
          await loadChapterData(activeChapterId)
        }
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setFrBusy(false)
    }
  }

  const handleHoverTerm = useCallback(
    (term: GlossaryHighlightItem, rect: DOMRect) => {
      setHoveredTerm({
        term,
        x: Math.min(window.innerWidth - 310, Math.max(12, rect.left)),
        y: rect.bottom + 8,
      })
    },
    [],
  )

  const handleLeaveTerm = useCallback(() => {
    setHoveredTerm(null)
  }, [])

  // Render Raw Markdown mode with both Glossary highlights + Search highlights (Aa / ab / .*)
  const renderRawMarkdownWithSearch = () => {
    const counter = { current: 0 }
    const renderSearchPart = (text: string, prefix: string) => {
      const baseRe = rawSearchCompiled.re
      if (!baseRe || !text) return text
      const re = new RegExp(baseRe.source, baseRe.flags)
      const nodes: React.ReactNode[] = []
      let last = 0
      let m: RegExpExecArray | null
      let step = 0
      while ((m = re.exec(text)) !== null && step < 4000) {
        step += 1
        if (m[0].length === 0) {
          re.lastIndex += 1
          continue
        }
        if (m.index > last) {
          nodes.push(
            <React.Fragment key={`${prefix}-s${step}`}>
              {text.slice(last, m.index)}
            </React.Fragment>,
          )
        }
        const mIdx = counter.current++
        const active =
          rawMatchCount > 0 &&
          mIdx ===
            ((rawSearchIdx % rawMatchCount) + rawMatchCount) % rawMatchCount
        nodes.push(
          <mark
            key={`${prefix}-m${step}`}
            data-raw-search-match={mIdx}
            className={`rounded px-0.5 ${
              active
                ? 'bg-orange-400 text-slate-950 ring-2 ring-orange-500'
                : 'bg-yellow-200 dark:bg-yellow-500/40 text-inherit'
            }`}
          >
            {m[0]}
          </mark>,
        )
        last = m.index + m[0].length
      }
      if (nodes.length === 0) return text
      if (last < text.length) {
        nodes.push(
          <React.Fragment key={`${prefix}-tail`}>
            {text.slice(last)}
          </React.Fragment>,
        )
      }
      return nodes
    }

    const activeDiff = showDiffMarkers && layoutMode === 'split'
    return rawMarkdownLines.map((lineObj) => {
      const diffInfo = activeDiff
        ? diffAnalysis.rawLineHighlights[lineObj.lineNumber]
        : undefined
      const diffCls = diffInfo
        ? diffInfo.severity === 'error'
          ? 'border-l-[3px] border-rose-500/85 bg-rose-500/[0.08] pl-2.5 -ml-3 rounded'
          : 'border-l-[3px] border-amber-500/85 bg-amber-500/[0.08] pl-2.5 -ml-3 rounded'
        : ''

      if (lineObj.segments.length === 0) {
        return <div key={lineObj.lineNumber} className="h-[1.75em]" />
      }

      return (
        <div
          key={lineObj.lineNumber}
          data-raw-para-idx={lineObj.paraIdx ?? undefined}
          title={diffInfo?.reason}
          className={`break-words ${diffCls}`}
        >
          {lineObj.segments.map((seg, idx) =>
            seg.term ? (
              <mark
                key={idx}
                onMouseEnter={(e) =>
                  handleHoverTerm(
                    seg.term!,
                    e.currentTarget.getBoundingClientRect(),
                  )
                }
                onMouseLeave={handleLeaveTerm}
                className="rounded px-0.5 bg-amber-200/60 dark:bg-amber-500/25 text-inherit border-b border-amber-500/70 cursor-help transition-colors hover:bg-amber-300/80 dark:hover:bg-amber-500/40"
              >
                {renderSearchPart(seg.text, `l${lineObj.lineNumber}-t${idx}`)}
              </mark>
            ) : (
              <span key={idx}>
                {renderSearchPart(seg.text, `l${lineObj.lineNumber}-s${idx}`)}
              </span>
            ),
          )}
        </div>
      )
    })
  }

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

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Top Toolbar */}
      <header className="shrink-0 border-b border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-2 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Chapter Nav + Layout Switcher + Sync Scroll & Diff Indicator */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="font-semibold text-sm text-slate-900 dark:text-zinc-100 whitespace-nowrap shrink-0">
              Hiệu đính
            </span>
            <span className="hidden 2xl:inline-flex px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 font-medium whitespace-nowrap shrink-0">
              {formatVolumeLabel(selectedVolume)}
            </span>

            {/* Chapter Switcher */}
            {chapters.length > 0 && (
              <div className="inline-flex items-center gap-1 ml-0.5 shrink-0">
                <button
                  type="button"
                  disabled={activeIndexInList <= 0}
                  onClick={() =>
                    void handleSwitchChapter(chapters[activeIndexInList - 1].id)
                  }
                  title="Chương trước"
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 disabled:opacity-35 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>

                <select
                  aria-label="Chọn chương"
                  value={activeChapterId ?? ''}
                  onChange={(e) =>
                    void handleSwitchChapter(Number(e.target.value))
                  }
                  className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-medium max-w-[135px] 2xl:max-w-[210px]"
                >
                  {chapters.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      {formatChapterDisplayTitle(ch.chapter_index, ch.title)}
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
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 disabled:opacity-35 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Layout Mode Switcher: Song song | Bản gốc | Bản dịch */}
            <div className="inline-flex items-center rounded-lg bg-slate-100 dark:bg-zinc-800 p-0.5 shrink-0">
              <button
                type="button"
                onClick={() => setLayoutMode('split')}
                className={`hidden md:inline-flex items-center gap-1 px-1.5 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'split'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                <Columns2 className="w-3.5 h-3.5" />
                Song song
              </button>
              <button
                type="button"
                onClick={() => setLayoutMode('raw')}
                className={`px-1.5 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'raw'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                Bản gốc
              </button>
              <button
                type="button"
                onClick={() => setLayoutMode('translated')}
                className={`px-1.5 py-1 rounded-md font-medium cursor-pointer whitespace-nowrap ${
                  layoutMode === 'translated'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400'
                }`}
              >
                Bản dịch
              </button>
            </div>

            {/* Split-mode compact controls: 2-way Sync Scroll + Inline Diff Markers */}
            {layoutMode === 'split' && (
              <div className="hidden md:inline-flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setSyncScroll((v) => !v)}
                  aria-pressed={syncScroll}
                  title={
                    syncScroll
                      ? 'Đang bật Cuộn đồng bộ 2 chiều (bấm để tắt)'
                      : 'Đang tắt Cuộn đồng bộ 2 chiều (bấm để bật)'
                  }
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    syncScroll
                      ? 'border-indigo-300 dark:border-indigo-500/40 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                      : 'border-slate-200 dark:border-zinc-700 text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {syncScroll ? (
                    <Link2 className="w-3.5 h-3.5" />
                  ) : (
                    <Unlink2 className="w-3.5 h-3.5" />
                  )}
                  <span className="hidden 2xl:inline">Đồng bộ cuộn</span>
                </button>

                {chapterData && (
                  <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50/80 dark:bg-zinc-950/70 overflow-hidden text-[11px]">
                    <button
                      type="button"
                      onClick={() => setShowDiffMarkers((v) => !v)}
                      aria-pressed={showDiffMarkers}
                      title={
                        showDiffMarkers
                          ? 'Đang hiện vạch màu đối chiếu lệch đoạn (bấm để ẩn)'
                          : 'Đang ẩn vạch màu đối chiếu lệch đoạn (bấm để hiện)'
                      }
                      className={`inline-flex items-center gap-1 px-2 py-1 font-medium transition-colors cursor-pointer whitespace-nowrap ${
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
                      <span>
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
                    </button>
                    {diffAnalysis.warningCount > 0 && (
                      <button
                        type="button"
                        onClick={handleJumpToNextDiffIssue}
                        title="Nhảy tới điểm lệch tiếp theo"
                        aria-label="Nhảy tới điểm lệch tiếp theo"
                        className="px-1.5 py-1 border-l border-slate-200 dark:border-zinc-700 text-amber-700 dark:text-amber-300 hover:bg-amber-100/70 dark:hover:bg-amber-500/20 cursor-pointer"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Primary Actions + Export Menu */}
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {/* Save badge */}
            <span
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium whitespace-nowrap ${
                saveState === 'saved'
                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                  : saveState === 'saving'
                    ? 'bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300'
                    : saveState === 'dirty'
                      ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'
                      : 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300'
              }`}
            >
              <Save className="w-3 h-3" />
              {saveState === 'saved'
                ? 'Đã lưu'
                : saveState === 'saving'
                  ? 'Đang lưu...'
                  : saveState === 'dirty'
                    ? 'Tự lưu sau 1,5s...'
                    : 'Lỗi lưu'}
            </span>

            <button
              type="button"
              disabled={!activeChapterId}
              onClick={openRetranslateModal}
              title="Dịch lại đoạn đang bôi đen"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap ${
                selectionInfo
                  ? 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs'
                  : 'border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              Dịch lại đoạn chọn
            </button>

            <button
              type="button"
              disabled={chapters.length === 0}
              onClick={() => {
                setFrPreview(null)
                setFrModalOpen(true)
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap"
            >
              <Replace className="w-3.5 h-3.5 text-indigo-500" />
              Tìm và thay thế toàn tập
            </button>

            <ActionMenu
              label="Xuất bản"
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

        {/* Feedback banners inside header */}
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

        {toastMsg && (
          <div className="px-3 py-2 rounded-lg bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/30 text-xs font-medium">
            {toastMsg}
          </div>
        )}
      </header>

      {/* Main Workspace */}
      {chapters.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-8">
          <div className="text-center space-y-2 text-sm text-slate-500 dark:text-zinc-400">
            <BookOpen className="w-8 h-8 mx-auto text-slate-300 dark:text-zinc-600" />
            <p>
              Tập này chưa có chương nào. Hãy nhập tệp EPUB / TXT / Word ở mục
              Quản lý truyện trước.
            </p>
          </div>
        </div>
      ) : (
        <div
          className={`flex-1 min-h-0 grid ${
            layoutMode === 'split'
              ? 'grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x'
              : 'grid-cols-1'
          } divide-slate-200 dark:divide-zinc-800`}
        >
          {/* LEFT COLUMN: BẢN GỐC */}
          {showRawPane && (
            <section className="flex flex-col min-h-0 bg-slate-50/70 dark:bg-zinc-950/70">
              {/* Fixed single-row header (h-11) aligned strictly with Right pane */}
              <div className="h-11 shrink-0 px-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs bg-white/80 dark:bg-zinc-900/80 whitespace-nowrap">
                <div className="min-w-0 flex items-center gap-2 overflow-hidden">
                  <span className="font-semibold text-slate-700 dark:text-zinc-200 shrink-0">
                    Bản gốc
                  </span>
                  {chapterData && (
                    <span className="font-normal text-slate-400 truncate text-[11px]">
                      {chapterData.raw_text.length.toLocaleString('vi-VN')} ký tự ·{' '}
                      <span className="text-amber-600 dark:text-amber-400 font-medium">
                        {chapterData.glossary_highlights.length} thuật ngữ
                      </span>
                    </span>
                  )}
                </div>

                <div className="shrink-0 flex items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setRawSearchOpen((o) => !o)}
                    title="Tìm trong Bản gốc"
                    aria-label="Mở hộp tìm kiếm trong Bản gốc"
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border cursor-pointer ${
                      rawSearchOpen
                        ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-semibold'
                        : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <Search className="w-3 h-3" />
                    <span>Tìm</span>
                  </button>

                  {/* Reader vs Markdown switcher */}
                  <div className="inline-flex rounded-lg bg-slate-100 dark:bg-zinc-950 p-0.5 font-medium">
                    <button
                      type="button"
                      onClick={() => setRawViewMode('reader')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer ${
                        rawViewMode === 'reader'
                          ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                          : 'text-slate-500 dark:text-zinc-400'
                      }`}
                    >
                      <BookOpen className="w-3 h-3" />
                      Bản đọc
                    </button>
                    <button
                      type="button"
                      onClick={() => setRawViewMode('markdown')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer ${
                        rawViewMode === 'markdown'
                          ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                          : 'text-slate-500 dark:text-zinc-400'
                      }`}
                    >
                      <Code2 className="w-3 h-3" />
                      Markdown
                    </button>
                  </div>
                </div>
              </div>

              {/* Relative content area so VS Code-style floating Find never shifts layout/scroll */}
              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                {rawSearchOpen && (
                  <div
                    role="search"
                    aria-label="Hộp tìm kiếm Bản gốc"
                    style={{ position: 'absolute', top: '8px', right: '12px', zIndex: 30 }}
                    className="w-[min(360px,calc(100%-24px))] rounded-xl border border-slate-200 dark:border-zinc-700 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-xl px-2 py-1.5 flex items-center gap-1 text-xs"
                  >
                    <div className="flex-1 min-w-0 flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 px-2 py-0.5 focus-within:border-indigo-500">
                      <input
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
                )}

                <div
                  ref={rawScrollRef}
                  onScroll={handleRawPaneScroll}
                  onMouseUp={captureRawSelection}
                  className="flex-1 overflow-y-auto [scrollbar-gutter:stable]"
                >
                  {loadingChapter ? (
                    <div className="p-6 text-sm text-slate-400 font-sans">
                      Đang tải nội dung chương...
                    </div>
                  ) : chapterData && rawViewMode === 'reader' ? (
                    <SafeReaderView
                      sourceHtml={chapterData.source_html}
                      rawText={chapterData.raw_text}
                      volumeId={selectedVolume.id}
                      fontSize={fontSize}
                      glossaryHighlights={chapterData.glossary_highlights}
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
                      style={{ fontSize: `${fontSize}px` }}
                      className="p-6 leading-[1.75] text-slate-800 dark:text-zinc-200 app-reader-font select-text"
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
            <section className="flex flex-col min-h-0 bg-white dark:bg-zinc-900">
              {/* Fixed single-row header (h-11) — zero wrap at 100% zoom, aligned strictly with Left pane */}
              <div className="h-11 shrink-0 px-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs whitespace-nowrap">
                <div className="min-w-0 flex items-center gap-2 overflow-hidden">
                  <span className="font-semibold text-slate-700 dark:text-zinc-200 shrink-0">
                    Bản dịch tiếng Việt
                  </span>
                  <span className="font-mono font-normal text-slate-400 truncate text-[11px]">
                    {draftText.length.toLocaleString('vi-VN')} ký tự ·{' '}
                    {liveRatio.toFixed(2)}x
                  </span>
                </div>

                <div className="shrink-0 flex items-center gap-1 text-[11px] text-slate-500 dark:text-zinc-400">
                  {/* Find & Replace in chapter */}
                  <button
                    type="button"
                    onClick={() => setTrSearchOpen((o) => !o)}
                    title="Tìm và thay thế trong chương (Ctrl+F / Ctrl+H)"
                    aria-label="Mở hộp tìm và thay thế trong Bản dịch"
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border cursor-pointer ${
                      trSearchOpen
                        ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-semibold'
                        : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <Search className="w-3 h-3" />
                    <span className="hidden 2xl:inline">Tìm</span>
                  </button>

                  {/* Bold / Italic + Change Case (Aa ▾) */}
                  {viewMode === 'edit' && (
                    <>
                      <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 overflow-hidden">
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

                      {/* Change Case Dropdown (Microsoft Word 5 modes: Aa / ab / AB / Ab / aB) */}
                      <div ref={caseMenuRef} className="relative">
                        <button
                          type="button"
                          title="Đổi kiểu chữ"
                          aria-label="Đổi kiểu chữ"
                          aria-expanded={caseMenuOpen}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setCaseMenuOpen((o) => !o)}
                          className={`inline-flex items-center gap-0.5 px-2 py-1 rounded-lg border font-semibold cursor-pointer ${
                            caseMenuOpen
                              ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                              : 'border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800'
                          }`}
                        >
                          <span className="font-serif text-xs leading-none">Aa</span>
                          <ChevronDown className="w-3 h-3 opacity-75" />
                        </button>

                        {caseMenuOpen && (
                          <div
                            role="menu"
                            aria-label="Chọn kiểu chữ"
                            className="absolute right-0 mt-1.5 w-60 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl py-1.5 z-40 text-xs whitespace-normal"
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
                                <span className="font-medium truncate">
                                  {opt.label}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}

                  {/* Soạn thảo vs Xem trước */}
                  <div className="inline-flex rounded-lg bg-slate-100 dark:bg-zinc-950 p-0.5 font-medium">
                    <button
                      type="button"
                      onClick={() => setViewMode('edit')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer ${
                        viewMode === 'edit'
                          ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                          : 'text-slate-500 dark:text-zinc-400'
                      }`}
                    >
                      <Edit3 className="w-3 h-3" />
                      Soạn thảo
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('preview')}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer ${
                        viewMode === 'preview'
                          ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                          : 'text-slate-500 dark:text-zinc-400'
                      }`}
                    >
                      <Eye className="w-3 h-3" />
                      Xem trước
                    </button>
                  </div>

                  {/* Secondary Tools Dropdown (Quotes + Font Size) */}
                  <div ref={toolsMenuRef} className="relative">
                    <button
                      type="button"
                      onClick={() => setToolsMenuOpen((o) => !o)}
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
                    {toolsMenuOpen && (
                      <div className="absolute right-0 mt-1.5 w-60 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl py-2 z-40 text-xs whitespace-normal">
                        {/* Font size section */}
                        <div className="px-3 pb-2 mb-1.5 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-slate-600 dark:text-zinc-300">
                            Cỡ chữ ({fontSize}px)
                          </span>
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                setFontSize((s) => Math.max(13, s - 1))
                              }
                              className="px-2 py-0.5 rounded border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 font-semibold cursor-pointer"
                            >
                              A-
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setFontSize((s) => Math.min(22, s + 1))
                              }
                              className="px-2 py-0.5 rounded border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 font-semibold cursor-pointer"
                            >
                              A+
                            </button>
                          </div>
                        </div>

                        <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1">
                          <Quote className="w-3 h-3" />
                          Đổi dấu ngoặc (bôi đen / toàn chương)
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
                            onClick={() =>
                              handleApplyQuoteTransform(kind, label)
                            }
                            className="w-full text-left px-3 py-1.5 text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Relative content area so VS Code-style floating Find/Replace never shifts layout/scroll */}
              <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                {trSearchOpen && (
                  <div
                    role="search"
                    aria-label="Hộp tìm và thay thế Bản dịch"
                    style={{ position: 'absolute', top: '8px', right: '12px', zIndex: 30 }}
                    className="w-[min(390px,calc(100%-24px))] rounded-xl border border-slate-200 dark:border-zinc-700 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-xl px-2 py-1.5 flex items-start gap-1 text-xs"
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
                                jumpToTrMatch(
                                  e.shiftKey ? trSearchIdx - 1 : trSearchIdx + 1,
                                )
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
                          onClick={() => jumpToTrMatch(trSearchIdx - 1)}
                          title="Kết quả trước"
                          className="!min-h-0 p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 cursor-pointer shrink-0"
                        >
                          <ChevronUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={trMatches.length === 0}
                          onClick={() => jumpToTrMatch(trSearchIdx + 1)}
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
                              trMatches.length === 0 ||
                              Boolean(trSearchCompiled.error)
                            }
                            onClick={handleTrReplaceOne}
                            className="!min-h-0 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 text-[11px] font-medium cursor-pointer shrink-0"
                          >
                            Thay 1
                          </button>
                          <button
                            type="button"
                            disabled={
                              trMatches.length === 0 ||
                              Boolean(trSearchCompiled.error)
                            }
                            onClick={handleTrReplaceAll}
                            className="!min-h-0 px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-35 text-white text-[11px] font-medium cursor-pointer shrink-0"
                          >
                            Thay hết
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {viewMode === 'preview' ? (
                  <div
                    ref={previewScrollRef}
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
                      emptyPlaceholder="Chưa có bản dịch tiếng Việt. Chuyển sang chế độ Soạn thảo để nhập nội dung."
                    />
                  </div>
                ) : (
                  <div className="flex-1 min-h-0 flex flex-col">
                    <TranslationCodeEditor
                      ref={editorRef}
                      value={draftText}
                      fontSize={fontSize}
                      searchHighlight={trSearchHighlightSpec}
                      diffLineHighlights={
                        showDiffMarkers && layoutMode === 'split'
                          ? diffAnalysis.trLineHighlights
                          : undefined
                      }
                      onChange={setDraftText}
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

      {/* Floating Glossary Tooltip */}
      {hoveredTerm && (
        <div
          style={{ left: hoveredTerm.x, top: hoveredTerm.y }}
          className="fixed z-50 w-72 pointer-events-none rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl p-3 text-xs space-y-1"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-sm text-slate-900 dark:text-zinc-100">
              {hoveredTerm.term.source_term}
            </span>
            <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 text-[10px] font-semibold">
              {hoveredTerm.term.term_type}
            </span>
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
        </div>
      )}

      {/* Find & Replace Volume Modal */}
      {frModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Replace className="w-5 h-5 text-indigo-500" />
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                    Tìm & Thay thế — {formatVolumeLabel(selectedVolume)}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    Áp dụng trên toàn bộ bản dịch của tập, hỗ trợ biểu thức
                    chính quy (Regex).
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFrModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4 text-sm">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Tìm chuỗi / Regex *
                  </label>
                  <input
                    type="text"
                    value={frFind}
                    onChange={(e) => setFrFind(e.target.value)}
                    placeholder="Nhập từ hoặc mẫu cần tìm..."
                    className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Thay thế bằng
                  </label>
                  <input
                    type="text"
                    value={frReplace}
                    onChange={(e) => setFrReplace(e.target.value)}
                    placeholder="Nhập nội dung thay thế..."
                    className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={frRegex}
                    onChange={(e) => setFrRegex(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  <span>Dùng Regex (biểu thức chính quy)</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={frCaseSensitive}
                    onChange={(e) => setFrCaseSensitive(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  <span>Phân biệt chữ HOA / thường</span>
                </label>
              </div>

              {frPreview && (
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-4 space-y-2 text-xs">
                  <div className="font-semibold text-slate-800 dark:text-zinc-200">
                    {frPreview.dry_run ? 'Kết quả xem trước:' : 'Đã áp dụng:'}{' '}
                    <span className="text-indigo-600 dark:text-indigo-400">
                      {frPreview.total_matches} vị trí
                    </span>{' '}
                    trên {frPreview.chapters_affected} chương.
                  </div>
                  {frPreview.affected_chapters.length > 0 && (
                    <div className="max-h-40 overflow-y-auto divide-y divide-slate-200 dark:divide-zinc-800">
                      {frPreview.affected_chapters.map((item) => (
                        <div key={item.chapter_id} className="py-1.5 space-y-0.5">
                          <div className="font-medium text-slate-700 dark:text-zinc-300">
                            Chương {item.chapter_index}: {item.title} (
                            <strong>{item.matches}</strong> khớp)
                          </div>
                          <div className="text-slate-500 dark:text-zinc-400 truncate">
                            ...{item.sample_snippet}...
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="px-6 py-4 border-t border-slate-200 dark:border-zinc-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setFrModalOpen(false)}
                className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={frBusy || !frFind}
                onClick={() => void handleFindReplace(true)}
                className="px-4 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                Xem trước
              </button>
              <button
                type="button"
                disabled={frBusy || !frFind}
                onClick={() => void handleFindReplace(false)}
                className="px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
              >
                {frBusy ? 'Đang xử lý...' : 'Thay thế toàn tập'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Retranslate Selection Modal */}
      {retransModalOpen && selectionInfo && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-indigo-500" />
                <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                  Dịch lại đoạn đang bôi đen
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setRetransModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs">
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
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                  <label className="block font-medium text-slate-600 dark:text-zinc-400">
                    Ghi chú cho AI (tùy chọn)
                  </label>
                  <TaskModelSelector
                    taskKey="proofread_retranslate"
                    value={retransModelOverride}
                    onChange={setRetransModelOverride}
                    compact
                  />
                </div>
                <input
                  type="text"
                  value={retransInstruction}
                  onChange={(e) => setRetransInstruction(e.target.value)}
                  placeholder="Nhập ghi chú yêu cầu chỉnh sửa cho AI..."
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
                    className="w-full p-3 rounded-xl bg-emerald-50/40 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-sm"
                  />
                </div>
              )}
            </div>

            <div className="px-6 py-4 border-t border-slate-200 dark:border-zinc-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setRetransModalOpen(false)}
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
