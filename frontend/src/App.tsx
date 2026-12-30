import { useCallback, useEffect, useRef, useState } from 'react'
import { AiLogDrawer } from './components/AiLogDrawer'
import { GlobalSearchSidebar } from './components/GlobalSearchSidebar'
import { HelpDrawer } from './components/HelpDrawer'
import { LanPinGate } from './components/LanPinGate'
import { MobileBottomNav } from './components/MobileBottomNav'
import { NavigationRail } from './components/NavigationRail'
import { Sidebar } from './components/Sidebar'
import { TopHeader } from './components/TopHeader'
import { useViewportLayout } from './lib/useViewportLayout'
import {
  fetchActiveJobs,
  fetchHealth,
  fetchLanAuthStatus,
  fetchSeriesList,
  fetchVolumeChapters,
  fetchVolumes,
  getGlobalEventsUrl,
  http,
} from './lib/api'
import { getCached, invalidateCachePrefix, setCached } from './lib/viewCache'
import {
  type AppearanceSettings,
  applyAppearanceToDom,
  isDarkPreset,
  loadAppearanceSettings,
  saveAppearanceSettings,
} from './lib/appearance'
import { ChaptersPage } from './pages/ChaptersPage'
import { ContinuityTab } from './pages/ContinuityTab'
import { DashboardPage } from './pages/DashboardPage'
import { GlossaryTab } from './pages/GlossaryTab'
import { GuidePage } from './pages/GuidePage'
import { ProofreadTab } from './pages/ProofreadTab'
import { SettingsPage } from './pages/SettingsPage'
import { TranslateTab } from './pages/TranslateTab'
import type {
  AppNotification,
  BackgroundJobItem,
  GlobalSaveState,
  NavSection,
  ProofreadGlobalSearchSeed,
  ProofreadJumpTarget,
  ProofreadReturnContext,
  Series,
  TaskModelKey,
  ThinkingLevel,
  Volume,
  VolumeImageItem,
} from './types'

const WORKSPACE_STORAGE_KEY = 'ln-studio-workspace-state'
const LEGACY_SERIES_KEY = 'ln-studio-active-series-id'
const LEGACY_VOLUME_KEY = 'ln-studio-active-volume-id'
const SESSION_ALIVE_KEY = 'ln-studio-session-alive'

const VALID_TABS: readonly NavSection[] = [
  'dashboard',
  'chapters',
  'glossary',
  'characters',
  'translate',
  'proofread',
  'settings',
  'guide',
]

interface PersistedWorkspaceState {
  activeTab: NavSection
  selectedSeriesId: number | null
  selectedVolumeId: number | null
  proofreadChapterByVolume: Record<string, number>
}

function isValidNavSection(val: unknown): val is NavSection {
  return typeof val === 'string' && (VALID_TABS as readonly string[]).includes(val)
}

