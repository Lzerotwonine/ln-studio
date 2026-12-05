import {
  ArrowUpRight,
  Download,
  Loader2,
  OctagonX,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  clearAiLogsApi,
  extractErrorMessage,
  fetchAiLogs,
  getTranslateEventsUrl,
  stopTranslationJob,
} from '../lib/api'
import type {
  AiLogCategory,
  AiLogEntry,
  BackgroundJobItem,
  Series,
  TranslateLogEvent,
  Volume,
} from '../types'
import { formatVolumeLabel } from '../types'

interface AiLogDrawerProps {
  open: boolean
  onClose: () => void
  selectedSeries: Series | null
  selectedVolume: Volume | null
  runningJobs: BackgroundJobItem[]
  onRefreshJobs?: () => Promise<void> | void
  onNavigateToJob?: (job: BackgroundJobItem) => void
}

type LogFilter = 'all' | AiLogCategory

const FILTER_TABS: Array<{ id: LogFilter; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'translate', label: 'Dịch thuật' },
  { id: 'glossary', label: 'Thuật ngữ' },
  { id: 'continuity', label: 'Nhân vật và Xưng hô' },
]

const CATEGORY_BADGE: Record<AiLogCategory, { label: string; cls: string }> = {
  translate: {
    label: 'Dịch',
    cls: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30',
  },
  glossary: {
    label: 'Thuật ngữ',
    cls: 'bg-sky-500/20 text-sky-300 border-sky-500/30',
  },
  continuity: {
    label: 'Nhân vật',
    cls: 'bg-violet-500/20 text-violet-300 border-violet-500/30',
  },
}

function jobCategoryOf(job: BackgroundJobItem): AiLogCategory {
  if (
    job.job_type === 'glossary_translate' ||
    job.job_type === 'glossary_translate_selected' ||
    job.job_type === 'glossary_fix_han_viet'
  ) {
    return 'glossary'
  }
  if (
    job.job_type === 'continuity_map' ||
    job.job_type === 'continuity_reduce'
  ) {
    return 'continuity'
  }
  return 'translate'
}

