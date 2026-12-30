import { Image as ImageIcon, X } from 'lucide-react'
import React, { useMemo, useState } from 'react'
import {
  compileGlossaryMatcher,
  findGlossarySpans,
  type CompiledGlossaryMatcher,
} from '../lib/glossaryMatcher'
import type { DiffHighlightInfo } from '../lib/paragraphDiff'
import type { GlossaryHighlightItem } from '../types'
import { resolveDisplayMediaUrl } from './MarkdownPreview'

interface SafeReaderViewProps {
  sourceHtml?: string
  rawText: string
  sourceLang?: string
  volumeId?: number | null
  fontSize?: number
  glossaryHighlights: GlossaryHighlightItem[]
  compiledMatcher?: CompiledGlossaryMatcher
  diffHighlights?: Record<number, DiffHighlightInfo>
  searchQuery?: string
  searchCaseSensitive?: boolean
  searchWholeWord?: boolean
  searchRegex?: boolean
  activeSearchIndex?: number
  onHoverTerm: (term: GlossaryHighlightItem, rect: DOMRect) => void
  onLeaveTerm: () => void
}

const IMAGE_LINE_RE =
  /^!\[([^\]]*)\]\((images\/[^/\s)]+|\/api\/media\/vol_\d+\/[^/\s)]+|https?:\/\/[^\s)]+)\)$/

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileSearchPattern(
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

function renderSearchDecorated(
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
      nodes.push(
        <React.Fragment key={`${keyPrefix}-s${step}`}>
          {text.slice(last, m.index)}
        </React.Fragment>,
      )
    }
    const mIdx = counter.current++
    const isActive = mIdx === activeIndex
    nodes.push(
      <mark
        key={`${keyPrefix}-m${step}`}
        data-raw-search-match={mIdx}
        className={`rounded px-0.5 ${
          isActive
            ? 'bg-orange-400 text-slate-950 ring-2 ring-orange-500'
            : 'bg-yellow-200 dark:bg-yellow-500/40 text-inherit'
        }`}
      >
        {m[0]}
      </mark>,
    )
    last = m.index + m[0].length
  }
  if (nodes.length === 0) return text
  if (last < text.length) {
    nodes.push(
      <React.Fragment key={`${keyPrefix}-tail`}>
        {text.slice(last)}
      </React.Fragment>,
    )
  }
  return nodes
}

