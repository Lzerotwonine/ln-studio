import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  ImageOff,
  Loader2,
  Split,
  Upload,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  commitDocxTranslationImport,
  extractErrorMessage,
  previewDocxTranslationImport,
} from '../lib/api'
import type {
  DocxTranslationCommitResponse,
  DocxTranslationPreviewResponse,
  Volume,
} from '../types'
import { formatChapterDisplayTitle, formatVolumeLabel } from '../types'

interface TranslationImportModalProps {
  volume: Volume
  seriesTitle?: string
  onClose: () => void
  onImported: (result: DocxTranslationCommitResponse) => void
}

const AUTO_PAIR_VALUE = '__auto__'
const SKIP_VALUE = ''

export function TranslationImportModal({
  volume,
  seriesTitle,
  onClose,
  onImported,
}: TranslationImportModalProps) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<DocxTranslationPreviewResponse | null>(
    null,
  )
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // chapter_id -> '__auto__' (use suggested split/auto text) | '' (skip) | String(section_index)
  const [selectionMap, setSelectionMap] = useState<Record<number, string>>({})

  const handleSelectFile = async (picked: File | null) => {
    setFile(picked)
    setPreview(null)
    setSelectionMap({})
    setErrorMsg(null)
    if (!picked) return
    if (!picked.name.toLowerCase().endsWith('.docx')) {
      setErrorMsg('Chỉ hỗ trợ tệp bản dịch định dạng Word (.docx).')
      return
    }
    setLoadingPreview(true)
    try {
      const res = await previewDocxTranslationImport(volume.id, picked)
      setPreview(res)
      const pairByChapter = new Map(
        res.suggested_pairs.map((p) => [p.chapter_id, p]),
      )
      const initSel: Record<number, string> = {}
      for (const ch of res.raw_chapters) {
        const pair = pairByChapter.get(ch.chapter_id)
        if (ch.is_image_only || !pair || !pair.translated_text.trim()) {
          initSel[ch.chapter_id] = SKIP_VALUE
        } else if (pair.split_part) {
          initSel[ch.chapter_id] = AUTO_PAIR_VALUE
        } else if (pair.section_index !== null) {
          initSel[ch.chapter_id] = String(pair.section_index)
        } else {
          initSel[ch.chapter_id] = SKIP_VALUE
        }
      }
      setSelectionMap(initSel)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setLoadingPreview(false)
    }
  }

  const sectionByIdx = useMemo(() => {
    const m = new Map<number, DocxTranslationPreviewResponse['sections'][number]>()
    if (!preview) return m
    for (const s of preview.sections) {
      m.set(s.section_index, s)
    }
    return m
  }, [preview])

  const pairByChapter = useMemo(() => {
    const m = new Map<
      number,
      DocxTranslationPreviewResponse['suggested_pairs'][number]
    >()
    if (!preview) return m
    for (const p of preview.suggested_pairs) {
      m.set(p.chapter_id, p)
    }
    return m
  }, [preview])

  const resolveTextForChapter = (chapterId: number): string => {
    const sel = selectionMap[chapterId] ?? SKIP_VALUE
    if (sel === SKIP_VALUE) return ''
    if (sel === AUTO_PAIR_VALUE) {
      return pairByChapter.get(chapterId)?.translated_text ?? ''
    }
    const secIdx = Number(sel)
    if (Number.isFinite(secIdx)) {
      return sectionByIdx.get(secIdx)?.content ?? ''
    }
    return ''
  }

  const mappedCount = useMemo(() => {
    if (!preview) return 0
    let count = 0
    for (const ch of preview.raw_chapters) {
      if (resolveTextForChapter(ch.chapter_id).trim().length > 0) {
        count += 1
      }
    }
    return count
  }, [preview, selectionMap, sectionByIdx, pairByChapter])

  const handleConfirmImport = async () => {
    if (!preview || committing) return
    const items = preview.raw_chapters
      .map((ch) => ({
        chapter_id: ch.chapter_id,
        translated_text: resolveTextForChapter(ch.chapter_id),
      }))
      .filter((it) => it.translated_text.trim().length > 0)

    if (items.length === 0) {
      setErrorMsg('Chưa có chương nào được ghép với nội dung từ tệp .docx.')
      return
    }
    setCommitting(true)
    setErrorMsg(null)
    try {
      const res = await commitDocxTranslationImport(volume.id, items)
      onImported(res)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setCommitting(false)
    }
  }

  return (
    <div
      data-translation-import-modal="1"
      className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
    >
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
              <FileText className="w-4 h-4 text-emerald-600 shrink-0" />
              Nhập bản dịch có sẵn (.docx)
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-400 truncate mt-0.5">
              {seriesTitle ? `${seriesTitle} · ` : ''}
              {formatVolumeLabel(volume)} · Tự tách chương theo Heading trong
              Word, giữ in đậm/in nghiêng và bỏ qua chương chỉ có ảnh.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4 text-xs">
          {errorMsg && (
            <div className="flex items-start gap-2 px-3.5 py-2.5 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* File Picker */}
          <label className="flex flex-col sm:flex-row items-center justify-between gap-3 p-4 rounded-xl border-2 border-dashed border-slate-300 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950/60 hover:border-emerald-400 transition-colors cursor-pointer">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                {loadingPreview ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4" />
                )}
              </div>
              <div className="min-w-0">
                <div className="font-semibold text-sm text-slate-800 dark:text-zinc-100 truncate">
                  {file
                    ? file.name
                    : 'Chọn tệp Word (.docx) chứa bản dịch tiếng Việt'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {loadingPreview
                    ? 'Đang phân tích cấu trúc Heading và đối chiếu với kho chương gốc...'
                    : file
                      ? `${(file.size / 1024).toFixed(1)} KB · Bấm để chọn tệp khác`
                      : 'Hệ thống nhận diện Heading 1/2/3 hoặc dòng “Chương ...”, tự bỏ qua chương ảnh gốc (< 50 ký tự).'}
                </div>
              </div>
            </div>
            <span className="shrink-0 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 font-semibold text-slate-700 dark:text-zinc-200">
              Chọn tệp .docx
            </span>
            <input
              type="file"
              accept=".docx"
              className="hidden"
              onChange={(e) => void handleSelectFile(e.target.files?.[0] ?? null)}
            />
          </label>

          {/* Pairing Preview */}
          {preview && (
            <div className="space-y-3">
              {/* Summary Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-zinc-950/70 border border-slate-200 dark:border-zinc-800">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-slate-800 dark:text-zinc-100">
                    Tìm thấy {preview.sections.length} mục trong .docx
                  </span>
                  <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                    Sẽ nhập: {mappedCount}/{preview.raw_chapters.length} chương
                  </span>
                  {preview.skipped_image_chapters > 0 && (
                    <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 font-medium">
                      <ImageOff className="w-3.5 h-3.5" />
                      Bỏ qua {preview.skipped_image_chapters} chương ảnh
                    </span>
                  )}
                  {preview.used_proportional_split && (
                    <span className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-medium">
                      <Split className="w-3.5 h-3.5" />
                      Đã tự chia đều theo ranh giới đoạn
                    </span>
                  )}
                </div>
              </div>

              {/* 2-Column Pairing List */}
              <div className="rounded-xl border border-slate-200 dark:border-zinc-800 overflow-hidden divide-y divide-slate-100 dark:divide-zinc-800">
                <div className="hidden md:grid grid-cols-12 gap-3 px-3.5 py-2 bg-slate-100 dark:bg-zinc-950 text-[11px] font-semibold uppercase text-slate-500 dark:text-zinc-400">
                  <div className="col-span-5">Chương gốc trong tập</div>
                  <div className="col-span-7">
                    Mục bản dịch tương ứng trong .docx
                  </div>
                </div>
                {preview.raw_chapters.map((ch) => {
                  const pair = pairByChapter.get(ch.chapter_id)
                  const selVal = selectionMap[ch.chapter_id] ?? SKIP_VALUE
                  const resolvedText = resolveTextForChapter(ch.chapter_id)
                  const previewSnippet = resolvedText.slice(0, 220)
                  return (
                    <div
                      key={ch.chapter_id}
                      data-docx-pair-row={ch.chapter_index}
                      className={`grid grid-cols-1 md:grid-cols-12 gap-3 px-3.5 py-2.5 items-start ${
                        ch.is_image_only
                          ? 'bg-amber-50/40 dark:bg-amber-500/5'
                          : ''
                      }`}
                    >
                      {/* Left: Raw Chapter */}
                      <div className="md:col-span-5 space-y-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-slate-900 dark:text-zinc-100 break-words">
                            {formatChapterDisplayTitle(
                              ch.chapter_index,
                              ch.title,
                            )}
                          </span>
                          {ch.is_image_only && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                              <ImageOff className="w-2.5 h-2.5" />
                              Bỏ qua chương ảnh
                            </span>
                          )}
                          {pair?.split_part && selVal === AUTO_PAIR_VALUE && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
                              <Split className="w-2.5 h-2.5" />
                              {pair.split_part}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">
                          Bản gốc: {ch.raw_text_chars.toLocaleString('vi-VN')} ký
                          tự
                          {ch.has_existing_translation && (
                            <span className="ml-1.5 text-amber-600 dark:text-amber-400">
                              (Đã có bản dịch — sẽ ghi đè nếu chọn)
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Right: Mapped .docx Section Dropdown + Preview */}
                      <div className="md:col-span-7 space-y-1.5 min-w-0">
                        <select
                          aria-label={`Chọn mục bản dịch cho Chương ${ch.chapter_index}`}
                          value={selVal}
                          onChange={(e) => {
                            const v = e.target.value
                            setSelectionMap((prev) => ({
                              ...prev,
                              [ch.chapter_id]: v,
                            }))
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-medium text-slate-800 dark:text-zinc-100"
                        >
                          <option value={SKIP_VALUE}>
                            — Không nhập chương này —
                          </option>
                          {pair?.split_part && pair.translated_text.trim() && (
                            <option value={AUTO_PAIR_VALUE}>
                              ★ Tự chia tỷ lệ ({pair.split_part} ·{' '}
                              {pair.translated_chars.toLocaleString('vi-VN')} ký
                              tự)
                            </option>
                          )}
                          {preview.sections.map((sec) => (
                            <option
                              key={sec.section_index}
                              value={String(sec.section_index)}
                            >
                              #{sec.section_index + 1} · {sec.title} (
                              {sec.char_count.toLocaleString('vi-VN')} ký tự)
                            </option>
                          ))}
                        </select>
                        {previewSnippet && (
                          <p className="text-[11px] text-slate-500 dark:text-zinc-400 line-clamp-2 bg-slate-50 dark:bg-zinc-950/60 px-2.5 py-1.5 rounded-lg border border-slate-100 dark:border-zinc-800">
                            {previewSnippet}
                          </p>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 py-3.5 border-t border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3 bg-slate-50/70 dark:bg-zinc-950/50">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {preview
              ? `Sẵn sàng lưu bản dịch vào ${mappedCount} chương (không ảnh hưởng bản gốc).`
              : 'Chọn tệp .docx để xem trước ghép cặp từng chương trước khi lưu.'}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
            >
              Đóng
            </button>
            <button
              type="button"
              data-confirm-docx-import="1"
              disabled={!preview || mappedCount === 0 || committing}
              onClick={() => void handleConfirmImport()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white cursor-pointer"
            >
              {committing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              {committing ? 'Đang nhập...' : `Xác nhận nhập (${mappedCount})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
