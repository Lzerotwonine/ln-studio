import {
  defaultKeymap,
  history,
  historyKeymap,
} from '@codemirror/commands'
import {
  highlightSelectionMatches,
  selectNextOccurrence,
} from '@codemirror/search'
import {
  Compartment,
  EditorSelection,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state'
import {
  BlockType,
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  drawSelection,
  dropCursor,
  gutter,
  keymap,
  placeholder as cmPlaceholder,
} from '@codemirror/view'
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react'
import type { DiffHighlightInfo } from '../lib/paragraphDiff'
import {
  type ChangeCaseMode,
  transformVietnameseCase,
} from '../lib/vietnameseCase'

export interface EditorSelectionRange {
  from: number
  to: number
  text: string
}

export interface SearchHighlightSpec {
  ranges: Array<{ from: number; to: number }>
  activeIndex: number
}

export interface AlignmentWidgetSpec {
  afterLine: number // 0 = before line 1; >= 1 = after that 1-based line
  height: number // px
  kind: 'spacer' | 'missing'
  label?: string
}

export interface EditorContentMetrics {
  width: number
  fontFamily: string
  lineHeight: string
}

export interface SourceLineViewportAnchor {
  sourceLine: number
  ratioInBlock: number
  offsetInViewport: number
}

export interface TranslationCodeEditorHandle {
  focus: () => void
  requestMeasure: () => void
  getSelection: () => EditorSelectionRange
  getCursorOffset: () => number
  selectRange: (
    from: number,
    to: number,
    opts?: { focus?: boolean; scrollIntoView?: boolean },
  ) => void
  flashRange: (from: number, to: number, durationMs?: number) => void
  insertAtCursor: (text: string, opts?: { asBlockLine?: boolean }) => void
  isDocSynced: (
    expectedDocKey: string | number | null,
    expectedLen: number,
  ) => boolean
  wrapSelection: (marker: '**' | '*') => void
  replaceRange: (
    from: number,
    to: number,
    text: string,
    nextMatch?: { from: number; to: number } | null,
    opts?: { scrollIntoView?: boolean },
  ) => void
  replaceDocument: (
    nextText: string,
    opts?: { addToHistory?: boolean },
  ) => void
  replaceMatches: (
    changes: Array<{ from: number; to: number; insert: string }>,
    opts?: { addToHistory?: boolean },
  ) => void
  scrollRangeToSafeView: (
    from: number,
    to: number,
    container?: HTMLElement | null,
    minTopClearancePx?: number,
  ) => boolean
  changeCase: (mode: ChangeCaseMode) => boolean
  getScrollElement: () => HTMLElement | null
  setScrollTop: (top: number) => void
  getViewportTextLineHeights: () => Record<number, number>
  getDomLineTops: () => Record<number, number>
  getVisibleLineCount: (container?: HTMLElement | null) => number
  getLineNumberAtOffset: (offset: number) => number
  getLineTopInContainer: (
    lineNumber: number,
    container: HTMLElement,
  ) => number | null
  getFirstVisibleParaAnchor: (
    container?: HTMLElement | null,
  ) => { paraIdx: number; offsetInViewport: number } | null
  scrollToParaIdx: (
    paraIdx: number,
    container?: HTMLElement | null,
    opts?: { offsetInViewport?: number; center?: boolean },
  ) => boolean
  getFirstVisibleSourceLineAnchor: (
    container?: HTMLElement | null,
  ) => SourceLineViewportAnchor | null
  scrollToSourceLineAnchor: (
    anchor: SourceLineViewportAnchor,
    container?: HTMLElement | null,
  ) => boolean
  getContentMetrics: () => EditorContentMetrics | null
  scrollToLine: (lineNumber: number) => void
}

interface TranslationCodeEditorProps {
  docKey?: string | number | null
  externalRevision?: number
  value: string
  fontSize: number
  autoHeight?: boolean
  placeholder?: string
  searchHighlight?: SearchHighlightSpec
  diffLineHighlights?: Record<number, DiffHighlightInfo>
  alignmentWidgets?: AlignmentWidgetSpec[]
  onChange: (nextValue: string) => void
  onMultiLinePasteNearTop?: (startLine: number, insertedLines: number) => void
  onSelectionChange?: (sel: EditorSelectionRange | null) => void
  onRequestFind?: (withReplace: boolean) => void
  onRequestSave?: () => void
  onScroll?: (scrollEl: HTMLElement) => void
  onGeometryChange?: () => void
}

const setSearchHighlightsEffect = StateEffect.define<SearchHighlightSpec>()
const setJumpFlashEffect = StateEffect.define<{ from: number; to: number } | null>()
const setDiffLinesEffect =
  StateEffect.define<Record<number, DiffHighlightInfo>>()
const setAlignmentWidgetsEffect = StateEffect.define<AlignmentWidgetSpec[]>()

const MD_IMAGE_DECO_RE =
  /(!\[[^\]\n]*\])(\((?:images\/[^/\s)]+|\/api\/media\/vol_\d+\/[^/\s)]+|https?:\/\/[^\s)]+)\))/g
const imageAltMark = Decoration.mark({ class: 'cm-ln-img-alt' })
const imageSrcMark = Decoration.mark({ class: 'cm-ln-img-src' })
const jumpFlashMark = Decoration.mark({ class: 'cm-ln-jump-flash' })

function buildImageMarkdownDecos(doc: EditorState['doc']): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln)
    if (!line.text.includes('![')) continue
    MD_IMAGE_DECO_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = MD_IMAGE_DECO_RE.exec(line.text)) !== null) {
      const altStart = line.from + m.index
      const altEnd = altStart + m[1].length
      const srcEnd = altEnd + m[2].length
      if (altEnd > altStart) {
        builder.add(altStart, altEnd, imageAltMark)
      }
      if (srcEnd > altEnd) {
        builder.add(altEnd, srcEnd, imageSrcMark)
      }
    }
  }
  return builder.finish()
}

const imageMarkdownField = StateField.define<DecorationSet>({
  create(state) {
    return buildImageMarkdownDecos(state.doc)
  },
  update(prev, tr) {
    return tr.docChanged ? buildImageMarkdownDecos(tr.state.doc) : prev
  },
  provide: (f) => EditorView.decorations.from(f),
})

