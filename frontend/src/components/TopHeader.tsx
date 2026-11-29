import {
  Activity,
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  HelpCircle,
  Layers,
  Loader2,
  Menu,
  Moon,
  Sun,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { BackgroundJobItem, Series, Volume } from '../types'
import { formatVolumeLabel, LANG_META, MODE_META } from '../types'

interface TopHeaderProps {
  seriesList: Series[]
  volumes: Volume[]
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onSelectSeries: (series: Series | null) => void
  onSelectVolume: (volume: Volume | null) => void
  onOpenHelp: () => void
  onOpenMobileMenu: () => void
  isDark: boolean
  onToggleTheme: () => void
  backendOnline: boolean
  runningJobs: BackgroundJobItem[]
  recentJobs: BackgroundJobItem[]
  onNavigateToJob: (job: BackgroundJobItem) => void
}

export function TopHeader({
  seriesList,
  volumes,
  selectedSeries,
  selectedVolume,
  onSelectSeries,
  onSelectVolume,
  onOpenHelp,
  onOpenMobileMenu,
  isDark,
  onToggleTheme,
  backendOnline,
  runningJobs,
  recentJobs,
  onNavigateToJob,
}: TopHeaderProps) {
  const [jobsOpen, setJobsOpen] = useState(false)
  const jobsPopoverRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!jobsOpen) return
    const onDocClick = (e: MouseEvent) => {
      if (
        jobsPopoverRef.current &&
        !jobsPopoverRef.current.contains(e.target as Node)
      ) {
        setJobsOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [jobsOpen])

  const themeTooltip = isDark
    ? 'Chuyển sang nền Sáng'
    : 'Chuyển sang nền Tối'
  const serverTooltip = backendOnline
    ? 'Máy chủ xử lý: Sẵn sàng'
    : 'Máy chủ xử lý: Mất kết nối'

  const renderJobIndicator = () => {
    if (runningJobs.length === 0 && !jobsOpen) return null
    const firstJob = runningJobs[0]
    const label =
      runningJobs.length === 1 && firstJob.progress_total > 0
        ? `${firstJob.progress_current}/${firstJob.progress_total}`
        : `${runningJobs.length} tác vụ`

    return (
      <div ref={jobsPopoverRef} className="relative">
        <button
          type="button"
          onClick={() => setJobsOpen((o) => !o)}
          aria-label="Xem tiến trình đang chạy nền"
          title="Tiến trình AI đang chạy nền — bấm để xem chi tiết"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-indigo-300 dark:border-indigo-500/40 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/25 transition-colors shrink-0 cursor-pointer"
        >
          {runningJobs.length > 0 ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <Activity className="w-3.5 h-3.5 shrink-0" />
          )}
          <span className="whitespace-nowrap">{label}</span>
        </button>

        {jobsOpen && (
          <div className="absolute right-0 mt-2 w-80 sm:w-96 rounded-2xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl z-50 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-zinc-100">
                <Activity className="w-4 h-4 text-indigo-500" />
                <span>Tiến trình nền ({runningJobs.length} đang chạy)</span>
              </div>
              <button
                type="button"
                onClick={() => setJobsOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800">
              {runningJobs.length === 0 ? (
                <div className="px-4 py-5 text-center text-xs text-slate-500 dark:text-zinc-400">
                  Hiện không có tiến trình nào đang chạy.
                </div>
              ) : (
                runningJobs.map((job) => {
                  const pct =
                    job.progress_total > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (job.progress_current / job.progress_total) * 100,
                          ),
                        )
                      : null
                  return (
                    <div key={job.job_id} className="p-3.5 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-zinc-100">
                            <Loader2 className="w-3.5 h-3.5 text-indigo-500 animate-spin shrink-0" />
                            <span className="truncate">{job.title}</span>
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
                            {job.message || 'Đang xử lý...'}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setJobsOpen(false)
                            onNavigateToJob(job)
                          }}
                          className="inline-flex items-center gap-0.5 px-2 py-1 rounded-lg text-[11px] font-medium border border-slate-200 dark:border-zinc-700 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 shrink-0 cursor-pointer"
                        >
                          Mở
                          <ArrowUpRight className="w-3 h-3" />
                        </button>
                      </div>
                      <div className="space-y-1">
                        <div className="h-1.5 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full bg-indigo-600 transition-all duration-300 ${
                              pct === null ? 'w-1/2 animate-pulse' : ''
                            }`}
                            style={
                              pct !== null ? { width: `${pct}%` } : undefined
                            }
                          />
                        </div>
                        {job.progress_total > 0 && (
                          <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                            <span>
                              {job.progress_current}/{job.progress_total}
                            </span>
                            <span>{pct}%</span>
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })
              )}

              {recentJobs.length > 0 && (
                <div className="p-3 bg-slate-50/70 dark:bg-zinc-950/60 space-y-2">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Vừa hoàn tất gần đây
                  </div>
                  {recentJobs.slice(0, 4).map((job) => (
                    <div
                      key={job.job_id}
                      className="flex items-start justify-between gap-2 text-xs"
                    >
                      <div className="flex items-start gap-1.5 min-w-0">
                        {job.status === 'failed' ? (
                          <AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="font-medium text-slate-800 dark:text-zinc-200 truncate">
                            {job.title}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                            {job.error || job.message || 'Hoàn tất'}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setJobsOpen(false)
                          onNavigateToJob(job)
                        }}
                        className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline shrink-0 cursor-pointer"
                      >
                        Xem
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    )
  }

  const compactUtilityIcons = (
    <>
      <button
        type="button"
        onClick={onToggleTheme}
        title={themeTooltip}
        aria-label={themeTooltip}
        className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors shrink-0 cursor-pointer"
      >
        {isDark ? (
          <Sun className="w-4 h-4 text-amber-400" />
        ) : (
          <Moon className="w-4 h-4 text-slate-600" />
        )}
      </button>

      <button
        type="button"
        title={serverTooltip}
        aria-label={serverTooltip}
        className="relative inline-flex items-center justify-center w-8 h-8 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-600 dark:text-zinc-300 shrink-0 cursor-default"
      >
        {backendOnline ? (
          <Wifi className="w-4 h-4 text-emerald-500" />
        ) : (
          <WifiOff className="w-4 h-4 text-rose-500" />
        )}
        <span
          aria-hidden="true"
          className={`absolute top-1 right-1 w-2 h-2 rounded-full ring-2 ring-white dark:ring-zinc-950 ${
            backendOnline ? 'bg-emerald-500' : 'bg-rose-500 animate-pulse'
          }`}
        />
      </button>
    </>
  )

  return (
    <header className="min-h-14 shrink-0 border-b border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs px-3 sm:px-5 py-2 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 z-20">
      {/* Row 1 (Mobile) / Left group (Desktop) */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {/* Mobile Drawer Menu button (< 1024px) */}
          <button
            type="button"
            onClick={onOpenMobileMenu}
            aria-label="Mở trình đơn điều hướng"
            className="lg:hidden inline-flex items-center justify-center p-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 shrink-0 cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>

          {/* Global Series Selector */}
          <div className="flex items-center gap-1.5 min-w-0 flex-1 sm:flex-initial">
            <BookOpen className="w-4 h-4 text-indigo-500 shrink-0 hidden sm:block" />
            <label
              htmlFor="global-series-select"
              className="text-xs font-medium text-slate-500 dark:text-zinc-400 hidden md:inline shrink-0"
            >
              Truyện:
            </label>
            <select
              id="global-series-select"
              aria-label="Truyện đang làm việc"
              value={selectedSeries?.id ?? ''}
              onChange={(e) => {
                const found = seriesList.find(
                  (s) => s.id === Number(e.target.value),
                )
                onSelectSeries(found ?? null)
              }}
              disabled={seriesList.length === 0}
              className="w-full sm:w-auto px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 sm:max-w-[230px] truncate focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            >
              {seriesList.length === 0 ? (
                <option value="">Chưa có truyện</option>
              ) : (
                seriesList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))
              )}
            </select>
          </div>

          <span className="text-slate-300 dark:text-zinc-700 hidden lg:inline">
            /
          </span>

          {/* Desktop Volume Selector inline */}
          <div className="hidden lg:flex items-center gap-1.5 min-w-0">
            <Layers className="w-4 h-4 text-slate-400 shrink-0" />
            <label
              htmlFor="global-volume-select-desktop"
              className="text-xs font-medium text-slate-500 dark:text-zinc-400 shrink-0"
            >
              Tập:
            </label>
            <select
              id="global-volume-select-desktop"
              aria-label="Tập đang làm việc"
              value={selectedVolume?.id ?? ''}
              onChange={(e) => {
                const found = volumes.find(
                  (v) => v.id === Number(e.target.value),
                )
                onSelectVolume(found ?? null)
              }}
              disabled={volumes.length === 0}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-800 dark:text-zinc-100 max-w-[240px] truncate focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            >
              {volumes.length === 0 ? (
                <option value="">Chưa có tập</option>
              ) : (
                volumes.map((v) => (
                  <option key={v.id} value={v.id}>
                    #{v.volume_number} · {formatVolumeLabel(v)}
                  </option>
                ))
              )}
            </select>
          </div>
        </div>

        {/* Mobile Right controls: Job indicator + Help + 2 compact icon buttons */}
        <div className="flex lg:hidden items-center gap-1.5 shrink-0">
          {renderJobIndicator()}
          <button
            type="button"
            onClick={onOpenHelp}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 shrink-0 cursor-pointer"
            title="Mở hướng dẫn thao tác cho màn hình hiện tại"
          >
            <HelpCircle className="w-3.5 h-3.5 text-indigo-500" />
            <span className="hidden sm:inline">Hướng dẫn</span>
          </button>
          {compactUtilityIcons}
        </div>
      </div>

      {/* Row 2 on Mobile/Tablet (< 1024px): Volume Selector + Badges */}
      <div className="flex lg:hidden items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Layers className="w-4 h-4 text-slate-400 shrink-0" />
          <select
            id="global-volume-select-mobile"
            aria-label="Tập đang làm việc"
            value={selectedVolume?.id ?? ''}
            onChange={(e) => {
              const found = volumes.find((v) => v.id === Number(e.target.value))
              onSelectVolume(found ?? null)
            }}
            disabled={volumes.length === 0}
            className="w-full px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-800 dark:text-zinc-100 truncate focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
          >
            {volumes.length === 0 ? (
              <option value="">Chưa có tập</option>
            ) : (
              volumes.map((v) => (
                <option key={v.id} value={v.id}>
                  #{v.volume_number} · {formatVolumeLabel(v)}
                </option>
              ))
            )}
          </select>
        </div>

        {selectedSeries && (
          <div className="flex items-center gap-1 shrink-0">
            <span
              className={`inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded-md border ${LANG_META[selectedSeries.source_lang].badgeClass}`}
            >
              {LANG_META[selectedSeries.source_lang].short}
            </span>
          </div>
        )}
      </div>

      {/* Desktop Right metadata pills + Job indicator + Contextual Help + 2 compact icon buttons */}
      <div className="hidden lg:flex items-center gap-2 shrink-0">
        {selectedSeries && (
          <div className="flex items-center gap-1.5">
            <span
              className={`inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded-md border ${LANG_META[selectedSeries.source_lang].badgeClass}`}
            >
              {LANG_META[selectedSeries.source_lang].label}
            </span>
            <span
              className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md border ${MODE_META[selectedSeries.translation_mode].badgeClass}`}
            >
              {MODE_META[selectedSeries.translation_mode].label}
            </span>
          </div>
        )}

        {renderJobIndicator()}

        <button
          type="button"
          onClick={onOpenHelp}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer"
          title="Mở hướng dẫn thao tác cho màn hình hiện tại"
        >
          <HelpCircle className="w-3.5 h-3.5 text-indigo-500" />
          <span>Hướng dẫn</span>
        </button>

        {compactUtilityIcons}
      </div>
    </header>
  )
}
