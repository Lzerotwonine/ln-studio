import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeSlotAlignment } from '../src/lib/paragraphAlignment.ts'
import { computeParagraphDiff } from '../src/lib/paragraphDiff.ts'

describe('computeSlotAlignment (Đợt M)', () => {
  it('Raw 2 visual lines (56px) vs Translated 3 visual lines (84px) inserts exactly 1 line (28px), NOT 3 lines', () => {
    const rawText = [
      '몬스터들이 우글거리는 던전이나 마굴로 들어가서 마음껏 싸웠다.',
      '',
      '인벤토리는 가득 차서 들고 있는 것들이 너무 무거워 동작이 느려질 지경이었다.',
      '',
      '단 홀로 몬스터들의 우리에서 한없이 싸움만 하던 위드.',
    ].join('\n')

    const trText = [
      'Hắn xông vào những hầm ngục hay hang ổ nhung nhúc quái vật để thỏa sức chiến đấu cho đến khi cạn sạch thuốc.',
      '',
      'Hòm đồ chật nát, những thứ mang trên người nặng đến mức khiến động tác trở nên chậm chạp.',
      '',
      'Weed khi ấy từng đơn độc miệt mài chiến đấu không nghỉ giữa bầy quái vật.',
    ].join('\n')

    const diff = computeParagraphDiff(rawText, trText)
    assert.equal(diff.alignedRows.length, 3)

    const LINE = 28
    const rawLineHeights: Record<number, number> = {
      1: 2 * LINE, // 56px (2 visual lines)
      2: LINE, // blank line
      3: 2 * LINE, // 56px
      4: LINE, // blank line
      5: 1 * LINE, // 28px
    }
    const trLineHeights: Record<number, number> = {
      1: 3 * LINE, // 84px (3 visual lines)
      2: LINE, // blank line
      3: 2 * LINE, // 56px
      4: LINE, // blank line
      5: 2 * LINE, // 56px
    }

    const res = computeSlotAlignment({
      alignedRows: diff.alignedRows,
      rawLineHeights,
      trLineHeights,
      rawTotalLines: 5,
      trTotalLines: 5,
      fallbackLineHeight: LINE,
    })

    // Raw line 1 (56px) vs Tr line 1 (84px): spacer after Raw line 1 MUST be exactly 28px (1 line), never 84px!
    assert.deepEqual(res.rawSpacersByLine[1], [{ height: 28, kind: 'spacer', label: undefined }])
    assert.equal(res.trWidgets.length, 0)

    // Every matched paragraph must start at the EXACT same Y (<= 2px)
    for (const pos of res.predictedTops) {
      assert.ok(
        Math.abs(pos.rawTop - pos.trTop) <= 2,
        `Paragraph mismatch at rawLine=${pos.rawLine}: rawTop=${pos.rawTop}, trTop=${pos.trTop}`,
      )
    }
    // Specifically: para 1 at 0px, para 2 at 112px (84+28), para 3 at 196px (112+56+28)
    assert.equal(res.predictedTops[0].rawTop, 0)
    assert.equal(res.predictedTops[0].trTop, 0)
    assert.equal(res.predictedTops[1].rawTop, 112)
    assert.equal(res.predictedTops[1].trTop, 112)
    assert.equal(res.predictedTops[2].rawTop, 196)
    assert.equal(res.predictedTops[2].trTop, 196)
    // Total bottom height must also match for 1:1 scroll lock
    assert.ok(Math.abs(res.rawTotalHeight - res.trTotalHeight) <= 2)
  })

  it('Chapter 14 LMS pattern: Raw has blank lines while Translated has no blank lines -> zero double padding', () => {
    const rawText = [
      '[감정: 1 (0%)]',
      '',
      '물건의 가치를 알아볼 수 있습니다.',
      '',
      '[조각술: 1 (0%)]',
    ].join('\n')

    const trText = [
      '[Giám định: 1 (0%)]',
      'Nhận biết giá trị của các vật phẩm trong thế giới.',
      '[Thuật Điêu khắc: 1 (0%)]',
    ].join('\n')

    const diff = computeParagraphDiff(rawText, trText)
    const LINE = 28
    // Raw para 1 (28px) + blank (28px) = 56px; Tr para 1 (56px, 2 wrapped lines) + 0 blank = 56px!
    const rawLineHeights = { 1: 28, 2: 28, 3: 28, 4: 28, 5: 28 }
    const trLineHeights = { 1: 56, 2: 56, 3: 28 }

    const res = computeSlotAlignment({
      alignedRows: diff.alignedRows,
      rawLineHeights,
      trLineHeights,
      rawTotalLines: 5,
      trTotalLines: 3,
      fallbackLineHeight: LINE,
    })

    // Zero spacers needed between para 1->2 and para 2->3 because slot spans are identically 56px!
    assert.equal(Object.keys(res.rawSpacersByLine).length, 0)
    assert.equal(res.trWidgets.length, 0)
    for (const pos of res.predictedTops) {
      assert.ok(Math.abs(pos.rawTop - pos.trTop) <= 1)
    }
  })

  it('Missing translated paragraph & extra translated paragraph align hatched boxes strictly to opposite paragraph height', () => {
    const alignedRows = [
      { kind: 'match' as const, rawParaIdx: 0, rawLine: 1, trLine: 1, severity: null, reason: null },
      { kind: 'missing_tr' as const, rawParaIdx: 1, rawLine: 3, trLine: null, severity: 'error' as const, reason: 'Thiếu' },
      { kind: 'match' as const, rawParaIdx: 2, rawLine: 5, trLine: 3, severity: null, reason: null },
      { kind: 'extra_tr' as const, rawParaIdx: null, rawLine: null, trLine: 5, severity: 'error' as const, reason: 'Dư' },
      { kind: 'match' as const, rawParaIdx: 3, rawLine: 7, trLine: 7, severity: null, reason: null },
    ]
    const LINE = 28
    const rawLineHeights = { 1: 28, 2: 28, 3: 56, 4: 28, 5: 28, 6: 28, 7: 28 }
    const trLineHeights = { 1: 28, 2: 28, 3: 28, 4: 28, 5: 84, 6: 28, 7: 28 }

    const res = computeSlotAlignment({
      alignedRows,
      rawLineHeights,
      trLineHeights,
      rawTotalLines: 7,
      trTotalLines: 7,
      fallbackLineHeight: LINE,
    })

    // Missing paragraph box in CM6 must equal pure rawLine 3 height (56px), NOT 56+28
    const missingWidget = res.trWidgets.find((w) => w.kind === 'missing')
    assert.ok(missingWidget)
    assert.equal(missingWidget.height, 56)

    // Extra paragraph box on Raw must equal pure trLine 5 height (84px), NOT 84+28
    const extraSpacers = Object.values(res.rawSpacersByLine)
      .flat()
      .filter((s) => s.kind === 'extra')
    assert.equal(extraSpacers.length, 1)
    assert.equal(extraSpacers[0].height, 84)

    // Every single row (match, missing_tr, extra_tr) starts at identical Y
    for (const pos of res.predictedTops) {
      assert.ok(
        Math.abs(pos.rawTop - pos.trTop) <= 2,
        `Drift at ${pos.kind}: rawTop=${pos.rawTop}, trTop=${pos.trTop}`,
      )
    }
  })

  it('140-paragraph chapter with fractional sub-pixel heights maintains <= 2px drift from paragraph 1 to 140', () => {
    const N = 140
    const alignedRows = []
    const rawLineHeights: Record<number, number> = {}
    const trLineHeights: Record<number, number> = {}
    for (let i = 0; i < N; i++) {
      const ln = i * 2 + 1
      alignedRows.push({
        kind: 'match' as const,
        rawParaIdx: i,
        rawLine: ln,
        trLine: ln,
        severity: null,
        reason: null,
      })
      // Sub-pixel realistic browser heights (e.g. 27.6px, 55.2px, 82.8px)
      rawLineHeights[ln] = ((i % 2) + 1) * 27.6
      trLineHeights[ln] = ((i % 3) + 1) * 27.6
      rawLineHeights[ln + 1] = 27.6
      trLineHeights[ln + 1] = 27.6
    }

    const res = computeSlotAlignment({
      alignedRows,
      rawLineHeights,
      trLineHeights,
      rawTotalLines: N * 2,
      trTotalLines: N * 2,
      fallbackLineHeight: 27.6,
    })

    for (const pos of res.predictedTops) {
      assert.ok(
        Math.abs(pos.rawTop - pos.trTop) <= 2,
        `Accumulated drift > 2px at rawLine=${pos.rawLine}: rawTop=${pos.rawTop}, trTop=${pos.trTop}`,
      )
    }
    assert.ok(Math.abs(res.rawTotalHeight - res.trTotalHeight) <= 2)
  })
})
