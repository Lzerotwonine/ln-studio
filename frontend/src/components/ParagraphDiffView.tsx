import {
  AlertTriangle,
  Check,
  ChevronDown,
  Edit3,
  Merge,
  Scissors,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'

interface ParagraphDiffViewProps {
  rawText: string
  translatedText: string
  fontSize: number
  onUpdateTranslatedText: (nextText: string) => void
}

type ParaKind = 'image' | 'break' | 'dialogue' | 'text'
type RowSeverity = 'ok' | 'warning' | 'error'

interface DiffRow {
  rawIndex: number | null // 1-based
  trIndex: number | null // 1-based
  rawPara: string | null
  trPara: string | null
  severity: RowSeverity
  reason: string
}

const IMAGE_LINE_RE = /^!\[[^\]]*\]\([^)]+\)$/
const SCENE_BREAK_RE = /^(?:\*{3,}|-{3,}|_{3,}|[◇◆■□●○★☆※・\s]{2,}|─{3,}|＝{3,})$/
const DIALOGUE_START_RE = /^[“"「『‘'—–\-]/

function splitParagraphs(text: string): string[] {
  return (text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split(/\n+/)
    .map((ln) => ln.trim())
    .filter(Boolean)
}

function classifyParagraph(p: string): ParaKind {
  if (IMAGE_LINE_RE.test(p)) return 'image'
  if (SCENE_BREAK_RE.test(p)) return 'break'
  if (DIALOGUE_START_RE.test(p)) return 'dialogue'
  return 'text'
}

function countQuotes(p: string): number {
  return (p.match(/[“”「」『』"]/g) || []).length
}

function pairScore(
  rawP: string,
  trP: string,
  rawKind: ParaKind,
  trKind: ParaKind,
  medianRatio: number,
): number {
  // Strong positive anchor for matching images or scene breaks
  if (rawKind === 'image' && trKind === 'image') return 12
  if (rawKind === 'image' || trKind === 'image') return -12
  if (rawKind === 'break' && trKind === 'break') return 8
  if (rawKind === 'break' || trKind === 'break') return -8

  let score = 2.0
  if (rawKind === trKind) score += 1.5
  const expected = Math.max(1, rawP.length * medianRatio)
  const ratioDiff = Math.abs(trP.length - expected) / Math.max(expected, trP.length, 15)
  score += Math.max(-2.5, 2.5 - ratioDiff * 4.0)
  return score
}

/**
 * Align raw & translated paragraphs using Needleman–Wunsch DP with anchor & length-ratio scoring
 * so missing/merged paragraphs get explicit blank hatched filler cells and subsequent paragraphs re-align.
 */
function alignParagraphs(rawParas: string[], trParas: string[]): DiffRow[] {
  const n = rawParas.length
  const m = trParas.length

  if (n === 0 && m === 0) return []

  const totalRaw = rawParas.reduce((a, p) => a + p.length, 0)
  const totalTr = trParas.reduce((a, p) => a + p.length, 0)
  const medianRatio = totalRaw > 0 && totalTr > 0 ? Math.max(0.5, Math.min(3.5, totalTr / totalRaw)) : 1.6

  const rawKinds = rawParas.map(classifyParagraph)
  const trKinds = trParas.map(classifyParagraph)

  // Fast guard for extremely large chapters (> 600 paragraphs): simple greedy windowed fallback
  if (n * m > 360000) {
    const maxLen = Math.max(n, m)
    const rows: DiffRow[] = []
    for (let i = 0; i < maxLen; i++) {
      const rp = i < n ? rawParas[i] : null
      const tp = i < m ? trParas[i] : null
      rows.push(
        evaluateRow(
          rp !== null ? i + 1 : null,
          tp !== null ? i + 1 : null,
          rp,
          tp,
          medianRatio,
        ),
      )
    }
    return rows
  }

  const GAP_PENALTY = -1.6
  const dp: Float64Array[] = Array.from({ length: n + 1 }, () => new Float64Array(m + 1))
  const trace: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1))
  // trace: 1 = diag (match), 2 = up (raw only / missing tr), 3 = left (tr only / extra tr)

  for (let i = 1; i <= n; i++) {
    dp[i][0] = i * GAP_PENALTY
    trace[i][0] = 2
  }
  for (let j = 1; j <= m; j++) {
    dp[0][j] = j * GAP_PENALTY
    trace[0][j] = 3
  }

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const diag =
        dp[i - 1][j - 1] +
        pairScore(rawParas[i - 1], trParas[j - 1], rawKinds[i - 1], trKinds[j - 1], medianRatio)
      const up = dp[i - 1][j] + GAP_PENALTY
      const left = dp[i][j - 1] + GAP_PENALTY

      if (diag >= up && diag >= left) {
        dp[i][j] = diag
        trace[i][j] = 1
      } else if (up >= left) {
        dp[i][j] = up
        trace[i][j] = 2
      } else {
        dp[i][j] = left
        trace[i][j] = 3
      }
    }
  }

  const reversed: DiffRow[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    const step = trace[i][j]
    if (i > 0 && j > 0 && step === 1) {
      reversed.push(
        evaluateRow(i, j, rawParas[i - 1], trParas[j - 1], medianRatio),
      )
      i--
      j--
    } else if (i > 0 && (j === 0 || step === 2)) {
      reversed.push(evaluateRow(i, null, rawParas[i - 1], null, medianRatio))
      i--
    } else {
      reversed.push(evaluateRow(null, j, null, trParas[j - 1], medianRatio))
      j--
    }
  }

  return reversed.reverse()
}

function evaluateRow(
  rawIndex: number | null,
  trIndex: number | null,
  rawPara: string | null,
  trPara: string | null,
  medianRatio: number,
): DiffRow {
  if (rawPara !== null && trPara === null) {
    return {
      rawIndex,
      trIndex: null,
      rawPara,
      trPara: null,
      severity: 'error',
      reason: 'Thiếu đoạn dịch (hoặc đã bị gộp vào đoạn lân cận)',
    }
  }
  if (rawPara === null && trPara !== null) {
    return {
      rawIndex: null,
      trIndex,
      rawPara: null,
      trPara,
      severity: 'error',
      reason: 'Đoạn dịch dư (hoặc bị tách thêm dòng so với bản gốc)',
    }
  }

  const r = rawPara!
  const t = trPara!
  const rk = classifyParagraph(r)
  const tk = classifyParagraph(t)

  if (rk === 'image' && tk === 'image') {
    return { rawIndex, trIndex, rawPara: r, trPara: t, severity: 'ok', reason: '' }
  }
  if (rk === 'break' && tk === 'break') {
    return { rawIndex, trIndex, rawPara: r, trPara: t, severity: 'ok', reason: '' }
  }

  const expectedLen = Math.max(12, r.length * medianRatio)
  const ratio = t.length / expectedLen
  const reasons: string[] = []

  if (r.length >= 20 && ratio < 0.42) {
    reasons.push('Nghi dịch thiếu / rút gọn quá ngắn')
  } else if (r.length >= 15 && ratio > 2.35) {
    reasons.push('Nghi gộp 2 đoạn vào 1')
  }

  const rawDialogue = rk === 'dialogue' || countQuotes(r) >= 2
  const trDialogue = tk === 'dialogue' || countQuotes(t) >= 2
  if (rawDialogue !== trDialogue && r.length >= 10) {
    reasons.push('Lệch dấu lời thoại so với bản gốc')
  }

  return {
    rawIndex,
    trIndex,
    rawPara: r,
    trPara: t,
    severity: reasons.length > 0 ? 'warning' : 'ok',
    reason: reasons.join(' · '),
  }
}

export function ParagraphDiffView({
  rawText,
  translatedText,
  fontSize,
  onUpdateTranslatedText,
}: ParagraphDiffViewProps) {
  const rawParas = useMemo(() => splitParagraphs(rawText), [rawText])
  const trParas = useMemo(() => splitParagraphs(translatedText), [translatedText])

  const rows = useMemo(
    () => alignParagraphs(rawParas, trParas),
    [rawParas, trParas],
  )

  const [onlyIssues, setOnlyIssues] = useState(false)
  const [editingTrIdx, setEditingTrIdx] = useState<number | null>(null)
  const [editBuffer, setEditBuffer] = useState('')
  const [alertCursor, setAlertCursor] = useState(-1)
  const rowRefs = useRef<Record<number, HTMLDivElement | null>>({})

  const issueRowIndices = useMemo(
    () =>
      rows
        .map((r, i) => (r.severity !== 'ok' ? i : -1))
        .filter((i) => i >= 0),
    [rows],
  )

  const jumpToNextIssue = () => {
    if (issueRowIndices.length === 0) return
    const nextPos = (alertCursor + 1) % issueRowIndices.length
    setAlertCursor(nextPos)
    const targetIdx = issueRowIndices[nextPos]
    const el = rowRefs.current[targetIdx]
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const commitParas = (nextParas: string[]) => {
    onUpdateTranslatedText(nextParas.join('\n\n'))
  }

  const startEdit = (trIndex1Based: number, text: string) => {
    setEditingTrIdx(trIndex1Based)
    setEditBuffer(text)
  }

  const saveEdit = (trIndex1Based: number) => {
    const parts = editBuffer
      .replace(/\r\n/g, '\n')
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const copy = [...trParas]
    copy.splice(trIndex1Based - 1, 1, ...parts)
    commitParas(copy)
    setEditingTrIdx(null)
  }

  const handleSplitParagraph = (trIndex1Based: number) => {
    const text = trParas[trIndex1Based - 1]
    if (!text) return
    // Split on sentence boundary near middle so user can immediately fix merged paragraphs
    const mid = Math.floor(text.length / 2)
    let splitAt = -1
    const sentenceEnds = /[.!?…。”」]\s+/g
    let match: RegExpExecArray | null
    let bestDist = Infinity
    while ((match = sentenceEnds.exec(text)) !== null) {
      const pos = match.index + match[0].length
      const dist = Math.abs(pos - mid)
      if (dist < bestDist && pos > 5 && pos < text.length - 5) {
        bestDist = dist
        splitAt = pos
      }
    }
    if (splitAt === -1) {
      splitAt = mid
    }
    const p1 = text.slice(0, splitAt).trim()
    const p2 = text.slice(splitAt).trim()
    if (!p1 || !p2) return
    const copy = [...trParas]
    copy.splice(trIndex1Based - 1, 1, p1, p2)
    commitParas(copy)
  }

  const handleMergeWithNext = (trIndex1Based: number) => {
    if (trIndex1Based >= trParas.length) return
    const copy = [...trParas]
    const merged = `${copy[trIndex1Based - 1]} ${copy[trIndex1Based]}`.trim()
    copy.splice(trIndex1Based - 1, 2, merged)
    commitParas(copy)
  }

  const handleInsertMissingAfter = (rowIdx: number) => {
    // Find nearest translated index before this row
    let insertAt = 0
    for (let k = rowIdx - 1; k >= 0; k--) {
      if (rows[k].trIndex !== null) {
        insertAt = rows[k].trIndex!
        break
      }
    }
    const copy = [...trParas]
    copy.splice(insertAt, 0, '[Nhập đoạn dịch bổ sung tại đây]')
    commitParas(copy)
    setEditingTrIdx(insertAt + 1)
    setEditBuffer('')
  }

  const displayedRows = onlyIssues
    ? rows.map((r, idx) => ({ r, idx })).filter(({ r }) => r.severity !== 'ok')
    : rows.map((r, idx) => ({ r, idx }))

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-slate-50/70 dark:bg-zinc-950/70 overflow-hidden">
      {/* Diff Summary Bar */}
      <div className="shrink-0 px-4 py-2 border-b border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-semibold text-slate-800 dark:text-zinc-100">
            Đối chiếu đoạn (Diff Checker)
          </span>
          <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 font-mono text-[11px] text-slate-700 dark:text-zinc-300">
            Gốc: {rawParas.length} đoạn · Dịch: {trParas.length} đoạn ·{' '}
            <strong
              className={
                issueRowIndices.length > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-emerald-600 dark:text-emerald-400'
              }
            >
              {issueRowIndices.length} cảnh báo
            </strong>
          </span>
        </div>

        <div className="flex items-center gap-2">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={onlyIssues}
              onChange={(e) => setOnlyIssues(e.target.checked)}
              className="rounded border-slate-300 text-amber-600"
            />
            Chỉ hiện điểm lệch
          </label>

          <button
            type="button"
            disabled={issueRowIndices.length === 0}
            onClick={jumpToNextIssue}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-amber-500 hover:bg-amber-600 disabled:opacity-40 text-white cursor-pointer"
          >
            <ChevronDown className="w-3.5 h-3.5" />
            Tới điểm lệch tiếp theo
          </button>
        </div>
      </div>

      {/* Column Subheaders */}
      <div className="shrink-0 grid grid-cols-2 border-b border-slate-200 dark:border-zinc-800 bg-slate-100/80 dark:bg-zinc-900/90 text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
        <div className="px-4 py-1.5 border-r border-slate-200 dark:border-zinc-800">
          Bản gốc (đánh số đoạn)
        </div>
        <div className="px-4 py-1.5">
          Bản dịch tiếng Việt (bấm Sửa · Tách · Gộp ngay tại dòng)
        </div>
      </div>

      {/* Aligned Rows */}
      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200/80 dark:divide-zinc-800">
        {displayedRows.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500 dark:text-zinc-400">
            {onlyIssues
              ? 'Không có điểm lệch đoạn nào — Bản gốc và Bản dịch khớp sạch sẽ!'
              : 'Chưa có nội dung để đối chiếu.'}
          </div>
        ) : (
          displayedRows.map(({ r, idx }) => {
            const isHighlighted =
              alertCursor >= 0 && issueRowIndices[alertCursor] === idx
            const rowBg =
              r.severity === 'error'
                ? 'bg-rose-50/70 dark:bg-rose-500/10'
                : r.severity === 'warning'
                  ? 'bg-amber-50/70 dark:bg-amber-500/10'
                  : 'bg-white dark:bg-zinc-900'

            return (
              <div
                key={`${r.rawIndex ?? 'x'}-${r.trIndex ?? 'y'}-${idx}`}
                ref={(el) => {
                  rowRefs.current[idx] = el
                }}
                className={`grid grid-cols-1 lg:grid-cols-2 ${rowBg} ${
                  isHighlighted ? 'ring-2 ring-inset ring-amber-500' : ''
                }`}
              >
                {/* Left Raw Cell */}
                <div className="border-b lg:border-b-0 lg:border-r border-slate-200/80 dark:border-zinc-800 flex min-w-0">
                  <div className="w-10 shrink-0 py-2.5 text-center font-mono text-[11px] text-slate-400 dark:text-zinc-500 border-r border-slate-100 dark:border-zinc-800/80 select-none">
                    {r.rawIndex ?? '—'}
                  </div>
                  {r.rawPara !== null ? (
                    <div
                      style={{ fontSize: `${fontSize}px` }}
                      className="flex-1 p-3 app-reader-font leading-relaxed text-slate-800 dark:text-zinc-200 break-words whitespace-pre-wrap"
                    >
                      {r.rawPara}
                    </div>
                  ) : (
                    <div
                      className="flex-1 min-h-[52px] flex items-center justify-center text-[11px] text-rose-500/80 dark:text-rose-300/70 italic select-none"
                      style={{
                        backgroundImage:
                          'repeating-linear-gradient(-45deg, transparent, transparent 6px, rgba(244,63,94,0.10) 6px, rgba(244,63,94,0.10) 12px)',
                      }}
                    >
                      Không có đoạn tương ứng ở Bản gốc
                    </div>
                  )}
                </div>

                {/* Right Translated Cell */}
                <div className="flex min-w-0">
                  <div className="w-10 shrink-0 py-2.5 text-center font-mono text-[11px] text-slate-400 dark:text-zinc-500 border-r border-slate-100 dark:border-zinc-800/80 select-none">
                    {r.trIndex ?? '—'}
                  </div>
                  {r.trPara !== null && r.trIndex !== null ? (
                    <div className="flex-1 p-3 space-y-2 min-w-0">
                      {r.reason && (
                        <div
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium ${
                            r.severity === 'error'
                              ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                          }`}
                        >
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          {r.reason}
                        </div>
                      )}

                      {editingTrIdx === r.trIndex ? (
                        <div className="space-y-2">
                          <textarea
                            rows={4}
                            autoFocus
                            value={editBuffer}
                            onChange={(e) => setEditBuffer(e.target.value)}
                            placeholder="Nhập nội dung đoạn dịch (nhấn Enter xuống dòng để tách thành 2 đoạn)..."
                            style={{ fontSize: `${fontSize}px` }}
                            className="w-full p-2.5 rounded-lg border border-indigo-400 bg-white dark:bg-zinc-950 app-reader-font leading-relaxed text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                          />
                          <div className="flex items-center gap-1.5 text-xs">
                            <button
                              type="button"
                              onClick={() => saveEdit(r.trIndex!)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" />
                              Lưu đoạn
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingTrIdx(null)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                              Hủy
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div
                            style={{ fontSize: `${fontSize}px` }}
                            className="app-reader-font leading-relaxed text-slate-900 dark:text-zinc-100 break-words whitespace-pre-wrap"
                          >
                            {r.trPara}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
                            <button
                              type="button"
                              onClick={() => startEdit(r.trIndex!, r.trPara!)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-indigo-400 hover:text-indigo-600 cursor-pointer"
                            >
                              <Edit3 className="w-3 h-3" />
                              Sửa
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSplitParagraph(r.trIndex!)}
                              title="Tách đoạn này thành 2 đoạn"
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-indigo-400 hover:text-indigo-600 cursor-pointer"
                            >
                              <Scissors className="w-3 h-3" />
                              Tách đoạn
                            </button>
                            {r.trIndex < trParas.length && (
                              <button
                                type="button"
                                onClick={() => handleMergeWithNext(r.trIndex!)}
                                title="Gộp đoạn này với đoạn kế tiếp"
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-indigo-400 hover:text-indigo-600 cursor-pointer"
                              >
                                <Merge className="w-3 h-3" />
                                Gộp tiếp
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  ) : (
                    <div
                      className="flex-1 min-h-[56px] p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-rose-700 dark:text-rose-300"
                      style={{
                        backgroundImage:
                          'repeating-linear-gradient(-45deg, transparent, transparent 6px, rgba(244,63,94,0.12) 6px, rgba(244,63,94,0.12) 12px)',
                      }}
                    >
                      <span className="inline-flex items-center gap-1 font-medium">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        {r.reason}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleInsertMissingAfter(idx)}
                        className="px-2.5 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-rose-300 dark:border-rose-500/40 text-rose-700 dark:text-rose-300 font-semibold hover:bg-rose-50 cursor-pointer"
                      >
                        + Chèn đoạn dịch
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
