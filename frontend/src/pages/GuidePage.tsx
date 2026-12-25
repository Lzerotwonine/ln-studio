import {
  ArrowRight,
  BookMarked,
  BookOpen,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  FileStack,
  HelpCircle,
  Info,
  Keyboard,
  Languages,
  Layers,
  Lightbulb,
  ListTree,
  Search,
  Settings,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  CONTEXT_ARCHITECTURE_GUIDE,
  EDITOR_SHORTCUTS_GUIDE,
  GLOSSARY_OF_TERMS,
  LANGUAGE_STYLE_GUIDES,
  TAB_GUIDES,
  TRANSLATION_MODES_COMPARISON,
} from '../data/guides'
import type { NavSection } from '../types'

interface GuidePageProps {
  onNavigate: (section: NavSection) => void
}

const WORKFLOW_STEPS: Array<{
  step: string
  section: NavSection
  title: string
  icon: typeof BookOpen
  summary: string
}> = [
  {
    step: '01',
    section: 'dashboard',
    title: 'Quản lý truyện',
    icon: BookOpen,
    summary:
      'Tạo bộ truyện, chọn ngôn ngữ gốc, tổ chức từng tập và nhập tệp sách gốc.',
  },
  {
    step: '02',
    section: 'chapters',
    title: 'Kho chương',
    icon: FileStack,
    summary:
      'Kiểm tra danh sách chương, dán thêm chương mới, xem trước bản gốc, đổi tên, tách hoặc gộp chương.',
  },
  {
    step: '03',
    section: 'glossary',
    title: 'Thuật ngữ',
    icon: BookMarked,
    summary:
      'Đếm từ theo từng tập, dịch AI hàng loạt, nhập xuất bảng từ và duyệt chuẩn tên riêng.',
  },
  {
    step: '04',
    section: 'characters',
    title: 'Nhân vật và Xưng hô',
    icon: Users,
    summary:
      'Phân tích hội thoại từng chương, tổng hợp cả tập và khóa các cặp xưng hô hai chiều theo mốc tập.',
  },
  {
    step: '05',
    section: 'translate',
    title: 'Dịch thuật',
    icon: Languages,
    summary:
      'Chọn Prompt mẫu, chỉnh mức Temperature, dịch hàng loạt hoặc dịch lại từng chương và theo dõi qua Nhật ký AI.',
  },
  {
    step: '06',
    section: 'proofread',
    title: 'Hiệu đính và Xuất bản',
    icon: CheckCheck,
    summary:
      'Đối chiếu song song Bản gốc và Bản dịch, tra và thêm thuật ngữ nhanh, chuẩn hóa dấu ngoặc rồi xuất DOCX hoặc EPUB.',
  },
]

const DETAILED_TAB_ORDER: Array<{
  id: NavSection
  icon: typeof BookOpen
}> = [
  { id: 'dashboard', icon: BookOpen },
  { id: 'chapters', icon: FileStack },
  { id: 'glossary', icon: BookMarked },
  { id: 'characters', icon: Users },
  { id: 'translate', icon: Languages },
  { id: 'proofread', icon: CheckCheck },
  { id: 'settings', icon: Settings },
]

interface TocEntry {
  id: string
  label: string
  indent?: boolean
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim()
  if (!trimmed) return <>{text}</>
  const regex = new RegExp(`(${escapeRegex(trimmed)})`, 'gi')
  const parts = text.split(regex)
  if (parts.length <= 1) return <>{text}</>
  return (
    <>
      {parts.map((part, idx) =>
        part.toLowerCase() === trimmed.toLowerCase() ? (
          <mark
            key={idx}
            className="px-0.5 rounded bg-amber-200/90 dark:bg-amber-400/30 text-slate-900 dark:text-amber-100"
          >
            {part}
          </mark>
        ) : (
          <Fragment key={idx}>{part}</Fragment>
        ),
      )}
    </>
  )
}

