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

const IMAGE_LINE_RE =
  /^!\[[^\]]*\]\((?:images\/[^/\s)]+|\/api\/media\/vol_\d+\/[^/\s)]+|https?:\/\/[^\s)]+)\)$/
const SCENE_BREAK_RE =
  /^(?:\*\s*\*\s*\*|-\s*-\s*-|_\s*_\s*_|◆+|◇+|★+|☆+|■+|●+|~{3,})$/

function isPreferredBoundary(para: string): boolean {
  const s = para.trim()
  return IMAGE_LINE_RE.test(s) || SCENE_BREAK_RE.test(s)
}

function splitContentProportionallyClient(
  content: string,
  weights: number[],
): string[] {
  const n = weights.length
  if (n <= 1) return [content]
  const norm = (content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (!norm) return Array(n).fill('')

  const sep = norm.includes('\n\n') ? '\n\n' : '\n'
  const paras = norm.split(sep).filter((p) => p.trim().length > 0)
  if (paras.length <= 1) return [norm, ...Array(n - 1).fill('')]

  const totalW = Math.max(
    1,
    weights.reduce((acc, w) => acc + Math.max(1, w), 0),
  )
  const cumRatios: number[] = []
  let accW = 0
  for (let i = 0; i < n - 1; i++) {
    accW += Math.max(1, weights[i])
    cumRatios.push(accW / totalW)
  }

  const prefix: number[] = [0]
  for (const p of paras) prefix.push(prefix[prefix.length - 1] + p.length)
  const totalChars = Math.max(1, prefix[prefix.length - 1])
  const tolerance = Math.max(250, totalChars * 0.14)

  const cuts: number[] = [0]
  let prevCut = 0
  for (let rIdx = 0; rIdx < cumRatios.length; rIdx++) {
    const targetChars = cumRatios[rIdx] * totalChars
    const remainingSlots = n - 1 - rIdx
    const maxCut = paras.length - remainingSlots
    const minCut = prevCut + 1
    if (minCut > maxCut) {
      cuts.push(Math.max(prevCut, Math.min(paras.length, maxCut)))
      continue
    }
    let bestCut = minCut
    let bestCost = Number.POSITIVE_INFINITY
    for (let cand = minCut; cand <= maxCut; cand++) {
      const diff = Math.abs(prefix[cand] - targetChars)
      let bonus = 0
      if (
        diff <= tolerance &&
        (isPreferredBoundary(paras[cand - 1]) ||
          (cand < paras.length && isPreferredBoundary(paras[cand])))
      ) {
        bonus = tolerance * 0.65
      }
      const cost = diff - bonus
      if (cost < bestCost) {
        bestCost = cost
        bestCut = cand
      }
    }
    cuts.push(bestCut)
    prevCut = bestCut
  }
  cuts.push(paras.length)

  const parts: string[] = []
  for (let i = 0; i < n; i++) {
    parts.push(paras.slice(cuts[i], cuts[i + 1]).join(sep).trim())
  }
  return parts
}

function getRatioRange(sourceLang?: string): { min: number; max: number } {
  const lang = (sourceLang || 'ja').toLowerCase()
  if (lang === 'en') return { min: 0.75, max: 1.65 }
  if (lang === 'ko') return { min: 1.0, max: 2.8 }
  return { min: 0.9, max: 2.8 }
}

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
  const [keepPreamble, setKeepPreamble] = useState(false)
  const [prependTitleToBody, setPrependTitleToBody] = useState(false)
  const [allowOneToMany, setAllowOneToMany] = useState(false)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // chapter_id -> '__auto__' | '' (skip) | String(section_index)
  const [selectionMap, setSelectionMap] = useState<Record<number, string>>({})
  // chapter_id -> user-edited translated title override
  const [titleOverrides, setTitleOverrides] = useState<Record<number, string>>({})

  const loadPreviewForFile = async (picked: File, nextKeepPreamble: boolean) => {
    setLoadingPreview(true)
    setErrorMsg(null)
    try {
      const res = await previewDocxTranslationImport(volume.id, picked, {
        keepPreamble: nextKeepPreamble,
      })
      setPreview(res)
      const pairByChapter = new Map(
        res.suggested_pairs.map((p) => [p.chapter_id, p]),
      )
      const initSel: Record<number, string> = {}
      const initTitles: Record<number, string> = {}
      for (const ch of res.raw_chapters) {
        const pair = pairByChapter.get(ch.chapter_id)
        if (ch.is_image_only || !pair || !pair.translated_text.trim()) {
          initSel[ch.chapter_id] = SKIP_VALUE
        } else if (pair.split_part) {
          initSel[ch.chapter_id] = AUTO_PAIR_VALUE
          if (pair.translated_title) {
            initTitles[ch.chapter_id] = pair.translated_title
          }
        } else if (pair.section_index !== null) {
          initSel[ch.chapter_id] = String(pair.section_index)
          if (pair.translated_title) {
            initTitles[ch.chapter_id] = pair.translated_title
          }
        } else {
          initSel[ch.chapter_id] = SKIP_VALUE
        }
      }
      setSelectionMap(initSel)
      setTitleOverrides(initTitles)
      if (res.used_proportional_split) {
        setAllowOneToMany(true)
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setLoadingPreview(false)
    }
  }

  const handleSelectFile = async (picked: File | null) => {
    setFile(picked)
    setPreview(null)
    setSelectionMap({})
    setTitleOverrides({})
    setErrorMsg(null)
    if (!picked) return
    const lower = picked.name.toLowerCase()
    if (
      !lower.endsWith('.docx') &&
      !lower.endsWith('.epub') &&
      !lower.endsWith('.txt')
    ) {
      setErrorMsg(
        'Chỉ hỗ trợ tệp bản dịch định dạng .docx, .epub hoặc .txt.',
      )
      return
    }
    await loadPreviewForFile(picked, keepPreamble)
  }

  const handleToggleKeepPreamble = async (checked: boolean) => {
    setKeepPreamble(checked)
    if (file) {
      await loadPreviewForFile(file, checked)
    }
  }

  const sectionByIdx = useMemo(() => {
    const m = new Map<
      number,
      DocxTranslationPreviewResponse['sections'][number]
    >()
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

  // Compute resolved text/title/split badge per chapter (supports dynamic 1-to-many proportional splitting!)
  const resolvedByChapter = useMemo(() => {
    const out = new Map<
      number,
      { text: string; title: string; splitBadge: string }
    >()
    if (!preview) return out

    // Group chapters that manually point to the SAME numeric section_index
    const chaptersBySection = new Map<
      number,
      DocxTranslationPreviewResponse['raw_chapters']
    >()
    for (const ch of preview.raw_chapters) {
      const sel = selectionMap[ch.chapter_id] ?? SKIP_VALUE
      if (sel === SKIP_VALUE || sel === AUTO_PAIR_VALUE) continue
      const secIdx = Number(sel)
      if (!Number.isFinite(secIdx)) continue
      const arr = chaptersBySection.get(secIdx) ?? []
      arr.push(ch)
      chaptersBySection.set(secIdx, arr)
    }

    // Pre-split any section assigned to >= 2 chapters
    const splitLookup = new Map<
      number,
      { chunk: string; partLabel: string; defaultTitle: string }
    >()
    for (const [secIdx, chList] of chaptersBySection.entries()) {
      const sec = sectionByIdx.get(secIdx)
      if (!sec) continue
      if (chList.length >= 2) {
        const weights = chList.map((c) => Math.max(1, c.raw_text_chars))
        const chunks = splitContentProportionallyClient(sec.content, weights)
        chList.forEach((c, idx) => {
          splitLookup.set(c.chapter_id, {
            chunk: chunks[idx] ?? '',
            partLabel: `Phần ${idx + 1}/${chList.length}`,
            defaultTitle:
              idx === 0 ? sec.title : `${sec.title} (Phần ${idx + 1})`,
          })
        })
      }
    }

    for (const ch of preview.raw_chapters) {
      const sel = selectionMap[ch.chapter_id] ?? SKIP_VALUE
      if (sel === SKIP_VALUE) {
        out.set(ch.chapter_id, { text: '', title: '', splitBadge: '' })
        continue
      }
      if (sel === AUTO_PAIR_VALUE) {
        const pair = pairByChapter.get(ch.chapter_id)
        out.set(ch.chapter_id, {
          text: pair?.translated_text ?? '',
          title:
            titleOverrides[ch.chapter_id] ?? pair?.translated_title ?? '',
          splitBadge: pair?.split_part ?? '',
        })
        continue
      }
      const splitInfo = splitLookup.get(ch.chapter_id)
      if (splitInfo) {
        out.set(ch.chapter_id, {
          text: splitInfo.chunk,
          title: titleOverrides[ch.chapter_id] ?? splitInfo.defaultTitle,
          splitBadge: splitInfo.partLabel,
        })
        continue
      }
      const sec = sectionByIdx.get(Number(sel))
      out.set(ch.chapter_id, {
        text: sec?.content ?? '',
        title: titleOverrides[ch.chapter_id] ?? sec?.title ?? '',
        splitBadge: '',
      })
    }
    return out
  }, [preview, selectionMap, titleOverrides, sectionByIdx, pairByChapter])

  const handleSelectSection = (chapterId: number, nextVal: string) => {
    setSelectionMap((prev) => {
      const next = { ...prev }
      // Exclusive mode: if another chapter already holds this numeric section, move it cleanly!
      if (
        !allowOneToMany &&
        nextVal !== SKIP_VALUE &&
        nextVal !== AUTO_PAIR_VALUE
      ) {
        for (const [cidStr, existingVal] of Object.entries(next)) {
          const cid = Number(cidStr)
          if (cid !== chapterId && existingVal === nextVal) {
            next[cid] = SKIP_VALUE
          }
        }
      }
      next[chapterId] = nextVal
      return next
    })

    // Sync default translated title when user picks a new section
    if (nextVal !== SKIP_VALUE && nextVal !== AUTO_PAIR_VALUE) {
      const sec = sectionByIdx.get(Number(nextVal))
      if (sec) {
        setTitleOverrides((prev) => ({ ...prev, [chapterId]: sec.title }))
      }
    } else if (nextVal === SKIP_VALUE) {
      setTitleOverrides((prev) => {
        const copy = { ...prev }
        delete copy[chapterId]
        return copy
      })
    }
  }

  const mappedCount = useMemo(() => {
    if (!preview) return 0
    let count = 0
    for (const ch of preview.raw_chapters) {
      if ((resolvedByChapter.get(ch.chapter_id)?.text ?? '').trim().length > 0) {
        count += 1
      }
    }
    return count
  }, [preview, resolvedByChapter])

  const ratioBounds = getRatioRange(preview?.source_lang)

  const handleConfirmImport = async () => {
    if (!preview || committing) return
    const items = preview.raw_chapters
      .map((ch) => {
        const resolved = resolvedByChapter.get(ch.chapter_id)
        return {
          chapter_id: ch.chapter_id,
          translated_text: resolved?.text ?? '',
          translated_title: resolved?.title ?? '',
        }
      })
      .filter((it) => it.translated_text.trim().length > 0)

    if (items.length === 0) {
      setErrorMsg('Chưa có chương nào được ghép với nội dung bản dịch.')
      return
    }
    setCommitting(true)
    setErrorMsg(null)
    try {
      const res = await commitDocxTranslationImport(volume.id, items, {
        prependTitleToBody,
      })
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
      <div className="w-full max-w-5xl max-h-[92vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
              <FileText className="w-4 h-4 text-emerald-600 shrink-0" />
              Nhập bản dịch có sẵn (.docx / .epub / .txt)
            </h3>
            <p className="text-xs text-slate-500 dark:text-zinc-400 truncate mt-0.5">
              {seriesTitle ? `${seriesTitle} · ` : ''}
              {formatVolumeLabel(volume)} · Tự tách chương, bảo toàn tiêu đề
              dịch, giữ in đậm/nghiêng và kiểm tra tỷ lệ dịch / gốc.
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
                    : 'Chọn tệp bản dịch (.docx, .epub hoặc .txt)'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {loadingPreview
                    ? 'Đang tách chương và đối chiếu với kho chương gốc...'
                    : file
                      ? `${(file.size / 1024).toFixed(1)} KB · Bấm để chọn tệp khác`
                      : 'Hỗ trợ Word (.docx), Ebook (.epub) và văn bản (.txt).'}
                </div>
              </div>
            </div>
            <span className="shrink-0 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 font-semibold text-slate-700 dark:text-zinc-200">
              Chọn tệp
            </span>
            <input
              type="file"
              accept=".docx,.epub,.txt"
              className="hidden"
              onChange={(e) => void handleSelectFile(e.target.files?.[0] ?? null)}
            />
          </label>

          {/* Import Options Row */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-zinc-950/70 border border-slate-200 dark:border-zinc-800">
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-200">
              <input
                type="checkbox"
                data-keep-preamble-checkbox="1"
                checked={keepPreamble}
                onChange={(e) => void handleToggleKeepPreamble(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600 cursor-pointer"
              />
              <span>Giữ phần văn bản trước tiêu đề đầu tiên</span>
            </label>

            <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-200">
              <input
                type="checkbox"
                data-prepend-title-checkbox="1"
                checked={prependTitleToBody}
                onChange={(e) => setPrependTitleToBody(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600 cursor-pointer"
              />
              <span>Chèn tiêu đề vào dòng đầu bản dịch</span>
            </label>

            <label
              className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-zinc-200"
              title="Tắt để chọn độc quyền (chống chọn trùng 1 mục cho 2 chương). Bật khi 1 chương bản dịch cần chia cho nhiều phần gốc."
            >
              <input
                type="checkbox"
                data-allow-one-to-many-checkbox="1"
                checked={allowOneToMany}
                onChange={(e) => setAllowOneToMany(e.target.checked)}
                className="rounded border-slate-300 text-indigo-600 cursor-pointer"
              />
              <span>Cho phép ghép 1-nhiều (tự chia phần)</span>
            </label>
          </div>

          {/* Pairing Preview */}
          {preview && (
            <div className="space-y-3">
              {/* Summary Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-indigo-50/50 dark:bg-indigo-500/10 border border-indigo-200/70 dark:border-indigo-500/25">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-slate-800 dark:text-zinc-100">
                    Tìm thấy {preview.sections.length} mục (
                    {(preview.file_format || 'docx').toUpperCase()})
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
                      Đã tự chia theo ranh giới đoạn / mốc ảnh
                    </span>
                  )}
                </div>
                <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {allowOneToMany
                    ? 'Chế độ 1-nhiều: chọn cùng 1 mục cho nhiều phần để tự chia'
                    : 'Chế độ độc quyền: tự chuyển mục nếu chọn trùng'}
                </span>
              </div>

              {/* 2-Column Pairing List */}
              <div className="rounded-xl border border-slate-200 dark:border-zinc-800 overflow-hidden divide-y divide-slate-100 dark:divide-zinc-800">
                <div className="hidden md:grid grid-cols-12 gap-3 px-3.5 py-2 bg-slate-100 dark:bg-zinc-950 text-[11px] font-semibold uppercase text-slate-500 dark:text-zinc-400">
                  <div className="col-span-5">Chương gốc trong tập</div>
                  <div className="col-span-7">
                    Mục bản dịch tương ứng & Tỷ lệ dịch / gốc
                  </div>
                </div>
                {preview.raw_chapters.map((ch) => {
                  const pair = pairByChapter.get(ch.chapter_id)
                  const selVal = selectionMap[ch.chapter_id] ?? SKIP_VALUE
                  const resolved = resolvedByChapter.get(ch.chapter_id)
                  const resolvedText = resolved?.text ?? ''
                  const resolvedTitle = resolved?.title ?? ''
                  const splitBadge = resolved?.splitBadge ?? ''
                  const trLen = resolvedText.trim().length
                  const ratio =
                    trLen > 0 && ch.raw_text_chars > 0
                      ? trLen / ch.raw_text_chars
                      : 0
                  const ratioWarn =
                    ratio > 0 &&
                    (ratio < ratioBounds.min || ratio > ratioBounds.max)
                  const previewSnippet = resolvedText.slice(0, 200)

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
                              Chương ảnh
                            </span>
                          )}
                          {splitBadge && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
                              <Split className="w-2.5 h-2.5" />
                              {splitBadge}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">
                          Gốc: {ch.raw_text_chars.toLocaleString('vi-VN')} ký tự
                          {ch.has_existing_translation && (
                            <span className="ml-1.5 text-amber-600 dark:text-amber-400">
                              (Đã có bản dịch)
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Right: Section Dropdown + Title + Ratio + Preview */}
                      <div className="md:col-span-7 space-y-1.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <select
                            aria-label={`Chọn mục bản dịch cho Chương ${ch.chapter_index}`}
                            value={selVal}
                            onChange={(e) =>
                              handleSelectSection(ch.chapter_id, e.target.value)
                            }
                            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-xs font-medium text-slate-800 dark:text-zinc-100"
                          >
                            <option value={SKIP_VALUE}>
                              — Không nhập chương này —
                            </option>
                            {pair?.split_part && pair.translated_text.trim() && (
                              <option value={AUTO_PAIR_VALUE}>
                                ★ Tự chia tỷ lệ ({pair.split_part} ·{' '}
                                {pair.translated_chars.toLocaleString('vi-VN')}{' '}
                                ký tự)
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

                          {ratio > 0 && (
                            <span
                              data-pair-ratio-badge={ch.chapter_index}
                              title={`Tỷ lệ độ dài Dịch / Gốc: ${trLen.toLocaleString('vi-VN')} / ${ch.raw_text_chars.toLocaleString('vi-VN')} ký tự${ratioWarn ? ' — Cảnh báo lệch độ dài, hãy kiểm tra lại ghép cặp!' : ''}`}
                              className={`shrink-0 px-2 py-1 rounded-lg font-mono text-[11px] font-bold border whitespace-nowrap ${
                                ratioWarn
                                  ? 'bg-rose-50 text-rose-700 border-rose-300 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/40'
                                  : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                              }`}
                            >
                              {ratio.toFixed(2)}×{ratioWarn ? ' ⚠' : ''}
                            </span>
                          )}
                        </div>

                        {trLen > 0 && (
                          <input
                            type="text"
                            value={resolvedTitle}
                            onChange={(e) =>
                              setTitleOverrides((prev) => ({
                                ...prev,
                                [ch.chapter_id]: e.target.value,
                              }))
                            }
                            placeholder="Tiêu đề bản dịch..."
                            aria-label={`Tiêu đề bản dịch Chương ${ch.chapter_index}`}
                            className="w-full px-2.5 py-1 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/70 text-[11px] font-semibold text-slate-700 dark:text-zinc-200 focus:outline-none focus:border-indigo-400"
                          />
                        )}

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
              : 'Chọn tệp .docx, .epub hoặc .txt để xem trước ghép cặp.'}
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
