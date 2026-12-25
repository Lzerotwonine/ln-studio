import {
  Eye,
  FilePlus2,
  FileText,
  FileUp,
  Merge,
  Scissors,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createManualChapter,
  deleteSingleChapter,
  extractErrorMessage,
  fetchChapterDetail,
  fetchVolumeChapters,
  isRequestCanceled,
  mergeChapterNext,
  splitChapterAtOffset,
  updateChapter,
} from '../lib/api'
import {
  getCached,
  invalidateCachePrefix,
  isDataEqual,
  setCached,
} from '../lib/viewCache'
import { useScrollHideHeader } from '../lib/useScrollHideHeader'
import { useViewportLayout } from '../lib/useViewportLayout'
import { TableLoadingBar, TableSkeletonRows } from './TableLoadingBar'
import { TranslationImportModal } from './TranslationImportModal'
import type {
  ChapterDetail,
  ChapterStatus,
  ChapterSummary,
  Volume,
} from '../types'
import {
  CHAPTER_STATUS_META,
  formatChapterDisplayTitle,
  formatVolumeLabel,
} from '../types'

interface ChapterManagerPanelProps {
  volume: Volume
  seriesTitle?: string
  refreshSignal?: number
  onNotify: (msg: string) => void
  onError: (msg: string) => void
  onVolumesChanged?: () => void
}

