import {
  AlertTriangle,
  BookOpen,
  Edit3,
  Eye,
  FilePlus2,
  FileText,
  FileUp,
  Languages,
  Link2,
  Loader2,
  Merge,
  Save,
  Scissors,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createManualChapter,
  deleteSingleChapter,
  extractErrorMessage,
  fetchChapterDetail,
  fetchVolumeChapters,
  isRequestCanceled,
  mergeChapterNext,
  splitChapterAtOffset,
  translateVolumeChapterTitles,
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
import { CHAPTER_STATUS_META, formatVolumeLabel } from '../types'

interface ChapterManagerPanelProps {
  volume: Volume
  seriesTitle?: string
  refreshSignal?: number
  onNotify: (msg: string) => void
  onError: (msg: string) => void
  onVolumesChanged?: () => void
}

function suggestTranslatedSplitOffset(
  rawText: string,
  rawOffset: number,
  trText: string,
): number {
  if (!trText.trim()) return 0
  const ratio = Math.max(0.05, Math.min(0.95, rawOffset / Math.max(1, rawText.length)))
  const target = Math.round(trText.length * ratio)
  const candidates: number[] = []
  const re = /\n{2,}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(trText)) !== null) {
    candidates.push(m.index + m[0].length)
  }
  if (candidates.length === 0) {
    const single = /\n/g
    while ((m = single.exec(trText)) !== null) {
      candidates.push(m.index + m[0].length)
    }
  }
  if (candidates.length > 0) {
    let best = candidates[0]
    let bestDist = Math.abs(best - target)
    for (const c of candidates) {
      const d = Math.abs(c - target)
      if (d < bestDist) {
        best = c
        bestDist = d
      }
    }
    if (best > 0 && best < trText.length) return best
  }
  return Math.max(1, Math.min(trText.length - 1, target))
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
  const cardListRef = useRef<HTMLDivElement | null>(null)
  const { hidden: mobileHeaderHidden } = useScrollHideHeader({
    enabled: isCardMode,
    scrollElementRef: cardListRef,
  })

  // Paste new chapter modal
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteTitle, setPasteTitle] = useState('')
  const [pasteRaw, setPasteRaw] = useState('')
  const [savingPaste, setSavingPaste] = useState(false)

  // Preview & Split modal (supports simultaneous Raw + Translated splitting)
  const [inspectChapter, setInspectChapter] = useState<ChapterDetail | null>(
    null,
  )
  const [loadingInspect, setLoadingInspect] = useState(false)
  const [splitOffset, setSplitOffset] = useState<number>(0)
  const [trSplitOffset, setTrSplitOffset] = useState<number>(0)
  const [trSplitManual, setTrSplitManual] = useState<boolean>(false)
  const [splitMarkContinuation, setSplitMarkContinuation] =
    useState<boolean>(true)
  const [splitSecondTitle, setSplitSecondTitle] = useState('')
  const [splitting, setSplitting] = useState(false)
  const [inspectMode, setInspectMode] = useState<'split' | 'edit_raw'>('split')
  const [editRawDraft, setEditRawDraft] = useState('')
  const [savingRawEdit, setSavingRawEdit] = useState(false)
  const [translatingTitles, setTranslatingTitles] = useState(false)
  const splitTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const trSplitTextareaRef = useRef<HTMLTextAreaElement | null>(null)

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
    invalidateCachePrefix(`images:${volume.id}`)
  }, [volume.id])

  // Unified Escape key handler for ChapterManagerPanel modals
  useEffect(() => {
    if (!pasteOpen && !inspectChapter) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (pasteOpen && !savingPaste) {
        setPasteOpen(false)
      } else if (inspectChapter && !splitting && !savingRawEdit) {
        setInspectChapter(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pasteOpen, savingPaste, inspectChapter, splitting, savingRawEdit])

  const handleSaveRawEdit = async () => {
    if (!inspectChapter) return
    if (!editRawDraft.trim()) {
      onError('Nội dung văn bản gốc không được để trống.')
      return
    }
    setSavingRawEdit(true)
    try {
      const updated = await updateChapter(inspectChapter.id, {
        raw_text: editRawDraft,
      })
      setInspectChapter((prev) =>
        prev
          ? {
              ...prev,
              raw_text: editRawDraft.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(),
              source_html: '',
              updated_at: updated.updated_at,
            }
          : prev,
      )
      setChapters((prev) => {
        const next = prev.map((c) => (c.id === updated.id ? updated : c))
        setCached(`chapters:${volume.id}`, next)
        return next
      })
      invalidateChapterCaches()
      onNotify(
        `Đã lưu nội dung gốc #${inspectChapter.chapter_index} (bản dịch được giữ nguyên).`,
      )
      setInspectMode('split')
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setSavingRawEdit(false)
    }
  }

  const handleTranslateMissingTitles = async () => {
    setTranslatingTitles(true)
    try {
      const res = await translateVolumeChapterTitles(volume.id)
      invalidateChapterCaches()
      await loadChapters()
      if (res.updated_count > 0) {
        onNotify(
          `Đã dịch tự động ${res.updated_count} tiêu đề chương cho ${formatVolumeLabel(volume)}.`,
        )
      } else {
        onNotify('Tất cả chương có mục lục trong tập này đã có tiêu đề bản dịch.')
      }
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setTranslatingTitles(false)
    }
  }

  const handlePatchChapter = async (
    ch: ChapterSummary,
    patch: {
      title?: string
      translated_title?: string
      include_in_toc?: boolean
      is_continuation?: boolean
    },
    successMsg?: string,
  ) => {
    try {
      const updated = await updateChapter(ch.id, patch)
      setChapters((prev) => {
        const next = prev.map((item) =>
          item.id === updated.id ? updated : item,
        )
        setCached(`chapters:${volume.id}`, next)
        return next
      })
      invalidateCachePrefix(`translate:${volume.id}`)
      invalidateCachePrefix(`proofread:`)
      if (successMsg) onNotify(successMsg)
    } catch (err) {
      onError(extractErrorMessage(err))
    }
  }

  const handleRenameRaw = (ch: ChapterSummary, nextTitle: string) => {
    const cleaned = nextTitle.trim()
    if (cleaned === (ch.title || '').trim()) return
    void handlePatchChapter(
      ch,
      { title: cleaned },
      cleaned
        ? `Đã cập nhật tiêu đề gốc #${ch.chapter_index}.`
        : `Đã bỏ trống tiêu đề gốc #${ch.chapter_index}.`,
    )
  }

  const handleRenameTranslated = (ch: ChapterSummary, nextTitle: string) => {
    const cleaned = nextTitle.trim()
    if (cleaned === (ch.translated_title || '').trim()) return
    void handlePatchChapter(
      ch,
      { translated_title: cleaned },
      cleaned
        ? `Đã cập nhật tiêu đề dịch #${ch.chapter_index}.`
        : `Đã bỏ trống tiêu đề dịch #${ch.chapter_index}.`,
    )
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
      onNotify(
        `Đã thêm mục #${created.chapter_index}${created.title ? `: ${created.title}` : ''}.`,
      )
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
        `Xóa mục #${ch.chapter_index}${ch.title ? `: "${ch.title}"` : ''}? Các mục sau sẽ tự động đánh lại số thứ tự.`,
      )
    ) {
      return
    }
    try {
      await deleteSingleChapter(ch.id)
      onNotify(`Đã xóa mục #${ch.chapter_index}.`)
      invalidateChapterCaches()
      await loadChapters()
    } catch (err) {
      onError(extractErrorMessage(err))
    }
  }

  const handleMergeNext = async (ch: ChapterSummary) => {
    const hasTr = (ch.translated_chars || 0) > 0
    if (
      !window.confirm(
        `Gộp mục #${ch.chapter_index} và #${ch.chapter_index + 1} thành một chương duy nhất?${hasTr ? '\n(Cả Bản gốc lẫn Bản dịch và ảnh minh họa sẽ được nối liền nguyên vẹn.)' : ''}`,
      )
    ) {
      return
    }
    try {
      const res = await mergeChapterNext(ch.id)
      onNotify(
        `Đã gộp thành #${res.chapter_index} (Gốc ${res.raw_chars.toLocaleString('vi-VN')}${res.translated_chars ? ` · Dịch ${res.translated_chars.toLocaleString('vi-VN')}` : ''} ký tự).`,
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
    setInspectMode('split')
    setEditRawDraft('')
    setSplitOffset(0)
    setTrSplitOffset(0)
    setTrSplitManual(false)
    setSplitMarkContinuation(true)
    setSplitSecondTitle(ch.title ? `${ch.title} (Phần 2)` : '')
    try {
      const detail = await fetchChapterDetail(ch.id)
      setInspectChapter(detail)
      setEditRawDraft(detail.raw_text)
      const midRaw = Math.floor(detail.raw_text.length / 2)
      setSplitOffset(midRaw)
      if (detail.translated_text && detail.translated_text.trim()) {
        setTrSplitOffset(
          suggestTranslatedSplitOffset(
            detail.raw_text,
            midRaw,
            detail.translated_text,
          ),
        )
      }
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setLoadingInspect(false)
    }
  }

  const captureSplitCursor = () => {
    const el = splitTextareaRef.current
    if (!el || !inspectChapter) return
    const nextOff = el.selectionStart
    setSplitOffset(nextOff)
    if (
      !trSplitManual &&
      inspectChapter.translated_text &&
      inspectChapter.translated_text.trim()
    ) {
      setTrSplitOffset(
        suggestTranslatedSplitOffset(
          inspectChapter.raw_text,
          nextOff,
          inspectChapter.translated_text,
        ),
      )
    }
  }

  const captureTrSplitCursor = () => {
    const el = trSplitTextareaRef.current
    if (!el) return
    setTrSplitOffset(el.selectionStart)
    setTrSplitManual(true)
  }

  const handleConfirmSplit = async () => {
    if (!inspectChapter) return
    if (splitOffset <= 0 || splitOffset >= inspectChapter.raw_text.length) {
      onError('Hãy đặt con trỏ vào giữa nội dung Bản gốc để tách chương.')
      return
    }
    const hasTr = Boolean(inspectChapter.translated_text?.trim())
    setSplitting(true)
    try {
      const res = await splitChapterAtOffset(inspectChapter.id, {
        split_offset: splitOffset,
        second_title: splitSecondTitle,
        translated_split_offset: hasTr ? trSplitOffset : null,
        mark_continuation: splitMarkContinuation,
      })
      setInspectChapter(null)
      onNotify(
        `Đã tách thành #${res.first_chapter_index} và #${res.second_chapter_index} (tổng ${res.total_chapters} mục).`,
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
  const totalTrChars = chapters.reduce(
    (acc, c) => acc + (c.translated_chars || 0),
    0,
  )
  const tocCount = chapters.filter(
    (c) =>
      !c.is_continuation &&
      c.include_in_toc !== false &&
      Boolean((c.translated_title || c.title || '').trim()),
  ).length

  const missingTitleCount = chapters.filter(
    (c) =>
      !c.is_continuation &&
      c.include_in_toc !== false &&
      Boolean((c.title || '').trim()) &&
      !Boolean((c.translated_title || '').trim()),
  ).length

  const hasInspectTr = Boolean(inspectChapter?.translated_text?.trim())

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
            Gốc {totalRawChars.toLocaleString('vi-VN')} · Dịch{' '}
            {totalTrChars.toLocaleString('vi-VN')} ký tự · {tocCount} mục lục
            xuất bản
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {chapters.length > 0 && missingTitleCount > 0 && (
            <button
              type="button"
              data-translate-titles-btn="1"
              disabled={translatingTitles}
              onClick={() => void handleTranslateMissingTitles()}
              title="Dịch nhanh tiêu đề bản dịch còn trống cho các chương mục lục mà không dịch lại nội dung"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-violet-200 dark:border-violet-500/35 bg-violet-50/80 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 hover:bg-violet-100 dark:hover:bg-violet-500/25 disabled:opacity-60 cursor-pointer"
            >
              {translatingTitles ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Languages className="w-3.5 h-3.5" />
              )}
              {translatingTitles
                ? 'Đang dịch tiêu đề...'
                : `Dịch tiêu đề (${missingTitleCount})`}
            </button>
          )}

          {chapters.length > 0 && (
            <button
              type="button"
              data-import-docx-tr-btn="1"
              onClick={() => setTranslationImportOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/80 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-500/25 cursor-pointer"
            >
              <FileUp className="w-3.5 h-3.5" />
              Nhập bản dịch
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
              <TableSkeletonRows rows={8} cols={6} />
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
            const isCont = Boolean(ch.is_continuation)
            const incToc = ch.include_in_toc !== false && !isCont
            return (
              <div key={ch.id} className="p-3 space-y-2 text-xs">
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span className="shrink-0 font-mono text-[11px] font-bold text-indigo-600 dark:text-indigo-400">
                      #{ch.chapter_index}
                    </span>
                    <div className="flex-1 min-w-0 space-y-1">
                      <InlineChapterTitle
                        value={ch.title || ''}
                        placeholder="— (tiêu đề gốc trống)"
                        onSave={(v) => handleRenameRaw(ch, v)}
                      />
                      {!isCont && (
                        <InlineChapterTitle
                          value={ch.translated_title || ''}
                          placeholder="Tiêu đề bản dịch (mục lục xuất bản)..."
                          className="text-[11px] text-emerald-700 dark:text-emerald-300 font-medium"
                          onSave={(v) => handleRenameTranslated(ch, v)}
                        />
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span
                      className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium whitespace-nowrap ${stMeta.badgeClass}`}
                    >
                      {stMeta.label}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void handlePatchChapter(
                          ch,
                          isCont
                            ? { is_continuation: false, include_in_toc: true }
                            : { include_in_toc: !incToc },
                        )
                      }
                      className={`!min-h-0 px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer ${
                        isCont
                          ? 'border-slate-200 dark:border-zinc-700 text-slate-400 dark:text-zinc-500'
                          : incToc
                            ? 'border-indigo-200 dark:border-indigo-500/40 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                            : 'border-slate-200 dark:border-zinc-700 text-slate-400 line-through'
                      }`}
                    >
                      {isCont ? 'Nối tiếp' : incToc ? 'Mục lục' : 'Ẩn ML'}
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-zinc-400">
                  <span className="font-mono">
                    Gốc {(ch.raw_chars || ch.char_count).toLocaleString('vi-VN')}{' '}
                    · Dịch {(ch.translated_chars || 0).toLocaleString('vi-VN')}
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
          <table className="w-full min-w-[780px] text-left text-xs border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-zinc-950 text-slate-500 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800">
              <tr>
                <th className="w-12 px-2.5 py-2.5 text-center font-semibold">
                  #
                </th>
                <th className="px-2.5 py-2.5 font-semibold min-w-[180px]">
                  Tiêu đề gốc
                </th>
                <th className="px-2.5 py-2.5 font-semibold min-w-[200px]">
                  Tiêu đề dịch (Mục lục)
                </th>
                <th className="px-2 py-2.5 text-center font-semibold whitespace-nowrap">
                  Mục lục
                </th>
                <th className="px-2.5 py-2.5 text-right font-semibold whitespace-nowrap">
                  Gốc
                </th>
                <th className="px-2.5 py-2.5 text-right font-semibold whitespace-nowrap">
                  Dịch
                </th>
                <th className="px-2.5 py-2.5 font-semibold whitespace-nowrap">
                  Trạng thái
                </th>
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
                const isCont = Boolean(ch.is_continuation)
                const incToc = ch.include_in_toc !== false && !isCont
                const hasEffectiveTitle = Boolean(
                  (ch.translated_title || ch.title || '').trim(),
                )
                return (
                  <tr
                    key={ch.id}
                    data-chapter-row={ch.chapter_index}
                    className={`hover:bg-slate-50/70 dark:hover:bg-zinc-800/40 ${
                      isCont ? 'bg-slate-50/35 dark:bg-zinc-950/30' : ''
                    }`}
                  >
                    <td className="px-2.5 py-1.5 text-center font-mono text-[11px] font-bold text-indigo-600 dark:text-indigo-400 whitespace-nowrap">
                      #{ch.chapter_index}
                    </td>
                    <td className="px-2 py-1.5">
                      <InlineChapterTitle
                        value={ch.title || ''}
                        placeholder="— (bỏ trống)"
                        onSave={(v) => handleRenameRaw(ch, v)}
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      {isCont ? (
                        <span
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] italic text-slate-400 dark:text-zinc-500"
                          title="Đoạn nối tiếp chương trước — tự ghép liền mạch khi xuất file, không tạo Heading 1 mới"
                        >
                          <Link2 className="w-3 h-3 shrink-0" />
                          Nối tiếp chương trên
                        </span>
                      ) : (
                        <InlineChapterTitle
                          value={ch.translated_title || ''}
                          placeholder="Tiêu đề dịch..."
                          className="text-emerald-700 dark:text-emerald-300 font-medium"
                          onSave={(v) => handleRenameTranslated(ch, v)}
                        />
                      )}
                    </td>
                    <td className="px-2 py-1.5 text-center whitespace-nowrap">
                      {isCont ? (
                        <button
                          type="button"
                          data-chapter-toc-toggle={ch.chapter_index}
                          title="Đang là đoạn nối tiếp (không tạo Mục lục riêng). Bấm để tách thành chương độc lập trong Mục lục."
                          onClick={() =>
                            void handlePatchChapter(ch, {
                              is_continuation: false,
                              include_in_toc: true,
                            })
                          }
                          className="!min-h-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 dark:border-zinc-700 text-[10px] font-medium text-slate-500 dark:text-zinc-400 hover:border-indigo-400 hover:text-indigo-600 cursor-pointer"
                        >
                          Nối tiếp
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-chapter-toc-toggle={ch.chapter_index}
                          aria-pressed={incToc && hasEffectiveTitle}
                          title={
                            incToc && hasEffectiveTitle
                              ? 'Hiện trong Mục lục khi xuất DOCX/EPUB (bấm để ẩn)'
                              : !hasEffectiveTitle
                                ? 'Tiêu đề đang trống nên không tạo mục lục'
                                : 'Đang ẩn khỏi Mục lục xuất file (bấm để hiện)'
                          }
                          onClick={() =>
                            void handlePatchChapter(ch, {
                              include_in_toc: !incToc,
                            })
                          }
                          className={`!min-h-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-semibold transition-colors cursor-pointer ${
                            incToc && hasEffectiveTitle
                              ? 'border-indigo-200 dark:border-indigo-500/40 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                              : 'border-slate-200 dark:border-zinc-700 bg-transparent text-slate-400 dark:text-zinc-500 hover:text-slate-600'
                          }`}
                        >
                          <BookOpen className="w-3 h-3" />
                          <span>{incToc && hasEffectiveTitle ? 'Hiện' : 'Ẩn'}</span>
                        </button>
                      )}
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                      {(ch.raw_chars || ch.char_count).toLocaleString('vi-VN')}
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono text-slate-600 dark:text-zinc-300 whitespace-nowrap">
                      {(ch.translated_chars || 0).toLocaleString('vi-VN')}
                    </td>
                    <td className="px-2.5 py-2 whitespace-nowrap">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium ${stMeta.badgeClass}`}
                      >
                        {stMeta.label}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          data-chapter-split-btn={ch.chapter_index}
                          title="Xem trước & Tách chương tại vị trí con trỏ"
                          onClick={() => void openInspectAndSplit(ch)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Xem / Tách</span>
                        </button>
                        <button
                          type="button"
                          disabled={isLast}
                          title="Gộp với chương kế tiếp (nối cả Bản gốc và Bản dịch)"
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

      {/* Paste New Chapter Modal (3-tier fixed header/body/footer + Esc/backdrop) */}
      {pasteOpen && (
        <div
          onClick={() => {
            if (!savingPaste) setPasteOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handlePasteSubmit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xl overflow-hidden"
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                Dán thêm chương mới — {formatVolumeLabel(volume)}
              </h3>
              <button
                type="button"
                onClick={() => {
                  if (!savingPaste) setPasteOpen(false)
                }}
                aria-label="Đóng"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-4 text-sm">
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-1">
                  Tiêu đề chương (để trống nếu không cần tạo mục lục)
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
                  placeholder="Dán nội dung chương gốc vào đây..."
                  className="w-full resize-y px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-sm leading-relaxed"
                />
              </div>
            </div>
            <div className="shrink-0 px-6 py-3.5 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-between">
              <span className="text-xs text-slate-400 font-mono">
                {pasteRaw.trim().length.toLocaleString('vi-VN')} ký tự
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (!savingPaste) setPasteOpen(false)
                  }}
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
      )}

      {/* Preview, Split & Edit Raw Modal (3-tier fixed header/body/footer + Esc/backdrop) */}
      {(loadingInspect || inspectChapter) && (
        <div
          data-chapter-split-modal="1"
          onClick={() => {
            if (!splitting && !savingRawEdit) setInspectChapter(null)
          }}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`w-full ${hasInspectTr ? 'max-w-5xl' : 'max-w-3xl'} max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden`}
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100 truncate">
                  {inspectChapter
                    ? `#${inspectChapter.chapter_index}${inspectChapter.title ? `: ${inspectChapter.title}` : ''}`
                    : 'Đang tải nội dung chương...'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {inspectMode === 'edit_raw'
                    ? 'Chỉnh sửa văn bản gốc (bản dịch giữ nguyên, ảnh và tỷ lệ tự cập nhật).'
                    : 'Đặt con trỏ ở Bản gốc để chọn vị trí tách; vị trí cắt bên Bản dịch được gợi ý tương ứng và có thể chỉnh lại trực tiếp.'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {inspectChapter && (
                  <div className="inline-flex rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-100/80 dark:bg-zinc-950 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setInspectMode('split')}
                      className={`!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium cursor-pointer transition-colors ${
                        inspectMode === 'split'
                          ? 'bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs'
                          : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                      }`}
                    >
                      <Scissors className="w-3.5 h-3.5" />
                      Xem & Tách
                    </button>
                    <button
                      type="button"
                      data-edit-raw-mode-btn="1"
                      onClick={() => {
                        setEditRawDraft(inspectChapter.raw_text)
                        setInspectMode('edit_raw')
                      }}
                      className={`!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium cursor-pointer transition-colors ${
                        inspectMode === 'edit_raw'
                          ? 'bg-white dark:bg-zinc-800 text-amber-700 dark:text-amber-300 shadow-xs'
                          : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200'
                      }`}
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      Sửa nội dung gốc
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (!splitting && !savingRawEdit) setInspectChapter(null)
                  }}
                  aria-label="Đóng"
                  className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {inspectChapter ? (
              inspectMode === 'edit_raw' ? (
                <>
                  <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3 text-xs">
                    {(hasInspectTr ||
                      inspectChapter.status === 'completed' ||
                      inspectChapter.status === 'summarized') && (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-500/35 bg-amber-50/80 dark:bg-amber-500/10 px-3.5 py-2.5 flex items-start gap-2 text-amber-800 dark:text-amber-200">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                        <span>
                          Chương này đã có bản dịch hoặc dữ liệu phân tích. Sau
                          khi lưu, hãy kiểm tra lại đối chiếu trong Hiệu đính
                          nếu bạn thay đổi số đoạn.
                        </span>
                      </div>
                    )}
                    <div
                      className={`grid gap-4 ${
                        hasInspectTr ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
                      }`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-700 dark:text-zinc-200">
                            Bản gốc
                          </span>
                          <span className="font-mono text-[11px] text-slate-500 dark:text-zinc-400">
                            {editRawDraft.trim().length.toLocaleString('vi-VN')} ký tự
                          </span>
                        </div>
                        <textarea
                          data-edit-raw-textarea="1"
                          rows={14}
                          value={editRawDraft}
                          onChange={(e) => setEditRawDraft(e.target.value)}
                          placeholder="Nhập nội dung bản gốc..."
                          className="w-full resize-y p-3.5 rounded-xl border border-amber-300 dark:border-amber-500/40 bg-white dark:bg-zinc-950 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-amber-500/40"
                        />
                      </div>

                      {hasInspectTr && (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                              Bản dịch tiếng Việt
                            </span>
                            <span className="font-mono text-[11px] text-slate-500 dark:text-zinc-400">
                              {inspectChapter.translated_text
                                .trim()
                                .length.toLocaleString('vi-VN')}{' '}
                              ký tự · Chỉ xem
                            </span>
                          </div>
                          <textarea
                            data-edit-raw-readonly-tr="1"
                            readOnly
                            rows={14}
                            value={inspectChapter.translated_text}
                            className="w-full resize-y p-3.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50/80 dark:bg-zinc-950/70 text-sm leading-relaxed text-slate-700 dark:text-zinc-300 focus:outline-none"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 px-6 py-4 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={savingRawEdit}
                      onClick={() => setInspectMode('split')}
                      className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      Hủy sửa
                    </button>
                    <button
                      type="button"
                      data-save-raw-edit-btn="1"
                      disabled={
                        savingRawEdit ||
                        !editRawDraft.trim() ||
                        editRawDraft === inspectChapter.raw_text
                      }
                      onClick={() => void handleSaveRawEdit()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-600 hover:bg-amber-700 disabled:opacity-45 text-white cursor-pointer"
                    >
                      {savingRawEdit ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      {savingRawEdit ? 'Đang lưu...' : 'Lưu nội dung gốc'}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="p-5 flex-1 min-h-0 overflow-y-auto space-y-4 text-xs">
                    <div
                      className={`grid gap-4 ${hasInspectTr ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-700 dark:text-zinc-200">
                            Bản gốc (Raw)
                          </span>
                          <span className="font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                            Cắt #{splitOffset.toLocaleString('vi-VN')} (P1:{' '}
                            {splitOffset.toLocaleString('vi-VN')} · P2:{' '}
                            {Math.max(
                              0,
                              inspectChapter.raw_text.length - splitOffset,
                            ).toLocaleString('vi-VN')}
                            )
                          </span>
                        </div>
                        <textarea
                          ref={splitTextareaRef}
                          readOnly
                          value={inspectChapter.raw_text}
                          onClick={captureSplitCursor}
                          onKeyUp={captureSplitCursor}
                          onSelect={captureSplitCursor}
                          rows={13}
                          className="w-full resize-y p-3.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                        />
                      </div>

                      {hasInspectTr && (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                              Bản dịch tiếng Việt
                            </span>
                            <div className="flex items-center gap-2 font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                              <span>
                                Cắt #{trSplitOffset.toLocaleString('vi-VN')} (P1:{' '}
                                {trSplitOffset.toLocaleString('vi-VN')} · P2:{' '}
                                {Math.max(
                                  0,
                                  inspectChapter.translated_text.length -
                                    trSplitOffset,
                                ).toLocaleString('vi-VN')}
                                )
                              </span>
                              {trSplitManual && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setTrSplitManual(false)
                                    setTrSplitOffset(
                                      suggestTranslatedSplitOffset(
                                        inspectChapter.raw_text,
                                        splitOffset,
                                        inspectChapter.translated_text,
                                      ),
                                    )
                                  }}
                                  className="underline text-indigo-600 dark:text-indigo-400 cursor-pointer font-sans"
                                >
                                  Tự gợi ý
                                </button>
                              )}
                            </div>
                          </div>
                          <textarea
                            ref={trSplitTextareaRef}
                            data-split-translated-textarea="1"
                            readOnly
                            value={inspectChapter.translated_text}
                            onClick={captureTrSplitCursor}
                            onKeyUp={captureTrSplitCursor}
                            onSelect={captureTrSplitCursor}
                            rows={13}
                            className="w-full resize-y p-3.5 rounded-xl border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/30 dark:bg-zinc-950 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
                          />
                          <div className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-zinc-950 text-[11px] text-slate-600 dark:text-zinc-400 truncate">
                            <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                              Đầu Phần 2 dịch:{' '}
                            </span>
                            {inspectChapter.translated_text
                              .slice(trSplitOffset, trSplitOffset + 120)
                              .trim()
                              .replace(/\s+/g, ' ') || '(trống)'}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center rounded-xl bg-indigo-50/60 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/30 p-3.5">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 dark:text-zinc-300 mb-1">
                          Tiêu đề gốc cho Phần 2 (tùy chọn)
                        </label>
                        <input
                          type="text"
                          value={splitSecondTitle}
                          onChange={(e) => setSplitSecondTitle(e.target.value)}
                          placeholder="Để trống nếu không cần tiêu đề..."
                          className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                        />
                      </div>
                      <label className="inline-flex items-start gap-2 cursor-pointer text-slate-700 dark:text-zinc-200 pt-2 sm:pt-4">
                        <input
                          type="checkbox"
                          checked={splitMarkContinuation}
                          onChange={(e) =>
                            setSplitMarkContinuation(e.target.checked)
                          }
                          className="mt-0.5 rounded border-slate-300 text-indigo-600 cursor-pointer"
                        />
                        <span>
                          Đánh dấu Phần 2 là <strong>đoạn nối tiếp</strong> (nối
                          liền khi xuất file, không tạo Mục lục riêng)
                        </span>
                      </label>
                    </div>
                  </div>

                  <div className="shrink-0 px-6 py-4 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex items-center justify-end gap-2">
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
              )
            ) : (
              <div className="p-10 text-center text-sm text-slate-400">
                Đang tải...
              </div>
            )}
          </div>
        </div>
      )}

      {/* Import Pre-translated Modal */}
      {translationImportOpen && (
        <TranslationImportModal
          volume={volume}
          seriesTitle={seriesTitle}
          onClose={() => setTranslationImportOpen(false)}
          onImported={(res) => {
            setTranslationImportOpen(false)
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
  placeholder,
  className = '',
  onSave,
}: {
  value: string
  placeholder?: string
  className?: string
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
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const cleaned = draft.trim()
        if (cleaned !== value.trim()) onSave(cleaned)
        else setDraft(value)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        else if (e.key === 'Escape') {
          setDraft(value)
          e.currentTarget.blur()
        }
      }}
      className={`w-full px-2 py-1 rounded-md border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-transparent focus:bg-white dark:focus:bg-zinc-950 text-xs font-medium text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-600 focus:outline-none ${className}`}
    />
  )
}
