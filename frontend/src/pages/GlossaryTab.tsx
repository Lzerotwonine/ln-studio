import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  Ban,
  BookMarked,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileSpreadsheet,
  FilterX,
  Loader2,
  MoreHorizontal,
  Plus,
  RotateCcw,
  ScanSearch,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ActionMenu } from '../components/ActionMenu'
import { GlossaryImportModal } from '../components/GlossaryImportModal'
import { ImportVolumeModal } from '../components/ImportVolumeModal'
import { NlpDictModal } from '../components/NlpDictModal'
import {
  TableLoadingBar,
  TableSkeletonRows,
} from '../components/TableLoadingBar'
import { useScrollHideHeader } from '../lib/useScrollHideHeader'
import { useViewportLayout } from '../lib/useViewportLayout'
import {
  bulkDeleteGlossaryTerms,
  bulkUpdateGlossaryStatus,
  bulkUpdateGlossaryType,
  createGlossaryTerm,
  deleteGlossaryTerm,
  extractErrorMessage,
  extractVolumeGlossary,
  fetchGlossary,
  fixSeriesHanVietApi,
  getGlossaryExportUrl,
  isRequestCanceled,
  translateNewGlossaryTerms,
  translateSelectedGlossaryTerms,
  undoGlossaryAction,
  updateGlossaryTerm,
} from '../lib/api'
import {
  getCached,
  invalidateCachePrefix,
  isDataEqual,
  setCached,
} from '../lib/viewCache'
import type {
  AppNotification,
  BackgroundJobItem,
  GlobalSaveState,
  GlossaryBulkSelectionPayload,
  GlossaryFilterCriteria,
  GlossaryListResponse,
  GlossarySortBy,
  GlossaryStatus,
  GlossaryTerm,
  Series,
  SortDir,
  Volume,
} from '../types'
import {
  formatFirstSeenVol,
  formatVolumeLabel,
  GLOSSARY_STATUS_META,
  TERM_TYPES,
} from '../types'

interface GlossaryTabProps {
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onBackToDashboard: () => void
  runningJobs?: BackgroundJobItem[]
  recentJobs?: BackgroundJobItem[]
  onRefreshJobs?: () => Promise<void> | void
  initialSearchTerm?: string | null
  hasReturnToProofread?: boolean
  onReturnToProofread?: () => void
  modelOverride?: string
  thinkingLevelOverride?: import('../types').ThinkingLevel | null
  onSaveStateChange?: (state: GlobalSaveState) => void
  onNotifySystem?: (
    item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      dedupeKey?: string
    },
  ) => void
}

type ScopeMode = 'volume' | 'series'
type PageSizeOption = 100 | 500 | 1000 | 0

const ROW_HEIGHT = 46
const VIRTUAL_OVERSCAN = 14
const VIRTUAL_THRESHOLD = 500

