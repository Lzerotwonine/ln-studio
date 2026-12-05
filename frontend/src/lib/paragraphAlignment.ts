import type { AlignedParagraphRow } from './paragraphDiff'

export interface RawAlignmentSpacer {
  height: number
  kind: 'spacer' | 'extra'
  label?: string
}

export interface TrAlignmentSpacer {
  afterLine: number // 0 = before line 1; >= 1 = after that 1-based line
  height: number
  kind: 'spacer' | 'missing'
  label?: string
}

export interface AlignedRowPosition {
  kind: AlignedParagraphRow['kind']
  rawLine: number | null
  trLine: number | null
  rawTop: number
  trTop: number
}

export interface SlotAlignmentResult {
  rawSpacersByLine: Record<number, RawAlignmentSpacer[]>
  trWidgets: TrAlignmentSpacer[]
  predictedTops: AlignedRowPosition[]
  rawTotalHeight: number
  trTotalHeight: number
}

export interface SlotAlignmentInput {
  alignedRows: AlignedParagraphRow[]
  rawLineHeights: Record<number, number>
  trLineHeights: Record<number, number>
  rawTotalLines: number
  trTotalLines: number
  fallbackLineHeight: number
  /** Minimum height delta (px) before inserting a spacer (default: 2px) */
  epsilonPx?: number
}

function sumLineRange(
  heights: Record<number, number>,
  fromLine: number,
  toLine: number,
  fallback: number,
): number {
  if (toLine < fromLine) return 0
  let total = 0
  for (let ln = fromLine; ln <= toLine; ln++) {
    const h = heights[ln]
    total += typeof h === 'number' && Number.isFinite(h) && h > 0 ? h : fallback
  }
  return total
}

function getLineHeight(
  heights: Record<number, number>,
  lineNum: number,
  fallback: number,
): number {
  const h = heights[lineNum]
  return typeof h === 'number' && Number.isFinite(h) && h > 0 ? h : fallback
}

/**
 * Computes exact per-slot transparent spacers and hatched missing/extra block heights
 * using cumulative Y tracking so that:
 * 1. Line 1 of every matched paragraph pair aligns at the exact same Y (<= epsilonPx).
 * 2. Trailing blank lines between paragraph k and k+1 are included in the slot span
 *    (preventing double-padding when Raw and Translated have different blank-line counts).
 * 3. Missing/extra hatched blocks match ONLY the opposite paragraph's pure height (no blank lines).
 * 4. Sub-pixel rounding errors never accumulate across long chapters.
 */