function readHashTab(): NavSection | null {
  try {
    const raw = window.location.hash.replace(/^#\/?/, '').trim()
    return isValidNavSection(raw) ? raw : null
  } catch {
    return null
  }
}

function loadPersistedWorkspace(): PersistedWorkspaceState {
  const fallback: PersistedWorkspaceState = {
    activeTab: 'dashboard',
    selectedSeriesId: null,
    selectedVolumeId: null,
    proofreadChapterByVolume: {},
  }
  try {
    const raw = window.localStorage.getItem(WORKSPACE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceState>
      return {
        activeTab: isValidNavSection(parsed.activeTab)
          ? parsed.activeTab
          : 'dashboard',
        selectedSeriesId:
          typeof parsed.selectedSeriesId === 'number' &&
          parsed.selectedSeriesId > 0
            ? parsed.selectedSeriesId
            : null,
        selectedVolumeId:
          typeof parsed.selectedVolumeId === 'number' &&
          parsed.selectedVolumeId > 0
            ? parsed.selectedVolumeId
            : null,
        proofreadChapterByVolume:
          parsed.proofreadChapterByVolume &&
          typeof parsed.proofreadChapterByVolume === 'object'
            ? parsed.proofreadChapterByVolume
            : {},
      }
    }
    // Migrate legacy keys seamlessly if present
    const legacySeries = Number(
      window.localStorage.getItem(LEGACY_SERIES_KEY) || 0,
    )
    const legacyVol = Number(
      window.localStorage.getItem(LEGACY_VOLUME_KEY) || 0,
    )
    return {
      ...fallback,
      selectedSeriesId: legacySeries > 0 ? legacySeries : null,
      selectedVolumeId: legacyVol > 0 ? legacyVol : null,
    }
  } catch {
    return fallback
  }
}

function savePersistedWorkspace(state: PersistedWorkspaceState): void {
  try {
    window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // ignore quota errors
  }
}

function resolveInitialTab(persisted: PersistedWorkspaceState): NavSection {
  const hashTab = readHashTab()
  if (hashTab) return hashTab

  // sessionStorage survives F5 reload in the same tab, but clears when the browser/tab is closed & reopened
  let isReloadInSameSession = false
  try {
    isReloadInSameSession =
      window.sessionStorage.getItem(SESSION_ALIVE_KEY) === '1'
    if (!isReloadInSameSession && typeof performance !== 'undefined') {
      const navEntries = performance.getEntriesByType(
        'navigation',
      ) as PerformanceNavigationTiming[]
      if (navEntries[0]?.type === 'reload') {
        isReloadInSameSession = true
      }
    }
  } catch {
    isReloadInSameSession = false
  }

  return isReloadInSameSession ? persisted.activeTab : 'dashboard'
}

export function App() {
  const initialPersistedRef = useRef<PersistedWorkspaceState | null>(null)
  if (initialPersistedRef.current === null) {
    initialPersistedRef.current = loadPersistedWorkspace()
  }
  const initialPersisted = initialPersistedRef.current

  const [activeSection, setActiveSection] = useState<NavSection>(() =>
    resolveInitialTab(initialPersisted),
  )
  const [seriesList, setSeriesList] = useState<Series[]>([])
  const [volumes, setVolumes] = useState<Volume[]>([])
  const [selectedSeries, setSelectedSeries] = useState<Series | null>(null)
  const [selectedVolume, setSelectedVolume] = useState<Volume | null>(null)
  const [proofreadChapterByVolume, setProofreadChapterByVolume] = useState<
    Record<string, number>
  >(() => ({ ...initialPersisted.proofreadChapterByVolume }))

  // Hydration flags: NEVER overwrite localStorage until initial series/volumes hydration completes!
  const seriesHydratedRef = useRef(false)
  const volumeHydratedRef = useRef(false)
  const preferredStoredRef = useRef<{
    seriesId: number | null
    volumeId: number | null
  }>({
    seriesId: initialPersisted.selectedSeriesId,
    volumeId: initialPersisted.selectedVolumeId,
  })

  // Centralized BackgroundJobManager state
  const [runningJobs, setRunningJobs] = useState<BackgroundJobItem[]>([])
  const [recentJobs, setRecentJobs] = useState<BackgroundJobItem[]>([])

  const [backendOnline, setBackendOnline] = useState(true)
  const prevBackendOnlineRef = useRef(true)
  const [helpOpen, setHelpOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const viewport = useViewportLayout()
  const [sidebarCollapsedPref, setSidebarCollapsedPref] = useState<boolean | null>(() => {
    try {
      const saved = window.localStorage.getItem('ln-studio-sidebar-collapsed')
      if (saved === '1') return true
      if (saved === '0') return false
    } catch {
      // ignore
    }
    return null
  })
  const sidebarCollapsed =
    sidebarCollapsedPref !== null
      ? sidebarCollapsedPref
      : viewport.width < 1100
  const handleToggleSidebarCollapse = useCallback(() => {
    setSidebarCollapsedPref((prev) => {
      const current = prev !== null ? prev : viewport.width < 1100
      const next = !current
      try {
        window.localStorage.setItem('ln-studio-sidebar-collapsed', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }, [viewport.width])
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false)
  const [globalSearchSeed, setGlobalSearchSeed] =
    useState<ProofreadGlobalSearchSeed | null>(null)
  const globalSearchSeedNonceRef = useRef(0)
  const latestProofreadSelectionRef = useRef<{
    side: 'raw' | 'translated'
    text: string
  } | null>(null)

  const readLiveProofreadSelection = useCallback((): {
    side: 'raw' | 'translated'
    text: string
  } | null => {
    const sel = window.getSelection()
    const txt = sel?.toString().trim() ?? ''
    if (txt.length >= 1 && txt.length <= 80 && !txt.includes('\n')) {
      const anchor = sel?.anchorNode
      const el =
        anchor?.nodeType === Node.ELEMENT_NODE
          ? (anchor as HTMLElement)
          : anchor?.parentElement ?? null
      const sideHost = el?.closest<HTMLElement>('[data-proofread-side]')
      const sideAttr = sideHost?.dataset.proofreadSide
      if (sideAttr === 'raw' || sideAttr === 'translated') {
        return { side: sideAttr, text: txt }
      }
    }
    return latestProofreadSelectionRef.current
  }, [])

  const openOrToggleGlobalSearch = useCallback(
    (forceOpen = false) => {
      const captured = readLiveProofreadSelection()
      setGlobalSearchOpen((prev) => {
        const nextOpen = forceOpen ? true : !prev
        if (nextOpen && captured && captured.text.trim()) {
          globalSearchSeedNonceRef.current += 1
          setGlobalSearchSeed({
            side: captured.side,
            text: captured.text.trim(),
            nonce: globalSearchSeedNonceRef.current,
          })
        }
        return nextOpen
      })
    },
    [readLiveProofreadSelection],
  )
  const [aiLogOpen, setAiLogOpen] = useState(false)
  const [lanRequiresPin, setLanRequiresPin] = useState(false)
  const [modelOverrides, setModelOverrides] = useState<
    Partial<Record<TaskModelKey, string>>
  >({})
  const [thinkingOverrides, setThinkingOverrides] = useState<
    Partial<Record<TaskModelKey, ThinkingLevel | ''>>
  >({})
  const [globalSaveState, setGlobalSaveState] = useState<GlobalSaveState>({
    status: 'idle',
  })
  const [continuityProgress, setContinuityProgress] = useState<{
    summarized: number
    total: number
  } | null>(null)
  const [notifications, setNotifications] = useState<AppNotification[]>([])
  const notifiedJobIdsRef = useRef<Set<string>>(new Set())
  const appMountedAtSecRef = useRef<number>(Date.now() / 1000)
  const [proofreadJumpTarget, setProofreadJumpTarget] =
    useState<ProofreadJumpTarget | null>(null)
  const [proofreadSilentReloadToken, setProofreadSilentReloadToken] =
    useState(0)
  const [savedChapterToken, setSavedChapterToken] = useState<{
    chapterId: number
    nonce: number
  } | null>(null)
  const savedChapterNonceRef = useRef(0)
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    loadAppearanceSettings(),
  )
  const [settingsResetToken, setSettingsResetToken] = useState(0)
  const [settingsViewportLocked, setSettingsViewportLocked] = useState(true)

  const handleChangeModelOverride = useCallback(
    (taskKey: TaskModelKey, modelId: string) => {
      setModelOverrides((prev) => ({ ...prev, [taskKey]: modelId }))
    },
    [],
  )

  const handleChangeThinkingOverride = useCallback(
    (taskKey: TaskModelKey, level: ThinkingLevel | '') => {
      setThinkingOverrides((prev) => ({ ...prev, [taskKey]: level }))
    },
    [],
  )

  // LAN PIN gate check + axios 401 LAN_PIN_REQUIRED interceptor
  useEffect(() => {
    let active = true
    fetchLanAuthStatus()
      .then((res) => {
        if (active && res.requires_pin) {
          setLanRequiresPin(true)
        }
      })
      .catch(() => {})

    const interceptorId = http.interceptors.response.use(
      (res) => res,
      (err) => {
        if (
          err?.response?.status === 401 &&
          err?.response?.data?.detail === 'LAN_PIN_REQUIRED'
        ) {
          setLanRequiresPin(true)
        }
        return Promise.reject(err)
      },
    )
    return () => {
      active = false
      http.interceptors.response.eject(interceptorId)
    }
  }, [])

  // Real-time SSE sync across devices on the same LAN
  useEffect(() => {
    if (lanRequiresPin) return
    let es: EventSource | null = null
    try {
      es = new EventSource(getGlobalEventsUrl())
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data) as { type?: string }
          const t = data?.type
          if (!t || t === 'connected') return
          if (
            t === 'chapter_saved' ||
            t === 'chapter_translated' ||
            t === 'quotes_transformed' ||
            t === 'volume_replace_undone' ||
            t === 'chapters_updated'
          ) {
            invalidateCachePrefix('proofread:')
            invalidateCachePrefix('chapters:')
            invalidateCachePrefix('translate:')
            setProofreadSilentReloadToken((n) => n + 1)
          } else if (t === 'glossary_updated') {
            invalidateCachePrefix('glossary:')
            invalidateCachePrefix('proofread:')
          } else if (t === 'continuity_updated') {
            invalidateCachePrefix('continuity:')
          }
        } catch {
          // ignore malformed SSE payloads
        }
      }
    } catch {
      // ignore if EventSource unavailable
    }
    return () => {
      es?.close()
    }
  }, [lanRequiresPin])

  const pushNotification = useCallback(
    (
      item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
        dedupeKey?: string
      },
    ) => {
      setNotifications((prev) => {
        if (item.dedupeKey) {
          const existingIdx = prev.findIndex(
            (n) => n.dedupeKey === item.dedupeKey,
          )
          if (existingIdx >= 0) {
            const existing = prev[existingIdx]
            if (
              existing.message === item.message &&
              existing.title === item.title
            ) {
              return prev
            }
            const next = [...prev]
            next.splice(existingIdx, 1)
            return [
              {
                ...item,
                id: existing.id,
                createdAt: Date.now(),
                read: false,
              },
              ...next,
            ].slice(0, 60)
          }
        }
        const entry: AppNotification = {
          ...item,
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          createdAt: Date.now(),
          read: false,
        }
        return [entry, ...prev].slice(0, 60)
      })
    },
    [],
  )

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })))
  }, [])

  const markNotificationRead = useCallback((id: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true } : n)),
    )
  }, [])

  const clearNotifications = useCallback(() => {
    setNotifications([])
  }, [])

  // Reset global save indicator & tab-specific header pills when switching tabs
  useEffect(() => {
    setGlobalSaveState({ status: 'idle' })
    if (activeSection !== 'characters') {
      setContinuityProgress(null)
    }
  }, [activeSection])

  // Global shortcut Ctrl+Shift+F -> open/toggle Tìm trong truyện (syncing highlighted text if any)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        if (selectedVolume) {
          e.preventDefault()
          const captured = readLiveProofreadSelection()
          // If text is actively highlighted, always open/focus Global Search with that seed
          openOrToggleGlobalSearch(Boolean(captured && captured.text.trim()))
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedVolume, openOrToggleGlobalSearch, readLiveProofreadSelection])

  // Mark this browser tab session alive so F5 reload restores activeTab cleanly
  useEffect(() => {
    try {
      window.sessionStorage.setItem(SESSION_ALIVE_KEY, '1')
    } catch {
      // ignore
    }
  }, [])

  // Sync URL hash <-> activeSection for Back/Forward navigation (including empty hash -> dashboard)
  useEffect(() => {
    const syncFromLocation = () => {
      const next = readHashTab()
      setActiveSection(next ?? 'dashboard')
    }
    window.addEventListener('hashchange', syncFromLocation)
    window.addEventListener('popstate', syncFromLocation)
    return () => {
      window.removeEventListener('hashchange', syncFromLocation)
      window.removeEventListener('popstate', syncFromLocation)
    }
  }, [])

  const navigateToSection = useCallback((next: NavSection) => {
    if (next === 'settings') {
      setSettingsResetToken((n) => n + 1)
      setSettingsViewportLocked(true)
    }
    setActiveSection(next)
    try {
      const targetHash = `#${next}`
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, '', targetHash)
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    applyAppearanceToDom(appearance)
    saveAppearanceSettings(appearance)
  }, [appearance])

  const isDark = isDarkPreset(appearance.themePreset)

  const handleToggleDarkQuick = () => {
    setAppearance((prev) => ({
      ...prev,
      themePreset: isDarkPreset(prev.themePreset) ? 'light' : 'dark',
    }))
  }

  // Persist workspace snapshot ONLY after initial hydration completes
  const persistWorkspaceSnapshot = useCallback(
    (overrides?: Partial<PersistedWorkspaceState>) => {
      if (!seriesHydratedRef.current) return
      const current = loadPersistedWorkspace()
      const next: PersistedWorkspaceState = {
        activeTab: overrides?.activeTab ?? activeSection,
        selectedSeriesId:
          overrides && 'selectedSeriesId' in overrides
            ? (overrides.selectedSeriesId ?? null)
            : (selectedSeries?.id ?? current.selectedSeriesId),
        selectedVolumeId:
          overrides && 'selectedVolumeId' in overrides
            ? (overrides.selectedVolumeId ?? null)
            : volumeHydratedRef.current
              ? (selectedVolume?.id ?? null)
              : current.selectedVolumeId,
        proofreadChapterByVolume:
          overrides?.proofreadChapterByVolume ?? proofreadChapterByVolume,
      }
      savePersistedWorkspace(next)
    },
    [
      activeSection,
      selectedSeries?.id,
      selectedVolume?.id,
      proofreadChapterByVolume,
    ],
  )

  // Save activeTab & proofreadChapterByVolume changes cleanly without clobbering series/volume before hydration
  useEffect(() => {
    const current = loadPersistedWorkspace()
    savePersistedWorkspace({
      ...current,
      activeTab: activeSection,
      proofreadChapterByVolume,
    })
  }, [activeSection, proofreadChapterByVolume])

  // Load global series catalog (hydrate from persisted seriesId before allowing writes)
  const refreshSeries = useCallback(async (preferredSeriesId?: number | null) => {
    try {
      const list = await fetchSeriesList()
      setSeriesList(list)
      setSelectedSeries((prev) => {
        if (list.length === 0) {
          seriesHydratedRef.current = true
          return null
        }
        const targetId =
          preferredSeriesId ?? prev?.id ?? preferredStoredRef.current.seriesId
        const matched =
          (targetId ? list.find((s) => s.id === targetId) : undefined) ??
          list[0]
        seriesHydratedRef.current = true
        return matched
      })
    } catch {
      // handled via backendOnline banner
    }
  }, [])

  // Load volumes whenever selectedSeries changes (hydrate from persisted volumeId before allowing writes)
  const refreshVolumes = useCallback(
    async (seriesId: number | null, preferredVolumeId?: number | null) => {
      if (!seriesId) {
        setVolumes([])
        setSelectedVolume(null)
        if (seriesHydratedRef.current) {
          volumeHydratedRef.current = true
        }
        return
      }
      const cacheKey = `volumes:${seriesId}`
      const cachedVols = getCached<Volume[]>(cacheKey)
      if (cachedVols && cachedVols.length > 0) {
        setVolumes(cachedVols)
      }
      try {
        const vList = await fetchVolumes(seriesId)
        setCached(cacheKey, vList)
        setVolumes(vList)
        setSelectedVolume((prev) => {
          if (vList.length === 0) {
            volumeHydratedRef.current = true
            return null
          }
          const sameSeriesPrev =
            prev && prev.series_id === seriesId ? prev.id : null
          const storedVolId =
            !volumeHydratedRef.current &&
            preferredStoredRef.current.seriesId === seriesId
              ? preferredStoredRef.current.volumeId
              : null
          const targetId = preferredVolumeId ?? sameSeriesPrev ?? storedVolId
          const matched =
            (targetId ? vList.find((v) => v.id === targetId) : undefined) ??
            vList[0]
          volumeHydratedRef.current = true
          return matched
        })
      } catch {
        setVolumes([])
        setSelectedVolume(null)
      }
    },
    [],
  )

  useEffect(() => {
    void refreshSeries()
  }, [refreshSeries])

  // Fetch volumes & persist selectedSeriesId ONLY after series hydration
  useEffect(() => {
    if (!seriesHydratedRef.current) return
    if (selectedSeries) {
      persistWorkspaceSnapshot({ selectedSeriesId: selectedSeries.id })
      void refreshVolumes(selectedSeries.id)
    } else {
      persistWorkspaceSnapshot({
        selectedSeriesId: null,
        selectedVolumeId: null,
      })
      setVolumes([])
      setSelectedVolume(null)
    }
  }, [selectedSeries?.id, refreshVolumes, persistWorkspaceSnapshot])

  // Persist selectedVolumeId ONLY after volume hydration completes
  useEffect(() => {
    if (!seriesHydratedRef.current || !volumeHydratedRef.current) return
    persistWorkspaceSnapshot({ selectedVolumeId: selectedVolume?.id ?? null })
  }, [selectedVolume?.id, persistWorkspaceSnapshot])

  // Health check + Notification on disconnect/reconnect
  useEffect(() => {
    let active = true
    const check = async () => {
      try {
        await fetchHealth()
        if (active) {
          if (!prevBackendOnlineRef.current) {
            pushNotification({
              dedupeKey: 'backend-health',
              level: 'success',
              title: 'Máy chủ xử lý đã kết nối lại',
              message: 'Kết nối tới backend LN-Studio đã hoạt động bình thường.',
            })
          }
          prevBackendOnlineRef.current = true
          setBackendOnline(true)
        }
      } catch {
        if (active) {
          if (prevBackendOnlineRef.current) {
            pushNotification({
              dedupeKey: 'backend-health',
              level: 'error',
              title: 'Mất kết nối máy chủ xử lý',
              message:
                'Không thể liên lạc tới backend LN-Studio. Hãy kiểm tra tiến trình uvicorn.',
            })
          }
          prevBackendOnlineRef.current = false
          setBackendOnline(false)
        }
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), 15000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [pushNotification])

  // Centralized BackgroundJobManager polling (check once on startup, poll every 2s ONLY while jobs are running)
  const refreshActiveJobs = useCallback(async () => {
    try {
      const data = await fetchActiveJobs()
      setRunningJobs(data.running)
      setRecentJobs(data.recent)
    } catch {
      // backend offline banner handles network failure
    }
  }, [])

  useEffect(() => {
    void refreshActiveJobs()
  }, [refreshActiveJobs])

  useEffect(() => {
    if (runningJobs.length === 0) return
    const timer = window.setInterval(() => {
      void refreshActiveJobs()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [runningJobs.length, refreshActiveJobs])

  const handleSelectSeries = (series: Series | null) => {
    if (series?.id !== selectedSeries?.id) {
      setSelectedVolume(null)
      setVolumes([])
    }
    setSelectedSeries(series)
  }

  const handleSeriesUpdated = (updated: Series) => {
    setSeriesList((prev) =>
      prev.map((s) => (s.id === updated.id ? updated : s)),
    )
    setSelectedSeries((prev) => (prev?.id === updated.id ? updated : prev))
  }

  const handleProofreadChapterChange = useCallback(
    (volumeId: number, chapterId: number | null) => {
      setProofreadChapterByVolume((prev) => {
        const key = String(volumeId)
        if (chapterId === null) {
          if (!(key in prev)) return prev
          const copy = { ...prev }
          delete copy[key]
          return copy
        }
        if (prev[key] === chapterId) return prev
        return { ...prev, [key]: chapterId }
      })
    },
    [],
  )

  const handleNavigateToJob = useCallback(
    (job: BackgroundJobItem) => {
      if (job.series_id && job.series_id !== selectedSeries?.id) {
        const foundSeries = seriesList.find((s) => s.id === job.series_id)
        if (foundSeries) {
          setSelectedSeries(foundSeries)
          void refreshVolumes(foundSeries.id, job.volume_id ?? undefined)
        }
      } else if (job.volume_id && job.volume_id !== selectedVolume?.id) {
        const foundVol = volumes.find((v) => v.id === job.volume_id)
        if (foundVol) setSelectedVolume(foundVol)
      }

      if (
        job.job_type === 'glossary_translate' ||
        job.job_type === 'glossary_translate_selected' ||
        job.job_type === 'glossary_fix_han_viet'
      ) {
        navigateToSection('glossary')
      } else if (
        job.job_type === 'continuity_map' ||
        job.job_type === 'continuity_reduce'
      ) {
        navigateToSection('characters')
      } else if (
        job.job_type === 'translate_volume' ||
        job.job_type === 'prompt_suggest'
      ) {
        navigateToSection('translate')
      }
    },
    [
      selectedSeries?.id,
      selectedVolume?.id,
      seriesList,
      volumes,
      refreshVolumes,
      navigateToSection,
    ],
  )

  const activeProofreadChapterId = selectedVolume
    ? (proofreadChapterByVolume[String(selectedVolume.id)] ?? null)
    : null

  // Bridge between ProofreadTab <-> GlossaryTab ("Xem trong Thuật ngữ ↗" <-> "← Quay lại Hiệu đính")
  const [proofreadReturnCtx, setProofreadReturnCtx] =
    useState<ProofreadReturnContext | null>(null)
  const [pendingProofreadRestore, setPendingProofreadRestore] =
    useState<ProofreadReturnContext | null>(null)

  const handleOpenTermInGlossary = useCallback(
    (ctx: ProofreadReturnContext) => {
      setProofreadReturnCtx(ctx)
      navigateToSection('glossary')
    },
    [navigateToSection],
  )

  const handleReturnToProofread = useCallback(() => {
    if (!proofreadReturnCtx) {
      navigateToSection('proofread')
      return
    }
    const snapshot = proofreadReturnCtx
    setPendingProofreadRestore(snapshot)
    setProofreadReturnCtx(null)
    if (snapshot.chapterId !== null) {
      handleProofreadChapterChange(snapshot.volumeId, snapshot.chapterId)
    }
    navigateToSection('proofread')
  }, [proofreadReturnCtx, handleProofreadChapterChange, navigateToSection])

  const handleConsumeProofreadRestore = useCallback(() => {
    setPendingProofreadRestore(null)
  }, [])

  // Persist & restore outer <main> scroll position per tab (survives tab switches and F5 reloads)
  const mainScrollRef = useRef<HTMLElement | null>(null)
  const restoringScrollRef = useRef(false)

  useEffect(() => {
    const el = mainScrollRef.current
    if (!el) return

    // Settings and Translate always open at top of page; Glossary deep-link from Proofread also starts at top so the Return banner is immediately visible
    if (
      activeSection === 'settings' ||
      activeSection === 'translate' ||
      (activeSection === 'glossary' && proofreadReturnCtx !== null)
    ) {
      restoringScrollRef.current = false
      el.scrollTop = 0
      if (activeSection === 'settings' || activeSection === 'translate') {
        try {
          window.localStorage.removeItem(`ln-studio-scroll:${activeSection}`)
        } catch {
          // ignore
        }
      }
      return
    }

    const storageKey = `ln-studio-scroll:${activeSection}`
    let saved = 0
    try {
      const raw = window.localStorage.getItem(storageKey)
      const parsed = raw ? Number(raw) : 0
      if (Number.isFinite(parsed) && parsed > 0) saved = parsed
    } catch {
      saved = 0
    }

    let cancelled = false
    let rafSave = 0
    let stopTimer = 0
    let mo: MutationObserver | null = null
    let ro: ResizeObserver | null = null

    const stopRestoring = () => {
      restoringScrollRef.current = false
      if (stopTimer) window.clearTimeout(stopTimer)
      mo?.disconnect()
      ro?.disconnect()
    }

    const applySavedScroll = () => {
      if (cancelled || !restoringScrollRef.current) return
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
      if (maxScroll >= saved) {
        el.scrollTop = saved
        stopRestoring()
      } else if (maxScroll > 0) {
        el.scrollTop = maxScroll
      }
    }

    if (saved > 0) {
      restoringScrollRef.current = true
      applySavedScroll()
      window.requestAnimationFrame(applySavedScroll)
      mo = new MutationObserver(applySavedScroll)
      mo.observe(el, { childList: true, subtree: true })
      ro = new ResizeObserver(applySavedScroll)
      ro.observe(el)
      if (el.firstElementChild) ro.observe(el.firstElementChild)
      stopTimer = window.setTimeout(stopRestoring, 1500)
    } else {
      restoringScrollRef.current = false
      el.scrollTop = 0
    }

    const onUserInteract = () => {
      if (restoringScrollRef.current) stopRestoring()
    }

    const onScroll = () => {
      if (restoringScrollRef.current || el.dataset.suspendScrollSave === '1') {
        return
      }
      if (rafSave) window.cancelAnimationFrame(rafSave)
      rafSave = window.requestAnimationFrame(() => {
        if (el.dataset.suspendScrollSave === '1') return
        try {
          window.localStorage.setItem(storageKey, String(Math.round(el.scrollTop)))
        } catch {
          // ignore
        }
      })
    }

    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onUserInteract, { passive: true })
    el.addEventListener('touchstart', onUserInteract, { passive: true })
    el.addEventListener('pointerdown', onUserInteract, { passive: true })

    return () => {
      cancelled = true
      stopRestoring()
      if (rafSave) window.cancelAnimationFrame(rafSave)
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onUserInteract)
      el.removeEventListener('touchstart', onUserInteract)
      el.removeEventListener('pointerdown', onUserInteract)
    }
  }, [activeSection, proofreadReturnCtx])

  // Push background job completion/failure events into the centralized Notification Center
  useEffect(() => {
    for (const job of recentJobs) {
      if ((job.finished_at ?? 0) < appMountedAtSecRef.current - 1) continue
      if (notifiedJobIdsRef.current.has(job.job_id)) continue
      notifiedJobIdsRef.current.add(job.job_id)
      if (job.status === 'failed') {
        pushNotification({
          dedupeKey: `job:${job.job_id}`,
          level: 'error',
          title: `${job.title} gặp lỗi`,
          message: job.error || job.message || 'Tiến trình nền dừng do lỗi.',
          actionLabel: 'Mở nhật ký AI',
          onAction: () => setAiLogOpen(true),
        })
      } else if (job.status === 'completed') {
        pushNotification({
          dedupeKey: `job:${job.job_id}`,
          level: 'success',
          title: `${job.title} hoàn tất`,
          message: job.message || 'Tiến trình nền đã hoàn thành.',
          actionLabel: 'Xem tab',
          onAction: () => handleNavigateToJob(job),
        })
      }
    }
  }, [recentJobs, pushNotification, handleNavigateToJob])

  const handleJumpFromGlobalSearch = useCallback(
    (target: ProofreadJumpTarget) => {
      if (selectedVolume) {
        handleProofreadChapterChange(selectedVolume.id, target.chapterId)
      }
      setProofreadJumpTarget(target)
      navigateToSection('proofread')
    },
    [selectedVolume, handleProofreadChapterChange, navigateToSection],
  )

  const handleConsumeProofreadJump = useCallback(() => {
    setProofreadJumpTarget(null)
  }, [])

  const handleOpenImageChapter = useCallback(
    async (item: VolumeImageItem) => {
      let targetChId = item.chapter_id
      if (!targetChId && selectedVolume) {
        const chIdx = item.chapter_index ?? item.used_in_chapters[0] ?? null
        if (chIdx !== null) {
          try {
            const list = await fetchVolumeChapters(selectedVolume.id)
            targetChId =
              list.find((c) => c.chapter_index === chIdx)?.id ?? null
          } catch {
            targetChId = null
          }
        }
      }
      if (!targetChId) return
      if (selectedVolume) {
        handleProofreadChapterChange(selectedVolume.id, targetChId)
      }
      const preferredSide: 'translated' | 'raw' =
        item.side === 'translated' ||
        (item.used_in_tr_chapters?.length ?? 0) > 0
          ? 'translated'
          : 'raw'
      setProofreadJumpTarget({
        chapterId: targetChId,
        side: preferredSide,
        lineNumber: 1,
        matchStart: 0,
        matchEnd: 0,
        imageFilename: item.filename,
        token: Date.now(),
      })
      navigateToSection('proofread')
    },
    [selectedVolume, handleProofreadChapterChange, navigateToSection],
  )

  const isViewportLockedTab =
    !viewport.unlockViewportHeight &&
    (activeSection === 'chapters' ||
      activeSection === 'glossary' ||
      activeSection === 'characters' ||
      activeSection === 'translate' ||
      activeSection === 'proofread' ||
      (activeSection === 'settings' && settingsViewportLocked))

  if (lanRequiresPin) {
    return (
      <LanPinGate
        onUnlocked={() => {
          setLanRequiresPin(false)
          refreshSeries()
          refreshActiveJobs()
        }}
      />
    )
  }

  return (
    <div
      data-md3-window-class={viewport.windowClass}
      className="h-screen flex overflow-hidden bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100"
    >
      {viewport.showNavRail && (
        <NavigationRail
          activeSection={activeSection}
          onSelectSection={navigateToSection}
          onOpenDrawer={() => setMobileMenuOpen(true)}
          compactVertical={viewport.isLandscapePhone}
        />
      )}

      <Sidebar
        activeSection={activeSection}
        onSelectSection={navigateToSection}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        showPersistent={viewport.showPersistentSidebar}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebarCollapse}
        seriesList={seriesList}
        volumes={volumes}
        selectedSeries={selectedSeries}
        selectedVolume={selectedVolume}
        onSelectSeries={handleSelectSeries}
        onSelectVolume={setSelectedVolume}
        modelOverrides={modelOverrides}
        onChangeModelOverride={handleChangeModelOverride}
        thinkingOverrides={thinkingOverrides}
        onChangeThinkingOverride={handleChangeThinkingOverride}
      />

      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <TopHeader
          activeSection={activeSection}
          hasActiveVolume={selectedVolume !== null}
          globalSaveState={globalSaveState}
          continuityProgress={continuityProgress}
          returnToProofread={
            activeSection === 'glossary' && proofreadReturnCtx
              ? {
                  searchTerm: proofreadReturnCtx.searchTerm,
                  onReturn: handleReturnToProofread,
                }
              : null
          }
          globalSearchOpen={globalSearchOpen}
          onToggleGlobalSearch={() => openOrToggleGlobalSearch(false)}
          aiLogOpen={aiLogOpen}
          onToggleAiLog={() => setAiLogOpen((v) => !v)}
          runningJobs={runningJobs}
          notifications={notifications}
          onMarkAllNotificationsRead={markAllNotificationsRead}
          onMarkNotificationRead={markNotificationRead}
          onClearNotifications={clearNotifications}
          onOpenHelp={() => setHelpOpen(true)}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          showMenuButton={viewport.showBottomNav}
          compactHeight={viewport.isCompactHeader}
          hideUtilityButtonsOnCompact={viewport.showBottomNav}
          isDark={isDark}
          onToggleTheme={handleToggleDarkQuick}
          backendOnline={backendOnline}
        />

        <div className="flex-1 min-h-0 flex overflow-hidden">
          <GlobalSearchSidebar
            open={globalSearchOpen}
            volume={selectedVolume}
            incomingSeed={globalSearchSeed}
            savedChapterToken={savedChapterToken}
            onClose={() => setGlobalSearchOpen(false)}
            onJumpToMatch={handleJumpFromGlobalSearch}
            onDidReplace={({ totalMatches, chaptersAffected }) => {
              invalidateCachePrefix('proofread:')
              invalidateCachePrefix('chapters:')
              invalidateCachePrefix('translate:')
              setProofreadSilentReloadToken((t) => t + 1)
              pushNotification({
                level: 'success',
                title: 'Thay thế toàn tập hoàn tất',
                message: `Đã thay ${totalMatches} vị trí trên ${chaptersAffected} chương.`,
              })
            }}
            onDidUndoReplace={({ restoredChapters }) => {
              invalidateCachePrefix('proofread:')
              invalidateCachePrefix('chapters:')
              invalidateCachePrefix('translate:')
              setProofreadSilentReloadToken((t) => t + 1)
              pushNotification({
                level: 'info',
                title: 'Đã hoàn tác thay thế toàn tập',
                message: `Đã khôi phục nội dung trước đó cho ${restoredChapters} chương.`,
              })
            }}
          />

          <main
            ref={mainScrollRef}
            data-main-scroll="1"
            data-viewport-locked={isViewportLockedTab ? '1' : '0'}
            className={
              isViewportLockedTab
                ? 'flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden'
                : `flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable] ${
                    viewport.showBottomNav ? 'pb-20' : 'pb-4'
                  }`
            }
          >
            {activeSection === 'dashboard' && (
              <DashboardPage
                seriesList={seriesList}
                volumes={volumes}
                selectedSeries={selectedSeries}
                selectedVolume={selectedVolume}
                onSelectSeries={handleSelectSeries}
                onSelectVolume={setSelectedVolume}
                onRefreshSeries={refreshSeries}
                onRefreshVolumes={refreshVolumes}
                onNavigate={navigateToSection}
                onNotifySystem={pushNotification}
              />
            )}

            {activeSection === 'chapters' && (
              <ChaptersPage
                selectedSeries={selectedSeries}
                selectedVolume={selectedVolume}
                onBackToDashboard={() => navigateToSection('dashboard')}
                onRefreshVolumes={refreshVolumes}
                onOpenImageChapter={(img) => void handleOpenImageChapter(img)}
                onNotifySystem={pushNotification}
              />
            )}

            {activeSection === 'glossary' && (
              <GlossaryTab
                selectedSeries={selectedSeries}
                selectedVolume={selectedVolume}
                onBackToDashboard={() => navigateToSection('dashboard')}
                runningJobs={runningJobs}
                recentJobs={recentJobs}
                onRefreshJobs={refreshActiveJobs}
                initialSearchTerm={proofreadReturnCtx?.searchTerm ?? null}
                hasReturnToProofread={proofreadReturnCtx !== null}
                onReturnToProofread={handleReturnToProofread}
                modelOverride={modelOverrides.glossary_translate ?? ''}
                thinkingLevelOverride={thinkingOverrides.glossary_translate || null}
                onSaveStateChange={setGlobalSaveState}
                onNotifySystem={pushNotification}
              />
            )}

            {activeSection === 'characters' && (
              <ContinuityTab
                selectedSeries={selectedSeries}
                selectedVolume={selectedVolume}
                onBackToDashboard={() => navigateToSection('dashboard')}
                runningJobs={runningJobs}
                recentJobs={recentJobs}
                onRefreshJobs={refreshActiveJobs}
                modelOverride={modelOverrides.continuity_map ?? ''}
                thinkingLevelOverride={thinkingOverrides.continuity_map || null}
                onSaveStateChange={setGlobalSaveState}
                onNotifySystem={pushNotification}
                onProgressChange={setContinuityProgress}
              />
            )}

            {activeSection === 'translate' && (
              <TranslateTab
                selectedSeries={selectedSeries}
                selectedVolume={selectedVolume}
                onBackToDashboard={() => navigateToSection('dashboard')}
                onSeriesUpdated={handleSeriesUpdated}
                runningJobs={runningJobs}
                recentJobs={recentJobs}
                onRefreshJobs={refreshActiveJobs}
                modelOverride={modelOverrides.translate_main ?? ''}
                thinkingLevelOverride={thinkingOverrides.translate_main || null}
                onSaveStateChange={setGlobalSaveState}
                onNotifySystem={pushNotification}
                onOpenAiLog={() => setAiLogOpen(true)}
              />
            )}

            {activeSection === 'proofread' && (
              <ProofreadTab
                selectedSeries={selectedSeries}
                selectedVolume={selectedVolume}
                onBackToDashboard={() => navigateToSection('dashboard')}
                initialChapterId={activeProofreadChapterId}
                onActiveChapterChange={handleProofreadChapterChange}
                onOpenTermInGlossary={handleOpenTermInGlossary}
                restoreContext={pendingProofreadRestore}
                onRestoreConsumed={handleConsumeProofreadRestore}
                modelOverride={modelOverrides.proofread_retranslate ?? ''}
                thinkingLevelOverride={thinkingOverrides.proofread_retranslate || null}
                onSaveStateChange={setGlobalSaveState}
                onNotifySystem={pushNotification}
                jumpTarget={proofreadJumpTarget}
                onJumpConsumed={handleConsumeProofreadJump}
                silentReloadToken={proofreadSilentReloadToken}
                globalSearchOpen={globalSearchOpen}
                onChapterSaved={(chId) => {
                  savedChapterNonceRef.current += 1
                  setSavedChapterToken({
                    chapterId: chId,
                    nonce: savedChapterNonceRef.current,
                  })
                }}
                onSelectionContextChange={(ctx) => {
                  latestProofreadSelectionRef.current = ctx
                }}
              />
            )}

            {activeSection === 'settings' && (
              <SettingsPage
                selectedSeries={selectedSeries}
                appearance={appearance}
                onChangeAppearance={setAppearance}
                resetToAppearanceToken={settingsResetToken}
                onViewportLockChange={setSettingsViewportLocked}
                onSaveStateChange={setGlobalSaveState}
                onNotifySystem={pushNotification}
              />
            )}

            {activeSection === 'guide' && (
              <GuidePage onNavigate={navigateToSection} />
            )}
          </main>
        </div>
      </div>

      <AiLogDrawer
        open={aiLogOpen}
        onClose={() => setAiLogOpen(false)}
        selectedSeries={selectedSeries}
        selectedVolume={selectedVolume}
        runningJobs={runningJobs}
        onRefreshJobs={refreshActiveJobs}
        onNavigateToJob={handleNavigateToJob}
      />

      <HelpDrawer
        open={helpOpen}
        activeSection={activeSection}
        onClose={() => setHelpOpen(false)}
        onOpenFullGuide={() => navigateToSection('guide')}
      />

      <MobileBottomNav
        visible={viewport.showBottomNav}
        activeSection={activeSection}
        onSelectSection={navigateToSection}
        onOpenSearch={() => openOrToggleGlobalSearch(true)}
        onOpenAiLog={() => setAiLogOpen(true)}
        hasActiveVolume={selectedVolume !== null}
        runningJobsCount={runningJobs.length}
      />
    </div>
  )
}

export default App
