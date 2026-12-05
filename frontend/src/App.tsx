import { useCallback, useEffect, useRef, useState } from 'react'
import { HelpDrawer } from './components/HelpDrawer'
import { Sidebar } from './components/Sidebar'
import { TopHeader } from './components/TopHeader'
import {
  fetchActiveJobs,
  fetchHealth,
  fetchSeriesList,
  fetchVolumes,
} from './lib/api'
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
  BackgroundJobItem,
  NavSection,
  ProofreadReturnContext,
  Series,
  Volume,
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
  const [helpOpen, setHelpOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    loadAppearanceSettings(),
  )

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
      try {
        const vList = await fetchVolumes(seriesId)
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

  // Health check
  useEffect(() => {
    let active = true
    const check = async () => {
      try {
        await fetchHealth()
        if (active) setBackendOnline(true)
      } catch {
        if (active) setBackendOnline(false)
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), 15000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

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
      } else if (job.job_type === 'translate_volume') {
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

  return (
    <div className="h-screen flex overflow-hidden bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={navigateToSection}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <TopHeader
          seriesList={seriesList}
          volumes={volumes}
          selectedSeries={selectedSeries}
          selectedVolume={selectedVolume}
          onSelectSeries={handleSelectSeries}
          onSelectVolume={setSelectedVolume}
          onOpenHelp={() => setHelpOpen(true)}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          isDark={isDark}
          onToggleTheme={handleToggleDarkQuick}
          backendOnline={backendOnline}
          runningJobs={runningJobs}
          recentJobs={recentJobs}
          onNavigateToJob={handleNavigateToJob}
        />

        <main
          ref={mainScrollRef}
          data-main-scroll="1"
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable]"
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
            />
          )}

          {activeSection === 'chapters' && (
            <ChaptersPage
              selectedSeries={selectedSeries}
              selectedVolume={selectedVolume}
              onBackToDashboard={() => navigateToSection('dashboard')}
              onNavigate={navigateToSection}
              onRefreshVolumes={refreshVolumes}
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
            />
          )}

          {activeSection === 'translate' && (
            <TranslateTab
              selectedSeries={selectedSeries}
              selectedVolume={selectedVolume}
              onBackToDashboard={() => navigateToSection('dashboard')}
              onSeriesUpdated={handleSeriesUpdated}
              runningJobs={runningJobs}
              onRefreshJobs={refreshActiveJobs}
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
            />
          )}

          {activeSection === 'settings' && (
            <SettingsPage
              selectedSeries={selectedSeries}
              appearance={appearance}
              onChangeAppearance={setAppearance}
            />
          )}

          {activeSection === 'guide' && (
            <GuidePage onNavigate={navigateToSection} />
          )}
        </main>
      </div>

      <HelpDrawer
        open={helpOpen}
        activeSection={activeSection}
        onClose={() => setHelpOpen(false)}
        onOpenFullGuide={() => navigateToSection('guide')}
      />
    </div>
  )
}

export default App