function renderTextWithGlossaryAndSearch(
  text: string,
  compiled: CompiledGlossaryMatcher,
  searchRe: RegExp | null,
  counter: { current: number },
  activeIndex: number,
  onHoverTerm: (term: GlossaryHighlightItem, rect: DOMRect) => void,
  onLeaveTerm: () => void,
  keyPrefix: string,
): React.ReactNode {
  if (!text) return null
  if (compiled.termCount === 0) {
    return renderSearchDecorated(
      text,
      searchRe,
      counter,
      activeIndex,
      keyPrefix,
    )
  }

  // Run search regex on FULL un-split text first so phrases crossing glossary highlight boundaries always match!
  const searchSpans: Array<{ start: number; end: number; matchIdx: number }> = []
  if (searchRe) {
    const sRe = new RegExp(searchRe.source, searchRe.flags)
    let sm: RegExpExecArray | null
    let guard = 0
    while ((sm = sRe.exec(text)) !== null && guard < 4000) {
      guard += 1
      if (sm[0].length === 0) {
        sRe.lastIndex += 1
        continue
      }
      searchSpans.push({
        start: sm.index,
        end: sm.index + sm[0].length,
        matchIdx: counter.current++,
      })
    }
  }

  // Collect unlimited glossary spans via fast Trie prefix matcher
  const glossarySpans = findGlossarySpans(text, compiled)

  if (searchSpans.length === 0 && glossarySpans.length === 0) return text

  const cutSet = new Set<number>([0, text.length])
  for (const s of searchSpans) {
    cutSet.add(s.start)
    cutSet.add(s.end)
  }
  for (const g of glossarySpans) {
    cutSet.add(g.start)
    cutSet.add(g.end)
  }
  const cuts = Array.from(cutSet).sort((a, b) => a - b)

  const seenMatchIds = new Set<number>()
  const nodes: React.ReactNode[] = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i]
    const b = cuts[i + 1]
    if (b <= a) continue
    const slice = text.slice(a, b)
    const gSpan = glossarySpans.find((g) => a >= g.start && b <= g.end)
    const sSpan = searchSpans.find((s) => a >= s.start && b <= s.end)

    let inner: React.ReactNode = slice
    if (sSpan) {
      const isFirstPartOfMatch = !seenMatchIds.has(sSpan.matchIdx)
      seenMatchIds.add(sSpan.matchIdx)
      const isActive = sSpan.matchIdx === activeIndex
      inner = (
        <mark
          data-raw-search-match={isFirstPartOfMatch ? sSpan.matchIdx : undefined}
          className={`rounded px-0.5 ${
            isActive
              ? 'bg-orange-400 text-slate-950 ring-2 ring-orange-500'
              : 'bg-yellow-200 dark:bg-yellow-500/40 text-inherit'
          }`}
        >
          {slice}
        </mark>
      )
    }

    if (gSpan) {
      nodes.push(
        <mark
          key={`${keyPrefix}-seg-${i}`}
          onMouseEnter={(e) =>
            onHoverTerm(gSpan.term, e.currentTarget.getBoundingClientRect())
          }
          onMouseLeave={onLeaveTerm}
          className="rounded px-0.5 bg-amber-200/60 dark:bg-amber-500/25 text-inherit border-b border-amber-500/70 cursor-help transition-colors hover:bg-amber-300/80 dark:hover:bg-amber-500/40"
        >
          {inner}
        </mark>,
      )
    } else {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-seg-${i}`}>{inner}</React.Fragment>,
      )
    }
  }
  return nodes
}

export function SafeReaderView({
  sourceHtml,
  rawText,
  sourceLang,
  volumeId = null,
  fontSize = 15,
  glossaryHighlights,
  compiledMatcher,
  diffHighlights,
  searchQuery = '',
  searchCaseSensitive = false,
  searchWholeWord = false,
  searchRegex = false,
  activeSearchIndex = -1,
  onHoverTerm,
  onLeaveTerm,
}: SafeReaderViewProps) {
  const [zoomImg, setZoomImg] = useState<{ src: string; alt: string } | null>(
    null,
  )

  const fallbackCompiled = useMemo(
    () =>
      compiledMatcher
        ? null
        : compileGlossaryMatcher(glossaryHighlights, sourceLang),
    [compiledMatcher, glossaryHighlights, sourceLang],
  )
  const compiled = compiledMatcher ?? fallbackCompiled!

  // Pre-index non-empty lines of rawText so sourceHtml blocks carry exact 1-based data-source-line
  const rawLineIndex = useMemo(() => {
    const lines = (rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    const out: Array<{
      lineNumber: number
      compact: string
      imgFile: string | null
    }> = []
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (!trimmed) continue
      const im = trimmed.match(IMAGE_LINE_RE)
      const imgPath = im ? im[2] : null
      const imgFile = imgPath ? imgPath.split('/').pop() ?? imgPath : null
      const noRuby = trimmed.replace(/[（(《][^()（）《》\n]{1,24}[）)》]/g, '')
      const compact = noRuby.replace(/\s+/g, '').slice(0, 36)
      out.push({ lineNumber: i + 1, compact, imgFile })
    }
    return out
  }, [rawText])

  const searchRe = useMemo(
    () =>
      compileSearchPattern(
        searchQuery,
        searchCaseSensitive,
        searchWholeWord,
        searchRegex,
      ),
    [searchQuery, searchCaseSensitive, searchWholeWord, searchRegex],
  )

  const parsedDoc = useMemo(() => {
    const htmlStr = (sourceHtml || '').trim()
    if (!htmlStr || typeof DOMParser === 'undefined') return null
    try {
      const parser = new DOMParser()
      return parser.parseFromString(`<div>${htmlStr}</div>`, 'text/html')
    } catch {
      return null
    }
  }, [sourceHtml])

  const matchCounter = { current: 0 }
  const paraCounter = { current: 0 }
  const lineMatchCursor = { idx: 0, lastLine: 1 }

  const resolveHtmlBlockSourceLine = (
    el: Element,
    imgFilename?: string | null,
  ): number => {
    if (rawLineIndex.length === 0) return 1
    const start = lineMatchCursor.idx
    const windowEnd = Math.min(rawLineIndex.length, start + 14)

    if (imgFilename) {
      for (let i = start; i < windowEnd; i++) {
        if (rawLineIndex[i].imgFile === imgFilename) {
          lineMatchCursor.idx = i + 1
          lineMatchCursor.lastLine = rawLineIndex[i].lineNumber
          return lineMatchCursor.lastLine
        }
      }
    } else {
      // Clone text excluding <rt>/<rp> ruby readings so kanji matches rawText accurately
      let probeText = ''
      const walkText = (n: Node) => {
        if (probeText.length >= 48) return
        if (n.nodeType === Node.TEXT_NODE) {
          probeText += n.textContent ?? ''
        } else if (n.nodeType === Node.ELEMENT_NODE) {
          const t = (n as Element).tagName.toLowerCase()
          if (t === 'rt' || t === 'rp' || t === 'rtc') return
          n.childNodes.forEach(walkText)
        }
      }
      walkText(el)
      const compactProbe = probeText
        .replace(/[（(《][^()（）《》\n]{1,24}[）)》]/g, '')
        .replace(/\s+/g, '')
        .slice(0, 18)
      if (compactProbe.length >= 2) {
        for (let i = start; i < windowEnd; i++) {
          const cand = rawLineIndex[i].compact
          if (
            cand &&
            (cand.startsWith(compactProbe.slice(0, 8)) ||
              compactProbe.startsWith(cand.slice(0, 8)))
          ) {
            lineMatchCursor.idx = i + 1
            lineMatchCursor.lastLine = rawLineIndex[i].lineNumber
            return lineMatchCursor.lastLine
          }
        }
      }
    }

    if (start < rawLineIndex.length) {
      const picked = rawLineIndex[start].lineNumber
      lineMatchCursor.idx = start + 1
      lineMatchCursor.lastLine = picked
      return picked
    }
    return lineMatchCursor.lastLine
  }

  const getDiffDecoration = (paraIdx: number) => {
    const info = diffHighlights?.[paraIdx]
    if (!info) return { cls: '', title: undefined as string | undefined }
    return {
      cls:
        info.severity === 'error'
          ? 'border-l-[3px] border-rose-500/85 bg-rose-500/[0.08] pl-2.5 -ml-3 rounded'
          : 'border-l-[3px] border-amber-500/85 bg-amber-500/[0.08] pl-2.5 -ml-3 rounded',
      title: info.reason,
    }
  }

  const renderDomNode = (
    node: Node,
    key: string,
    insideRubyText = false,
  ): React.ReactNode => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ''
      if (!text) return null
      if (insideRubyText) {
        return text
      }
      return renderTextWithGlossaryAndSearch(
        text,
        compiled,
        searchRe,
        matchCounter,
        activeSearchIndex,
        onHoverTerm,
        onLeaveTerm,
        key,
      )
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return null
    const el = node as Element
    const tag = el.tagName.toLowerCase()

    if (tag === 'img') {
      const rawSrc = el.getAttribute('src') || ''
      const src = resolveDisplayMediaUrl(rawSrc, volumeId)
      if (!src) return null
      const alt = el.getAttribute('alt') || 'Minh họa'
      const fname = rawSrc.split('/').pop() ?? null
      const parentTag = el.parentElement?.tagName.toLowerCase() ?? ''
      const isStandaloneImg = parentTag !== 'p' && parentTag !== 'figure'
      const srcLine = isStandaloneImg
        ? resolveHtmlBlockSourceLine(el, fname)
        : undefined
      return (
        <button
          key={key}
          type="button"
          data-source-line={srcLine}
          onClick={() => setZoomImg({ src, alt })}
          className="my-4 mx-auto block rounded-xl overflow-hidden border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xs cursor-zoom-in"
        >
          <img
            src={src}
            alt={alt}
            loading="lazy"
            className="max-h-[440px] w-auto object-contain block"
          />
        </button>
      )
    }

    if (tag === 'br') return <br key={key} />
    if (tag === 'hr') {
      return <hr key={key} className="my-5 border-slate-300 dark:border-zinc-700" />
    }

    const nextInsideRt = insideRubyText || tag === 'rt' || tag === 'rp' || tag === 'rtc'
    const children = Array.from(el.childNodes).map((child, idx) =>
      renderDomNode(child, `${key}-${idx}`, nextInsideRt),
    )

    switch (tag) {
      case 'h1': {
        const hasText = Boolean((el.textContent || '').trim())
        const pIdx = hasText ? paraCounter.current++ : -1
        const srcLine = hasText ? resolveHtmlBlockSourceLine(el) : undefined
        const diff = pIdx >= 0 ? getDiffDecoration(pIdx) : { cls: '', title: undefined }
        return (
          <h1
            key={key}
            data-raw-para-idx={pIdx >= 0 ? pIdx : undefined}
            data-para-idx={pIdx >= 0 ? pIdx + 1 : undefined}
            data-source-line={srcLine}
            title={diff.title}
            className={`text-xl font-bold text-center py-2 text-slate-900 dark:text-zinc-100 ${diff.cls}`}
          >
            {children}
          </h1>
        )
      }
      case 'h2': {
        const hasText = Boolean((el.textContent || '').trim())
        const pIdx = hasText ? paraCounter.current++ : -1
        const srcLine = hasText ? resolveHtmlBlockSourceLine(el) : undefined
        const diff = pIdx >= 0 ? getDiffDecoration(pIdx) : { cls: '', title: undefined }
        return (
          <h2
            key={key}
            data-raw-para-idx={pIdx >= 0 ? pIdx : undefined}
            data-para-idx={pIdx >= 0 ? pIdx + 1 : undefined}
            data-source-line={srcLine}
            title={diff.title}
            className={`text-lg font-bold pt-3 pb-1 text-slate-900 dark:text-zinc-100 ${diff.cls}`}
          >
            {children}
          </h2>
        )
      }
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const hasText = Boolean((el.textContent || '').trim())
        const pIdx = hasText ? paraCounter.current++ : -1
        const srcLine = hasText ? resolveHtmlBlockSourceLine(el) : undefined
        const diff = pIdx >= 0 ? getDiffDecoration(pIdx) : { cls: '', title: undefined }
        return (
          <h3
            key={key}
            data-raw-para-idx={pIdx >= 0 ? pIdx : undefined}
            data-para-idx={pIdx >= 0 ? pIdx + 1 : undefined}
            data-source-line={srcLine}
            title={diff.title}
            className={`text-base font-bold pt-2 text-slate-900 dark:text-zinc-100 ${diff.cls}`}
          >
            {children}
          </h3>
        )
      }
      case 'p': {
        const imgChild = el.querySelector('img')
        const hasText = Boolean((el.textContent || '').trim())
        const hasContent = Boolean(hasText || imgChild)
        const pIdx = hasContent ? paraCounter.current++ : -1
        const imgFname =
          !hasText && imgChild
            ? (imgChild.getAttribute('src') || '').split('/').pop() ?? null
            : null
        const srcLine = hasContent
          ? resolveHtmlBlockSourceLine(el, imgFname)
          : undefined
        const diff = pIdx >= 0 ? getDiffDecoration(pIdx) : { cls: '', title: undefined }
        return (
          <p
            key={key}
            data-raw-para-idx={pIdx >= 0 ? pIdx : undefined}
            data-para-idx={pIdx >= 0 ? pIdx + 1 : undefined}
            data-source-line={srcLine}
            title={diff.title}
            className={`my-2.5 leading-[1.9] ${diff.cls}`}
          >
            {children}
          </p>
        )
      }
      case 'blockquote': {
        const hasText = Boolean((el.textContent || '').trim())
        const pIdx = hasText ? paraCounter.current++ : -1
        const srcLine = hasText ? resolveHtmlBlockSourceLine(el) : undefined
        const diff = pIdx >= 0 ? getDiffDecoration(pIdx) : { cls: '', title: undefined }
        return (
          <blockquote
            key={key}
            data-raw-para-idx={pIdx >= 0 ? pIdx : undefined}
            data-para-idx={pIdx >= 0 ? pIdx + 1 : undefined}
            data-source-line={srcLine}
            title={diff.title}
            className={`my-3 pl-4 border-l-3 border-indigo-400/70 italic text-slate-700 dark:text-zinc-300 ${diff.cls}`}
          >
            {children}
          </blockquote>
        )
      }
      case 'figure': {
        const imgChild = el.querySelector('img')
        const imgFname = imgChild
          ? (imgChild.getAttribute('src') || '').split('/').pop() ?? null
          : null
        const srcLine = imgChild
          ? resolveHtmlBlockSourceLine(el, imgFname)
          : undefined
        return (
          <figure
            key={key}
            data-source-line={srcLine}
            className="my-4 flex flex-col items-center gap-1.5"
          >
            {children}
          </figure>
        )
      }
      case 'figcaption':
        return (
          <figcaption key={key} className="text-[11px] font-sans text-slate-400">
            {children}
          </figcaption>
        )
      case 'ruby':
        return (
          <ruby key={key} className="ruby-align">
            {children}
          </ruby>
        )
      case 'rb':
        return <span key={key}>{children}</span>
      case 'rt':
        return (
          <rt key={key} className="text-[0.58em] text-slate-500 dark:text-zinc-400 select-none">
            {children}
          </rt>
        )
      case 'rp':
        return <rp key={key}>{children}</rp>
      case 'strong':
      case 'b':
        return (
          <strong key={key} className="font-bold">
            {children}
          </strong>
        )
      case 'em':
      case 'i':
        return (
          <em key={key} className="italic">
            {children}
          </em>
        )
      case 'u':
        return <u key={key}>{children}</u>
      case 's':
      case 'del':
        return <s key={key}>{children}</s>
      case 'sub':
        return <sub key={key}>{children}</sub>
      case 'sup':
        return <sup key={key}>{children}</sup>
      case 'ul':
        return (
          <ul key={key} className="list-disc pl-6 my-2 space-y-1">
            {children}
          </ul>
        )
      case 'ol':
        return (
          <ol key={key} className="list-decimal pl-6 my-2 space-y-1">
            {children}
          </ol>
        )
      case 'li':
        return <li key={key}>{children}</li>
      case 'table':
        return (
          <div key={key} className="overflow-x-auto my-3">
            <table className="w-full border-collapse border border-slate-200 dark:border-zinc-700 text-sm">
              {children}
            </table>
          </div>
        )
      case 'thead':
        return <thead key={key}>{children}</thead>
      case 'tbody':
        return <tbody key={key}>{children}</tbody>
      case 'tr':
        return (
          <tr key={key} className="border-b border-slate-200 dark:border-zinc-700">
            {children}
          </tr>
        )
      case 'th':
        return (
          <th key={key} className="px-2.5 py-1.5 text-left font-semibold bg-slate-100 dark:bg-zinc-800">
            {children}
          </th>
        )
      case 'td':
        return (
          <td key={key} className="px-2.5 py-1.5 border-r border-slate-200 dark:border-zinc-700 last:border-r-0">
            {children}
          </td>
        )
      case 'pre':
        return (
          <pre key={key} className="p-3 rounded-lg bg-slate-100 dark:bg-zinc-900 font-mono text-xs overflow-x-auto my-2">
            {children}
          </pre>
        )
      case 'code':
        return (
          <code key={key} className="px-1 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 font-mono text-[0.88em]">
            {children}
          </code>
        )
      case 'div':
      case 'section':
      case 'article':
        return (
          <div key={key} className="my-1.5">
            {children}
          </div>
        )
      default:
        return <span key={key}>{children}</span>
    }
  }

  // Fallback: render Markdown / plain rawText as EPUB-style reader blocks with images + glossary + search
  const renderMarkdownFallback = () => {
    const lines = (rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    let pIdx = 0
    return lines.map((rawLine, idx) => {
      const line = rawLine.trim()
      if (!line) return null
      const sourceLine = idx + 1
      const curParaIdx = pIdx++
      const diff = getDiffDecoration(curParaIdx)
      const imgMatch = line.match(IMAGE_LINE_RE)
      if (imgMatch) {
        const alt = imgMatch[1] || 'Minh họa'
        const src = resolveDisplayMediaUrl(imgMatch[2], volumeId)
        return (
          <figure
            key={idx}
            data-raw-para-idx={curParaIdx}
            data-para-idx={curParaIdx + 1}
            data-source-line={sourceLine}
            title={diff.title}
            className={`my-4 flex flex-col items-center gap-1.5 ${diff.cls}`}
          >
            <button
              type="button"
              onClick={() => setZoomImg({ src, alt })}
              className="rounded-xl overflow-hidden border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xs cursor-zoom-in"
            >
              <img
                src={src}
                alt={alt}
                loading="lazy"
                className="max-h-[440px] w-auto object-contain block"
              />
            </button>
            <figcaption className="inline-flex items-center gap-1 text-[11px] font-sans text-slate-400">
              <ImageIcon className="w-3 h-3" />
              {alt}
            </figcaption>
          </figure>
        )
      }
      if (line === '---' || line === '***' || line === '___') {
        return (
          <hr
            key={idx}
            data-raw-para-idx={curParaIdx}
            data-para-idx={curParaIdx + 1}
            data-source-line={sourceLine}
            className="my-5 border-slate-300 dark:border-zinc-700"
          />
        )
      }
      const rendered = renderTextWithGlossaryAndSearch(
        line,
        compiled,
        searchRe,
        matchCounter,
        activeSearchIndex,
        onHoverTerm,
        onLeaveTerm,
        `fb-${idx}`,
      )
      return (
        <p
          key={idx}
          data-raw-para-idx={curParaIdx}
          data-para-idx={curParaIdx + 1}
          data-source-line={sourceLine}
          title={diff.title}
          className={`my-2.5 first:mt-0 leading-[1.75] ${diff.cls}`}
        >
          {rendered}
        </p>
      )
    })
  }

  return (
    <>
      <article
        style={{ fontSize: `${fontSize}px` }}
        className="p-6 app-reader-font leading-[1.75] text-slate-800 dark:text-zinc-200 select-text [&>*:first-child]:mt-0 [&>*:first-child]:pt-0"
      >
        {parsedDoc?.body?.firstElementChild
          ? Array.from(parsedDoc.body.firstElementChild.childNodes).map(
              (child, idx) => renderDomNode(child, `r-${idx}`, false),
            )
          : renderMarkdownFallback()}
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
