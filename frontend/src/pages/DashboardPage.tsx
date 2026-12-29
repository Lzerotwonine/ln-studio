import {
  BookMarked,
  BookOpen,
  CheckCheck,
  CheckCircle2,
  Edit3,
  FileStack,
  FolderPlus,
  Languages,
  Layers,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { ImportVolumeModal } from '../components/ImportVolumeModal'
import {
  createSeries,
  createVolume,
  deleteSeries,
  deleteVolume,
  extractErrorMessage,
  updateSeries,
  updateVolume,
} from '../lib/api'
import type {
  AppNotification,
  NavSection,
  Series,
  SeriesPayload,
  SourceLang,
  TranslationMode,
  Volume,
  VolumeStatus,
} from '../types'
import {
  formatVolumeLabel,
  LANG_META,
  MODE_META,
  VOLUME_STATUS_META,
} from '../types'

interface DashboardPageProps {
  seriesList: Series[]
  volumes: Volume[]
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onSelectSeries: (series: Series | null) => void
  onSelectVolume: (volume: Volume | null) => void
  onRefreshSeries: (preferredSeriesId?: number | null) => Promise<void>
  onRefreshVolumes: (
    seriesId: number | null,
    preferredVolumeId?: number | null,
  ) => Promise<void>
  onNavigate: (section: NavSection) => void
  onNotifySystem?: (
    item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      dedupeKey?: string
    },
  ) => void
}

const LANG_ACCENT: Record<
  SourceLang,
  { stripe: string; bar: string; softBg: string; ring: string }
> = {
  ja: {
    stripe: 'bg-rose-500',
    bar: 'bg-rose-500',
    softBg: 'from-rose-500/10 via-transparent to-transparent',
    ring: 'border-rose-300 dark:border-rose-500/40',
  },
  zh: {
    stripe: 'bg-amber-500',
    bar: 'bg-amber-500',
    softBg: 'from-amber-500/10 via-transparent to-transparent',
    ring: 'border-amber-300 dark:border-amber-500/40',
  },
  ko: {
    stripe: 'bg-sky-500',
    bar: 'bg-sky-500',
    softBg: 'from-sky-500/10 via-transparent to-transparent',
    ring: 'border-sky-300 dark:border-sky-500/40',
  },
  en: {
    stripe: 'bg-emerald-500',
    bar: 'bg-emerald-500',
    softBg: 'from-emerald-500/10 via-transparent to-transparent',
    ring: 'border-emerald-300 dark:border-emerald-500/40',
  },
}

function computeSmartVolumeSuggestions(
  existingVolumes: Volume[],
  nextVolNum: number,
  excludeVolumeId?: number | null,
): string[] {
  const candidates = existingVolumes
    .filter((v) => v.id !== excludeVolumeId)
    .sort((a, b) => b.volume_number - a.volume_number)

  let smartRange = 'Chương 1 - 100'
  for (const v of candidates) {
    const m = (v.title || '').match(/chương\s*(\d+)\s*[-–—]\s*(\d+)/i)
    if (m) {
      const start = Number.parseInt(m[1], 10)
      const end = Number.parseInt(m[2], 10)
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        const span = Math.max(1, end - start + 1)
        const nextStart = end + 1
        const nextEnd = end + span
        smartRange = `Chương ${nextStart} - ${nextEnd}`
        break
      }
    }
  }
  return [`Quyển ${nextVolNum}`, `Tập ${nextVolNum}`, smartRange, 'Trọn bộ']
}

function calcProgress(done: number, total: number): number {
  if (!total || total <= 0) return 0
  return Math.min(100, Math.round((done / total) * 100))
}