export function GlossaryTab({
  selectedSeries,
  selectedVolume,
  onBackToDashboard,
  runningJobs = [],
  recentJobs = [],
  onRefreshJobs,
  initialSearchTerm = null,
  hasReturnToProofread = false,
  onReturnToProofread,
  modelOverride = '',
  thinkingLevelOverride = null,
  onSaveStateChange,
  onNotifySystem,
}: GlossaryTabProps) {
  // Scope & Filters
  const [scope, setScope] = useState<ScopeMode>(
    initialSearchTerm ? 'series' : selectedVolume ? 'volume' : 'series',
  )
  const hadVolumeOnceRef = useRef<boolean>(
    selectedVolume !== null || Boolean(initialSearchTerm),
  )
  const [statusFilter, setStatusFilter] = useState<'all' | GlossaryStatus>(
    'all',
  )
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [minFreq, setMinFreq] = useState<string>('')
  const [maxFreq, setMaxFreq] = useState<string>('')
  const [missingVi, setMissingVi] = useState<boolean>(false)
  const [missingHanViet, setMissingHanViet] = useState<boolean>(false)
  const [firstSeenVolFilter, setFirstSeenVolFilter] = useState<string>('all')
  const [searchInput, setSearchInput] = useState(initialSearchTerm ?? '')
  const [debouncedSearch, setDebouncedSearch] = useState(
    initialSearchTerm ?? '',
  )

  // Sorting & Pagination
  const [sortBy, setSortBy] = useState<GlossarySortBy>('freq')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [pageSize, setPageSize] = useState<PageSizeOption>(100)
  const [page, setPage] = useState<number>(1)

  // Data (SWR cache hydrated immediately on mount to prevent empty flash)
  const initialScopeVol =
    (initialSearchTerm ? 'series' : selectedVolume ? 'volume' : 'series') ===
      'volume' && selectedVolume
      ? selectedVolume.id
      : null
  const initialCacheKey = selectedSeries
    ? `glossary:${selectedSeries.id}:${JSON.stringify({
        v: initialScopeVol,
        st: 'all',
        tp: 'all',
        mn: null,
        mx: null,
        mv: false,
        mh: false,
        fv: null,
        q: (initialSearchTerm ?? '').trim(),
        sb: 'freq',
        sd: 'desc',
        ps: 100,
        pg: 1,
      })}`
    : null
  const initialCached = initialCacheKey
    ? getCached<GlossaryListResponse>(initialCacheKey)
    : undefined

  const [terms, setTerms] = useState<GlossaryTerm[]>(
    () => initialCached?.items ?? [],
  )
  const [totalCount, setTotalCount] = useState(
    () => initialCached?.total_count ?? initialCached?.total_filtered ?? 0,
  )
  const [totalInScope, setTotalInScope] = useState(
    () => initialCached?.total_in_scope ?? 0,
  )
  const [distinctFirstSeenVols, setDistinctFirstSeenVols] = useState<number[]>(
    () => initialCached?.distinct_first_seen_vols ?? [],
  )
  const [statusCounts, setStatusCounts] = useState<
    Record<GlossaryStatus, number>
  >(
    () =>
      initialCached?.status_counts ?? {
        new: 0,
        translated: 0,
        approved: 0,
        ignored: 0,
      },
  )
  const [hasLoaded, setHasLoaded] = useState<boolean>(
    () => initialCached !== undefined,
  )
  const [loading, setLoading] = useState(false)
  const loadSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  // Excel / Explorer Multi-select state
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [anchorIndex, setAnchorIndex] = useState<number | null>(null)
  const [selectAllMatching, setSelectAllMatching] = useState<boolean>(false)
  const [excludedIds, setExcludedIds] = useState<Set<number>>(new Set())
  const [savingTermId, setSavingTermId] = useState<number | null>(null)

  // Virtual scroll state (active when terms.length > VIRTUAL_THRESHOLD)
  const viewport = useViewportLayout()
  const isCardMode = viewport.width < 768
  const isEnglishSeries = selectedSeries?.source_lang === 'en'
  const [showEnHanViet, setShowEnHanViet] = useState<boolean>(() => {
    if (!selectedSeries) return false
    try {
      const saved = window.localStorage.getItem(
        `ln-studio-en-hv-col:${selectedSeries.id}`,
      )
      if (saved === '1') return true
      if (saved === '0') return false
    } catch {
      // ignore
    }
    return Boolean(selectedSeries.hybrid_config?.en_han_viet_mode)
  })
  useEffect(() => {
    if (!selectedSeries) return
    try {
      const saved = window.localStorage.getItem(
        `ln-studio-en-hv-col:${selectedSeries.id}`,
      )
      if (saved === '1') {
        setShowEnHanViet(true)
        return
      }
      if (saved === '0') {
        setShowEnHanViet(false)
        return
      }
    } catch {
      // ignore
    }
    setShowEnHanViet(Boolean(selectedSeries.hybrid_config?.en_han_viet_mode))
  }, [selectedSeries?.id, selectedSeries?.hybrid_config?.en_han_viet_mode])

  const handleToggleEnHanVietCol = () => {
    setShowEnHanViet((prev) => {
      const next = !prev
      if (selectedSeries) {
        try {
          window.localStorage.setItem(
            `ln-studio-en-hv-col:${selectedSeries.id}`,
            next ? '1' : '0',
          )
        } catch {
          // ignore
        }
      }
      return next
    })
  }

  const showReadingCol = !isEnglishSeries
  const showEnglishCol = !isEnglishSeries
  const showHanVietCol = !isEnglishSeries || showEnHanViet
  const tableColCount =
    9 + (showReadingCol ? 1 : 0) + (showHanVietCol ? 1 : 0) + (showEnglishCol ? 1 : 0)

  const [expandedCardId, setExpandedCardId] = useState<number | null>(null)
  const tableContainerRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(520)
  // Dynamic row-height tracking for virtualized 1000 / Tất cả modes so wrapped cells never clip or jitter
  const measuredHeightsRef = useRef<Map<number, number>>(new Map())
  const [heightEpoch, setHeightEpoch] = useState(0)
  const { hidden: mobileHeaderHidden } = useScrollHideHeader({
    enabled: isCardMode,
  })
  // Excel-like anchor when bulk status/delete filters out selected rows
  const pendingBulkAnchorRef = useRef<{
    firstSelectedIdx: number
    anchorTermId: number | null
  } | null>(null)

  // Floating 5s Undo pill (fixed bottom-right, zero layout shift!)
  const [undoBanner, setUndoBanner] = useState<{
    token: string
    message: string
  } | null>(null)
  const [undoBusy, setUndoBusy] = useState(false)
  const undoTimerRef = useRef<number | null>(null)

  const [nlpDictOpen, setNlpDictOpen] = useState(false)

  // Operations & Modals (job status derived from centralized BackgroundJobManager)
  const [extracting, setExtracting] = useState(false)
  const [submittingTranslate, setSubmittingTranslate] = useState(false)
  const [submittingSelected, setSubmittingSelected] = useState(false)
  const [submittingFixHv, setSubmittingFixHv] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [copiedTermId, setCopiedTermId] = useState<number | null>(null)
  const handledJobIdsRef = useRef<Set<string>>(new Set())
  const mountedAtSecRef = useRef<number>(Date.now() / 1000)

  const activeGlossaryJob = useMemo(
    () =>
      runningJobs.find(
        (j) =>
          (j.job_type === 'glossary_translate' ||
            j.job_type === 'glossary_translate_selected' ||
            j.job_type === 'glossary_fix_han_viet') &&
          j.series_id === (selectedSeries?.id ?? -1),
      ) ?? null,
    [runningJobs, selectedSeries?.id],
  )
  const translating =
    submittingTranslate || activeGlossaryJob?.job_type === 'glossary_translate'
  const translatingSelected =
    submittingSelected ||
    activeGlossaryJob?.job_type === 'glossary_translate_selected'
  const fixingHanViet =
    submittingFixHv || activeGlossaryJob?.job_type === 'glossary_fix_han_viet'
  const anyGlossaryJobRunning =
    translating || translatingSelected || fixingHanViet
  const [importBookModalOpen, setImportBookModalOpen] = useState(false)
  const [importTsvModalOpen, setImportTsvModalOpen] = useState(false)
  const [addModalOpen, setAddModalOpen] = useState(false)
  const [newTermForm, setNewTermForm] = useState({
    source_term: '',
    vi_term: '',
    reading: '',
    han_viet: '',
    english_meaning: '',
    term_type: 'Concept',
    status: 'approved' as GlossaryStatus,
    first_seen_vol: 0,
  })

  // Feedback (non-blocking: errors show compact alert; status messages go to Notification Center)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const showUndoPill = useCallback((token: string | null | undefined, message: string) => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    if (!token) return
    setUndoBanner({ token, message })
    undoTimerRef.current = window.setTimeout(() => {
      setUndoBanner((curr) => (curr?.token === token ? null : curr))
      undoTimerRef.current = null
    }, 5500)
  }, [])

  useEffect(() => {
    return () => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current)
      }
    }
  }, [])

  const notify = useCallback(
    (msg: string, level: 'info' | 'success' | 'warning' = 'success') => {
      if (onNotifySystem) {
        onNotifySystem({
          level,
          title: 'Kho thuật ngữ',
          message: msg,
        })
      }
    },
    [onNotifySystem],
  )

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
    setAnchorIndex(null)
    setSelectAllMatching(false)
    setExcludedIds(new Set())
  }, [])

  // Auto-select volume scope once selectedVolume hydrates after initial mount
  useEffect(() => {
    if (selectedVolume && !hadVolumeOnceRef.current) {
      hadVolumeOnceRef.current = true
      setScope('volume')
    } else if (!selectedVolume && scope === 'volume') {
      setScope('series')
    }
  }, [selectedVolume, scope])

  // Debounce instant search
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  // Reset to page 1 & clear selection whenever filters/scope/series/volume/sort change
  const seriesId = selectedSeries?.id ?? null
  const volumeId = selectedVolume?.id ?? null
  const effectiveVolumeId = scope === 'volume' && volumeId ? volumeId : null

  const parsedMinFreq = minFreq.trim() ? Math.max(1, Number(minFreq) || 1) : null
  const parsedMaxFreq = maxFreq.trim() ? Math.max(1, Number(maxFreq) || 1) : null
  const parsedFirstSeenVol =
    firstSeenVolFilter !== 'all' ? Number(firstSeenVolFilter) : null

  const activeFilterCriteria = useMemo<GlossaryFilterCriteria>(
    () => ({
      volume_id: effectiveVolumeId,
      status: statusFilter === 'all' ? null : statusFilter,
      term_type: typeFilter === 'all' ? null : typeFilter,
      min_freq: parsedMinFreq,
      max_freq: parsedMaxFreq,
      missing_vi: missingVi,
      missing_han_viet: missingHanViet,
      first_seen_vol: parsedFirstSeenVol,
      search: debouncedSearch.trim() || null,
    }),
    [
      effectiveVolumeId,
      statusFilter,
      typeFilter,
      parsedMinFreq,
      parsedMaxFreq,
      missingVi,
      missingHanViet,
      parsedFirstSeenVol,
      debouncedSearch,
    ],
  )

  const [pageInput, setPageInput] = useState<string>('1')
  const savedTableScrollRef = useRef<number>(0)
  const scrollBehaviorOnLoadRef = useRef<'preserve' | 'reset-top'>('preserve')
  const searchSnapshotRef = useRef<{
    prevPage: number
    prevTableScrollTop: number
    prevOuterScrollTop: number
  } | null>(null)
  const pendingOuterScrollRestoreRef = useRef<number | null>(null)
  const skipNextFilterResetRef = useRef(false)
  const filterEffectMountedRef = useRef(false)
  const prevSearchTrimmedRef = useRef((initialSearchTerm ?? '').trim())

  useEffect(() => {
    if (!initialSearchTerm) return
    const trimmed = initialSearchTerm.trim()
    prevSearchTrimmedRef.current = trimmed
    setScope('series')
    setSearchInput(trimmed)
    setDebouncedSearch(trimmed)
    setPage(1)
  }, [initialSearchTerm])

  const getMainScrollEl = () =>
    typeof document !== 'undefined'
      ? document.querySelector<HTMLElement>('[data-main-scroll="1"]')
      : null

  const persistTableScrollToSession = useCallback(
    (top: number) => {
      if (!seriesId || searchSnapshotRef.current) return
      try {
        window.sessionStorage.setItem(
          `ln-studio-glossary-table-scroll:${seriesId}`,
          String(Math.round(Math.max(0, top))),
        )
      } catch {
        // ignore
      }
    },
    [seriesId],
  )

  // Hydrate saved table scrollTop when returning to Glossary tab for the same series
  useEffect(() => {
    if (!seriesId) return
    try {
      const raw = window.sessionStorage.getItem(
        `ln-studio-glossary-table-scroll:${seriesId}`,
      )
      const parsed = raw ? Number(raw) : 0
      if (Number.isFinite(parsed) && parsed > 0) {
        savedTableScrollRef.current = parsed
        scrollBehaviorOnLoadRef.current = 'preserve'
      }
    } catch {
      // ignore
    }
  }, [seriesId])

  // Ensure main scroll save flag is always released on unmount
  useEffect(() => {
    return () => {
      const mainEl = getMainScrollEl()
      if (mainEl && mainEl.dataset.suspendScrollSave === '1') {
        delete mainEl.dataset.suspendScrollSave
      }
    }
  }, [])

  const handleSearchInputChange = useCallback(
    (nextVal: string, immediateClear = false) => {
      const prevTrimmed = prevSearchTrimmedRef.current
      const nextTrimmed = nextVal.trim()
      prevSearchTrimmedRef.current = nextTrimmed

      if (!prevTrimmed && nextTrimmed) {
        // Empty -> Non-empty: capture exact browsing snapshot and suspend outer scroll overwrite
        const mainEl = getMainScrollEl()
        searchSnapshotRef.current = {
          prevPage: page,
          prevTableScrollTop:
            tableContainerRef.current?.scrollTop ?? savedTableScrollRef.current,
          prevOuterScrollTop: mainEl?.scrollTop ?? 0,
        }
        if (mainEl) {
          mainEl.dataset.suspendScrollSave = '1'
        }
        scrollBehaviorOnLoadRef.current = 'reset-top'
      } else if (prevTrimmed && !nextTrimmed) {
        // Non-empty -> Empty: restore exact browsing snapshot (page + inner scroll + outer scroll)
        const snap = searchSnapshotRef.current
        searchSnapshotRef.current = null
        if (snap) {
          skipNextFilterResetRef.current = true
          scrollBehaviorOnLoadRef.current = 'preserve'
          savedTableScrollRef.current = snap.prevTableScrollTop
          pendingOuterScrollRestoreRef.current = snap.prevOuterScrollTop
          setPage(snap.prevPage)
        } else {
          const mainEl = getMainScrollEl()
          if (mainEl) delete mainEl.dataset.suspendScrollSave
        }
      }

      setSearchInput(nextVal)
      if (immediateClear && !nextTrimmed) {
        setDebouncedSearch('')
      }
    },
    [page],
  )

  const goToPage = useCallback(
    (targetPage: number) => {
      scrollBehaviorOnLoadRef.current = 'reset-top'
      savedTableScrollRef.current = 0
      persistTableScrollToSession(0)
      if (targetPage === page && tableContainerRef.current) {
        tableContainerRef.current.scrollTop = 0
        setScrollTop(0)
      }
      setPage(targetPage)
    },
    [page, persistTableScrollToSession],
  )

  useEffect(() => {
    if (!filterEffectMountedRef.current) {
      filterEffectMountedRef.current = true
      return
    }
    if (skipNextFilterResetRef.current) {
      skipNextFilterResetRef.current = false
      clearSelection()
      return
    }
    setPage(1)
    clearSelection()
    scrollBehaviorOnLoadRef.current = 'reset-top'
    savedTableScrollRef.current = 0
    if (tableContainerRef.current) {
      tableContainerRef.current.scrollTop = 0
      setScrollTop(0)
    }
  }, [
    seriesId,
    effectiveVolumeId,
    statusFilter,
    typeFilter,
    parsedMinFreq,
    parsedMaxFreq,
    missingVi,
    missingHanViet,
    parsedFirstSeenVol,
    debouncedSearch,
    sortBy,
    sortDir,
    clearSelection,
  ])

  const glossaryCacheKey = useMemo(() => {
    if (!seriesId) return null
    return `glossary:${seriesId}:${JSON.stringify({
      v: effectiveVolumeId,
      st: statusFilter,
      tp: typeFilter,
      mn: parsedMinFreq,
      mx: parsedMaxFreq,
      mv: missingVi,
      mh: missingHanViet,
      fv: parsedFirstSeenVol,
      q: debouncedSearch.trim(),
      sb: sortBy,
      sd: sortDir,
      ps: pageSize,
      pg: page,
    })}`
  }, [
    seriesId,
    effectiveVolumeId,
    statusFilter,
    typeFilter,
    parsedMinFreq,
    parsedMaxFreq,
    missingVi,
    missingHanViet,
    parsedFirstSeenVol,
    debouncedSearch,
    sortBy,
    sortDir,
    pageSize,
    page,
  ])

  const loadGlossary = useCallback(
    async (opts?: { forceFresh?: boolean }) => {
      abortRef.current?.abort()
      const seq = ++loadSeqRef.current
      if (!seriesId) {
        setTerms([])
        setTotalCount(0)
        setTotalInScope(0)
        setDistinctFirstSeenVols([])
        setHasLoaded(true)
        return
      }
      if (opts?.forceFresh) {
        invalidateCachePrefix(`glossary:${seriesId}:`)
      } else if (glossaryCacheKey) {
        const cached = getCached<GlossaryListResponse>(glossaryCacheKey)
        if (cached) {
          setTerms((prev) => (isDataEqual(prev, cached.items) ? prev : cached.items))
          setTotalCount(cached.total_count ?? cached.total_filtered)
          setTotalInScope(cached.total_in_scope)
          setStatusCounts(cached.status_counts)
          setDistinctFirstSeenVols(cached.distinct_first_seen_vols ?? [])
          setHasLoaded(true)
        }
      }
      const ctrl = new AbortController()
      abortRef.current = ctrl
      setLoading(true)
      setErrorMsg(null)
      try {
        const offset = pageSize > 0 ? (page - 1) * pageSize : 0
        const res = await fetchGlossary(seriesId, {
          volume_id: effectiveVolumeId,
          status: statusFilter === 'all' ? null : statusFilter,
          term_type: typeFilter === 'all' ? null : typeFilter,
          min_freq: parsedMinFreq,
          max_freq: parsedMaxFreq,
          missing_vi: missingVi,
          missing_han_viet: missingHanViet,
          first_seen_vol: parsedFirstSeenVol,
          search: debouncedSearch,
          sort_by: sortBy,
          sort_dir: sortDir,
          limit: pageSize,
          offset,
          signal: ctrl.signal,
        })
        if (seq !== loadSeqRef.current || ctrl.signal.aborted) return
        if (glossaryCacheKey) {
          setCached(glossaryCacheKey, res)
        }
        setTerms((prev) => (isDataEqual(prev, res.items) ? prev : res.items))
        setTotalCount(res.total_count ?? res.total_filtered)
        setTotalInScope(res.total_in_scope)
        setStatusCounts(res.status_counts)
        setDistinctFirstSeenVols(res.distinct_first_seen_vols ?? [])
        setHasLoaded(true)
      } catch (err) {
        if (isRequestCanceled(err) || seq !== loadSeqRef.current) return
        setErrorMsg(extractErrorMessage(err))
      } finally {
        if (seq === loadSeqRef.current && !ctrl.signal.aborted) {
          setLoading(false)
        }
      }
    },
    [
      seriesId,
      glossaryCacheKey,
      effectiveVolumeId,
      statusFilter,
      typeFilter,
      parsedMinFreq,
      parsedMaxFreq,
      missingVi,
      missingHanViet,
      parsedFirstSeenVol,
      debouncedSearch,
      sortBy,
      sortDir,
      pageSize,
      page,
    ],
  )

  useEffect(() => {
    setPageInput(String(page))
  }, [page])

  useEffect(() => {
    void loadGlossary()
    return () => {
      abortRef.current?.abort()
    }
  }, [loadGlossary])

  // Split table scroll behavior:
  // - 'reset-top' on explicit page navigation or filter change -> scrollTop = 0
  // - 'preserve' on same-page updates, inline edits, pageSize change, search clear, or tab return -> restore clamped scrollTop
  useLayoutEffect(() => {
    const el = tableContainerRef.current
    if (!el || loading) return

    const mode = scrollBehaviorOnLoadRef.current
    const outerTarget = pendingOuterScrollRestoreRef.current
    const bulkAnchor = pendingBulkAnchorRef.current

    const apply = () => {
      if (bulkAnchor) {
        let targetIdx = -1
        if (bulkAnchor.anchorTermId !== null) {
          targetIdx = terms.findIndex((t) => t.id === bulkAnchor.anchorTermId)
        }
        if (targetIdx < 0 && terms.length > 0) {
          targetIdx = Math.min(bulkAnchor.firstSelectedIdx, terms.length - 1)
        }
        if (targetIdx >= 0) {
          const rowEl = el.querySelector<HTMLElement>(
            `tr[data-term-idx="${targetIdx}"]`,
          )
          const approxY = rowEl
            ? rowEl.offsetTop
            : targetIdx * ROW_HEIGHT
          const centered = Math.max(0, approxY - el.clientHeight * 0.45)
          const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
          const clamped = Math.min(centered, maxScroll)
          el.scrollTop = clamped
          savedTableScrollRef.current = clamped
          if (terms.length > VIRTUAL_THRESHOLD) {
            setScrollTop(clamped)
          }
        }
      } else if (mode === 'reset-top') {
        el.scrollTop = 0
        savedTableScrollRef.current = 0
        setScrollTop(0)
      } else {
        const target = savedTableScrollRef.current
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
        const clamped = Math.min(Math.max(0, target), maxScroll)
        if (el.scrollTop !== clamped) {
          el.scrollTop = clamped
        }
        savedTableScrollRef.current = clamped
        if (terms.length > VIRTUAL_THRESHOLD) {
          setScrollTop(clamped)
        }
      }

      if (outerTarget !== null) {
        const mainEl = getMainScrollEl()
        if (mainEl) {
          const maxOuter = Math.max(0, mainEl.scrollHeight - mainEl.clientHeight)
          const clampedOuter = Math.min(Math.max(0, outerTarget), maxOuter)
          mainEl.scrollTop = clampedOuter
        }
      }
    }

    apply()
    const rafId = window.requestAnimationFrame(() => {
      apply()
      if (bulkAnchor) {
        pendingBulkAnchorRef.current = null
      }
      if (mode === 'reset-top') {
        scrollBehaviorOnLoadRef.current = 'preserve'
      }
      if (outerTarget !== null) {
        pendingOuterScrollRestoreRef.current = null
        const mainEl = getMainScrollEl()
        if (mainEl) {
          delete mainEl.dataset.suspendScrollSave
          try {
            window.localStorage.setItem(
              'ln-studio-scroll:glossary',
              String(Math.round(mainEl.scrollTop)),
            )
          } catch {
            // ignore
          }
        }
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [terms, loading, pageSize])

  // Track viewport height of scroll container for Virtual List
  useEffect(() => {
    const el = tableContainerRef.current
    if (!el) return
    const updateHeight = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight)
    }
    updateHeight()
    const ro = new ResizeObserver(updateHeight)
    ro.observe(el)
    return () => ro.disconnect()
  }, [terms.length])

  // ---------- Selection Logic (Excel / Windows Explorer style) ----------

  const isRowSelected = useCallback(
    (termId: number): boolean => {
      if (selectAllMatching) return !excludedIds.has(termId)
      return selectedIds.has(termId)
    },
    [selectAllMatching, excludedIds, selectedIds],
  )

  const effectiveSelectedCount = selectAllMatching
    ? Math.max(0, totalCount - excludedIds.size)
    : selectedIds.size

  const allOnPageSelected =
    terms.length > 0 && terms.every((t) => isRowSelected(t.id))

  const buildBulkSelectionPayload = (): GlossaryBulkSelectionPayload => {
    if (selectAllMatching) {
      return {
        series_id: seriesId,
        apply_to_filter: true,
        filter: activeFilterCriteria,
        exclude_ids: Array.from(excludedIds),
      }
    }
    return {
      series_id: seriesId,
      term_ids: Array.from(selectedIds),
      apply_to_filter: false,
    }
  }

  const applyRangeSelect = (
    idx: number,
    additive: boolean,
  ) => {
    const startAnchor = anchorIndex ?? idx
    const lo = Math.min(startAnchor, idx)
    const hi = Math.max(startAnchor, idx)
    const rangeIds = terms.slice(lo, hi + 1).map((t) => t.id)

    if (selectAllMatching) {
      if (additive) {
        setExcludedIds((prev) => {
          const next = new Set(prev)
          rangeIds.forEach((id) => next.delete(id))
          return next
        })
      } else {
        setSelectAllMatching(false)
        setExcludedIds(new Set())
        setSelectedIds(new Set(rangeIds))
      }
      return
    }

    if (additive) {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        rangeIds.forEach((id) => next.add(id))
        return next
      })
    } else {
      setSelectedIds(new Set(rangeIds))
    }
  }

  const toggleSingleId = (id: number, idx: number) => {
    setAnchorIndex(idx)
    if (selectAllMatching) {
      setExcludedIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      return
    }
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleRowClick = (
    e: React.MouseEvent<HTMLTableRowElement>,
    idx: number,
    termId: number,
  ) => {
    const target = e.target as HTMLElement
    // Do not hijack clicks inside inline inputs, selects, buttons, or checkboxes
    if (target.closest('input, select, button, a, label')) return

    // If the user highlighted/selected text (e.g., in the Từ gốc column), do not toggle row selection
    const selectedText = window.getSelection()?.toString().trim() ?? ''
    if (selectedText.length > 0) return

    const isCtrl = e.ctrlKey || e.metaKey
    const isShift = e.shiftKey

    if (isShift && isCtrl) {
      // Ctrl + Shift + Click: keep old regions + add new contiguous range
      window.getSelection()?.removeAllRanges()
      applyRangeSelect(idx, true)
    } else if (isShift) {
      // Shift + Click: select contiguous range from anchor
      window.getSelection()?.removeAllRanges()
      applyRangeSelect(idx, false)
    } else if (isCtrl) {
      // Ctrl + Click: toggle single row
      toggleSingleId(termId, idx)
    } else {
      // Plain Click: select single row + set anchor
      setSelectAllMatching(false)
      setExcludedIds(new Set())
      setSelectedIds(new Set([termId]))
      setAnchorIndex(idx)
    }
  }

  const handleCheckboxClick = (
    e: React.MouseEvent<HTMLInputElement>,
    idx: number,
    termId: number,
  ) => {
    e.stopPropagation()
    const isCtrl = e.ctrlKey || e.metaKey
    const isShift = e.shiftKey

    if (isShift && isCtrl) {
      applyRangeSelect(idx, true)
    } else if (isShift) {
      applyRangeSelect(idx, false)
    } else {
      toggleSingleId(termId, idx)
    }
  }

  const handleToggleSelectPage = () => {
    if (allOnPageSelected) {
      clearSelection()
    } else {
      setSelectAllMatching(false)
      setExcludedIds(new Set())
      setSelectedIds(new Set(terms.map((t) => t.id)))
      setAnchorIndex(0)
    }
  }

  const handleSelectAllMatchingFilter = () => {
    setSelectAllMatching(true)
    setExcludedIds(new Set())
    setSelectedIds(new Set(terms.map((t) => t.id)))
  }

  // ---------- Sorting ----------

  const handleSortClick = (col: GlossarySortBy) => {
    if (sortBy === col) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortBy(col)
      setSortDir(col === 'freq' ? 'desc' : 'asc')
    }
  }

  const renderSortIcon = (col: GlossarySortBy) => {
    if (sortBy !== col) {
      return <ArrowUpDown className="w-3 h-3 text-slate-400/70 shrink-0" />
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-indigo-600 dark:text-indigo-400 shrink-0" />
    ) : (
      <ArrowDown className="w-3 h-3 text-indigo-600 dark:text-indigo-400 shrink-0" />
    )
  }

  // ---------- Actions ----------

  const handleExtractForVolume = async () => {
    if (!selectedVolume) {
      setErrorMsg('Hãy chọn một tập trước khi đếm từ.')
      return
    }
    setExtracting(true)
    setErrorMsg(null)
    try {
      const res = await extractVolumeGlossary(selectedVolume.id, 1)
      notify(
        `Đã đếm xong ${res.total_extracted} thuật ngữ cho ${formatVolumeLabel(selectedVolume)}: +${res.new_terms} từ mới, ${res.existing_terms} từ đã có trong Kho thuật ngữ.`,
      )
      setScope('volume')
      await loadGlossary()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setExtracting(false)
    }
  }

  // Auto-refresh glossary table when any background glossary job for this series finishes
  useEffect(() => {
    if (!seriesId) return
    const finished = recentJobs.find(
      (j) =>
        (j.job_type === 'glossary_translate' ||
          j.job_type === 'glossary_translate_selected' ||
          j.job_type === 'glossary_fix_han_viet') &&
        j.series_id === seriesId &&
        (j.finished_at ?? 0) >= mountedAtSecRef.current - 1 &&
        !handledJobIdsRef.current.has(j.job_id),
    )
    if (!finished) return
    handledJobIdsRef.current.add(finished.job_id)

    if (finished.status === 'failed') {
      setErrorMsg(
        finished.error || finished.message || 'Tiến trình xử lý thuật ngữ bị lỗi.',
      )
      return
    }
    if (finished.status === 'completed') {
      const res = (finished.result ?? {}) as Record<string, unknown>
      if (finished.job_type === 'glossary_fix_han_viet') {
        notify(
          `Chuẩn hóa Hán-Việt xong: viết hoa ${res.title_cased_count ?? 0} từ, sửa ${res.cjk_fixed_count ?? 0}/${res.cjk_found_count ?? 0} từ dính chữ Hán` +
            (Number(res.cjk_cleared_count ?? 0) > 0
              ? `, làm sạch ${res.cjk_cleared_count} từ.`
              : '.'),
        )
      } else {
        const total = Number(res.total_new_found ?? 0)
        const translated = Number(res.translated_count ?? 0)
        const missing = Number(res.missing_count ?? 0)
        if (total === 0) {
          notify('Không có từ nào cần dịch trong phạm vi hiện tại.')
        } else {
          notify(
            `Đã dịch xong ${translated}/${total} thuật ngữ` +
              (missing > 0 ? ` (còn thiếu ${missing} từ).` : '.'),
          )
        }
      }
      void loadGlossary()
    }
  }, [recentJobs, seriesId, loadGlossary])

  const handleCopySourceTerm = async (
    e: React.MouseEvent<HTMLButtonElement>,
    term: GlossaryTerm,
  ) => {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(term.source_term)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = term.source_term
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
    }
    setCopiedTermId(term.id)
    window.setTimeout(() => {
      setCopiedTermId((curr) => (curr === term.id ? null : curr))
    }, 1500)
  }

  const handleTranslateNew = async () => {
    if (!selectedSeries || anyGlossaryJobRunning) return
    setSubmittingTranslate(true)
    setErrorMsg(null)
    try {
      await translateNewGlossaryTerms(selectedSeries.id, {
        volume_id: effectiveVolumeId,
        batch_size: 400,
        max_rounds: 3,
        model_override: modelOverride || null,
        thinking_level: thinkingLevelOverride || null,
      })
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSubmittingTranslate(false)
    }
  }

  const handleTranslateSelected = async () => {
    if (!selectedSeries || effectiveSelectedCount === 0 || anyGlossaryJobRunning)
      return
    setSubmittingSelected(true)
    setErrorMsg(null)
    try {
      const sel = buildBulkSelectionPayload()
      await translateSelectedGlossaryTerms(selectedSeries.id, {
        term_ids: sel.term_ids,
        apply_to_filter: sel.apply_to_filter,
        filter: sel.filter,
        exclude_ids: sel.exclude_ids,
        batch_size: 400,
        max_rounds: 3,
        model_override: modelOverride || null,
        thinking_level: thinkingLevelOverride || null,
      })
      clearSelection()
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSubmittingSelected(false)
    }
  }

  const handleFixHanViet = async () => {
    if (!selectedSeries || anyGlossaryJobRunning) return
    setSubmittingFixHv(true)
    setErrorMsg(null)
    try {
      await fixSeriesHanVietApi(
        selectedSeries.id,
        modelOverride || null,
        thinkingLevelOverride || null,
      )
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSubmittingFixHv(false)
    }
  }

  const handleInlinePatch = async (
    term: GlossaryTerm,
    patch: Partial<
      Pick<
        GlossaryTerm,
        | 'vi_term'
        | 'reading'
        | 'han_viet'
        | 'english_meaning'
        | 'term_type'
        | 'status'
      >
    >,
  ) => {
    const changed = (
      Object.keys(patch) as Array<keyof typeof patch>
    ).some((k) => patch[k] !== term[k])
    if (!changed) return

    let syncChar = false
    if (patch.vi_term !== undefined) {
      try {
        const pref = window.localStorage.getItem('ln-studio-char-glossary-sync')
        syncChar = pref === null ? true : pref === '1'
      } catch {
        syncChar = true
      }
    }

    setSavingTermId(term.id)
    onSaveStateChange?.({ status: 'saving', label: 'Đang lưu...' })
    setErrorMsg(null)
    setTerms((prev) =>
      prev.map((item) => (item.id === term.id ? { ...item, ...patch } : item)),
    )
    try {
      const updated = await updateGlossaryTerm(
        term.id,
        syncChar ? { ...patch, sync_character: true } : patch,
      )
      setTerms((prev) =>
        prev.map((item) =>
          item.id === updated.id
            ? { ...updated, volume_freq: item.volume_freq }
            : item,
        ),
      )
      if (patch.status && patch.status !== term.status) {
        setStatusCounts((prev) => ({
          ...prev,
          [term.status]: Math.max(0, (prev[term.status] ?? 0) - 1),
          [patch.status!]: (prev[patch.status!] ?? 0) + 1,
        }))
      }
      if (seriesId) {
        invalidateCachePrefix(`glossary:${seriesId}:`)
      }
      onSaveStateChange?.({ status: 'saved', label: 'Đã lưu' })
    } catch (err) {
      onSaveStateChange?.({ status: 'error', label: 'Lỗi lưu' })
      setErrorMsg(extractErrorMessage(err))
      await loadGlossary({ forceFresh: true })
    } finally {
      setSavingTermId((curr) => (curr === term.id ? null : curr))
    }
  }

  const captureBulkScrollAnchor = () => {
    if (terms.length === 0) return
    let firstIdx = -1
    let lastIdx = -1
    for (let i = 0; i < terms.length; i++) {
      if (isRowSelected(terms[i].id)) {
        if (firstIdx === -1) firstIdx = i
        lastIdx = i
      }
    }
    if (firstIdx === -1) return
    let anchorTermId: number | null = null
    for (let i = lastIdx + 1; i < terms.length; i++) {
      if (!isRowSelected(terms[i].id)) {
        anchorTermId = terms[i].id
        break
      }
    }
    if (anchorTermId === null) {
      for (let i = firstIdx - 1; i >= 0; i--) {
        if (!isRowSelected(terms[i].id)) {
          anchorTermId = terms[i].id
          break
        }
      }
    }
    pendingBulkAnchorRef.current = { firstSelectedIdx: firstIdx, anchorTermId }
  }

  const handleUndoBulkAction = async () => {
    if (!undoBanner || undoBusy) return
    const tok = undoBanner.token
    setUndoBusy(true)
    setErrorMsg(null)
    try {
      const res = await undoGlossaryAction(tok)
      setUndoBanner(null)
      notify(`Đã hoàn tác ${res.restored.toLocaleString('vi-VN')} thuật ngữ.`)
      await loadGlossary({ forceFresh: true })
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
      setUndoBanner(null)
    } finally {
      setUndoBusy(false)
    }
  }

  const handleBulkStatus = async (nextStatus: GlossaryStatus) => {
    if (effectiveSelectedCount === 0) return
    const willFilterOut = statusFilter !== 'all' && statusFilter !== nextStatus
    if (willFilterOut) {
      captureBulkScrollAnchor()
    }
    setBulkBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkUpdateGlossaryStatus(
        buildBulkSelectionPayload(),
        nextStatus,
      )
      const msg = `Đã chuyển ${res.updated.toLocaleString('vi-VN')} thuật ngữ sang “${GLOSSARY_STATUS_META[nextStatus].label}”.`
      notify(msg)
      showUndoPill(res.undo_token, msg)
      clearSelection()
      await loadGlossary({ forceFresh: true })
    } catch (err) {
      pendingBulkAnchorRef.current = null
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleBulkType = async (nextType: string) => {
    if (!nextType || effectiveSelectedCount === 0) return
    if (typeFilter !== 'all' && typeFilter !== nextType) {
      captureBulkScrollAnchor()
    }
    setBulkBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkUpdateGlossaryType(
        buildBulkSelectionPayload(),
        nextType,
      )
      const msg = `Đã đổi loại ${res.updated.toLocaleString('vi-VN')} thuật ngữ sang “${nextType}”.`
      notify(msg)
      showUndoPill(res.undo_token, msg)
      clearSelection()
      await loadGlossary({ forceFresh: true })
    } catch (err) {
      pendingBulkAnchorRef.current = null
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleBulkDelete = async () => {
    if (effectiveSelectedCount === 0) return
    const scopeHint = selectAllMatching
      ? `TẤT CẢ ${effectiveSelectedCount.toLocaleString('vi-VN')} thuật ngữ khớp bộ lọc hiện tại`
      : `${effectiveSelectedCount.toLocaleString('vi-VN')} thuật ngữ đã chọn`
    if (!window.confirm(`Xóa ${scopeHint}? (Có thể hoàn tác trong 5 giây)`)) {
      return
    }
    captureBulkScrollAnchor()
    setBulkBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkDeleteGlossaryTerms(buildBulkSelectionPayload())
      const msg = `Đã xóa ${res.deleted.toLocaleString('vi-VN')} thuật ngữ.`
      notify(msg)
      showUndoPill(res.undo_token, msg)
      clearSelection()
      await loadGlossary({ forceFresh: true })
    } catch (err) {
      pendingBulkAnchorRef.current = null
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleDeleteOne = async (term: GlossaryTerm) => {
    if (!window.confirm(`Xóa thuật ngữ "${term.source_term}"?`)) return
    setErrorMsg(null)
    try {
      await deleteGlossaryTerm(term.id)
      setTerms((prev) => prev.filter((t) => t.id !== term.id))
      setSelectedIds((prev) => {
        const next = new Set(prev)
        next.delete(term.id)
        return next
      })
      notify(`Đã xóa "${term.source_term}".`)
      await loadGlossary({ forceFresh: true })
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleCreateTerm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedSeries || !newTermForm.source_term.trim()) return
    setErrorMsg(null)
    try {
      await createGlossaryTerm(selectedSeries.id, newTermForm)
      setAddModalOpen(false)
      setNewTermForm({
        source_term: '',
        vi_term: '',
        reading: '',
        han_viet: '',
        english_meaning: '',
        term_type: 'Concept',
        status: 'approved',
        first_seen_vol: selectedVolume ? selectedVolume.volume_number : 0,
      })
      notify('Đã thêm thuật ngữ mới vào Kho thuật ngữ.')
      await loadGlossary({ forceFresh: true })
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const hasAdvancedFilters =
    statusFilter !== 'all' ||
    typeFilter !== 'all' ||
    minFreq.trim() !== '' ||
    maxFreq.trim() !== '' ||
    missingVi ||
    missingHanViet ||
    firstSeenVolFilter !== 'all' ||
    searchInput.trim() !== ''

  const resetAllFilters = () => {
    setStatusFilter('all')
    setTypeFilter('all')
    setMinFreq('')
    setMaxFreq('')
    setMissingVi(false)
    setMissingHanViet(false)
    setFirstSeenVolFilter('all')
    searchSnapshotRef.current = null
    prevSearchTrimmedRef.current = ''
    const mainEl = getMainScrollEl()
    if (mainEl) delete mainEl.dataset.suspendScrollSave
    setSearchInput('')
    setDebouncedSearch('')
  }

  if (!selectedSeries) {
    return (
      <div className="max-w-3xl mx-auto py-12 px-6">
        <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center space-y-3">
          <BookMarked className="w-8 h-8 mx-auto text-indigo-500" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
            Chưa có bộ truyện nào được chọn
          </h2>
          <p className="text-sm text-slate-500 dark:text-zinc-400">
            Hãy tạo hoặc chọn một bộ truyện ở Quản lý truyện để bắt đầu xây dựng
            Kho thuật ngữ.
          </p>
          <button
            type="button"
            onClick={onBackToDashboard}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
          >
            Đi tới Quản lý truyện
          </button>
        </div>
      </div>
    )
  }

  // Pagination & Virtual List window calculations
  const totalPages =
    pageSize > 0 ? Math.max(1, Math.ceil(totalCount / pageSize)) : 1
  const showingFrom =
    totalCount === 0 ? 0 : pageSize > 0 ? (page - 1) * pageSize + 1 : 1
  const showingTo =
    totalCount === 0
      ? 0
      : pageSize > 0
        ? Math.min(totalCount, (page - 1) * pageSize + terms.length)
        : terms.length

  const isVirtualized = terms.length > VIRTUAL_THRESHOLD
  // Dynamic prefix-sum row positions for virtualized lists (> 500 items) so multi-line wrapped rows never clip
  const virtualWindow = useMemo(() => {
    if (!isVirtualized) {
      return {
        startIdx: 0,
        endIdx: terms.length,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
      }
    }
    const n = terms.length
    const heights = measuredHeightsRef.current
    const offsets = new Float64Array(n + 1)
    for (let i = 0; i < n; i++) {
      offsets[i + 1] = offsets[i] + (heights.get(terms[i].id) ?? ROW_HEIGHT)
    }
    const totalH = offsets[n]
    // Binary search first row overlapping scrollTop
    let lo = 0
    let hi = n - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (offsets[mid + 1] <= scrollTop) lo = mid + 1
      else hi = mid
    }
    const startIdx = Math.max(0, lo - VIRTUAL_OVERSCAN)
    const targetBottom = scrollTop + viewportHeight
    let end = lo
    while (end < n && offsets[end] < targetBottom) end++
    const endIdx = Math.min(n, end + VIRTUAL_OVERSCAN)
    return {
      startIdx,
      endIdx,
      topSpacerHeight: offsets[startIdx],
      bottomSpacerHeight: Math.max(0, totalH - offsets[endIdx]),
    }
  }, [isVirtualized, terms, scrollTop, viewportHeight, heightEpoch])

  const { startIdx, endIdx, topSpacerHeight, bottomSpacerHeight } = virtualWindow
  const visibleSlice = terms.slice(startIdx, endIdx)

  const measureVirtualRowRef = useCallback(
    (termId: number) => (node: HTMLTableRowElement | null) => {
      if (!node || !isVirtualized) return
      const h = Math.round(node.getBoundingClientRect().height)
      if (h >= 30) {
        const prev = measuredHeightsRef.current.get(termId)
        if (prev === undefined || Math.abs(prev - h) > 2) {
          measuredHeightsRef.current.set(termId, h)
          setHeightEpoch((e) => e + 1)
        }
      }
    },
    [isVirtualized],
  )

  return (
    <div
      className={
        viewport.unlockViewportHeight
          ? 'min-h-full flex flex-col p-3 gap-2.5'
          : 'h-full min-h-0 flex flex-col overflow-hidden p-4 gap-3'
      }
    >
      {/* Live Background Job Progress Banner (persists across tab switches!) */}
      {activeGlossaryJob && (
        <div className="rounded-xl border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/70 dark:bg-indigo-500/10 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5 min-w-0">
            <Loader2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400 animate-spin shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold text-indigo-900 dark:text-indigo-200 truncate">
                {activeGlossaryJob.title}
              </div>
              <div className="text-[11px] text-indigo-700/80 dark:text-indigo-300/80">
                {activeGlossaryJob.message || 'Đang xử lý nền...'}
              </div>
            </div>
          </div>
          {activeGlossaryJob.progress_total > 0 && (
            <div className="flex items-center gap-2.5 shrink-0">
              <div className="w-32 h-1.5 rounded-full bg-indigo-200/70 dark:bg-indigo-950 overflow-hidden">
                <div
                  className="h-full rounded-full bg-indigo-600 transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.round((activeGlossaryJob.progress_current / activeGlossaryJob.progress_total) * 100))}%`,
                  }}
                />
              </div>
              <span className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                {activeGlossaryJob.progress_current}/
                {activeGlossaryJob.progress_total}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Error Banner */}
      {errorMsg && (
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="p-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter & Actions Toolbar (Unified 1-row Scope + Status + 4 compact actions; auto-collapses secondary row on mobile scroll-down) */}
      <div className="shrink-0 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3 space-y-2.5 shadow-xs">
        <div
          data-glossary-unified-row="1"
          className="@container flex flex-nowrap items-center justify-between gap-2 min-w-0 max-w-full overflow-hidden"
        >
          <div className="flex flex-nowrap items-center gap-1.5 min-w-0 flex-1 overflow-x-auto no-scrollbar">
            {/* Compact Return-to-Proofread Chip (replaces full-width banner to save vertical space) */}
            {hasReturnToProofread && onReturnToProofread && (
              <button
                type="button"
                data-glossary-return-chip="1"
                onClick={onReturnToProofread}
                title={
                  initialSearchTerm
                    ? `Đang tra nhanh “${initialSearchTerm}” — Bấm để quay lại Hiệu đính`
                    : 'Quay lại Hiệu đính'
                }
                className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer whitespace-nowrap shrink-0"
              >
                <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
                <span>Hiệu đính</span>
                {initialSearchTerm && (
                  <span className="max-w-[110px] truncate opacity-90 font-normal">
                    · “{initialSearchTerm}”
                  </span>
                )}
              </button>
            )}
            {/* Scope switch */}
            <div className="inline-flex rounded-lg bg-slate-100 dark:bg-zinc-950 p-0.5 text-xs font-medium shrink-0">
              <button
                type="button"
                disabled={!selectedVolume}
                onClick={() => setScope('volume')}
                className={`!min-h-0 px-2 py-1.5 rounded-md transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                  scope === 'volume'
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                {selectedVolume
                  ? `Chỉ ${formatVolumeLabel(selectedVolume)}`
                  : 'Theo tập'}
              </button>
              <button
                type="button"
                onClick={() => setScope('series')}
                className={`!min-h-0 px-2 py-1.5 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  scope === 'series'
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                Toàn Series
              </button>
            </div>

            {/* Status filter pills */}
            <div className="flex flex-nowrap items-center gap-1 text-xs shrink-0">
              <button
                type="button"
                onClick={() => setStatusFilter('all')}
                className={`!min-h-0 px-2 py-1.5 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  statusFilter === 'all'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700'
                }`}
              >
                Tất cả ({totalInScope.toLocaleString('vi-VN')})
              </button>
              {(['new', 'translated', 'approved', 'ignored'] as GlossaryStatus[]).map(
                (st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatusFilter(st)}
                    className={`!min-h-0 px-2 py-1.5 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      statusFilter === st
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700'
                    }`}
                  >
                    {GLOSSARY_STATUS_META[st].label} (
                    {(statusCounts[st] ?? 0).toLocaleString('vi-VN')})
                  </button>
                ),
              )}
            </div>
          </div>

          {/* 4 Compact Actions pinned inside right edge of container (0px overflow even at 125%) */}
          <div className="flex flex-nowrap items-center gap-1.5 text-xs shrink-0">
            <span
              aria-hidden="true"
              className="hidden @[1120px]:inline-block h-5 w-px bg-slate-200 dark:bg-zinc-700 mr-0.5"
            />
            <button
              type="button"
              disabled={!selectedVolume || extracting}
              onClick={() => void handleExtractForVolume()}
              title="Trích xuất và đếm tần suất thuật ngữ cho Tập hiện tại"
              className="!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 hover:bg-slate-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 dark:text-zinc-900 text-white disabled:opacity-45 cursor-pointer whitespace-nowrap"
            >
              <ScanSearch className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden @[1120px]:inline">
                {extracting ? 'Đang đếm...' : 'Đếm từ'}
              </span>
            </button>

            <button
              type="button"
              disabled={anyGlossaryJobRunning || statusCounts.new === 0}
              onClick={() => void handleTranslateNew()}
              title={`Dịch AI hàng loạt các thuật ngữ Chưa dịch (${statusCounts.new.toLocaleString('vi-VN')})`}
              className="!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-45 cursor-pointer whitespace-nowrap"
            >
              {translating ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="hidden @[1120px]:inline">
                {activeGlossaryJob?.job_type === 'glossary_translate'
                  ? activeGlossaryJob.progress_total > 0
                    ? `${activeGlossaryJob.progress_current}/${activeGlossaryJob.progress_total}...`
                    : 'Đang dịch...'
                  : translating
                    ? 'Khởi chạy...'
                    : `Dịch từ (${statusCounts.new.toLocaleString('vi-VN')})`}
              </span>
            </button>

            <button
              type="button"
              title="Thêm thuật ngữ mới"
              onClick={() => {
                setNewTermForm((prev) => ({
                  ...prev,
                  first_seen_vol: selectedVolume
                    ? selectedVolume.volume_number
                    : 0,
                }))
                setAddModalOpen(true)
              }}
              className="!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              <span className="hidden @[1220px]:inline">Thêm thuật ngữ</span>
            </button>

            <ActionMenu
              compact
              label="Nhập / Xuất"
              labelClassName="hidden @[1160px]:inline"
              icon={<MoreHorizontal className="w-3.5 h-3.5" />}
              items={[
                {
                  label: fixingHanViet
                    ? 'Đang chuẩn hóa Hán-Việt...'
                    : 'Chuẩn hóa cột Hán-Việt',
                  icon: <Wand2 className="w-3.5 h-3.5 text-amber-500" />,
                  disabled: anyGlossaryJobRunning,
                  onClick: () => void handleFixHanViet(),
                },
                {
                  label: 'Từ điển tách từ (NLP)',
                  icon: <SlidersHorizontal className="w-3.5 h-3.5 text-violet-500" />,
                  onClick: () => setNlpDictOpen(true),
                },
                {
                  label: 'Nhập tệp truyện',
                  icon: <Upload className="w-3.5 h-3.5 text-indigo-500" />,
                  disabled: !selectedVolume,
                  onClick: () => setImportBookModalOpen(true),
                },
                {
                  label: 'Nhập tệp TSV / CSV',
                  icon: (
                    <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                  ),
                  dividerBefore: true,
                  onClick: () => setImportTsvModalOpen(true),
                },
                {
                  label: 'Xuất tệp TSV',
                  icon: <Download className="w-3.5 h-3.5" />,
                  href: getGlossaryExportUrl(
                    selectedSeries.id,
                    'tsv',
                    activeFilterCriteria,
                  ),
                },
                {
                  label: 'Xuất tệp CSV',
                  icon: <Download className="w-3.5 h-3.5" />,
                  href: getGlossaryExportUrl(
                    selectedSeries.id,
                    'csv',
                    activeFilterCriteria,
                  ),
                },
              ]}
            />
          </div>
        </div>

        {/* Search + Advanced Filters Row (auto-collapses on mobile scroll-down) */}
        <div
          className={`flex flex-wrap items-center gap-2 transition-all duration-200 ${
            isCardMode && mobileHeaderHidden
              ? 'max-h-0 opacity-0 overflow-hidden pointer-events-none !mt-0'
              : 'max-h-[300px] opacity-100'
          }`}
        >
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => handleSearchInputChange(e.target.value)}
              placeholder="Tìm theo từ gốc, nghĩa Việt, phiên âm..."
              className="w-full pl-9 pr-8 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="Xóa từ khóa tìm kiếm"
                title="Xóa tìm kiếm và quay lại vị trí đang duyệt"
                onClick={() => handleSearchInputChange('', true)}
                className="absolute right-2 top-1/2 -translate-y-1/2 !min-h-0 p-0.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-200/70 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <select
            aria-label="Lọc theo loại thuật ngữ"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
          >
            <option value="all">Mọi loại</option>
            {TERM_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <select
            aria-label="Lọc theo tập đầu xuất hiện"
            value={firstSeenVolFilter}
            onChange={(e) => setFirstSeenVolFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
          >
            <option value="all">Mọi tập đầu</option>
            {distinctFirstSeenVols.map((vNum) => (
              <option key={vNum} value={String(vNum)}>
                {vNum <= 0 ? 'Gốc (0)' : `Tập ${vNum}`}
              </option>
            ))}
          </select>

          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs text-slate-600 dark:text-zinc-300">
            <span>Tần suất</span>
            <input
              type="number"
              min={1}
              aria-label="Tần suất tối thiểu"
              placeholder="Từ"
              value={minFreq}
              onChange={(e) => setMinFreq(e.target.value)}
              className="w-12 px-1.5 py-0.5 text-xs rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-center"
            />
            <span>–</span>
            <input
              type="number"
              min={1}
              aria-label="Tần suất tối đa"
              placeholder="Đến"
              value={maxFreq}
              onChange={(e) => setMaxFreq(e.target.value)}
              className="w-12 px-1.5 py-0.5 text-xs rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-center"
            />
          </div>

          <button
            type="button"
            onClick={() => setMissingVi((prev) => !prev)}
            className={`px-2.5 py-1.5 rounded-xl text-xs font-medium border transition-colors cursor-pointer ${
              missingVi
                ? 'border-amber-500 bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
                : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
            }`}
          >
            Chưa dịch Việt
          </button>

          {showHanVietCol && (
            <button
              type="button"
              onClick={() => setMissingHanViet((prev) => !prev)}
              className={`px-2.5 py-1.5 rounded-xl text-xs font-medium border transition-colors cursor-pointer ${
                missingHanViet
                  ? 'border-amber-500 bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
                  : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              Chưa có Hán-Việt
            </button>
          )}

          {isEnglishSeries && (
            <button
              type="button"
              data-en-han-viet-toggle="1"
              aria-pressed={showEnHanViet}
              title="Bật/tắt cột gợi ý Hán-Việt (hữu ích khi dịch Fantasy cổ điển hoặc truyện dịch bắc cầu Trung/Nhật → Anh → Việt)"
              onClick={handleToggleEnHanVietCol}
              className={`px-2.5 py-1.5 rounded-xl text-xs font-medium border transition-colors cursor-pointer ${
                showEnHanViet
                  ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 font-semibold'
                  : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
              }`}
            >
              Cột Hán-Việt
            </button>
          )}

          {hasAdvancedFilters && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
            >
              <FilterX className="w-3.5 h-3.5" />
              Xóa lọc
            </button>
          )}
        </div>
      </div>

      {/* Spreadsheet Table (Desktop/Tablet) or Card List (<768px) */}
      <div
        className={
          viewport.unlockViewportHeight
            ? 'flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
            : 'flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
        }
      >
        <TableLoadingBar active={loading} />
        {isCardMode ? (
          <div
            data-glossary-card-list="1"
            className="divide-y divide-slate-100 dark:divide-zinc-800"
          >
            {!hasLoaded && loading && terms.length === 0 ? (
              <div className="p-4 space-y-2.5">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div
                    key={i}
                    className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-800/70 animate-pulse"
                  />
                ))}
              </div>
            ) : terms.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-zinc-400">
                {effectiveVolumeId
                  ? 'Không có thuật ngữ nào xuất hiện trong tập này khớp bộ lọc. Hãy bấm “Đếm từ” hoặc chuyển sang “Toàn Series”.'
                  : 'Chưa có thuật ngữ nào khớp bộ lọc. Hãy bấm “Đếm từ” hoặc “Nhập / Xuất → Nhập tệp TSV / CSV”.'}
              </div>
            ) : (
              terms.map((term, rowIdx) => {
                const globalIndex =
                  (pageSize > 0 ? (page - 1) * pageSize : 0) + rowIdx + 1
                const checked = isRowSelected(term.id)
                const expanded = expandedCardId === term.id
                const freqValue =
                  effectiveVolumeId !== null && term.volume_freq !== null
                    ? term.volume_freq
                    : term.total_freq
                return (
                  <div
                    key={term.id}
                    className={`p-3 space-y-2 text-xs transition-colors ${
                      checked ? 'bg-indigo-50/75 dark:bg-indigo-500/15' : ''
                    } ${savingTermId === term.id ? 'opacity-70' : ''}`}
                  >
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <input
                          type="checkbox"
                          aria-label={`Chọn ${term.source_term}`}
                          checked={checked}
                          onChange={() => {}}
                          onClick={(e) =>
                            handleCheckboxClick(e, rowIdx, term.id)
                          }
                          className="rounded border-slate-300 text-indigo-600 cursor-pointer shrink-0"
                        />
                        <span className="font-mono text-[11px] font-semibold text-slate-400 shrink-0">
                          #{globalIndex}
                        </span>
                        <span className="font-bold text-sm text-slate-900 dark:text-zinc-100 break-words select-text min-w-0">
                          {term.source_term}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => void handleCopySourceTerm(e, term)}
                          title={`Sao chép “${term.source_term}”`}
                          className="!min-h-0 p-1 rounded text-slate-400 hover:text-indigo-600 shrink-0 cursor-pointer"
                        >
                          {copiedTermId === term.id ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400">
                          {formatFirstSeenVol(term.first_seen_vol)}
                        </span>
                        <span className="px-1.5 py-0.5 rounded-md font-mono text-[10px] font-semibold bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
                          ×{freqValue}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedCardId(expanded ? null : term.id)
                          }
                          aria-label={expanded ? 'Thu gọn' : 'Xem thêm'}
                          className="!min-h-0 p-1 rounded-md text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                        >
                          <ChevronDown
                            className={`w-4 h-4 transition-transform ${
                              expanded ? 'rotate-180' : ''
                            }`}
                          />
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="flex-1 min-w-0 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50/70 dark:bg-zinc-950/60">
                        <InlineCellInput
                          value={term.vi_term}
                          placeholder="Nhập nghĩa Việt..."
                          onCommit={(v) =>
                            void handleInlinePatch(term, { vi_term: v })
                          }
                        />
                      </div>
                      <select
                        aria-label={`Trạng thái của ${term.source_term}`}
                        value={term.status}
                        onChange={(e) =>
                          void handleInlinePatch(term, {
                            status: e.target.value as GlossaryStatus,
                          })
                        }
                        className={`!min-h-[34px] px-2.5 py-1 rounded-full text-[11px] font-medium border-0 cursor-pointer shrink-0 ${GLOSSARY_STATUS_META[term.status].badgeClass}`}
                      >
                        {(
                          [
                            'new',
                            'translated',
                            'approved',
                            'ignored',
                          ] as GlossaryStatus[]
                        ).map((st) => (
                          <option
                            key={st}
                            value={st}
                            className="bg-white text-slate-900 dark:bg-zinc-900 dark:text-zinc-100"
                          >
                            {GLOSSARY_STATUS_META[st].label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {expanded && (
                      <div className="pt-2 border-t border-slate-100 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                        <div>
                          <div className="text-[10px] font-semibold text-slate-400 mb-0.5">
                            Loại thuật ngữ
                          </div>
                          <select
                            aria-label={`Loại của ${term.source_term}`}
                            value={term.term_type}
                            onChange={(e) =>
                              void handleInlinePatch(term, {
                                term_type: e.target.value,
                              })
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs"
                          >
                            {TERM_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {t}
                              </option>
                            ))}
                          </select>
                        </div>
                        {showReadingCol && (
                          <div>
                            <div className="text-[10px] font-semibold text-slate-400 mb-0.5">
                              Phiên âm
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950">
                              <InlineCellInput
                                value={term.reading}
                                placeholder="Romaji/Pinyin..."
                                onCommit={(v) =>
                                  void handleInlinePatch(term, { reading: v })
                                }
                              />
                            </div>
                          </div>
                        )}
                        {showHanVietCol && (
                          <div>
                            <div className="text-[10px] font-semibold text-slate-400 mb-0.5">
                              Hán-Việt
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950">
                              <InlineCellInput
                                value={term.han_viet}
                                placeholder="Hán-Việt..."
                                onCommit={(v) =>
                                  void handleInlinePatch(term, { han_viet: v })
                                }
                              />
                            </div>
                          </div>
                        )}
                        {showEnglishCol && (
                          <div>
                            <div className="text-[10px] font-semibold text-slate-400 mb-0.5">
                              Nghĩa Anh
                            </div>
                            <div className="rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950">
                              <InlineCellInput
                                value={term.english_meaning}
                                placeholder="English..."
                                onCommit={(v) =>
                                  void handleInlinePatch(term, {
                                    english_meaning: v,
                                  })
                                }
                              />
                            </div>
                          </div>
                        )}
                        <div className="sm:col-span-2 flex justify-end pt-1">
                          <button
                            type="button"
                            onClick={() => void handleDeleteOne(term)}
                            className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            Xóa thuật ngữ
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        ) : (
        <div
          ref={tableContainerRef}
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop
            savedTableScrollRef.current = top
            persistTableScrollToSession(top)
            if (isVirtualized) {
              setScrollTop(top)
            }
          }}
          className={
            viewport.unlockViewportHeight
              ? 'overflow-x-auto'
              : 'flex-1 min-h-0 overflow-x-auto overflow-y-auto [scrollbar-gutter:stable]'
          }
        >
          <table className="w-full table-fixed text-left border-collapse text-xs">
            <colgroup>
              <col className="w-9" />
              <col className="w-11" />
              <col className={isEnglishSeries ? 'w-[24%]' : 'w-[18%]'} />
              <col className="w-16" />
              <col className="w-14" />
              <col className={isEnglishSeries ? 'w-[28%]' : 'w-[21%]'} />
              {showReadingCol && <col className="hidden xl:table-column w-[13%]" />}
              {showHanVietCol && (
                <col
                  className={
                    isEnglishSeries
                      ? 'w-[16%]'
                      : 'hidden lg:table-column w-[13%]'
                  }
                />
              )}
              {showEnglishCol && <col className="hidden xl:table-column w-[13%]" />}
              <col className="w-24" />
              <col className="w-28" />
              <col className="w-9" />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-zinc-950 text-slate-600 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800 select-none">
              <tr>
                <th className="w-8 px-2 py-2.5 text-center">
                  <input
                    type="checkbox"
                    aria-label="Chọn tất cả trang này"
                    checked={allOnPageSelected}
                    onChange={handleToggleSelectPage}
                    className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                  />
                </th>
                <th className="w-10 px-1.5 py-2.5 text-center font-semibold">
                  #
                </th>
                <th className="px-2 py-2.5 font-semibold min-w-[110px]">
                  <button
                    type="button"
                    onClick={() => handleSortClick('source_term')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer uppercase"
                  >
                    Từ gốc {renderSortIcon('source_term')}
                  </button>
                </th>
                <th className="px-1.5 py-2.5 font-semibold text-center w-16 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSortClick('first_seen_vol')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer uppercase"
                  >
                    Tập {renderSortIcon('first_seen_vol')}
                  </button>
                </th>
                <th className="px-1.5 py-2.5 font-semibold text-center w-14 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSortClick('freq')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer uppercase"
                  >
                    SL {renderSortIcon('freq')}
                  </button>
                </th>
                <th className="px-2 py-2.5 font-semibold min-w-[125px]">
                  <button
                    type="button"
                    onClick={() => handleSortClick('vi_term')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer uppercase"
                  >
                    Bản dịch Việt {renderSortIcon('vi_term')}
                  </button>
                </th>
                {showReadingCol && (
                  <th className="hidden xl:table-cell px-2 py-2.5 font-semibold min-w-[90px]">
                    Phiên âm
                  </th>
                )}
                {showHanVietCol && (
                  <th
                    data-glossary-hv-col="1"
                    className={`${
                      isEnglishSeries ? '' : 'hidden lg:table-cell '
                    }px-2 py-2.5 font-semibold min-w-[95px]`}
                  >
                    Hán-Việt
                  </th>
                )}
                {showEnglishCol && (
                  <th className="hidden xl:table-cell px-2 py-2.5 font-semibold min-w-[95px]">
                    Nghĩa Anh
                  </th>
                )}
                <th className="px-1.5 py-2.5 font-semibold w-24 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSortClick('term_type')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer uppercase"
                  >
                    Loại {renderSortIcon('term_type')}
                  </button>
                </th>
                <th className="px-1.5 py-2.5 font-semibold w-24 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSortClick('status')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer uppercase"
                  >
                    Trạng thái {renderSortIcon('status')}
                  </button>
                </th>
                <th className="w-8 px-1.5 py-2.5 text-center" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
              {!hasLoaded && loading && terms.length === 0 ? (
                <TableSkeletonRows rows={10} cols={tableColCount} rowHeightClass="h-[46px]" />
              ) : terms.length === 0 ? (
                <tr>
                  <td
                    colSpan={tableColCount}
                    className="p-12 text-center text-sm text-slate-500 dark:text-zinc-400"
                  >
                    {effectiveVolumeId
                      ? 'Không có thuật ngữ nào xuất hiện trong tập này khớp bộ lọc. Hãy bấm “Đếm từ” hoặc chuyển sang “Toàn Series”.'
                      : 'Chưa có thuật ngữ nào khớp bộ lọc. Hãy bấm “Đếm từ” hoặc “Nhập / Xuất → Nhập tệp TSV / CSV”.'}
                  </td>
                </tr>
              ) : (
                <>
                  {topSpacerHeight > 0 && (
                    <tr aria-hidden="true">
                      <td colSpan={tableColCount} style={{ height: `${topSpacerHeight}px`, padding: 0 }} />
                    </tr>
                  )}
                  {visibleSlice.map((term, localIdx) => {
                    const rowIdx = startIdx + localIdx
                    const globalIndex =
                      (pageSize > 0 ? (page - 1) * pageSize : 0) + rowIdx + 1
                    const checked = isRowSelected(term.id)
                    const freqValue =
                      effectiveVolumeId !== null && term.volume_freq !== null
                        ? term.volume_freq
                        : term.total_freq
                    return (
                      <tr
                        key={term.id}
                        ref={isVirtualized ? measureVirtualRowRef(term.id) : undefined}
                        data-term-idx={rowIdx}
                        data-term-id={term.id}
                        onClick={(e) => handleRowClick(e, rowIdx, term.id)}
                        className={`group transition-colors select-none align-top ${
                          checked
                            ? 'bg-indigo-50/80 dark:bg-indigo-500/15'
                            : 'hover:bg-slate-50/80 dark:hover:bg-zinc-800/40'
                        } ${savingTermId === term.id ? 'opacity-70' : ''}`}
                      >
                        <td className="px-3 py-1.5 text-center">
                          <input
                            type="checkbox"
                            aria-label={`Chọn ${term.source_term}`}
                            checked={checked}
                            onChange={() => {}}
                            onClick={(e) =>
                              handleCheckboxClick(e, rowIdx, term.id)
                            }
                            className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                          />
                        </td>

                        <td className="px-2 py-1.5 text-center font-mono text-[11px] font-semibold text-slate-400 dark:text-zinc-500">
                          #{globalIndex}
                        </td>

                        <td className="group/src px-3 py-1.5 font-semibold text-sm text-slate-900 dark:text-zinc-100">
                          <div className="flex items-start justify-between gap-1.5 min-w-0">
                            <div className="min-w-0 flex-1">
                              <span
                                className="select-text cursor-text whitespace-normal break-words"
                                title="Bôi đen để sao chép từ gốc"
                              >
                                {term.source_term}
                              </span>
                              {term.source_note && (
                                <div
                                  className="text-[10px] font-normal text-amber-700 dark:text-amber-300/90 mt-0.5 break-words"
                                  title="Chú thích Hán tự gốc của tác giả — AI ưu tiên dịch theo chữ Hán này"
                                >
                                  {term.source_note}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={(e) => void handleCopySourceTerm(e, term)}
                              title={
                                copiedTermId === term.id
                                  ? 'Đã sao chép!'
                                  : `Sao chép “${term.source_term}”`
                              }
                              aria-label={`Sao chép từ gốc ${term.source_term}`}
                              className={`p-1 rounded-md transition-opacity shrink-0 cursor-pointer ${
                                copiedTermId === term.id
                                  ? 'opacity-100 text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-500/15'
                                  : 'opacity-0 group-hover:opacity-100 group-hover/src:opacity-100 focus:opacity-100 text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-zinc-800'
                              }`}
                            >
                              {copiedTermId === term.id ? (
                                <Check className="w-3.5 h-3.5" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </td>

                        <td className="px-2 py-1.5 text-center">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-md text-[10px] font-semibold ${
                              term.first_seen_vol <= 0
                                ? 'bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300'
                                : 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400'
                            }`}
                          >
                            {formatFirstSeenVol(term.first_seen_vol)}
                          </span>
                        </td>

                        <td className="px-2 py-1.5 text-center font-mono font-semibold text-slate-700 dark:text-zinc-300">
                          {freqValue}
                        </td>

                        <td className="px-1.5 py-1">
                          <InlineCellInput
                            value={term.vi_term}
                            placeholder="Nhập nghĩa Việt..."
                            onCommit={(v) =>
                              void handleInlinePatch(term, { vi_term: v })
                            }
                          />
                        </td>

                        {showReadingCol && (
                          <td className="hidden xl:table-cell px-1.5 py-1">
                            <InlineCellInput
                              value={term.reading}
                              placeholder="Romaji/Pinyin..."
                              onCommit={(v) =>
                                void handleInlinePatch(term, { reading: v })
                              }
                            />
                          </td>
                        )}

                        {showHanVietCol && (
                          <td
                            className={`${
                              isEnglishSeries ? '' : 'hidden lg:table-cell '
                            }px-1.5 py-1`}
                          >
                            <InlineCellInput
                              value={term.han_viet}
                              placeholder="Hán-Việt..."
                              onCommit={(v) =>
                                void handleInlinePatch(term, { han_viet: v })
                              }
                            />
                          </td>
                        )}

                        {showEnglishCol && (
                          <td className="hidden xl:table-cell px-1.5 py-1">
                            <InlineCellInput
                              value={term.english_meaning}
                              placeholder="English..."
                              onCommit={(v) =>
                                void handleInlinePatch(term, {
                                  english_meaning: v,
                                })
                              }
                            />
                          </td>
                        )}

                        <td className="px-1.5 py-1">
                          <select
                            aria-label={`Loại của ${term.source_term}`}
                            value={term.term_type}
                            onChange={(e) =>
                              void handleInlinePatch(term, {
                                term_type: e.target.value,
                              })
                            }
                            className="w-full px-2 py-1 rounded-md border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-transparent focus:bg-white dark:focus:bg-zinc-950 text-xs focus:outline-none"
                          >
                            {TERM_TYPES.map((t) => (
                              <option
                                key={t}
                                value={t}
                                className="bg-white dark:bg-zinc-900"
                              >
                                {t}
                              </option>
                            ))}
                          </select>
                        </td>

                        <td className="px-1.5 py-1">
                          <select
                            aria-label={`Trạng thái của ${term.source_term}`}
                            value={term.status}
                            onChange={(e) =>
                              void handleInlinePatch(term, {
                                status: e.target.value as GlossaryStatus,
                              })
                            }
                            className={`w-full px-2 py-1 rounded-full text-[11px] font-medium border-0 cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500/40 ${GLOSSARY_STATUS_META[term.status].badgeClass}`}
                          >
                            {(
                              [
                                'new',
                                'translated',
                                'approved',
                                'ignored',
                              ] as GlossaryStatus[]
                            ).map((st) => (
                              <option
                                key={st}
                                value={st}
                                className="bg-white text-slate-900 dark:bg-zinc-900 dark:text-zinc-100"
                              >
                                {GLOSSARY_STATUS_META[st].label}
                              </option>
                            ))}
                          </select>
                        </td>

                        <td className="px-2 py-1 text-center">
                          <button
                            type="button"
                            title="Xóa thuật ngữ"
                            onClick={() => void handleDeleteOne(term)}
                            className="p-1 rounded text-slate-300 dark:text-zinc-600 group-hover:text-slate-400 hover:!text-rose-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                  {bottomSpacerHeight > 0 && (
                    <tr aria-hidden="true">
                      <td
                        colSpan={tableColCount}
                        style={{ height: `${bottomSpacerHeight}px`, padding: 0 }}
                      />
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>
        )}

        {/* Mobile Pinned Bulk Action Bar above MobileBottomNav when rows are selected */}
        {isCardMode && effectiveSelectedCount > 0 && (
          <div
            data-glossary-mobile-bulk="1"
            className="fixed left-2.5 right-2.5 bottom-[calc(env(safe-area-inset-bottom)+4.35rem)] z-40 rounded-2xl border border-indigo-200 dark:border-indigo-500/40 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-xl px-3 py-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar text-xs"
          >
            <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 text-white font-semibold text-[11px] shrink-0">
              {effectiveSelectedCount}
            </span>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void handleBulkStatus('approved')}
              className="!min-h-0 px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold text-[11px] shrink-0 cursor-pointer"
            >
              Duyệt
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void handleBulkStatus('ignored')}
              className="!min-h-0 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 font-medium text-[11px] shrink-0 cursor-pointer"
            >
              Bỏ qua
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void handleBulkDelete()}
              className="!min-h-0 px-2.5 py-1.5 rounded-lg bg-rose-600 text-white font-semibold text-[11px] shrink-0 cursor-pointer"
            >
              Xóa
            </button>
            <button
              type="button"
              onClick={clearSelection}
              className="!min-h-0 px-2 py-1.5 rounded-lg text-slate-500 dark:text-zinc-400 text-[11px] shrink-0 cursor-pointer"
            >
              Bỏ chọn
            </button>
          </div>
        )}

        {/* Unified Footer Bar: Left swaps smoothly between Selection Bulk Actions (themed, no black floating bar) & Showing info; Right holds Pagination */}
        <div
          data-glossary-footer="1"
          className={`shrink-0 px-3.5 py-2 border-t border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs transition-colors ${
            effectiveSelectedCount > 0
              ? 'bg-indigo-50/75 dark:bg-indigo-500/10 text-slate-700 dark:text-zinc-200'
              : 'bg-slate-50/70 dark:bg-zinc-950/60 text-slate-600 dark:text-zinc-400'
          }`}
        >
          {effectiveSelectedCount > 0 ? (
            <div
              data-glossary-inline-bulk="1"
              className="flex flex-wrap items-center gap-1.5 min-w-0"
            >
              <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 text-white font-semibold text-[11px] whitespace-nowrap">
                <span className="font-mono">
                  {effectiveSelectedCount.toLocaleString('vi-VN')}
                </span>
                <span>đã chọn</span>
              </span>

              {allOnPageSelected &&
                totalCount > terms.length &&
                !selectAllMatching && (
                  <button
                    type="button"
                    onClick={handleSelectAllMatchingFilter}
                    className="!min-h-0 px-2 py-1 rounded-md text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100/80 dark:hover:bg-indigo-500/20 underline cursor-pointer whitespace-nowrap"
                  >
                    Chọn tất cả {totalCount.toLocaleString('vi-VN')}
                  </button>
                )}

              <button
                type="button"
                disabled={bulkBusy || translatingSelected}
                onClick={() => void handleBulkStatus('approved')}
                className="!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                <CheckCheck className="w-3 h-3" />
                Duyệt
              </button>
              <button
                type="button"
                disabled={bulkBusy || translatingSelected}
                onClick={() => void handleBulkStatus('translated')}
                className="!min-h-0 px-2 py-1 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-[11px] font-semibold disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                Đã dịch
              </button>
              <button
                type="button"
                disabled={bulkBusy || translatingSelected}
                onClick={() => void handleBulkStatus('ignored')}
                className="!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 text-[11px] font-medium disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                <Ban className="w-3 h-3" />
                Bỏ qua
              </button>
              <button
                type="button"
                disabled={bulkBusy || translatingSelected}
                onClick={() => void handleBulkStatus('new')}
                className="!min-h-0 px-2 py-1 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 text-[11px] font-medium disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                Chưa dịch
              </button>

              <select
                aria-label="Đổi loại hàng loạt"
                disabled={bulkBusy || translatingSelected}
                value=""
                onChange={(e) => {
                  if (e.target.value) void handleBulkType(e.target.value)
                }}
                className="!min-h-0 px-2 py-1 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 text-[11px] font-medium cursor-pointer disabled:opacity-45"
              >
                <option value="">Đổi loại...</option>
                {TERM_TYPES.map((t) => (
                  <option key={t} value={t}>
                    → {t}
                  </option>
                ))}
              </select>

              <button
                type="button"
                disabled={bulkBusy || anyGlossaryJobRunning}
                onClick={() => void handleTranslateSelected()}
                className="!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-semibold disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                {translatingSelected ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3" />
                )}
                {activeGlossaryJob?.job_type === 'glossary_translate_selected' &&
                activeGlossaryJob.progress_total > 0
                  ? `${activeGlossaryJob.progress_current}/${activeGlossaryJob.progress_total}...`
                  : translatingSelected
                    ? 'Đang dịch...'
                    : 'Dịch lại AI'}
              </button>

              <button
                type="button"
                disabled={bulkBusy || translatingSelected}
                onClick={() => void handleBulkDelete()}
                className="!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold disabled:opacity-45 cursor-pointer whitespace-nowrap"
              >
                <Trash2 className="w-3 h-3" />
                Xóa
              </button>

              <button
                type="button"
                onClick={clearSelection}
                className="!min-h-0 px-2 py-1 rounded-lg text-[11px] font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer whitespace-nowrap"
              >
                Bỏ chọn
              </button>
            </div>
          ) : (
            <div
              data-glossary-showing-info="1"
              className="flex flex-wrap items-center gap-3"
            >
              <span>
                Hiển thị{' '}
                <strong>
                  {showingFrom.toLocaleString('vi-VN')}–
                  {showingTo.toLocaleString('vi-VN')}
                </strong>{' '}
                / <strong>{totalCount.toLocaleString('vi-VN')}</strong> kết quả
                {isVirtualized && (
                  <span className="ml-2 px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                    Virtual List
                  </span>
                )}
              </span>

              {totalCount > 0 && !selectAllMatching && (
                <button
                  type="button"
                  onClick={handleSelectAllMatchingFilter}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold cursor-pointer"
                >
                  Chọn tất cả {totalCount.toLocaleString('vi-VN')} từ khớp bộ lọc
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 ml-auto shrink-0">
            <div className="inline-flex items-center gap-1.5">
              <select
                aria-label="Số dòng mỗi trang"
                value={pageSize}
                onChange={(e) =>
                  setPageSize(Number(e.target.value) as PageSizeOption)
                }
                className="px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-medium text-xs"
              >
                <option value={100}>100 / trang</option>
                <option value={500}>500 / trang</option>
                <option value={1000}>1.000 / trang</option>
                <option value={0}>Tất cả (Virtual List)</option>
              </select>
            </div>

            {pageSize > 0 && (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  const parsed = Math.floor(Number(pageInput))
                  if (Number.isFinite(parsed)) {
                    const target = Math.max(1, Math.min(totalPages, parsed))
                    goToPage(target)
                    setPageInput(String(target))
                  } else {
                    setPageInput(String(page))
                  }
                }}
                className="inline-flex items-center gap-1"
              >
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => goToPage(Math.max(1, page - 1))}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 disabled:opacity-35 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                  title="Trang trước"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="sm:hidden px-1.5 font-mono font-semibold text-slate-700 dark:text-zinc-300 whitespace-nowrap">
                  Trang {page}/{totalPages}
                </span>
                <span className="hidden sm:inline pl-1 text-slate-600 dark:text-zinc-400">
                  Trang
                </span>
                <input
                  type="number"
                  min={1}
                  max={totalPages}
                  aria-label="Nhập số trang"
                  value={pageInput}
                  onChange={(e) => setPageInput(e.target.value)}
                  className="hidden sm:block w-14 px-1.5 py-1 text-center font-mono font-semibold text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-800 dark:text-zinc-100"
                />
                <span className="hidden sm:inline pr-1 font-mono font-semibold text-slate-700 dark:text-zinc-300">
                  / {totalPages}
                </span>
                <button
                  type="submit"
                  className="hidden sm:inline-flex px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 hover:text-indigo-700 dark:hover:text-indigo-300 font-semibold text-xs cursor-pointer"
                >
                  Đi
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => goToPage(Math.min(totalPages, page + 1))}
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 disabled:opacity-35 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                  title="Trang sau"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </form>
            )}
          </div>
        </div>
      </div>

      {/* Fixed 5s Undo Pill (zero layout shift) */}
      {undoBanner && (
        <div
          data-glossary-undo-pill="1"
          className="fixed bottom-20 md:bottom-4 right-4 z-50 max-w-[calc(100vw-2rem)] flex items-center gap-2.5 px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-zinc-700 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md shadow-xl text-xs text-slate-800 dark:text-zinc-100"
        >
          <span className="truncate">{undoBanner.message}</span>
          <button
            type="button"
            disabled={undoBusy}
            onClick={() => void handleUndoBulkAction()}
            className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer shrink-0 disabled:opacity-50"
          >
            {undoBusy ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <RotateCcw className="w-3 h-3" />
            )}
            Hoàn tác
          </button>
          <button
            type="button"
            aria-label="Đóng thông báo hoàn tác"
            onClick={() => setUndoBanner(null)}
            className="!min-h-0 p-0.5 rounded text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Controlled Custom NLP Dictionary Modal */}
      {nlpDictOpen && selectedSeries && (
        <NlpDictModal
          lang={selectedSeries.source_lang}
          seriesId={selectedSeries.id}
          seriesTitle={selectedSeries.title}
          onClose={() => setNlpDictOpen(false)}
          onSaved={(msg) => notify(msg)}
        />
      )}

      {/* Import Volume Book Modal */}
      {importBookModalOpen && selectedVolume && (
        <ImportVolumeModal
          volume={selectedVolume}
          seriesTitle={selectedSeries.title}
          sourceLang={selectedSeries.source_lang}
          onClose={() => setImportBookModalOpen(false)}
          onImported={(res) => {
            notify(
              `Đã nhập ${res.chapters_imported} chương vào ${formatVolumeLabel(selectedVolume)}. Bạn có thể bấm “Đếm từ” ngay.`,
            )
          }}
        />
      )}

      {/* 2-Step Historical TSV / CSV Import Modal */}
      {importTsvModalOpen && (
        <GlossaryImportModal
          series={selectedSeries}
          selectedVolume={selectedVolume}
          onClose={() => setImportTsvModalOpen(false)}
          onImported={(res) => {
            notify(
              `Đã nhập TSV/CSV: +${res.imported.toLocaleString('vi-VN')} từ mới, cập nhật ${res.updated.toLocaleString('vi-VN')} từ${res.skipped > 0 ? `, bỏ qua ${res.skipped.toLocaleString('vi-VN')} từ` : ''}.`,
            )
            void loadGlossary()
          }}
        />
      )}

      {/* Manual Add Term Modal */}
      {addModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                Thêm thuật ngữ thủ công
              </h3>
              <button
                type="button"
                onClick={() => setAddModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateTerm} className="p-6 space-y-3.5 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Từ gốc *
                  </label>
                  <input
                    type="text"
                    required
                    value={newTermForm.source_term}
                    onChange={(e) =>
                      setNewTermForm({
                        ...newTermForm,
                        source_term: e.target.value,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Bản dịch Việt
                  </label>
                  <input
                    type="text"
                    value={newTermForm.vi_term}
                    onChange={(e) =>
                      setNewTermForm({
                        ...newTermForm,
                        vi_term: e.target.value,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              </div>

              <div className={`grid ${isEnglishSeries ? 'grid-cols-1' : 'grid-cols-2'} gap-3`}>
                {!isEnglishSeries && (
                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                      Phiên âm
                    </label>
                    <input
                      type="text"
                      value={newTermForm.reading}
                      onChange={(e) =>
                        setNewTermForm({
                          ...newTermForm,
                          reading: e.target.value,
                        })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    {isEnglishSeries ? 'Hán-Việt (tùy chọn)' : 'Hán-Việt'}
                  </label>
                  <input
                    type="text"
                    value={newTermForm.han_viet}
                    placeholder={
                      isEnglishSeries
                        ? 'VD: Tử Thần Thực Tử, Kim Đan...'
                        : undefined
                    }
                    onChange={(e) =>
                      setNewTermForm({
                        ...newTermForm,
                        han_viet: e.target.value,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              </div>

              <div className={`grid grid-cols-2 ${isEnglishSeries ? 'sm:grid-cols-3' : 'sm:grid-cols-4'} gap-3`}>
                {!isEnglishSeries && (
                  <div className="col-span-2 sm:col-span-1">
                    <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                      Nghĩa Anh
                    </label>
                    <input
                      type="text"
                      value={newTermForm.english_meaning}
                      onChange={(e) =>
                        setNewTermForm({
                          ...newTermForm,
                          english_meaning: e.target.value,
                        })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Tập đầu (0=Gốc)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={newTermForm.first_seen_vol}
                    onChange={(e) =>
                      setNewTermForm({
                        ...newTermForm,
                        first_seen_vol: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-center"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Loại
                  </label>
                  <select
                    value={newTermForm.term_type}
                    onChange={(e) =>
                      setNewTermForm({
                        ...newTermForm,
                        term_type: e.target.value,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {TERM_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Trạng thái
                  </label>
                  <select
                    value={newTermForm.status}
                    onChange={(e) =>
                      setNewTermForm({
                        ...newTermForm,
                        status: e.target.value as GlossaryStatus,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {(
                      ['new', 'translated', 'approved', 'ignored'] as GlossaryStatus[]
                    ).map((st) => (
                      <option key={st} value={st}>
                        {GLOSSARY_STATUS_META[st].label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setAddModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-sm font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                >
                  Lưu thuật ngữ
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}

interface InlineCellInputProps {
  value: string
  placeholder: string
  onCommit: (nextValue: string) => void
}

function InlineCellInput({
  value,
  placeholder,
  onCommit,
}: InlineCellInputProps) {
  const [draft, setDraft] = useState(value)
  const [editing, setEditing] = useState(false)
  const taRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    setDraft(value)
  }, [value])

  useEffect(() => {
    if (!editing || !taRef.current) return
    const el = taRef.current
    el.style.height = 'auto'
    el.style.height = `${Math.max(26, el.scrollHeight)}px`
  }, [editing, draft])

  if (!editing) {
    return (
      <div
        role="textbox"
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation()
          setEditing(true)
        }}
        onFocus={() => setEditing(true)}
        className={`w-full min-h-[26px] px-2 py-1 rounded-md border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 text-xs leading-snug whitespace-normal break-words cursor-text select-text ${
          draft
            ? 'text-slate-800 dark:text-zinc-100'
            : 'text-slate-300 dark:text-zinc-600'
        }`}
      >
        {draft || placeholder}
      </div>
    )
  }

  return (
    <textarea
      ref={taRef}
      rows={1}
      autoFocus
      value={draft}
      placeholder={placeholder}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setEditing(false)
        if (draft !== value) onCommit(draft)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault()
          e.currentTarget.blur()
        } else if (e.key === 'Escape') {
          setDraft(value)
          setEditing(false)
        }
      }}
      className="w-full px-2 py-1 rounded-md border border-indigo-500 bg-white dark:bg-zinc-950 text-xs leading-snug text-slate-800 dark:text-zinc-100 placeholder:text-slate-300 dark:placeholder:text-zinc-600 focus:outline-none resize-none overflow-hidden select-text"
    />
  )
}
