import {
  BookMarked,
  BookOpen,
  CheckCheck,
  FileStack,
  HelpCircle,
  Languages,
  Layers,
  PanelLeftClose,
  Settings,
  Users,
  X,
} from 'lucide-react'
import type { NavSection, Series, TaskModelKey, ThinkingLevel, Volume } from '../types'
import { formatVolumeLabel, LANG_META, MODE_META } from '../types'
import { NavigationRail } from './NavigationRail'
import { TaskModelSelector } from './TaskModelSelector'

interface SidebarProps {
  activeSection: NavSection
  onSelectSection: (section: NavSection) => void
  mobileOpen: boolean
  onCloseMobile: () => void
  showPersistent: boolean
  collapsed: boolean
  onToggleCollapse: () => void
  seriesList: Series[]
  volumes: Volume[]
  selectedSeries: Series | null
  selectedVolume: Volume | null
  onSelectSeries: (series: Series | null) => void
  onSelectVolume: (volume: Volume | null) => void
  modelOverrides: Partial<Record<TaskModelKey, string>>
  onChangeModelOverride: (taskKey: TaskModelKey, modelId: string) => void
  thinkingOverrides?: Partial<Record<TaskModelKey, ThinkingLevel | ''>>
  onChangeThinkingOverride?: (taskKey: TaskModelKey, level: ThinkingLevel | '') => void
}

const PRIMARY_NAV_ITEMS: Array<{
  id: NavSection
  label: string
  icon: typeof BookOpen
}> = [
  { id: 'dashboard', label: 'Quản lý truyện', icon: BookOpen },
  { id: 'chapters', label: 'Kho chương', icon: FileStack },
  { id: 'glossary', label: 'Thuật ngữ', icon: BookMarked },
  { id: 'characters', label: 'Nhân vật và Xưng hô', icon: Users },
  { id: 'translate', label: 'Dịch thuật', icon: Languages },
  { id: 'proofread', label: 'Hiệu đính', icon: CheckCheck },
]

const BOTTOM_NAV_ITEMS: Array<{
  id: NavSection
  label: string
  icon: typeof HelpCircle
}> = [
  { id: 'guide', label: 'Hướng dẫn', icon: HelpCircle },
  { id: 'settings', label: 'Cài đặt', icon: Settings },
]

const SECTION_AI_TASK_KEY: Partial<Record<NavSection, TaskModelKey>> = {
  glossary: 'glossary_translate',
  characters: 'continuity_map',
  translate: 'translate_main',
  proofread: 'proofread_retranslate',
}

