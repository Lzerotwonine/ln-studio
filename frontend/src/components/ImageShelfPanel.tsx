import {
  ArrowLeftRight,
  Check,
  Copy,
  ExternalLink,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  PlusSquare,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  deleteVolumeImageApi,
  extractErrorMessage,
  fetchVolumeImages,
  isRequestCanceled,
  updateVolumeImageApi,
  uploadVolumeImagesApi,
} from '../lib/api'
import { useViewportLayout } from '../lib/useViewportLayout'
import type {
  ImageSide,
  Volume,
  VolumeImageItem,
  VolumeImageListResponse,
} from '../types'
import { formatVolumeLabel } from '../types'
import { TableLoadingBar } from './TableLoadingBar'

interface ImageShelfPanelProps {
  volume: Volume
  variant?: 'page' | 'drawer'
  activeChapterId?: number | null
  onClose?: () => void
  onInsertMarkdown?: (markdownTag: string) => void
  onOpenChapter?: (item: VolumeImageItem) => void
  onNotify?: (msg: string) => void
  onError?: (msg: string) => void
  onCountChange?: (total: number) => void
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  document.body.removeChild(ta)
}

export function ImageShelfPanel({
  volume,
  variant = 'page',
  activeChapterId = null,
  onClose,
  onInsertMarkdown,
  onOpenChapter,
  onNotify,
  onError,
  onCountChange,
}: ImageShelfPanelProps) {
  const viewport = useViewportLayout()
  const isDrawer = variant === 'drawer'

  const [sideFilter, setSideFilter] = useState<'all' | ImageSide>('all')
  const [unusedOnly, setUnusedOnly] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [uploadSide, setUploadSide] = useState<ImageSide>('translated')

  const [data, setData] = useState<VolumeImageListResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [copiedId, setCopiedId] = useState<number | null>(null)
  const [insertedId, setInsertedId] = useState<number | null>(null)
  const [togglingSideId, setTogglingSideId] = useState<number | null>(null)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [zoomItem, setZoomItem] = useState<VolumeImageItem | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const zoomClickTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (zoomClickTimerRef.current !== null) {
        window.clearTimeout(zoomClickTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput), 200)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const loadImages = useCallback(async () => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setLoading(true)
    setLocalError(null)
    try {
      const res = await fetchVolumeImages(volume.id, {
        side: sideFilter,
        q: debouncedQuery,
        unused_only: unusedOnly,
        signal: ctrl.signal,
      })
      if (ctrl.signal.aborted) return
      setData(res)
      onCountChange?.(res.total)
    } catch (err) {
      if (isRequestCanceled(err)) return
      const msg = extractErrorMessage(err)
      setLocalError(msg)
      onError?.(msg)
    } finally {
      if (!ctrl.signal.aborted) {
        setLoading(false)
      }
    }
  }, [volume.id, sideFilter, debouncedQuery, unusedOnly, onCountChange, onError])

  useEffect(() => {
    void loadImages()
    return () => {
      abortRef.current?.abort()
    }
  }, [loadImages])

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || uploading) return
    const files = Array.from(fileList)
    setUploading(true)
    setLocalError(null)
    try {
      const created = await uploadVolumeImagesApi(volume.id, files, {
        side: uploadSide,
        chapter_id: activeChapterId,
      })
      onNotify?.(`Đã tải lên ${created.length} ảnh vào Kho ảnh.`)
      await loadImages()
    } catch (err) {
      const msg = extractErrorMessage(err)
      setLocalError(msg)
      onError?.(msg)
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleCopyTag = async (item: VolumeImageItem) => {
    try {
      await copyText(item.markdown_tag)
      setCopiedId(item.id)
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === item.id ? null : curr))
      }, 1600)
    } catch {
      onError?.('Không thể sao chép mã ảnh vào khay nhớ tạm.')
    }
  }

  const handleInsertTag = (item: VolumeImageItem) => {
    if (!onInsertMarkdown) return
    onInsertMarkdown(item.markdown_tag)
    setInsertedId(item.id)
    window.setTimeout(() => {
      setInsertedId((curr) => (curr === item.id ? null : curr))
    }, 1500)
  }

  const handleSaveCaption = async (item: VolumeImageItem, nextCaption: string) => {
    const trimmed = nextCaption.trim()
    if (trimmed === item.caption) return
    try {
      const updated = await updateVolumeImageApi(item.id, { caption: trimmed })
      setData((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((it) => (it.id === updated.id ? updated : it)),
            }
          : prev,
      )
    } catch (err) {
      const msg = extractErrorMessage(err)
      setLocalError(msg)
      onError?.(msg)
    }
  }

  const handleToggleSide = async (item: VolumeImageItem) => {
    if (togglingSideId === item.id) return
    const nextSide: ImageSide = item.side === 'translated' ? 'raw' : 'translated'
    setTogglingSideId(item.id)
    setLocalError(null)
    try {
      const updated = await updateVolumeImageApi(item.id, { side: nextSide })
      setData((prev) => {
        if (!prev) return prev
        const deltaRaw = nextSide === 'raw' ? 1 : -1
        const nextItems = prev.items
          .map((it) => (it.id === updated.id ? { ...it, side: updated.side } : it))
          .filter((it) => sideFilter === 'all' || it.side === sideFilter)
        return {
          ...prev,
          raw_count: Math.max(0, prev.raw_count + deltaRaw),
          translated_count: Math.max(0, prev.translated_count - deltaRaw),
          items: nextItems,
        }
      })
      onNotify?.(
        `Đã chuyển ảnh #${item.id} sang “${nextSide === 'translated' ? 'Ảnh dịch' : 'Ảnh gốc'}”.`,
      )
    } catch (err) {
      const msg = extractErrorMessage(err)
      setLocalError(msg)
      onError?.(msg)
    } finally {
      setTogglingSideId(null)
    }
  }

  const handleDelete = async (item: VolumeImageItem) => {
    if (deletingId !== null) return
    const usedText =
      item.used_in_chapters.length > 0
        ? `Ảnh đang được tham chiếu ở Chương ${item.used_in_chapters.join(', ')}. Xóa ảnh sẽ làm thiếu hình khi xem trước/xuất sách.`
        : 'Ảnh này chưa được chèn vào chương nào.'
    if (!window.confirm(`Xóa ảnh “${item.display_label}” (${item.filename})?\n${usedText}`)) {
      return
    }
    setDeletingId(item.id)
    setLocalError(null)
    try {
      await deleteVolumeImageApi(item.id, item.used_in_chapters.length > 0)
      onNotify?.(`Đã xóa ảnh ${item.filename}.`)
      await loadImages()
    } catch (err) {
      const msg = extractErrorMessage(err)
      setLocalError(msg)
      onError?.(msg)
    } finally {
      setDeletingId(null)
    }
  }

  const items = data?.items ?? []

  return (
    <div
      data-image-shelf-panel={variant}
      className={
        isDrawer
          ? 'h-full flex flex-col bg-white dark:bg-zinc-900 overflow-hidden'
          : viewport.unlockViewportHeight
            ? 'flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
            : 'flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs'
      }
    >
      {/* Header & Filters */}
      <div className="shrink-0 px-3.5 py-3 border-b border-slate-200 dark:border-zinc-800 space-y-2.5 bg-slate-50/70 dark:bg-zinc-950/50">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ImageIcon className="w-4 h-4 text-indigo-500 shrink-0" />
            <h4 className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate">
              Kho ảnh — {formatVolumeLabel(volume)}
              {data ? ` (${data.total})` : ''}
            </h4>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <select
              aria-label="Phân loại ảnh khi tải lên"
              value={uploadSide}
              onChange={(e) => setUploadSide(e.target.value as ImageSide)}
              className="!min-h-0 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-medium text-slate-700 dark:text-zinc-200"
            >
              <option value="translated">Ảnh dịch</option>
              <option value="raw">Ảnh gốc</option>
            </select>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".jpg,.jpeg,.png,.webp,.gif,.bmp,.avif"
              className="hidden"
              onChange={(e) => void handleUploadFiles(e.target.files)}
            />
            <button
              type="button"
              data-image-shelf-upload-btn="1"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className="!min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white cursor-pointer whitespace-nowrap"
            >
              {uploading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ImagePlus className="w-3.5 h-3.5" />
              )}
              <span>{uploading ? 'Đang tải...' : 'Thêm ảnh'}</span>
            </button>
            {isDrawer && onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Đóng Kho ảnh"
                className="!min-h-0 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Filter pills + Search */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg bg-slate-200/70 dark:bg-zinc-800 p-0.5 text-[11px] font-medium shrink-0">
            {(
              [
                { id: 'all', label: `Tất cả (${data?.total ?? 0})` },
                { id: 'raw', label: `Ảnh gốc (${data?.raw_count ?? 0})` },
                {
                  id: 'translated',
                  label: `Ảnh dịch (${data?.translated_count ?? 0})`,
                },
              ] as Array<{ id: 'all' | ImageSide; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                data-image-shelf-filter={tab.id}
                onClick={() => setSideFilter(tab.id)}
                className={`!min-h-0 px-2 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  sideFilter === tab.id
                    ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 shadow-xs font-semibold'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {(data?.unused_count ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => setUnusedOnly((v) => !v)}
              className={`!min-h-0 px-2 py-1 rounded-lg border text-[11px] font-medium cursor-pointer whitespace-nowrap ${
                unusedOnly
                  ? 'border-amber-400 bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'
                  : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300'
              }`}
            >
              Chưa dùng ({data?.unused_count ?? 0})
            </button>
          )}

          <div className="relative flex-1 min-w-[160px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              data-image-shelf-search="1"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Tìm ID, tên tệp, chương..."
              className="w-full pl-8 pr-7 py-1 text-xs rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 focus:outline-none focus:border-indigo-500"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                className="!min-h-0 absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      <TableLoadingBar active={loading} />

      {localError && (
        <div className="shrink-0 mx-3.5 mt-2.5 px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2">
          <span>{localError}</span>
          <button
            type="button"
            onClick={() => setLocalError(null)}
            className="!min-h-0 p-0.5 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Grid Body */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3.5">
        {items.length === 0 ? (
          <div className="py-12 text-center text-xs text-slate-500 dark:text-zinc-400 space-y-2">
            <ImageIcon className="w-8 h-8 mx-auto text-slate-300 dark:text-zinc-700" />
            <p>
              {data && data.total > 0
                ? 'Không có ảnh nào khớp bộ lọc hiện tại.'
                : 'Tập này chưa có ảnh minh họa. Ảnh trong tệp EPUB/DOCX sẽ tự hiện tại đây hoặc bạn có thể bấm “Thêm ảnh”.'}
            </p>
          </div>
        ) : (
          <div
            className={`grid gap-3 ${
              isDrawer
                ? 'grid-cols-1 sm:grid-cols-2'
                : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4'
            }`}
          >
            {items.map((item) => {
              const isCopied = copiedId === item.id
              const isInserted = insertedId === item.id
              const hasTargetChapter = Boolean(
                item.chapter_id !== null ||
                  item.chapter_index !== null ||
                  item.used_in_chapters.length > 0,
              )
              const orientLabel =
                item.orientation === 'landscape'
                  ? 'Ngang'
                  : item.orientation === 'square'
                    ? 'Vuông'
                    : 'Đứng'
              return (
                <article
                  key={item.id}
                  data-image-shelf-card={item.id}
                  onDoubleClick={(e) => {
                    if (!onOpenChapter || !hasTargetChapter) return
                    const target = e.target as HTMLElement
                    if (
                      target.tagName === 'INPUT' ||
                      target.closest('[data-toggle-image-side]')
                    ) {
                      return
                    }
                    if (zoomClickTimerRef.current !== null) {
                      window.clearTimeout(zoomClickTimerRef.current)
                      zoomClickTimerRef.current = null
                    }
                    setZoomItem(null)
                    onOpenChapter(item)
                  }}
                  title={
                    onOpenChapter && hasTargetChapter
                      ? 'Nhấp đúp để mở chương chứa ảnh trong Hiệu đính'
                      : undefined
                  }
                  className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-950/60 overflow-hidden flex flex-col"
                >
                  {/* Thumbnail + Quick side toggle */}
                  <div className="relative h-40 w-full bg-slate-100 dark:bg-zinc-950 overflow-hidden group">
                    <button
                      type="button"
                      onClick={() => {
                        if (onOpenChapter && hasTargetChapter) {
                          if (zoomClickTimerRef.current !== null) {
                            window.clearTimeout(zoomClickTimerRef.current)
                          }
                          zoomClickTimerRef.current = window.setTimeout(() => {
                            zoomClickTimerRef.current = null
                            setZoomItem(item)
                          }, 210)
                        } else {
                          setZoomItem(item)
                        }
                      }}
                      title={
                        onOpenChapter && hasTargetChapter
                          ? 'Bấm để xem ảnh lớn · Nhấp đúp để mở chương chứa ảnh'
                          : 'Bấm để xem ảnh lớn'
                      }
                      className="!min-h-0 h-full w-full flex items-center justify-center cursor-zoom-in"
                    >
                      <img
                        src={item.url}
                        alt={item.caption || item.display_label}
                        loading="lazy"
                        className="max-h-full max-w-full object-contain transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                    </button>
                    <button
                      type="button"
                      data-toggle-image-side={item.id}
                      disabled={togglingSideId === item.id}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleToggleSide(item)
                      }}
                      title={
                        item.side === 'translated'
                          ? 'Đang là Ảnh dịch — bấm để chuyển sang Ảnh gốc'
                          : 'Đang là Ảnh gốc — bấm để chuyển sang Ảnh dịch'
                      }
                      className={`!min-h-0 absolute top-1.5 left-1.5 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold shadow-xs transition-colors cursor-pointer disabled:opacity-60 ${
                        item.side === 'translated'
                          ? 'bg-emerald-600/95 hover:bg-emerald-700 text-white'
                          : 'bg-slate-800/85 hover:bg-slate-900 text-white'
                      }`}
                    >
                      <span>{item.side === 'translated' ? 'Ảnh dịch' : 'Ảnh gốc'}</span>
                      <ArrowLeftRight className="w-2.5 h-2.5 opacity-85" />
                    </button>
                    <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono bg-black/60 text-white pointer-events-none">
                      #{item.id}
                    </span>
                  </div>

                  {/* Meta & Actions */}
                  <div className="p-2.5 flex-1 flex flex-col gap-1.5 text-xs">
                    <div
                      className="font-semibold text-slate-800 dark:text-zinc-100 truncate"
                      title={item.display_label}
                    >
                      {item.display_label}
                    </div>
                    <div className="flex items-center justify-between gap-1 text-[10px] font-mono text-slate-500 dark:text-zinc-400">
                      <span className="truncate" title={item.filename}>
                        {item.width > 0 && item.height > 0
                          ? `${item.width}×${item.height} · ${orientLabel}`
                          : orientLabel}
                      </span>
                      <span className="shrink-0">{formatFileSize(item.file_size)}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1 text-[10px] text-slate-500 dark:text-zinc-400">
                      {(item.used_in_raw_chapters?.length ?? 0) > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-200/75 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300">
                          Bản gốc: C.{item.used_in_raw_chapters!.join(', ')}
                        </span>
                      )}
                      {(item.used_in_tr_chapters?.length ?? 0) > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100/80 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                          Bản dịch: C.{item.used_in_tr_chapters!.join(', ')}
                        </span>
                      )}
                      {item.used_in_chapters.length === 0 && (
                        <span>Chưa gắn vào chương nào</span>
                      )}
                    </div>

                    <InlineCaptionInput
                      value={item.caption}
                      onSave={(next) => void handleSaveCaption(item, next)}
                    />

                    <div className="pt-1 mt-auto flex items-center gap-1">
                      <button
                        type="button"
                        data-copy-image-tag={item.id}
                        onClick={() => void handleCopyTag(item)}
                        className={`!min-h-0 flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                          isCopied
                            ? 'bg-emerald-600 text-white'
                            : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-700 dark:bg-indigo-500/15 dark:hover:bg-indigo-500/25 dark:text-indigo-300'
                        }`}
                      >
                        {isCopied ? (
                          <Check className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span className="truncate">
                          {isCopied ? 'Đã sao chép' : 'Sao chép mã ảnh'}
                        </span>
                      </button>

                      {onOpenChapter && hasTargetChapter && (
                        <button
                          type="button"
                          data-open-image-chapter={item.id}
                          onClick={() => onOpenChapter(item)}
                          title="Mở chương chứa ảnh"
                          aria-label="Mở chương chứa ảnh"
                          className="!min-h-0 p-1.5 rounded-lg bg-slate-100 hover:bg-indigo-100 text-slate-600 hover:text-indigo-700 dark:bg-zinc-800 dark:hover:bg-indigo-500/20 dark:text-zinc-300 dark:hover:text-indigo-300 transition-colors cursor-pointer shrink-0"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </button>
                      )}

                      {onInsertMarkdown && (
                        <button
                          type="button"
                          data-insert-image-tag={item.id}
                          onClick={() => handleInsertTag(item)}
                          title="Chèn mã ảnh tại con trỏ bản dịch"
                          className={`!min-h-0 inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer shrink-0 ${
                            isInserted
                              ? 'bg-emerald-600 text-white'
                              : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:hover:bg-emerald-500/25 dark:text-emerald-300'
                          }`}
                        >
                          {isInserted ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <PlusSquare className="w-3.5 h-3.5" />
                          )}
                          <span>Chèn</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item)}
                        title="Xóa ảnh"
                        className="!min-h-0 p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 disabled:opacity-40 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>

      {/* Lightbox */}
      {zoomItem && (
        <div
          onClick={() => setZoomItem(null)}
          className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-xs flex flex-col items-center justify-center p-6 gap-3 cursor-zoom-out"
        >
          <button
            type="button"
            onClick={() => setZoomItem(null)}
            className="!min-h-0 absolute top-4 right-4 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={zoomItem.url}
            alt={zoomItem.caption || zoomItem.display_label}
            className="max-w-[92vw] max-h-[82vh] object-contain rounded-xl shadow-2xl"
          />
          <div className="text-xs text-white/90 font-medium text-center">
            {zoomItem.display_label} · {zoomItem.filename}
            {zoomItem.width > 0 ? ` (${zoomItem.width}×${zoomItem.height})` : ''}
          </div>
        </div>
      )}
    </div>
  )
}

function InlineCaptionInput({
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
      onBlur={() => onSave(draft)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        else if (e.key === 'Escape') {
          setDraft(value)
          e.currentTarget.blur()
        }
      }}
      placeholder="Mô tả ảnh..."
      className="w-full px-2 py-1 text-[11px] rounded-md border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900 focus:outline-none focus:border-indigo-400"
    />
  )
}