export function ChapterManagerPanel({
  volume,
  seriesTitle,
  refreshSignal = 0,
  onNotify,
  onError,
  onVolumesChanged,
}: ChapterManagerPanelProps) {
  const viewport = useViewportLayout()
  const isCardMode = viewport.width < 768
  const cacheKey = `chapters:${volume.id}`
  const [chapters, setChapters] = useState<ChapterSummary[]>(
    () => getCached<ChapterSummary[]>(cacheKey) ?? [],
  )
  const [hasLoaded, setHasLoaded] = useState<boolean>(
    () => getCached<ChapterSummary[]>(cacheKey) !== undefined,
  )
  const [loading, setLoading] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const [translationImportOpen, setTranslationImportOpen] = useState(false)
  const hasAnyTranslation = useMemo(
    () => chapters.some((c) => (c.translated_chars || 0) > 0),
    [chapters],
  )
  const [showTranslationMgmt, setShowTranslationMgmt] = useState<boolean>(() =>
    (getCached<ChapterSummary[]>(cacheKey) ?? []).some(
      (c) => (c.translated_chars || 0) > 0,
    ),
  )
  const prevVolForToggleRef = useRef<number>(volume.id)
  const cardListRef = useRef<HTMLDivElement | null>(null)
  const { hidden: mobileHeaderHidden } = useScrollHideHeader({
    enabled: isCardMode,
    scrollElementRef: cardListRef,
  })

  useEffect(() => {
    if (prevVolForToggleRef.current !== volume.id) {
      prevVolForToggleRef.current = volume.id
      setShowTranslationMgmt(hasAnyTranslation)
    } else if (hasAnyTranslation) {
      // Auto-reveal once translations exist in this volume
      setShowTranslationMgmt((prev) => prev || hasAnyTranslation)
    }
  }, [volume.id, hasAnyTranslation])

  // Paste new chapter modal
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteTitle, setPasteTitle] = useState('')
  const [pasteRaw, setPasteRaw] = useState('')
  const [savingPaste, setSavingPaste] = useState(false)

  // Preview & Split modal
  const [inspectChapter, setInspectChapter] = useState<ChapterDetail | null>(
    null,
  )
  const [loadingInspect, setLoadingInspect] = useState(false)
  const [splitOffset, setSplitOffset] = useState<number>(0)
  const [splitSecondTitle, setSplitSecondTitle] = useState('')
  const [splitting, setSplitting] = useState(false)
  const splitTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  const loadChapters = useCallback(async () => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const key = `chapters:${volume.id}`
    const cached = getCached<ChapterSummary[]>(key)
    if (cached) {
      setChapters((prev) => (isDataEqual(prev, cached) ? prev : cached))
      setHasLoaded(true)
    }
    setLoading(true)
    try {
      const list = await fetchVolumeChapters(volume.id, { signal: ctrl.signal })
      if (ctrl.signal.aborted) return
      setCached(key, list)
      setChapters((prev) => (isDataEqual(prev, list) ? prev : list))
      setHasLoaded(true)
    } catch (err) {
      if (isRequestCanceled(err)) return
      onError(extractErrorMessage(err))
    } finally {
      if (!ctrl.signal.aborted) {
        setLoading(false)
      }
    }
  }, [volume.id, onError])

  useEffect(() => {
    void loadChapters()
    return () => {
      abortRef.current?.abort()
    }
  }, [loadChapters, refreshSignal])

  const invalidateChapterCaches = useCallback(() => {
    invalidateCachePrefix(`chapters:${volume.id}`)
    invalidateCachePrefix(`translate:${volume.id}`)
    invalidateCachePrefix(`proofread:`)
    invalidateCachePrefix(`continuity:${volume.id}`)
  }, [volume.id])

  const handleRename = async (ch: ChapterSummary, nextTitle: string) => {
    const cleaned = nextTitle.trim()
    if (!cleaned || cleaned === ch.title) return
    try {
      const updated = await updateChapter(ch.id, { title: cleaned })
      setChapters((prev) => {
        const next = prev.map((item) => (item.id === updated.id ? updated : item))
        setCached(`chapters:${volume.id}`, next)
        return next
      })
      invalidateCachePrefix(`translate:${volume.id}`)
      invalidateCachePrefix(`proofread:`)
      onNotify(`Đã đổi tên Chương ${ch.chapter_index}.`)
    } catch (err) {
      onError(extractErrorMessage(err))
    }
  }

  const handlePasteSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!pasteRaw.trim()) return
    setSavingPaste(true)
    try {
      const created = await createManualChapter(volume.id, {
        title: pasteTitle.trim(),
        raw_text: pasteRaw,
      })
      setPasteOpen(false)
      setPasteTitle('')
      setPasteRaw('')
      onNotify(`Đã thêm Chương ${created.chapter_index}: ${created.title}.`)
      invalidateChapterCaches()
      await loadChapters()
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setSavingPaste(false)
    }
  }

  const handleDeleteOne = async (ch: ChapterSummary) => {
    if (
      !window.confirm(
        `Xóa Chương ${ch.chapter_index}: "${ch.title}"? Các chương sau sẽ tự động đánh lại số thứ tự.`,
      )
    ) {
      return
    }
    try {
      await deleteSingleChapter(ch.id)
      onNotify(`Đã xóa Chương ${ch.chapter_index}.`)
      invalidateChapterCaches()
      await loadChapters()
    } catch (err) {
      onError(extractErrorMessage(err))
    }
  }

  const handleMergeNext = async (ch: ChapterSummary) => {
    if (
      !window.confirm(
        `Gộp Chương ${ch.chapter_index} và Chương ${ch.chapter_index + 1} thành một chương duy nhất?`,
      )
    ) {
      return
    }
    try {
      const res = await mergeChapterNext(ch.id)
      onNotify(
        `Đã gộp thành Chương ${res.chapter_index} (${res.raw_chars.toLocaleString('vi-VN')} ký tự Raw).`,
      )
      invalidateChapterCaches()
      await loadChapters()
    } catch (err) {
      onError(extractErrorMessage(err))
    }
  }

  const openInspectAndSplit = async (ch: ChapterSummary) => {
    setLoadingInspect(true)
    setInspectChapter(null)
    setSplitOffset(0)
    setSplitSecondTitle(`${ch.title || `Chương ${ch.chapter_index}`} (Phần 2)`)
    try {
      const detail = await fetchChapterDetail(ch.id)
      setInspectChapter(detail)
      setSplitOffset(Math.floor(detail.raw_text.length / 2))
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setLoadingInspect(false)
    }
  }

  const captureSplitCursor = () => {
    const el = splitTextareaRef.current
    if (!el) return
    setSplitOffset(el.selectionStart)
  }

  const handleConfirmSplit = async () => {
    if (!inspectChapter) return
    if (splitOffset <= 0 || splitOffset >= inspectChapter.raw_text.length) {
      onError('Hãy đặt con trỏ vào giữa nội dung văn bản để tách chương.')
      return
    }
    setSplitting(true)
    try {
      const res = await splitChapterAtOffset(inspectChapter.id, {
        split_offset: splitOffset,
        second_title: splitSecondTitle,
      })
      setInspectChapter(null)
      onNotify(
        `Đã tách thành Chương ${res.first_chapter_index} và Chương ${res.second_chapter_index} (tổng ${res.total_chapters} chương).`,
      )
      invalidateChapterCaches()
      await loadChapters()
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setSplitting(false)
    }
  }

  const totalRawChars = chapters.reduce(
    (acc, c) => acc + (c.raw_chars || c.char_count),
    0,
  )

  return (
    <div
      className={
        viewport.unlockViewportHeight
          ? 'flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
          : 'flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
      }
    >
      <div
        className={`shrink-0 px-3.5 sm:px-4 py-3 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2.5 transition-all duration-200 ${
          isCardMode && mobileHeaderHidden
            ? 'max-h-0 !py-0 opacity-0 overflow-hidden border-b-0 pointer-events-none'
            : 'max-h-44 opacity-100'
        }`}
      >
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
            <FileText className="w-4 h-4 text-indigo-500 shrink-0" />
            <span className="truncate">
              Danh sách chương — {formatVolumeLabel(volume)} ({chapters.length})
            </span>
          </h4>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Tổng {totalRawChars.toLocaleString('vi-VN')} ký tự bản gốc · Đổi tên
            trực tiếp, xem hoặc tách tại con trỏ và gộp chương kề nhau.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {chapters.length > 0 && (
            <label
              data-toggle-translation-mgmt="1"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs font-medium text-slate-700 dark:text-zinc-300 cursor-pointer select-none"
              title="Hiện cột số ký tự bản dịch và trạng thái dịch"
            >
              <input
                type="checkbox"
                checked={showTranslationMgmt}
                onChange={(e) => setShowTranslationMgmt(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600 cursor-pointer"
              />
              <span>Hiện quản lý bản dịch</span>
            </label>
          )}

          {chapters.length > 0 && (
            <button
              type="button"
              data-import-docx-tr-btn="1"
              onClick={() => setTranslationImportOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/80 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-500/25 cursor-pointer"
            >
              <FileUp className="w-3.5 h-3.5" />
              Nhập bản dịch (.docx)
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setPasteTitle(`Chương ${chapters.length + 1}`)
              setPasteRaw('')
              setPasteOpen(true)
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
          >
            <FilePlus2 className="w-3.5 h-3.5" />
            Dán thêm chương
          </button>
        </div>
      </div>

      <TableLoadingBar active={loading} />

      {!hasLoaded && loading && chapters.length === 0 ? (
        <div className="flex-1 min-h-[240px] overflow-hidden">
          <table className="w-full text-left text-xs border-collapse">
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
              <TableSkeletonRows rows={8} cols={5} />
            </tbody>
          </table>
        </div>
      ) : chapters.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 dark:text-zinc-400 space-y-2">
          <p>
            Tập này chưa có chương nào. Hãy nhập tệp sách tại mục{' '}
            <strong>Quản lý truyện</strong> hoặc bấm{' '}
            <strong>Dán thêm chương</strong> ngay tại đây.
          </p>
        </div>
      ) : isCardMode ? (
        <div
          ref={cardListRef}
          data-chapters-card-list="1"
          className="divide-y divide-slate-100 dark:divide-zinc-800 overflow-y-auto"
        >
          {chapters.map((ch, idx) => {
            const stMeta =
              CHAPTER_STATUS_META[ch.status as ChapterStatus] ??
              CHAPTER_STATUS_META.pending
            const isLast = idx === chapters.length - 1
            return (
              <div key={ch.id} className="p-3 space-y-2 text-xs">
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span className="shrink-0 font-mono text-[11px] font-bold text-indigo-600 dark:text-indigo-400">
                      #{ch.chapter_index}
                    </span>
                    <div className="flex-1 min-w-0">
                      <InlineChapterTitle
                        value={ch.title || `Chương ${ch.chapter_index}`}
                        onSave={(v) => void handleRename(ch, v)}
                      />
                    </div>
                  </div>
                  {showTranslationMgmt && (
                    <span
                      className={`shrink-0 inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium whitespace-nowrap ${stMeta.badgeClass}`}
                    >
                      {stMeta.label}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-zinc-400">
                  <span className="font-mono">
                    Gốc {(ch.raw_chars || ch.char_count).toLocaleString('vi-VN')}
                    {showTranslationMgmt
                      ? ` · Dịch ${(ch.translated_chars || 0).toLocaleString('vi-VN')}`
                      : ' ký tự'}
                  </span>
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void openInspectAndSplit(ch)}
                      className="!min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium border border-indigo-200 dark:border-indigo-500/35 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      Xem / Tách
                    </button>
                    <button
                      type="button"
                      disabled={isLast}
                      title="Gộp với chương kế tiếp"
                      onClick={() => void handleMergeNext(ch)}
                      className="!min-h-[34px] inline-flex items-center justify-center px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-500 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-30 cursor-pointer"
                    >
                      <Merge className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Xóa chương này"
                      onClick={() => void handleDeleteOne(ch)}
                      className="!min-h-[34px] inline-flex items-center justify-center px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div
          className={
            viewport.unlockViewportHeight
              ? 'overflow-x-auto'
              : 'flex-1 min-h-0 overflow-x-auto overflow-y-auto [scrollbar-gutter:stable]'
          }
        >
          <table className="w-full text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-zinc-950 text-slate-500 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800">
              <tr>
                <th className="px-3 py-2.5 font-semibold min-w-[180px]">
                  Chương & Tiêu đề
                </th>
                <th className="px-2.5 py-2.5 text-right font-semibold whitespace-nowrap">
                  Bản gốc
                </th>
                {showTranslationMgmt && (
                  <>
                    <th className="px-2.5 py-2.5 text-right font-semibold whitespace-nowrap">
                      Dịch
                    </th>
                    <th className="px-2.5 py-2.5 font-semibold whitespace-nowrap">
                      Trạng thái
                    </th>
                  </>
                )}
                <th className="px-3 py-2.5 text-right font-semibold whitespace-nowrap">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
              {chapters.map((ch, idx) => {
                const stMeta =
                  CHAPTER_STATUS_META[ch.status as ChapterStatus] ??
                  CHAPTER_STATUS_META.pending
                const isLast = idx === chapters.length - 1
                const displayLabel = formatChapterDisplayTitle(
                  ch.chapter_index,
                  ch.title,
                )
                return (
                  <tr
                    key={ch.id}
                    className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40"
                  >
                    <td className="px-3 py-1.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="shrink-0 font-mono text-[11px] font-bold text-indigo-600 dark:text-indigo-400">
                          #{ch.chapter_index} Chương {ch.chapter_index}
                        </span>
                        <div className="flex-1 min-w-0" title={displayLabel}>
                          <InlineChapterTitle
                            value={ch.title || `Chương ${ch.chapter_index}`}
                            onSave={(v) => void handleRename(ch, v)}
                          />
                        </div>
                      </div>
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                      {(ch.raw_chars || ch.char_count).toLocaleString('vi-VN')}
                    </td>
                    {showTranslationMgmt && (
                      <>
                        <td className="px-2.5 py-2 text-right font-mono text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                          {(ch.translated_chars || 0).toLocaleString('vi-VN')}
                        </td>
                        <td className="px-2.5 py-2 whitespace-nowrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium ${stMeta.badgeClass}`}
                          >
                            {stMeta.label}
                          </span>
                        </td>
                      </>
                    )}
                    <td className="px-3 py-1.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          title="Xem trước Raw & Tách chương tại vị trí con trỏ"
                          onClick={() => void openInspectAndSplit(ch)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Xem / Tách</span>
                        </button>
                        <button
                          type="button"
                          disabled={isLast}
                          title="Gộp với chương kế tiếp"
                          onClick={() => void handleMergeNext(ch)}
                          className="p-1 rounded-md text-slate-500 hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-30 cursor-pointer"
                        >
                          <Merge className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title="Xóa chương này"
                          onClick={() => void handleDeleteOne(ch)}
                          className="p-1 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Paste New Chapter Modal */}
      {pasteOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                Dán thêm chương mới — {formatVolumeLabel(volume)}
              </h3>
              <button
                type="button"
                onClick={() => setPasteOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handlePasteSubmit} className="p-6 space-y-4 text-sm">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Tiêu đề chương (tùy chọn)
                </label>
                <input
                  type="text"
                  value={pasteTitle}
                  onChange={(e) => setPasteTitle(e.target.value)}
                  placeholder="Nhập tiêu đề chương..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Nội dung văn bản gốc (Raw) *
                </label>
                <textarea
                  rows={10}
                  required
                  value={pasteRaw}
                  onChange={(e) => setPasteRaw(e.target.value)}
                  placeholder="Dán nội dung chương tiếng Nhật / Trung / Hàn vào đây..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-serif text-sm"
                />
              </div>
              <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-zinc-800">
                <span className="text-xs text-slate-400 font-mono">
                  {pasteRaw.trim().length.toLocaleString('vi-VN')} ký tự
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setPasteOpen(false)}
                    className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={savingPaste}
                    className="px-5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer"
                  >
                    {savingPaste ? 'Đang lưu...' : 'Thêm chương'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Preview Raw & Split at Cursor Modal */}
      {(loadingInspect || inspectChapter) && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                  {inspectChapter
                    ? `Xem trước Raw & Tách chương #${inspectChapter.chapter_index}: ${inspectChapter.title}`
                    : 'Đang tải nội dung chương...'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Click đặt con trỏ vào đúng vị trí muốn cắt trong văn bản Raw
                  bên dưới, rồi bấm "Tách tại vị trí con trỏ".
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectChapter(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {inspectChapter ? (
              <>
                <div className="p-6 flex-1 overflow-y-auto space-y-4 text-xs">
                  <textarea
                    ref={splitTextareaRef}
                    readOnly
                    value={inspectChapter.raw_text}
                    onClick={captureSplitCursor}
                    onKeyUp={captureSplitCursor}
                    onSelect={captureSplitCursor}
                    rows={14}
                    className="w-full p-4 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-serif text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center rounded-xl bg-indigo-50/60 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/30 p-3.5">
                    <div className="space-y-0.5">
                      <div className="font-semibold text-indigo-800 dark:text-indigo-300">
                        Vị trí con trỏ: ký tự #{splitOffset}
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-zinc-300 font-mono">
                        Phần 1: {splitOffset.toLocaleString('vi-VN')} ký tự ·
                        Phần 2:{' '}
                        {Math.max(
                          0,
                          inspectChapter.raw_text.length - splitOffset,
                        ).toLocaleString('vi-VN')}{' '}
                        ký tự
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-zinc-300 mb-1">
                        Tiêu đề cho Phần 2
                      </label>
                      <input
                        type="text"
                        value={splitSecondTitle}
                        onChange={(e) => setSplitSecondTitle(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      />
                    </div>
                  </div>
                </div>

                <div className="px-6 py-4 border-t border-slate-200 dark:border-zinc-800 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setInspectChapter(null)}
                    className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    Đóng
                  </button>
                  <button
                    type="button"
                    disabled={
                      splitting ||
                      splitOffset <= 0 ||
                      splitOffset >= inspectChapter.raw_text.length
                    }
                    onClick={() => void handleConfirmSplit()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white cursor-pointer"
                  >
                    <Scissors className="w-3.5 h-3.5" />
                    {splitting ? 'Đang tách...' : 'Tách tại vị trí con trỏ'}
                  </button>
                </div>
              </>
            ) : (
              <div className="p-10 text-center text-sm text-slate-400">
                Đang tải...
              </div>
            )}
          </div>
        </div>
      )}
      {/* Import Pre-translated .docx Modal */}
      {translationImportOpen && (
        <TranslationImportModal
          volume={volume}
          seriesTitle={seriesTitle}
          onClose={() => setTranslationImportOpen(false)}
          onImported={(res) => {
            setTranslationImportOpen(false)
            setShowTranslationMgmt(true)
            invalidateChapterCaches()
            onNotify(
              `Đã nhập bản dịch cho ${res.updated_chapters} chương${res.skipped_empty > 0 ? ` (bỏ qua ${res.skipped_empty} chương trống)` : ''}.`,
            )
            void loadChapters()
            onVolumesChanged?.()
          }}
        />
      )}
    </div>
  )
}

function InlineChapterTitle({
  value,
  onSave,
}: {
  value: string
  onSave: (next: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => {
    setDraft(value)
  }, [value])

  return (
    <input
      type="text"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft.trim() && draft.trim() !== value) onSave(draft)
        else setDraft(value)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        else if (e.key === 'Escape') {
          setDraft(value)
          e.currentTarget.blur()
        }
      }}
      className="w-full px-2 py-1 rounded-md border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-transparent focus:bg-white dark:focus:bg-zinc-950 text-xs font-medium text-slate-900 dark:text-zinc-100 focus:outline-none"
    />
  )
}
