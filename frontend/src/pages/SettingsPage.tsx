import {
  Activity,
  ArrowDown,
  ArrowUp,
  Brain,
  CheckCircle2,
  Cpu,
  Edit3,
  FileCode2,
  FlaskConical,
  Globe,
  KeyRound,
  Palette,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Wifi,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LanSettingsPanel } from '../components/LanSettingsPanel'
import { ModelCombobox } from '../components/ModelCombobox'
import { NlpDictModal } from '../components/NlpDictModal'
import { ReferencePacksManager } from '../components/ReferencePacksManager'
import { SensitiveMasksManager } from '../components/SensitiveMasksManager'
import {
  type AppearanceSettings,
  DEFAULT_APPEARANCE,
  FONT_PRESETS,
  FONT_SCALE_OPTIONS,
  THEME_PRESETS,
} from '../lib/appearance'
import {
  activateTaskModelProfile,
  createApiKey,
  createPreset,
  createTaskModelProfile,
  deleteApiKey,
  deletePreset,
  deleteTaskModelProfile,
  discoverLiveModels,
  extractErrorMessage,
  fetchAgyStatus,
  fetchAiSources,
  fetchApiKeys,
  fetchModelConfig,
  fetchModelThinkingOverrides,
  fetchPresets,
  fetchQuotaStatus,
  fetchTaskModelProfiles,
  resetQuota,
  seedDefaultPresets,
  testLiveModel,
  updateAiSources,
  updateApiKey,
  updateModelConfig,
  updateModelThinkingOverrides,
  updatePreset,
  updateTaskModelProfile,
} from '../lib/api'
import { invalidateCachePrefix } from '../lib/viewCache'
import type {
  AgyStatusResponse,
  AiProviderChoice,
  AiSourcesConfig,
  ApiKeyItem,
  AppNotification,
  DiscoveredModelItem,
  GlobalSaveState,
  ModelLimitItem,
  ModelTestResponse,
  PresetSourceLang,
  PromptPreset,
  PromptPresetPayload,
  QuotaSlot,
  QuotaSlotState,
  QuotaSummary,
  Series,
  TaskModelAssignment,
  TaskModelKey,
  TaskModelProfile,
  ThinkingLevel,
  TranslationMode,
} from '../types'
import {
  formatModelOptionLabel,
  getSupportedThinkingLevels,
  MODE_META,
  RECOMMENDED_MODEL_IDS,
  RECOMMENDED_MODELS,
  TASK_MODEL_META,
  THINKING_LEVEL_META,
} from '../types'

type SettingsTab =
  | 'appearance'
  | 'ai_sources'
  | 'lan'
  | 'presets'
  | 'masks'
  | 'references'

type AiSourceSubTab = 'gemini_api' | 'agy_cli' | 'web_translate'

const QUOTA_BADGE: Record<QuotaSlotState, { label: string; cls: string }> = {
  ready: {
    label: 'Sẵn sàng',
    cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
  },
  cooldown: {
    label: 'Tạm nghỉ',
    cls: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
  },
  daily_exhausted: {
    label: 'Hết hạn ngày',
    cls: 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300',
  },
  session_disabled: {
    label: 'Tạm khóa phiên',
    cls: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200',
  },
}

const PRESET_LANG_LABELS: Record<PresetSourceLang, string> = {
  ja: 'Tiếng Nhật',
  zh: 'Tiếng Trung',
  ko: 'Tiếng Hàn',
  en: 'Tiếng Anh',
  any: 'Đa ngôn ngữ',
}

interface SettingsPageProps {
  selectedSeries?: Series | null
  appearance: AppearanceSettings
  onChangeAppearance: (next: AppearanceSettings) => void
  resetToAppearanceToken?: number
  onViewportLockChange?: (locked: boolean) => void
  onSaveStateChange?: (state: GlobalSaveState) => void
  onNotifySystem?: (
    item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      dedupeKey?: string
    },
  ) => void
}

