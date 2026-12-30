import { Image as ImageIcon, X } from 'lucide-react'
import { useState } from 'react'

interface MarkdownPreviewProps {
  content: string
  volumeId?: number | null
  fontSize?: number
  emptyPlaceholder?: string
  searchQuery?: string
  searchCaseSensitive?: boolean
  searchWholeWord?: boolean
  searchRegex?: boolean
  activeSearchIndex?: number
}

const IMAGE_LINE_RE =
  /^!\[([^\]]*)\]\((images\/[^/\s)]+|\/api\/media\/vol_\d+\/[^/\s)]+|https?:\/\/[^\s)]+)\)$/
const INLINE_RE =
  /((?<![A-Za-z0-9*])\*\*\*(?=\S)(?:[^*\n]*?\S)?\*\*\*(?![A-Za-z0-9*])|(?<![A-Za-z0-9*])\*\*(?=\S)(?:[^*\n]*?\S)?\*\*(?![A-Za-z0-9*])|(?<![A-Za-z0-9*])\*(?=\S)(?:[^*\n]*?\S)?\*(?![A-Za-z0-9*])|`[^`\n]+?`)/g
const LITERAL_ASTERISK_LINE_RE = /^(?:\*\s+|\*TL\s*:|\*Ghi\s*chú\s*:)/i
const ASTERISK_SCENE_BREAK_RE = /^\*\s*\*\s*\*+$/

export function resolveDisplayMediaUrl(
  rawSrc: string,
  volumeId?: number | null,
): string {
  const cleaned = (rawSrc || '').trim()
  if (cleaned.startsWith('images/') && volumeId) {
    const fname = cleaned.slice('images/'.length)
    return `/api/media/vol_${volumeId}/${fname}`
  }
  return cleaned
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compilePreviewSearch(
  query: string,
  caseSensitive: boolean,
  wholeWord: boolean,
  useRegex: boolean,
): RegExp | null {
  if (!query) return null
  try {
    let src = useRegex ? query : escapeRegExp(query)
    if (wholeWord) {
      src = `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`
    }
    return new RegExp(src, caseSensitive ? 'gu' : 'giu')
  } catch {
    return null
  }
}

function highlightPlainText(
  text: string,
  searchRe: RegExp | null,
  counter: { current: number },
  activeIndex: number,
  keyPrefix: string,
): React.ReactNode {
  if (!searchRe || !text) return text
  const re = new RegExp(searchRe.source, searchRe.flags)
  const nodes: React.ReactNode[] = []
  let last = 0
  let m: RegExpExecArray | null
  let step = 0
  while ((m = re.exec(text)) !== null && step < 4000) {
    step += 1
    if (m[0].length === 0) {
      re.lastIndex += 1
      continue
    }
    if (m.index > last) {
      nodes.push(<span key={`${keyPrefix}-s${step}`}>{text.slice(last, m.index)}</span>)
    }
    const matchIdx = counter.current++
    const isActive = matchIdx === activeIndex
    nodes.push(
      <mark
        key={`${keyPrefix}-m${step}`}
        data-search-match={matchIdx}
        className={`rounded px-0.5 ${
          isActive
            ? 'bg-orange-400 text-slate-950 ring-2 ring-orange-500'
            : 'bg-yellow-200 dark:bg-yellow-500/35 text-inherit'
        }`}
      >
        {m[0]}
      </mark>,
    )
    last = m.index + m[0].length
  }
  if (nodes.length === 0) return text
  if (last < text.length) {
    nodes.push(<span key={`${keyPrefix}-tail`}>{text.slice(last)}</span>)
  }
  return nodes
}

function renderInlineMarkdown(
  text: string,
  searchRe: RegExp | null,
  counter: { current: number },
  activeIndex: number,
  lineIdx: number,
): React.ReactNode[] {
  if (LITERAL_ASTERISK_LINE_RE.test(text.trim())) {
    return [
      <span key={`${lineIdx}-raw`}>
        {highlightPlainText(text, searchRe, counter, activeIndex, `${lineIdx}-r`)}
      </span>,
    ]
  }
  const parts = text.split(INLINE_RE)
  return parts.map((part, idx) => {
    if (!part) return null
    const kp = `${lineIdx}-${idx}`
    if (part.startsWith('***') && part.endsWith('***') && part.length > 6) {
      return (
        <strong key={idx} className="font-bold italic">
          {highlightPlainText(part.slice(3, -3), searchRe, counter, activeIndex, kp)}
        </strong>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-bold">
          {highlightPlainText(part.slice(2, -2), searchRe, counter, activeIndex, kp)}
        </strong>
      )
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return (
        <em key={idx} className="italic">
          {highlightPlainText(part.slice(1, -1), searchRe, counter, activeIndex, kp)}
        </em>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 font-mono text-[0.88em]"
        >
          {highlightPlainText(part.slice(1, -1), searchRe, counter, activeIndex, kp)}
        </code>
      )
    }
    return (
      <span key={idx}>
        {highlightPlainText(part, searchRe, counter, activeIndex, kp)}
      </span>
    )
  })
}

export function MarkdownPreview({
  content,
  volumeId = null,
  fontSize = 15,
  emptyPlaceholder = 'Chưa có nội dung để xem trước.',
  searchQuery = '',
  searchCaseSensitive = false,
  searchWholeWord = false,
  searchRegex = false,
  activeSearchIndex = -1,
}: MarkdownPreviewProps) {
  const [zoomImg, setZoomImg] = useState<{ src: string; alt: string } | null>(
    null,
  )

  const rawNormalized = (content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!rawNormalized.trim()) {
    return (
      <div className="p-6 text-sm text-slate-400 italic">{emptyPlaceholder}</div>
    )
  }

  const lines = rawNormalized.split('\n')
  const matchCounter = { current: 0 }
  let paraCounter = 0
  const searchRe = compilePreviewSearch(
    searchQuery,
    searchCaseSensitive,
    searchWholeWord,
    searchRegex,
  )

  return (
    <>
      <article
        style={{ fontSize: `${fontSize}px` }}
        className="p-6 leading-relaxed app-reader-font text-slate-900 dark:text-zinc-100 space-y-3.5"
      >
        {lines.map((rawLine, idx) => {
          const line = rawLine.trim()
          if (!line) return null
          const curParaIdx = ++paraCounter

          const sourceLine = idx + 1
          const imgMatch = line.match(IMAGE_LINE_RE)
          if (imgMatch) {
            const alt = imgMatch[1] || 'Minh họa'
            const src = resolveDisplayMediaUrl(imgMatch[2], volumeId)
            return (
              <figure
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="my-5 flex flex-col items-center gap-1.5"
              >
                <button
                  type="button"
                  onClick={() => setZoomImg({ src, alt })}
                  className="group relative rounded-xl overflow-hidden border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 shadow-xs cursor-zoom-in"
                >
                  <img
                    src={src}
                    alt={alt}
                    loading="lazy"
                    className="max-h-[460px] w-auto object-contain block"
                  />
                </button>
                <figcaption className="inline-flex items-center gap-1 text-[11px] font-sans text-slate-400">
                  <ImageIcon className="w-3 h-3" />
                  {alt}
                </figcaption>
              </figure>
            )
          }

          if (ASTERISK_SCENE_BREAK_RE.test(line)) {
            return (
              <p
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="text-center tracking-[0.35em] text-slate-400 dark:text-zinc-500 my-4 select-none"
              >
                {line}
              </p>
            )
          }

          if (line === '---' || line === '___') {
            return (
              <hr
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="my-5 border-slate-200 dark:border-zinc-800"
              />
            )
          }

          if (line.startsWith('### ')) {
            return (
              <h3
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="text-lg font-bold text-slate-900 dark:text-zinc-100 pt-2"
              >
                {renderInlineMarkdown(line.slice(4), searchRe, matchCounter, activeSearchIndex, idx)}
              </h3>
            )
          }

          if (line.startsWith('## ')) {
            return (
              <h2
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="text-xl font-bold text-slate-900 dark:text-zinc-100 pt-2"
              >
                {renderInlineMarkdown(line.slice(3), searchRe, matchCounter, activeSearchIndex, idx)}
              </h2>
            )
          }

          if (line.startsWith('# ')) {
            return (
              <h1
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="text-2xl font-bold text-center text-slate-900 dark:text-zinc-100 py-2"
              >
                {renderInlineMarkdown(line.slice(2), searchRe, matchCounter, activeSearchIndex, idx)}
              </h1>
            )
          }

          if (line.startsWith('> ')) {
            return (
              <blockquote
                key={idx}
                data-para-idx={curParaIdx}
                data-source-line={sourceLine}
                className="pl-4 border-l-3 border-indigo-400/70 italic text-slate-600 dark:text-zinc-300"
              >
                {renderInlineMarkdown(line.slice(2), searchRe, matchCounter, activeSearchIndex, idx)}
              </blockquote>
            )
          }

          return (
            <p
              key={idx}
              data-para-idx={curParaIdx}
              data-source-line={sourceLine}
              className="indent-6 text-justify"
            >
              {renderInlineMarkdown(line, searchRe, matchCounter, activeSearchIndex, idx)}
            </p>
          )
        })}
      </article>

      {zoomImg && (
        <div
          onClick={() => setZoomImg(null)}
          className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-6 cursor-zoom-out"
        >
          <button
            type="button"
            onClick={() => setZoomImg(null)}
            className="absolute top-4 right-4 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={zoomImg.src}
            alt={zoomImg.alt}
            className="max-w-[92vw] max-h-[90vh] object-contain rounded-xl shadow-2xl"
          />
        </div>
      )}
    </>
  )
}
