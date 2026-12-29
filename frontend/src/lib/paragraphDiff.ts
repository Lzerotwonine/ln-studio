export type DiffSeverity = 'warning' | 'error'

export interface DiffHighlightInfo {
  severity: DiffSeverity
  reason: string
}

export interface DiffIssueItem {
  rawParaIdx: number | null // 0-based non-empty paragraph index in rawText
  rawLine: number | null // 1-based line number in rawText
  trLine: number | null // 1-based line number in translatedText
  severity: DiffSeverity
  reason: string
}

export interface AlignedParagraphRow {
  kind: 'match' | 'missing_tr' | 'extra_tr'
  rawParaIdx: number | null
  rawLine: number | null
  trLine: number | null
  severity: DiffSeverity | null
  reason: string | null
}

export interface ParagraphDiffAnalysis {
  rawCount: number
  trCount: number
  warningCount: number
  rawHighlights: Record<number, DiffHighlightInfo>
  rawLineHighlights: Record<number, DiffHighlightInfo>
  trLineHighlights: Record<number, DiffHighlightInfo>
  issues: DiffIssueItem[]
  alignedRows: AlignedParagraphRow[]
}

interface IndexedParagraph {
  paraIdx: number // 0-based index among non-empty paragraphs
  lineNumber: number // 1-based line number in original text
  text: string
  kind: ParaKind
}

type ParaKind = 'image' | 'break' | 'dialogue' | 'text'

const IMAGE_LINE_RE = /^!\[[^\]\n]*\]\([^)\n]+\)$/
const SCENE_BREAK_RE =
  /^(?:\*{3,}|-{3,}|_{3,}|[◇◆■□●○★☆※・\s]{2,}|─{3,}|＝{3,})$/