export function DashboardPage({
  seriesList,
  volumes,
  selectedSeries,
  selectedVolume,
  onSelectSeries,
  onSelectVolume,
  onRefreshSeries,
  onRefreshVolumes,
  onNavigate,
  onNotifySystem,
}: DashboardPageProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [langFilter, setLangFilter] = useState<'all' | SourceLang>('all')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Series modal state (clean: Title, Source Lang, Default Mode only)
  const [seriesModalOpen, setSeriesModalOpen] = useState(false)
  const [editingSeries, setEditingSeries] = useState<Series | null>(null)
  const [seriesForm, setSeriesForm] = useState<{
    title: string
    source_lang: SourceLang
    translation_mode: TranslationMode
    en_han_viet_mode: boolean
  }>({
    title: '',
    source_lang: 'ja',
    translation_mode: 'ln_vn',
    en_han_viet_mode: false,
  })
  const [savingSeries, setSavingSeries] = useState(false)

  // Volume modal state
  const [volumeModalOpen, setVolumeModalOpen] = useState(false)
  const [editingVolume, setEditingVolume] = useState<Volume | null>(null)
  const [volNumber, setVolNumber] = useState<number>(1)
  const [volTitle, setVolTitle] = useState('')
  const [volSummary, setVolSummary] = useState('')
  const [volRtas, setVolRtas] = useState<number>(3.0)
  const [volStatus, setVolStatus] = useState<VolumeStatus>('imported')
  const [savingVolume, setSavingVolume] = useState(false)

  // Unified Escape key handler for DashboardPage modals
  useEffect(() => {
    if (!seriesModalOpen && !volumeModalOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (volumeModalOpen && !savingVolume) {
        setVolumeModalOpen(false)
      } else if (seriesModalOpen && !savingSeries) {
        setSeriesModalOpen(false)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [seriesModalOpen, savingSeries, volumeModalOpen, savingVolume])
  const [importingVolume, setImportingVolume] = useState<Volume | null>(null)

  const notify = (msg: string) => {
    onNotifySystem?.({
      level: 'success',
      title: 'Quản lý truyện',
      message: msg,
    })
  }

  const filteredSeries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return seriesList.filter((item) => {
      if (langFilter !== 'all' && item.source_lang !== langFilter) return false
      if (q && !item.title.toLowerCase().includes(q)) return false
      return true
    })
  }, [seriesList, searchQuery, langFilter])

  const openCreateSeriesModal = () => {
    setEditingSeries(null)
    setSeriesForm({
      title: '',
      source_lang: 'ja',
      translation_mode: 'ln_vn',
      en_han_viet_mode: false,
    })
    setSeriesModalOpen(true)
  }

  const openEditSeriesModal = (series: Series) => {
    setEditingSeries(series)
    setSeriesForm({
      title: series.title,
      source_lang: series.source_lang,
      translation_mode: series.translation_mode,
      en_han_viet_mode: Boolean(series.hybrid_config?.en_han_viet_mode),
    })
    setSeriesModalOpen(true)
  }

  const handleSaveSeries = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!seriesForm.title.trim()) return
    setSavingSeries(true)
    setErrorMsg(null)
    try {
      let saved: Series
      const baseHybrid = editingSeries?.hybrid_config ?? {
        use_glossary: true,
        use_characters: true,
        use_relationships: true,
        use_subarc: false,
        rolling_context_lines: 5,
      }
      const payload: SeriesPayload = {
        title: seriesForm.title.trim(),
        source_lang: seriesForm.source_lang,
        translation_mode: seriesForm.translation_mode,
        hybrid_config: {
          ...baseHybrid,
          en_han_viet_mode:
            seriesForm.source_lang === 'en' ? seriesForm.en_han_viet_mode : false,
        },
      }
      if (editingSeries) {
        saved = await updateSeries(editingSeries.id, payload)
        notify(`Đã cập nhật bộ truyện "${saved.title}".`)
      } else {
        saved = await createSeries(payload)
        notify(`Đã tạo bộ truyện "${saved.title}".`)
      }
      await onRefreshSeries(saved.id)
      setSeriesModalOpen(false)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingSeries(false)
    }
  }

  const handleDeleteSeries = async (series: Series) => {
    const confirmed = window.confirm(
      `Xóa bộ truyện "${series.title}" và toàn bộ các tập liên quan? Hành động này không thể hoàn tác.`,
    )
    if (!confirmed) return
    setErrorMsg(null)
    try {
      await deleteSeries(series.id)
      await onRefreshSeries(null)
      notify(`Đã xóa bộ truyện "${series.title}".`)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const openCreateVolumeModal = () => {
    if (!selectedSeries) return
    const nextNum =
      volumes.length > 0
        ? Math.max(...volumes.map((v) => v.volume_number)) + 1
        : 1
    setEditingVolume(null)
    setVolNumber(nextNum)
    setVolTitle('')
    setVolSummary('')
    setVolRtas(3.0)
    setVolStatus('imported')
    setVolumeModalOpen(true)
  }

  const openEditVolumeModal = (volume: Volume) => {
    setEditingVolume(volume)
    setVolNumber(volume.volume_number)
    setVolTitle(volume.title)
    setVolSummary(volume.volume_summary)
    setVolRtas(volume.rtas_baseline)
    setVolStatus(volume.status)
    setVolumeModalOpen(true)
  }

  const handleSaveVolume = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedSeries) return
    setSavingVolume(true)
    setErrorMsg(null)
    try {
      let saved: Volume
      if (editingVolume) {
        saved = await updateVolume(editingVolume.id, {
          volume_number: volNumber,
          title: volTitle.trim(),
          volume_summary: volSummary,
          rtas_baseline: volRtas,
          status: volStatus,
        })
        notify(`Đã cập nhật "${formatVolumeLabel(saved)}".`)
      } else {
        saved = await createVolume(selectedSeries.id, {
          volume_number: volNumber,
          title: volTitle.trim(),
          volume_summary: volSummary,
          rtas_baseline: volRtas,
          status: volStatus,
        })
        notify(`Đã tạo "${formatVolumeLabel(saved)}".`)
      }
      await onRefreshSeries(selectedSeries.id)
      await onRefreshVolumes(selectedSeries.id, saved.id)
      setVolumeModalOpen(false)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setSavingVolume(false)
    }
  }

  const handleDeleteVolume = async (volume: Volume) => {
    const confirmed = window.confirm(
      `Xóa "${formatVolumeLabel(volume)}" và toàn bộ chương bên trong?`,
    )
    if (!confirmed) return
    setErrorMsg(null)
    try {
      await deleteVolume(volume.id)
      if (selectedSeries) {
        await onRefreshSeries(selectedSeries.id)
        await onRefreshVolumes(selectedSeries.id, null)
      }
      notify(`Đã xóa "${formatVolumeLabel(volume)}".`)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const jumpToVolumeSection = (vol: Volume, section: NavSection) => {
    onSelectVolume(vol)
    onNavigate(section)
  }

  const seriesProgress = selectedSeries
    ? calcProgress(
        selectedSeries.completed_chapters ?? 0,
        selectedSeries.total_chapters ?? 0,
      )
    : 0

  return (
    <div className="max-w-7xl mx-auto p-4 sm:p-5 space-y-4">
      {/* Feedback Banners */}
      {errorMsg && (
        <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-sm">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="p-1 hover:opacity-75 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Main Split Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Visual Series Catalog */}
        <section className="lg:col-span-4 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
          <div className="p-4 border-b border-slate-200 dark:border-zinc-800 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-indigo-500" />
                Thư viện Bộ truyện ({filteredSeries.length})
              </h3>
              <button
                type="button"
                data-create-series-icon-btn="1"
                onClick={openCreateSeriesModal}
                title="Tạo truyện mới"
                aria-label="Tạo truyện mới"
                className="!min-h-0 inline-flex items-center justify-center w-7 h-7 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs transition-colors cursor-pointer shrink-0"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Tìm tên truyện..."
                  className="w-full pl-9 pr-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                />
              </div>
              <select
                value={langFilter}
                onChange={(e) =>
                  setLangFilter(e.target.value as 'all' | SourceLang)
                }
                aria-label="Lọc ngôn ngữ"
                className="px-2.5 py-2 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200"
              >
                <option value="all">Tất cả</option>
                <option value="ja">Nhật</option>
                <option value="zh">Trung</option>
                <option value="ko">Hàn</option>
                <option value="en">Anh</option>
              </select>
            </div>
          </div>

          <div className="p-3 space-y-2.5 max-h-[680px] overflow-y-auto">
            {filteredSeries.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <div className="w-11 h-11 mx-auto rounded-xl bg-slate-100 dark:bg-zinc-800 flex items-center justify-center text-slate-400">
                  <BookOpen className="w-5 h-5" />
                </div>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Chưa có bộ truyện nào khớp bộ lọc. Bấm &ldquo;Tạo bộ truyện
                  mới&rdquo; để bắt đầu.
                </p>
              </div>
            ) : (
              filteredSeries.map((series) => {
                const isSelected = selectedSeries?.id === series.id
                const accent = LANG_ACCENT[series.source_lang]
                const done = series.completed_chapters ?? 0
                const total = series.total_chapters ?? 0
                const pct = calcProgress(done, total)
                const pendingRel = series.pending_relationships_count ?? 0
                return (
                  <div
                    key={series.id}
                    onClick={() => onSelectSeries(series)}
                    className={`relative rounded-xl border overflow-hidden cursor-pointer transition-all ${
                      isSelected
                        ? `${accent.ring} bg-indigo-50/50 dark:bg-indigo-500/10 shadow-xs`
                        : 'border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900/70 hover:border-slate-300 dark:hover:border-zinc-700'
                    }`}
                  >
                    {/* Left language color stripe */}
                    <span
                      aria-hidden="true"
                      className={`absolute left-0 top-0 bottom-0 w-1.5 ${accent.stripe}`}
                    />

                    <div className="pl-4 pr-3 py-3 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h4 className="font-semibold text-sm text-slate-900 dark:text-zinc-100 truncate">
                            {series.title}
                          </h4>
                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 text-[10px] font-semibold rounded border ${LANG_META[series.source_lang].badgeClass}`}
                            >
                              {LANG_META[series.source_lang].short}
                            </span>
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium rounded border ${MODE_META[series.translation_mode].badgeClass}`}
                            >
                              {MODE_META[series.translation_mode].label}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            title="Chỉnh sửa bộ truyện"
                            onClick={(e) => {
                              e.stopPropagation()
                              openEditSeriesModal(series)
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-white dark:hover:bg-zinc-800 cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Xóa bộ truyện"
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleDeleteSeries(series)
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-white dark:hover:bg-zinc-800 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Progress bar */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                          <span>
                            {done}/{total} chương
                          </span>
                          <span className="font-semibold text-slate-700 dark:text-zinc-200">
                            {pct}%
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${accent.bar}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>

                      {/* Compact stats footer */}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-zinc-400">
                        <span>{series.volume_count} tập</span>
                        <span>
                          {(series.approved_glossary_count ?? 0).toLocaleString(
                            'vi-VN',
                          )}{' '}
                          thuật ngữ
                        </span>
                        {pendingRel > 0 && (
                          <span className="text-amber-600 dark:text-amber-400 font-medium">
                            {pendingRel} xưng hô chờ duyệt
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </section>

        {/* Right: Selected Series Workspace */}
        <section className="lg:col-span-8 space-y-5">
          {selectedSeries ? (
            <>
              {/* Hero Series Card */}
              <div
                className={`relative rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs`}
              >
                <div
                  className={`h-1.5 w-full ${LANG_ACCENT[selectedSeries.source_lang].stripe}`}
                />
                <div
                  className={`p-5 bg-gradient-to-br ${LANG_ACCENT[selectedSeries.source_lang].softBg} space-y-4`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 text-xs font-semibold rounded-md border ${LANG_META[selectedSeries.source_lang].badgeClass}`}
                        >
                          {LANG_META[selectedSeries.source_lang].label}
                        </span>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-md border ${MODE_META[selectedSeries.translation_mode].badgeClass}`}
                        >
                          {MODE_META[selectedSeries.translation_mode].label}
                        </span>
                      </div>
                      <h3 className="text-xl font-bold text-slate-900 dark:text-zinc-100">
                        {selectedSeries.title}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-zinc-400">
                        {MODE_META[selectedSeries.translation_mode].desc}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onNavigate('translate')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-indigo-200 dark:border-indigo-500/35 bg-indigo-50/70 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Chỉnh Prompt & Dịch
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditSeriesModal(selectedSeries)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Cấu hình truyện
                      </button>
                    </div>
                  </div>

                  {/* 4 Interactive KPI Tiles */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => onNavigate('translate')}
                      className="text-left rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-white/90 dark:bg-zinc-950/70 p-3.5 hover:border-indigo-400 transition-colors cursor-pointer space-y-1.5"
                    >
                      <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                        <span>Tiến độ dịch</span>
                        <Languages className="w-3.5 h-3.5 text-indigo-500" />
                      </div>
                      <div className="text-xl font-bold text-slate-900 dark:text-zinc-100">
                        {seriesProgress}%
                      </div>
                      <div className="h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                        <div
                          className={`h-full rounded-full ${LANG_ACCENT[selectedSeries.source_lang].bar}`}
                          style={{ width: `${seriesProgress}%` }}
                        />
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => onNavigate('chapters')}
                      className="text-left rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-white/90 dark:bg-zinc-950/70 p-3.5 hover:border-indigo-400 transition-colors cursor-pointer space-y-1"
                    >
                      <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                        <span>Số tập và chương</span>
                        <FileStack className="w-3.5 h-3.5 text-emerald-500" />
                      </div>
                      <div className="text-xl font-bold text-slate-900 dark:text-zinc-100">
                        {selectedSeries.volume_count} tập
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                        {selectedSeries.completed_chapters ?? 0}/
                        {selectedSeries.total_chapters ?? 0} chương đã dịch
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => onNavigate('glossary')}
                      className="text-left rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-white/90 dark:bg-zinc-950/70 p-3.5 hover:border-indigo-400 transition-colors cursor-pointer space-y-1"
                    >
                      <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                        <span>Thuật ngữ đã duyệt</span>
                        <BookMarked className="w-3.5 h-3.5 text-sky-500" />
                      </div>
                      <div className="text-xl font-bold text-slate-900 dark:text-zinc-100">
                        {(
                          selectedSeries.approved_glossary_count ?? 0
                        ).toLocaleString('vi-VN')}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                        Mở Kho thuật ngữ
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => onNavigate('characters')}
                      className="text-left rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-white/90 dark:bg-zinc-950/70 p-3.5 hover:border-indigo-400 transition-colors cursor-pointer space-y-1"
                    >
                      <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                        <span>Xưng hô chờ duyệt</span>
                        <Users className="w-3.5 h-3.5 text-violet-500" />
                      </div>
                      <div
                        className={`text-xl font-bold ${
                          (selectedSeries.pending_relationships_count ?? 0) > 0
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                        }`}
                      >
                        {selectedSeries.pending_relationships_count ?? 0}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1">
                        {(selectedSeries.pending_relationships_count ?? 0) ===
                        0 ? (
                          <>
                            <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                            Đã rà soát gọn
                          </>
                        ) : (
                          'Cần duyệt & khóa'
                        )}
                      </div>
                    </button>
                  </div>
                </div>
              </div>

              {/* Volumes Section with Progress Bars & Per-Volume Quick Navigation */}
              <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
                <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3">
                  <h4 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                    <Layers className="w-4 h-4 text-indigo-500" />
                    Danh sách Tập / Quyển ({volumes.length})
                  </h4>
                  <button
                    type="button"
                    onClick={openCreateVolumeModal}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Thêm tập / quyển
                  </button>
                </div>

                {volumes.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <p className="text-xs text-slate-500 dark:text-zinc-400">
                      Bộ truyện này chưa có tập hoặc quyển nào.
                    </p>
                    <button
                      type="button"
                      onClick={openCreateVolumeModal}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Tạo Tập / Quyển đầu tiên
                    </button>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                    {volumes.map((vol) => {
                      const activeVol = selectedVolume?.id === vol.id
                      const statusMeta = VOLUME_STATUS_META[vol.status]
                      const vDone = vol.completed_chapters ?? 0
                      const vTotal = vol.total_chapters ?? 0
                      const vPct = calcProgress(vDone, vTotal)
                      return (
                        <div
                          key={vol.id}
                          onClick={() => onSelectVolume(vol)}
                          className={`px-5 py-4 space-y-3 cursor-pointer transition-colors ${
                            activeVol
                              ? 'bg-indigo-50/60 dark:bg-indigo-500/10 border-l-3 border-l-indigo-600'
                              : 'hover:bg-slate-50 dark:hover:bg-zinc-800/40 border-l-3 border-l-transparent'
                          }`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 space-y-1 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="inline-flex items-center justify-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900">
                                  #{vol.volume_number}
                                </span>
                                <span className="font-semibold text-sm text-slate-900 dark:text-zinc-100 truncate">
                                  {formatVolumeLabel(vol)}
                                </span>
                                <span
                                  className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-full ${statusMeta.badgeClass}`}
                                >
                                  {statusMeta.label}
                                </span>
                              </div>
                              {vol.volume_summary && (
                                <p className="text-xs text-slate-500 dark:text-zinc-400 line-clamp-1">
                                  {vol.volume_summary}
                                </p>
                              )}
                            </div>

                            {/* Volume edit/import/delete tools */}
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                title="Nhập tệp EPUB, TXT hoặc Word"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onSelectVolume(vol)
                                  setImportingVolume(vol)
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                              >
                                <Upload className="w-3.5 h-3.5" />
                                Nhập sách
                              </button>
                              <button
                                type="button"
                                title="Sửa tập"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  openEditVolumeModal(vol)
                                }}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-white dark:hover:bg-zinc-800 cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Xóa tập"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleDeleteVolume(vol)
                                }}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-white dark:hover:bg-zinc-800 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          {/* Volume Progress + Quick Step Buttons */}
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="flex-1 max-w-xs space-y-1">
                              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-zinc-400">
                                <span>
                                  {vDone}/{vTotal} chương ({vPct}%)
                                </span>
                                <span>
                                  {(vol.glossary_count ?? 0).toLocaleString(
                                    'vi-VN',
                                  )}{' '}
                                  thuật ngữ
                                </span>
                              </div>
                              <div className="h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-indigo-500 transition-all"
                                  style={{ width: `${vPct}%` }}
                                />
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  jumpToVolumeSection(vol, 'chapters')
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 hover:text-indigo-700 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-300 cursor-pointer"
                              >
                                <FileStack className="w-3.5 h-3.5" />
                                Kho chương
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  jumpToVolumeSection(vol, 'glossary')
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 hover:bg-sky-50 hover:text-sky-700 dark:hover:bg-sky-500/15 dark:hover:text-sky-300 cursor-pointer"
                              >
                                <BookMarked className="w-3.5 h-3.5" />
                                Thuật ngữ
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  jumpToVolumeSection(vol, 'translate')
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 cursor-pointer"
                              >
                                <Languages className="w-3.5 h-3.5" />
                                Dịch thuật
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  jumpToVolumeSection(vol, 'proofread')
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-500/25 cursor-pointer"
                              >
                                <CheckCheck className="w-3.5 h-3.5" />
                                Hiệu đính
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="rounded-2xl border border-dashed border-slate-300 dark:border-zinc-700 p-12 text-center space-y-3 bg-white/60 dark:bg-zinc-900/40">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                <FolderPlus className="w-6 h-6" />
              </div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                Bắt đầu dự án dịch đầu tiên
              </h3>
              <p className="text-sm text-slate-500 dark:text-zinc-400 max-w-md mx-auto">
                Tạo một bộ truyện với ngôn ngữ gốc (Nhật, Trung, Hàn hoặc Anh) và chế
                độ dịch mặc định, sau đó thêm Tập / Quyển để bắt đầu.
              </p>
              <button
                type="button"
                onClick={openCreateSeriesModal}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
              >
                <Plus className="w-4 h-4" /> Tạo bộ truyện ngay
              </button>
            </div>
          )}
        </section>
      </div>

      {/* Create/Edit Series Modal (3-tier fixed header/body/footer + Esc/backdrop) */}
      {seriesModalOpen && (
        <div
          onClick={() => {
            if (!savingSeries) setSeriesModalOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveSeries}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl overflow-hidden"
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                {editingSeries ? 'Chỉnh sửa Bộ truyện' : 'Tạo Bộ truyện mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  if (!savingSeries) setSeriesModalOpen(false)
                }}
                aria-label="Đóng"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-5">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-zinc-200 mb-1.5">
                  Tên bộ truyện *
                </label>
                <input
                  type="text"
                  required
                  value={seriesForm.title}
                  onChange={(e) =>
                    setSeriesForm({ ...seriesForm, title: e.target.value })
                  }
                  placeholder="Nhập tên bộ truyện..."
                  className="w-full px-3.5 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-zinc-200 mb-1.5">
                  Ngôn ngữ gốc
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(['ja', 'zh', 'ko', 'en'] as SourceLang[]).map((lang) => {
                    const active = seriesForm.source_lang === lang
                    return (
                      <button
                        key={lang}
                        type="button"
                        onClick={() =>
                          setSeriesForm((prev) => ({
                            ...prev,
                            source_lang: lang,
                            translation_mode:
                              !editingSeries && lang !== 'ja'
                                ? 'hybrid'
                                : prev.translation_mode,
                          }))
                        }
                        className={`px-3 py-2.5 rounded-xl border text-sm font-medium transition-all cursor-pointer ${
                          active
                            ? 'border-indigo-600 bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-400'
                            : 'border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800'
                        }`}
                      >
                        {LANG_META[lang].label}
                      </button>
                    )
                  })}
                </div>

                {seriesForm.source_lang === 'en' && (
                  <label className="mt-2.5 flex items-start gap-2.5 px-3 py-2.5 rounded-xl border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/60 dark:bg-emerald-500/10 text-xs text-emerald-900 dark:text-emerald-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={seriesForm.en_han_viet_mode}
                      onChange={(e) =>
                        setSeriesForm((prev) => ({
                          ...prev,
                          en_han_viet_mode: e.target.checked,
                        }))
                      }
                      className="mt-0.5 rounded border-emerald-400 text-emerald-600 cursor-pointer"
                    />
                    <span>
                      <strong className="font-semibold">
                        Ưu tiên gợi ý Hán-Việt chọn lọc
                      </strong>
                      <span className="block text-[11px] text-emerald-800/80 dark:text-emerald-300/80 mt-0.5">
                        Bật khi dịch truyện Fantasy cổ điển hoặc truyện dịch bắc cầu (Trung/Nhật → Anh → Việt) để ưu tiên từ Hán-Việt trang trọng cho danh hiệu, phép thuật, bảo vật và cảnh giới.
                      </span>
                    </span>
                  </label>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-zinc-200 mb-1.5">
                  Chế độ dịch mặc định
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {(['ln_vn', 'freeform', 'hybrid'] as TranslationMode[]).map(
                    (mode) => {
                      const active = seriesForm.translation_mode === mode
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() =>
                            setSeriesForm({
                              ...seriesForm,
                              translation_mode: mode,
                            })
                          }
                          className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                            active
                              ? 'border-indigo-600 bg-indigo-50 dark:bg-indigo-500/15 dark:border-indigo-400'
                              : 'border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800'
                          }`}
                        >
                          <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                            {MODE_META[mode].label}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
                            {MODE_META[mode].desc}
                          </div>
                        </button>
                      )
                    },
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-indigo-200/70 dark:border-indigo-500/25 bg-indigo-50/50 dark:bg-indigo-500/10 px-4 py-3 text-xs text-indigo-800 dark:text-indigo-200 leading-relaxed">
                Bạn có thể chọn <strong>Prompt mẫu</strong> và chỉnh chi tiết 3
                phần <strong>Vai trò · Nhiệm vụ · Văn phong</strong> ngay tại
                mục <strong>Dịch thuật</strong> trước khi chạy.
              </div>
            </div>

            <div className="shrink-0 px-6 py-4 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!savingSeries) setSeriesModalOpen(false)
                }}
                className="px-4 py-2 rounded-xl text-sm font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingSeries}
                className="px-5 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white cursor-pointer"
              >
                {savingSeries
                  ? 'Đang lưu...'
                  : editingSeries
                    ? 'Lưu thay đổi'
                    : 'Tạo bộ truyện'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create/Edit Volume Modal (3-tier fixed header/body/footer + Esc/backdrop) */}
      {volumeModalOpen && selectedSeries && (
        <div
          data-volume-modal="1"
          onClick={() => {
            if (!savingVolume) setVolumeModalOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveVolume}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl overflow-hidden"
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                {editingVolume
                  ? 'Chỉnh sửa Tập / Quyển'
                  : 'Thêm Tập / Quyển mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  if (!savingVolume) setVolumeModalOpen(false)
                }}
                aria-label="Đóng"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-4">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Thứ tự *
                  </label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={volNumber}
                    onChange={(e) =>
                      setVolNumber(Math.max(1, Number(e.target.value) || 1))
                    }
                    className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Nhãn hiển thị (tự do)
                  </label>
                  <input
                    type="text"
                    value={volTitle}
                    onChange={(e) => setVolTitle(e.target.value)}
                    placeholder="Nhập tên tập hoặc quyển..."
                    className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              </div>

              <div
                data-volume-suggestions="1"
                className="flex flex-wrap items-center gap-1.5 text-[11px]"
              >
                <span className="text-slate-400">Gợi ý nhanh:</span>
                {computeSmartVolumeSuggestions(
                  volumes,
                  volNumber,
                  editingVolume?.id ?? null,
                ).map((sugg) => (
                  <button
                    key={sugg}
                    type="button"
                    onClick={() => setVolTitle(sugg)}
                    className="px-2 py-0.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:border-indigo-400 cursor-pointer"
                  >
                    {sugg}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Trạng thái
                  </label>
                  <select
                    value={volStatus}
                    onChange={(e) =>
                      setVolStatus(e.target.value as VolumeStatus)
                    }
                    className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {(Object.keys(VOLUME_STATUS_META) as VolumeStatus[]).map(
                      (st) => (
                        <option key={st} value={st}>
                          {VOLUME_STATUS_META[st].label}
                        </option>
                      ),
                    )}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                    Mức thân mật nền (1–5)
                  </label>
                  <input
                    type="number"
                    step={0.1}
                    min={1}
                    max={5}
                    value={volRtas}
                    onChange={(e) => setVolRtas(Number(e.target.value) || 3.0)}
                    className="w-full px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Tóm tắt tập (tùy chọn)
                </label>
                <textarea
                  rows={7}
                  value={volSummary}
                  onChange={(e) => setVolSummary(e.target.value)}
                  placeholder="Ghi chú bối cảnh chính của tập hoặc quyển này..."
                  className="w-full min-h-[160px] resize-y px-3 py-2 text-sm leading-relaxed rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                />
              </div>
            </div>

            <div className="shrink-0 px-6 py-4 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!savingVolume) setVolumeModalOpen(false)
                }}
                className="px-4 py-2 rounded-xl text-sm font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingVolume}
                className="px-5 py-2 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white cursor-pointer"
              >
                {savingVolume
                  ? 'Đang lưu...'
                  : editingVolume
                    ? 'Lưu tập'
                    : 'Tạo tập'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Import EPUB/TXT/DOCX Modal */}
      {importingVolume && selectedSeries && (
        <ImportVolumeModal
          volume={importingVolume}
          seriesTitle={selectedSeries.title}
          sourceLang={selectedSeries.source_lang}
          existingChaptersCount={importingVolume.total_chapters ?? 0}
          onClose={() => setImportingVolume(null)}
          onImported={(res) => {
            notify(
              `Đã nhập ${res.chapters_imported} chương (${res.total_chars.toLocaleString('vi-VN')} ký tự) vào ${formatVolumeLabel(importingVolume)}.`,
            )
            setImportingVolume(null)
            void onRefreshSeries(selectedSeries.id)
            void onRefreshVolumes(selectedSeries.id, importingVolume.id)
          }}
        />
      )}
    </div>
  )
}
