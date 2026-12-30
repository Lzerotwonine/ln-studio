import {
  AlertTriangle,
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  Languages,
  Loader2,
  OctagonX,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Wand2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActionMenu } from '../components/ActionMenu'
import { DebugContextModal } from '../components/DebugContextModal'
import { SensitiveMaskModal } from '../components/SensitiveMaskModal'
import { SensitiveMasksManager } from '../components/SensitiveMasksManager'
import {
  TableLoadingBar,
  TableSkeletonRows,
} from '../components/TableLoadingBar'
import {
  buildChapterWebPrompt,
  createPreset,
  extractErrorMessage,
  fetchAiSources,
  fetchPresets,
  fetchTranslateStatus,
  getTranslateEventsUrl,
  importChapterWebTranslation,
  isRequestCanceled,
  pauseTranslationJob,
  resumeTranslationJob,
  startTranslationJob,
  stopTranslationJob,
  suggestPromptFromSampleBackgroundApi,
  updatePreset,
  updateSeries,
} from '../lib/api'
import { getCached, isDataEqual, setCached } from '../lib/viewCache'
import { useViewportLayout } from '../lib/useViewportLayout'
import type {
  ActiveAiProvider,
  AiSourcesConfig,
  AppNotification,
  BackgroundJobItem,
  GlobalSaveState,
  HybridConfig,
  PromptPreset,
  PromptSuggestResponse,
  Series,
  ThinkingLevel,
  TranslateChapterRow,
  TranslateLogEvent,
  TranslateStatusResponse,
  TranslationMode,
  Volume,
  WebPromptResponse,
} from '../types'
import {
  CHAPTER_STATUS_META,
  MODE_META,
  formatChapterDisplayLabel,
} from '../types'

interface TranslateTabProps {
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onBackToDashboard: () => void
  onSeriesUpdated?: (updated: Series) => void
  runningJobs?: BackgroundJobItem[]
  recentJobs?: BackgroundJobItem[]
  onRefreshJobs?: () => Promise<void> | void
  modelOverride?: string
  thinkingLevelOverride?: ThinkingLevel | null
  onSaveStateChange?: (state: GlobalSaveState) => void
  onNotifySystem?: (
    item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      dedupeKey?: string
    },
  ) => void
  onOpenAiLog?: () => void
}

type ExecutionChannel = 'api' | 'web'

const MODE_ONE_LINE_GUIDE: Record<TranslationMode, string> = {
  ln_vn: 'Quy tắc chuẩn xuất bản Light Novel Nhật kèm tài liệu tham chiếu và hồ sơ tập.',
  freeform: 'Dịch gọn nhẹ theo Prompt 3 phần tự chỉnh kèm thuật ngữ rút gọn.',
  hybrid: 'Kết hợp Prompt 3 phần với từng khối ngữ cảnh chọn lọc (Thuật ngữ, Nhân vật, Xưng hô).',
}

function composeStructuredPromptLocal(
  role: string,
  task: string,
  style: string,
): string {
  const parts: string[] = []
  if (role.trim()) parts.push(`[VAI TRÒ]\n${role.trim()}`)
  if (task.trim()) parts.push(`[NHIỆM VỤ]\n${task.trim()}`)
  if (style.trim()) parts.push(`[VĂN PHONG]\n${style.trim()}`)
  return parts.join('\n\n')
}

const TRANSLATE_SUBTAB_KEY = 'ln-studio-subtab:translate'

interface SavedTranslateOptions {
  optionsOpen: boolean
  onlyUncompleted: boolean
  preMask: boolean
  matureMode: boolean
  temperature: number
  selectedPresetId: string
}

const DEFAULT_TEMPERATURE = 0.3

const DEFAULT_TRANSLATE_OPTIONS: SavedTranslateOptions = {
  optionsOpen: false,
  onlyUncompleted: true,
  preMask: false,
  matureMode: false,
  temperature: DEFAULT_TEMPERATURE,
  selectedPresetId: '',
}

function loadTranslateOptions(seriesId: number | null): SavedTranslateOptions {
  if (typeof window === 'undefined' || !seriesId) {
    return { ...DEFAULT_TRANSLATE_OPTIONS }
  }
  try {
    const raw = window.localStorage.getItem(`ln-studio-translate-opts:${seriesId}`)
    if (!raw) return { ...DEFAULT_TRANSLATE_OPTIONS }
    const parsed = JSON.parse(raw) as Partial<SavedTranslateOptions>
    return {
      optionsOpen:
        typeof parsed.optionsOpen === 'boolean'
          ? parsed.optionsOpen
          : DEFAULT_TRANSLATE_OPTIONS.optionsOpen,
      onlyUncompleted:
        typeof parsed.onlyUncompleted === 'boolean'
          ? parsed.onlyUncompleted
          : DEFAULT_TRANSLATE_OPTIONS.onlyUncompleted,
      preMask:
        typeof parsed.preMask === 'boolean'
          ? parsed.preMask
          : DEFAULT_TRANSLATE_OPTIONS.preMask,
      matureMode:
        typeof parsed.matureMode === 'boolean'
          ? parsed.matureMode
          : DEFAULT_TRANSLATE_OPTIONS.matureMode,
      temperature:
        typeof parsed.temperature === 'number' &&
        Number.isFinite(parsed.temperature)
          ? Math.round(Math.max(0, Math.min(1.5, parsed.temperature)) * 100) / 100
          : DEFAULT_TRANSLATE_OPTIONS.temperature,
      selectedPresetId:
        typeof parsed.selectedPresetId === 'string'
          ? parsed.selectedPresetId
          : '',
    }
  } catch {
    return { ...DEFAULT_TRANSLATE_OPTIONS }
  }
}

function saveTranslateOptions(
  seriesId: number | null,
  opts: SavedTranslateOptions,
): void {
  if (typeof window === 'undefined' || !seriesId) return
  try {
    window.localStorage.setItem(
      `ln-studio-translate-opts:${seriesId}`,
      JSON.stringify(opts),
    )
  } catch {
    // ignore
  }
}