export function GuidePage({ onNavigate }: GuidePageProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [activeTocId, setActiveTocId] = useState<string>('guide-workflow')
  const [mobileTocOpen, setMobileTocOpen] = useState(false)

  const qNorm = normalizeForMatch(searchQuery.trim())
  const matches = (...fields: string[]) => {
    if (!qNorm) return true
    return fields.some((f) => normalizeForMatch(f).includes(qNorm))
  }

  const filteredWorkflow = useMemo(
    () =>
      WORKFLOW_STEPS.filter((item) =>
        matches(item.title, item.summary, item.step),
      ),
    [qNorm],
  )

  const filteredModes = useMemo(
    () =>
      TRANSLATION_MODES_COMPARISON.filter((row) =>
        matches(
          row.mode,
          row.sourceRule,
          row.contextIncluded,
          row.bestFor,
          row.recommendedLang,
          row.tokenCost,
          'LN-VN-Translator thangdam97',
        ),
      ),
    [qNorm],
  )

  const filteredContextLayers = useMemo(
    () =>
      CONTEXT_ARCHITECTURE_GUIDE.filter((layer) =>
        matches(layer.title, layer.scope, layer.summary, ...layer.items),
      ),
    [qNorm],
  )

  const filteredLangStyles = useMemo(
    () =>
      LANGUAGE_STYLE_GUIDES.filter((item) =>
        matches(item.lang, item.recommendedMode, ...item.tips),
      ),
    [qNorm],
  )

  const filteredTabs = useMemo(
    () =>
      DETAILED_TAB_ORDER.filter(({ id }) => {
        const g = TAB_GUIDES[id]
        return matches(
          g.title,
          g.subtitle,
          ...g.steps.flatMap((s) => [s.title, s.desc]),
          ...g.details.flatMap((d) => [d.heading, ...d.points]),
          ...g.tips,
        )
      }),
    [qNorm],
  )

  const filteredShortcuts = useMemo(
    () =>
      EDITOR_SHORTCUTS_GUIDE.filter((s) =>
        matches(s.keys, s.scope, s.action),
      ),
    [qNorm],
  )

  const filteredTerms = useMemo(
    () =>
      GLOSSARY_OF_TERMS.filter((t) => matches(t.term, t.meaning, t.detail)),
    [qNorm],
  )

  const tocEntries = useMemo<TocEntry[]>(() => {
    const list: TocEntry[] = []
    if (filteredWorkflow.length > 0) {
      list.push({ id: 'guide-workflow', label: 'Quy trình 6 bước' })
    }
    if (filteredModes.length > 0) {
      list.push({ id: 'guide-modes', label: 'So sánh 3 chế độ dịch' })
    }
    if (filteredContextLayers.length > 0 || filteredLangStyles.length > 0) {
      list.push({
        id: 'guide-context',
        label: 'Ngữ cảnh và văn phong theo ngôn ngữ',
      })
    }
    if (filteredTabs.length > 0) {
      list.push({ id: 'guide-tabs', label: 'Chi tiết từng màn hình' })
      for (const item of filteredTabs) {
        list.push({
          id: `guide-tab-${item.id}`,
          label: TAB_GUIDES[item.id].title,
          indent: true,
        })
      }
    }
    if (filteredShortcuts.length > 0) {
      list.push({
        id: 'guide-shortcuts',
        label: 'Phím tắt',
      })
    }
    if (filteredTerms.length > 0) {
      list.push({
        id: 'guide-glossary',
        label: 'Giải thích thuật ngữ',
      })
    }
    return list
  }, [
    filteredWorkflow.length,
    filteredModes.length,
    filteredContextLayers.length,
    filteredLangStyles.length,
    filteredTabs,
    filteredShortcuts.length,
    filteredTerms.length,
  ])

  // Scroll-spy for Dynamic TOC
  useEffect(() => {
    if (tocEntries.length === 0) return
    const ids = tocEntries.map((e) => e.id)
    const elements = ids
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => Boolean(el))
    if (elements.length === 0) return

    const scrollRoot = elements[0].closest('main')
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort(
            (a, b) => a.boundingClientRect.top - b.boundingClientRect.top,
          )
        if (visible.length > 0 && visible[0].target.id) {
          setActiveTocId(visible[0].target.id)
        }
      },
      {
        root: scrollRoot ?? null,
        rootMargin: '-12% 0px -70% 0px',
        threshold: 0.05,
      },
    )

    elements.forEach((el) => observer.observe(el))
    return () => observer.disconnect()
  }, [tocEntries])

  const scrollToAnchor = (id: string) => {
    const el = document.getElementById(id)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setActiveTocId(id)
    setMobileTocOpen(false)
  }

  const totalResultCount =
    filteredWorkflow.length +
    filteredModes.length +
    filteredContextLayers.length +
    filteredLangStyles.length +
    filteredTabs.length +
    filteredShortcuts.length +
    filteredTerms.length

  return (
    <div className="max-w-7xl mx-auto p-4 sm:p-6">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Main Guide Content Column */}
        <div className="xl:col-span-9 space-y-8 min-w-0">
          {/* Header & Live Search */}
          <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 shadow-xs space-y-4">
            <div className="space-y-1.5">
              <div className="text-xs font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                Cẩm nang sử dụng LN-Studio
              </div>
              <h2 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-zinc-100">
                Hướng dẫn sử dụng đầy đủ
              </h2>
              <p className="text-sm text-slate-500 dark:text-zinc-400 leading-relaxed">
                Quy trình dịch truyện 6 bước, bảng so sánh 3 chế độ dịch, cơ chế
                giữ ngữ cảnh và hướng dẫn chi tiết từng màn hình.
              </p>
            </div>

            {/* Live Search Bar */}
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Tìm kiếm trong hướng dẫn"
                placeholder="Tìm kiếm hướng dẫn..."
                className="w-full pl-10 pr-24 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
              />
              {searchQuery && (
                <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                  <span className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                    {totalResultCount} mục
                  </span>
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Xóa từ khóa tìm kiếm"
                    className="p-1 rounded-md text-slate-400 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            {/* Mobile/Tablet Collapsible Quick TOC */}
            {tocEntries.length > 0 && (
              <div className="xl:hidden pt-1">
                <button
                  type="button"
                  onClick={() => setMobileTocOpen((o) => !o)}
                  className="w-full flex items-center justify-between px-3.5 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs font-semibold text-slate-700 dark:text-zinc-200 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    <ListTree className="w-4 h-4 text-indigo-500" />
                    Mục lục nhanh ({tocEntries.length} mục)
                  </span>
                  {mobileTocOpen ? (
                    <ChevronDown className="w-4 h-4" />
                  ) : (
                    <ChevronRight className="w-4 h-4" />
                  )}
                </button>
                {mobileTocOpen && (
                  <div className="mt-2 p-2 rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-wrap gap-1.5">
                    {tocEntries.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => scrollToAnchor(item.id)}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                          activeTocId === item.id
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {totalResultCount === 0 && (
            <div className="rounded-2xl border border-dashed border-slate-300 dark:border-zinc-700 bg-white/70 dark:bg-zinc-900/50 p-10 text-center space-y-2">
              <p className="text-sm font-semibold text-slate-700 dark:text-zinc-200">
                Không tìm thấy mục hướng dẫn nào khớp &ldquo;{searchQuery}&rdquo;
              </p>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                Xóa bộ lọc để xem toàn bộ hướng dẫn
              </button>
            </div>
          )}

          {/* SECTION 1: 6-STEP WORKFLOW */}
          {filteredWorkflow.length > 0 && (
            <section id="guide-workflow" className="scroll-mt-6 space-y-3">
              <div className="flex items-center gap-2">
                <Compass className="w-5 h-5 text-indigo-500" />
                <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                  Quy trình dịch truyện 6 bước
                </h3>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {filteredWorkflow.map((item) => {
                  const Icon = item.icon
                  return (
                    <div
                      key={item.step}
                      className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs flex flex-col justify-between gap-3"
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                          <Icon className="w-5 h-5" />
                        </div>
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                              BƯỚC {item.step}
                            </span>
                            <h4 className="font-bold text-sm text-slate-900 dark:text-zinc-100 truncate">
                              <HighlightText
                                text={item.title}
                                query={searchQuery}
                              />
                            </h4>
                          </div>
                          <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                            <HighlightText
                              text={item.summary}
                              query={searchQuery}
                            />
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-1 border-t border-slate-100 dark:border-zinc-800">
                        <button
                          type="button"
                          onClick={() =>
                            scrollToAnchor(`guide-tab-${item.section}`)
                          }
                          className="text-[11px] font-medium text-slate-500 dark:text-zinc-400 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                        >
                          Xem chi tiết ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => onNavigate(item.section)}
                          className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                        >
                          Mở mục này
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* SECTION 2: 3-MODE COMPARISON TABLE & ATTRIBUTION */}
          {filteredModes.length > 0 && (
            <section
              id="guide-modes"
              className="scroll-mt-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 shadow-xs space-y-4"
            >
              <div className="flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-indigo-500" />
                <div>
                  <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                    Bảng so sánh 3 chế độ dịch
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    Chọn đúng chế độ ngay từ đầu giúp bản dịch vừa đúng văn
                    phong thể loại vừa tiết kiệm hạn mức API.
                  </p>
                </div>
              </div>

              {/* Mobile (<768px) Vertical Cards for 3 Translation Modes */}
              <div
                data-guide-modes-cards="1"
                className="md:hidden space-y-2.5"
              >
                {filteredModes.map((row) => (
                  <div
                    key={row.mode}
                    className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-950/60 p-3.5 space-y-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sm text-slate-900 dark:text-zinc-100">
                        <HighlightText text={row.mode} query={searchQuery} />
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[11px] font-medium whitespace-nowrap">
                        <HighlightText text={row.tokenCost} query={searchQuery} />
                      </span>
                    </div>
                    <div className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">
                      Khuyên dùng:{' '}
                      <HighlightText
                        text={row.recommendedLang}
                        query={searchQuery}
                      />
                    </div>
                    <div className="space-y-1 text-slate-600 dark:text-zinc-300 leading-relaxed">
                      <div>
                        <span className="font-semibold text-slate-800 dark:text-zinc-200">
                          Quy tắc:{' '}
                        </span>
                        <HighlightText text={row.sourceRule} query={searchQuery} />
                      </div>
                      <div>
                        <span className="font-semibold text-slate-800 dark:text-zinc-200">
                          Ngữ cảnh:{' '}
                        </span>
                        <HighlightText
                          text={row.contextIncluded}
                          query={searchQuery}
                        />
                      </div>
                      <div>
                        <span className="font-semibold text-slate-800 dark:text-zinc-200">
                          Phù hợp:{' '}
                        </span>
                        <HighlightText text={row.bestFor} query={searchQuery} />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop / Tablet (>=768px) Comparison Table */}
              <div className="hidden md:block overflow-x-auto rounded-xl border border-slate-200 dark:border-zinc-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-zinc-950/70 text-[11px] uppercase text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                    <tr>
                      <th className="px-3.5 py-2.5 font-semibold">Chế độ</th>
                      <th className="px-3.5 py-2.5 font-semibold">
                        Nguồn quy tắc / Prompt
                      </th>
                      <th className="px-3.5 py-2.5 font-semibold">
                        Ngữ cảnh gửi kèm
                      </th>
                      <th className="px-3.5 py-2.5 font-semibold">
                        Khuyên dùng cho
                      </th>
                      <th className="px-3.5 py-2.5 font-semibold">
                        Mức token
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                    {filteredModes.map((row) => (
                      <tr
                        key={row.mode}
                        className="align-top bg-white dark:bg-zinc-900"
                      >
                        <td className="px-3.5 py-3 font-bold text-slate-900 dark:text-zinc-100 whitespace-nowrap">
                          <HighlightText text={row.mode} query={searchQuery} />
                        </td>
                        <td className="px-3.5 py-3 text-slate-600 dark:text-zinc-300 leading-relaxed">
                          <HighlightText
                            text={row.sourceRule}
                            query={searchQuery}
                          />
                        </td>
                        <td className="px-3.5 py-3 text-slate-600 dark:text-zinc-400 leading-relaxed">
                          <HighlightText
                            text={row.contextIncluded}
                            query={searchQuery}
                          />
                        </td>
                        <td className="px-3.5 py-3 text-slate-700 dark:text-zinc-200 leading-relaxed">
                          <div className="font-semibold text-indigo-700 dark:text-indigo-300 mb-0.5">
                            <HighlightText
                              text={row.recommendedLang}
                              query={searchQuery}
                            />
                          </div>
                          <HighlightText
                            text={row.bestFor}
                            query={searchQuery}
                          />
                        </td>
                        <td className="px-3.5 py-3 text-slate-600 dark:text-zinc-400 whitespace-nowrap">
                          <HighlightText
                            text={row.tokenCost}
                            query={searchQuery}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="rounded-xl border border-indigo-200/70 dark:border-indigo-500/25 bg-indigo-50/50 dark:bg-indigo-500/10 px-4 py-3 text-xs text-indigo-900 dark:text-indigo-200 leading-relaxed">
                <strong>Ghi công nguồn quy tắc:</strong> Chế độ “Chuẩn xuất bản”
                tích hợp bộ quy tắc bản địa hóa Light Novel từ hệ thống{' '}
                <strong>LN-VN-Translator của thangdam97</strong>. Với truyện
                Tiếng Trung, Tiếng Hàn hoặc Tiếng Anh, nên chọn chế độ “Tùy chọn
                linh hoạt” để kết hợp Kho thuật ngữ và Xưng hô cùng văn phong
                đúng thể loại.
              </div>
            </section>
          )}

          {/* SECTION 3: VOLUME VS CHAPTER CONTEXT & MULTI-LANGUAGE STYLE */}
          {(filteredContextLayers.length > 0 ||
            filteredLangStyles.length > 0) && (
            <section id="guide-context" className="scroll-mt-6 space-y-4">
              <div className="flex items-center gap-2">
                <Layers className="w-5 h-5 text-indigo-500" />
                <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                  Ngữ cảnh và văn phong theo ngôn ngữ
                </h3>
              </div>

              {filteredContextLayers.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {filteredContextLayers.map((layer) => (
                    <div
                      key={layer.title}
                      className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 shadow-xs space-y-2.5"
                    >
                      <div>
                        <h4 className="font-bold text-sm text-slate-900 dark:text-zinc-100">
                          <HighlightText
                            text={layer.title}
                            query={searchQuery}
                          />
                        </h4>
                        <div className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 mt-0.5">
                          <HighlightText
                            text={layer.scope}
                            query={searchQuery}
                          />
                        </div>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                        <HighlightText
                          text={layer.summary}
                          query={searchQuery}
                        />
                      </p>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-600 dark:text-zinc-300 leading-relaxed">
                        {layer.items.map((pt, idx) => (
                          <li key={idx}>
                            <HighlightText text={pt} query={searchQuery} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}

              {filteredLangStyles.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {filteredLangStyles.map((item) => (
                    <div
                      key={item.lang}
                      className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs space-y-2.5"
                    >
                      <div className="space-y-1">
                        <div className="font-bold text-sm text-slate-900 dark:text-zinc-100">
                          <HighlightText
                            text={item.lang}
                            query={searchQuery}
                          />
                        </div>
                        <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                          Khuyên dùng:{' '}
                          <HighlightText
                            text={item.recommendedMode}
                            query={searchQuery}
                          />
                        </div>
                      </div>
                      <ul className="list-disc pl-4 space-y-1.5 text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                        {item.tips.map((tip, idx) => (
                          <li key={idx}>
                            <HighlightText text={tip} query={searchQuery} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* SECTION 4: DETAILED PER-TAB GUIDES */}
          {filteredTabs.length > 0 && (
            <section id="guide-tabs" className="scroll-mt-6 space-y-4">
              <div className="flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-indigo-500" />
                <div>
                  <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                    Hướng dẫn chi tiết từng màn hình
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    Các bước thao tác nhanh và giải thích chi tiết từng tùy chọn
                    trên mỗi màn hình làm việc.
                  </p>
                </div>
              </div>

              <div className="space-y-4">
                {filteredTabs.map(({ id, icon: Icon }) => {
                  const g = TAB_GUIDES[id]
                  return (
                    <article
                      key={id}
                      id={`guide-tab-${id}`}
                      className="scroll-mt-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 shadow-xs space-y-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 dark:border-zinc-800 pb-3.5">
                        <div className="flex items-start gap-3">
                          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                            <Icon className="w-5 h-5" />
                          </div>
                          <div>
                            <h4 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                              <HighlightText
                                text={g.title}
                                query={searchQuery}
                              />
                            </h4>
                            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                              <HighlightText
                                text={g.subtitle}
                                query={searchQuery}
                              />
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => onNavigate(id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-200 dark:border-zinc-700 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 hover:text-indigo-700 dark:hover:text-indigo-300 cursor-pointer"
                        >
                          Mở {g.title}
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                        {/* Quick Steps */}
                        <div className="lg:col-span-5 space-y-2.5">
                          <div className="text-[11px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                            Thao tác nhanh
                          </div>
                          {g.steps.map((step, i) => (
                            <div
                              key={i}
                              className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3 space-y-1"
                            >
                              <div className="flex items-center gap-1.5 font-semibold text-xs text-slate-900 dark:text-zinc-100">
                                <CheckCircle2 className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                                <HighlightText
                                  text={step.title}
                                  query={searchQuery}
                                />
                              </div>
                              <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed pl-5">
                                <HighlightText
                                  text={step.desc}
                                  query={searchQuery}
                                />
                              </p>
                            </div>
                          ))}
                        </div>

                        {/* Detailed Explanation */}
                        <div className="lg:col-span-7 space-y-2.5">
                          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                            Chi tiết tính năng
                          </div>
                          {g.details.map((block, bIdx) => (
                            <div
                              key={bIdx}
                              className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900/80 p-3.5 space-y-1.5"
                            >
                              <div className="flex items-center gap-1.5 font-semibold text-xs text-slate-900 dark:text-zinc-100">
                                <Info className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                                <HighlightText
                                  text={block.heading}
                                  query={searchQuery}
                                />
                              </div>
                              <ul className="list-disc pl-5 space-y-1.5 text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                                {block.points.map((pt, pIdx) => (
                                  <li key={pIdx}>
                                    <HighlightText
                                      text={pt}
                                      query={searchQuery}
                                    />
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ))}

                          {g.tips.length > 0 && (
                            <div className="rounded-xl border border-amber-200/70 dark:border-amber-500/25 bg-amber-50/50 dark:bg-amber-500/10 p-3 space-y-1">
                              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                                <Lightbulb className="w-3.5 h-3.5" />
                                Lưu ý nhanh
                              </div>
                              <ul className="list-disc pl-4 space-y-0.5 text-xs text-amber-900/90 dark:text-amber-200/90">
                                {g.tips.map((tip, tIdx) => (
                                  <li key={tIdx}>
                                    <HighlightText
                                      text={tip}
                                      query={searchQuery}
                                    />
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          )}

          {/* SECTION 5: EDITOR & PROOFREAD SHORTCUTS */}
          {filteredShortcuts.length > 0 && (
            <section
              id="guide-shortcuts"
              className="scroll-mt-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 space-y-4 shadow-xs"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                  <Keyboard className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                    Phím tắt
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    Bảng tra cứu toàn bộ phím tắt sử dụng trong ứng dụng.
                  </p>
                </div>
              </div>

              {/* Mobile (<768px) Vertical Cards for Shortcuts */}
              <div
                data-guide-shortcuts-cards="1"
                className="md:hidden space-y-2"
              >
                {filteredShortcuts.map((sc) => (
                  <div
                    key={sc.keys}
                    className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-950/60 p-3 space-y-1 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-500/15">
                        <HighlightText text={sc.keys} query={searchQuery} />
                      </span>
                      <span className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
                        <HighlightText text={sc.scope} query={searchQuery} />
                      </span>
                    </div>
                    <p className="text-slate-700 dark:text-zinc-200 leading-relaxed">
                      <HighlightText text={sc.action} query={searchQuery} />
                    </p>
                  </div>
                ))}
              </div>

              {/* Desktop / Tablet (>=768px) Shortcuts Table */}
              <div className="hidden md:block overflow-x-auto rounded-xl border border-slate-200 dark:border-zinc-800">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-zinc-950/70 text-[11px] uppercase text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                    <tr>
                      <th className="px-3.5 py-2.5 font-semibold">Phím tắt</th>
                      <th className="px-3.5 py-2.5 font-semibold">Màn hình</th>
                      <th className="px-3.5 py-2.5 font-semibold">Chức năng</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                    {filteredShortcuts.map((sc) => (
                      <tr key={sc.keys} className="bg-white dark:bg-zinc-900">
                        <td className="px-3.5 py-2.5 font-mono font-semibold text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                          <HighlightText text={sc.keys} query={searchQuery} />
                        </td>
                        <td className="px-3.5 py-2.5 text-slate-600 dark:text-zinc-400 whitespace-nowrap">
                          <HighlightText text={sc.scope} query={searchQuery} />
                        </td>
                        <td className="px-3.5 py-2.5 text-slate-700 dark:text-zinc-200 leading-relaxed">
                          <HighlightText text={sc.action} query={searchQuery} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* SECTION 6: GLOSSARY OF TERMS */}
          {filteredTerms.length > 0 && (
            <section
              id="guide-glossary"
              className="scroll-mt-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 space-y-4 shadow-xs"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                  <HelpCircle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
                    Giải thích thuật ngữ
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    Tra cứu nhanh các khái niệm và tên tệp thường gặp khi sử dụng
                    LN-Studio.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {filteredTerms.map((entry) => (
                  <div
                    key={entry.term}
                    className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-4 space-y-1"
                  >
                    <div className="font-semibold text-sm text-slate-900 dark:text-zinc-100">
                      <HighlightText text={entry.term} query={searchQuery} />
                    </div>
                    <div className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
                      <HighlightText text={entry.meaning} query={searchQuery} />
                    </div>
                    <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                      <HighlightText text={entry.detail} query={searchQuery} />
                    </p>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        {/* Sticky Dynamic TOC (Desktop >= 1280px) */}
        {tocEntries.length > 0 && (
          <aside className="hidden xl:block xl:col-span-3 sticky top-6">
            <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs space-y-3">
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                <ListTree className="w-4 h-4 text-indigo-500" />
                Mục lục hướng dẫn
              </div>
              <nav className="space-y-0.5" aria-label="Mục lục trang hướng dẫn">
                {tocEntries.map((item) => {
                  const active = activeTocId === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => scrollToAnchor(item.id)}
                      className={`w-full text-left py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                        item.indent ? 'pl-5 pr-2.5' : 'px-2.5'
                      } ${
                        active
                          ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-semibold'
                          : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800/70 hover:text-slate-900 dark:hover:text-zinc-100'
                      }`}
                    >
                      {item.label}
                    </button>
                  )
                })}
              </nav>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
