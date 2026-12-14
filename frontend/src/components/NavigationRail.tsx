import {
  BookMarked,
  BookOpen,
  CheckCheck,
  FileStack,
  HelpCircle,
  Languages,
  PanelLeftOpen,
  Settings,
  Users,
} from 'lucide-react'
import type { NavSection } from '../types'

interface NavigationRailProps {
  activeSection: NavSection
  onSelectSection: (section: NavSection) => void
  onOpenDrawer: () => void
  expandLabel?: string
  compactVertical?: boolean
}

const RAIL_PRIMARY_ITEMS: Array<{
  id: NavSection
  label: string
  icon: typeof BookOpen
}> = [
  { id: 'dashboard', label: 'Quản lý truyện', icon: BookOpen },
  { id: 'chapters', label: 'Kho chương', icon: FileStack },
  { id: 'glossary', label: 'Thuật ngữ', icon: BookMarked },
  { id: 'characters', label: 'Nhân vật & Xưng hô', icon: Users },
  { id: 'translate', label: 'Dịch thuật', icon: Languages },
  { id: 'proofread', label: 'Hiệu đính', icon: CheckCheck },
]

const RAIL_BOTTOM_ITEMS: Array<{
  id: NavSection
  label: string
  icon: typeof HelpCircle
}> = [
  { id: 'guide', label: 'Hướng dẫn', icon: HelpCircle },
  { id: 'settings', label: 'Cài đặt', icon: Settings },
]

export function NavigationRail({
  activeSection,
  onSelectSection,
  onOpenDrawer,
  expandLabel = 'Mở thanh bên chọn Truyện, Tập & Model',
  compactVertical = false,
}: NavigationRailProps) {
  return (
    <aside
      data-md3-nav-rail="1"
      aria-label="Thanh điều hướng nhanh"
      className="w-14 shrink-0 h-full border-r border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/95 flex flex-col items-center justify-between py-2 select-none z-20"
    >
      {/* Top: Expand / Series Drawer button + Primary icons */}
      <div className="flex flex-col items-center gap-1 min-h-0 flex-1 overflow-y-auto no-scrollbar w-full px-1.5">
        <button
          type="button"
          onClick={onOpenDrawer}
          title={expandLabel}
          aria-label={expandLabel}
          className={`!min-h-0 flex items-center justify-center rounded-xl text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 transition-colors cursor-pointer shrink-0 ${
            compactVertical ? 'w-9 h-8 mb-0.5' : 'w-10 h-10 mb-1.5'
          }`}
        >
          <PanelLeftOpen className="w-5 h-5" />
        </button>

        {RAIL_PRIMARY_ITEMS.map((item) => {
          const Icon = item.icon
          const active = activeSection === item.id
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection(item.id)}
              title={item.label}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              className={`!min-h-0 flex items-center justify-center rounded-xl transition-colors cursor-pointer shrink-0 ${
                compactVertical ? 'w-9 h-8' : 'w-10 h-10'
              } ${
                active
                  ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300 shadow-xs'
                  : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800 hover:text-slate-900 dark:hover:text-zinc-100'
              }`}
            >
              <Icon className="w-[18px] h-[18px]" />
            </button>
          )
        })}
      </div>

      {/* Bottom: Guide & Settings */}
      <div className="flex flex-col items-center gap-1 pt-1.5 border-t border-slate-200/80 dark:border-zinc-800 w-full px-1.5 shrink-0">
        {RAIL_BOTTOM_ITEMS.map((item) => {
          const Icon = item.icon
          const active = activeSection === item.id
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection(item.id)}
              title={item.label}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              className={`!min-h-0 flex items-center justify-center rounded-xl transition-colors cursor-pointer shrink-0 ${
                compactVertical ? 'w-9 h-8' : 'w-10 h-10'
              } ${
                active
                  ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300'
                  : 'text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800 hover:text-slate-900 dark:hover:text-zinc-100'
              }`}
            >
              <Icon className="w-[18px] h-[18px]" />
            </button>
          )
        })}
      </div>
    </aside>
  )
}