export function AiLogDrawer({
  open,
  onClose,
  selectedSeries,
  selectedVolume,
  runningJobs,
  onRefreshJobs,
  onNavigateToJob,
}: AiLogDrawerProps) {
  const [filter, setFilter] = useState<LogFilter>('all')
  const [logs, setLogs] = useState<AiLogEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [sseConnected, setSseConnected] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)

  const volumeId = selectedVolume?.id ?? null
  const seriesId = selectedSeries?.id ?? null

  const activeTranslateJob = useMemo(
    () =>
      runningJobs.find(
        (j) =>
          j.job_type === 'translate_volume' &&
          (volumeId === null || j.volume_id === volumeId),
      ) ?? null,
    [runningJobs, volumeId],
  )

  const filteredRunningJobs = useMemo(
    () =>
      runningJobs.filter((j) =>
        filter === 'all' ? true : jobCategoryOf(j) === filter,
      ),
    [runningJobs, filter],
  )

  const loadLogs = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetchAiLogs({
        category: filter,
        series_id: seriesId,
        volume_id: volumeId,
      })
      setLogs(res.logs)
      setErrorMsg(null)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [filter, seriesId, volumeId])

  useEffect(() => {
    if (!open) return
    void loadLogs()
  }, [open, loadLogs])

  // Poll logs every 2s while drawer is open and jobs are running
  useEffect(() => {
    if (!open || runningJobs.length === 0) return
    const timer = window.setInterval(() => {
      void loadLogs()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [open, runningJobs.length, loadLogs])

  // Live SSE stream for Translation events while drawer is open
  useEffect(() => {
    if (!open || !volumeId || (filter !== 'all' && filter !== 'translate')) {
      setSseConnected(false)
      return
    }
    const es = new EventSource(getTranslateEventsUrl(volumeId))
    es.onopen = () => setSseConnected(true)
    es.onerror = () => setSseConnected(false)
    es.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data) as TranslateLogEvent
        if (parsed.type === 'heartbeat') return
        if (parsed.message) {
          const lvl =
            parsed.level === 'success' ||
            parsed.level === 'warn' ||
            parsed.level === 'error'
              ? parsed.level
              : 'info'
          const nextEntry: AiLogEntry = {
            id: `sse-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            ts: parsed.ts || new Date().toTimeString().slice(0, 8),
            epoch: Date.now() / 1000,
            category: 'translate',
            level: lvl,
            message: parsed.message,
            job_id: `translate-${volumeId}`,
            job_type: 'translate_volume',
            series_id: seriesId,
            volume_id: volumeId,
            chapter_index: parsed.chapter_index ?? null,
            slot: (parsed as { slot?: string | null }).slot ?? null,
          }
          setLogs((prev) => [...prev.slice(-499), nextEntry])
        }
      } catch {
        // ignore malformed event
      }
    }
    return () => {
      es.close()
      setSseConnected(false)
    }
  }, [open, volumeId, seriesId, filter])

  // Auto-scroll to bottom when pinned
  useEffect(() => {
    if (!open || !stickToBottomRef.current) return
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs, open])

  // Close on Escape
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const handleClear = async () => {
    try {
      await clearAiLogsApi({ category: filter, volume_id: volumeId })
      setLogs([])
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleStopTranslate = async (force: boolean) => {
    const targetVolId = activeTranslateJob?.volume_id ?? volumeId
    if (!targetVolId) return
    setStopping(true)
    try {
      await stopTranslationJob(targetVolId, force)
      void onRefreshJobs?.()
      await loadLogs()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setStopping(false)
    }
  }

  const handleDownloadJson = () => {
    const payload = {
      exported_at: new Date().toISOString(),
      app: 'LN-Studio',
      filter,
      series: selectedSeries
        ? {
            id: selectedSeries.id,
            title: selectedSeries.title,
            source_lang: selectedSeries.source_lang,
            translation_mode: selectedSeries.translation_mode,
          }
        : null,
      volume: selectedVolume
        ? {
            id: selectedVolume.id,
            volume_number: selectedVolume.volume_number,
            title: selectedVolume.title,
          }
        : null,
      active_jobs: filteredRunningJobs,
      total_logs: logs.length,
      logs,
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const slug = (selectedSeries?.title || 'ln-studio')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    a.href = url
    a.download = `ai-logs-${slug || 'session'}-${filter}-${stamp}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  if (!open) return null

  return (
    <div
      data-ai-log-drawer-overlay="1"
      className="fixed inset-0 z-50 flex justify-end items-start pt-16 pr-3 sm:pr-4 pb-4 bg-slate-950/35 backdrop-blur-[1px]"
    >
      {/* Clickable outside backdrop to auto-close */}
      <div
        data-ai-log-backdrop="1"
        className="fixed inset-0"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Compact floating right overlay drawer (~2/3 previous footprint: <= 520px x 680px) */}
      <aside
        data-ai-log-drawer="1"
        role="dialog"
        aria-label="Nhật ký AI"
        className="relative z-10 w-[calc(100vw-24px)] sm:w-[460px] lg:w-[520px] h-[min(78vh,680px)] bg-zinc-950 text-zinc-100 rounded-2xl border border-zinc-800 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 shrink-0">
            <Terminal className="w-4 h-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm font-bold text-zinc-100 whitespace-nowrap">
              Nhật ký AI
            </h3>
            {selectedVolume && (
              <span className="px-2 py-0.5 rounded-md bg-zinc-800 text-[11px] text-zinc-300 truncate max-w-[140px]">
                {formatVolumeLabel(selectedVolume)}
              </span>
            )}
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] bg-zinc-900 border border-zinc-800 text-zinc-400 shrink-0">
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  sseConnected || runningJobs.length > 0
                    ? 'bg-emerald-400 animate-pulse'
                    : 'bg-zinc-500'
                }`}
              />
              {runningJobs.length > 0
                ? `${runningJobs.length} đang chạy`
                : 'Sẵn sàng'}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleDownloadJson}
              title="Tải toàn bộ nhật ký đang xem dưới dạng tệp .json"
              className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-100 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-emerald-400" />
              Tải JSON
            </button>
            <button
              type="button"
              onClick={() => void handleClear()}
              title="Xóa nhật ký trong bộ lọc hiện tại"
              className="!min-h-0 inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px] text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xóa nhật ký
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng Nhật ký AI"
              className="!min-h-0 p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Category Filter Tabs + Translate Stop Controls */}
        <div className="shrink-0 px-4 py-2.5 border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-2 bg-zinc-900/60">
          <div className="flex flex-wrap items-center gap-1">
            {FILTER_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`!min-h-0 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                  filter === tab.id
                    ? 'bg-indigo-600 text-white font-semibold'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {activeTranslateJob &&
            (filter === 'all' || filter === 'translate') && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={stopping}
                  onClick={() => void handleStopTranslate(false)}
                  title="Hoàn tất và lưu chương đang dịch rồi mới dừng"
                  className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 disabled:opacity-50 cursor-pointer"
                >
                  <Square className="w-3 h-3" />
                  Dừng sau chương này
                </button>
                <button
                  type="button"
                  disabled={stopping}
                  onClick={() => void handleStopTranslate(true)}
                  title="Hủy ngay lập tức chương đang dịch"
                  className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50 cursor-pointer"
                >
                  <OctagonX className="w-3 h-3" />
                  Dừng ngay
                </button>
              </div>
            )}
        </div>

        {/* Running jobs progress strip */}
        {filteredRunningJobs.length > 0 && (
          <div className="shrink-0 px-4 py-2.5 border-b border-zinc-800 bg-indigo-950/30 space-y-2">
            {filteredRunningJobs.map((job) => {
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
                <div key={job.job_id} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                      <span className="font-semibold text-zinc-100 truncate">
                        {job.title}
                      </span>
                      <span className="text-[11px] text-zinc-400 truncate">
                        {job.message}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {job.progress_total > 0 && (
                        <span className="font-mono text-[11px] text-indigo-300">
                          {job.progress_current}/{job.progress_total}
                        </span>
                      )}
                      {onNavigateToJob && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose()
                            onNavigateToJob(job)
                          }}
                          className="!min-h-0 inline-flex items-center gap-0.5 px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-[10px] text-indigo-300 cursor-pointer"
                        >
                          Mở
                          <ArrowUpRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
                    <div
                      className={`h-full rounded-full bg-indigo-500 transition-all duration-300 ${
                        pct === null ? 'w-1/2 animate-pulse' : ''
                      }`}
                      style={pct !== null ? { width: `${pct}%` } : undefined}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {errorMsg && (
          <div className="shrink-0 mx-4 mt-3 px-3 py-2 rounded-lg bg-rose-500/15 border border-rose-500/30 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        {/* Log Stream Body */}
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget
            stickToBottomRef.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 48
          }}
          className="flex-1 min-h-0 overflow-y-auto p-4 font-mono text-xs space-y-1.5 leading-relaxed"
        >
          {loading && logs.length === 0 ? (
            <div className="text-zinc-500 flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Đang tải nhật ký...
            </div>
          ) : logs.length === 0 ? (
            <div className="text-zinc-500 py-8 text-center font-sans text-xs">
              Chưa có dòng nhật ký nào trong mục này. Các tiến trình Dịch thuật,
              Thuật ngữ và Nhân vật/Xưng hô sẽ tự động ghi lại tại đây.
            </div>
          ) : (
            logs.map((entry) => {
              const color =
                entry.level === 'success'
                  ? 'text-emerald-400'
                  : entry.level === 'warn'
                    ? 'text-amber-300'
                    : entry.level === 'error'
                      ? 'text-rose-400'
                      : 'text-zinc-300'
              const badge = CATEGORY_BADGE[entry.category]
              return (
                <div
                  key={entry.id}
                  className={`flex items-start gap-2 ${color}`}
                >
                  <span className="text-zinc-500 shrink-0 select-none">
                    [{entry.ts || '--:--:--'}]
                  </span>
                  {filter === 'all' && badge && (
                    <span
                      className={`shrink-0 px-1.5 py-0.5 rounded border text-[10px] font-sans font-semibold leading-none mt-0.5 ${badge.cls}`}
                    >
                      {badge.label}
                    </span>
                  )}
                  <span className="flex-1 min-w-0 break-words">
                    {entry.message}
                  </span>
                </div>
              )
            })
          )}
        </div>
      </aside>
    </div>
  )
}
