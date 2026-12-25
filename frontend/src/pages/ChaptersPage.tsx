import { BookOpen, FileStack, X } from 'lucide-react'
import { useCallback, useState } from 'react'
import { ChapterManagerPanel } from '../components/ChapterManagerPanel'
import { useViewportLayout } from '../lib/useViewportLayout'
import type { AppNotification, Series, Volume } from '../types'

interface ChaptersPageProps {
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onBackToDashboard: () => void
  onRefreshVolumes: (
    seriesId: number | null,
    preferredVolumeId?: number | null,
  ) => Promise<void>
  onNotifySystem?: (
    item: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      dedupeKey?: string
    },
  ) => void
}

export function ChaptersPage({
  selectedSeries,
  selectedVolume,
  onBackToDashboard,
  onRefreshVolumes,
  onNotifySystem,
}: ChaptersPageProps) {
  const viewport = useViewportLayout()
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const notify = useCallback(
    (msg: string) => {
      onNotifySystem?.({
        level: 'success',
        title: 'Kho chương',
        message: msg,
      })
    },
    [onNotifySystem],
  )

  if (!selectedSeries || !selectedVolume) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="max-w-3xl mx-auto py-12 px-4 sm:px-6">
          <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center space-y-3 shadow-xs">
            <FileStack className="w-9 h-9 mx-auto text-indigo-500" />
            <h2 className="text-xl font-bold text-slate-900 dark:text-zinc-100">
              Chọn bộ truyện và tập để mở Kho chương
            </h2>
            <p className="text-sm text-slate-500 dark:text-zinc-400">
              Hãy tạo bộ truyện, thêm tập và nhập sách tại mục Quản lý truyện
              trước khi biên tập danh sách chương.
            </p>
            <button
              type="button"
              onClick={onBackToDashboard}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
            >
              <BookOpen className="w-4 h-4" />
              Đi tới Quản lý truyện
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className={
        viewport.unlockViewportHeight
          ? 'min-h-full flex flex-col p-3 gap-2.5'
          : 'h-full min-h-0 flex flex-col overflow-hidden p-4 gap-3'
      }
    >
      {/* Banners */}
      {errorMsg && (
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs">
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

      {/* Viewport-locked Chapter Manager */}
      <ChapterManagerPanel
        volume={selectedVolume}
        seriesTitle={selectedSeries.title}
        onNotify={notify}
        onError={setErrorMsg}
        onVolumesChanged={() =>
          void onRefreshVolumes(selectedSeries.id, selectedVolume.id)
        }
      />
    </div>
  )
}