export function Sidebar({
  activeSection,
  onSelectSection,
  mobileOpen,
  onCloseMobile,
  showPersistent,
  collapsed,
  onToggleCollapse,
  seriesList,
  volumes,
  selectedSeries,
  selectedVolume,
  onSelectSeries,
  onSelectVolume,
  modelOverrides,
  onChangeModelOverride,
  thinkingOverrides,
  onChangeThinkingOverride,
}: SidebarProps) {
  const handleSelect = (id: NavSection) => {
    onSelectSection(id)
    onCloseMobile()
  }

  const activeTaskKey = SECTION_AI_TASK_KEY[activeSection] ?? null

  const renderNavButton = (item: {
    id: NavSection
    label: string
    icon: typeof BookOpen
  }) => {
    const Icon = item.icon
    const active = activeSection === item.id
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => handleSelect(item.id)}
        className={`w-full flex items-center gap-3 px-3.5 py-2 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
          active
            ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 font-semibold'
            : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-zinc-400 dark:hover:bg-zinc-800/80 dark:hover:text-zinc-100'
        }`}
      >
        <Icon
          className={`w-4 h-4 shrink-0 ${
            active
              ? 'text-indigo-600 dark:text-indigo-400'
              : 'text-slate-400 dark:text-zinc-500'
          }`}
        />
        <span className="truncate">{item.label}</span>
      </button>
    )
  }

  const content = (
    <aside
      data-app-sidebar="1"
      className="w-64 shrink-0 h-full border-r border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/95 flex flex-col justify-between overflow-hidden select-none"
    >
      <div className="min-h-0 flex-1 flex flex-col overflow-hidden">
        {/* Brand (click to return to Quản lý truyện) */}
        <div className="h-14 shrink-0 px-4 flex items-center justify-between gap-2 border-b border-slate-200 dark:border-zinc-800">
          <button
            type="button"
            data-sidebar-brand-home="1"
            onClick={() => handleSelect('dashboard')}
            title="Về trang Quản lý truyện"
            className="!min-h-0 flex items-center gap-2.5 min-w-0 text-left rounded-xl py-1 pr-2 hover:opacity-90 transition-opacity cursor-pointer"
          >
            <div className="w-8 h-8 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-bold text-xs shadow-xs shrink-0">
              LN
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-bold text-slate-900 dark:text-zinc-100 leading-tight truncate">
                LN-Studio
              </h1>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                Không gian dịch truyện
              </p>
            </div>
          </button>

          <div className="flex items-center gap-1 shrink-0">
            {showPersistent && !mobileOpen && (
              <button
                type="button"
                onClick={onToggleCollapse}
                title="Thu gọn thanh bên thành thanh biểu tượng"
                aria-label="Thu gọn thanh bên"
                className="!min-h-0 p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer shrink-0"
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Đóng thanh điều hướng"
              className={`${showPersistent && !mobileOpen ? 'hidden' : 'inline-flex'} !min-h-0 p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer shrink-0`}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Series & Volume Context Switcher + Language/Mode badges (above Quản lý truyện) */}
        <div
          data-sidebar-context="1"
          className="shrink-0 px-3 py-3 border-b border-slate-200/80 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-950/40 space-y-2"
        >
          {/* Series Select */}
          <div
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 min-w-0"
            title={selectedSeries?.title || 'Chưa có truyện'}
          >
            <BookOpen className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            <select
              id="global-series-select"
              aria-label="Truyện đang làm việc"
              value={selectedSeries?.id ?? ''}
              onChange={(e) => {
                const found = seriesList.find(
                  (s) => s.id === Number(e.target.value),
                )
                onSelectSeries(found ?? null)
              }}
              disabled={seriesList.length === 0}
              className="flex-1 min-w-0 w-full !min-h-0 bg-transparent text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate focus:outline-none cursor-pointer"
            >
              {seriesList.length === 0 ? (
                <option value="">Chưa có truyện</option>
              ) : (
                seriesList.map((s) => (
                  <option
                    key={s.id}
                    value={s.id}
                    className="bg-white dark:bg-zinc-900"
                  >
                    {s.title}
                  </option>
                ))
              )}
            </select>
          </div>

          {/* Volume Select */}
          <div
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 min-w-0"
            title={
              selectedVolume
                ? `#${selectedVolume.volume_number} · ${formatVolumeLabel(selectedVolume)}`
                : 'Chưa có tập'
            }
          >
            <Layers className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <select
              id="global-volume-select"
              aria-label="Tập đang làm việc"
              value={selectedVolume?.id ?? ''}
              onChange={(e) => {
                const found = volumes.find(
                  (v) => v.id === Number(e.target.value),
                )
                onSelectVolume(found ?? null)
              }}
              disabled={volumes.length === 0}
              className="flex-1 min-w-0 w-full !min-h-0 bg-transparent text-xs font-medium text-slate-800 dark:text-zinc-200 truncate focus:outline-none cursor-pointer"
            >
              {volumes.length === 0 ? (
                <option value="">Chưa có tập</option>
              ) : (
                volumes.map((v) => (
                  <option
                    key={v.id}
                    value={v.id}
                    className="bg-white dark:bg-zinc-900"
                  >
                    #{v.volume_number} · {formatVolumeLabel(v)}
                  </option>
                ))
              )}
            </select>
          </div>

          {/* Compact Language + Translation Mode badges */}
          {selectedSeries && (
            <div className="flex items-center gap-1.5 min-w-0 pt-0.5">
              <span
                className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold shrink-0 ${LANG_META[selectedSeries.source_lang].badgeClass}`}
                title={`Ngôn ngữ gốc: ${LANG_META[selectedSeries.source_lang].label}`}
              >
                {LANG_META[selectedSeries.source_lang].label}
              </span>
              <span
                className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold truncate min-w-0 ${MODE_META[selectedSeries.translation_mode].badgeClass}`}
                title={`Chế độ dịch: ${MODE_META[selectedSeries.translation_mode].label}`}
              >
                {MODE_META[selectedSeries.translation_mode].label}
              </span>
            </div>
          )}
        </div>

        {/* Top Working Group: 6 items */}
        <nav
          className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-1"
          aria-label="Điều hướng chính"
        >
          {PRIMARY_NAV_ITEMS.map(renderNavButton)}
        </nav>
      </div>

      {/* Bottom Pinned Group: Quick Model Selector (AI tabs only) -> Hướng dẫn -> Cài đặt */}
      <div className="shrink-0 px-3 py-3 border-t border-slate-200 dark:border-zinc-800 space-y-1.5">
        {activeTaskKey && (
          <div data-sidebar-model-selector="1" className="pb-1">
            <TaskModelSelector
              taskKey={activeTaskKey}
              variant="sidebar"
              value={modelOverrides[activeTaskKey] ?? ''}
              onChange={(val) => onChangeModelOverride(activeTaskKey, val)}
              thinkingLevel={thinkingOverrides?.[activeTaskKey] ?? ''}
              onChangeThinkingLevel={
                onChangeThinkingOverride
                  ? (lvl) => onChangeThinkingOverride(activeTaskKey, lvl)
                  : undefined
              }
            />
          </div>
        )}
        <nav className="space-y-1" aria-label="Hỗ trợ và cài đặt">
          {BOTTOM_NAV_ITEMS.map(renderNavButton)}
        </nav>
      </div>
    </aside>
  )

  return (
    <>
      {/* Expanded / Desktop persistent sidebar (collapsible to icon rail!) */}
      {showPersistent && (
        <div className="flex h-full shrink-0">
          {collapsed ? (
            <NavigationRail
              activeSection={activeSection}
              onSelectSection={onSelectSection}
              onOpenDrawer={onToggleCollapse}
              expandLabel="Mở rộng thanh bên đầy đủ"
            />
          ) : (
            content
          )}
        </div>
      )}

      {/* Slide-over Drawer for Compact Portrait, Mobile Landscape & Medium (Foldable/iPad Mini) */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex">
          <div
            onClick={onCloseMobile}
            aria-hidden="true"
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-xs"
          />
          <div className="relative z-10 h-full shadow-2xl">{content}</div>
        </div>
      )}
    </>
  )
}