export function computeSlotAlignment(
  input: SlotAlignmentInput,
): SlotAlignmentResult {
  const {
    alignedRows,
    rawLineHeights,
    trLineHeights,
    rawTotalLines,
    trTotalLines,
    fallbackLineHeight,
    epsilonPx = 2,
  } = input

  const rawSpacersByLine: Record<number, RawAlignmentSpacer[]> = {}
  const trWidgets: TrAlignmentSpacer[] = []
  const predictedTops: AlignedRowPosition[] = []

  const pushRawSpacer = (
    afterLine: number,
    height: number,
    kind: 'spacer' | 'extra',
    label?: string,
  ): number => {
    const rounded = Math.round(height)
    if (kind === 'spacer' && rounded < epsilonPx) return 0
    const finalH = kind === 'extra' ? Math.max(20, rounded) : rounded
    if (!rawSpacersByLine[afterLine]) rawSpacersByLine[afterLine] = []
    rawSpacersByLine[afterLine].push({ height: finalH, kind, label })
    return finalH
  }

  const pushTrWidget = (
    afterLine: number,
    height: number,
    kind: 'spacer' | 'missing',
    label?: string,
  ): number => {
    const rounded = Math.round(height)
    if (kind === 'spacer' && rounded < epsilonPx) return 0
    const finalH = kind === 'missing' ? Math.max(20, rounded) : rounded
    trWidgets.push({ afterLine, height: finalH, kind, label })
    return finalH
  }

  let prevRawEnd = 0
  let prevTrEnd = 0
  let rawCumY = 0
  let trCumY = 0

  for (const row of alignedRows) {
    if (row.kind === 'match' && row.rawLine !== null && row.trLine !== null) {
      const rawLeadBlank = sumLineRange(
        rawLineHeights,
        prevRawEnd + 1,
        row.rawLine - 1,
        fallbackLineHeight,
      )
      const trLeadBlank = sumLineRange(
        trLineHeights,
        prevTrEnd + 1,
        row.trLine - 1,
        fallbackLineHeight,
      )

      let rawStartY = rawCumY + rawLeadBlank
      let trStartY = trCumY + trLeadBlank
      const targetStartY = Math.max(rawStartY, trStartY)

      if (targetStartY - rawStartY >= epsilonPx) {
        rawStartY += pushRawSpacer(
          prevRawEnd,
          targetStartY - rawStartY,
          'spacer',
        )
      } else if (targetStartY - trStartY >= epsilonPx) {
        trStartY += pushTrWidget(
          prevTrEnd,
          targetStartY - trStartY,
          'spacer',
        )
      }

      predictedTops.push({
        kind: 'match',
        rawLine: row.rawLine,
        trLine: row.trLine,
        rawTop: rawStartY,
        trTop: trStartY,
      })

      rawCumY =
        rawStartY + getLineHeight(rawLineHeights, row.rawLine, fallbackLineHeight)
      trCumY =
        trStartY + getLineHeight(trLineHeights, row.trLine, fallbackLineHeight)
      prevRawEnd = row.rawLine
      prevTrEnd = row.trLine
    } else if (row.kind === 'missing_tr' && row.rawLine !== null) {
      const rawLeadBlank = sumLineRange(
        rawLineHeights,
        prevRawEnd + 1,
        row.rawLine - 1,
        fallbackLineHeight,
      )
      let rawStartY = rawCumY + rawLeadBlank
      let trBoxStartY = trCumY
      const targetBoxY = Math.max(rawStartY, trBoxStartY)

      if (targetBoxY - rawStartY >= epsilonPx) {
        rawStartY += pushRawSpacer(
          prevRawEnd,
          targetBoxY - rawStartY,
          'spacer',
        )
      } else if (targetBoxY - trBoxStartY >= epsilonPx) {
        trBoxStartY += pushTrWidget(
          prevTrEnd,
          targetBoxY - trBoxStartY,
          'spacer',
        )
      }

      const rawParaH = getLineHeight(
        rawLineHeights,
        row.rawLine,
        fallbackLineHeight,
      )
      const addedBoxH = pushTrWidget(
        prevTrEnd,
        rawParaH,
        'missing',
        'Thiếu 1 đoạn tương ứng',
      )

      predictedTops.push({
        kind: 'missing_tr',
        rawLine: row.rawLine,
        trLine: null,
        rawTop: rawStartY,
        trTop: trBoxStartY,
      })

      rawCumY = rawStartY + rawParaH
      trCumY = trBoxStartY + addedBoxH
      prevRawEnd = row.rawLine
    } else if (row.kind === 'extra_tr' && row.trLine !== null) {
      const trLeadBlank = sumLineRange(
        trLineHeights,
        prevTrEnd + 1,
        row.trLine - 1,
        fallbackLineHeight,
      )
      let rawBoxStartY = rawCumY
      let trStartY = trCumY + trLeadBlank
      const targetBoxY = Math.max(rawBoxStartY, trStartY)

      if (targetBoxY - rawBoxStartY >= epsilonPx) {
        rawBoxStartY += pushRawSpacer(
          prevRawEnd,
          targetBoxY - rawBoxStartY,
          'spacer',
        )
      } else if (targetBoxY - trStartY >= epsilonPx) {
        trStartY += pushTrWidget(
          prevTrEnd,
          targetBoxY - trStartY,
          'spacer',
        )
      }

      const trParaH = getLineHeight(
        trLineHeights,
        row.trLine,
        fallbackLineHeight,
      )
      const addedBoxH = pushRawSpacer(
        prevRawEnd,
        trParaH,
        'extra',
        'Bản dịch tách thêm đoạn',
      )

      predictedTops.push({
        kind: 'extra_tr',
        rawLine: null,
        trLine: row.trLine,
        rawTop: rawBoxStartY,
        trTop: trStartY,
      })

      rawCumY = rawBoxStartY + addedBoxH
      trCumY = trStartY + trParaH
      prevTrEnd = row.trLine
    }
  }

  // Equalize total bottom scroll height (including trailing blank lines) for 1:1 scroll lock
  const rawTrailBlank = sumLineRange(
    rawLineHeights,
    prevRawEnd + 1,
    rawTotalLines,
    fallbackLineHeight,
  )
  const trTrailBlank = sumLineRange(
    trLineHeights,
    prevTrEnd + 1,
    trTotalLines,
    fallbackLineHeight,
  )
  rawCumY += rawTrailBlank
  trCumY += trTrailBlank
  const finalTargetY = Math.max(rawCumY, trCumY)
  if (finalTargetY - rawCumY >= epsilonPx) {
    rawCumY += pushRawSpacer(
      rawTotalLines,
      finalTargetY - rawCumY,
      'spacer',
    )
  } else if (finalTargetY - trCumY >= epsilonPx) {
    trCumY += pushTrWidget(
      trTotalLines,
      finalTargetY - trCumY,
      'spacer',
    )
  }

  return {
    rawSpacersByLine,
    trWidgets,
    predictedTops,
    rawTotalHeight: rawCumY,
    trTotalHeight: trCumY,
  }
}

export function alignmentSpacersEqual(
  aRaw: Record<number, RawAlignmentSpacer[]>,
  bRaw: Record<number, RawAlignmentSpacer[]>,
  aTr: TrAlignmentSpacer[],
  bTr: TrAlignmentSpacer[],
  tolerancePx = 1,
): boolean {
  const aKeys = Object.keys(aRaw)
  const bKeys = Object.keys(bRaw)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    const la = aRaw[Number(k)]
    const lb = bRaw[Number(k)]
    if (!lb || la.length !== lb.length) return false
    for (let i = 0; i < la.length; i++) {
      if (
        la[i].kind !== lb[i].kind ||
        Math.abs(la[i].height - lb[i].height) > tolerancePx
      ) {
        return false
      }
    }
  }
  if (aTr.length !== bTr.length) return false
  for (let i = 0; i < aTr.length; i++) {
    if (
      aTr[i].afterLine !== bTr[i].afterLine ||
      aTr[i].kind !== bTr[i].kind ||
      Math.abs(aTr[i].height - bTr[i].height) > tolerancePx
    ) {
      return false
    }
  }
  return true
}