export function SettingsPage({
  selectedSeries = null,
  appearance,
  onChangeAppearance,
  resetToAppearanceToken = 0,
  onViewportLockChange,
  onNotifySystem,
}: SettingsPageProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>('appearance')
  const [aiSourceSubTab, setAiSourceSubTab] = useState<AiSourceSubTab>('gemini_api')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [nlpDictOpen, setNlpDictOpen] = useState(false)

  // Clicking "Cài đặt" in Sidebar / NavigationRail always returns to the first sub-tab (Giao diện hiển thị)
  useEffect(() => {
    setActiveTab('appearance')
  }, [resetToAppearanceToken])

  // Lock outer <main> viewport for Appearance (1-screen fit), Sensitive Masks, and Reference Packs
  useEffect(() => {
    const locked =
      activeTab === 'appearance' ||
      activeTab === 'masks' ||
      activeTab === 'references'
    onViewportLockChange?.(locked)
  }, [activeTab, onViewportLockChange])

  // AI Sources state (Gemini API options + Antigravity CLI + Web Translate)
  const [aiSources, setAiSources] = useState<AiSourcesConfig>({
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
  })
  const [savingAiSources, setSavingAiSources] = useState(false)
  const [agyStatus, setAgyStatus] = useState<AgyStatusResponse | null>(null)
  const [probingAgy, setProbingAgy] = useState(false)
  const [agyAutoProbed, setAgyAutoProbed] = useState(false)

  // API keys state
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([])
  const [newKeyName, setNewKeyName] = useState('')
  const [newKeyValue, setNewKeyValue] = useState('')
  const [addingKey, setAddingKey] = useState(false)

  // Models state
  const [models, setModels] = useState<string[]>([])
  const [modelLimits, setModelLimits] = useState<
    Record<string, ModelLimitItem>
  >({})
  const [modelDisplayNames, setModelDisplayNames] = useState<
    Record<string, string>
  >({})
  const [highlightedSection, setHighlightedSection] = useState<string | null>(
    null,
  )
  const highlightTimerRef = useRef<number | null>(null)

  const jumpToSection = useCallback((sectionId: string) => {
    const el = document.getElementById(`settings-sec-${sectionId}`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    setHighlightedSection(sectionId)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedSection(null)
      highlightTimerRef.current = null
    }, 1000)
  }, [])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])
  const [newModelInput, setNewModelInput] = useState('')
  const [savingModels, setSavingModels] = useState(false)
  const [discoveringModels, setDiscoveringModels] = useState(false)
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModelItem[]>([])
  const [discoveredByKey, setDiscoveredByKey] = useState<string | null>(null)
  const [testingModelId, setTestingModelId] = useState<string | null>(null)
  const [modelTestResults, setModelTestResults] = useState<
    Record<string, ModelTestResponse>
  >({})
  const [modelThinkingSupport, setModelThinkingSupport] = useState<
    Record<string, ThinkingLevel[]>
  >({})
  const [modelThinkingOverrides, setModelThinkingOverrides] = useState<
    Record<string, ThinkingLevel[]>
  >({})
  const [savingThinkingFor, setSavingThinkingFor] = useState<string | null>(null)
  const [taskProfiles, setTaskProfiles] = useState<TaskModelProfile[]>([])
  const [activeProfileId, setActiveProfileId] = useState<string>('custom')
  const [taskModels, setTaskModels] = useState<
    Record<TaskModelKey, TaskModelAssignment>
  >({
    glossary_translate: {
      primary: 'gemini-3.5-flash-lite',
      fallbacks: [
        'gemini-3.1-flash-lite',
        'gemini-3-flash',
        'gemini-flash-lite-latest',
      ],
    },
    continuity_map: {
      primary: 'gemini-3.5-flash-lite',
      fallbacks: ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest'],
    },
    continuity_reduce: {
      primary: 'gemini-3.6-flash',
      fallbacks: ['gemini-3.8-flash', 'gemini-flash-latest'],
    },
    translate_main: {
      primary: 'gemini-3.8-flash',
      fallbacks: [
        'gemini-3.6-flash',
        'gemini-4-hydrogen',
        'gemini-flash-latest',
      ],
    },
    sensitive_scan: {
      primary: 'gemini-3.1-flash-lite',
      fallbacks: ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest'],
    },
    proofread_retranslate: {
      primary: 'gemini-3.8-flash',
      fallbacks: ['gemini-3.6-flash', 'gemini-flash-latest'],
    },
  })
  const [savingTaskModels, setSavingTaskModels] = useState(false)
  const [profileBusy, setProfileBusy] = useState(false)
  const [newProfileModalOpen, setNewProfileModalOpen] = useState(false)
  const [newProfileName, setNewProfileName] = useState('')
  const [renameMode, setRenameMode] = useState(false)
  const [renameValue, setRenameValue] = useState('')

  const allModelChoices = useMemo(
    () =>
      Array.from(
        new Set([
          ...models,
          ...RECOMMENDED_MODEL_IDS,
          ...discoveredModels.map((m) => m.id),
        ]),
      ),
    [models, discoveredModels],
  )

  // Quota state
  const [quotaSlots, setQuotaSlots] = useState<QuotaSlot[]>([])
  const [quotaSummary, setQuotaSummary] = useState<QuotaSummary>({
    total: 0,
    active: 0,
    ready: 0,
    cooldown: 0,
    daily_exhausted: 0,
    session_disabled: 0,
  })
  const [autoRefresh, setAutoRefresh] = useState(true)

  // Presets state
  const [presets, setPresets] = useState<PromptPreset[]>([])
  const [presetModalOpen, setPresetModalOpen] = useState(false)
  const [editingPreset, setEditingPreset] = useState<PromptPreset | null>(null)
  const [presetForm, setPresetForm] = useState<PromptPresetPayload>({
    name: '',
    description: '',
    source_lang: 'ja',
    mode: 'hybrid',
    content: '',
    role_prompt: '',
    task_prompt: '',
    style_prompt: '',
  })
  const [savingPreset, setSavingPreset] = useState(false)

  const notify = (msg: string) => {
    onNotifySystem?.({
      level: 'success',
      title: 'Cài đặt',
      message: msg,
    })
  }

  const refreshQuota = useCallback(async () => {
    try {
      const data = await fetchQuotaStatus()
      setQuotaSlots(data.slots)
      setQuotaSummary(data.summary)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }, [])

  const applyProfilesResponse = useCallback(
    (res: { active_profile_id: string; profiles: TaskModelProfile[] }) => {
      setTaskProfiles(res.profiles)
      setActiveProfileId(res.active_profile_id)
      const active =
        res.profiles.find((p) => p.id === res.active_profile_id) ??
        res.profiles[0]
      if (active?.tasks) {
        setTaskModels(active.tasks)
      }
    },
    [],
  )

  const loadAll = useCallback(async () => {
    setErrorMsg(null)
    try {
      const [
        keysData,
        modelsData,
        profilesData,
        quotaData,
        presetsData,
        sourcesData,
        thinkingData,
      ] = await Promise.all([
        fetchApiKeys(),
        fetchModelConfig(),
        fetchTaskModelProfiles(),
        fetchQuotaStatus(),
        fetchPresets(),
        fetchAiSources(),
        fetchModelThinkingOverrides().catch(() => ({
          overrides: {},
          merged: {},
        })),
      ])
      setApiKeys(keysData)
      setModels(modelsData.models)
      setModelLimits(modelsData.model_limits)
      setModelDisplayNames((prev) => ({
        ...prev,
        ...(modelsData.display_names ?? {}),
        ...(profilesData.display_names ?? {}),
      }))
      setModelThinkingOverrides(thinkingData.overrides ?? {})
      setModelThinkingSupport(
        thinkingData.merged ??
          modelsData.model_thinking_support ??
          profilesData.model_thinking_support ??
          {},
      )
      applyProfilesResponse(profilesData)
      setQuotaSlots(quotaData.slots)
      setQuotaSummary(quotaData.summary)
      setPresets(presetsData)
      setAiSources(sourcesData)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }, [applyProfilesResponse])

  const handleProbeAgy = useCallback(async (customPath?: string) => {
    setProbingAgy(true)
    try {
      const res = await fetchAgyStatus(customPath)
      setAgyStatus(res)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setProbingAgy(false)
    }
  }, [])

  const handleSaveAiSources = async (nextOverride?: AiSourcesConfig) => {
    const payload = nextOverride ?? aiSources
    setSavingAiSources(true)
    setErrorMsg(null)
    try {
      const saved = await updateAiSources(payload)
      setAiSources(saved)
      invalidateCachePrefix('ai-sources')
      notify('Đã lưu cấu hình Model & API.')
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingAiSources(false)
    }
  }

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // Unified Escape key handler for SettingsPage Preset Modal
  useEffect(() => {
    if (!presetModalOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingPreset) setPresetModalOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [presetModalOpen, savingPreset])

  const handleToggleModelThinkingLevel = async (
    modelId: string,
    level: Exclude<ThinkingLevel, 'auto'>,
  ) => {
    const key = modelId.trim().toLowerCase()
    if (!key) return
    const currentLevels = getSupportedThinkingLevels(
      modelId,
      modelThinkingSupport,
    ).filter((l): l is Exclude<ThinkingLevel, 'auto'> => l !== 'auto')
    const order: Array<Exclude<ThinkingLevel, 'auto'>> = [
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
    ]
    const nextLevels = currentLevels.includes(level)
      ? currentLevels.filter((l) => l !== level)
      : order.filter((l) => currentLevels.includes(l) || l === level)
    const nextOverrides: Record<string, string[]> = {
      ...modelThinkingOverrides,
      [key]: nextLevels,
    }
    setSavingThinkingFor(key)
    setErrorMsg(null)
    try {
      const res = await updateModelThinkingOverrides(nextOverrides)
      setModelThinkingOverrides(res.overrides)
      setModelThinkingSupport(res.merged)
      invalidateCachePrefix('task-models:')
      window.dispatchEvent(new Event('ln-studio-task-models-updated'))
      notify(
        `Đã cập nhật mức suy nghĩ hỗ trợ cho ${formatModelOptionLabel(modelId, modelDisplayNames)}.`,
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingThinkingFor(null)
    }
  }

  useEffect(() => {
    if (
      activeTab === 'ai_sources' &&
      aiSourceSubTab === 'agy_cli' &&
      !agyAutoProbed &&
      !probingAgy
    ) {
      setAgyAutoProbed(true)
      void handleProbeAgy(aiSources.agy_path)
    }
  }, [activeTab, aiSourceSubTab, agyAutoProbed, probingAgy, handleProbeAgy, aiSources.agy_path])

  // Real-time polling when on Nguồn AI -> Gemini API sub-tab
  useEffect(() => {
    if (activeTab !== 'ai_sources' || aiSourceSubTab !== 'gemini_api' || !autoRefresh) return
    const timer = window.setInterval(() => {
      void refreshQuota()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [activeTab, aiSourceSubTab, autoRefresh, refreshQuota])

  // ---------- API Key Handlers ----------

  const handleAddKey = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newKeyName.trim() || !newKeyValue.trim()) return
    setAddingKey(true)
    setErrorMsg(null)
    try {
      const created = await createApiKey({
        name: newKeyName.trim(),
        api_key: newKeyValue.trim(),
        is_active: true,
      })
      setApiKeys((prev) => [...prev, created])
      setNewKeyName('')
      setNewKeyValue('')
      notify(`Đã thêm API Key "${created.name}".`)
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setAddingKey(false)
    }
  }

  const handleToggleKey = async (item: ApiKeyItem) => {
    setErrorMsg(null)
    try {
      const updated = await updateApiKey(item.id, {
        is_active: !item.is_active,
      })
      setApiKeys((prev) =>
        prev.map((k) => (k.id === updated.id ? updated : k)),
      )
      notify(
        `API Key "${updated.name}" đã chuyển sang ${updated.is_active ? 'Hoạt động' : 'Tạm tắt'}.`,
      )
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleDeleteKey = async (item: ApiKeyItem) => {
    if (!window.confirm(`Xóa API Key "${item.name}"?`)) return
    setErrorMsg(null)
    try {
      await deleteApiKey(item.id)
      setApiKeys((prev) => prev.filter((k) => k.id !== item.id))
      notify(`Đã xóa API Key "${item.name}".`)
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  // ---------- Model Config Handlers ----------

  const handleAddModel = (candidate?: string) => {
    const cleaned = (candidate ?? newModelInput).trim()
    if (!cleaned) return
    if (models.includes(cleaned)) {
      notify(`Model "${cleaned}" đã có trong danh sách.`)
      return
    }
    setModels((prev) => [...prev, cleaned])
    setModelLimits((prev) => ({
      ...prev,
      [cleaned]: prev[cleaned] ?? prev.default ?? { rpm: 10, rpd: 250 },
    }))
    if (!candidate) setNewModelInput('')
  }

  const moveModel = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta
    if (nextIdx < 0 || nextIdx >= models.length) return
    const copy = [...models]
    const [picked] = copy.splice(index, 1)
    copy.splice(nextIdx, 0, picked)
    setModels(copy)
  }

  const removeModel = (modelId: string) => {
    setModels((prev) => prev.filter((m) => m !== modelId))
  }

  const updateModelLimitField = (
    modelId: string,
    field: 'rpm' | 'rpd',
    value: number,
  ) => {
    setModelLimits((prev) => ({
      ...prev,
      [modelId]: {
        ...(prev[modelId] ?? { rpm: 10, rpd: 250 }),
        [field]: Math.max(1, value || 1),
      },
    }))
  }

  const handleSaveModels = async () => {
    const cleaned = models.map((m) => m.trim()).filter(Boolean)
    if (cleaned.length === 0) {
      setErrorMsg('Cần ít nhất một model trong danh sách ưu tiên.')
      return
    }
    setSavingModels(true)
    setErrorMsg(null)
    try {
      const saved = await updateModelConfig({
        models: cleaned,
        model_limits: modelLimits,
      })
      setModels(saved.models)
      setModelLimits(saved.model_limits)
      notify('Đã lưu thứ tự ưu tiên model và giới hạn tham chiếu.')
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingModels(false)
    }
  }

  const activeTaskProfile =
    taskProfiles.find((p) => p.id === activeProfileId) ??
    taskProfiles[0] ??
    null

  const isTaskModelsDirty = Boolean(
    activeTaskProfile &&
      JSON.stringify(taskModels) !== JSON.stringify(activeTaskProfile.tasks),
  )

  const handleSaveTaskProfile = async () => {
    if (!activeTaskProfile) return
    setSavingTaskModels(true)
    setErrorMsg(null)
    try {
      const res = await updateTaskModelProfile(activeTaskProfile.id, {
        tasks: taskModels,
      })
      applyProfilesResponse(res)
      invalidateCachePrefix('task-models:')
      notify(`Đã lưu hồ sơ phân bổ Model “${activeTaskProfile.name}”.`)
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingTaskModels(false)
    }
  }

  const handleRevertTaskProfile = () => {
    if (!activeTaskProfile) return
    setTaskModels(activeTaskProfile.tasks)
    notify(`Đã hoàn tác các thay đổi chưa lưu của hồ sơ “${activeTaskProfile.name}”.`)
  }

  const handleActivateTaskProfile = async (profile: TaskModelProfile) => {
    if (profile.id === activeProfileId || profileBusy) return
    if (
      isTaskModelsDirty &&
      !window.confirm(
        `Hồ sơ hiện tại đang có thay đổi chưa lưu. Chuyển sang “${profile.name}” và bỏ các thay đổi chưa lưu?`,
      )
    ) {
      return
    }
    // Anchor #settings-sec-task-routing viewport position so quota refresh or state change NEVER jumps scroll!
    const mainScroller = document.querySelector<HTMLElement>('[data-main-scroll="1"]')
    const cardEl = document.getElementById('settings-sec-task-routing')
    const beforeTop = cardEl ? cardEl.getBoundingClientRect().top : null
    const restoreAnchor = () => {
      if (!mainScroller || !cardEl || beforeTop === null) return
      const afterTop = cardEl.getBoundingClientRect().top
      const delta = afterTop - beforeTop
      if (Math.abs(delta) > 1) {
        mainScroller.scrollTop = Math.max(0, mainScroller.scrollTop + delta)
      }
    }

    setProfileBusy(true)
    setErrorMsg(null)
    setRenameMode(false)
    try {
      const res = await activateTaskModelProfile(profile.id)
      applyProfilesResponse(res)
      notify(`Đang áp dụng hồ sơ “${profile.name}”.`)
      window.requestAnimationFrame(restoreAnchor)
      await refreshQuota()
      window.requestAnimationFrame(restoreAnchor)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setProfileBusy(false)
    }
  }

  const handleCreateTaskProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = newProfileName.trim()
    if (!trimmed) return
    setProfileBusy(true)
    setErrorMsg(null)
    try {
      const res = await createTaskModelProfile({
        name: trimmed,
        tasks: taskModels,
      })
      applyProfilesResponse(res)
      setNewProfileName('')
      setNewProfileModalOpen(false)
      notify(`Đã tạo và áp dụng hồ sơ mới “${trimmed}”.`)
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setProfileBusy(false)
    }
  }

  const handleConfirmRenameProfile = async () => {
    if (!activeTaskProfile) return
    const trimmed = renameValue.trim()
    if (!trimmed) return
    setProfileBusy(true)
    setErrorMsg(null)
    try {
      const res = await updateTaskModelProfile(activeTaskProfile.id, {
        name: trimmed,
      })
      applyProfilesResponse(res)
      setRenameMode(false)
      notify(`Đã đổi tên hồ sơ thành “${trimmed}”.`)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setProfileBusy(false)
    }
  }

  const handleDeleteTaskProfile = async () => {
    if (!activeTaskProfile || activeTaskProfile.is_builtin) return
    if (
      !window.confirm(
        `Xóa hồ sơ phân bổ Model “${activeTaskProfile.name}”? Thao tác không thể hoàn tác.`,
      )
    ) {
      return
    }
    setProfileBusy(true)
    setErrorMsg(null)
    try {
      const res = await deleteTaskModelProfile(activeTaskProfile.id)
      applyProfilesResponse(res)
      setRenameMode(false)
      notify(`Đã xóa hồ sơ “${activeTaskProfile.name}”.`)
      void refreshQuota()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setProfileBusy(false)
    }
  }

  const handleDiscoverModels = async () => {
    setDiscoveringModels(true)
    setErrorMsg(null)
    try {
      const res = await discoverLiveModels()
      setDiscoveredModels(res.models)
      setDiscoveredByKey(res.key_used)
      if (res.models.length > 0) {
        setModelDisplayNames((prev) => {
          const next = { ...prev }
          for (const dm of res.models) {
            const label = (dm.display_name || '').trim()
            if (label && label.toLowerCase() !== dm.id.toLowerCase()) {
              next[dm.id] = label
            }
          }
          return next
        })
        invalidateCachePrefix('task-models')
      }
      notify(
        `Đã tải ${res.models.length} model từ Gemini API (qua khóa ${res.key_used}).`,
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setDiscoveringModels(false)
    }
  }

  const handleTestModel = async (modelId: string) => {
    const trimmed = modelId.trim()
    if (!trimmed) return
    setTestingModelId(trimmed)
    setErrorMsg(null)
    try {
      const res = await testLiveModel(trimmed)
      setModelTestResults((prev) => ({ ...prev, [trimmed]: res }))
      if (res.ok) {
        notify(
          `Model ${trimmed} hoạt động tốt (${res.latency_ms}ms qua ${res.key_used}).`,
        )
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setTestingModelId(null)
    }
  }

  // ---------- Quota Handlers ----------

  const handleResetQuota = async (slotId?: string) => {
    setErrorMsg(null)
    try {
      await resetQuota(slotId)
      await refreshQuota()
      notify(
        slotId
          ? `Đã đặt lại hạn mức cho lượt gọi ${slotId}.`
          : 'Đã đặt lại toàn bộ bảng hạn mức gọi API.',
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  // ---------- Preset Handlers ----------

  const openCreatePreset = () => {
    setEditingPreset(null)
    setPresetForm({
      name: '',
      description: '',
      source_lang: 'ja',
      mode: 'hybrid',
      content: '',
      role_prompt: '',
      task_prompt: '',
      style_prompt: '',
    })
    setPresetModalOpen(true)
  }

  const openEditPreset = (preset: PromptPreset) => {
    setEditingPreset(preset)
    setPresetForm({
      name: preset.name,
      description: preset.description || '',
      source_lang: preset.source_lang,
      mode: preset.mode,
      content: preset.content,
      role_prompt: preset.role_prompt || '',
      task_prompt: preset.task_prompt || '',
      style_prompt: preset.style_prompt || '',
    })
    setPresetModalOpen(true)
  }

  const handleSavePreset = async (e: React.FormEvent) => {
    e.preventDefault()
    const hasAnyPart = Boolean(
      presetForm.role_prompt?.trim() ||
        presetForm.task_prompt?.trim() ||
        presetForm.style_prompt?.trim() ||
        presetForm.content?.trim(),
    )
    if (!presetForm.name.trim() || !hasAnyPart) {
      setErrorMsg(
        'Vui lòng nhập tên Prompt mẫu và ít nhất một trong 3 phần Vai trò, Nhiệm vụ hoặc Văn phong.',
      )
      return
    }
    setSavingPreset(true)
    setErrorMsg(null)
    try {
      if (editingPreset) {
        const updated = await updatePreset(editingPreset.id, presetForm)
        setPresets((prev) =>
          prev.map((p) => (p.id === updated.id ? updated : p)),
        )
        notify(`Đã cập nhật Prompt mẫu “${updated.name}”.`)
      } else {
        const created = await createPreset(presetForm)
        setPresets((prev) => [...prev, created])
        notify(`Đã tạo Prompt mẫu “${created.name}”.`)
      }
      setPresetModalOpen(false)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingPreset(false)
    }
  }

  const handleDeletePreset = async (preset: PromptPreset) => {
    if (!window.confirm(`Xóa Prompt mẫu “${preset.name}”?`)) return
    setErrorMsg(null)
    try {
      await deletePreset(preset.id)
      setPresets((prev) => prev.filter((p) => p.id !== preset.id))
      notify(`Đã xóa Prompt mẫu “${preset.name}”.`)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleRestoreDefaults = async () => {
    setErrorMsg(null)
    try {
      const res = await seedDefaultPresets()
      setPresets(res.presets)
      notify(
        res.inserted > 0
          ? `Đã khôi phục ${res.inserted} Prompt mẫu mặc định.`
          : 'Tất cả các Prompt mẫu mặc định đều đã có sẵn.',
      )
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof KeyRound }> =
    [
      { id: 'appearance', label: 'Giao diện hiển thị', icon: Palette },
      { id: 'ai_sources', label: 'Model & API', icon: Cpu },
      { id: 'lan', label: 'Điện thoại (LAN)', icon: Wifi },
      { id: 'presets', label: 'Prompt mẫu', icon: Sparkles },
      { id: 'masks', label: 'Kho từ nhạy cảm', icon: ShieldAlert },
      { id: 'references', label: 'Tài liệu tham chiếu', icon: FileCode2 },
    ]

  const isLockedSubTab =
    activeTab === 'appearance' ||
    activeTab === 'masks' ||
    activeTab === 'references'

  return (
    <div
      className={
        isLockedSubTab
          ? 'w-full max-w-7xl mx-auto flex-1 min-h-0 flex flex-col px-4 sm:px-6 py-3.5 gap-3.5 overflow-hidden'
          : 'w-full max-w-7xl mx-auto px-4 sm:px-6 py-4 space-y-5'
      }
    >
      {/* Banners */}
      {errorMsg && (
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs">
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

      {/* 1-Row Sub-tabs + Từ điển NLP (7 items fit cleanly on 1 horizontal row at 100% even at 1280px with scrollbar) */}
      <div
        data-settings-tab-bar="1"
        className="shrink-0 flex flex-nowrap items-center justify-between gap-1 border-b border-slate-200 dark:border-zinc-800 pb-2.5 overflow-x-auto no-scrollbar"
      >
        <div className="flex flex-nowrap items-center gap-1 shrink-0">
          {tabs.map((tab) => {
            const Icon = tab.icon
            const active = activeTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                data-settings-subtab={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`!min-h-0 inline-flex items-center gap-1 px-2 xl:px-2.5 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{tab.label}</span>
                {tab.id === 'ai_sources' && quotaSummary.active > 0 && (
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded-full ${
                      active
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
                    }`}
                  >
                    {quotaSummary.ready}/{quotaSummary.active}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          data-settings-nlp-dict-btn="1"
          onClick={() => setNlpDictOpen(true)}
          title="Chỉnh sửa danh sách hậu tố ưu tiên & từ dừng khi đếm từ thuật ngữ (có lưu phiên bản khôi phục)"
          className="!min-h-0 inline-flex items-center gap-1 px-2 xl:px-2.5 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap shrink-0 border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:border-indigo-400 cursor-pointer"
        >
          <Brain className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          <span>Từ điển NLP</span>
        </button>
      </div>

      {/* TAB 0: APPEARANCE (GIAO DIỆN HIỂN THỊ — compact 1-screen Desktop layout, zero outer scroll) */}
      {activeTab === 'appearance' && (
        <div
          data-appearance-panel="1"
          className="flex-1 min-h-0 overflow-y-auto space-y-3.5"
        >
          {/* Theme Presets */}
          <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                  Bộ màu nền
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Chọn bảng màu dịu mắt cho quá trình dịch và hiệu đính dài.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  onChangeAppearance({ ...DEFAULT_APPEARANCE })
                  notify('Đã khôi phục cài đặt giao diện mặc định.')
                }}
                className="!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Khôi phục mặc định
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
              {THEME_PRESETS.map((preset) => {
                const active = appearance.themePreset === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() =>
                      onChangeAppearance({
                        ...appearance,
                        themePreset: preset.id,
                      })
                    }
                    className={`text-left p-2.5 rounded-xl border transition-all cursor-pointer space-y-2 ${
                      active
                        ? 'border-indigo-600 ring-2 ring-indigo-500/25 bg-indigo-50/40 dark:bg-indigo-500/10'
                        : 'border-slate-200 dark:border-zinc-700 hover:border-indigo-400'
                    }`}
                  >
                    <div
                      className="h-8 rounded-lg border px-2 py-1 flex items-center justify-between"
                      style={{
                        backgroundColor: preset.swatchBg,
                        borderColor: preset.isDark ? '#27272a' : '#cbd5e1',
                      }}
                    >
                      <div
                        className="h-5 w-11 rounded-md px-1.5 flex items-center text-[10px] font-bold"
                        style={{
                          backgroundColor: preset.swatchSurface,
                          color: preset.swatchText,
                        }}
                      >
                        Aa
                      </div>
                      <span
                        className="w-3.5 h-3.5 rounded-full"
                        style={{ backgroundColor: preset.swatchAccent }}
                      />
                    </div>
                    <div>
                      <div className="font-semibold text-xs text-slate-900 dark:text-zinc-100">
                        {preset.label}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400 leading-snug line-clamp-2">
                        {preset.desc}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 2-Column Balanced Grid: Left (Font Presets) | Right (Scale + Density + Icons) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-stretch">
            {/* Left: Font Presets */}
            <div className="lg:col-span-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-2.5 shadow-xs">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                  Phông chữ hiển thị
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Áp dụng trên toàn ứng dụng và khung soạn thảo bản dịch.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {FONT_PRESETS.map((fp) => {
                  const active = appearance.fontPreset === fp.id
                  return (
                    <button
                      key={fp.id}
                      type="button"
                      onClick={() =>
                        onChangeAppearance({
                          ...appearance,
                          fontPreset: fp.id,
                        })
                      }
                      className={`text-left p-2.5 rounded-xl border cursor-pointer transition-colors ${
                        active
                          ? 'border-indigo-600 bg-indigo-50/50 dark:bg-indigo-500/10'
                          : 'border-slate-200 dark:border-zinc-700 hover:border-indigo-400'
                      }`}
                    >
                      <div style={{ fontFamily: fp.previewFamily }}>
                        <div className="text-xs font-bold text-slate-900 dark:text-zinc-100">
                          {fp.label} — Tiếng Việt
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 line-clamp-1">
                          {fp.desc}
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Right: Scale + Density + Icons */}
            <div className="lg:col-span-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 flex flex-col justify-between gap-3.5 shadow-xs">
              <div className="space-y-2">
                <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                  Cỡ chữ giao diện
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {FONT_SCALE_OPTIONS.map((opt) => {
                    const active = appearance.fontScale === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          onChangeAppearance({
                            ...appearance,
                            fontScale: opt.value,
                          })
                        }
                        className={`px-3 py-2 rounded-xl text-xs font-semibold border cursor-pointer transition-colors ${
                          active
                            ? 'border-indigo-600 bg-indigo-600 text-white'
                            : 'border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-2">
                  <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    Mật độ bố cục
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        ['comfortable', 'Thoáng'],
                        ['compact', 'Gọn'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        onClick={() =>
                          onChangeAppearance({ ...appearance, density: val })
                        }
                        className={`px-3 py-2 rounded-xl text-xs font-semibold border cursor-pointer ${
                          appearance.density === val
                            ? 'border-indigo-600 bg-indigo-600 text-white'
                            : 'border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    Kích thước biểu tượng
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        ['normal', 'Vừa'],
                        ['large', 'Lớn'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        onClick={() =>
                          onChangeAppearance({ ...appearance, iconScale: val })
                        }
                        className={`px-3 py-2 rounded-xl text-xs font-semibold border cursor-pointer ${
                          appearance.iconScale === val
                            ? 'border-indigo-600 bg-indigo-600 text-white'
                            : 'border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 1: MODEL & API (Gemini API · Antigravity CLI · Dịch qua Web + Phân bổ 6 tác vụ) */}
      {activeTab === 'ai_sources' && (
        <div className="space-y-6">
          {/* Sticky Sub-tabs + Quick-Jump Bar (z-10 so NotificationPopover Portal at z-[70] always sits on top) */}
          <div className="sticky top-0 z-10 rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md px-4 py-3 shadow-xs space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'gemini_api', label: 'Gemini API', icon: KeyRound },
                    { id: 'agy_cli', label: 'Antigravity CLI', icon: Terminal },
                    { id: 'web_translate', label: 'Dịch qua Web', icon: Globe },
                  ] as const
                ).map((sub) => {
                  const SubIcon = sub.icon
                  const active = aiSourceSubTab === sub.id
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      data-ai-subtab={sub.id}
                      onClick={() => setAiSourceSubTab(sub.id)}
                      className={`!min-h-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
                        active
                          ? 'bg-indigo-600 text-white shadow-xs'
                          : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                      }`}
                    >
                      <SubIcon className="w-3.5 h-3.5" />
                      {sub.label}
                    </button>
                  )
                })}
              </div>

              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-500 dark:text-zinc-400 font-medium">
                  Nguồn mặc định:
                </span>
                <select
                  aria-label="Nguồn xử lý mặc định"
                  value={aiSources.default_provider}
                  onChange={(e) => {
                    const next: AiSourcesConfig = {
                      ...aiSources,
                      default_provider: e.target.value as 'gemini_api' | 'agy_cli',
                    }
                    setAiSources(next)
                    void handleSaveAiSources(next)
                  }}
                  className="!min-h-0 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs font-semibold text-slate-800 dark:text-zinc-100 cursor-pointer"
                >
                  <option value="gemini_api">Gemini API</option>
                  <option value="agy_cli">Antigravity CLI (agy)</option>
                </select>
              </div>
            </div>

            {/* Quick-Jump Bar */}
            <div
              data-settings-quick-jump="1"
              className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100 dark:border-zinc-800/80 text-xs"
            >
              <span className="text-[11px] font-medium text-slate-400 dark:text-zinc-500 mr-1">
                Đi nhanh:
              </span>
              {(aiSourceSubTab === 'gemini_api'
                ? [
                    { id: 'api-keys', label: 'Khóa API', count: apiKeys.length },
                    {
                      id: 'model-priority',
                      label: 'Thứ tự ưu tiên Model',
                      count: models.length,
                    },
                    {
                      id: 'quota',
                      label: 'Hạn mức 24/24',
                      count: quotaSummary.active,
                    },
                    { id: 'task-routing', label: 'Phân bổ theo tác vụ', count: 6 },
                  ]
                : aiSourceSubTab === 'agy_cli'
                  ? [
                      { id: 'agy-cli', label: 'Cấu hình Antigravity CLI', count: null },
                      { id: 'task-routing', label: 'Phân bổ theo tác vụ', count: 6 },
                    ]
                  : [
                      { id: 'web-translate', label: 'Cấu hình Dịch qua Web', count: null },
                      { id: 'task-routing', label: 'Phân bổ theo tác vụ', count: 6 },
                    ]
              ).map((pill) => {
                const isLit = highlightedSection === pill.id
                return (
                  <button
                    key={pill.id}
                    type="button"
                    data-quick-jump-target={pill.id}
                    onClick={() => jumpToSection(pill.id)}
                    className={`!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer ${
                      isLit
                        ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-200'
                        : 'border-slate-200/80 dark:border-zinc-700/80 bg-slate-50/70 dark:bg-zinc-950/60 text-slate-600 dark:text-zinc-300 hover:border-indigo-300 dark:hover:border-indigo-500/50 hover:text-indigo-700 dark:hover:text-indigo-300'
                    }`}
                  >
                    <span>{pill.label}</span>
                    {pill.count !== null && (
                      <span className="px-1.5 py-0.2 rounded-full bg-slate-200/75 dark:bg-zinc-800 text-[10px] font-semibold text-slate-700 dark:text-zinc-300">
                        {pill.count}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {/* SUB-TAB 1A: GEMINI API (Keys + Max Output Tokens + Model Priority + Quota 24/24) */}
          {aiSourceSubTab === 'gemini_api' && (
            <div className="space-y-6">
              {/* API Keys + Max Output Tokens */}
              <div
                id="settings-sec-api-keys"
                className={`scroll-mt-28 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start rounded-2xl transition-all duration-300 ${
                  highlightedSection === 'api-keys'
                    ? 'ring-2 ring-indigo-500/75 ring-offset-2 ring-offset-slate-50 dark:ring-offset-zinc-950'
                    : ''
                }`}
              >
                <form
                  onSubmit={handleAddKey}
                  className="lg:col-span-5 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-4 shadow-xs"
                >
                  <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                    Thêm khóa API Gemini mới
                  </h3>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                      Tên gợi nhớ *
                    </label>
                    <input
                      type="text"
                      required
                      value={newKeyName}
                      onChange={(e) => setNewKeyName(e.target.value)}
                      placeholder="Tên gợi nhớ khóa API..."
                      className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                      Google Gemini API Key *
                    </label>
                    <input
                      type="password"
                      required
                      value={newKeyValue}
                      onChange={(e) => setNewKeyValue(e.target.value)}
                      placeholder="AIzaSy..."
                      className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={addingKey}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    {addingKey ? 'Đang thêm...' : 'Thêm khóa API'}
                  </button>
                </form>

                <div className="lg:col-span-7 space-y-4">
                  <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
                    <div className="px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
                      <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                        Danh sách khóa API ({apiKeys.length})
                      </h3>
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        Đang bật: {apiKeys.filter((k) => k.is_active).length}
                      </span>
                    </div>

                    {apiKeys.length === 0 ? (
                      <div className="p-8 text-center text-sm text-slate-500 dark:text-zinc-400">
                        Chưa có khóa API nào. Thêm ít nhất 1 khóa để bắt đầu gọi Gemini API.
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                        {apiKeys.map((item) => (
                          <div
                            key={item.id}
                            className="px-5 py-3 flex items-center justify-between gap-4"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-sm text-slate-900 dark:text-zinc-100">
                                  {item.name}
                                </span>
                                <span
                                  className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                                    item.is_active
                                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                                      : 'bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400'
                                  }`}
                                >
                                  {item.is_active ? 'Đang bật' : 'Tạm tắt'}
                                </span>
                              </div>
                              <div className="text-xs font-mono text-slate-500 dark:text-zinc-400 mt-0.5">
                                {item.masked_key}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={() => void handleToggleKey(item)}
                                className="px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                              >
                                {item.is_active ? 'Tắt' : 'Bật'}
                              </button>
                              <button
                                type="button"
                                title="Xóa API Key"
                                onClick={() => void handleDeleteKey(item)}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Max output tokens */}
                  <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 flex flex-wrap items-center justify-between gap-3 shadow-xs">
                    <div>
                      <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                        Giới hạn token đầu ra tối đa
                      </div>
                      <div className="text-xs text-slate-500 dark:text-zinc-400">
                        Mặc định 65.536 token để tránh bị cắt ngang chương dài khi dịch.
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={256}
                        max={65536}
                        step={1024}
                        value={aiSources.gemini_max_output_tokens}
                        onChange={(e) =>
                          setAiSources((prev) => ({
                            ...prev,
                            gemini_max_output_tokens: Math.max(
                              256,
                              Math.min(65536, Number(e.target.value) || 65536),
                            ),
                          }))
                        }
                        className="w-28 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs text-slate-900 dark:text-zinc-100"
                      />
                      <button
                        type="button"
                        disabled={savingAiSources}
                        onClick={() => void handleSaveAiSources()}
                        className="!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                      >
                        <Save className="w-3.5 h-3.5" />
                        Lưu
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Priority Models Card */}
              <div
                id="settings-sec-model-priority"
                className={`scroll-mt-28 rounded-2xl border bg-white dark:bg-zinc-900 p-6 space-y-5 shadow-xs transition-all duration-300 ${
                  highlightedSection === 'model-priority'
                    ? 'border-indigo-500 ring-2 ring-indigo-500/70'
                    : 'border-slate-200 dark:border-zinc-800'
                }`}
              >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                Thứ tự ưu tiên Model
              </h3>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                Hệ thống dùng lần lượt các khóa API ở model ưu tiên #1 trước khi
                tự động chuyển sang model tiếp theo khi hết hạn mức hoặc gặp lỗi.
              </p>
            </div>
            <button
              type="button"
              disabled={savingModels}
              onClick={() => void handleSaveModels()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white cursor-pointer"
            >
              <Save className="w-4 h-4" />
              {savingModels ? 'Đang lưu...' : 'Lưu cấu hình'}
            </button>
          </div>

          {/* Add model bar + Live API Discover */}
          <div className="flex flex-wrap gap-2">
            <ModelCombobox
              value={newModelInput}
              onChange={setNewModelInput}
              onEnterSubmit={() => handleAddModel()}
              options={allModelChoices}
              displayNames={modelDisplayNames}
              mode="single"
              ariaLabel="Chọn hoặc nhập mã model cần thêm"
              placeholder="Chọn hoặc nhập mã model..."
              className="flex-1 min-w-[240px]"
              inputClassName="px-3.5 py-2 text-sm rounded-xl"
            />
            <button
              type="button"
              onClick={() => handleAddModel()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
            >
              <Plus className="w-4 h-4" /> Thêm model
            </button>
            <button
              type="button"
              disabled={!newModelInput.trim() || testingModelId === newModelInput.trim()}
              onClick={() => void handleTestModel(newModelInput.trim())}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 disabled:opacity-45 cursor-pointer"
            >
              <FlaskConical className="w-3.5 h-3.5" />
              {testingModelId === newModelInput.trim() ? 'Đang thử...' : 'Thử gọi model'}
            </button>
            <button
              type="button"
              disabled={discoveringModels}
              onClick={() => void handleDiscoverModels()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/70 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 disabled:opacity-50 cursor-pointer"
            >
              <Radar className={`w-3.5 h-3.5 ${discoveringModels ? 'animate-spin' : ''}`} />
              {discoveringModels ? 'Đang quét API...' : 'Tải danh sách model từ API'}
            </button>
          </div>

          {newModelInput.trim() && modelTestResults[newModelInput.trim()] && (
            <div
              className={`px-3 py-2 rounded-xl text-xs flex items-center gap-2 ${
                modelTestResults[newModelInput.trim()].ok
                  ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/30'
                  : 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-500/30'
              }`}
            >
              {modelTestResults[newModelInput.trim()].ok ? (
                <>
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>
                    <strong>{newModelInput.trim()}</strong> hoạt động tốt ({modelTestResults[newModelInput.trim()].latency_ms}ms · phản hồi: &ldquo;{modelTestResults[newModelInput.trim()].reply_preview}&rdquo;)
                  </span>
                </>
              ) : (
                <>
                  <XCircle className="w-4 h-4 shrink-0" />
                  <span className="break-all">
                    <strong>{newModelInput.trim()}</strong> lỗi: {modelTestResults[newModelInput.trim()].error}
                  </span>
                </>
              )}
            </div>
          )}

          <div className="space-y-1.5 text-xs">
            <div className="text-slate-500 dark:text-zinc-400 font-medium">
              Đề xuất thế hệ mới (bấm để thêm nhanh):
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {RECOMMENDED_MODELS.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => handleAddModel(m.id)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800 hover:border-indigo-400 cursor-pointer"
                >
                  <span className="font-semibold text-slate-800 dark:text-zinc-100">
                    + {m.label}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 dark:text-zinc-400">
                    {m.id}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Live Discovered Models from API */}
          {discoveredModels.length > 0 && (
            <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-500/30 bg-indigo-50/35 dark:bg-indigo-500/5 p-4 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <div className="font-semibold text-indigo-800 dark:text-indigo-300">
                  Danh sách model từ API ({discoveredModels.length} model · khóa {discoveredByKey})
                </div>
                <button
                  type="button"
                  onClick={() => setDiscoveredModels([])}
                  className="text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  Ẩn
                </button>
              </div>
              <div className="max-h-52 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-2">
                {discoveredModels.map((dm) => {
                  const tRes = modelTestResults[dm.id]
                  const isAdded = models.includes(dm.id)
                  return (
                    <div
                      key={dm.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                          {formatModelOptionLabel(dm.id, modelDisplayNames)}
                        </div>
                        <div className="text-[10px] text-slate-500 dark:text-zinc-400 truncate">
                          {dm.input_token_limit
                            ? `Giới hạn đầu vào ${(dm.input_token_limit / 1000).toFixed(0)}k token`
                            : 'Model từ Gemini API'}
                          {tRes && (
                            <span
                              className={`ml-1.5 font-semibold ${
                                tRes.ok ? 'text-emerald-600' : 'text-rose-600'
                              }`}
                            >
                              {tRes.ok ? `✓ ${tRes.latency_ms}ms` : '✗ Lỗi'}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={testingModelId === dm.id}
                          onClick={() => void handleTestModel(dm.id)}
                          className="px-2 py-1 rounded-md border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 text-[11px] cursor-pointer"
                        >
                          {testingModelId === dm.id ? '...' : 'Thử'}
                        </button>
                        <button
                          type="button"
                          disabled={isAdded}
                          onClick={() => handleAddModel(dm.id)}
                          className="px-2 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-[11px] font-medium cursor-pointer"
                        >
                          {isAdded ? 'Đã có' : '+ Thêm'}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Priority list */}
          <div className="divide-y divide-slate-100 dark:divide-zinc-800 border border-slate-200 dark:border-zinc-800 rounded-xl overflow-hidden">
            {models.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-400">
                Chưa có model nào được chọn.
              </div>
            ) : (
              models.map((modelId, idx) => {
                const limit = modelLimits[modelId] ??
                  modelLimits.default ?? { rpm: 10, rpd: 250 }
                const probe = modelTestResults[modelId]
                const activeThinkLvls = getSupportedThinkingLevels(
                  modelId,
                  modelThinkingSupport,
                ).filter((l) => l !== 'auto')
                const isSavingThisThink =
                  savingThinkingFor === modelId.trim().toLowerCase()
                return (
                  <div
                    key={modelId}
                    className="p-3.5 space-y-2.5 bg-white dark:bg-zinc-900"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="w-7 h-7 rounded-lg bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-xs font-bold flex items-center justify-center">
                          #{idx + 1}
                        </span>
                        <span className="font-semibold text-sm text-slate-900 dark:text-zinc-100">
                          {formatModelOptionLabel(modelId, modelDisplayNames)}
                        </span>
                        {probe && (
                          <span
                            title={probe.error ?? probe.reply_preview}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium ${
                              probe.ok
                                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                                : 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300 max-w-[260px] truncate'
                            }`}
                          >
                            {probe.ok ? (
                              <>
                                <CheckCircle2 className="w-3 h-3 shrink-0" />
                                OK · {probe.latency_ms}ms
                              </>
                            ) : (
                              <>
                                <XCircle className="w-3 h-3 shrink-0" />
                                Lỗi: {probe.error}
                              </>
                            )}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          disabled={testingModelId === modelId}
                          onClick={() => void handleTestModel(modelId)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 text-xs font-medium cursor-pointer disabled:opacity-50"
                        >
                          <FlaskConical className="w-3.5 h-3.5 text-emerald-600" />
                          {testingModelId === modelId ? 'Đang thử...' : 'Thử gọi'}
                        </button>
                        <label className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                          RPM
                          <input
                            type="number"
                            min={1}
                            value={limit.rpm}
                            onChange={(e) =>
                              updateModelLimitField(
                                modelId,
                                'rpm',
                                Number(e.target.value),
                              )
                            }
                            className="w-16 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 text-xs"
                          />
                        </label>
                        <label className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                          RPD
                          <input
                            type="number"
                            min={1}
                            value={limit.rpd}
                            onChange={(e) =>
                              updateModelLimitField(
                                modelId,
                                'rpd',
                                Number(e.target.value),
                              )
                            }
                            className="w-20 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 text-xs"
                          />
                        </label>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveModel(idx, -1)}
                            title="Ưu tiên cao hơn"
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 disabled:opacity-35 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === models.length - 1}
                            onClick={() => moveModel(idx, 1)}
                            title="Ưu tiên thấp hơn"
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 disabled:opacity-35 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeModel(modelId)}
                            title="Bỏ model"
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Per-model Thinking Level configuration (syncs to Task Routing & Sidebar quick selector) */}
                    <div
                      data-model-thinking-row={modelId}
                      className="flex flex-wrap items-center gap-1.5 pl-9 text-[11px]"
                    >
                      <span className="inline-flex items-center gap-1 text-slate-400 dark:text-zinc-500 mr-0.5">
                        <Brain className="w-3 h-3" />
                        Mức suy nghĩ:
                      </span>
                      {(
                        ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
                      ).map((lvl) => {
                        const on = activeThinkLvls.includes(lvl)
                        return (
                          <button
                            key={lvl}
                            type="button"
                            disabled={isSavingThisThink}
                            onClick={() =>
                              void handleToggleModelThinkingLevel(modelId, lvl)
                            }
                            title={`Bật/tắt mức suy nghĩ "${THINKING_LEVEL_META[lvl].label}" cho ${modelId}`}
                            className={`!min-h-0 px-2 py-0.5 rounded-md border font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                              on
                                ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-200'
                                : 'border-slate-200/80 dark:border-zinc-700/80 bg-slate-50/70 dark:bg-zinc-950/60 text-slate-400 dark:text-zinc-500 hover:text-slate-700 dark:hover:text-zinc-300'
                            }`}
                          >
                            {THINKING_LEVEL_META[lvl].label}
                          </button>
                        )
                      })}
                      {activeThinkLvls.length === 0 && (
                        <span className="text-[10px] italic text-slate-400 dark:text-zinc-500">
                          (Chỉ Tự động)
                        </span>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
              </div>

          {/* Quota 24/24 inside Gemini API sub-tab */}
          <div
            id="settings-sec-quota"
            className={`scroll-mt-28 space-y-4 rounded-2xl transition-all duration-300 [overflow-anchor:none] ${
              highlightedSection === 'quota'
                ? 'ring-2 ring-indigo-500/75 ring-offset-2 ring-offset-slate-50 dark:ring-offset-zinc-950'
                : ''
            }`}
          >
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              {[
                { label: 'Lượt gọi hoạt động', value: quotaSummary.active, tone: 'text-slate-900 dark:text-zinc-100' },
                { label: 'Sẵn sàng', value: quotaSummary.ready, tone: 'text-emerald-600 dark:text-emerald-400' },
                { label: 'Đang tạm nghỉ', value: quotaSummary.cooldown, tone: 'text-amber-600 dark:text-amber-400' },
                { label: 'Hết hạn ngày', value: quotaSummary.daily_exhausted, tone: 'text-rose-600 dark:text-rose-400' },
                { label: 'Tạm khóa phiên', value: quotaSummary.session_disabled, tone: 'text-zinc-500 dark:text-zinc-400' },
              ].map((card) => (
                <div
                  key={card.label}
                  className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4"
                >
                  <div className="text-xs text-slate-500 dark:text-zinc-400">
                    {card.label}
                  </div>
                  <div className={`text-2xl font-bold mt-1 ${card.tone}`}>
                    {card.value}
                  </div>
                </div>
              ))}
            </div>

            <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
              <div className="px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                    <Activity className="w-4 h-4 text-indigo-500" />
                    Bảng theo dõi hạn mức gọi API 24/24
                  </h3>
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoRefresh}
                      onChange={(e) => setAutoRefresh(e.target.checked)}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    Tự làm mới mỗi 5s
                  </label>
                </div>
                <button
                  type="button"
                  onClick={() => void handleResetQuota()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Đặt lại tất cả
                </button>
              </div>

              {quotaSlots.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-500 dark:text-zinc-400">
                  Chưa có lượt gọi nào. Hãy thêm ít nhất 1 khóa API Gemini ở trên.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-slate-50 dark:bg-zinc-950/60 text-xs uppercase text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                      <tr>
                        <th className="px-4 py-3 font-semibold">Khóa API &amp; Model</th>
                        <th className="px-4 py-3 font-semibold">Trạng thái</th>
                        <th className="px-4 py-3 font-semibold">RPM</th>
                        <th className="px-4 py-3 font-semibold">RPD hôm nay</th>
                        <th className="px-4 py-3 font-semibold">Ngày</th>
                        <th className="px-4 py-3 font-semibold">Lỗi gần nhất</th>
                        <th className="px-4 py-3 text-right font-semibold">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                      {quotaSlots.map((slot) => {
                        const badge = QUOTA_BADGE[slot.status]
                        return (
                          <tr
                            key={slot.slot_id}
                            className={
                              slot.is_active_slot
                                ? ''
                                : 'opacity-55 bg-slate-50/50 dark:bg-zinc-950/30'
                            }
                          >
                            <td className="px-4 py-3 font-mono text-xs">
                              <div className="font-semibold text-slate-900 dark:text-zinc-100">
                                {slot.key_name}
                              </div>
                              <div className="text-slate-500 dark:text-zinc-400">
                                {formatModelOptionLabel(
                                  slot.model_id,
                                  modelDisplayNames,
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${badge.cls}`}
                              >
                                {badge.label}
                                {slot.status === 'cooldown' &&
                                slot.cooldown_remaining_sec > 0
                                  ? ` (${Math.ceil(slot.cooldown_remaining_sec)}s)`
                                  : ''}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-xs font-mono">
                              {slot.rpm_used} / {slot.rpm_limit}
                            </td>
                            <td className="px-4 py-3 text-xs font-mono">
                              {slot.requests_today} / {slot.rpd_limit}
                            </td>
                            <td className="px-4 py-3 text-xs text-slate-500 dark:text-zinc-400">
                              {slot.quota_date}
                            </td>
                            <td className="px-4 py-3 text-xs text-rose-600 dark:text-rose-400 max-w-xs truncate">
                              {slot.last_error || '—'}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <button
                                type="button"
                                onClick={() => void handleResetQuota(slot.slot_id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                              >
                                <RotateCcw className="w-3 h-3" /> Đặt lại
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
            </div>
          )}

          {/* SUB-TAB 1B: ANTIGRAVITY CLI (agy) */}
          {aiSourceSubTab === 'agy_cli' && (
            <div
              id="settings-sec-agy-cli"
              className={`scroll-mt-28 rounded-2xl border bg-white dark:bg-zinc-900 p-6 space-y-5 shadow-xs transition-all duration-300 ${
                highlightedSection === 'agy-cli'
                  ? 'border-indigo-500 ring-2 ring-indigo-500/70'
                  : 'border-slate-200 dark:border-zinc-800'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                    <Terminal className="w-4 h-4 text-indigo-500" />
                    Antigravity CLI (agy)
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                    Chạy tác vụ dịch thuật qua công cụ dòng lệnh <code className="font-mono">agy</code> đã đăng nhập sẵn trên máy tính.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={probingAgy}
                    onClick={() => void handleProbeAgy(aiSources.agy_path)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${probingAgy ? 'animate-spin' : ''}`} />
                    Kiểm tra trạng thái
                  </button>
                  <button
                    type="button"
                    disabled={savingAiSources}
                    onClick={() => void handleSaveAiSources()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {savingAiSources ? 'Đang lưu...' : 'Lưu cấu hình CLI'}
                  </button>
                </div>
              </div>

              {/* Status Banner */}
              <div
                data-agy-status-card="1"
                className={`rounded-xl border p-4 flex flex-wrap items-center justify-between gap-3 text-xs ${
                  agyStatus?.installed
                    ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                    : 'border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 text-amber-900 dark:text-amber-200'
                }`}
              >
                <div className="space-y-1">
                  <div className="font-semibold flex items-center gap-1.5">
                    {agyStatus?.installed ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                        Đã tìm thấy Antigravity CLI {agyStatus.version ? `(${agyStatus.version})` : ''}
                      </>
                    ) : (
                      <>
                        <XCircle className="w-4 h-4 text-amber-600" />
                        {probingAgy
                          ? 'Đang kiểm tra lệnh agy trên máy...'
                          : agyStatus?.error || 'Chưa phát hiện lệnh agy trên máy tính.'}
                      </>
                    )}
                  </div>
                  {agyStatus?.binary_path && (
                    <div className="font-mono text-[11px] opacity-80">
                      Đường dẫn: {agyStatus.binary_path}
                    </div>
                  )}
                  {agyStatus?.models && agyStatus.models.length > 0 && (
                    <div className="text-[11px]">
                      Model khả dụng: {agyStatus.models.join(', ')}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="md:col-span-2">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Đường dẫn tệp agy tùy chỉnh (để trống để tự tìm)
                  </label>
                  <input
                    type="text"
                    value={aiSources.agy_path}
                    onChange={(e) =>
                      setAiSources((prev) => ({ ...prev, agy_path: e.target.value }))
                    }
                    placeholder="VD: C:\Users\TenBan\.gemini\bin\agy.exe"
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Mức suy luận mặc định
                  </label>
                  <select
                    value={aiSources.agy_reasoning}
                    onChange={(e) =>
                      setAiSources((prev) => ({
                        ...prev,
                        agy_reasoning: e.target.value as 'auto' | 'low' | 'medium' | 'high',
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs"
                  >
                    <option value="auto">Tự động (theo tác vụ)</option>
                    <option value="low">Thấp</option>
                    <option value="medium">Trung bình</option>
                    <option value="high">Cao</option>
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                      Thời gian chờ tối đa (giây)
                    </label>
                    <input
                      type="number"
                      min={30}
                      max={3600}
                      value={aiSources.agy_timeout_sec}
                      onChange={(e) =>
                        setAiSources((prev) => ({
                          ...prev,
                          agy_timeout_sec: Math.max(30, Math.min(3600, Number(e.target.value) || 600)),
                        }))
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                      Số lần thử lại khi lỗi
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={aiSources.agy_retries}
                      onChange={(e) =>
                        setAiSources((prev) => ({
                          ...prev,
                          agy_retries: Math.max(0, Math.min(5, Number(e.target.value) || 0)),
                        }))
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SUB-TAB 1C: DỊCH QUA WEB */}
          {aiSourceSubTab === 'web_translate' && (
            <div
              id="settings-sec-web-translate"
              className={`scroll-mt-28 rounded-2xl border bg-white dark:bg-zinc-900 p-6 space-y-5 shadow-xs transition-all duration-300 ${
                highlightedSection === 'web-translate'
                  ? 'border-indigo-500 ring-2 ring-indigo-500/70'
                  : 'border-slate-200 dark:border-zinc-800'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                    <Globe className="w-4 h-4 text-indigo-500" />
                    Cấu hình Dịch qua Web
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                    Tùy chỉnh liên kết mở nhanh Gemini Web / Gem cá nhân và ngưỡng tải tệp prompt.md khi gói dịch dài.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={savingAiSources}
                  onClick={() => void handleSaveAiSources()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  {savingAiSources ? 'Đang lưu...' : 'Lưu cấu hình Web'}
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                <div className="md:col-span-8">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Đường dẫn Gemini Web hoặc Gem tùy chỉnh
                  </label>
                  <input
                    type="url"
                    value={aiSources.web_ai_url}
                    onChange={(e) =>
                      setAiSources((prev) => ({ ...prev, web_ai_url: e.target.value }))
                    }
                    placeholder="https://gemini.google.com/app"
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs"
                  />
                </div>
                <div className="md:col-span-4">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Ngưỡng gợi ý tải prompt.md (ký tự)
                  </label>
                  <input
                    type="number"
                    min={2000}
                    max={200000}
                    step={1000}
                    value={aiSources.web_file_threshold_chars}
                    onChange={(e) =>
                      setAiSources((prev) => ({
                        ...prev,
                        web_file_threshold_chars: Math.max(
                          2000,
                          Math.min(200000, Number(e.target.value) || 18000),
                        ),
                      }))
                    }
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs"
                  />
                </div>
                <div className="md:col-span-12">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Câu lệnh kèm tệp prompt.md
                  </label>
                  <textarea
                    rows={3}
                    value={aiSources.web_file_attach_instruction}
                    onChange={(e) =>
                      setAiSources((prev) => ({
                        ...prev,
                        web_file_attach_instruction: e.target.value,
                      }))
                    }
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs"
                  />
                </div>
              </div>
            </div>
          )}

        {/* Task-based Model Routing Profiles Card */}
        <div
          id="settings-sec-task-routing"
          className={`scroll-mt-28 rounded-2xl border bg-white dark:bg-zinc-900 p-6 space-y-4 shadow-xs transition-all duration-300 ${
            highlightedSection === 'task-routing'
              ? 'border-indigo-500 ring-2 ring-indigo-500/70'
              : 'border-slate-200 dark:border-zinc-800'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                  Phân bổ Model AI theo từng Tác vụ (6 tác vụ)
                </h3>
                {activeTaskProfile && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                    <CheckCircle2 className="w-3 h-3" />
                    Đang áp dụng: {activeTaskProfile.name}
                  </span>
                )}
                {isTaskModelsDirty && (
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
                    Có thay đổi chưa lưu
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
                Chuyển nhanh giữa các hồ sơ độc lập mà không làm mất “Cấu hình của
                tôi”. Bạn vẫn có thể đổi nhanh model ngay trên từng màn hình trước
                khi chạy.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isTaskModelsDirty && (
                <button
                  type="button"
                  onClick={handleRevertTaskProfile}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Hoàn tác
                </button>
              )}
              <button
                type="button"
                disabled={savingTaskModels || !activeTaskProfile}
                onClick={() => void handleSaveTaskProfile()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                {savingTaskModels ? 'Đang lưu...' : 'Lưu hồ sơ này'}
              </button>
            </div>
          </div>

          {/* Profile Switcher & Actions Bar */}
          <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {taskProfiles.map((prof) => {
                  const isActive = prof.id === activeProfileId
                  return (
                    <button
                      key={prof.id}
                      type="button"
                      data-task-profile-btn={prof.id}
                      aria-busy={profileBusy}
                      onClick={() => void handleActivateTaskProfile(prof)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-colors cursor-pointer ${
                        profileBusy ? 'opacity-70' : ''
                      } ${
                        isActive
                          ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                          : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 border-slate-200 dark:border-zinc-700 hover:border-indigo-400'
                      }`}
                    >
                      <span>{prof.name}</span>
                      {isActive && (
                        <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-white/20 text-white">
                          Đang dùng
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={profileBusy}
                  onClick={() => {
                    setNewProfileName('')
                    setNewProfileModalOpen((v) => !v)
                    setRenameMode(false)
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-indigo-200 dark:border-indigo-500/30 bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Tạo hồ sơ mới
                </button>
                {activeTaskProfile && !activeTaskProfile.is_builtin && (
                  <>
                    <button
                      type="button"
                      disabled={profileBusy}
                      onClick={() => {
                        setRenameValue(activeTaskProfile.name)
                        setRenameMode((v) => !v)
                        setNewProfileModalOpen(false)
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      Đổi tên
                    </button>
                    {activeTaskProfile.id !== 'custom' && (
                      <button
                        type="button"
                        disabled={profileBusy}
                        onClick={() => void handleDeleteTaskProfile()}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-rose-200 dark:border-rose-500/30 text-rose-600 dark:text-rose-400 bg-white dark:bg-zinc-900 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Xóa
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {newProfileModalOpen && (
              <form
                onSubmit={handleCreateTaskProfile}
                className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200 dark:border-zinc-800"
              >
                <input
                  type="text"
                  autoFocus
                  required
                  value={newProfileName}
                  onChange={(e) => setNewProfileName(e.target.value)}
                  placeholder="Nhập tên hồ sơ mới..."
                  className="flex-1 min-w-[220px] px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                />
                <button
                  type="submit"
                  disabled={profileBusy || !newProfileName.trim()}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  Lưu thành hồ sơ mới
                </button>
                <button
                  type="button"
                  onClick={() => setNewProfileModalOpen(false)}
                  className="px-2.5 py-1.5 rounded-lg text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Hủy
                </button>
              </form>
            )}

            {renameMode && activeTaskProfile && (
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200 dark:border-zinc-800">
                <input
                  type="text"
                  autoFocus
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleConfirmRenameProfile()
                    } else if (e.key === 'Escape') {
                      setRenameMode(false)
                    }
                  }}
                  placeholder="Nhập tên mới cho hồ sơ..."
                  className="flex-1 min-w-[200px] px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                />
                <button
                  type="button"
                  disabled={profileBusy || !renameValue.trim()}
                  onClick={() => void handleConfirmRenameProfile()}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                >
                  Lưu tên mới
                </button>
                <button
                  type="button"
                  onClick={() => setRenameMode(false)}
                  className="px-2.5 py-1.5 rounded-lg text-xs text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Hủy
                </button>
              </div>
            )}
          </div>

          <div className="divide-y divide-slate-100 dark:divide-zinc-800 border border-slate-200 dark:border-zinc-800 rounded-xl overflow-hidden">
            {TASK_MODEL_META.map((meta) => {
              const cfg = taskModels[meta.key] ?? {
                primary: 'gemini-3.8-flash',
                fallbacks: [],
                thinking_level: 'auto' as ThinkingLevel,
                provider: 'auto' as AiProviderChoice,
              }
              const supportedThink = getSupportedThinkingLevels(
                cfg.primary,
                modelThinkingSupport,
              )
              const currentThink: ThinkingLevel =
                cfg.thinking_level && supportedThink.includes(cfg.thinking_level)
                  ? cfg.thinking_level
                  : 'auto'
              return (
                <div
                  key={meta.key}
                  className="p-3.5 grid grid-cols-1 lg:grid-cols-12 gap-3 items-center bg-white dark:bg-zinc-900"
                >
                  <div className="lg:col-span-3">
                    <div className="font-semibold text-xs text-slate-900 dark:text-zinc-100">
                      {meta.label}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                      {meta.desc}
                    </div>
                  </div>

                  <div className="lg:col-span-2">
                    <label className="block text-[10px] font-semibold uppercase text-slate-400 mb-1">
                      Nguồn AI
                    </label>
                    <select
                      aria-label={`Nguồn AI cho ${meta.key}`}
                      value={cfg.provider ?? 'auto'}
                      onChange={(e) =>
                        setTaskModels((prev) => ({
                          ...prev,
                          [meta.key]: {
                            ...cfg,
                            provider: e.target.value as AiProviderChoice,
                          },
                        }))
                      }
                      className="w-full !min-h-0 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs text-slate-800 dark:text-zinc-100"
                    >
                      <option value="auto">Theo mặc định</option>
                      <option value="gemini_api">Gemini API</option>
                      <option value="agy_cli">Antigravity CLI</option>
                    </select>
                  </div>

                  <div className="lg:col-span-3">
                    <label className="block text-[10px] font-semibold uppercase text-slate-400 mb-1">
                      Model ưu tiên
                    </label>
                    <ModelCombobox
                      mode="single"
                      options={allModelChoices}
                      displayNames={modelDisplayNames}
                      ariaLabel={`Model ưu tiên cho ${meta.key}`}
                      value={cfg.primary}
                      onChange={(nextPrimary) => {
                        const nextSupported = getSupportedThinkingLevels(
                          nextPrimary,
                          modelThinkingSupport,
                        )
                        const nextThink =
                          cfg.thinking_level && nextSupported.includes(cfg.thinking_level)
                            ? cfg.thinking_level
                            : 'auto'
                        setTaskModels((prev) => ({
                          ...prev,
                          [meta.key]: {
                            ...cfg,
                            primary: nextPrimary,
                            thinking_level: nextThink,
                            fallbacks: cfg.fallbacks.filter(
                              (m) => m !== nextPrimary,
                            ),
                          },
                        }))
                      }}
                      placeholder="Chọn hoặc gõ mã model..."
                      inputClassName="px-2.5 py-1.5 text-xs"
                    />
                  </div>

                  <div className="lg:col-span-2">
                    <label className="block text-[10px] font-semibold uppercase text-slate-400 mb-1 flex items-center gap-1">
                      <Brain className="w-3 h-3 text-violet-500" />
                      Mức suy nghĩ
                    </label>
                    <select
                      aria-label={`Mức suy nghĩ cho ${meta.key}`}
                      value={currentThink}
                      disabled={supportedThink.length <= 1}
                      onChange={(e) =>
                        setTaskModels((prev) => ({
                          ...prev,
                          [meta.key]: {
                            ...cfg,
                            thinking_level: e.target.value as ThinkingLevel,
                          },
                        }))
                      }
                      className="w-full !min-h-0 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs text-slate-800 dark:text-zinc-100 disabled:opacity-55"
                    >
                      {supportedThink.map((lvl) => (
                        <option key={lvl} value={lvl}>
                          {THINKING_LEVEL_META[lvl].label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="lg:col-span-2">
                    <label className="block text-[10px] font-semibold uppercase text-slate-400 mb-1">
                      Model dự phòng
                    </label>
                    <ModelCombobox
                      mode="multi"
                      options={allModelChoices}
                      displayNames={modelDisplayNames}
                      excludeValues={[cfg.primary]}
                      ariaLabel={`Model dự phòng cho ${meta.key}`}
                      value={cfg.fallbacks.join(', ')}
                      onChange={(nextVal) =>
                        setTaskModels((prev) => ({
                          ...prev,
                          [meta.key]: {
                            ...cfg,
                            fallbacks: nextVal
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          },
                        }))
                      }
                      placeholder="Model dự phòng..."
                      inputClassName="px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        </div>
      )}

      {/* TAB 2: ĐIỆN THOẠI (LAN) */}
      {activeTab === 'lan' && (
        <LanSettingsPanel onNotify={notify} onError={setErrorMsg} />
      )}

      {/* TAB 5: SENSITIVE MASKS (viewport-locked so table stretches comfortably across screen) */}
      {activeTab === 'masks' && (
        <div className="flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 sm:p-5 shadow-xs overflow-hidden">
          <SensitiveMasksManager defaultSeries={selectedSeries} fillViewport />
        </div>
      )}

      {/* TAB 6: LN-VN REFERENCE PACKS (viewport-locked so table stretches comfortably across screen) */}
      {activeTab === 'references' && (
        <div className="flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 sm:p-5 shadow-xs overflow-hidden">
          <ReferencePacksManager fillViewport />
        </div>
      )}

      {/* TAB 4: PROMPT PRESETS (compact 3-col cards + dynamic count + auto-grow max-w-4xl 3-tier editor) */}
      {activeTab === 'presets' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                Danh sách Prompt mẫu ({presets.length})
              </h3>
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                Các mẫu văn phong nạp sẵn cho tiếng Nhật, Trung, Hàn, Anh kèm rào chắn tiếng Việt chuẩn. Bấm vào thẻ để xem hoặc chỉnh sửa chi tiết.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRestoreDefaults()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Khôi phục mẫu mặc định
              </button>
              <button
                type="button"
                onClick={openCreatePreset}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
              >
                <Plus className="w-4 h-4" /> Thêm Prompt mẫu
              </button>
            </div>
          </div>

          <div
            data-presets-grid="1"
            className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3"
          >
            {presets.map((preset) => (
              <div
                key={preset.id}
                onClick={() => openEditPreset(preset)}
                className="group rounded-2xl border border-slate-200 dark:border-zinc-800 hover:border-indigo-400 dark:hover:border-indigo-500/60 bg-white dark:bg-zinc-900 p-3.5 flex flex-col justify-between gap-2.5 shadow-xs transition-colors cursor-pointer"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <h4 className="font-semibold text-sm text-slate-900 dark:text-zinc-100 group-hover:text-indigo-700 dark:group-hover:text-indigo-300 leading-snug line-clamp-1">
                      {preset.name}
                    </h4>
                    <div
                      className="flex items-center gap-0.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        title="Chỉnh sửa mẫu"
                        onClick={() => openEditPreset(preset)}
                        className="!min-h-0 p-1 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        title="Xóa mẫu"
                        onClick={() => void handleDeletePreset(preset)}
                        className="!min-h-0 p-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <span className="px-2 py-0.5 text-[10px] font-medium rounded-md bg-slate-100 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300">
                      {PRESET_LANG_LABELS[preset.source_lang]}
                    </span>
                    <span
                      className={`px-2 py-0.5 text-[10px] font-medium rounded-md border ${MODE_META[preset.mode].badgeClass}`}
                    >
                      {MODE_META[preset.mode].label}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed line-clamp-2">
                    {preset.description || preset.content}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Preset Modal (standard compact max-w-2xl, 3-4 row resize-y textareas, Esc/backdrop) */}
      {presetModalOpen && (
        <div
          data-preset-modal="1"
          onClick={() => {
            if (!savingPreset) setPresetModalOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSavePreset}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                {editingPreset
                  ? 'Chỉnh sửa Prompt mẫu'
                  : 'Tạo Prompt mẫu mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  if (!savingPreset) setPresetModalOpen(false)
                }}
                aria-label="Đóng"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div className="sm:col-span-6">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Tên Prompt mẫu *
                  </label>
                  <input
                    type="text"
                    required
                    value={presetForm.name}
                    onChange={(e) =>
                      setPresetForm({ ...presetForm, name: e.target.value })
                    }
                    placeholder="Nhập tên Prompt mẫu..."
                    className="w-full px-3 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Ngôn ngữ
                  </label>
                  <select
                    value={presetForm.source_lang}
                    onChange={(e) =>
                      setPresetForm({
                        ...presetForm,
                        source_lang: e.target.value as PresetSourceLang,
                      })
                    }
                    className="w-full px-2.5 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    <option value="ja">Tiếng Nhật</option>
                    <option value="zh">Tiếng Trung</option>
                    <option value="ko">Tiếng Hàn</option>
                    <option value="en">Tiếng Anh</option>
                    <option value="any">Đa ngôn ngữ</option>
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Chế độ gợi ý
                  </label>
                  <select
                    value={presetForm.mode}
                    onChange={(e) =>
                      setPresetForm({
                        ...presetForm,
                        mode: e.target.value as TranslationMode,
                      })
                    }
                    className="w-full px-2.5 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    <option value="ln_vn">Chuẩn xuất bản</option>
                    <option value="freeform">Dịch tự do</option>
                    <option value="hybrid">Tùy chọn linh hoạt</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Mô tả ngắn
                </label>
                <input
                  type="text"
                  value={presetForm.description ?? ''}
                  onChange={(e) =>
                    setPresetForm({
                      ...presetForm,
                      description: e.target.value,
                    })
                  }
                  placeholder="Mô tả ngắn gọn về phong cách..."
                  className="w-full px-3 py-1.5 text-xs rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                />
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-200 mb-1">
                    1. Vai trò
                  </label>
                  <textarea
                    rows={3}
                    value={presetForm.role_prompt ?? ''}
                    onChange={(e) =>
                      setPresetForm({
                        ...presetForm,
                        role_prompt: e.target.value,
                      })
                    }
                    placeholder="Nhập vai trò dịch giả..."
                    className="w-full resize-y px-3 py-2 text-xs leading-relaxed rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-200 mb-1">
                    2. Nhiệm vụ
                  </label>
                  <textarea
                    rows={3}
                    value={presetForm.task_prompt ?? ''}
                    onChange={(e) =>
                      setPresetForm({
                        ...presetForm,
                        task_prompt: e.target.value,
                      })
                    }
                    placeholder="Nhập nhiệm vụ dịch thuật..."
                    className="w-full resize-y px-3 py-2 text-xs leading-relaxed rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-200 mb-1">
                    3. Văn phong
                  </label>
                  <textarea
                    rows={4}
                    value={presetForm.style_prompt ?? ''}
                    onChange={(e) =>
                      setPresetForm({
                        ...presetForm,
                        style_prompt: e.target.value,
                      })
                    }
                    placeholder="Nhập yêu cầu văn phong..."
                    className="w-full resize-y px-3 py-2 text-xs leading-relaxed rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
              </div>
            </div>

            <div className="shrink-0 px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!savingPreset) setPresetModalOpen(false)
                }}
                className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingPreset}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white cursor-pointer"
              >
                {savingPreset ? 'Đang lưu...' : 'Lưu Prompt mẫu'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Global / Per-Series NLP Custom Dictionary Modal */}
      {nlpDictOpen && (
        <NlpDictModal
          lang={selectedSeries?.source_lang ?? 'ko'}
          seriesId={selectedSeries?.id ?? null}
          seriesTitle={selectedSeries?.title}
          onClose={() => setNlpDictOpen(false)}
          onSaved={(msg) => notify(msg)}
        />
      )}
    </div>
  )
}
