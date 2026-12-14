import {
  BookMarked,
  BookOpen,
  CheckCheck,
  FileStack,
  HelpCircle,
  Languages,
  MoreHorizontal,
  Search,
  Settings,
  Terminal,
  Users,
  X,
} from 'lucide-react'
import { useState } from 'react'
import type { NavSection } from '../types'

interface MobileBottomNavProps {
  visible: boolean
  activeSection: NavSection
  onSelectSection: (section: NavSection) => void
  onOpenSearch: () => void
  onOpenAiLog: () => void
  hasActiveVolume: boolean
  runningJobsCount: number
}

const PRIMARY_ITEMS: Array<{
  id: NavSection
  label: string
  icon: typeof BookOpen
}> = [
  { id: 'dashboard', label: 'Truyện', icon: BookOpen },
  { id: 'glossary', label: 'Thuật ngữ', icon: BookMarked },
  { id: 'translate', label: 'Dịch', icon: Languages },
  { id: 'proofread', label: 'Hiệu đính', icon: CheckCheck },
]

const MORE_SECTIONS: Array<{
  id: NavSection
  label: string
  desc: string
  icon: typeof BookOpen
}> = [
  {
    id: 'chapters',
    label: 'Kho chương',
    desc: 'Xem, thêm, tách hoặc gộp chương',
    icon: FileStack,
  },
  {
    id: 'characters',
    label: 'Nhân vật & Xưng hô',
    desc: 'Phân tích chương và duyệt xưng hô',
    icon: Users,
  },
  {
    id: 'settings',
    label: 'Cài đặt',
    desc: 'Nguồn AI, giao diện, điện thoại LAN',
    icon: Settings,
  },
  {
    id: 'guide',
    label: 'Hướng dẫn',
    desc: 'Tài liệu quy trình và phím tắt',
    icon: HelpCircle,
  },
]

export function MobileBottomNav({
  visible,
  activeSection,
  onSelectSection,
  onOpenSearch,
  onOpenAiLog,
  hasActiveVolume,
  runningJobsCount,
}: MobileBottomNavProps) {
  const [moreOpen, setMoreOpen] = useState(false)

  if (!visible) return null

  const isMoreActive = MORE_SECTIONS.some((s) => s.id === activeSection)

  const handleGo = (id: NavSection) => {
    setMoreOpen(false)
    onSelectSection(id)
  }

  return (
    <>
      {/* Material Design 3 Bottom Navigation Bar (Compact portrait phones < 600px only) */}
      <nav
        data-mobile-bottom-nav="1"
        aria-label="Điều hướng nhanh di động"
        className="fixed bottom-0 inset-x-0 z-40 border-t border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-md pb-[env(safe-area-inset-bottom)] shadow-[0_-4px_16px_rgba(15,23,42,0.06)]"
      >
        <div className="grid grid-cols-5 h-16 px-1">
          {PRIMARY_ITEMS.map((item) => {
            const Icon = item.icon
            const active = activeSection === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleGo(item.id)}
                className="flex flex-col items-center justify-center gap-0.5 min-h-[48px] px-1 cursor-pointer select-none"
              >
                <span
                  className={`flex items-center justify-center w-12 h-7 rounded-full transition-colors ${
                    active
                      ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-300'
                      : 'text-slate-500 dark:text-zinc-400'
                  }`}
                >
                  <Icon className="w-5 h-5" />
                </span>
                <span
                  className={`text-[11px] leading-tight truncate max-w-full ${
                    active
                      ? 'font-semibold text-indigo-700 dark:text-indigo-300'
                      : 'font-medium text-slate-500 dark:text-zinc-400'
                  }`}
                >
                  {item.label}
                </span>
              </button>
            )
          })}

          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            aria-expanded={moreOpen}
            className="flex flex-col items-center justify-center gap-0.5 min-h-[48px] px-1 cursor-pointer select-none"
          >
            <span
              className={`relative flex items-center justify-center w-12 h-7 rounded-full transition-colors ${
                moreOpen || isMoreActive
                  ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/25 dark:text-indigo-300'
                  : 'text-slate-500 dark:text-zinc-400'
              }`}
            >
              <MoreHorizontal className="w-5 h-5" />
              {runningJobsCount > 0 && (
                <span className="absolute top-0.5 right-2.5 w-2 h-2 rounded-full bg-indigo-500" />
              )}
            </span>
            <span
              className={`text-[11px] leading-tight ${
                moreOpen || isMoreActive
                  ? 'font-semibold text-indigo-700 dark:text-indigo-300'
                  : 'font-medium text-slate-500 dark:text-zinc-400'
              }`}
            >
              Thêm
            </span>
          </button>
        </div>
      </nav>

      {/* MD3 Bottom Sheet for secondary navigation & utilities */}
      {moreOpen && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end">
          <div
            onClick={() => setMoreOpen(false)}
            aria-hidden="true"
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-xs"
          />
          <div
            data-mobile-more-sheet="1"
            className="relative z-10 rounded-t-3xl border-t border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-2xl px-4 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] space-y-3"
          >
            <div className="flex items-center justify-between">
              <div className="w-10 h-1 rounded-full bg-slate-300 dark:bg-zinc-700 mx-auto" />
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                aria-label="Đóng"
                className="absolute right-3 top-2.5 p-2 rounded-full text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1">
              {hasActiveVolume && (
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false)
                    onOpenSearch()
                  }}
                  className="flex items-center gap-2.5 px-3.5 py-3 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950 text-left min-h-[48px] cursor-pointer"
                >
                  <Search className="w-4 h-4 text-indigo-500 shrink-0" />
                  <span className="text-xs font-semibold text-slate-800 dark:text-zinc-100 truncate">
                    Tìm trong truyện
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false)
                  onOpenAiLog()
                }}
                className="flex items-center gap-2.5 px-3.5 py-3 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950 text-left min-h-[48px] cursor-pointer"
              >
                <Terminal className="w-4 h-4 text-emerald-500 shrink-0" />
                <span className="text-xs font-semibold text-slate-800 dark:text-zinc-100 truncate">
                  Nhật ký AI{runningJobsCount > 0 ? ` (${runningJobsCount})` : ''}
                </span>
              </button>
            </div>

            <div className="space-y-1.5">
              {MORE_SECTIONS.map((item) => {
                const Icon = item.icon
                const active = activeSection === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleGo(item.id)}
                    className={`w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl text-left min-h-[52px] transition-colors cursor-pointer ${
                      active
                        ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                        : 'hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200'
                    }`}
                  >
                    <Icon className="w-5 h-5 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold truncate">{item.label}</p>
                      <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                        {item.desc}
                      </p>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
