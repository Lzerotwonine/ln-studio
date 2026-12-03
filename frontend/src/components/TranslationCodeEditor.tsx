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
  EditorSelection,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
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

export interface TranslationCodeEditorHandle {
  focus: () => void
  getSelection: () => EditorSelectionRange
  selectRange: (from: number, to: number) => void
  wrapSelection: (marker: '**' | '*') => void
  replaceRange: (from: number, to: number, text: string) => void
  changeCase: (mode: ChangeCaseMode) => boolean
  getScrollElement: () => HTMLElement | null
  scrollToLine: (lineNumber: number) => void
}

interface TranslationCodeEditorProps {
  value: string
  fontSize: number
  placeholder?: string
  searchHighlight?: SearchHighlightSpec
  diffLineHighlights?: Record<number, DiffHighlightInfo>
  onChange: (nextValue: string) => void
  onSelectionChange?: (sel: EditorSelectionRange | null) => void
  onRequestFind?: (withReplace: boolean) => void
  onRequestSave?: () => void
  onScroll?: (scrollEl: HTMLElement) => void
}

const setSearchHighlightsEffect = StateEffect.define<SearchHighlightSpec>()
const setDiffLinesEffect =
  StateEffect.define<Record<number, DiffHighlightInfo>>()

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
    height: '100%',
    backgroundColor: 'transparent',
    color: 'inherit',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--app-font-family)',
    lineHeight: '1.75',
    padding: '24px',
  },
  '.cm-content': {
    fontFamily: 'var(--app-font-family)',
    caretColor: '#4f46e5',
    padding: 0,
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
    borderLeft: '3px solid rgba(245, 158, 11, 0.85)',
    backgroundColor: 'rgba(245, 158, 11, 0.08)',
    paddingLeft: '9px !important',
    marginLeft: '-12px',
    borderRadius: '3px',
  },
  '.cm-ln-diff-error': {
    borderLeft: '3px solid rgba(244, 63, 94, 0.85)',
    backgroundColor: 'rgba(244, 63, 94, 0.09)',
    paddingLeft: '9px !important',
    marginLeft: '-12px',
    borderRadius: '3px',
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

export const TranslationCodeEditor = forwardRef<
  TranslationCodeEditorHandle,
  TranslationCodeEditorProps
>(function TranslationCodeEditor(
  {
    value,
    fontSize,
    placeholder = 'Bản dịch tiếng Việt sẽ hiển thị tại đây. Hỗ trợ Ctrl+D (đa con trỏ), Ctrl+B/I, Ctrl+F/H và tự lưu sau 1,5 giây.',
    searchHighlight,
    diffLineHighlights,
    onChange,
    onSelectionChange,
    onRequestFind,
    onRequestSave,
    onScroll,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const isExternalSyncRef = useRef(false)

  // Latest callback refs so CM6 extensions never go stale
  const onChangeRef = useRef(onChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onRequestFindRef = useRef(onRequestFind)
  const onRequestSaveRef = useRef(onRequestSave)
  const onScrollRef = useRef(onScroll)
  onChangeRef.current = onChange
  onSelectionChangeRef.current = onSelectionChange
  onRequestFindRef.current = onRequestFind
  onRequestSaveRef.current = onRequestSave
  onScrollRef.current = onScroll

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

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

    const state = EditorState.create({
      doc: value,
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorView.lineWrapping,
        drawSelection(),
        history(),
        highlightSelectionMatches({ minSelectionLength: 1, maxMatches: 300 }),
        searchHighlightField,
        diffLineField,
        cmPlaceholder(placeholder),
        baseEditorTheme,
        customKeymap,
        keymap.of([...historyKeymap, ...defaultKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !isExternalSyncRef.current) {
            onChangeRef.current(update.state.doc.toString())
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

    const view = new EditorView({ state, parent: host })
    viewRef.current = view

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
    // Mount once; value/highlight synced via dedicated effects below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Sync external value changes (e.g. chapter switch, Replace All, Quote transform, Diff edit)
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    isExternalSyncRef.current = true
    try {
      const selAnchor = Math.min(view.state.selection.main.anchor, value.length)
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        selection: { anchor: selAnchor },
      })
    } finally {
      isExternalSyncRef.current = false
    }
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
  }, [searchHighlight])

  // Sync paragraph-diff line highlights (left bar + soft tint, non-intrusive)
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: setDiffLinesEffect.of(diffLineHighlights ?? {}),
    })
  }, [diffLineHighlights, value])

  useImperativeHandle(
    ref,
    () => ({
      focus: () => viewRef.current?.focus(),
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
      selectRange: (from: number, to: number) => {
        const view = viewRef.current
        if (!view) return
        const docLen = view.state.doc.length
        const a = Math.max(0, Math.min(docLen, from))
        const b = Math.max(a, Math.min(docLen, to))
        view.dispatch({
          selection: { anchor: a, head: b },
          effects: EditorView.scrollIntoView(a, { y: 'center' }),
        })
        view.focus()
      },
      wrapSelection: (marker: '**' | '*') => {
        const view = viewRef.current
        if (!view) return
        toggleMarkdownWrapInView(view, marker)
      },
      replaceRange: (from: number, to: number, text: string) => {
        const view = viewRef.current
        if (!view) return
        const docLen = view.state.doc.length
        const a = Math.max(0, Math.min(docLen, from))
        const b = Math.max(a, Math.min(docLen, to))
        view.dispatch({
          changes: { from: a, to: b, insert: text },
          selection: { anchor: a, head: a + text.length },
          effects: EditorView.scrollIntoView(a, { y: 'center' }),
        })
        view.focus()
      },
      changeCase: (mode: ChangeCaseMode) => {
        const view = viewRef.current
        if (!view) return false
        return applyChangeCaseInView(view, mode)
      },
      getScrollElement: () => viewRef.current?.scrollDOM ?? null,
      scrollToLine: (lineNumber: number) => {
        const view = viewRef.current
        if (!view) return
        const total = view.state.doc.lines
        if (total === 0) return
        const clamped = Math.max(1, Math.min(total, lineNumber))
        const line = view.state.doc.line(clamped)
        view.dispatch({
          effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
        })
      },
    }),
    [],
  )

  return (
    <div
      ref={hostRef}
      style={{ fontSize: `${fontSize}px` }}
      className="flex-1 min-h-0 w-full overflow-hidden text-slate-900 dark:text-zinc-100"
    />
  )
})
