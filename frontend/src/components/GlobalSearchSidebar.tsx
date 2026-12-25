import {
  ChevronDown,
  ChevronRight,
  History,
  Loader2,
  ReplaceAll,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  extractErrorMessage,
  fetchReplaceHistory,
  findReplaceVolume,
  isRequestCanceled,
  searchSingleChapterApi,
  searchVolumeChapters,
  undoReplaceHistory,
} from '../lib/api'
import { TableLoadingBar } from './TableLoadingBar'
import type {
  ProofreadGlobalSearchSeed,
  ProofreadJumpTarget,
  ReplaceHistoryItem,
  SearchScope,
  Volume,
  VolumeSearchMatch,
  VolumeSearchResponse,
} from '../types'
import { formatChapterDisplayTitle, formatVolumeLabel } from '../types'

interface GlobalSearchSidebarProps {
  open: boolean
  volume: Volume | null
  incomingSeed?: ProofreadGlobalSearchSeed | null
  savedChapterToken?: { chapterId: number; nonce: number } | null
  onClose: () => void
  onJumpToMatch: (target: ProofreadJumpTarget) => void
  onDidReplace?: (info: { totalMatches: number; chaptersAffected: number }) => void
  onDidUndoReplace?: (info: { restoredChapters: number }) => void
}