const jumpFlashField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(prev, tr) {
    let next = prev.map(tr.changes)
    for (const ef of tr.effects) {
      if (ef.is(setJumpFlashEffect)) {
        if (!ef.value) {
          next = Decoration.none
        } else {
          const docLen = tr.state.doc.length
          const from = Math.max(0, Math.min(docLen, ef.value.from))
          const to = Math.max(from, Math.min(docLen, ef.value.to))
          if (to > from) {
            const builder = new RangeSetBuilder<Decoration>()
            builder.add(from, to, jumpFlashMark)
            next = builder.finish()
          } else {
            next = Decoration.none
          }
        }
      }
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

// Computes 1-based paragraph numbers for non-empty lines (blank lines are unnumbered)
function buildParagraphNumberMap(
  doc: EditorState['doc'],
): Map<number, number> {
  const map = new Map<number, number>()
  let paraNum = 0
  for (let ln = 1; ln <= doc.lines; ln++) {
    if (doc.line(ln).text.trim().length > 0) {
      paraNum += 1
      map.set(ln, paraNum)
    }
  }
  return map
}

const paragraphNumberMapField = StateField.define<Map<number, number>>({
  create(state) {
    return buildParagraphNumberMap(state.doc)
  },
  update(prev, tr) {
    return tr.docChanged ? buildParagraphNumberMap(tr.state.doc) : prev
  },
})

function buildParagraphAttrDecos(
  state: EditorState,
  paraMap: Map<number, number>,
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  for (let ln = 1; ln <= state.doc.lines; ln++) {
    const line = state.doc.line(ln)
    const paraNum = paraMap.get(ln)
    const attrs: Record<string, string> = {
      'data-tr-line': String(ln),
      'data-source-line': String(ln),
    }
    if (paraNum !== undefined) {
      attrs['data-tr-para-idx'] = String(paraNum - 1)
    }
    builder.add(line.from, line.from, Decoration.line({ attributes: attrs }))
  }
  return builder.finish()
}

const paragraphAttrField = StateField.define<DecorationSet>({
  create(state) {
    return buildParagraphAttrDecos(state, state.field(paragraphNumberMapField))
  },
  update(prev, tr) {
    if (!tr.docChanged) return prev
    return buildParagraphAttrDecos(
      tr.state,
      tr.state.field(paragraphNumberMapField),
    )
  },
  provide: (f) => EditorView.decorations.from(f),
})

class ParagraphNumberMarker extends GutterMarker {
  readonly num: number

  constructor(num: number) {
    super()
    this.num = num
  }

  eq(other: ParagraphNumberMarker): boolean {
    return other.num === this.num
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-ln-para-num'
    span.textContent = String(this.num)
    return span
  }
}

const paragraphNumberGutter = gutter({
  class: 'cm-ln-para-gutter',
  lineMarker(view, line) {
    const docLine = view.state.doc.lineAt(line.from)
    if (docLine.from !== line.from) return null
    const paraNum = view.state
      .field(paragraphNumberMapField)
      .get(docLine.number)
    if (paraNum === undefined) return null
    return new ParagraphNumberMarker(paraNum)
  },
  lineMarkerChange(update) {
    return update.docChanged
  },
})

interface AlignmentLinePadInfo {
  topPad: number
  bottomPad: number
  topMissingH: number
  topMissingLabel: string
  bottomMissingH: number
  bottomMissingLabel: string
}

interface AlignmentLineState {
  decos: DecorationSet
  padByLine: Map<number, number>
}

function buildAlignmentLineState(
  doc: EditorState['doc'],
  specs: AlignmentWidgetSpec[],
): AlignmentLineState {
  const padByLine = new Map<number, number>()
  const totalLines = doc.lines
  if (!specs || specs.length === 0 || totalLines === 0) {
    return { decos: Decoration.none, padByLine }
  }

  const byLine = new Map<number, AlignmentLinePadInfo>()
  const ensure = (ln: number): AlignmentLinePadInfo => {
    let info = byLine.get(ln)
    if (!info) {
      info = {
        topPad: 0,
        bottomPad: 0,
        topMissingH: 0,
        topMissingLabel: '',
        bottomMissingH: 0,
        bottomMissingLabel: '',
      }
      byLine.set(ln, info)
    }
    return info
  }

  for (const s of specs) {
    if (!Number.isFinite(s.height) || s.height < 2) continue
    const h = Math.max(2, Math.round(s.height))
    if (s.afterLine <= 0) {
      const info = ensure(1)
      info.topPad += h
      if (s.kind === 'missing') {
        info.topMissingH += h
        info.topMissingLabel = s.label || 'Thiếu 1 đoạn tương ứng'
      }
    } else {
      const clamped = Math.min(totalLines, s.afterLine)
      const info = ensure(clamped)
      info.bottomPad += h
      if (s.kind === 'missing') {
        info.bottomMissingH += h
        info.bottomMissingLabel = s.label || 'Thiếu 1 đoạn tương ứng'
      }
    }
  }

  const sortedLines = Array.from(byLine.keys()).sort((a, b) => a - b)
  const builder = new RangeSetBuilder<Decoration>()
  for (const ln of sortedLines) {
    const info = byLine.get(ln)!
    const totalPad = info.topPad + info.bottomPad
    if (totalPad <= 0) continue
    padByLine.set(ln, totalPad)
    const line = doc.line(ln)
    const styles: string[] = []
    const classes: string[] = []
    const attrs: Record<string, string> = {}

    if (info.bottomPad > 0) {
      styles.push(`padding-bottom: ${info.bottomPad}px`)
      attrs['data-spacer-bottom'] = String(info.bottomPad)
      if (info.bottomMissingH > 0) {
        classes.push('cm-ln-has-missing')
        styles.push(`--ln-missing-h: ${info.bottomMissingH}px`)
        attrs['data-missing-label'] = info.bottomMissingLabel
      }
    }
    if (info.topPad > 0) {
      styles.push(`padding-top: ${info.topPad}px`)
      attrs['data-spacer-top'] = String(info.topPad)
      if (info.topMissingH > 0) {
        classes.push('cm-ln-has-missing-top')
        styles.push(`--ln-missing-top-h: ${info.topMissingH}px`)
        attrs['data-missing-top-label'] = info.topMissingLabel
      }
    }
    if (styles.length > 0) {
      attrs.style = styles.join('; ')
    }
    if (classes.length > 0) {
      attrs.class = classes.join(' ')
    }
    builder.add(line.from, line.from, Decoration.line({ attributes: attrs }))
  }

  return { decos: builder.finish(), padByLine }
}

// Pure CSS Decoration.line alignment spacing (ZERO block widgets -> eliminates CM6 DOMReader newline-eating bug when typing at line.to!)
const alignmentWidgetField = StateField.define<AlignmentLineState>({
  create() {
    return { decos: Decoration.none, padByLine: new Map() }
  },
  update(prev, tr) {
    let nextDecos = prev.decos.map(tr.changes)
    let nextPadMap = prev.padByLine
    for (const ef of tr.effects) {
      if (ef.is(setAlignmentWidgetsEffect)) {
        const built = buildAlignmentLineState(tr.state.doc, ef.value ?? [])
        nextDecos = built.decos
        nextPadMap = built.padByLine
      }
    }
    if (nextDecos === prev.decos && nextPadMap === prev.padByLine) return prev
    return { decos: nextDecos, padByLine: nextPadMap }
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
})

const searchMatchMark = Decoration.mark({ class: 'cm-ln-search-match' })
const activeSearchMatchMark = Decoration.mark({
  class: 'cm-ln-search-match-active',
})

const searchHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decos, tr) {
    let next = decos.map(tr.changes)
    for (const ef of tr.effects) {
      if (ef.is(setSearchHighlightsEffect)) {
        const { ranges, activeIndex } = ef.value
        const builder = new RangeSetBuilder<Decoration>()
        const docLen = tr.state.doc.length
        const sorted = [...ranges].sort((a, b) => a.from - b.from)
        sorted.forEach((r, idx) => {
          const from = Math.max(0, Math.min(docLen, r.from))
          const to = Math.max(from, Math.min(docLen, r.to))
          if (to > from) {
            builder.add(
              from,
              to,
              idx === activeIndex ? activeSearchMatchMark : searchMatchMark,
            )
          }
        })
        next = builder.finish()
      }
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

const diffLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decos, tr) {
    let next = decos.map(tr.changes)
    for (const ef of tr.effects) {
      if (ef.is(setDiffLinesEffect)) {
        const map = ef.value
        const builder = new RangeSetBuilder<Decoration>()
        const totalLines = tr.state.doc.lines
        const lineNums = Object.keys(map)
          .map(Number)
          .filter((n) => Number.isFinite(n) && n >= 1 && n <= totalLines)
          .sort((a, b) => a - b)
        for (const lineNum of lineNums) {
          const info = map[lineNum]
          if (!info) continue
          const line = tr.state.doc.line(lineNum)
          builder.add(
            line.from,
            line.from,
            Decoration.line({
              class:
                info.severity === 'error'
                  ? 'cm-ln-diff-error'
                  : 'cm-ln-diff-warning',
              attributes: { title: info.reason },
            }),
          )
        }
        next = builder.finish()
      }
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

const WORD_CHAR_RE = /[\p{L}\p{N}\p{M}]/u

function applyChangeCaseInView(
  view: EditorView,
  mode: ChangeCaseMode,
): boolean {
  const doc = view.state.doc
  let changedAny = false

  const transactionSpec = view.state.changeByRange((range) => {
    let from = range.from
    let to = range.to
    const wasEmpty = range.empty

    // If no text is selected, expand to the Unicode word under the cursor (like Microsoft Word)
    if (wasEmpty) {
      const line = doc.lineAt(range.from)
      const rel = range.from - line.from
      const chars = Array.from(line.text)
      // Build UTF-16 offset map for each Unicode char
      const offsets: number[] = [0]
      for (const ch of chars) {
        offsets.push(offsets[offsets.length - 1] + ch.length)
      }
      // Find char index at or immediately before cursor
      let charIdx = chars.length - 1
      for (let i = 0; i < chars.length; i++) {
        if (offsets[i] <= rel && rel < offsets[i + 1]) {
          charIdx = i
          break
        }
        if (rel === offsets[i + 1] && i + 1 === chars.length) {
          charIdx = i
          break
        }
      }
      if (chars.length === 0) {
        return { range }
      }
      if (!WORD_CHAR_RE.test(chars[charIdx])) {
        if (charIdx > 0 && WORD_CHAR_RE.test(chars[charIdx - 1])) {
          charIdx -= 1
        } else {
          return { range }
        }
      }
      let startIdx = charIdx
      let endIdx = charIdx
      while (startIdx > 0 && WORD_CHAR_RE.test(chars[startIdx - 1])) {
        startIdx -= 1
      }
      while (
        endIdx + 1 < chars.length &&
        WORD_CHAR_RE.test(chars[endIdx + 1])
      ) {
        endIdx += 1
      }
      from = line.from + offsets[startIdx]
      to = line.from + offsets[endIdx + 1]
    }

    if (to <= from) return { range }
    const original = doc.sliceString(from, to)
    const converted = transformVietnameseCase(original, mode)
    if (converted === original) {
      return { range }
    }
    changedAny = true
    return {
      changes: { from, to, insert: converted },
      range: wasEmpty
        ? EditorSelection.cursor(
            Math.min(from + converted.length, range.from),
          )
        : EditorSelection.range(from, from + converted.length),
    }
  })

  if (changedAny) {
    view.dispatch(transactionSpec)
  }
  view.focus()
  return changedAny
}

function hasExactOuterMarker(
  doc: EditorState['doc'],
  from: number,
  to: number,
  marker: '**' | '*',
): boolean {
  const mLen = marker.length
  if (from < mLen || to + mLen > doc.length) return false
  if (
    doc.sliceString(from - mLen, from) !== marker ||
    doc.sliceString(to, to + mLen) !== marker
  ) {
    return false
  }
  // When toggling single '*' italic, avoid mistaking '**bold**' delimiters for '*italic*'
  if (marker === '*') {
    const beforeChar = from >= 2 ? doc.sliceString(from - 2, from - 1) : ''
    const afterChar = to + 2 <= doc.length ? doc.sliceString(to + 1, to + 2) : ''
    if (beforeChar === '*' && afterChar === '*') {
      const before3 = from >= 3 ? doc.sliceString(from - 3, from - 2) : ''
      const after3 = to + 3 <= doc.length ? doc.sliceString(to + 2, to + 3) : ''
      // '***bold+italic***' DOES contain an italic layer; pure '**bold**' does not
      return before3 === '*' && after3 === '*'
    }
  }
  return true
}

function findWordRangeAtCursor(
  doc: EditorState['doc'],
  pos: number,
): { from: number; to: number } | null {
  const line = doc.lineAt(pos)
  if (!line.text) return null
  const rel = pos - line.from
  const chars = Array.from(line.text)
  if (chars.length === 0) return null
  const offsets: number[] = [0]
  for (const ch of chars) {
    offsets.push(offsets[offsets.length - 1] + ch.length)
  }
  let charIdx = chars.length - 1
  for (let i = 0; i < chars.length; i++) {
    if (offsets[i] <= rel && rel < offsets[i + 1]) {
      charIdx = i
      break
    }
    if (rel === offsets[i + 1] && i + 1 === chars.length) {
      charIdx = i
      break
    }
  }
  if (!WORD_CHAR_RE.test(chars[charIdx])) {
    if (charIdx > 0 && WORD_CHAR_RE.test(chars[charIdx - 1])) {
      charIdx -= 1
    } else {
      return null
    }
  }
  let startIdx = charIdx
  let endIdx = charIdx
  while (startIdx > 0 && WORD_CHAR_RE.test(chars[startIdx - 1])) {
    startIdx -= 1
  }
  while (
    endIdx + 1 < chars.length &&
    WORD_CHAR_RE.test(chars[endIdx + 1])
  ) {
    endIdx += 1
  }
  const from = line.from + offsets[startIdx]
  const to = line.from + offsets[endIdx + 1]
  return to > from ? { from, to } : null
}

function toggleMarkdownWrapInView(view: EditorView, marker: '**' | '*'): boolean {
  const mLen = marker.length
  const doc = view.state.doc
  const primary = view.state.selection.main
  const start = primary.from
  const end = primary.to
  const selected = doc.sliceString(start, end)

  if (selected.length > 0) {
    // Push leading/trailing whitespace outside Markdown delimiters (" từ " -> " **từ** ")
    const leadMatch = selected.match(/^\s*/)
    const trailMatch = selected.match(/\s*$/)
    const lead = leadMatch ? leadMatch[0] : ''
    const trail = trailMatch ? trailMatch[0] : ''
    const core = selected.slice(lead.length, selected.length - trail.length)
    if (!core) {
      view.focus()
      return true
    }
    const coreFrom = start + lead.length
    const coreTo = end - trail.length

    const coreWrapped =
      core.length > mLen * 2 &&
      core.startsWith(marker) &&
      core.endsWith(marker) &&
      !(
        marker === '*' &&
        core.startsWith('**') &&
        core.endsWith('**') &&
        !(core.startsWith('***') && core.endsWith('***'))
      )

    if (coreWrapped) {
      const inner = core.slice(mLen, -mLen)
      view.dispatch({
        changes: { from: coreFrom, to: coreTo, insert: inner },
        selection: { anchor: coreFrom, head: coreFrom + inner.length },
      })
    } else if (hasExactOuterMarker(doc, coreFrom, coreTo, marker)) {
      view.dispatch({
        changes: [
          { from: coreFrom - mLen, to: coreFrom, insert: '' },
          { from: coreTo, to: coreTo + mLen, insert: '' },
        ],
        selection: { anchor: coreFrom - mLen, head: coreTo - mLen },
      })
    } else {
      view.dispatch({
        changes: {
          from: coreFrom,
          to: coreTo,
          insert: `${marker}${core}${marker}`,
        },
        selection: { anchor: coreFrom + mLen, head: coreTo + mLen },
      })
    }
    view.focus()
    return true
  }

  // Empty selection (cursor only or empty document):
  // 1) If cursor sits right inside empty marker pair (e.g. **|**), remove it
  if (hasExactOuterMarker(doc, start, end, marker)) {
    view.dispatch({
      changes: { from: start - mLen, to: end + mLen, insert: '' },
      selection: { anchor: start - mLen },
    })
    view.focus()
    return true
  }

  // 2) If cursor sits on/beside a word, toggle wrap on that word cleanly
  const word = findWordRangeAtCursor(doc, start)
  if (word) {
    if (hasExactOuterMarker(doc, word.from, word.to, marker)) {
      view.dispatch({
        changes: [
          { from: word.from - mLen, to: word.from, insert: '' },
          { from: word.to, to: word.to + mLen, insert: '' },
        ],
        selection: { anchor: Math.max(word.from - mLen, start - mLen) },
      })
    } else {
      const wordText = doc.sliceString(word.from, word.to)
      view.dispatch({
        changes: {
          from: word.from,
          to: word.to,
          insert: `${marker}${wordText}${marker}`,
        },
        selection: { anchor: start + mLen },
      })
    }
    view.focus()
    return true
  }

  // 3) Empty editor or whitespace cursor: insert **** or ** and place cursor in the middle
  view.dispatch({
    changes: { from: start, to: end, insert: `${marker}${marker}` },
    selection: { anchor: start + mLen },
  })
  view.focus()
  return true
}

const baseEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'inherit',
  },
  '.cm-scroller': {
    fontFamily: 'var(--app-font-family)',
    lineHeight: '1.75',
    padding: '16px 18px 16px 4px',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: '1px solid rgba(148, 163, 184, 0.3)',
    color: 'rgba(100, 116, 139, 0.78)',
    padding: 0,
    margin: '0 10px 0 0',
    userSelect: 'none',
  },
  '.cm-ln-para-gutter': {
    width: '44px',
    minWidth: '44px',
    paddingRight: '9px',
    boxSizing: 'border-box',
  },
  '.cm-ln-para-gutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'flex-end',
    padding: '0',
    lineHeight: '1.75',
  },
  '.cm-ln-para-num': {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '12px',
    lineHeight: 'inherit',
    opacity: '0.92',
  },
  '.cm-content': {
    fontFamily: 'var(--app-font-family)',
    caretColor: '#4f46e5',
    padding: 0,
    margin: 0,
  },
  '.cm-line': {
    padding: '0',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'rgba(99, 102, 241, 0.28) !important',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'rgba(250, 204, 21, 0.28)',
    borderRadius: '3px',
    outline: '1px solid rgba(234, 179, 8, 0.45)',
  },
  '.cm-ln-search-match': {
    backgroundColor: 'rgba(253, 224, 71, 0.45)',
    borderRadius: '2px',
  },
  '.cm-ln-search-match-active': {
    backgroundColor: 'rgba(251, 146, 60, 0.85)',
    color: '#0f172a',
    borderRadius: '2px',
    outline: '1.5px solid #ea580c',
  },
  '.cm-ln-jump-flash': {
    backgroundColor: 'rgba(251, 146, 60, 0.72)',
    color: '#0f172a',
    borderRadius: '3px',
    outline: '1.5px solid #ea580c',
  },
  '.cm-ln-img-alt': {
    color: '#0284c7',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '0.91em',
    fontWeight: '600',
  },
  '.cm-ln-img-src': {
    color: '#ea580c',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '0.89em',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
  },
  '.cm-ln-diff-warning': {
    boxShadow: 'inset 3px 0 0 rgba(245, 158, 11, 0.85)',
    backgroundColor: 'rgba(245, 158, 11, 0.08)',
    backgroundClip: 'content-box',
    borderRadius: '3px',
  },
  '.cm-ln-diff-error': {
    boxShadow: 'inset 3px 0 0 rgba(244, 63, 94, 0.85)',
    backgroundColor: 'rgba(244, 63, 94, 0.09)',
    backgroundClip: 'content-box',
    borderRadius: '3px',
  },
  '.cm-ln-has-missing': {
    position: 'relative',
  },
  '.cm-ln-has-missing::after': {
    content: 'attr(data-missing-label)',
    position: 'absolute',
    left: '0',
    right: '0',
    bottom: '0',
    height: 'var(--ln-missing-h, 28px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0 8px',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    userSelect: 'none',
    borderRadius: '6px',
    border: '1px dashed rgba(244, 63, 94, 0.45)',
    backgroundImage:
      'repeating-linear-gradient(-45deg, rgba(244, 63, 94, 0.045), rgba(244, 63, 94, 0.045) 6px, rgba(244, 63, 94, 0.11) 6px, rgba(244, 63, 94, 0.11) 12px)',
    color: 'rgba(190, 18, 60, 0.72)',
    fontSize: '11px',
    fontStyle: 'italic',
    fontFamily: 'system-ui, sans-serif',
  },
  '.cm-ln-has-missing-top': {
    position: 'relative',
  },
  '.cm-ln-has-missing-top::before': {
    content: 'attr(data-missing-top-label)',
    position: 'absolute',
    left: '0',
    right: '0',
    top: '0',
    height: 'var(--ln-missing-top-h, 28px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0 8px',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    userSelect: 'none',
    borderRadius: '6px',
    border: '1px dashed rgba(244, 63, 94, 0.45)',
    backgroundImage:
      'repeating-linear-gradient(-45deg, rgba(244, 63, 94, 0.045), rgba(244, 63, 94, 0.045) 6px, rgba(244, 63, 94, 0.11) 6px, rgba(244, 63, 94, 0.11) 12px)',
    color: 'rgba(190, 18, 60, 0.72)',
    fontSize: '11px',
    fontStyle: 'italic',
    fontFamily: 'system-ui, sans-serif',
  },
  '.cm-cursor': {
    borderLeftColor: '#4f46e5',
    borderLeftWidth: '2px',
  },
  '.cm-dropCursor': {
    borderLeftColor: '#4f46e5',
    borderLeftWidth: '2.5px',
    boxShadow: '0 0 0 1px rgba(79, 70, 229, 0.28)',
  },
  '.cm-placeholder': {
    color: '#94a3b8',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '0.875rem',
  },
})

const independentScrollTheme = EditorView.theme({
  '&': { height: '100%' },
  '.cm-scroller': { overflow: 'auto', scrollbarGutter: 'stable' },
})

const autoHeightScrollTheme = EditorView.theme({
  '&': { height: 'auto' },
  '.cm-scroller': { overflow: 'visible', scrollbarGutter: 'auto' },
})

export const TranslationCodeEditor = forwardRef<
  TranslationCodeEditorHandle,
  TranslationCodeEditorProps
>(function TranslationCodeEditor(
  {
    docKey = null,
    externalRevision = 0,
    value,
    fontSize,
    autoHeight = false,
    placeholder = 'Bản dịch sẽ hiển thị tại đây...',
    searchHighlight,
    diffLineHighlights,
    alignmentWidgets,
    onChange,
    onMultiLinePasteNearTop,
    onSelectionChange,
    onRequestFind,
    onRequestSave,
    onScroll,
    onGeometryChange,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const heightCompartmentRef = useRef<Compartment>(new Compartment())
  const isExternalSyncRef = useRef(false)
  const lastDocKeyRef = useRef<string | number | null>(docKey)
  const lastExternalRevRef = useRef<number>(externalRevision)
  const lastEmittedValueRef = useRef<string>(value)
  const recentEmittedValuesRef = useRef<string[]>([value])
  const jumpFlashTimerRef = useRef<number | null>(null)
  const autoHeightRef = useRef(autoHeight)
  const placeholderRef = useRef(placeholder)
  autoHeightRef.current = autoHeight
  placeholderRef.current = placeholder

  // Latest callback refs so CM6 extensions never go stale
  const onChangeRef = useRef(onChange)
  const onMultiLinePasteNearTopRef = useRef(onMultiLinePasteNearTop)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onRequestFindRef = useRef(onRequestFind)
  const onRequestSaveRef = useRef(onRequestSave)
  const onScrollRef = useRef(onScroll)
  const onGeometryChangeRef = useRef(onGeometryChange)
  onChangeRef.current = onChange
  onMultiLinePasteNearTopRef.current = onMultiLinePasteNearTop
  onSelectionChangeRef.current = onSelectionChange
  onRequestFindRef.current = onRequestFind
  onRequestSaveRef.current = onRequestSave
  onScrollRef.current = onScroll
  onGeometryChangeRef.current = onGeometryChange

  const buildFreshEditorState = (docText: string): EditorState => {
    const customKeymap = keymap.of([
      {
        key: 'Mod-d',
        run: (view) => selectNextOccurrence(view),
        preventDefault: true,
      },
      {
        key: 'Mod-b',
        run: (view) => toggleMarkdownWrapInView(view, '**'),
        preventDefault: true,
      },
      {
        key: 'Mod-i',
        run: (view) => toggleMarkdownWrapInView(view, '*'),
        preventDefault: true,
      },
      {
        key: 'Mod-f',
        run: () => {
          onRequestFindRef.current?.(false)
          return true
        },
        preventDefault: true,
      },
      {
        key: 'Mod-h',
        run: () => {
          onRequestFindRef.current?.(true)
          return true
        },
        preventDefault: true,
      },
      {
        key: 'Mod-s',
        run: () => {
          onRequestSaveRef.current?.()
          return true
        },
        preventDefault: true,
      },
    ])

    return EditorState.create({
      doc: docText,
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorView.lineWrapping,
        drawSelection(),
        dropCursor(),
        history(),
        // When pasting or inserting a multi-line block near the start of the document (e.g. before line 1 / ▼1),
        // prevent CM6's default scrollIntoView from dragging the shared viewport down to line 31+.
        EditorState.transactionFilter.of((tr) => {
          if (!tr.docChanged || !tr.isUserEvent('input')) return tr
          const startPos = tr.startState.selection.main.from
          const startLine = tr.startState.doc.lineAt(startPos).number
          const lineDelta = tr.newDoc.lines - tr.startState.doc.lines
          if (startLine <= 3 && lineDelta >= 2) {
            return [
              tr,
              {
                scrollIntoView: false,
              },
            ]
          }
          return tr
        }),
        highlightSelectionMatches({ minSelectionLength: 1, maxMatches: 300 }),
        imageMarkdownField,
        searchHighlightField,
        jumpFlashField,
        diffLineField,
        paragraphNumberMapField,
        paragraphAttrField,
        paragraphNumberGutter,
        alignmentWidgetField,
        cmPlaceholder(placeholderRef.current),
        baseEditorTheme,
        heightCompartmentRef.current.of(
          autoHeightRef.current ? autoHeightScrollTheme : independentScrollTheme,
        ),
        customKeymap,
        keymap.of([...historyKeymap, ...defaultKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !isExternalSyncRef.current) {
            for (const tr of update.transactions) {
              if (tr.isUserEvent('input')) {
                const startPos = tr.startState.selection.main.from
                const startLine = tr.startState.doc.lineAt(startPos).number
                const lineDelta = update.state.doc.lines - tr.startState.doc.lines
                if (startLine <= 3 && lineDelta >= 2) {
                  onMultiLinePasteNearTopRef.current?.(startLine, lineDelta)
                }
              }
            }
            const nextText = update.state.doc.toString()
            lastEmittedValueRef.current = nextText
            const ring = recentEmittedValuesRef.current
            if (ring[ring.length - 1] !== nextText) {
              ring.push(nextText)
              if (ring.length > 16) {
                ring.splice(0, ring.length - 16)
              }
            }
            onChangeRef.current(nextText)
          }
          if (update.geometryChanged || update.viewportChanged) {
            onGeometryChangeRef.current?.()
          }
          if (update.selectionSet || update.docChanged) {
            const main = update.state.selection.main
            if (main.to > main.from) {
              const txt = update.state.doc.sliceString(main.from, main.to).trim()
              if (txt.length >= 2) {
                onSelectionChangeRef.current?.({
                  from: main.from,
                  to: main.to,
                  text: txt,
                })
                return
              }
            }
          }
        }),
      ],
    })
  }

  const buildFreshEditorStateRef = useRef(buildFreshEditorState)
  buildFreshEditorStateRef.current = buildFreshEditorState

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const state = buildFreshEditorStateRef.current(value)
    const view = new EditorView({ state, parent: host })
    viewRef.current = view
    lastDocKeyRef.current = docKey

    const scroller = view.scrollDOM
    const handleScroll = () => {
      onScrollRef.current?.(scroller)
    }
    scroller.addEventListener('scroll', handleScroll, { passive: true })

    return () => {
      if (jumpFlashTimerRef.current !== null) {
        window.clearTimeout(jumpFlashTimerRef.current)
      }
      scroller.removeEventListener('scroll', handleScroll)
      view.destroy()
      viewRef.current = null
    }
    // Mount once; chapter/volume switches reset state cleanly via docKey effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Reset EditorState completely on chapter/volume change (docKey) -> fresh undo history & clean viewport/heightMap
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (lastDocKeyRef.current === docKey) return
    lastDocKeyRef.current = docKey
    lastExternalRevRef.current = externalRevision
    lastEmittedValueRef.current = value
    recentEmittedValuesRef.current = [value]
    isExternalSyncRef.current = true
    try {
      const freshState = buildFreshEditorStateRef.current(value)
      view.setState(freshState)
      view.dispatch({
        effects: [
          setSearchHighlightsEffect.of(
            searchHighlight ?? { ranges: [], activeIndex: -1 },
          ),
          setDiffLinesEffect.of(diffLineHighlights ?? {}),
          setAlignmentWidgetsEffect.of(alignmentWidgets ?? []),
        ],
        annotations: Transaction.addToHistory.of(false),
      })
      view.requestMeasure()
    } finally {
      isExternalSyncRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey])

  // Switch height/overflow theme cleanly when autoHeight toggles
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: heightCompartmentRef.current.reconfigure(
        autoHeight ? autoHeightScrollTheme : independentScrollTheme,
      ),
    })
    view.requestMeasure()
  }, [autoHeight])

  // Re-measure whenever fontSize changes so CM6 heightMap stays exact
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const raf = window.requestAnimationFrame(() => view.requestMeasure())
    return () => window.cancelAnimationFrame(raf)
  }, [fontSize])

  // Sync external value changes with Transaction.addToHistory.of(false) so initial loads/reloads
  // NEVER pollute Ctrl+Z history, and NEVER echo stale React values back into CM6 during Ctrl+X / Ctrl+Z / Ctrl+Y!
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const forcedExternal = lastExternalRevRef.current !== externalRevision
    if (forcedExternal) {
      lastExternalRevRef.current = externalRevision
      recentEmittedValuesRef.current = []
    }
    if (!forcedExternal && value === lastEmittedValueRef.current) {
      return
    }
    const current = view.state.doc.toString()
    if (current === value) {
      lastEmittedValueRef.current = value
      return
    }
    if (!forcedExternal && recentEmittedValuesRef.current.includes(value)) {
      // Lagging React render echo of an edit that CM6 already moved past (e.g. rapid Ctrl+X -> Ctrl+Z)
      return
    }
    isExternalSyncRef.current = true
    try {
      lastEmittedValueRef.current = value
      recentEmittedValuesRef.current = [value]
      // If hydrating from empty doc on first load, reset state completely so Undo stack starts 100% empty
      if (current.length === 0 && value.length > 0) {
        view.setState(buildFreshEditorStateRef.current(value))
        view.dispatch({
          effects: [
            setSearchHighlightsEffect.of(
              searchHighlight ?? { ranges: [], activeIndex: -1 },
            ),
            setDiffLinesEffect.of(diffLineHighlights ?? {}),
            setAlignmentWidgetsEffect.of(alignmentWidgets ?? []),
          ],
          annotations: Transaction.addToHistory.of(false),
        })
        view.requestMeasure()
        return
      }
      let start = 0
      const minLen = Math.min(current.length, value.length)
      while (
        start < minLen &&
        current.charCodeAt(start) === value.charCodeAt(start)
      ) {
        start += 1
      }
      let endCur = current.length
      let endNext = value.length
      while (
        endCur > start &&
        endNext > start &&
        current.charCodeAt(endCur - 1) === value.charCodeAt(endNext - 1)
      ) {
        endCur -= 1
        endNext -= 1
      }
      const selAnchor = Math.min(view.state.selection.main.anchor, value.length)
      view.dispatch({
        changes: {
          from: start,
          to: endCur,
          insert: value.slice(start, endNext),
        },
        selection: { anchor: selAnchor },
        annotations: Transaction.addToHistory.of(false),
      })
      view.requestMeasure()
    } finally {
      isExternalSyncRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, externalRevision])

  // Sync custom search highlights
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: setSearchHighlightsEffect.of(
        searchHighlight ?? { ranges: [], activeIndex: -1 },
      ),
    })
  }, [searchHighlight, docKey])

  // Sync paragraph-diff line highlights (left bar + soft tint, non-intrusive)
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: setDiffLinesEffect.of(diffLineHighlights ?? {}),
    })
  }, [diffLineHighlights, docKey])

  // Sync paragraph alignment line-padding decorations (only when specs or docKey change, NOT every keystroke)
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: setAlignmentWidgetsEffect.of(alignmentWidgets ?? []),
    })
    view.requestMeasure()
  }, [alignmentWidgets, docKey])

  useImperativeHandle(
    ref,
    () => {
      const computeLineTopInContainer = (
        lineNumber: number,
        container: HTMLElement,
      ): number | null => {
        const view = viewRef.current
        if (!view || view.state.doc.lines === 0) return null
        const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber))
        const line = view.state.doc.line(clamped)
        const block = view.lineBlockAt(line.from)
        const contentRect = view.contentDOM.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        return (
          block.top + (contentRect.top - containerRect.top) + container.scrollTop
        )
      }

      return {
        focus: () => viewRef.current?.focus(),
        requestMeasure: () => {
          viewRef.current?.requestMeasure()
        },
        getSelection: () => {
          const view = viewRef.current
          if (!view) return { from: 0, to: 0, text: '' }
          const main = view.state.selection.main
          return {
            from: main.from,
            to: main.to,
            text: view.state.doc.sliceString(main.from, main.to),
          }
        },
        getCursorOffset: () => {
          const view = viewRef.current
          if (!view) return 0
          return view.state.selection.main.to
        },
        selectRange: (
          from: number,
          to: number,
          opts?: { focus?: boolean; scrollIntoView?: boolean },
        ) => {
          const view = viewRef.current
          if (!view) return
          const docLen = view.state.doc.length
          const a = Math.max(0, Math.min(docLen, from))
          const b = Math.max(a, Math.min(docLen, to))
          const shouldScroll = opts?.scrollIntoView !== false
          view.dispatch({
            selection: { anchor: a, head: b },
            ...(shouldScroll
              ? {
                  effects: EditorView.scrollIntoView(
                    EditorSelection.range(a, b),
                    {
                      y: 'center',
                      yMargin: 130,
                    },
                  ),
                }
              : {}),
          })
          if (opts?.focus !== false) {
            if (!shouldScroll) {
              view.contentDOM.focus({ preventScroll: true })
            } else {
              view.focus()
            }
          }
          view.requestMeasure()
        },
        flashRange: (from: number, to: number, durationMs = 2200) => {
          const view = viewRef.current
          if (!view) return
          if (jumpFlashTimerRef.current !== null) {
            window.clearTimeout(jumpFlashTimerRef.current)
            jumpFlashTimerRef.current = null
          }
          view.dispatch({
            effects: setJumpFlashEffect.of({ from, to }),
          })
          jumpFlashTimerRef.current = window.setTimeout(() => {
            jumpFlashTimerRef.current = null
            viewRef.current?.dispatch({
              effects: setJumpFlashEffect.of(null),
            })
          }, durationMs)
        },
        insertAtCursor: (text: string, opts?: { asBlockLine?: boolean }) => {
          const view = viewRef.current
          if (!view || !text) return
          const doc = view.state.doc
          const pos = view.state.selection.main.to
          let insertText = text
          if (opts?.asBlockLine) {
            const line = doc.lineAt(pos)
            const before = doc.sliceString(line.from, pos)
            const after = doc.sliceString(pos, line.to)
            const prefix = before.trim().length > 0 ? '\n\n' : pos > 0 && doc.sliceString(Math.max(0, pos - 1), pos) !== '\n' ? '\n' : ''
            const suffix = after.trim().length > 0 ? '\n\n' : ''
            insertText = `${prefix}${text}${suffix}`
          }
          const nextPos = pos + insertText.length
          view.dispatch({
            changes: { from: pos, to: pos, insert: insertText },
            selection: { anchor: nextPos },
          })
          view.contentDOM.focus({ preventScroll: true })
          view.requestMeasure()
        },
        isDocSynced: (
          expectedDocKey: string | number | null,
          expectedLen: number,
        ) => {
          const view = viewRef.current
          if (!view) return false
          return (
            lastDocKeyRef.current === expectedDocKey &&
            view.state.doc.length === expectedLen
          )
        },
        wrapSelection: (marker: '**' | '*') => {
          const view = viewRef.current
          if (!view) return
          toggleMarkdownWrapInView(view, marker)
        },
        replaceRange: (
          from: number,
          to: number,
          text: string,
          nextMatch?: { from: number; to: number } | null,
          opts?: { scrollIntoView?: boolean },
        ) => {
          const view = viewRef.current
          if (!view) return
          const docLen = view.state.doc.length
          const a = Math.max(0, Math.min(docLen, from))
          const b = Math.max(a, Math.min(docLen, to))
          const shouldScroll = opts?.scrollIntoView !== false
          if (nextMatch) {
            const newDocLen = docLen - (b - a) + text.length
            const na = Math.max(0, Math.min(newDocLen, nextMatch.from))
            const nb = Math.max(na, Math.min(newDocLen, nextMatch.to))
            view.dispatch({
              changes: { from: a, to: b, insert: text },
              selection: { anchor: na, head: nb },
              ...(shouldScroll
                ? {
                    effects: EditorView.scrollIntoView(
                      EditorSelection.range(na, nb),
                      {
                        y: 'center',
                        yMargin: 130,
                      },
                    ),
                  }
                : {}),
            })
          } else {
            view.dispatch({
              changes: { from: a, to: b, insert: text },
              selection: { anchor: a, head: a + text.length },
              ...(shouldScroll
                ? {
                    effects: EditorView.scrollIntoView(
                      EditorSelection.range(a, a + text.length),
                      { y: 'center', yMargin: 130 },
                    ),
                  }
                : {}),
            })
          }
          if (!shouldScroll) {
            view.contentDOM.focus({ preventScroll: true })
          } else {
            view.focus()
          }
          view.requestMeasure()
        },
        replaceDocument: (
          nextText: string,
          opts?: { addToHistory?: boolean },
        ) => {
          const view = viewRef.current
          if (!view) return
          const current = view.state.doc.toString()
          if (current === nextText) return
          const addToHist = opts?.addToHistory !== false
          let start = 0
          const minLen = Math.min(current.length, nextText.length)
          while (
            start < minLen &&
            current.charCodeAt(start) === nextText.charCodeAt(start)
          ) {
            start += 1
          }
          let endCur = current.length
          let endNext = nextText.length
          while (
            endCur > start &&
            endNext > start &&
            current.charCodeAt(endCur - 1) === nextText.charCodeAt(endNext - 1)
          ) {
            endCur -= 1
            endNext -= 1
          }
          const selAnchor = Math.min(
            view.state.selection.main.anchor,
            nextText.length,
          )
          view.dispatch({
            changes: {
              from: start,
              to: endCur,
              insert: nextText.slice(start, endNext),
            },
            selection: { anchor: selAnchor },
            annotations: Transaction.addToHistory.of(addToHist),
          })
          view.requestMeasure()
        },
        replaceMatches: (
          changes: Array<{ from: number; to: number; insert: string }>,
          opts?: { addToHistory?: boolean },
        ) => {
          const view = viewRef.current
          if (!view || changes.length === 0) return
          const docLen = view.state.doc.length
          const addToHist = opts?.addToHistory !== false
          const cleanChanges = changes
            .map((c) => ({
              from: Math.max(0, Math.min(docLen, c.from)),
              to: Math.max(0, Math.min(docLen, c.to)),
              insert: c.insert,
            }))
            .filter((c) => c.to >= c.from)
          if (cleanChanges.length === 0) return
          view.dispatch({
            changes: cleanChanges,
            annotations: Transaction.addToHistory.of(addToHist),
          })
          view.requestMeasure()
        },
        scrollRangeToSafeView: (
          from: number,
          to: number,
          container?: HTMLElement | null,
          minTopClearancePx = 136,
        ) => {
          const view = viewRef.current
          if (!view) return false
          const scroller = container ?? view.scrollDOM
          if (!scroller) return false
          const docLen = view.state.doc.length
          const clampedFrom = Math.max(0, Math.min(docLen, from))
          const clampedTo = Math.max(clampedFrom, Math.min(docLen, to))
          const cRect = scroller.getBoundingClientRect()
          const desiredOffset = Math.max(
            minTopClearancePx,
            Math.round(scroller.clientHeight * 0.45),
          )

          const alignWithCoords = (): boolean => {
            const coords = view.coordsAtPos(clampedFrom)
            if (!coords) return false
            const absTop = coords.top - cRect.top + scroller.scrollTop
            scroller.scrollTop = Math.max(0, Math.round(absTop - desiredOffset))
            view.requestMeasure()
            return true
          }

          if (alignWithCoords()) {
            return true
          }

          // Off-screen fallback via CM6 lineBlockAt + multi-frame coordsAtPos convergence
          const block = view.lineBlockAt(clampedFrom)
          const contentRect = view.contentDOM.getBoundingClientRect()
          const approxTop =
            block.top + (contentRect.top - cRect.top) + scroller.scrollTop
          scroller.scrollTop = Math.max(0, Math.round(approxTop - desiredOffset))
          view.requestMeasure()

          let attempts = 0
          const refine = () => {
            attempts += 1
            const v = viewRef.current
            if (!v) return
            const c2 = v.coordsAtPos(clampedFrom)
            if (c2) {
              const r2 = scroller.getBoundingClientRect()
              const abs2 = c2.top - r2.top + scroller.scrollTop
              const targetTop = Math.max(0, Math.round(abs2 - desiredOffset))
              if (Math.abs(scroller.scrollTop - targetTop) > 8) {
                scroller.scrollTop = targetTop
                v.requestMeasure()
              }
              return
            }
            v.requestMeasure()
            if (attempts < 4) {
              window.requestAnimationFrame(refine)
            }
          }
          window.requestAnimationFrame(refine)
          void clampedTo
          return true
        },
        changeCase: (mode: ChangeCaseMode) => {
          const view = viewRef.current
          if (!view) return false
          return applyChangeCaseInView(view, mode)
        },
        getScrollElement: () => viewRef.current?.scrollDOM ?? null,
        setScrollTop: (top: number) => {
          const view = viewRef.current
          if (!view) return
          view.scrollDOM.scrollTop = Math.max(0, top)
          view.requestMeasure()
        },
        getViewportTextLineHeights: () => {
          const view = viewRef.current
          const out: Record<number, number> = {}
          if (!view) return out
          // Measure pure text height of rendered DOM .cm-line[data-tr-line] by subtracting CSS alignment padding
          const domLines =
            view.contentDOM.querySelectorAll<HTMLElement>('[data-tr-line]')
          domLines.forEach((el) => {
            const ln = Number(el.dataset.trLine)
            const padBottom = Number(el.dataset.spacerBottom || 0)
            const padTop = Number(el.dataset.spacerTop || 0)
            const h = el.getBoundingClientRect().height - padBottom - padTop
            if (Number.isFinite(ln) && ln >= 1 && h > 1) {
              out[ln] = h
            }
          })
          const doc = view.state.doc
          if (doc.lines === 0) return out
          const padMap = view.state.field(alignmentWidgetField).padByLine
          const { from: vpFrom, to: vpTo } = view.viewport
          const startLn = doc.lineAt(Math.max(0, vpFrom)).number
          const endLn = doc.lineAt(Math.min(doc.length, vpTo)).number
          for (let ln = startLn; ln <= endLn; ln++) {
            if (out[ln] !== undefined) continue
            const line = doc.line(ln)
            const block = view.lineBlockAt(line.from)
            let pureH = 0
            if (Array.isArray(block.type)) {
              for (const child of block.type) {
                if (child.type === BlockType.Text) {
                  pureH += child.height
                }
              }
            } else if (block.type === BlockType.Text) {
              pureH = block.height
            }
            const pad = padMap.get(ln) ?? 0
            const stripped = pureH - pad
            if (stripped > 1) {
              out[ln] = stripped
            }
          }
          return out
        },
        getDomLineTops: () => {
          const view = viewRef.current
          const out: Record<number, number> = {}
          if (!view) return out
          const domLines =
            view.contentDOM.querySelectorAll<HTMLElement>('[data-tr-line]')
          domLines.forEach((el) => {
            const ln = Number(el.dataset.trLine)
            if (Number.isFinite(ln) && ln >= 1) {
              const padTop = Number(el.dataset.spacerTop || 0)
              out[ln] = el.getBoundingClientRect().top + padTop
            }
          })
          return out
        },
        getVisibleLineCount: (container?: HTMLElement | null) => {
          const view = viewRef.current
          if (!view) return 0
          const scroller = container ?? view.scrollDOM
          const cRect = scroller.getBoundingClientRect()
          const domLines =
            view.contentDOM.querySelectorAll<HTMLElement>('[data-tr-line]')
          let count = 0
          domLines.forEach((el) => {
            const r = el.getBoundingClientRect()
            if (r.bottom > cRect.top && r.top < cRect.bottom) {
              count += 1
            }
          })
          return count
        },
        getLineNumberAtOffset: (offset: number) => {
          const view = viewRef.current
          if (!view || view.state.doc.lines === 0) return 1
          const clamped = Math.max(0, Math.min(view.state.doc.length, offset))
          return view.state.doc.lineAt(clamped).number
        },
        getLineTopInContainer: computeLineTopInContainer,
        getFirstVisibleParaAnchor: (container?: HTMLElement | null) => {
          const view = viewRef.current
          if (!view || view.state.doc.lines === 0) return null
          const scroller = container ?? view.scrollDOM
          const cRect = scroller.getBoundingClientRect()
          const domParas =
            view.contentDOM.querySelectorAll<HTMLElement>('[data-tr-para-idx]')
          for (let i = 0; i < domParas.length; i++) {
            const el = domParas[i]
            const r = el.getBoundingClientRect()
            if (r.bottom > cRect.top + 4) {
              const p0 = Number(el.dataset.trParaIdx)
              if (Number.isFinite(p0)) {
                return { paraIdx: p0 + 1, offsetInViewport: r.top - cRect.top }
              }
            }
          }
          // Fallback via CM6 heightMap even if viewport DOM hasn't rendered yet
          const contentRect = view.contentDOM.getBoundingClientRect()
          const yInContent = Math.max(0, cRect.top - contentRect.top)
          const blk = view.lineBlockAtHeight(yInContent)
          const lineNum = view.state.doc.lineAt(blk.from).number
          const paraMap = view.state.field(paragraphNumberMapField)
          for (let ln = lineNum; ln <= view.state.doc.lines; ln++) {
            const p1 = paraMap.get(ln)
            if (p1 !== undefined) {
              return { paraIdx: p1, offsetInViewport: 0 }
            }
          }
          for (let ln = lineNum; ln >= 1; ln--) {
            const p1 = paraMap.get(ln)
            if (p1 !== undefined) {
              return { paraIdx: p1, offsetInViewport: 0 }
            }
          }
          return { paraIdx: 1, offsetInViewport: 0 }
        },
        scrollToParaIdx: (
          paraIdx: number,
          container?: HTMLElement | null,
          opts?: { offsetInViewport?: number; center?: boolean },
        ) => {
          const view = viewRef.current
          if (!view || view.state.doc.lines === 0) return false
          const scroller = container ?? view.scrollDOM
          const paraMap = view.state.field(paragraphNumberMapField)
          if (paraMap.size === 0) return false
          const targetPara = Math.max(1, Math.round(paraIdx))
          let matchedLine = 1
          let lastLine = 1
          for (const [ln, pNum] of paraMap.entries()) {
            lastLine = ln
            if (pNum === targetPara) {
              matchedLine = ln
              break
            }
            if (pNum > targetPara) {
              matchedLine = ln
              break
            }
            matchedLine = lastLine
          }
          const lineTop = computeLineTopInContainer(matchedLine, scroller)
          if (lineTop === null) return false
          const desiredOffset = opts?.center
            ? Math.max(130, Math.round(scroller.clientHeight * 0.45))
            : (opts?.offsetInViewport ?? 0)
          scroller.scrollTop = Math.max(0, Math.round(lineTop - desiredOffset))
          view.requestMeasure()
          return true
        },
        getFirstVisibleSourceLineAnchor: (container?: HTMLElement | null) => {
          const view = viewRef.current
          if (!view || view.state.doc.lines === 0) return null
          const scroller = container ?? view.scrollDOM
          const cRect = scroller.getBoundingClientRect()
          const domLines =
            view.contentDOM.querySelectorAll<HTMLElement>('[data-source-line]')
          for (let i = 0; i < domLines.length; i++) {
            const el = domLines[i]
            const r = el.getBoundingClientRect()
            if (r.bottom > cRect.top + 3) {
              const ln = Number(el.dataset.sourceLine)
              if (Number.isFinite(ln) && ln >= 1) {
                const h = Math.max(1, r.height)
                const scrolledPast = Math.max(0, cRect.top - r.top)
                return {
                  sourceLine: ln,
                  ratioInBlock: Math.min(1, scrolledPast / h),
                  offsetInViewport: r.top - cRect.top,
                }
              }
            }
          }
          const contentRect = view.contentDOM.getBoundingClientRect()
          const yInContent = Math.max(0, cRect.top - contentRect.top)
          const blk = view.lineBlockAtHeight(yInContent)
          const lineNum = view.state.doc.lineAt(blk.from).number
          return {
            sourceLine: Math.max(1, lineNum),
            ratioInBlock: 0,
            offsetInViewport: 0,
          }
        },
        scrollToSourceLineAnchor: (
          anchor: SourceLineViewportAnchor,
          container?: HTMLElement | null,
        ) => {
          const view = viewRef.current
          if (!view || view.state.doc.lines === 0) return false
          const scroller = container ?? view.scrollDOM
          const targetLine = Math.max(
            1,
            Math.min(view.state.doc.lines, Math.round(anchor.sourceLine)),
          )
          const lineTop = computeLineTopInContainer(targetLine, scroller)
          if (lineTop === null) return false
          const line = view.state.doc.line(targetLine)
          const block = view.lineBlockAt(line.from)
          const extra =
            anchor.ratioInBlock > 0
              ? Math.round(block.height * Math.min(1, anchor.ratioInBlock))
              : -Math.max(0, Math.round(anchor.offsetInViewport))
          scroller.scrollTop = Math.max(0, Math.round(lineTop + extra))
          view.requestMeasure()
          return true
        },
        getContentMetrics: () => {
          const view = viewRef.current
          if (!view) return null
          const contentEl = view.contentDOM
          const rect = contentEl.getBoundingClientRect()
          if (rect.width <= 0) return null
          const cs = window.getComputedStyle(contentEl)
          return {
            width: rect.width,
            fontFamily: cs.fontFamily,
            lineHeight: cs.lineHeight,
          }
        },
        scrollToLine: (lineNumber: number) => {
          const view = viewRef.current
          if (!view) return
          const total = view.state.doc.lines
          if (total === 0) return
          const clamped = Math.max(1, Math.min(total, lineNumber))
          const line = view.state.doc.line(clamped)
          view.dispatch({
            effects: EditorView.scrollIntoView(line.from, {
              y: 'center',
              yMargin: 130,
            }),
          })
          view.requestMeasure()
        },
      }
    },
    [],
  )

  return (
    <div
      ref={hostRef}
      style={{ fontSize: `${fontSize}px` }}
      className={
        autoHeight
          ? 'w-full overflow-visible text-slate-900 dark:text-zinc-100'
          : 'flex-1 min-h-0 w-full overflow-hidden text-slate-900 dark:text-zinc-100'
      }
    />
  )
})