function loadSavedChapterRange(
  volumeId: number | null,
): { start: number; end: number } | null {
  if (typeof window === 'undefined' || !volumeId) return null
  try {
    const raw = window.localStorage.getItem(`ln-studio-translate-range:${volumeId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { start?: unknown; end?: unknown }
    const s = Number(parsed.start)
    const e = Number(parsed.end)
    if (Number.isInteger(s) && Number.isInteger(e) && s >= 1 && e >= s) {
      return { start: s, end: e }
    }
  } catch {
    // ignore
  }
  return null
}

function saveChapterRange(
  volumeId: number | null,
  start: number,
  end: number,
): void {
  if (typeof window === 'undefined' || !volumeId) return
  try {
    window.localStorage.setItem(
      `ln-studio-translate-range:${volumeId}`,
      JSON.stringify({ start, end }),
    )
  } catch {
    // ignore
  }
}

function loadSavedTranslateChannel(): ExecutionChannel {
  if (typeof window === 'undefined') return 'api'
  try {
    const raw = window.localStorage.getItem(TRANSLATE_SUBTAB_KEY)
    if (raw === 'api' || raw === 'web') return raw
  } catch {
    // ignore
  }
  return 'api'
}

function loadPromptSuggestDraft(
  seriesId: number | null,
): PromptSuggestResponse | null {
  if (typeof window === 'undefined' || !seriesId) return null
  try {
    const raw = window.sessionStorage.getItem(
      `ln-studio-prompt-suggest-draft:${seriesId}`,
    )
    if (!raw) return null
    return JSON.parse(raw) as PromptSuggestResponse
  } catch {
    return null
  }
}

function savePromptSuggestDraft(
  seriesId: number | null,
  draft: PromptSuggestResponse | null,
): void {
  if (typeof window === 'undefined' || !seriesId) return
  try {
    const key = `ln-studio-prompt-suggest-draft:${seriesId}`
    if (!draft) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, JSON.stringify(draft))
  } catch {
    // ignore
  }
}

export function TranslateTab({
  selectedSeries,
  selectedVolume,
  onBackToDashboard,
  onSeriesUpdated,
  runningJobs = [],
  recentJobs = [],
  onRefreshJobs,
  modelOverride = '',
  thinkingLevelOverride = null,
  onSaveStateChange,
  onNotifySystem,
  onOpenAiLog,
}: TranslateTabProps) {
  const viewport = useViewportLayout()
  const isMobileMode = viewport.width < 768
  const [execChannel, setExecChannel] = useState<ExecutionChannel>(
    loadSavedTranslateChannel,
  )
  const [mobilePane, setMobilePane] = useState<'config' | 'chapters' | 'web'>(
    () => (loadSavedTranslateChannel() === 'web' ? 'web' : 'chapters'),
  )
  const [aiSourcesCfg, setAiSourcesCfg] = useState<AiSourcesConfig>(() =>
    getCached<AiSourcesConfig>('ai-sources') ?? {
      default_provider: 'gemini_api',
      gemini_max_output_tokens: 65536,
      agy_path: '',
      agy_reasoning: 'auto',
      agy_timeout_sec: 600,
      agy_retries: 2,
      web_ai_url: 'https://gemini.google.com/app',
      web_file_threshold_chars: 18000,
      web_file_attach_instruction:
        'Hãy đọc toàn bộ hướng dẫn và nguyên tác trong tệp prompt.md đính kèm, sau đó dịch đầy đủ sang tiếng Việt theo đúng yêu cầu trình bày ở cuối tệp.',
    },
  )
  const [providerOverride, setProviderOverride] = useState<ActiveAiProvider | null>(null)
  const activeAutoProvider: ActiveAiProvider =
    providerOverride ?? aiSourcesCfg.default_provider

  // Suggest Prompt from Sample Modal state (runs via BackgroundJobManager + per-series draft, never overwrites presets!)
  const [suggestModalOpen, setSuggestModalOpen] = useState(false)
  const [suggestGenreHint, setSuggestGenreHint] = useState('')
  const [suggestSampleText, setSuggestSampleText] = useState('')
  const [submittingSuggest, setSubmittingSuggest] = useState(false)
  const [suggestDraft, setSuggestDraft] = useState<PromptSuggestResponse | null>(
    () => loadPromptSuggestDraft(selectedSeries?.id ?? null),
  )
  const [savingDraftPreset, setSavingDraftPreset] = useState(false)
  const handledSuggestJobIdsRef = useRef<Set<string>>(new Set())

  const activeSuggestJob = useMemo(
    () =>
      runningJobs.find(
        (j) =>
          j.job_type === 'prompt_suggest' &&
          (j.series_id === (selectedSeries?.id ?? -1) ||
            j.volume_id === (selectedVolume?.id ?? -1)),
      ) ?? null,
    [runningJobs, selectedSeries?.id, selectedVolume?.id],
  )
  const suggestingPrompt = submittingSuggest || activeSuggestJob !== null

  useEffect(() => {
    setSuggestDraft(loadPromptSuggestDraft(selectedSeries?.id ?? null))
  }, [selectedSeries?.id])

  // Watch completed background prompt_suggest jobs -> hydrate per-series draft without overwriting presets
  useEffect(() => {
    if (!selectedSeries) return
    for (const job of recentJobs) {
      if (job.job_type !== 'prompt_suggest') continue
      if (
        job.series_id !== selectedSeries.id &&
        job.volume_id !== (selectedVolume?.id ?? -1)
      ) {
        continue
      }
      if (handledSuggestJobIdsRef.current.has(job.job_id)) continue
      if (job.status === 'completed' && job.result) {
        handledSuggestJobIdsRef.current.add(job.job_id)
        const r = job.result as Record<string, unknown>
        const parsed: PromptSuggestResponse = {
          suggested_name: String(r.suggested_name ?? 'Prompt gợi ý'),
          description: String(r.description ?? ''),
          role_prompt: String(r.role_prompt ?? ''),
          task_prompt: String(r.task_prompt ?? ''),
          style_prompt: String(r.style_prompt ?? ''),
          used_slot: String(r.used_slot ?? ''),
          sample_chapters_used: Array.isArray(r.sample_chapters_used)
            ? r.sample_chapters_used
                .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
                .map((x) => ({
                  chapter_index: Number(x.chapter_index ?? 0),
                  title: String(x.title ?? ''),
                  pure_chars: Number(x.pure_chars ?? 0),
                  reason: String(x.reason ?? ''),
                }))
            : [],
        }
        setSuggestDraft(parsed)
        savePromptSuggestDraft(selectedSeries.id, parsed)
      } else if (job.status === 'failed') {
        handledSuggestJobIdsRef.current.add(job.job_id)
        setErrorMsg(job.error || job.message || 'Gợi ý Prompt gặp lỗi.')
      }
    }
  }, [recentJobs, selectedSeries, selectedVolume?.id])

  useEffect(() => {
    const cached = getCached<AiSourcesConfig>('ai-sources')
    if (cached) {
      setAiSourcesCfg(cached)
      return
    }
    let active = true
    fetchAiSources()
      .then((res) => {
        setCached('ai-sources', res)
        if (active) setAiSourcesCfg(res)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem(TRANSLATE_SUBTAB_KEY, execChannel)
    } catch {
      // ignore
    }
  }, [execChannel])
  const initialStatusCached = selectedVolume
    ? getCached<TranslateStatusResponse>(`translate:${selectedVolume.id}`)
    : undefined
  const [statusData, setStatusData] = useState<TranslateStatusResponse | null>(
    () => initialStatusCached ?? null,
  )
  const [statusLoading, setStatusLoading] = useState(false)
  const statusAbortRef = useRef<AbortController | null>(null)
  const [conflictModal, setConflictModal] = useState<{
    onlyFailedOrBlocked: boolean
    conflictingJobs: BackgroundJobItem[]
  } | null>(null)

  const initialOpts = loadTranslateOptions(selectedSeries?.id ?? null)

  // Primary Controls
  const [startChapter, setStartChapter] = useState<number>(1)
  const [endChapter, setEndChapter] = useState<number>(1)
  const [startChInput, setStartChInput] = useState<string>('1')
  const [endChInput, setEndChInput] = useState<string>('1')
  const justFocusedStartRef = useRef<boolean>(false)
  const justFocusedEndRef = useRef<boolean>(false)
  const [mode, setMode] = useState<TranslationMode>(
    selectedSeries?.translation_mode ?? 'ln_vn',
  )

  // Collapsible Secondary Options & 3-Part Prompt Drawer
  const [optionsOpen, setOptionsOpen] = useState<boolean>(
    initialOpts.optionsOpen,
  )
  const [promptEditorOpen, setPromptEditorOpen] = useState<boolean>(false)
  const [presets, setPresets] = useState<PromptPreset[]>(
    () => getCached<PromptPreset[]>('presets:all') ?? [],
  )
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    initialOpts.selectedPresetId,
  )
  const [rolePrompt, setRolePrompt] = useState<string>(
    selectedSeries?.role_prompt ?? '',
  )
  const [taskPrompt, setTaskPrompt] = useState<string>(
    selectedSeries?.task_prompt ?? '',
  )
  const [stylePrompt, setStylePrompt] = useState<string>(
    selectedSeries?.style_prompt ?? '',
  )
  const [savingSeriesPrompt, setSavingSeriesPrompt] = useState<boolean>(false)
  const [saveAsPresetOpen, setSaveAsPresetOpen] = useState<boolean>(false)
  const [newPresetName, setNewPresetName] = useState<string>('')
  const [savingNewPreset, setSavingNewPreset] = useState<boolean>(false)

  // Fine-tuning controls inside secondary options
  const [temperature, setTemperature] = useState<number>(
    initialOpts.temperature,
  )
  const [temperatureInput, setTemperatureInput] = useState<string>(() =>
    initialOpts.temperature.toFixed(2),
  )
  const [onlyUncompleted, setOnlyUncompleted] = useState<boolean>(
    initialOpts.onlyUncompleted,
  )
  const [preMask, setPreMask] = useState<boolean>(initialOpts.preMask)
  const [matureMode, setMatureMode] = useState<boolean>(initialOpts.matureMode)
  const [masksDrawerOpen, setMasksDrawerOpen] = useState<boolean>(false)
  const [hybridCfg, setHybridCfg] = useState<HybridConfig>(
    selectedSeries?.hybrid_config ?? {
      use_glossary: true,
      use_characters: true,
      use_relationships: true,
      use_subarc: false,
      rolling_context_lines: 5,
    },
  )

  // Web Translation state (with temporary Web Split A/B + drift reminder + gentle 10-ch new-chat tip)
  const [webChapterId, setWebChapterId] = useState<number | null>(null)
  const [webPrompt, setWebPrompt] = useState<WebPromptResponse | null>(null)
  const [webPromptLoading, setWebPromptLoading] = useState(false)
  const [webPasteText, setWebPasteText] = useState('')
  const [webSplitEnabled, setWebSplitEnabled] = useState(false)
  const [webSplitPart, setWebSplitPart] = useState<'A' | 'B'>('A')
  const [webPastePartA, setWebPastePartA] = useState('')
  const [webPastePartB, setWebPastePartB] = useState('')
  const [webDriftReminder, setWebDriftReminder] = useState<boolean>(() =>
    Boolean(selectedSeries?.hybrid_config?.web_drift_reminder),
  )
  const [webSessionSavedCount, setWebSessionSavedCount] = useState(0)
  const [webNewChatHintDismissed, setWebNewChatHintDismissed] = useState(false)
  const [webUpdateTitle, setWebUpdateTitle] = useState(true)
  const [webSaving, setWebSaving] = useState(false)
  const [webPreviewOpen, setWebPreviewOpen] = useState(false)

  // Unified Escape key handler for TranslateTab floating modals
  useEffect(() => {
    if (!promptEditorOpen && !optionsOpen && !webPreviewOpen && !suggestModalOpen) {
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (suggestModalOpen) {
        setSuggestModalOpen(false)
      } else if (webPreviewOpen) {
        setWebPreviewOpen(false)
      } else if (optionsOpen) {
        setOptionsOpen(false)
      } else if (promptEditorOpen && !savingSeriesPrompt && !savingNewPreset) {
        setPromptEditorOpen(false)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [
    promptEditorOpen,
    optionsOpen,
    webPreviewOpen,
    suggestModalOpen,
    savingSeriesPrompt,
    savingNewPreset,
  ])
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const webPromptSeqRef = useRef(0)

  // Modals & per-row state
  const [debugChapter, setDebugChapter] = useState<TranslateChapterRow | null>(
    null,
  )
  const [maskChapter, setMaskChapter] = useState<TranslateChapterRow | null>(
    null,
  )
  const [retranslatingId, setRetranslatingId] = useState<number | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const loadSeqRef = useRef(0)
  const hydratedSeriesIdRef = useRef<number | null>(selectedSeries?.id ?? null)
  const prevJobStateRef = useRef<string>('idle')

  const notify = (msg: string) => {
    onNotifySystem?.({
      level: 'success',
      title: 'Dịch thuật',
      message: msg,
    })
  }

  useEffect(() => {
    const cached = getCached<PromptPreset[]>('presets:all')
    if (cached) {
      setPresets(cached)
    }
    fetchPresets()
      .then((list) => {
        setCached('presets:all', list)
        setPresets((prev) => (isDataEqual(prev, list) ? prev : list))
      })
      .catch(() => {})
  }, [])

  // Restore per-series persisted options when switching series
  useEffect(() => {
    if (!selectedSeries) {
      hydratedSeriesIdRef.current = null
      return
    }
    const opts = loadTranslateOptions(selectedSeries.id)
    hydratedSeriesIdRef.current = null
    setOptionsOpen(opts.optionsOpen)
    setOnlyUncompleted(opts.onlyUncompleted)
    setPreMask(opts.preMask)
    setMatureMode(opts.matureMode)
    setTemperature(opts.temperature)
    setTemperatureInput(opts.temperature.toFixed(2))
    setSelectedPresetId(opts.selectedPresetId)
    hydratedSeriesIdRef.current = selectedSeries.id
  }, [selectedSeries?.id])

  // Sync 3-part prompt, mode & hybrid_config whenever selectedSeries data updates (same id or switch)
  useEffect(() => {
    if (!selectedSeries) return
    setMode(selectedSeries.translation_mode)
    setHybridCfg({ ...selectedSeries.hybrid_config })
    setWebDriftReminder(Boolean(selectedSeries.hybrid_config?.web_drift_reminder))
    setRolePrompt(selectedSeries.role_prompt ?? '')
    setTaskPrompt(selectedSeries.task_prompt ?? '')
    setStylePrompt(selectedSeries.style_prompt ?? '')
  }, [
    selectedSeries?.id,
    selectedSeries?.translation_mode,
    selectedSeries?.role_prompt,
    selectedSeries?.task_prompt,
    selectedSeries?.style_prompt,
    selectedSeries?.hybrid_config,
  ])

  // Auto-match active preset if selectedPresetId is unset and series prompt matches a saved preset
  useEffect(() => {
    if (!selectedSeries || presets.length === 0 || selectedPresetId) return
    const sr = (selectedSeries.role_prompt ?? '').trim()
    const st = (selectedSeries.task_prompt ?? '').trim()
    const ss = (selectedSeries.style_prompt ?? '').trim()
    if (!sr && !st && !ss) return
    const matched = presets.find(
      (p) =>
        (p.role_prompt || '').trim() === sr &&
        (p.task_prompt || '').trim() === st &&
        (p.style_prompt || p.content || '').trim() === ss,
    )
    if (matched) {
      setSelectedPresetId(String(matched.id))
    }
  }, [
    presets,
    selectedPresetId,
    selectedSeries?.id,
    selectedSeries?.role_prompt,
    selectedSeries?.task_prompt,
    selectedSeries?.style_prompt,
  ])

  // Persist per-series UI options to localStorage
  useEffect(() => {
    if (!selectedSeries || hydratedSeriesIdRef.current !== selectedSeries.id) {
      return
    }
    saveTranslateOptions(selectedSeries.id, {
      optionsOpen,
      onlyUncompleted,
      preMask,
      matureMode,
      temperature,
      selectedPresetId,
    })
  }, [
    selectedSeries?.id,
    optionsOpen,
    onlyUncompleted,
    preMask,
    matureMode,
    temperature,
    selectedPresetId,
  ])

  const volumeId = selectedVolume?.id ?? null

  const applyRange = useCallback(
    (nextStart: number, nextEnd: number, persist = true) => {
      setStartChapter(nextStart)
      setEndChapter(nextEnd)
      setStartChInput(String(nextStart))
      setEndChInput(String(nextEnd))
      if (persist && volumeId) {
        saveChapterRange(volumeId, nextStart, nextEnd)
      }
    },
    [volumeId],
  )

  const loadStatus = useCallback(
    async (rangeMode: 'init' | 'keep' | 'after_run' = 'keep') => {
      statusAbortRef.current?.abort()
      const seq = ++loadSeqRef.current
      if (!volumeId) {
        setStatusData(null)
        prevJobStateRef.current = 'idle'
        setStartChapter(1)
        setEndChapter(1)
        setStartChInput('1')
        setEndChInput('1')
        setWebChapterId(null)
        return
      }
      const cacheKey = `translate:${volumeId}`
      const cached = getCached<TranslateStatusResponse>(cacheKey)
      if (cached && rangeMode === 'init') {
        setStatusData((prev) => (isDataEqual(prev, cached) ? prev : cached))
        prevJobStateRef.current = cached.job_state
      }
      const ctrl = new AbortController()
      statusAbortRef.current = ctrl
      setStatusLoading(true)
      try {
        const data = await fetchTranslateStatus(volumeId, {
          signal: ctrl.signal,
        })
        if (seq !== loadSeqRef.current || ctrl.signal.aborted) return
        setCached(cacheKey, data)
        setStatusData((prev) => (isDataEqual(prev, data) ? prev : data))
        prevJobStateRef.current = data.job_state
        if (data.chapters.length > 0) {
          const minIdx = data.chapters[0].chapter_index
          const maxIdx = data.chapters[data.chapters.length - 1].chapter_index
          if (rangeMode === 'init') {
            const saved = loadSavedChapterRange(volumeId)
            if (saved) {
              const s = Math.max(minIdx, Math.min(maxIdx, saved.start))
              const e = Math.max(s, Math.min(maxIdx, saved.end))
              applyRange(s, e, true)
            } else {
              applyRange(minIdx, maxIdx, true)
            }
          } else if (rangeMode === 'after_run') {
            const firstUncompleted = data.chapters.find(
              (c) => c.status !== 'completed',
            )
            const nextStart = firstUncompleted
              ? firstUncompleted.chapter_index
              : minIdx
            applyRange(nextStart, maxIdx, true)
          } else {
            setStartChapter((prevS) => {
              const clampedS =
                prevS < minIdx || prevS > maxIdx ? minIdx : prevS
              setStartChInput(String(clampedS))
              setEndChapter((prevE) => {
                const clampedE =
                  prevE < clampedS || prevE > maxIdx ? maxIdx : prevE
                setEndChInput(String(clampedE))
                saveChapterRange(volumeId, clampedS, clampedE)
                return clampedE
              })
              return clampedS
            })
          }
          setWebChapterId((curr) => {
            if (curr && data.chapters.some((c) => c.id === curr)) return curr
            const firstPending = data.chapters.find(
              (c) => c.status !== 'completed',
            )
            return (firstPending ?? data.chapters[0]).id
          })
        } else {
          applyRange(1, 1, false)
          setWebChapterId(null)
        }
      } catch (err) {
        if (isRequestCanceled(err) || seq !== loadSeqRef.current) return
        setErrorMsg(extractErrorMessage(err))
      } finally {
        if (seq === loadSeqRef.current && !ctrl.signal.aborted) {
          setStatusLoading(false)
        }
      }
    },
    [volumeId, applyRange],
  )

  useEffect(() => {
    const cached = volumeId
      ? getCached<TranslateStatusResponse>(`translate:${volumeId}`)
      : undefined
    if (cached) {
      setStatusData(cached)
      prevJobStateRef.current = cached.job_state
    } else if (!volumeId) {
      setStatusData(null)
      prevJobStateRef.current = 'idle'
    }
    setDebugChapter(null)
    setMaskChapter(null)
    setWebChapterId(null)
    setWebPrompt(null)
    setWebPasteText('')
    setWebSplitEnabled(false)
    setWebSplitPart('A')
    setWebPastePartA('')
    setWebPastePartB('')
    setWebNewChatHintDismissed(false)
    setErrorMsg(null)
    void loadStatus('init')
  }, [volumeId, loadStatus])

  // Real-time SSE subscription keyed by volumeId (updates live chapter progress & state)
  useEffect(() => {
    if (!volumeId) return
    let active = true
    const es = new EventSource(getTranslateEventsUrl(volumeId))

    es.onmessage = (evt) => {
      if (!active) return
      try {
        const payload = JSON.parse(evt.data) as TranslateLogEvent
        if (payload.type === 'chapter_update') {
          setStatusData((prev) => {
            if (!prev || prev.volume_id !== volumeId) return prev
            const updatedChapters = prev.chapters.map((ch) =>
              ch.id === payload.chapter_id
                ? {
                    ...ch,
                    status: payload.status ?? ch.status,
                    char_ratio: payload.char_ratio ?? ch.char_ratio,
                    used_slot: payload.used_slot ?? ch.used_slot,
                    error_message: payload.error_message ?? null,
                  }
                : ch,
            )
            return {
              ...prev,
              done_in_run: payload.done_in_run ?? prev.done_in_run,
              total_targets: payload.total_targets ?? prev.total_targets,
              chapters: updatedChapters,
              counts: {
                total: updatedChapters.length,
                pending: updatedChapters.filter(
                  (c) => c.status === 'pending' || c.status === 'summarized',
                ).length,
                translating: updatedChapters.filter(
                  (c) => c.status === 'translating',
                ).length,
                completed: updatedChapters.filter(
                  (c) => c.status === 'completed',
                ).length,
                blocked: updatedChapters.filter((c) => c.status === 'blocked')
                  .length,
                failed: updatedChapters.filter((c) => c.status === 'failed')
                  .length,
              },
            }
          })
        } else if (payload.type === 'job_status') {
          const prevState = prevJobStateRef.current
          const nextState = payload.state ?? prevState
          prevJobStateRef.current = nextState
          setStatusData((prev) =>
            prev && prev.volume_id === volumeId
              ? {
                  ...prev,
                  job_state: nextState,
                  done_in_run: payload.done_in_run ?? prev.done_in_run,
                  total_targets: payload.total_targets ?? prev.total_targets,
                }
              : prev,
          )
          // Ignore initial SSE snapshot on subscribe (prevents race resetting range to 1-1);
          // only auto-advance range when an active job actually finishes/stops.
          if (
            !payload.is_initial &&
            (prevState === 'running' ||
              prevState === 'stopping' ||
              prevState === 'paused') &&
            (nextState === 'completed' || nextState === 'stopped')
          ) {
            void loadStatus('after_run')
          }
        }
      } catch {
        // ignore keepalive
      }
    }

    return () => {
      active = false
      es.close()
    }
  }, [volumeId, loadStatus])

  const loadWebPromptPackage = useCallback(
    async (targetChapterId: number | null) => {
      const seq = ++webPromptSeqRef.current
      if (!targetChapterId) {
        setWebPrompt(null)
        return
      }
      setWebPromptLoading(true)
      setErrorMsg(null)
      try {
        const composedOverride =
          mode === 'ln_vn'
            ? ''
            : composeStructuredPromptLocal(rolePrompt, taskPrompt, stylePrompt)
        const res = await buildChapterWebPrompt(targetChapterId, {
          mode,
          hybrid_config: hybridCfg,
          system_prompt_override: composedOverride || null,
          pre_mask: preMask,
          mature_mode: matureMode,
          split_part: webSplitEnabled ? webSplitPart : null,
          include_drift_reminder:
            (mode === 'hybrid' || mode === 'freeform') && webDriftReminder,
        })
        if (seq !== webPromptSeqRef.current) return
        setWebPrompt(res)
      } catch (err) {
        if (seq !== webPromptSeqRef.current) return
        setErrorMsg(extractErrorMessage(err))
      } finally {
        if (seq === webPromptSeqRef.current) {
          setWebPromptLoading(false)
        }
      }
    },
    [
      mode,
      hybridCfg,
      rolePrompt,
      taskPrompt,
      stylePrompt,
      preMask,
      matureMode,
      webSplitEnabled,
      webSplitPart,
      webDriftReminder,
    ],
  )

  useEffect(() => {
    if (execChannel !== 'web') return
    if (!webChapterId) {
      setWebPrompt(null)
      return
    }
    void loadWebPromptPackage(webChapterId)
  }, [execChannel, webChapterId, loadWebPromptPackage])

  // ---------- 3-Part Prompt Handlers ----------

  const handleApplyPreset = (presetIdStr: string) => {
    setSelectedPresetId(presetIdStr)
    const found = presets.find((p) => String(p.id) === presetIdStr)
    if (!found) return
    setRolePrompt(found.role_prompt || '')
    setTaskPrompt(found.task_prompt || '')
    setStylePrompt(found.style_prompt || found.content || '')
    setMode(found.mode)
    notify(`Đã nạp Prompt mẫu “${found.name}” vào 3 ô Vai trò · Nhiệm vụ · Văn phong.`)
  }

  const handleSavePromptToSeries = async () => {
    if (!selectedSeries) return
    setSavingSeriesPrompt(true)
    setErrorMsg(null)
    try {
      const updated = await updateSeries(selectedSeries.id, {
        translation_mode: mode,
        role_prompt: rolePrompt,
        task_prompt: taskPrompt,
        style_prompt: stylePrompt,
        hybrid_config: hybridCfg,
      })
      onSeriesUpdated?.(updated)

      const presetMatch = selectedPresetId
        ? presets.find((p) => String(p.id) === selectedPresetId)
        : undefined
      if (presetMatch) {
        const composed = composeStructuredPromptLocal(
          rolePrompt,
          taskPrompt,
          stylePrompt,
        )
        const updatedPreset = await updatePreset(presetMatch.id, {
          mode,
          role_prompt: rolePrompt,
          task_prompt: taskPrompt,
          style_prompt: stylePrompt,
          content: composed,
        })
        setPresets((prev) =>
          prev.map((p) => (p.id === updatedPreset.id ? updatedPreset : p)),
        )
        notify(
          `Đã lưu Prompt cho “${updated.title}” và cập nhật mẫu “${updatedPreset.name}”.`,
        )
      } else {
        notify(`Đã lưu Prompt và chế độ dịch cho “${updated.title}”.`)
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingSeriesPrompt(false)
    }
  }

  const hybridSaveTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (hybridSaveTimerRef.current) {
        window.clearTimeout(hybridSaveTimerRef.current)
      }
    }
  }, [])

  const updateHybridConfig = useCallback(
    async (nextCfg: HybridConfig, debounceMs = 0) => {
      setHybridCfg(nextCfg)
      if (!selectedSeries) return
      const targetSeriesId = selectedSeries.id
      const persist = async () => {
        try {
          const updated = await updateSeries(targetSeriesId, {
            hybrid_config: nextCfg,
          })
          onSeriesUpdated?.(updated)
        } catch (err) {
          setErrorMsg(extractErrorMessage(err))
        }
      }
      if (hybridSaveTimerRef.current) {
        window.clearTimeout(hybridSaveTimerRef.current)
        hybridSaveTimerRef.current = null
      }
      if (debounceMs > 0) {
        hybridSaveTimerRef.current = window.setTimeout(() => {
          void persist()
        }, debounceMs)
      } else {
        await persist()
      }
    },
    [selectedSeries, onSeriesUpdated],
  )

  const handleSaveAsNewPreset = async () => {
    if (!selectedSeries) return
    const trimmedName = newPresetName.trim()
    if (!trimmedName) return
    const composed = composeStructuredPromptLocal(
      rolePrompt,
      taskPrompt,
      stylePrompt,
    )
    if (!composed) {
      setErrorMsg('Hãy nhập ít nhất một phần trong Vai trò, Nhiệm vụ hoặc Văn phong.')
      return
    }
    setSavingNewPreset(true)
    setErrorMsg(null)
    try {
      const created = await createPreset({
        name: trimmedName,
        source_lang: selectedSeries.source_lang,
        mode,
        role_prompt: rolePrompt,
        task_prompt: taskPrompt,
        style_prompt: stylePrompt,
        content: composed,
      })
      setPresets((prev) => [...prev, created])
      setSelectedPresetId(String(created.id))
      setNewPresetName('')
      setSaveAsPresetOpen(false)
      notify(`Đã lưu Prompt mẫu mới “${created.name}”.`)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingNewPreset(false)
    }
  }

  // ---------- Action Handlers ----------

  const findContextConflicts = (): BackgroundJobItem[] => {
    if (!selectedSeries || !selectedVolume) return []
    return runningJobs.filter((j) => {
      if (j.status !== 'running') return false
      if (
        (j.job_type === 'continuity_map' || j.job_type === 'continuity_reduce') &&
        j.volume_id === selectedVolume.id
      ) {
        return true
      }
      if (
        (j.job_type === 'glossary_translate' ||
          j.job_type === 'glossary_translate_selected' ||
          j.job_type === 'glossary_fix_han_viet') &&
        j.series_id === selectedSeries.id &&
        (j.volume_id === null || j.volume_id === selectedVolume.id)
      ) {
        return true
      }
      return false
    })
  }

  const getChapterBounds = () => {
    const list = statusData?.chapters ?? []
    if (list.length === 0) return { minIdx: 1, maxIdx: 1 }
    return {
      minIdx: list[0].chapter_index,
      maxIdx: list[list.length - 1].chapter_index,
    }
  }

  const commitStartChapter = (raw: string): { start: number; end: number } => {
    const { minIdx, maxIdx } = getChapterBounds()
    const parsed = Number.parseInt(raw.trim(), 10)
    const clampedStart = Number.isFinite(parsed)
      ? Math.max(minIdx, Math.min(maxIdx, parsed))
      : startChapter
    const nextEnd = Math.max(clampedStart, Math.min(maxIdx, endChapter))
    applyRange(clampedStart, nextEnd, true)
    return { start: clampedStart, end: nextEnd }
  }

  const commitEndChapter = (raw: string): { start: number; end: number } => {
    const { minIdx, maxIdx } = getChapterBounds()
    const parsed = Number.parseInt(raw.trim(), 10)
    const clampedEnd = Number.isFinite(parsed)
      ? Math.max(minIdx, Math.min(maxIdx, parsed))
      : endChapter
    const nextStart = Math.min(clampedEnd, Math.max(minIdx, startChapter))
    applyRange(nextStart, clampedEnd, true)
    return { start: nextStart, end: clampedEnd }
  }

  const executeStart = async (onlyFailedOrBlocked = false) => {
    if (!selectedVolume) return
    setErrorMsg(null)
    // Commit any pending draft range inputs before launching
    const { minIdx, maxIdx } = getChapterBounds()
    const parsedS = Number.parseInt(startChInput.trim(), 10)
    const parsedE = Number.parseInt(endChInput.trim(), 10)
    const safeStart = Math.max(
      minIdx,
      Math.min(maxIdx, Number.isFinite(parsedS) ? parsedS : startChapter),
    )
    const safeEnd = Math.max(
      safeStart,
      Math.min(maxIdx, Number.isFinite(parsedE) ? parsedE : endChapter),
    )
    if (!onlyFailedOrBlocked) {
      applyRange(safeStart, safeEnd, true)
    }

    const isDirtyNow =
      mode === 'ln_vn' || !selectedSeries
        ? false
        : rolePrompt !== (selectedSeries.role_prompt ?? '') ||
          taskPrompt !== (selectedSeries.task_prompt ?? '') ||
          stylePrompt !== (selectedSeries.style_prompt ?? '')
    const composedOverride = isDirtyNow
      ? composeStructuredPromptLocal(rolePrompt, taskPrompt, stylePrompt) || null
      : null

    try {
      const res = await startTranslationJob(selectedVolume.id, {
        start_chapter: onlyFailedOrBlocked ? null : safeStart,
        end_chapter: onlyFailedOrBlocked ? null : safeEnd,
        mode,
        temperature,
        hybrid_config: hybridCfg,
        system_prompt_override: composedOverride,
        pre_mask: preMask,
        mature_mode: matureMode,
        model_override: modelOverride || null,
        thinking_level: thinkingLevelOverride || null,
        provider_override: activeAutoProvider,
        only_uncompleted: onlyUncompleted,
        only_failed_or_blocked: onlyFailedOrBlocked,
      })
      setStatusData(res)
      prevJobStateRef.current = res.job_state
      void onRefreshJobs?.()
      notify(
        onlyFailedOrBlocked
          ? `Đã khởi chạy dịch lại ${res.total_targets} chương lỗi hoặc bị chặn.`
          : `Đã bắt đầu dịch ${res.total_targets} chương (chế độ ${MODE_META[mode].label}).`,
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleStart = async (onlyFailedOrBlocked = false) => {
    if (!selectedVolume) return
    const conflicts = findContextConflicts()
    if (conflicts.length > 0) {
      setConflictModal({ onlyFailedOrBlocked, conflictingJobs: conflicts })
      return
    }
    await executeStart(onlyFailedOrBlocked)
  }

  const handlePause = async () => {
    if (!selectedVolume) return
    try {
      setStatusData(await pauseTranslationJob(selectedVolume.id))
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleResume = async () => {
    if (!selectedVolume) return
    try {
      setStatusData(await resumeTranslationJob(selectedVolume.id))
      void onRefreshJobs?.()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleStop = async (force = false) => {
    if (!selectedVolume) return
    setErrorMsg(null)
    try {
      const res = await stopTranslationJob(selectedVolume.id, force)
      setStatusData(res)
      void onRefreshJobs?.()
      notify(
        force
          ? 'Đã gửi lệnh Dừng ngay — hủy tiến trình hiện tại lập tức.'
          : 'Đã gửi lệnh Dừng sau chương này — sẽ hoàn tất và lưu chương hiện tại rồi dừng.',
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleRetranslateOne = async (ch: TranslateChapterRow) => {
    if (!selectedVolume) return
    setRetranslatingId(ch.id)
    setErrorMsg(null)
    const isDirtyNow =
      mode === 'ln_vn' || !selectedSeries
        ? false
        : rolePrompt !== (selectedSeries.role_prompt ?? '') ||
          taskPrompt !== (selectedSeries.task_prompt ?? '') ||
          stylePrompt !== (selectedSeries.style_prompt ?? '')
    const composedOverride = isDirtyNow
      ? composeStructuredPromptLocal(rolePrompt, taskPrompt, stylePrompt) || null
      : null
    try {
      const res = await startTranslationJob(selectedVolume.id, {
        chapter_ids: [ch.id],
        only_uncompleted: false,
        mode,
        temperature,
        hybrid_config: hybridCfg,
        system_prompt_override: composedOverride,
        pre_mask: preMask,
        mature_mode: matureMode,
        model_override: modelOverride || null,
        thinking_level: thinkingLevelOverride || null,
        provider_override: activeAutoProvider,
      })
      setStatusData(res)
      void onRefreshJobs?.()
      notify(
        `Đã khởi chạy dịch lại Chương ${ch.chapter_index} (theo dõi tiến trình tại Nhật ký AI).`,
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setRetranslatingId(null)
    }
  }

  const handleDownloadPromptMd = () => {
    if (!webPrompt) return
    const blob = new Blob([webPrompt.combined_prompt], {
      type: 'text/markdown;charset=utf-8',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `chuong_${webPrompt.chapter_index}_prompt.md`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    setCopiedKey('download_md')
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === 'download_md' ? null : curr))
    }, 1500)
    onNotifySystem?.({
      level: 'success',
      title: 'Đã tải tệp Prompt',
      message: `Đã tải tệp chuong_${webPrompt.chapter_index}_prompt.md về máy.`,
    })
  }

  const handleRunSuggestPrompt = async () => {
    if (!selectedVolume && !suggestSampleText.trim()) return
    setSubmittingSuggest(true)
    setErrorMsg(null)
    try {
      await suggestPromptFromSampleBackgroundApi({
        volume_id: suggestSampleText.trim() ? null : selectedVolume?.id ?? null,
        sample_text: suggestSampleText.trim() || null,
        source_lang: selectedSeries?.source_lang ?? 'ja',
        genre_hint: suggestGenreHint.trim(),
        model_override: modelOverride || null,
        thinking_level: thinkingLevelOverride || null,
        provider_override: activeAutoProvider,
      })
      void onRefreshJobs?.()
      onNotifySystem?.({
        level: 'info',
        title: 'Đang phân tích chương mẫu',
        message:
          'Tiến trình gợi ý Prompt đang chạy nền — bạn có thể xem chi tiết trong Nhật ký AI.',
      })
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSubmittingSuggest(false)
    }
  }

  const handleApplySuggestDraftToSeries = () => {
    if (!suggestDraft) return
    setRolePrompt(suggestDraft.role_prompt)
    setTaskPrompt(suggestDraft.task_prompt)
    setStylePrompt(suggestDraft.style_prompt)
    // Clear selectedPresetId so saving NEVER overwrites an existing preset!
    setSelectedPresetId('')
    if (suggestDraft.suggested_name) {
      setNewPresetName(suggestDraft.suggested_name)
    }
    setSuggestModalOpen(false)
    setOptionsOpen(false)
    setPromptEditorOpen(true)
    notify(
      `Đã điền gợi ý “${suggestDraft.suggested_name}” vào bản nháp bộ truyện (không ghi đè Prompt mẫu cũ).`,
    )
  }

  const handleSaveSuggestDraftAsNewPreset = async () => {
    if (!selectedSeries || !suggestDraft) return
    const name = (suggestDraft.suggested_name || '').trim() || `Prompt ${selectedSeries.title}`
    const composed = composeStructuredPromptLocal(
      suggestDraft.role_prompt,
      suggestDraft.task_prompt,
      suggestDraft.style_prompt,
    )
    if (!composed) return
    setSavingDraftPreset(true)
    setErrorMsg(null)
    try {
      const created = await createPreset({
        name,
        source_lang: selectedSeries.source_lang,
        mode: mode === 'ln_vn' ? 'hybrid' : mode,
        role_prompt: suggestDraft.role_prompt,
        task_prompt: suggestDraft.task_prompt,
        style_prompt: suggestDraft.style_prompt,
        content: composed,
      })
      setPresets((prev) => [...prev, created])
      setRolePrompt(suggestDraft.role_prompt)
      setTaskPrompt(suggestDraft.task_prompt)
      setStylePrompt(suggestDraft.style_prompt)
      setSelectedPresetId(String(created.id))
      setSuggestModalOpen(false)
      notify(`Đã lưu thành Prompt mẫu mới “${created.name}”.`)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingDraftPreset(false)
    }
  }

  const copyTextToClipboard = async (
    text: string,
    key: string,
    label: string,
  ) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      onNotifySystem?.({
        level: 'success',
        title: 'Đã sao chép vào bộ nhớ tạm',
        message: `Đã sao chép ${label} (${text.length.toLocaleString('vi-VN')} ký tự).`,
      })
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr))
      }, 1500)
    } catch {
      setErrorMsg(
        'Trình duyệt không cho phép truy cập bộ nhớ tạm tự động. Bạn có thể mở “Xem gói Prompt” để sao chép thủ công.',
      )
    }
  }

  const handleSaveWebResult = async (advanceNext: boolean) => {
    const combinedOutput = webSplitEnabled
      ? [webPastePartA.trim(), webPastePartB.trim()].filter(Boolean).join('\n\n')
      : webPasteText
    if (!webChapterId || !combinedOutput.trim()) return
    setWebSaving(true)
    setErrorMsg(null)
    try {
      const res = await importChapterWebTranslation(webChapterId, {
        translated_text: combinedOutput,
        protected_images: webPrompt?.protected_images ?? null,
        update_title: webUpdateTitle,
      })
      const notes: string[] = [
        `tỷ lệ ${res.char_ratio.toFixed(2)}`,
        `${res.translated_chars.toLocaleString('vi-VN')} ký tự`,
      ]
      if (webSplitEnabled) notes.push('đã ghép Phần A + Phần B')
      if (res.marker_parsed) notes.push('đã tách gọn phần nội dung')
      if (res.title_updated && res.extracted_title) {
        notes.push(`đã cập nhật tiêu đề “${res.extracted_title}”`)
      }
      if (res.restored_images_count > 0) {
        notes.push(`khôi phục ${res.restored_images_count} ảnh`)
      }
      notify(`Đã lưu Chương ${res.chapter_index} (${notes.join(' · ')}).`)
      setWebPasteText('')
      setWebPastePartA('')
      setWebPastePartB('')
      setWebSplitPart('A')
      setWebSessionSavedCount((c) => {
        const next = c + 1
        if (next % 10 === 0) setWebNewChatHintDismissed(false)
        return next
      })
      await loadStatus('keep')
      if (advanceNext && statusData) {
        const list = statusData.chapters
        const curPos = list.findIndex((c) => c.id === webChapterId)
        if (curPos >= 0 && curPos + 1 < list.length) {
          setWebChapterId(list[curPos + 1].id)
        }
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setWebSaving(false)
    }
  }

  const showNonJaLnVnWarning = Boolean(
    selectedSeries &&
      mode === 'ln_vn' &&
      (selectedSeries.source_lang === 'zh' ||
        selectedSeries.source_lang === 'ko' ||
        selectedSeries.source_lang === 'en'),
  )
  const promptDirty = Boolean(
    selectedSeries &&
      (rolePrompt !== (selectedSeries.role_prompt ?? '') ||
        taskPrompt !== (selectedSeries.task_prompt ?? '') ||
        stylePrompt !== (selectedSeries.style_prompt ?? '') ||
        mode !== selectedSeries.translation_mode),
  )

  // Push ZH/KO Chuẩn xuất bản recommendation to centralized Notification Center (placed BEFORE early return!)
  useEffect(() => {
    if (!showNonJaLnVnWarning || !selectedSeries || !onNotifySystem) return
    const langLabel =
      selectedSeries.source_lang === 'zh'
        ? 'Tiếng Trung'
        : selectedSeries.source_lang === 'ko'
          ? 'Tiếng Hàn'
          : 'Tiếng Anh'
    onNotifySystem({
      dedupeKey: `ln-vn-non-ja:${selectedSeries.id}`,
      level: 'warning',
      title: `Gợi ý chế độ dịch cho truyện ${langLabel}`,
      message: `Truyện gốc ${langLabel} nên dùng chế độ “Tùy chọn linh hoạt” thay cho “Chuẩn xuất bản” (tối ưu cho Light Novel Nhật).`,
      actionLabel: 'Chuyển sang Tùy chọn linh hoạt',
      onAction: () => setMode('hybrid'),
    })
  }, [
    showNonJaLnVnWarning,
    selectedSeries,
    onNotifySystem,
  ])

  // Sync Prompt dirty/saving status to Global Save Indicator in TopHeader (placed BEFORE early return!)
  const savePromptRef = useRef<() => void>(() => {})
  savePromptRef.current = () => {
    void handleSavePromptToSeries()
  }
  useEffect(() => {
    if (!onSaveStateChange || !selectedSeries || !selectedVolume) return
    if (savingSeriesPrompt) {
      onSaveStateChange({ status: 'saving', label: 'Đang lưu prompt...' })
    } else if (promptDirty) {
      onSaveStateChange({
        status: 'dirty',
        label: 'Prompt chưa lưu · Lưu ngay',
        onSaveNow: () => savePromptRef.current(),
      })
    } else {
      onSaveStateChange({ status: 'saved', label: 'Đã lưu' })
    }
  }, [
    promptDirty,
    savingSeriesPrompt,
    selectedSeries,
    selectedVolume,
    onSaveStateChange,
  ])

  if (!selectedSeries || !selectedVolume) {
    return (
      <div className="max-w-3xl mx-auto py-12 px-6">
        <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center space-y-3">
          <Languages className="w-8 h-8 mx-auto text-indigo-500" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
            Chọn Bộ truyện và Tập để bắt đầu dịch
          </h2>
          <p className="text-sm text-slate-500 dark:text-zinc-400">
            Hãy tạo bộ truyện, thêm tập và nhập sách tại mục Quản lý truyện
            trước khi chạy dịch.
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

  const jobState = statusData?.job_state ?? 'idle'
  const isRunning = jobState === 'running' || jobState === 'stopping'
  const isStopping = jobState === 'stopping'
  const isPaused = jobState === 'paused'
  const chapters = statusData?.chapters ?? []
  const failedOrBlockedCount =
    (statusData?.counts.blocked ?? 0) + (statusData?.counts.failed ?? 0)
  const activeWebChapter =
    chapters.find((c) => c.id === webChapterId) ?? null
  const activeWebIndex = chapters.findIndex((c) => c.id === webChapterId)
  const activePresetObj = presets.find((p) => String(p.id) === selectedPresetId)

  const activeMobilePane: 'config' | 'chapters' | 'web' =
    execChannel === 'web' ? 'web' : mobilePane === 'web' ? 'chapters' : mobilePane

  return (
    <div
      className={
        viewport.unlockViewportHeight
          ? 'min-h-full flex flex-col p-3 gap-2.5'
          : 'h-full min-h-0 flex flex-col overflow-hidden p-4 gap-3'
      }
    >
      {/* Mobile (<768px) 3-Tab Switcher: Cấu hình | Danh sách chương | Dịch qua Web */}
      {isMobileMode && (
        <div
          data-translate-mobile-tabs="1"
          className="shrink-0 grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-xs font-semibold"
        >
          <button
            type="button"
            onClick={() => {
              setExecChannel('api')
              setMobilePane('config')
            }}
            className={`!min-h-[36px] px-2 py-1.5 rounded-lg transition-colors cursor-pointer truncate ${
              activeMobilePane === 'config'
                ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                : 'text-slate-600 dark:text-zinc-400'
            }`}
          >
            Cấu hình
          </button>
          <button
            type="button"
            onClick={() => {
              setExecChannel('api')
              setMobilePane('chapters')
            }}
            className={`!min-h-[36px] px-2 py-1.5 rounded-lg transition-colors cursor-pointer truncate ${
              activeMobilePane === 'chapters'
                ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                : 'text-slate-600 dark:text-zinc-400'
            }`}
          >
            Chương ({chapters.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setExecChannel('web')
              setMobilePane('web')
            }}
            className={`!min-h-[36px] px-2 py-1.5 rounded-lg transition-colors cursor-pointer truncate ${
              activeMobilePane === 'web'
                ? 'bg-white dark:bg-zinc-800 text-emerald-700 dark:text-emerald-300 shadow-xs'
                : 'text-slate-600 dark:text-zinc-400'
            }`}
          >
            Dịch qua Web
          </button>
        </div>
      )}

      {/* Banners */}
      {errorMsg && (
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="!min-h-0 p-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Compact Primary Control Bar (Hidden on mobile when viewing Chapters/Web tab so those get full height) */}
      {(!isMobileMode || activeMobilePane === 'config') && (
      <div className="@container shrink-0 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3 space-y-2.5 shadow-xs">
        <div
          data-translate-control-row="1"
          className={
            isMobileMode
              ? 'flex flex-wrap items-center justify-between gap-2'
              : 'flex flex-nowrap items-center justify-between gap-1.5 min-w-0'
          }
        >
          {/* Left: Execution Channel Switcher + 3 Mode Pill Buttons (tooltip on hover, zero description line) */}
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 min-w-0">
            {!isMobileMode && (
            <div className="inline-flex rounded-xl bg-slate-100 dark:bg-zinc-800 p-0.5 text-xs font-medium shrink-0">
              <button
                type="button"
                title="Dịch tự động"
                onClick={() => setExecChannel('api')}
                className={`!min-h-0 inline-flex items-center gap-1 px-2 @[880px]:px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  execChannel === 'api'
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs font-semibold'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[860px]:inline">Dịch tự động</span>
                <span className="@[860px]:hidden">Tự động</span>
              </button>
              <button
                type="button"
                title="Dịch qua Web"
                onClick={() => setExecChannel('web')}
                className={`!min-h-0 inline-flex items-center gap-1 px-2 @[880px]:px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  execChannel === 'web'
                    ? 'bg-white dark:bg-zinc-900 text-emerald-700 dark:text-emerald-300 shadow-xs font-semibold'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                <Globe className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[860px]:inline">Dịch qua Web</span>
                <span className="@[860px]:hidden">Web</span>
              </button>
            </div>
            )}

            {execChannel === 'api' && (
              <div
                className="inline-flex items-center rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 p-0.5 text-[11px] shrink-0"
                title="Đổi nhanh nguồn xử lý cho phiên dịch tự động (API hoặc Antigravity CLI)"
              >
                <button
                  type="button"
                  onClick={() => setProviderOverride('gemini_api')}
                  className={`!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    activeAutoProvider === 'gemini_api'
                      ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs font-semibold'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800'
                  }`}
                >
                  API
                </button>
                <button
                  type="button"
                  onClick={() => setProviderOverride('agy_cli')}
                  className={`!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    activeAutoProvider === 'agy_cli'
                      ? 'bg-white dark:bg-zinc-800 text-violet-700 dark:text-violet-300 shadow-xs font-semibold'
                      : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800'
                  }`}
                >
                  <Terminal className="w-3 h-3" />
                  CLI
                </button>
              </div>
            )}

            <div
              role="radiogroup"
              aria-label="Chọn chế độ dịch"
              className="inline-flex flex-wrap sm:flex-nowrap items-center rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 p-0.5 text-xs shrink-0"
            >
              {(
                [
                  { id: 'ln_vn', label: 'Chuẩn xuất bản', short: 'Chuẩn XB' },
                  { id: 'freeform', label: 'Dịch tự do', short: 'Tự do' },
                  { id: 'hybrid', label: 'Tùy chọn linh hoạt', short: 'Linh hoạt' },
                ] as Array<{ id: TranslationMode; label: string; short: string }>
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={mode === m.id}
                  title={MODE_ONE_LINE_GUIDE[m.id]}
                  onClick={() => setMode(m.id)}
                  className={`!min-h-0 px-2 @[980px]:px-2.5 py-1 rounded-lg font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    mode === m.id
                      ? 'bg-indigo-600 text-white shadow-xs font-semibold'
                      : 'text-slate-600 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-zinc-100'
                  }`}
                >
                  <span className="hidden @[980px]:inline">{m.label}</span>
                  <span className="@[980px]:hidden">{m.short}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Right Controls: Range + Action Buttons (API) OR Quick Web Links (Web) */}
          {execChannel === 'api' ? (
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 shrink-0">
              <div className="inline-flex items-center gap-1 text-xs bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-700 rounded-xl px-2 py-1">
                <span className="text-slate-500 dark:text-zinc-400">Từ</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="Từ chương"
                  value={startChInput}
                  onFocus={(e) => {
                    justFocusedStartRef.current = true
                    e.currentTarget.select()
                  }}
                  onMouseUp={(e) => {
                    if (justFocusedStartRef.current) {
                      e.preventDefault()
                      justFocusedStartRef.current = false
                    }
                  }}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, '')
                    setStartChInput(digits)
                  }}
                  onBlur={() => {
                    commitStartChapter(startChInput)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      commitStartChapter(startChInput)
                      e.currentTarget.blur()
                    }
                  }}
                  className="w-8 @[920px]:w-10 bg-transparent text-center font-mono font-semibold focus:outline-none"
                />
                <span className="text-slate-400">–</span>
                <span className="hidden @[940px]:inline text-slate-500 dark:text-zinc-400">
                  Đến
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="Đến chương"
                  value={endChInput}
                  onFocus={(e) => {
                    justFocusedEndRef.current = true
                    e.currentTarget.select()
                  }}
                  onMouseUp={(e) => {
                    if (justFocusedEndRef.current) {
                      e.preventDefault()
                      justFocusedEndRef.current = false
                    }
                  }}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, '')
                    setEndChInput(digits)
                  }}
                  onBlur={() => {
                    commitEndChapter(endChInput)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      commitEndChapter(endChInput)
                      e.currentTarget.blur()
                    }
                  }}
                  className="w-8 @[920px]:w-10 bg-transparent text-center font-mono font-semibold focus:outline-none"
                />
              </div>

              {!isRunning && !isPaused && (
                <button
                  type="button"
                  disabled={chapters.length === 0}
                  onClick={() => void handleStart(false)}
                  className="!min-h-0 inline-flex items-center gap-1.5 px-3 @[880px]:px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white shadow-xs cursor-pointer whitespace-nowrap"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden @[860px]:inline">Bắt đầu dịch</span>
                  <span className="@[860px]:hidden">Bắt đầu</span>
                </button>
              )}

              {isRunning && (
                <button
                  type="button"
                  onClick={() => void handlePause()}
                  className="!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-amber-500 hover:bg-amber-600 text-white cursor-pointer whitespace-nowrap"
                >
                  <Pause className="w-3.5 h-3.5 shrink-0" />
                  Tạm dừng
                </button>
              )}

              {isPaused && (
                <button
                  type="button"
                  onClick={() => void handleResume()}
                  className="!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer whitespace-nowrap"
                >
                  <Play className="w-3.5 h-3.5 shrink-0" />
                  Tiếp tục
                </button>
              )}

              {(isRunning || isPaused) && (
                <>
                  <button
                    type="button"
                    disabled={isStopping}
                    onClick={() => void handleStop(false)}
                    title="Hoàn tất và lưu chương đang dịch hiện tại rồi mới dừng hẳn"
                    className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-200 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <Square className="w-3 h-3 shrink-0" />
                    <span className="hidden @[1040px]:inline">
                      {isStopping ? 'Đang dừng...' : 'Dừng sau chương này'}
                    </span>
                    <span className="@[1040px]:hidden">Dừng sau</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStop(true)}
                    title="Hủy ngay lập tức chương đang dịch"
                    className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white cursor-pointer whitespace-nowrap"
                  >
                    <OctagonX className="w-3 h-3 shrink-0" />
                    Dừng ngay
                  </button>
                </>
              )}

              {failedOrBlockedCount > 0 && !isRunning && !isPaused && (
                <button
                  type="button"
                  title={`Dịch lại ${failedOrBlockedCount} chương lỗi hoặc bị chặn`}
                  onClick={() => void handleStart(true)}
                  className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-100 cursor-pointer whitespace-nowrap"
                >
                  <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden @[1040px]:inline">
                    Dịch lại lỗi ({failedOrBlockedCount})
                  </span>
                  <span className="@[1040px]:hidden">
                    Lỗi ({failedOrBlockedCount})
                  </span>
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-nowrap items-center gap-1.5 shrink-0">
              <a
                href={aiSourcesCfg.web_ai_url || 'https://gemini.google.com/app'}
                target="_blank"
                rel="noopener noreferrer"
                title="Mở Gemini Web"
                className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-indigo-200 dark:border-indigo-500/35 bg-indigo-50/70 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[940px]:inline">Mở Gemini Web</span>
                <span className="@[940px]:hidden">Gemini Web</span>
              </a>
              <a
                href="https://aistudio.google.com/prompts/new_chat"
                target="_blank"
                rel="noopener noreferrer"
                title="Mở Google AI Studio"
                className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[980px]:inline">
                  Mở Google AI Studio
                </span>
                <span className="@[980px]:hidden">AI Studio</span>
              </a>
            </div>
          )}
        </div>

        {/* Collapsible Secondary Bar Toggle */}
        <div className="pt-2 border-t border-slate-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-translate-prompt-toggle="1"
              onClick={() => {
                setPromptEditorOpen((prev) => {
                  const next = !prev
                  if (next) setOptionsOpen(false)
                  return next
                })
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-colors cursor-pointer ${
                promptEditorOpen
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200 hover:border-indigo-400'
              }`}
            >
              {promptEditorOpen ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
              Chỉnh Prompt mẫu
              {promptDirty && (
                <span
                  className="w-2 h-2 rounded-full bg-amber-500"
                  title="Có thay đổi chưa lưu"
                />
              )}
            </button>

            <button
              type="button"
              data-translate-options-toggle="1"
              onClick={() => {
                setOptionsOpen((prev) => {
                  const next = !prev
                  if (next) setPromptEditorOpen(false)
                  return next
                })
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border transition-colors cursor-pointer ${
                optionsOpen
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                  : 'border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200 hover:border-indigo-400'
              }`}
            >
              {optionsOpen ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              <SlidersHorizontal className="w-3.5 h-3.5" />
              Tùy chọn mở rộng
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400">
            {execChannel === 'api' && (
              <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800">
                Temperature: {temperature.toFixed(2)}
              </span>
            )}
            {preMask && (
              <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 font-medium">
                Tự che nhạy cảm
              </span>
            )}
            {matureMode && (
              <span className="px-2 py-0.5 rounded-md bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300 font-medium">
                Chế độ 18+
              </span>
            )}
            {(mode === 'freeform' || mode === 'hybrid') && !hybridCfg.use_glossary && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200 font-medium">
                <AlertTriangle className="w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0" />
                Đang tắt nạp Thuật ngữ
                <button
                  type="button"
                  onClick={() =>
                    void updateHybridConfig({ ...hybridCfg, use_glossary: true })
                  }
                  className="!min-h-0 px-1.5 py-0.5 rounded bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-semibold cursor-pointer"
                >
                  Bật ngay
                </button>
              </span>
            )}
            {(mode === 'freeform' || mode === 'hybrid') && (
              <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800">
                Câu nối: {hybridCfg.rolling_context_lines} dòng
              </span>
            )}
          </div>
        </div>

        {/* Prompt Editor & Extended Options now open as floating modals so workspace stays full height */}
      </div>
      )}

      {/* Main Workspace: API = Chapter List (Table on >=768px, Card List on <768px) | Web = Split or Mobile Workbench */}
      {execChannel === 'api' && (!isMobileMode || activeMobilePane === 'chapters') ? (
        <section
          className={
            viewport.unlockViewportHeight
              ? 'flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
              : 'flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
          }
        >
          <div className="shrink-0 px-3.5 sm:px-4 py-2.5 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span
              data-translate-chapter-heading="1"
              className="font-semibold text-sm text-slate-900 dark:text-zinc-100 whitespace-nowrap"
            >
              Danh sách chương ({chapters.length})
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {statusData && (
                <div className="flex items-center gap-2.5 text-[11px] whitespace-nowrap">
                  <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                    Xong: {statusData.counts.completed}
                  </span>
                  <span className="text-slate-500 dark:text-zinc-400 font-medium">
                    Chờ: {statusData.counts.pending}
                  </span>
                  <span className="text-rose-600 dark:text-rose-400 font-medium">
                    Chặn: {statusData.counts.blocked}
                  </span>
                  <span className="text-amber-600 dark:text-amber-400 font-medium">
                    Lỗi: {statusData.counts.failed}
                  </span>
                </div>
              )}
              {isMobileMode && !isRunning && !isPaused && (
                <button
                  type="button"
                  disabled={chapters.length === 0}
                  onClick={() => void handleStart(false)}
                  className="!min-h-[34px] inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-45 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  Dịch ({startChInput}–{endChInput})
                </button>
              )}
            </div>
          </div>
          <TableLoadingBar active={statusLoading} />

          {isMobileMode ? (
            <div
              data-translate-chapter-cards="1"
              className="divide-y divide-slate-100 dark:divide-zinc-800"
            >
              {statusLoading && !statusData ? (
                <div className="p-4 space-y-2.5">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div
                      key={i}
                      className="h-16 rounded-xl bg-slate-100 dark:bg-zinc-800/70 animate-pulse"
                    />
                  ))}
                </div>
              ) : chapters.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">
                  Tập này chưa có chương nào. Hãy nhập sách EPUB, TXT hoặc Word
                  ở mục Quản lý truyện.
                </div>
              ) : (
                chapters.map((ch) => {
                  const stMeta =
                    CHAPTER_STATUS_META[ch.status] ??
                    CHAPTER_STATUS_META.pending
                  const isRetryingThis = retranslatingId === ch.id
                  const displayTitle = formatChapterDisplayLabel(ch)
                  return (
                    <div
                      key={ch.id}
                      className={`p-3 space-y-1.5 text-xs ${
                        ch.status === 'blocked'
                          ? 'bg-rose-50/40 dark:bg-rose-500/5'
                          : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="font-semibold text-slate-900 dark:text-zinc-100 break-words flex-1 min-w-0">
                          {displayTitle}
                        </div>
                        <span
                          className={`shrink-0 inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap ${stMeta.badgeClass}`}
                        >
                          {stMeta.label}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-zinc-400">
                        <span className="font-mono">
                          Gốc {ch.raw_chars.toLocaleString('vi-VN')} · Dịch{' '}
                          {ch.translated_chars.toLocaleString('vi-VN')} (
                          {ch.char_ratio.toFixed(2)}x)
                        </span>
                        <div className="inline-flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            title="Quét và che từ nhạy cảm"
                            onClick={() => setMaskChapter(ch)}
                            className={`!min-h-[34px] p-1.5 rounded-lg cursor-pointer ${
                              ch.status === 'blocked'
                                ? 'bg-rose-600 text-white'
                                : 'border border-slate-200 dark:border-zinc-700 text-slate-500'
                            }`}
                          >
                            <ShieldAlert className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Xem ngữ cảnh gửi AI"
                            onClick={() => setDebugChapter(ch)}
                            className="!min-h-[34px] p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 text-indigo-500 cursor-pointer"
                          >
                            <Bug className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Dịch lại chương này"
                            disabled={isRetryingThis || isRunning}
                            onClick={() => void handleRetranslateOne(ch)}
                            className="!min-h-[34px] p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 disabled:opacity-45 cursor-pointer"
                          >
                            <RotateCcw
                              className={`w-3.5 h-3.5 ${isRetryingThis ? 'animate-spin' : ''}`}
                            />
                          </button>
                        </div>
                      </div>
                      {ch.error_message && (
                        <div className="text-[11px] text-rose-600 dark:text-rose-400 break-words">
                          {ch.error_message}
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          ) : (
          <div
            className={
              viewport.unlockViewportHeight
                ? 'overflow-x-auto min-h-[220px]'
                : 'flex-1 min-h-0 overflow-x-auto overflow-y-auto [scrollbar-gutter:stable]'
            }
          >
            {statusLoading && !statusData ? (
              <table className="w-full text-left text-xs border-collapse">
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                  <TableSkeletonRows rows={8} cols={7} />
                </tbody>
              </table>
            ) : chapters.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-400">
                Tập này chưa có chương nào. Hãy nhập sách EPUB, TXT hoặc Word ở
                mục Quản lý truyện.
              </div>
            ) : (
              <table className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-zinc-950 text-slate-500 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800">
                  <tr>
                    <th className="px-3 py-2.5 font-semibold min-w-[160px]">
                      Chương
                    </th>
                    <th className="px-2.5 py-2.5 font-semibold whitespace-nowrap">
                      Trạng thái
                    </th>
                    <th className="px-2.5 py-2.5 font-semibold text-right whitespace-nowrap">
                      Bản gốc
                    </th>
                    <th className="px-2.5 py-2.5 font-semibold text-right whitespace-nowrap">
                      Bản dịch
                    </th>
                    <th className="hidden lg:table-cell px-2.5 py-2.5 font-semibold text-right whitespace-nowrap">
                      Tỷ lệ
                    </th>
                    <th className="hidden xl:table-cell px-2.5 py-2.5 font-semibold min-w-[120px]">
                      Ghi chú
                    </th>
                    <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                  {chapters.map((ch) => {
                    const stMeta =
                      CHAPTER_STATUS_META[ch.status] ??
                      CHAPTER_STATUS_META.pending
                    const isRetryingThis = retranslatingId === ch.id
                    const displayTitle = formatChapterDisplayLabel(ch)
                    return (
                      <tr
                        key={ch.id}
                        className={`transition-colors ${
                          ch.status === 'blocked'
                            ? 'bg-rose-50/40 dark:bg-rose-500/5'
                            : 'hover:bg-slate-50/70 dark:hover:bg-zinc-800/35'
                        }`}
                      >
                        <td className="px-3 py-2 font-semibold text-slate-900 dark:text-zinc-100 max-w-[320px]">
                          <div className="truncate" title={displayTitle}>
                            {displayTitle}
                          </div>
                        </td>
                        <td className="px-2.5 py-2 whitespace-nowrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold ${stMeta.badgeClass}`}
                          >
                            {stMeta.label}
                          </span>
                        </td>
                        <td className="px-2.5 py-2 text-right font-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                          {ch.raw_chars.toLocaleString('vi-VN')}
                        </td>
                        <td className="px-2.5 py-2 text-right font-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                          {ch.translated_chars.toLocaleString('vi-VN')}
                        </td>
                        <td className="hidden lg:table-cell px-2.5 py-2 text-right font-mono text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                          {ch.char_ratio.toFixed(2)}x
                        </td>
                        <td className="hidden xl:table-cell px-2.5 py-2 max-w-[180px]">
                          {ch.error_message ? (
                            <span
                              title={ch.error_message}
                              className="text-[11px] text-rose-600 dark:text-rose-400 block truncate"
                            >
                              {ch.error_message}
                            </span>
                          ) : ch.has_mask ? (
                            <span className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                              Đã che từ nhạy cảm
                            </span>
                          ) : (
                            <span className="text-slate-300 dark:text-zinc-700">
                              —
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              title={
                                ch.status === 'blocked'
                                  ? 'Xử lý từ nhạy cảm cho chương bị chặn'
                                  : 'Quét và che từ nhạy cảm'
                              }
                              onClick={() => setMaskChapter(ch)}
                              className={`!min-h-0 p-1.5 rounded-md cursor-pointer ${
                                ch.status === 'blocked'
                                  ? 'bg-rose-600 text-white hover:bg-rose-700'
                                  : 'text-slate-400 hover:text-rose-600 hover:bg-slate-100 dark:hover:bg-zinc-800'
                              }`}
                            >
                              <ShieldAlert className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Xem ngữ cảnh gửi AI"
                              onClick={() => setDebugChapter(ch)}
                              className="!min-h-0 p-1.5 rounded-md border border-slate-200 dark:border-zinc-700 text-indigo-500 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                            >
                              <Bug className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Dịch lại chương này"
                              disabled={isRetryingThis || isRunning}
                              onClick={() => void handleRetranslateOne(ch)}
                              className="!min-h-0 p-1.5 rounded-md border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-45 cursor-pointer"
                            >
                              <RotateCcw
                                className={`w-3.5 h-3.5 ${isRetryingThis ? 'animate-spin' : ''}`}
                              />
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
          )}
        </section>
      ) : execChannel === 'web' ? (
        <div
          className={
            viewport.unlockViewportHeight
              ? 'flex flex-col gap-3'
              : 'flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 gap-3 overflow-hidden'
          }
        >
          {/* Mobile Web Chapter Picker + Quick Web Links */}
          {isMobileMode && (
            <div className="shrink-0 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3 space-y-2 shadow-xs">
              <select
                aria-label="Chọn chương dịch qua Web"
                value={webChapterId ?? ''}
                onChange={(e) => {
                  const id = Number(e.target.value)
                  if (Number.isFinite(id)) {
                    setWebChapterId(id)
                    setWebPasteText('')
                  }
                }}
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-semibold"
              >
                {chapters.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {formatChapterDisplayLabel(ch)}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <a
                  href={aiSourcesCfg.web_ai_url || 'https://gemini.google.com/app'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-indigo-200 dark:border-indigo-500/35 bg-indigo-50/70 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Gemini Web
                </a>
                <a
                  href="https://aistudio.google.com/prompts/new_chat"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  AI Studio
                </a>
              </div>
            </div>
          )}

          {/* Left: Compact Chapter List (Desktop / Tablet only) */}
          {!isMobileMode && (
          <section
            className={
              viewport.unlockViewportHeight
                ? 'flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs max-h-[260px]'
                : 'md:col-span-5 lg:col-span-6 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
            }
          >
            <div className="shrink-0 px-4 py-2.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs">
              <div className="font-semibold text-sm text-slate-900 dark:text-zinc-100 whitespace-nowrap">
                Danh sách chương ({chapters.length})
              </div>
              {statusData && (
                <div className="flex items-center gap-2 text-[11px] whitespace-nowrap">
                  <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                    Xong {statusData.counts.completed}
                  </span>
                  <span className="text-rose-600 dark:text-rose-400 font-medium">
                    Chặn {statusData.counts.blocked}
                  </span>
                  <span className="text-amber-600 dark:text-amber-400 font-medium">
                    Lỗi {statusData.counts.failed}
                  </span>
                </div>
              )}
            </div>

            <div className="flex-1 min-h-0 divide-y divide-slate-100 dark:divide-zinc-800 overflow-y-auto [scrollbar-gutter:stable]">
              {chapters.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-400">
                  Tập này chưa có chương nào. Hãy nhập sách EPUB, TXT hoặc Word ở
                  mục Quản lý truyện.
                </div>
              ) : (
                chapters.map((ch) => {
                  const stMeta =
                    CHAPTER_STATUS_META[ch.status] ??
                    CHAPTER_STATUS_META.pending
                  const isWebSelected = webChapterId === ch.id
                  const displayTitle = formatChapterDisplayLabel(ch)
                  return (
                    <div
                      key={ch.id}
                      onClick={() => {
                        setWebChapterId(ch.id)
                        setWebPasteText('')
                      }}
                      className={`px-3.5 py-2.5 space-y-1 transition-colors cursor-pointer ${
                        isWebSelected
                          ? 'bg-emerald-50/70 dark:bg-emerald-500/10 border-l-3 border-l-emerald-500'
                          : ch.status === 'blocked'
                            ? 'bg-rose-50/40 dark:bg-rose-500/5'
                            : 'hover:bg-slate-50/60 dark:hover:bg-zinc-800/30'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span
                            className="font-semibold text-xs text-slate-900 dark:text-zinc-100 truncate"
                            title={displayTitle}
                          >
                            {displayTitle}
                          </span>
                          <span
                            className={`shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-medium whitespace-nowrap ${stMeta.badgeClass}`}
                          >
                            {stMeta.label}
                          </span>
                        </div>

                        <div
                          className="flex items-center gap-1 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            title="Xem ngữ cảnh gửi AI"
                            onClick={() => setDebugChapter(ch)}
                            className="!min-h-0 p-1 rounded-md border border-slate-200 dark:border-zinc-700 text-indigo-500 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                          >
                            <Bug className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-zinc-400 font-mono truncate">
                        <span className="truncate">
                          Gốc {ch.raw_chars.toLocaleString('vi-VN')} · Dịch{' '}
                          {ch.translated_chars.toLocaleString('vi-VN')} · Tỷ lệ{' '}
                          {ch.char_ratio.toFixed(2)}
                          {ch.has_mask ? ' · Đã che' : ''}
                        </span>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </section>
          )}

          {/* Right: Web Workbench */}
          <section
            className={
              viewport.unlockViewportHeight
                ? 'flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
                : 'md:col-span-7 lg:col-span-6 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
            }
          >
            <div className="shrink-0 px-4 py-3 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Globe className="w-4 h-4 text-emerald-600 shrink-0" />
                  <h3 className="font-bold text-sm text-slate-900 dark:text-zinc-100 truncate">
                    {activeWebChapter
                      ? formatChapterDisplayLabel(activeWebChapter)
                      : 'Chọn một chương bên trái để tạo gói Prompt'}
                  </h3>
                </div>
                {webPrompt && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                    <span>
                      Bản gốc {webPrompt.source_chars.toLocaleString('vi-VN')} ký
                      tự
                    </span>
                    <span>
                      ~{webPrompt.estimated_tokens.toLocaleString('vi-VN')} token
                    </span>
                    {webPrompt.protected_images.length > 0 && (
                      <span className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-medium">
                        <ImageIcon className="w-3 h-3" />
                        {webPrompt.protected_images.length} ảnh
                      </span>
                    )}
                    {webPrompt.pre_masked_count > 0 && (
                      <span className="text-amber-600 dark:text-amber-400 font-medium">
                        Che {webPrompt.pre_masked_count} cụm
                      </span>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={!webChapterId || webPromptLoading}
                onClick={() => void loadWebPromptPackage(webChapterId)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-45 shrink-0 cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${webPromptLoading ? 'animate-spin' : ''}`}
                />
                Tạo lại gói
              </button>
            </div>

            {!activeWebChapter ? (
              <div className="flex-1 flex items-center justify-center p-8 text-center text-sm text-slate-400">
                Hãy chọn một chương ở danh sách bên trái để sao chép Prompt sang
                Gemini Web hoặc Google AI Studio.
              </div>
            ) : (
              <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3 flex flex-col">
                {/* Gentle 10-chapter / new-volume New Chat Reminder */}
                {!webNewChatHintDismissed &&
                  ((webSessionSavedCount > 0 &&
                    webSessionSavedCount % 10 === 0) ||
                    (selectedVolume.volume_number > 1 &&
                      activeWebIndex === 0)) && (
                    <div
                      data-web-new-chat-tip="1"
                      className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-sky-200 dark:border-sky-500/30 bg-sky-50/80 dark:bg-sky-500/10 text-[11px] text-sky-900 dark:text-sky-200"
                    >
                      <span>
                        <strong>Mẹo giữ văn phong ổn định:</strong> nên mở cuộc
                        trò chuyện mới trên Gemini Web sau mỗi ~10 chương hoặc
                        khi bắt đầu tập mới để AI không bị trôi văn phong.
                      </span>
                      <button
                        type="button"
                        onClick={() => setWebNewChatHintDismissed(true)}
                        className="!min-h-0 p-0.5 text-sky-600 hover:text-sky-900 dark:text-sky-300 cursor-pointer shrink-0"
                        aria-label="Ẩn mẹo"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}

                {/* Step 1: Copy Prompt — clean single row + Temporary Web Split A/B & Drift Reminder */}
                <div className="shrink-0 rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-slate-700 dark:text-zinc-200">
                      Bước 1 · Sao chép Prompt
                      {webSplitEnabled && (
                        <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 text-[10px]">
                          Phần {webSplitPart}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      {(mode === 'hybrid' || mode === 'freeform') && (
                        <label
                          className="inline-flex items-center gap-1 text-slate-600 dark:text-zinc-400 cursor-pointer select-none"
                          title="Kèm 4 dòng nhắc cuối prompt giúp AI giữ đúng xưng hô, thuật ngữ và không lặp cấu trúc khi dịch nhiều chương liên tiếp trên Web"
                        >
                          <input
                            type="checkbox"
                            data-web-drift-reminder-toggle="1"
                            checked={webDriftReminder}
                            onChange={(e) => {
                              const next = e.target.checked
                              setWebDriftReminder(next)
                              void updateHybridConfig({
                                ...hybridCfg,
                                web_drift_reminder: next,
                              })
                            }}
                            className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                          />
                          <span>Nhắc chống lệch (4 dòng)</span>
                        </label>
                      )}
                      <button
                        type="button"
                        data-web-split-toggle="1"
                        onClick={() => {
                          setWebSplitEnabled((v) => !v)
                          setWebSplitPart('A')
                        }}
                        title="Tạm chia đôi chương dài thành Phần A / Phần B để dán sang AI Web (không làm tách chương trong kho dữ liệu)"
                        className={`!min-h-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border font-medium cursor-pointer transition-colors ${
                          webSplitEnabled
                            ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300'
                            : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-indigo-400'
                        }`}
                      >
                        <Scissors className="w-3 h-3" />
                        Chia đôi Web
                      </button>
                    </div>
                  </div>

                  {webSplitEnabled && (
                    <div
                      data-web-split-tabs="1"
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-500/25 text-[11px]"
                    >
                      <div className="inline-flex rounded-lg bg-white dark:bg-zinc-900 p-0.5 border border-indigo-200/70 dark:border-indigo-500/30">
                        <button
                          type="button"
                          onClick={() => setWebSplitPart('A')}
                          className={`!min-h-0 px-2.5 py-0.5 rounded-md font-semibold cursor-pointer ${
                            webSplitPart === 'A'
                              ? 'bg-indigo-600 text-white'
                              : 'text-slate-600 dark:text-zinc-300'
                          }`}
                        >
                          Phần A {webPastePartA.trim() ? '✓' : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setWebSplitPart('B')}
                          className={`!min-h-0 px-2.5 py-0.5 rounded-md font-semibold cursor-pointer ${
                            webSplitPart === 'B'
                              ? 'bg-indigo-600 text-white'
                              : 'text-slate-600 dark:text-zinc-300'
                          }`}
                        >
                          Phần B {webPastePartB.trim() ? '✓' : ''}
                        </button>
                      </div>
                      <span className="text-indigo-800 dark:text-indigo-200 truncate">
                        Tạm chia 2 nửa — lưu sẽ tự ghép A + B (không đổi kho chương)
                      </span>
                    </div>
                  )}
                  <div
                    data-web-step1-row="1"
                    className="@container flex flex-nowrap items-center justify-between gap-2 min-w-0"
                  >
                    <div className="flex flex-nowrap items-center gap-1.5 min-w-0">
                      <button
                        type="button"
                        disabled={!webPrompt || webPromptLoading}
                        onClick={() =>
                          webPrompt &&
                          void copyTextToClipboard(
                            webPrompt.combined_prompt,
                            'combined',
                            'gói Prompt đầy đủ',
                          )
                        }
                        className={`!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold disabled:opacity-45 shadow-xs cursor-pointer whitespace-nowrap transition-colors ${
                          copiedKey === 'combined'
                            ? 'bg-emerald-600 text-white'
                            : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                        }`}
                      >
                        {copiedKey === 'combined' ? (
                          <Check className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>
                          {copiedKey === 'combined'
                            ? 'Đã chép!'
                            : 'Sao chép Prompt'}
                        </span>
                      </button>

                      <ActionMenu
                        compact
                        align="left"
                        label={
                          copiedKey &&
                          copiedKey !== 'combined'
                            ? 'Đã thực hiện'
                            : 'Sao chép riêng / Tải tệp'
                        }
                        labelClassName="hidden @[400px]:inline"
                        title="Sao chép riêng System Prompt, Nội dung chương, hoặc tải tệp prompt.md"
                        icon={
                          copiedKey && copiedKey !== 'combined' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          ) : (
                            <Download className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                          )
                        }
                        items={[
                          {
                            label: 'Sao chép System Prompt',
                            icon: <Copy className="w-3.5 h-3.5 text-indigo-500" />,
                            disabled: !webPrompt || webPromptLoading,
                            onClick: () =>
                              webPrompt &&
                              void copyTextToClipboard(
                                webPrompt.system_instruction,
                                'system',
                                'System Prompt',
                              ),
                          },
                          {
                            label: 'Sao chép Nội dung chương',
                            icon: <Copy className="w-3.5 h-3.5 text-sky-500" />,
                            disabled: !webPrompt || webPromptLoading,
                            onClick: () =>
                              webPrompt &&
                              void copyTextToClipboard(
                                webPrompt.user_prompt,
                                'user',
                                'nội dung chương',
                              ),
                          },
                          {
                            label: 'Tải tệp prompt.md',
                            icon: <Download className="w-3.5 h-3.5 text-amber-600" />,
                            disabled: !webPrompt || webPromptLoading,
                            dividerBefore: true,
                            onClick: handleDownloadPromptMd,
                          },
                          {
                            label: 'Sao chép lệnh gửi tệp',
                            icon: <Copy className="w-3.5 h-3.5 text-emerald-600" />,
                            disabled: !webPrompt || webPromptLoading,
                            onClick: () =>
                              void copyTextToClipboard(
                                aiSourcesCfg.web_file_attach_instruction,
                                'short_attach',
                                'câu lệnh gửi kèm tệp',
                              ),
                          },
                        ]}
                      />
                    </div>

                    <button
                      type="button"
                      data-web-preview-btn="1"
                      disabled={!webPrompt || webPromptLoading}
                      onClick={() => setWebPreviewOpen(true)}
                      title="Mở cửa sổ xem trước toàn bộ gói Prompt"
                      className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-200/60 dark:hover:bg-zinc-800 disabled:opacity-45 cursor-pointer whitespace-nowrap shrink-0 ml-auto"
                    >
                      <Eye className="w-3.5 h-3.5 shrink-0" />
                      <span className="hidden @[360px]:inline">Xem gói Prompt</span>
                    </button>
                  </div>

                  {webPrompt &&
                    webPrompt.combined_prompt.length >=
                      aiSourcesCfg.web_file_threshold_chars && (
                      <div className="text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50/80 dark:bg-amber-500/10 border border-amber-200/80 dark:border-amber-500/30 rounded-lg px-2.5 py-1.5">
                        Gói Prompt dài ({webPrompt.combined_prompt.length.toLocaleString('vi-VN')} ký tự) — nên chọn <strong>Tải tệp prompt.md</strong> trong mục <em>Sao chép riêng / Tải tệp</em> để đính kèm vào AI Web rồi dán câu lệnh gửi tệp.
                      </div>
                    )}
                </div>

                {/* Step 2: Paste AI Output (shrink-0 + min-h-[240px] so expanding Step 1 NEVER overlaps Step 2!) */}
                <div
                  data-web-step2="1"
                  className="shrink-0 flex-1 min-h-[240px] flex flex-col space-y-1.5"
                >
                  <div className="flex items-center justify-between text-xs shrink-0">
                    <label className="font-semibold text-slate-700 dark:text-zinc-200">
                      {webSplitEnabled
                        ? `Bước 2 · Dán kết quả Phần ${webSplitPart}`
                        : 'Bước 2 · Dán kết quả AI trả về'}
                    </label>
                    <span className="font-mono text-[11px] text-slate-400">
                      {webSplitEnabled
                        ? `A: ${webPastePartA.trim().length.toLocaleString('vi-VN')} · B: ${webPastePartB.trim().length.toLocaleString('vi-VN')} ký tự`
                        : `${webPasteText.trim().length.toLocaleString('vi-VN')} ký tự`}
                    </span>
                  </div>
                  <textarea
                    value={
                      webSplitEnabled
                        ? webSplitPart === 'A'
                          ? webPastePartA
                          : webPastePartB
                        : webPasteText
                    }
                    onChange={(e) => {
                      const val = e.target.value
                      if (webSplitEnabled) {
                        if (webSplitPart === 'A') setWebPastePartA(val)
                        else setWebPastePartB(val)
                      } else {
                        setWebPasteText(val)
                      }
                    }}
                    placeholder={
                      webSplitEnabled
                        ? `Dán kết quả dịch cho Phần ${webSplitPart} vào đây...`
                        : 'Dán toàn bộ kết quả bản dịch từ AI vào đây...'
                    }
                    className="flex-1 min-h-[190px] w-full p-3 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-sm font-serif leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40 resize-y"
                  />
                </div>

                <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={webUpdateTitle}
                      onChange={(e) => setWebUpdateTitle(e.target.checked)}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    <span>Cập nhật tiêu đề</span>
                  </label>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={
                        webSaving ||
                        (webSplitEnabled
                          ? !webPastePartA.trim() && !webPastePartB.trim()
                          : !webPasteText.trim())
                      }
                      onClick={() => void handleSaveWebResult(false)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-45 cursor-pointer"
                    >
                      <Save className="w-3.5 h-3.5" />
                      {webSplitEnabled ? 'Lưu & Ghép A+B' : 'Lưu chương này'}
                    </button>
                    <button
                      type="button"
                      disabled={
                        webSaving ||
                        (webSplitEnabled
                          ? !webPastePartA.trim() && !webPastePartB.trim()
                          : !webPasteText.trim())
                      }
                      onClick={() => void handleSaveWebResult(true)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white shadow-xs cursor-pointer"
                    >
                      <Save className="w-3.5 h-3.5" />
                      {webSaving
                        ? 'Đang lưu...'
                        : activeWebIndex >= 0 &&
                            activeWebIndex + 1 < chapters.length
                          ? webSplitEnabled
                            ? 'Ghép A+B & Sang chương tiếp'
                            : 'Lưu & Sang chương tiếp'
                          : 'Lưu chương cuối'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* Prompt Suggest Modal (Background Job + Per-Series Draft — never overwrites saved presets!) */}
      {suggestModalOpen && (
        <div
          data-suggest-prompt-modal="1"
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
        >
          <div className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                  <Wand2 className="w-4 h-4 text-violet-600 shrink-0" />
                  Gợi ý Prompt từ chương mẫu
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  Tự chọn chương giàu thoại & nội dung dài (bỏ qua chương ảnh / mở đầu ngắn), phân tích chạy nền qua Nhật ký AI và giữ bản nháp riêng cho bộ truyện này.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSuggestModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 dark:text-zinc-300 mb-1">
                    Thể loại / Gu đọc mong muốn
                  </label>
                  <input
                    type="text"
                    value={suggestGenreHint}
                    onChange={(e) => setSuggestGenreHint(e.target.value)}
                    placeholder="VD: Giả tưởng u ám, hài hước đời thường..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 dark:text-zinc-300 mb-1">
                    Đoạn trích tùy chọn (để trống để tự chọn chương tiêu biểu)
                  </label>
                  <input
                    type="text"
                    value={suggestSampleText}
                    onChange={(e) => setSuggestSampleText(e.target.value)}
                    placeholder="Để trống để tự chọn chương mẫu..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={
                    suggestingPrompt ||
                    (!selectedVolume && !suggestSampleText.trim())
                  }
                  onClick={() => void handleRunSuggestPrompt()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  <Wand2 className="w-3.5 h-3.5" />
                  {suggestingPrompt
                    ? activeSuggestJob?.message || 'Đang chạy nền...'
                    : suggestDraft
                      ? 'Phân tích lại'
                      : 'Bắt đầu phân tích chương mẫu'}
                </button>
                {suggestingPrompt && onOpenAiLog && (
                  <button
                    type="button"
                    onClick={() => onOpenAiLog()}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-500/35 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 font-medium cursor-pointer"
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    Xem Nhật ký AI
                  </button>
                )}
              </div>

              {suggestDraft && (
                <div className="rounded-xl border border-violet-200 dark:border-violet-500/30 bg-violet-50/40 dark:bg-violet-500/5 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-violet-900 dark:text-violet-200">
                      Bản nháp gợi ý: {suggestDraft.suggested_name}
                    </div>
                    {suggestDraft.sample_chapters_used &&
                      suggestDraft.sample_chapters_used.length > 0 && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-white dark:bg-zinc-900 border border-violet-200 dark:border-violet-500/30 text-violet-700 dark:text-violet-300">
                          Đã đọc:{' '}
                          {suggestDraft.sample_chapters_used
                            .map((c) => `#${c.chapter_index} ${c.title}`)
                            .join(' · ')}
                        </span>
                      )}
                  </div>
                  <div className="space-y-2.5">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-zinc-300 mb-1">
                        1. Vai trò
                      </label>
                      <textarea
                        rows={3}
                        value={suggestDraft.role_prompt}
                        onChange={(e) => {
                          const next = {
                            ...suggestDraft,
                            role_prompt: e.target.value,
                          }
                          setSuggestDraft(next)
                          savePromptSuggestDraft(selectedSeries.id, next)
                        }}
                        className="w-full resize-y px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 leading-relaxed"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-zinc-300 mb-1">
                        2. Nhiệm vụ
                      </label>
                      <textarea
                        rows={3}
                        value={suggestDraft.task_prompt}
                        onChange={(e) => {
                          const next = {
                            ...suggestDraft,
                            task_prompt: e.target.value,
                          }
                          setSuggestDraft(next)
                          savePromptSuggestDraft(selectedSeries.id, next)
                        }}
                        className="w-full resize-y px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 leading-relaxed"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-zinc-300 mb-1">
                        3. Văn phong
                      </label>
                      <textarea
                        rows={4}
                        value={suggestDraft.style_prompt}
                        onChange={(e) => {
                          const next = {
                            ...suggestDraft,
                            style_prompt: e.target.value,
                          }
                          setSuggestDraft(next)
                          savePromptSuggestDraft(selectedSeries.id, next)
                        }}
                        className="w-full resize-y px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 leading-relaxed"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="shrink-0 px-5 py-3.5 border-t border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-end gap-2 bg-slate-50/70 dark:bg-zinc-950/50">
              <button
                type="button"
                onClick={() => setSuggestModalOpen(false)}
                className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Đóng
              </button>
              {suggestDraft && (
                <>
                  <button
                    type="button"
                    disabled={savingDraftPreset}
                    onClick={() => void handleSaveSuggestDraftAsNewPreset()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-emerald-300 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-100 disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {savingDraftPreset ? 'Đang lưu...' : 'Lưu thành mẫu mới'}
                  </button>
                  <button
                    type="button"
                    onClick={handleApplySuggestDraftToSeries}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Áp dụng vào bộ truyện này
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Floating Modal 1: Chỉnh Prompt mẫu (3-tier fixed header/body/footer + icon-only action buttons) */}
      {promptEditorOpen && (
        <div
          data-translate-prompt-modal="1"
          onClick={() => {
            if (!savingSeriesPrompt && !savingNewPreset) setPromptEditorOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 shrink-0" />
                  Chỉnh Prompt mẫu (Vai trò · Nhiệm vụ · Văn phong)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 truncate">
                  {activePresetObj?.description
                    ? activePresetObj.description
                    : 'Chọn nhanh từ danh sách Prompt mẫu hoặc chỉnh trực tiếp cho bộ truyện này.'}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <select
                  aria-label="Chọn nhanh từ Prompt mẫu"
                  value={selectedPresetId}
                  onChange={(e) => handleApplyPreset(e.target.value)}
                  className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-800 dark:text-zinc-100 max-w-[240px]"
                >
                  <option value="">-- Nạp từ Prompt mẫu --</option>
                  {presets.map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {p.name}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  data-suggest-prompt-btn="1"
                  aria-label="Gợi ý Prompt từ chương mẫu"
                  title={
                    suggestingPrompt
                      ? 'Đang phân tích chương mẫu...'
                      : suggestDraft
                        ? 'Xem gợi ý Prompt'
                        : 'Gợi ý từ chương mẫu'
                  }
                  onClick={() => setSuggestModalOpen(true)}
                  className="!min-h-0 p-2 rounded-lg border border-violet-200 dark:border-violet-500/40 bg-violet-50/80 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 hover:bg-violet-100 dark:hover:bg-violet-500/25 cursor-pointer"
                >
                  {suggestingPrompt ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Wand2 className="w-4 h-4" />
                  )}
                </button>

                <button
                  type="button"
                  data-save-series-prompt-btn="1"
                  disabled={savingSeriesPrompt}
                  aria-label={
                    activePresetObj
                      ? 'Lưu cho bộ truyện & mẫu'
                      : 'Lưu cho bộ truyện'
                  }
                  title={
                    savingSeriesPrompt
                      ? 'Đang lưu...'
                      : activePresetObj
                        ? 'Lưu cho bộ truyện & mẫu'
                        : 'Lưu cho bộ truyện'
                  }
                  onClick={() => void handleSavePromptToSeries()}
                  className="!min-h-0 p-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  {savingSeriesPrompt ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Save className="w-4 h-4" />
                  )}
                </button>

                <button
                  type="button"
                  data-save-as-preset-btn="1"
                  aria-label="Lưu thành mẫu mới"
                  title="Lưu thành mẫu mới"
                  onClick={() => setSaveAsPresetOpen((v) => !v)}
                  className={`!min-h-0 p-2 rounded-lg border cursor-pointer ${
                    saveAsPresetOpen
                      ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300'
                      : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <Plus className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => setPromptEditorOpen(false)}
                  aria-label="Đóng"
                  className="!min-h-0 p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
              {saveAsPresetOpen && (
                <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/40 dark:bg-indigo-500/10">
                  <input
                    type="text"
                    value={newPresetName}
                    onChange={(e) => setNewPresetName(e.target.value)}
                    placeholder="Nhập tên Prompt mẫu mới..."
                    className="flex-1 min-w-[200px] px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
                  />
                  <button
                    type="button"
                    disabled={savingNewPreset || !newPresetName.trim()}
                    onClick={() => void handleSaveAsNewPreset()}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white cursor-pointer"
                  >
                    {savingNewPreset ? 'Đang lưu...' : 'Xác nhận lưu mẫu'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSaveAsPresetOpen(false)}
                    className="px-2 py-1.5 text-xs text-slate-500 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                  >
                    Hủy
                  </button>
                </div>
              )}

              <div className="space-y-3.5">
                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-200">
                    1. Vai trò
                  </label>
                  <textarea
                    rows={4}
                    value={rolePrompt}
                    onChange={(e) => setRolePrompt(e.target.value)}
                    placeholder="Nhập vai trò dịch giả..."
                    className="w-full resize-y px-3.5 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-200">
                    2. Nhiệm vụ
                  </label>
                  <textarea
                    rows={5}
                    value={taskPrompt}
                    onChange={(e) => setTaskPrompt(e.target.value)}
                    placeholder="Nhập nhiệm vụ dịch thuật..."
                    className="w-full resize-y px-3.5 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-200">
                    3. Văn phong
                  </label>
                  <textarea
                    rows={6}
                    value={stylePrompt}
                    onChange={(e) => setStylePrompt(e.target.value)}
                    placeholder="Nhập yêu cầu văn phong..."
                    className="w-full resize-y px-3.5 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
              </div>
            </div>

            <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-between gap-2 text-xs">
              <span className="text-slate-500 dark:text-zinc-400">
                {promptDirty
                  ? 'Có thay đổi chưa lưu — bấm biểu tượng Lưu hoặc nút Lưu bên phải.'
                  : 'Prompt đã đồng bộ với bộ truyện.'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPromptEditorOpen(false)}
                  className="px-4 py-1.5 rounded-xl font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Đóng
                </button>
                <button
                  type="button"
                  disabled={savingSeriesPrompt}
                  onClick={() => void handleSavePromptToSeries()}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  {savingSeriesPrompt ? 'Đang lưu...' : 'Lưu Prompt'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Floating Modal 2: Tùy chọn mở rộng (compact max-w-xl, 3-tier fixed header/body/footer) */}
      {optionsOpen && (
        <div
          data-translate-options-panel="1"
          onClick={() => setOptionsOpen(false)}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-1.5">
                <SlidersHorizontal className="w-4 h-4 text-indigo-500" />
                Tùy chọn mở rộng
              </h3>
              <button
                type="button"
                onClick={() => setOptionsOpen(false)}
                aria-label="Đóng"
                className="!min-h-0 p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-3.5">
                  {execChannel === 'api' && (
                    <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-300 whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={onlyUncompleted}
                        onChange={(e) => setOnlyUncompleted(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      Bỏ qua chương đã xong
                    </label>
                  )}

                  <label
                    className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-300 whitespace-nowrap"
                    title="Tự động áp dụng Kho từ nhạy cảm lên bản tạm trước khi gửi AI (bản gốc vẫn nguyên vẹn)"
                  >
                    <input
                      type="checkbox"
                      checked={preMask}
                      onChange={(e) => setPreMask(e.target.checked)}
                      className="rounded border-slate-300 text-amber-600"
                    />
                    <span>Tự che từ nhạy cảm</span>
                  </label>

                  <label
                    className="inline-flex items-center gap-1.5 cursor-pointer text-rose-700 dark:text-rose-300 font-medium whitespace-nowrap"
                    title="Nới lỏng bộ lọc an toàn kèm ngữ cảnh tác phẩm văn học cho nội dung trưởng thành"
                  >
                    <input
                      type="checkbox"
                      checked={matureMode}
                      onChange={(e) => setMatureMode(e.target.checked)}
                      className="rounded border-rose-300 text-rose-600"
                    />
                    <span>Chế độ 18+</span>
                  </label>

                  {selectedSeries.source_lang === 'en' && (
                    <label
                      className="inline-flex items-center gap-1.5 cursor-pointer text-emerald-700 dark:text-emerald-300 font-medium whitespace-nowrap"
                      title="Ưu tiên dùng từ Hán-Việt chọn lọc cho danh hiệu, phép thuật, bảo vật và cảnh giới"
                    >
                      <input
                        type="checkbox"
                        checked={Boolean(hybridCfg.en_han_viet_mode)}
                        onChange={(e) =>
                          void updateHybridConfig({
                            ...hybridCfg,
                            en_han_viet_mode: e.target.checked,
                          })
                        }
                        className="rounded border-emerald-400 text-emerald-600"
                      />
                      <span>Ưu tiên Hán-Việt</span>
                    </label>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setOptionsOpen(false)
                    setMasksDrawerOpen(true)
                  }}
                  className="!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <ShieldAlert className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                  Kho từ nhạy cảm
                </button>
              </div>

              {execChannel === 'api' && (
                <div className="flex flex-wrap items-center gap-2 pt-2.5 border-t border-slate-100 dark:border-zinc-800">
                  <span className="text-slate-500 dark:text-zinc-400">
                    Temperature:
                  </span>
                  <input
                    type="range"
                    aria-label="Thanh trượt Temperature"
                    min={0}
                    max={1.5}
                    step={0.01}
                    value={temperature}
                    onChange={(e) => {
                      const v =
                        Math.round(Number(e.target.value) * 100) / 100
                      setTemperature(v)
                      setTemperatureInput(v.toFixed(2))
                    }}
                    className="w-32 accent-indigo-600 cursor-pointer"
                  />
                  <input
                    type="number"
                    aria-label="Temperature"
                    data-temperature-input="1"
                    min={0}
                    max={1.5}
                    step={0.01}
                    value={temperatureInput}
                    onChange={(e) => {
                      const raw = e.target.value
                      setTemperatureInput(raw)
                      const parsed = Number.parseFloat(raw)
                      if (Number.isFinite(parsed)) {
                        const clamped =
                          Math.round(Math.max(0, Math.min(1.5, parsed)) * 100) /
                          100
                        setTemperature(clamped)
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number.parseFloat(temperatureInput)
                      const next = Number.isFinite(parsed)
                        ? Math.round(
                            Math.max(0, Math.min(1.5, parsed)) * 100,
                          ) / 100
                        : DEFAULT_TEMPERATURE
                      setTemperature(next)
                      setTemperatureInput(next.toFixed(2))
                    }}
                    className="w-16 px-1.5 py-0.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 text-center focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    data-temperature-reset="1"
                    onClick={() => {
                      setTemperature(DEFAULT_TEMPERATURE)
                      setTemperatureInput(DEFAULT_TEMPERATURE.toFixed(2))
                    }}
                    disabled={Math.abs(temperature - DEFAULT_TEMPERATURE) < 0.001}
                    title="Khôi phục mặc định (0.30)"
                    aria-label="Khôi phục mặc định (0.30)"
                    className="!min-h-0 p-1 rounded-md text-slate-500 hover:text-indigo-600 dark:text-zinc-400 dark:hover:text-indigo-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800 disabled:opacity-35 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {mode === 'ln_vn' && (
                <div className="pt-2.5 border-t border-slate-100 dark:border-zinc-800 flex items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="font-semibold text-slate-700 dark:text-zinc-200">
                      Lõi quy tắc Chuẩn xuất bản (XML)
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed">
                      Mặc định dùng bản lõi tinh gọn (~2.100 token, giữ đủ xưng hô, kính ngữ và rào chắn tiếng Việt). Bật tùy chọn này nếu bạn muốn đính kèm nguyên tệp <code>master_prompt_vn.xml</code> đầy đủ (~42.900 token).
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-1.5 shrink-0 pt-0.5 cursor-pointer font-medium text-slate-700 dark:text-zinc-200">
                    <input
                      type="checkbox"
                      data-use-full-master-xml-toggle="1"
                      checked={Boolean(hybridCfg.use_full_master_xml)}
                      onChange={(e) =>
                        void updateHybridConfig({
                          ...hybridCfg,
                          use_full_master_xml: e.target.checked,
                        })
                      }
                      className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                    />
                    <span>Bản đầy đủ</span>
                  </label>
                </div>
              )}

              {(mode === 'freeform' || mode === 'hybrid') && (
                <div className="space-y-2.5 pt-3 border-t border-slate-100 dark:border-zinc-800">
                  <div className="font-semibold text-slate-700 dark:text-zinc-200">
                    Khối ngữ cảnh gửi kèm:
                  </div>
                  <div className="flex flex-wrap items-center gap-4">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={hybridCfg.use_glossary}
                        onChange={(e) =>
                          void updateHybridConfig({
                            ...hybridCfg,
                            use_glossary: e.target.checked,
                          })
                        }
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      Thuật ngữ
                    </label>

                    {mode === 'hybrid' && (
                      <>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={hybridCfg.use_characters}
                            onChange={(e) =>
                              void updateHybridConfig({
                                ...hybridCfg,
                                use_characters: e.target.checked,
                              })
                            }
                            className="rounded border-slate-300 text-indigo-600"
                          />
                          Nhân vật
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={hybridCfg.use_relationships}
                            onChange={(e) =>
                              void updateHybridConfig({
                                ...hybridCfg,
                                use_relationships: e.target.checked,
                              })
                            }
                            className="rounded border-slate-300 text-indigo-600"
                          />
                          Xưng hô
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={hybridCfg.use_subarc}
                            onChange={(e) =>
                              void updateHybridConfig({
                                ...hybridCfg,
                                use_subarc: e.target.checked,
                              })
                            }
                            className="rounded border-slate-300 text-indigo-600"
                          />
                          Diễn biến nhánh
                        </label>
                      </>
                    )}

                    <label
                      className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-300"
                      title="Tự động bổ sung nhận định ngắn về sắc thái chương để AI bắt đúng nhịp câu"
                    >
                      <input
                        type="checkbox"
                        data-use-chapter-tone-toggle="1"
                        checked={Boolean(hybridCfg.use_chapter_tone)}
                        onChange={(e) =>
                          void updateHybridConfig({
                            ...hybridCfg,
                            use_chapter_tone: e.target.checked,
                          })
                        }
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      <span>Tự bắt nhịp sắc thái chương</span>
                    </label>
                  </div>

                  <label
                    className="inline-flex items-center gap-1.5 pt-1"
                    title="Số câu cuối của bản dịch chương trước được gửi kèm cho AI để giữ liền mạch cốt truyện và văn phong"
                  >
                    <span>Số dòng ngữ cảnh nối tiếp:</span>
                    <HelpCircle className="w-3.5 h-3.5 text-slate-400 cursor-help" />
                    <input
                      type="number"
                      min={0}
                      max={50}
                      value={hybridCfg.rolling_context_lines}
                      onChange={(e) =>
                        void updateHybridConfig(
                          {
                            ...hybridCfg,
                            rolling_context_lines: Math.max(
                              0,
                              Math.min(50, Number(e.target.value) || 0),
                            ),
                          },
                          350,
                        )
                      }
                      className="w-16 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-center"
                    />
                  </label>
                </div>
              )}

              {(mode === 'freeform' || mode === 'hybrid') && (
                <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-1.5">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400">
                    Đoạn văn phong mẫu (200–300 từ, tùy chọn — dán đoạn bạn đã dịch ưng ý để AI giữ đúng nhịp văn)
                  </label>
                  <textarea
                    rows={4}
                    data-style-sample-input="1"
                    value={hybridCfg.style_sample ?? ''}
                    onChange={(e) =>
                      void updateHybridConfig(
                        {
                          ...hybridCfg,
                          style_sample: e.target.value,
                        },
                        500,
                      )
                    }
                    placeholder="Dán đoạn mẫu thể hiện văn phong mong muốn..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-sm leading-relaxed resize-y focus:outline-none focus:ring-2 focus:ring-indigo-500/35"
                  />
                </div>
              )}
            </div>

            <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end">
              <button
                type="button"
                onClick={() => setOptionsOpen(false)}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
              >
                Xong
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Modal 3: Xem gói Prompt (Dịch qua Web) */}
      {webPreviewOpen && webPrompt && (
        <div
          data-web-prompt-preview-modal="1"
          onClick={() => setWebPreviewOpen(false)}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate">
                  Xem trước gói Prompt — #{webPrompt.chapter_index}
                  {webPrompt.chapter_title ? ` ${webPrompt.chapter_title}` : ''}
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {webPrompt.combined_prompt.length.toLocaleString('vi-VN')} ký tự · ~
                  {webPrompt.estimated_tokens.toLocaleString('vi-VN')} token
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    void copyTextToClipboard(
                      webPrompt.combined_prompt,
                      'combined_modal',
                      'toàn bộ gói Prompt',
                    )
                  }
                  className="!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Sao chép toàn bộ
                </button>
                <button
                  type="button"
                  onClick={() => setWebPreviewOpen(false)}
                  aria-label="Đóng"
                  className="!min-h-0 p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            {webPrompt.token_breakdown && (
              <div
                data-web-prompt-token-breakdown="1"
                className="shrink-0 px-5 py-2.5 border-b border-slate-200 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-900/80 grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]"
              >
                <div className="px-2.5 py-1.5 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-950/70">
                  <div className="text-slate-500 dark:text-zinc-400 truncate">
                    System / Core XML
                  </div>
                  <div className="font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                    ~{webPrompt.token_breakdown.core_xml_tokens.toLocaleString('vi-VN')} tok
                    <span className="ml-1 font-sans font-normal text-[10px] text-slate-400">
                      ({webPrompt.token_breakdown.core_profile === 'full'
                        ? 'đầy đủ'
                        : webPrompt.token_breakdown.core_profile === 'compact'
                          ? 'lõi gọn'
                          : 'cấu trúc'})
                    </span>
                  </div>
                </div>
                <div className="px-2.5 py-1.5 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-950/70">
                  <div className="text-slate-500 dark:text-zinc-400 truncate">
                    Tài liệu tham chiếu ({webPrompt.token_breakdown.reference_files_used.length})
                  </div>
                  <div className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                    ~{webPrompt.token_breakdown.reference_tokens.toLocaleString('vi-VN')} tok
                  </div>
                </div>
                <div className="px-2.5 py-1.5 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-950/70">
                  <div className="text-slate-500 dark:text-zinc-400 truncate">
                    Ngữ cảnh truyện
                  </div>
                  <div className="font-mono font-semibold text-amber-700 dark:text-amber-300">
                    ~{webPrompt.token_breakdown.book_context_tokens.toLocaleString('vi-VN')} tok
                  </div>
                </div>
                <div className="px-2.5 py-1.5 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-950/70">
                  <div className="text-slate-500 dark:text-zinc-400 truncate">
                    Nội dung chương
                  </div>
                  <div className="font-mono font-semibold text-slate-800 dark:text-zinc-100">
                    ~{webPrompt.token_breakdown.chapter_tokens.toLocaleString('vi-VN')} tok
                  </div>
                </div>
              </div>
            )}
            <div className="flex-1 min-h-0 overflow-y-auto p-4 bg-slate-50 dark:bg-zinc-950">
              <pre className="text-xs font-mono leading-relaxed whitespace-pre-wrap text-slate-800 dark:text-zinc-200">
                {webPrompt.combined_prompt}
              </pre>
            </div>
            <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex items-center justify-end">
              <button
                type="button"
                onClick={() => setWebPreviewOpen(false)}
                className="px-4 py-1.5 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Debug Context Modal */}
      {debugChapter && (
        <DebugContextModal
          chapter={debugChapter}
          mode={mode}
          hybridConfig={hybridCfg}
          onClose={() => setDebugChapter(null)}
          onEnableGlossary={async () => {
            await updateHybridConfig({ ...hybridCfg, use_glossary: true })
            notify('Đã bật nạp Thuật ngữ cho bộ truyện này.')
          }}
        />
      )}

      {/* Scan & Mask Modal */}
      {maskChapter && (
        <SensitiveMaskModal
          chapter={maskChapter}
          seriesId={selectedSeries.id}
          mode={mode}
          temperature={temperature}
          hybridConfig={hybridCfg}
          onClose={() => setMaskChapter(null)}
          onAppliedAndRetranslated={(msg) => {
            notify(msg)
            void loadStatus('keep')
          }}
        />
      )}

      {/* Sensitive Masks Manager Modal */}
      {masksDrawerOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <span className="font-bold text-sm text-slate-900 dark:text-zinc-100">
                Quản lý Kho từ nhạy cảm
              </span>
              <button
                type="button"
                onClick={() => setMasksDrawerOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 overflow-y-auto">
              <SensitiveMasksManager defaultSeries={selectedSeries} />
            </div>
          </div>
        </div>
      )}

      {/* Context Conflict Warning Modal */}
      {conflictModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-amber-300 dark:border-amber-500/40 shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-amber-200/70 dark:border-amber-500/20 bg-amber-50/70 dark:bg-amber-500/10 flex items-center gap-2.5">
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
              <h3 className="text-sm font-bold text-amber-950 dark:text-amber-200">
                Cảnh báo xung đột ngữ cảnh đang chạy nền
              </h3>
            </div>
            <div className="p-5 space-y-3 text-xs text-slate-700 dark:text-zinc-300 leading-relaxed">
              <p>
                Tập này đang chạy dịch thuật ngữ hoặc phân tích nhân vật — dịch
                ngay có thể thiếu ngữ cảnh. Bạn muốn đợi xong hay vẫn chạy tiếp?
              </p>
              <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 divide-y divide-slate-200 dark:divide-zinc-800">
                {conflictModal.conflictingJobs.map((j) => (
                  <div
                    key={j.job_id}
                    className="px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                        {j.title}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                        {j.message || 'Đang xử lý...'}
                      </div>
                    </div>
                    {j.progress_total > 0 && (
                      <span className="font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 shrink-0">
                        {j.progress_current}/{j.progress_total}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-slate-100 dark:border-zinc-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConflictModal(null)}
                className="px-4 py-2 rounded-xl text-xs font-semibold border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Đợi chạy xong
              </button>
              <button
                type="button"
                onClick={() => {
                  const flag = conflictModal.onlyFailedOrBlocked
                  setConflictModal(null)
                  void executeStart(flag)
                }}
                className="px-4 py-2 rounded-xl text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white cursor-pointer"
              >
                Vẫn chạy tiếp
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