function applyPreserveCaseClient(matched: string, replacement: string): string {
  if (!matched || !replacement) return replacement
  const upperMatched = matched.toLocaleUpperCase('vi-VN')
  const lowerMatched = matched.toLocaleLowerCase('vi-VN')
  if (upperMatched === lowerMatched) return replacement
  if (matched === upperMatched) return replacement.toLocaleUpperCase('vi-VN')
  if (matched === lowerMatched) return replacement.toLocaleLowerCase('vi-VN')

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

function computePreviewReplacement(
  matched: string,
  query: string,
  replaceText: string,
  opts: { useRegex: boolean; caseSensitive: boolean; preserveCase: boolean },
): string {
  let resolved = replaceText
  if (opts.useRegex) {
    try {
      const re = new RegExp(query, opts.caseSensitive ? 'u' : 'iu')
      resolved = matched.replace(re, replaceText)
    } catch {
      resolved = replaceText
    }
  }
  return opts.preserveCase ? applyPreserveCaseClient(matched, resolved) : resolved
}

export function GlobalSearchSidebar({
  open,
  volume,
  incomingSeed = null,
  savedChapterToken = null,
  onClose,
  onJumpToMatch,
  onDidReplace,
  onDidUndoReplace,
}: GlobalSearchSidebarProps) {
  const [scope, setScope] = useState<SearchScope>('translated')
  const [scopeInputs, setScopeInputs] = useState<
    Record<SearchScope, { query: string; replaceText: string }>
  >({
    translated: { query: '', replaceText: '' },
    raw: { query: '', replaceText: '' },
    both: { query: '', replaceText: '' },
  })
  const query = scopeInputs[scope].query
  const replaceText = scopeInputs[scope].replaceText
  const setQuery = useCallback(
    (next: string) => {
      setScopeInputs((prev) => ({
        ...prev,
        [scope]: { ...prev[scope], query: next },
      }))
    },
    [scope],
  )
  const setReplaceText = useCallback(
    (next: string) => {
      setScopeInputs((prev) => ({
        ...prev,
        [scope]: { ...prev[scope], replaceText: next },
      }))
    },
    [scope],
  )

  const [replaceExpanded, setReplaceExpanded] = useState(true)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [useRegex, setUseRegex] = useState(false)
  const [preserveCase, setPreserveCase] = useState(false)

  const [loading, setLoading] = useState(false)
  const [replacing, setReplacing] = useState(false)
  const [undoingHistoryId, setUndoingHistoryId] = useState<number | null>(null)
  const [replaceHistory, setReplaceHistory] = useState<ReplaceHistoryItem[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null)
  const [result, setResult] = useState<VolumeSearchResponse | null>(null)
  const [collapsedChapters, setCollapsedChapters] = useState<
    Record<number, boolean>
  >({})

  const searchSeqRef = useRef(0)
  const jumpNonceRef = useRef(0)
  const lastAppliedSeedNonceRef = useRef(0)
  const lastRescannedNonceRef = useRef(0)
  const abortCtrlRef = useRef<AbortController | null>(null)
  const queryInputRef = useRef<HTMLInputElement | null>(null)
  const volumeId = volume?.id ?? null

  const refreshReplaceHistory = useCallback(async (targetVolId: number) => {
    try {
      const res = await fetchReplaceHistory(targetVolId)
      setReplaceHistory(res.items ?? [])
    } catch {
      // ignore non-critical history fetch errors
    }
  }, [])

  useEffect(() => {
    if (!open || !volumeId) {
      setHistoryOpen(false)
      return
    }
    void refreshReplaceHistory(volumeId)
  }, [open, volumeId, refreshReplaceHistory])

  // Apply text selected in Raw / Translated pane when opening Global Search (never overwrite if scope === 'both')
  useEffect(() => {
    if (!open || !incomingSeed) return
    if (incomingSeed.nonce === lastAppliedSeedNonceRef.current) return
    lastAppliedSeedNonceRef.current = incomingSeed.nonce
    if (scope === 'both') return
    const cleaned = incomingSeed.text.trim()
    if (!cleaned) return
    const targetScope: SearchScope =
      incomingSeed.side === 'raw' ? 'raw' : 'translated'
    setScope(targetScope)
    setScopeInputs((prev) => ({
      ...prev,
      [targetScope]: { ...prev[targetScope], query: cleaned },
    }))
    setFeedbackMsg(null)
  }, [open, incomingSeed, scope])

  useEffect(() => {
    return () => {
      abortCtrlRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (open) {
      window.setTimeout(() => queryInputRef.current?.focus(), 40)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const executeSearch = useCallback(
    async (targetVolId: number, q: string) => {
      abortCtrlRef.current?.abort()
      const seq = ++searchSeqRef.current
      if (!q) {
        setResult(null)
        setErrorMsg(null)
        setLoading(false)
        return
      }
      const ctrl = new AbortController()
      abortCtrlRef.current = ctrl
      setLoading(true)
      setErrorMsg(null)
      try {
        const res = await searchVolumeChapters(
          targetVolId,
          {
            query: q,
            scope,
            use_regex: useRegex,
            case_sensitive: caseSensitive,
            whole_word: wholeWord,
            max_matches_per_chapter: 120,
          },
          { signal: ctrl.signal },
        )
        if (seq !== searchSeqRef.current) return
        setResult(res)
      } catch (err) {
        if (isRequestCanceled(err) || seq !== searchSeqRef.current) return
        setErrorMsg(extractErrorMessage(err))
      } finally {
        if (seq === searchSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [scope, useRegex, caseSensitive, wholeWord],
  )

  // Instant debounced search (250ms)
  useEffect(() => {
    if (!open || !volumeId) return
    if (!query) {
      setResult(null)
      setErrorMsg(null)
      setLoading(false)
      return
    }
    const timer = window.setTimeout(() => {
      void executeSearch(volumeId, query)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [open, volumeId, query, executeSearch])

  // Incremental 1-chapter re-scan when Proofread auto-saves a chapter (500ms debounce, zero full-volume lag)
  useEffect(() => {
    if (!open || !volumeId || !query || !savedChapterToken) return
    if (savedChapterToken.nonce === lastRescannedNonceRef.current) return
    lastRescannedNonceRef.current = savedChapterToken.nonce
    const targetChapterId = savedChapterToken.chapterId
    const ctrl = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const updatedGroup = await searchSingleChapterApi(
          targetChapterId,
          {
            query,
            scope,
            use_regex: useRegex,
            case_sensitive: caseSensitive,
            whole_word: wholeWord,
            max_matches_per_chapter: 120,
          },
          { signal: ctrl.signal },
        )
        if (ctrl.signal.aborted) return
        setResult((prev) => {
          if (!prev || prev.volume_id !== volumeId || prev.query !== query) {
            return prev
          }
          const others = prev.chapters.filter(
            (g) => g.chapter_id !== targetChapterId,
          )
          const nextChapters =
            updatedGroup.match_count > 0
              ? [...others, updatedGroup].sort(
                  (a, b) => a.chapter_index - b.chapter_index,
                )
              : others
          const nextTotal = nextChapters.reduce(
            (acc, g) => acc + g.match_count,
            0,
          )
          return {
            ...prev,
            total_matches: nextTotal,
            chapters_matched: nextChapters.length,
            chapters: nextChapters,
          }
        })
      } catch (err) {
        if (!isRequestCanceled(err)) {
          // ignore transient incremental re-scan failure
        }
      }
    }, 500)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [
    open,
    volumeId,
    query,
    savedChapterToken,
    scope,
    useRegex,
    caseSensitive,
    wholeWord,
  ])

  const showReplacePreview = replaceExpanded && replaceText.length > 0

  const handleUndoReplaceItem = async (hist: ReplaceHistoryItem) => {
    if (!volume || undoingHistoryId !== null) return
    setUndoingHistoryId(hist.id)
    setErrorMsg(null)
    try {
      const res = await undoReplaceHistory(volume.id, hist.id)
      setFeedbackMsg(
        `Đã hoàn tác thay thế “${hist.find_text}” → “${hist.replace_text}” (${res.restored_chapters} chương).`,
      )
      await refreshReplaceHistory(volume.id)
      onDidUndoReplace?.({ restoredChapters: res.restored_chapters })
      if (query) {
        await executeSearch(volume.id, query)
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setUndoingHistoryId(null)
    }
  }

  const handleReplaceAll = async () => {
    if (!volume || !query || !result || result.total_matches === 0 || replacing) {
      return
    }
    if (scope === 'raw' || scope === 'both') {
      const ok = window.confirm(
        `CẢNH BÁO: Bạn đang chọn phạm vi "${
          scope === 'raw' ? 'Bản gốc' : 'Cả hai (Bản gốc & Bản dịch)'
        }". Thao tác này sẽ sửa trực tiếp văn bản Bản gốc trong ${result.chapters_matched} chương (${result.total_matches} vị trí). Bạn có chắc chắn muốn tiếp tục?`,
      )
      if (!ok) return
    }
    setReplacing(true)
    setErrorMsg(null)
    setFeedbackMsg(null)
    try {
      const res = await findReplaceVolume(volume.id, {
        find_text: query,
        replace_text: replaceText,
        scope,
        use_regex: useRegex,
        case_sensitive: caseSensitive,
        whole_word: wholeWord,
        preserve_case: preserveCase,
        dry_run: false,
      })
      setFeedbackMsg(
        `Đã thay ${res.total_matches} vị trí trên ${res.chapters_affected} chương.`,
      )
      onDidReplace?.({
        totalMatches: res.total_matches,
        chaptersAffected: res.chapters_affected,
      })
      await refreshReplaceHistory(volume.id)
      await executeSearch(volume.id, query)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setReplacing(false)
    }
  }

  const toggleChapterCollapse = (chId: number) => {
    setCollapsedChapters((prev) => ({ ...prev, [chId]: !prev[chId] }))
  }

  const renderMatchSnippet = (m: VolumeSearchMatch) => {
    const line = m.line_text || ''
    const start = Math.max(0, Math.min(line.length, m.col_start))
    const end = Math.max(start, Math.min(line.length, m.col_end))
    const ctxStart = Math.max(0, start - 22)
    const ctxEnd = Math.min(line.length, end + 38)
    const prefix = (ctxStart > 0 ? '…' : '') + line.slice(ctxStart, start)
    const matched = line.slice(start, end) || m.matched_text
    const suffix = line.slice(end, ctxEnd) + (ctxEnd < line.length ? '…' : '')

    if (showReplacePreview) {
      const nextVal = computePreviewReplacement(matched, query, replaceText, {
        useRegex,
        caseSensitive,
        preserveCase,
      })
      return (
        <span className="break-words leading-snug">
          <span className="text-slate-500 dark:text-zinc-400">{prefix}</span>
          <span
            data-search-preview-old="1"
            className="line-through bg-rose-100 dark:bg-rose-500/25 text-rose-700 dark:text-rose-300 px-0.5 rounded-xs"
          >
            {matched}
          </span>
          <span
            data-search-preview-new="1"
            className="bg-emerald-100 dark:bg-emerald-500/25 text-emerald-800 dark:text-emerald-300 font-semibold px-0.5 rounded-xs ml-0.5"
          >
            {nextVal}
          </span>
          <span className="text-slate-500 dark:text-zinc-400">{suffix}</span>
        </span>
      )
    }

    return (
      <span className="break-words leading-snug">
        <span className="text-slate-500 dark:text-zinc-400">{prefix}</span>
        <mark className="bg-amber-200/80 dark:bg-amber-500/35 text-slate-900 dark:text-zinc-100 font-semibold px-0.5 rounded-xs">
          {matched}
        </mark>
        <span className="text-slate-500 dark:text-zinc-400">{suffix}</span>
      </span>
    )
  }

  const scopeLabel = useMemo(() => {
    if (scope === 'raw') return 'Bản gốc'
    if (scope === 'both') return 'Cả hai'
    return 'Bản dịch'
  }, [scope])

  if (!open) return null

  const panelBody = (
    <aside
      data-global-search-sidebar="1"
      aria-label="Tìm trong truyện"
      className="w-[86vw] sm:w-[340px] lg:w-[20vw] lg:min-w-[280px] lg:max-w-[420px] h-full shrink-0 border-r border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-col overflow-hidden"
    >
      {/* Header */}
      <div className="h-11 shrink-0 px-3 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Search className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          <span className="text-xs font-bold uppercase tracking-wide text-slate-800 dark:text-zinc-100 truncate">
            Tìm trong truyện
          </span>
          {volume && (
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 truncate max-w-[110px]">
              {formatVolumeLabel(volume)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Đóng Tìm trong truyện (Esc)"
          aria-label="Đóng Tìm trong truyện"
          className="!min-h-0 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {!volume ? (
        <div className="p-5 text-xs text-slate-500 dark:text-zinc-400 text-center">
          Hãy chọn một bộ truyện và tập ở thanh bên trái để tìm kiếm toàn tập.
        </div>
      ) : (
        <>
          {/* Scope selector + Find/Replace Inputs */}
          <div className="shrink-0 p-2.5 border-b border-slate-200 dark:border-zinc-800 space-y-2 bg-slate-50/70 dark:bg-zinc-950/40">
            {/* Scope 3-way pill */}
            <div className="grid grid-cols-3 rounded-lg bg-slate-200/70 dark:bg-zinc-800 p-0.5 text-[11px] font-medium">
              {(
                [
                  { id: 'translated', label: 'Bản dịch' },
                  { id: 'raw', label: 'Bản gốc' },
                  { id: 'both', label: 'Cả hai' },
                ] as Array<{ id: SearchScope; label: string }>
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setScope(tab.id)}
                  className={`!min-h-0 py-1 rounded-md transition-colors cursor-pointer ${
                    scope === tab.id
                      ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs font-semibold'
                      : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* VS Code-style Find + Replace inputs */}
            <div className="flex items-start gap-1">
              <button
                type="button"
                onClick={() => setReplaceExpanded((v) => !v)}
                aria-label="Mở rộng hoặc thu gọn ô Thay thế"
                aria-expanded={replaceExpanded}
                title={replaceExpanded ? 'Ẩn ô Thay thế' : 'Hiện ô Thay thế'}
                className="!min-h-0 mt-1 p-1 rounded text-slate-500 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
              >
                {replaceExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </button>

              <div className="flex-1 min-w-0 space-y-1.5">
                {/* Find Input */}
                <div className="flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2 py-1 focus-within:border-indigo-500">
                  <input
                    ref={queryInputRef}
                    type="text"
                    aria-label="Tìm kiếm trong tập"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value)
                      setFeedbackMsg(null)
                    }}
                    placeholder={`Tìm trong ${scopeLabel.toLowerCase()}...`}
                    className="flex-1 min-w-0 bg-transparent text-xs text-slate-900 dark:text-zinc-100 focus:outline-none"
                  />
                  <div className="flex items-center gap-0.5 ml-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setCaseSensitive((v) => !v)}
                      aria-pressed={caseSensitive}
                      title="Phân biệt HOA / thường (Aa)"
                      className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
                        caseSensitive
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
                      }`}
                    >
                      Aa
                    </button>
                    <button
                      type="button"
                      onClick={() => setWholeWord((v) => !v)}
                      aria-pressed={wholeWord}
                      title="Khớp nguyên từ (Whole Word)"
                      className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
                        wholeWord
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
                      onClick={() => setUseRegex((v) => !v)}
                      aria-pressed={useRegex}
                      title="Biểu thức chính quy (Regex)"
                      className={`!min-h-0 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer ${
                        useRegex
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-zinc-800'
                      }`}
                    >
                      .*
                    </button>
                  </div>
                </div>

                {/* Replace Input */}
                {replaceExpanded && (
                  <div className="flex items-center gap-1">
                    <div className="flex-1 min-w-0 flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-2 py-1 focus-within:border-indigo-500">
                      <input
                        type="text"
                        aria-label="Thay thế bằng"
                        value={replaceText}
                        onChange={(e) => setReplaceText(e.target.value)}
                        placeholder="Thay thế bằng..."
                        className="flex-1 min-w-0 bg-transparent text-xs text-slate-900 dark:text-zinc-100 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setPreserveCase((v) => !v)}
                        aria-pressed={preserveCase}
                        title="Giữ kiểu HOA / thường (AB)"
                        className={`!min-h-0 ml-1 px-1 py-0.5 rounded text-[10px] font-mono font-semibold cursor-pointer shrink-0 ${
                          preserveCase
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
                        replacing ||
                        !query ||
                        !result ||
                        result.total_matches === 0
                      }
                      onClick={() => void handleReplaceAll()}
                      title={`Thay thế tất cả trong phạm vi ${scopeLabel}`}
                      aria-label="Thay thế tất cả"
                      className="!min-h-0 inline-flex items-center justify-center p-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white cursor-pointer shrink-0"
                    >
                      {replacing ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ReplaceAll className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Live summary / feedback */}
            <div className="flex items-center justify-between gap-2 text-[11px] px-1">
              {loading ? (
                <span className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Đang tìm...
                </span>
              ) : errorMsg ? (
                <span className="text-rose-600 dark:text-rose-400 truncate" title={errorMsg}>
                  {errorMsg}
                </span>
              ) : result ? (
                <span className="text-slate-500 dark:text-zinc-400">
                  <strong className="text-slate-800 dark:text-zinc-100">
                    {result.total_matches.toLocaleString('vi-VN')}
                  </strong>{' '}
                  kết quả ·{' '}
                  <strong className="text-slate-800 dark:text-zinc-100">
                    {result.chapters_matched}
                  </strong>{' '}
                  chương
                </span>
              ) : (
                <span className="text-slate-400">Gõ từ khóa để tìm tức thì</span>
              )}

              {showReplacePreview && result && result.total_matches > 0 && (
                <span className="text-[10px] font-medium text-emerald-600 dark:text-emerald-400 shrink-0">
                  Đang xem trước
                </span>
              )}
            </div>

            {feedbackMsg && (
              <div className="px-2 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                {feedbackMsg}
              </div>
            )}

            {/* Replace Undo bar (last 10 per volume persisted in SQLite) */}
            {replaceHistory.length > 0 && (
              <div className="pt-1 border-t border-slate-200/70 dark:border-zinc-800/80 space-y-1">
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    data-global-search-undo-btn="1"
                    disabled={undoingHistoryId !== null}
                    onClick={() => void handleUndoReplaceItem(replaceHistory[0])}
                    title={`Hoàn tác lần thay thế gần nhất: “${replaceHistory[0].find_text}” → “${replaceHistory[0].replace_text}”`}
                    className="!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-amber-300 dark:border-amber-500/40 bg-amber-50/80 dark:bg-amber-500/10 hover:bg-amber-100 dark:hover:bg-amber-500/20 text-amber-800 dark:text-amber-300 text-[11px] font-semibold cursor-pointer disabled:opacity-45 truncate"
                  >
                    {undoingHistoryId === replaceHistory[0].id ? (
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    ) : (
                      <RotateCcw className="w-3 h-3 shrink-0" />
                    )}
                    <span className="truncate">Hoàn tác thay thế</span>
                  </button>
                  {replaceHistory.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setHistoryOpen((o) => !o)}
                      className="!min-h-0 inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[10px] font-medium text-slate-500 hover:bg-slate-200/60 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
                    >
                      <History className="w-3 h-3" />
                      {replaceHistory.length}
                    </button>
                  )}
                </div>
                {historyOpen && (
                  <div className="max-h-36 overflow-y-auto space-y-1 pt-0.5">
                    {replaceHistory.map((h) => (
                      <div
                        key={h.id}
                        className="flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 text-[10px]"
                      >
                        <div className="min-w-0 truncate text-slate-600 dark:text-zinc-300">
                          <span className="line-through text-rose-600 dark:text-rose-400">
                            {h.find_text}
                          </span>{' '}
                          →{' '}
                          <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                            {h.replace_text || '(xóa)'}
                          </span>{' '}
                          <span className="text-slate-400">
                            ({h.total_matches} · {h.chapters_affected} ch.)
                          </span>
                        </div>
                        <button
                          type="button"
                          disabled={undoingHistoryId !== null}
                          onClick={() => void handleUndoReplaceItem(h)}
                          className="!min-h-0 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 font-semibold hover:bg-amber-200 cursor-pointer shrink-0"
                        >
                          Hoàn tác
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <TableLoadingBar active={loading} />

          {/* Results tree */}
          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800/80">
            {!query ? (
              <div className="p-5 text-center text-xs text-slate-400 space-y-1.5">
                <p>Nhập từ khóa vào ô trên để tìm nhanh trong toàn bộ tập.</p>
                <p className="text-[11px]">
                  Gõ thêm vào ô <strong>Thay thế bằng</strong> để xem trước trực
                  tiếp dạng gạch ngang → chữ mới ngay bên dưới.
                </p>
              </div>
            ) : result && result.chapters.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                Không tìm thấy “{query}” trong phạm vi {scopeLabel}.
              </div>
            ) : (
              result?.chapters.map((group) => {
                const isCollapsed = Boolean(collapsedChapters[group.chapter_id])
                const chLabel = formatChapterDisplayTitle(
                  group.chapter_index,
                  group.title,
                )
                return (
                  <div key={group.chapter_id} className="text-xs">
                    <button
                      type="button"
                      onClick={() => toggleChapterCollapse(group.chapter_id)}
                      className="!min-h-0 w-full px-2.5 py-2 flex items-center justify-between gap-2 bg-slate-50/70 dark:bg-zinc-900/80 hover:bg-slate-100/90 dark:hover:bg-zinc-800/70 text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-1 min-w-0">
                        {isCollapsed ? (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        )}
                        <span
                          className="font-semibold text-slate-800 dark:text-zinc-100 truncate"
                          title={chLabel}
                        >
                          {chLabel}
                        </span>
                      </div>
                      <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-mono font-bold bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
                        {group.match_count}
                      </span>
                    </button>

                    {!isCollapsed && (
                      <div className="divide-y divide-slate-100/80 dark:divide-zinc-800/50">
                        {group.matches.map((m, idx) => (
                          <button
                            key={`${group.chapter_id}-${m.side}-${m.line_number}-${m.match_start}-${idx}`}
                            type="button"
                            onClick={() =>
                              onJumpToMatch({
                                chapterId: group.chapter_id,
                                side: m.side,
                                lineNumber: m.line_number,
                                colStart: m.col_start,
                                colEnd: m.col_end,
                                matchStart: m.match_start,
                                matchEnd: m.match_end,
                                token: Date.now() * 100 + (++jumpNonceRef.current % 100),
                              })
                            }
                            className="!min-h-0 w-full text-left px-3 py-1.5 hover:bg-indigo-50/70 dark:hover:bg-indigo-500/15 transition-colors cursor-pointer flex items-start gap-1.5"
                          >
                            <span className="shrink-0 font-mono text-[10px] text-slate-400 dark:text-zinc-500 mt-0.5 w-8 text-right">
                              L{m.line_number}
                            </span>
                            {scope === 'both' && (
                              <span
                                className={`shrink-0 mt-0.5 px-1 rounded text-[9px] font-semibold uppercase ${
                                  m.side === 'raw'
                                    ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                                    : 'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300'
                                }`}
                              >
                                {m.side === 'raw' ? 'Gốc' : 'Dịch'}
                              </span>
                            )}
                            <span className="flex-1 min-w-0 text-[11px]">
                              {renderMatchSnippet(m)}
                            </span>
                          </button>
                        ))}
                        {group.truncated && (
                          <div className="px-3 py-1.5 text-[10px] italic text-slate-400">
                            Hiển thị tối đa {group.matches.length}/{group.match_count} kết quả của chương này...
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </>
      )}
    </aside>
  )

  return (
    <>
      {/* Desktop docked sidebar (1/5 viewport width, 100% height) */}
      <div className="hidden lg:flex h-full shrink-0">{panelBody}</div>

      {/* Mobile / Tablet full-height overlay */}
      <div className="fixed inset-0 z-50 lg:hidden flex">
        <div className="relative z-10 h-full shadow-2xl">{panelBody}</div>
        <div
          className="flex-1 bg-slate-950/45 backdrop-blur-xs"
          onClick={onClose}
          aria-hidden="true"
        />
      </div>
    </>
  )
}