const DIALOGUE_START_RE = /^[“"「『‘'—–\-]/

function classifyParagraph(p: string): ParaKind {
  if (IMAGE_LINE_RE.test(p)) return 'image'
  if (SCENE_BREAK_RE.test(p)) return 'break'
  if (DIALOGUE_START_RE.test(p)) return 'dialogue'
  return 'text'
}

function countQuotes(p: string): number {
  return (p.match(/[“”「」『』"]/g) || []).length
}

function extractIndexedParagraphs(text: string): IndexedParagraph[] {
  const lines = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const out: IndexedParagraph[] = []
  let paraIdx = 0
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    out.push({
      paraIdx,
      lineNumber: i + 1,
      text: trimmed,
      kind: classifyParagraph(trimmed),
    })
    paraIdx += 1
  }
  return out
}

function pairScore(
  rawP: IndexedParagraph,
  trP: IndexedParagraph,
  medianRatio: number,
): number {
  if (rawP.kind === 'image' && trP.kind === 'image') return 12
  // Hard prohibition: an image-only line must NEVER pair with a text/dialogue/break line
  if (rawP.kind === 'image' || trP.kind === 'image') return Number.NEGATIVE_INFINITY
  if (rawP.kind === 'break' && trP.kind === 'break') return 8
  if (rawP.kind === 'break' || trP.kind === 'break') return -8

  let score = 2.0
  if (rawP.kind === trP.kind) score += 1.5
  const expected = Math.max(1, rawP.text.length * medianRatio)
  const ratioDiff =
    Math.abs(trP.text.length - expected) /
    Math.max(expected, trP.text.length, 15)
  score += Math.max(-2.5, 2.5 - ratioDiff * 4.0)
  return score
}

function evaluatePair(
  rawP: IndexedParagraph | null,
  trP: IndexedParagraph | null,
  medianRatio: number,
): DiffIssueItem | null {
  if (rawP !== null && trP === null) {
    return {
      rawParaIdx: rawP.paraIdx,
      rawLine: rawP.lineNumber,
      trLine: null,
      severity: 'error',
      reason: 'Thiếu đoạn dịch (hoặc đã bị gộp vào đoạn lân cận)',
    }
  }
  if (rawP === null && trP !== null) {
    return {
      rawParaIdx: null,
      rawLine: null,
      trLine: trP.lineNumber,
      severity: 'error',
      reason: 'Đoạn dịch dư (hoặc bị tách thêm dòng so với bản gốc)',
    }
  }
  if (!rawP || !trP) return null
  if (rawP.kind === 'image' && trP.kind === 'image') return null
  if (rawP.kind === 'break' && trP.kind === 'break') return null

  const expectedLen = Math.max(12, rawP.text.length * medianRatio)
  const ratio = trP.text.length / expectedLen
  const reasons: string[] = []

  if (rawP.text.length >= 20 && ratio < 0.42) {
    reasons.push('Nghi dịch thiếu / rút gọn quá ngắn')
  } else if (rawP.text.length >= 15 && ratio > 2.35) {
    reasons.push('Nghi gộp 2 đoạn vào 1')
  }

  const rawDialogue = rawP.kind === 'dialogue' || countQuotes(rawP.text) >= 2
  const trDialogue = trP.kind === 'dialogue' || countQuotes(trP.text) >= 2
  if (rawDialogue !== trDialogue && rawP.text.length >= 10) {
    reasons.push('Lệch dấu lời thoại so với bản gốc')
  }

  if (reasons.length === 0) return null
  return {
    rawParaIdx: rawP.paraIdx,
    rawLine: rawP.lineNumber,
    trLine: trP.lineNumber,
    severity: 'warning',
    reason: reasons.join(' · '),
  }
}

export function computeParagraphDiff(
  rawText: string,
  translatedText: string,
): ParagraphDiffAnalysis {
  const rawParas = extractIndexedParagraphs(rawText)
  const trParas = extractIndexedParagraphs(translatedText)
  const n = rawParas.length
  const m = trParas.length

  const rawHighlights: Record<number, DiffHighlightInfo> = {}
  const rawLineHighlights: Record<number, DiffHighlightInfo> = {}
  const trLineHighlights: Record<number, DiffHighlightInfo> = {}
  const issues: DiffIssueItem[] = []
  const alignedRows: AlignedParagraphRow[] = []

  if (n === 0 && m === 0) {
    return {
      rawCount: 0,
      trCount: 0,
      warningCount: 0,
      rawHighlights,
      rawLineHighlights,
      trLineHighlights,
      issues,
      alignedRows,
    }
  }

  const totalRaw = rawParas.reduce((a, p) => a + p.text.length, 0)
  const totalTr = trParas.reduce((a, p) => a + p.text.length, 0)
  const medianRatio =
    totalRaw > 0 && totalTr > 0
      ? Math.max(0.5, Math.min(3.5, totalTr / totalRaw))
      : 1.6

  const alignedPairs: Array<[IndexedParagraph | null, IndexedParagraph | null]> =
    []

  // Banded Needleman-Wunsch DP: runs in O(n * bandWidth) so even 2000-paragraph chapters
  // (e.g. Log Horizon Ch 3: 615x631, Ch 5: 708x722) NEVER fall back to blind 1:1 pairing.
  const GAP_PENALTY = -1.6
  const NEG_INF = -1e15
  const halfBand = Math.max(96, Math.abs(n - m) + 64)
  const bandWidth = halfBand * 2 + 1

  const dp: Float64Array[] = Array.from({ length: n + 1 }, () => {
    const row = new Float64Array(bandWidth)
    row.fill(NEG_INF)
    return row
  })
  const trace: Uint8Array[] = Array.from(
    { length: n + 1 },
    () => new Uint8Array(bandWidth),
  )

  const setCell = (i: number, j: number, val: number, tr: number) => {
    const k = j - i + halfBand
    if (k >= 0 && k < bandWidth) {
      dp[i][k] = val
      trace[i][k] = tr
    }
  }
  const getCell = (i: number, j: number): number => {
    const k = j - i + halfBand
    if (k < 0 || k >= bandWidth) return NEG_INF
    return dp[i][k]
  }

  setCell(0, 0, 0, 0)
  for (let i = 1; i <= Math.min(n, halfBand); i++) {
    setCell(i, 0, i * GAP_PENALTY, 2)
  }
  for (let j = 1; j <= Math.min(m, halfBand); j++) {
    setCell(0, j, j * GAP_PENALTY, 3)
  }

  for (let i = 1; i <= n; i++) {
    const jMin = Math.max(1, i - halfBand)
    const jMax = Math.min(m, i + halfBand)
    const rawP = rawParas[i - 1]
    for (let j = jMin; j <= jMax; j++) {
      const trP = trParas[j - 1]
      const pScore = pairScore(rawP, trP, medianRatio)
      const diagPrev = getCell(i - 1, j - 1)
      const diag =
        Number.isFinite(pScore) && diagPrev > NEG_INF / 2
          ? diagPrev + pScore
          : NEG_INF
      const upPrev = getCell(i - 1, j)
      const up = upPrev > NEG_INF / 2 ? upPrev + GAP_PENALTY : NEG_INF
      const leftPrev = getCell(i, j - 1)
      const left = leftPrev > NEG_INF / 2 ? leftPrev + GAP_PENALTY : NEG_INF

      if (diag >= up && diag >= left && diag > NEG_INF / 2) {
        setCell(i, j, diag, 1)
      } else if (up >= left) {
        setCell(i, j, up, 2)
      } else {
        setCell(i, j, left, 3)
      }
    }
  }

  let i = n
  let j = m
  while (i > 0 || j > 0) {
    const k = j - i + halfBand
    const step = k >= 0 && k < bandWidth ? trace[i][k] : 0
    if (i > 0 && j > 0 && step === 1) {
      alignedPairs.push([rawParas[i - 1], trParas[j - 1]])
      i -= 1
      j -= 1
    } else if (i > 0 && (j === 0 || step === 2 || step === 0)) {
      alignedPairs.push([rawParas[i - 1], null])
      i -= 1
    } else {
      alignedPairs.push([null, trParas[j - 1]])
      j -= 1
    }
  }
  alignedPairs.reverse()

  for (const [rp, tp] of alignedPairs) {
    const issue = evaluatePair(rp, tp, medianRatio)
    const kind: AlignedParagraphRow['kind'] =
      rp !== null && tp !== null
        ? 'match'
        : rp !== null
          ? 'missing_tr'
          : 'extra_tr'
    alignedRows.push({
      kind,
      rawParaIdx: rp?.paraIdx ?? null,
      rawLine: rp?.lineNumber ?? null,
      trLine: tp?.lineNumber ?? null,
      severity: issue?.severity ?? null,
      reason: issue?.reason ?? null,
    })
    if (!issue) continue
    issues.push(issue)
    const info: DiffHighlightInfo = {
      severity: issue.severity,
      reason: issue.reason,
    }
    if (issue.rawParaIdx !== null) {
      rawHighlights[issue.rawParaIdx] = info
    }
    if (issue.rawLine !== null) {
      rawLineHighlights[issue.rawLine] = info
    }
    if (issue.trLine !== null) {
      trLineHighlights[issue.trLine] = info
    }
  }

  return {
    rawCount: n,
    trCount: m,
    warningCount: issues.length,
    rawHighlights,
    rawLineHighlights,
    trLineHighlights,
    issues,
    alignedRows,
  }
}
