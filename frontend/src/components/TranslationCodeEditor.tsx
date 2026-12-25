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
  getContentMetrics: () => EditorContentMetrics | null
  scrollToLine: (lineNumber: number) => void
}

interface TranslationCodeEditorProps {
  docKey?: string | number | null
  value: string
  fontSize: number
  autoHeight?: boolean
  placeholder?: string
  searchHighlight?: SearchHighlightSpec
  diffLineHighlights?: Record<number, DiffHighlightInfo>
  alignmentWidgets?: AlignmentWidgetSpec[]
  onChange: (nextValue: string) => void
  onSelectionChange?: (sel: EditorSelectionRange | null) => void
  onRequestFind?: (withReplace: boolean) => void
  onRequestSave?: () => void
  onScroll?: (scrollEl: HTMLElement) => void
  onGeometryChange?: () => void
}

const setSearchHighlightsEffect = StateEffect.define<SearchHighlightSpec>()
const setDiffLinesEffect =
  StateEffect.define<Record<number, DiffHighlightInfo>>()
const setAlignmentWidgetsEffect = StateEffect.define<AlignmentWidgetSpec[]>()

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
    const attrs: Record<string, string> = { 'data-tr-line': String(ln) }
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

function toggleMarkdownWrapInView(view: EditorView, marker: '**' | '*'): boolean {
  const mLen = marker.length
  const doc = view.state.doc
  const primary = view.state.selection.main
  const start = primary.from
  const end = primary.to
  const selected = doc.sliceString(start, end)

  if (
    selected.length >= mLen * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    const inner = selected.slice(mLen, -mLen)
    view.dispatch({
      changes: { from: start, to: end, insert: inner },
      selection: { anchor: start, head: start + inner.length },
    })
  } else if (
    start >= mLen &&
    end + mLen <= doc.length &&
    doc.sliceString(start - mLen, start) === marker &&
    doc.sliceString(end, end + mLen) === marker
  ) {
    view.dispatch({
      changes: [
        { from: start - mLen, to: start, insert: '' },
        { from: end, to: end + mLen, insert: '' },
      ],
      selection: { anchor: start - mLen, head: end - mLen },
    })
  } else if (selected.length > 0) {
    view.dispatch({
      changes: { from: start, to: end, insert: `${marker}${selected}${marker}` },
      selection: { anchor: start + mLen, head: end + mLen },
    })
  } else {
    view.dispatch({
      changes: { from: start, to: end, insert: `${marker}${marker}` },
      selection: { anchor: start + mLen },
    })
  }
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
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: '#4f46e5',
    borderLeftWidth: '2px',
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
    value,
    fontSize,
    autoHeight = false,
    placeholder = 'Bản dịch tiếng Việt sẽ hiển thị tại đây. Hỗ trợ Ctrl+D (đa con trỏ), Ctrl+B/I, Ctrl+F/H và tự lưu sau 1,5 giây.',
    searchHighlight,
    diffLineHighlights,
    alignmentWidgets,
    onChange,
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
  const autoHeightRef = useRef(autoHeight)
  const placeholderRef = useRef(placeholder)
  autoHeightRef.current = autoHeight
  placeholderRef.current = placeholder

  // Latest callback refs so CM6 extensions never go stale
  const onChangeRef = useRef(onChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onRequestFindRef = useRef(onRequestFind)
  const onRequestSaveRef = useRef(onRequestSave)
  const onScrollRef = useRef(onScroll)
  const onGeometryChangeRef = useRef(onGeometryChange)
  onChangeRef.current = onChange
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
        history(),
        highlightSelectionMatches({ minSelectionLength: 1, maxMatches: 300 }),
        searchHighlightField,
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
            onChangeRef.current(update.state.doc.toString())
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
  // NEVER pollute Ctrl+Z history (user edits use CM6 directly or replaceDocument({ addToHistory: true }))
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    isExternalSyncRef.current = true
    try {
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
  }, [value])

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

          // Off-screen fallback via CM6 lineBlockAt + 1-frame coordsAtPos refinement
          const block = view.lineBlockAt(clampedFrom)
          const contentRect = view.contentDOM.getBoundingClientRect()
          const approxTop =
            block.top + (contentRect.top - cRect.top) + scroller.scrollTop
          scroller.scrollTop = Math.max(0, Math.round(approxTop - desiredOffset))
          view.requestMeasure()
          window.requestAnimationFrame(() => {
            if (!viewRef.current) return
            const c2 = viewRef.current.coordsAtPos(clampedFrom)
            if (c2) {
              const r2 = scroller.getBoundingClientRect()
              const abs2 = c2.top - r2.top + scroller.scrollTop
              const safeMin = r2.top + minTopClearancePx
              const safeMax = r2.bottom - 48
              if (c2.top < safeMin || c2.top > safeMax) {
                scroller.scrollTop = Math.max(
                  0,
                  Math.round(abs2 - desiredOffset),
                )
              }
              viewRef.current.requestMeasure()
            }
          })
          // Keep clampedTo referenced to preserve signature symmetry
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
