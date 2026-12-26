import {
  AlertCircle,
  ArrowLeft,
  Check,
  HelpCircle,
  Loader2,
  Menu,
  Moon,
  Save,
  Search,
  Sun,
  Terminal,
  Wifi,
  WifiOff,
} from 'lucide-react'
import type {
  AppNotification,
  BackgroundJobItem,
  GlobalSaveState,
  NavSection,
} from '../types'
import { TAB_HEADER_META } from '../types'
import { NotificationPopover } from './NotificationPopover'

interface TopHeaderProps {
  activeSection: NavSection
  hasActiveVolume: boolean
  globalSaveState: GlobalSaveState
  continuityProgress?: { summarized: number; total: number } | null
  returnToProofread?: { searchTerm?: string; onReturn: () => void } | null
  globalSearchOpen: boolean
  onToggleGlobalSearch: () => void
  aiLogOpen: boolean
  onToggleAiLog: () => void
  runningJobs: BackgroundJobItem[]
  notifications: AppNotification[]
  onMarkAllNotificationsRead: () => void
  onMarkNotificationRead: (id: string) => void
  onClearNotifications: () => void
  onOpenHelp: () => void
  onOpenMobileMenu: () => void
  showMenuButton?: boolean
  compactHeight?: boolean
  hideUtilityButtonsOnCompact?: boolean
  isDark: boolean
  onToggleTheme: () => void
  backendOnline: boolean
}

export function TopHeader({
  activeSection,
  hasActiveVolume,
  globalSaveState,
  continuityProgress = null,
  returnToProofread = null,
  globalSearchOpen,
  onToggleGlobalSearch,
  aiLogOpen,
  onToggleAiLog,
  runningJobs,
  notifications,
  onMarkAllNotificationsRead,
  onMarkNotificationRead,
  onClearNotifications,
  onOpenHelp,
  onOpenMobileMenu,
  showMenuButton = false,
  compactHeight = false,
  hideUtilityButtonsOnCompact = false,
  isDark,
  onToggleTheme,
  backendOnline,
}: TopHeaderProps) {
  const headerMeta = TAB_HEADER_META[activeSection] ?? TAB_HEADER_META.dashboard
  const themeTooltip = isDark
    ? 'Chuyển sang nền Sáng'
    : 'Chuyển sang nền Tối'
  const serverTooltip = backendOnline
    ? 'Máy chủ xử lý: Sẵn sàng'
    : 'Máy chủ xử lý: Mất kết nối'

  const renderSaveIndicator = () => {
    const { status, label, onSaveNow } = globalSaveState
    if (status === 'idle') return null

    if (status === 'saving') {
      return (
        <span
          data-global-save-indicator="saving"
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300 whitespace-nowrap shrink-0"
        >
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span>{label || 'Đang lưu...'}</span>
        </span>
      )
    }

    if (status === 'dirty') {
      return (
        <button
          type="button"
          data-global-save-indicator="dirty"
          onClick={() => onSaveNow?.()}
          disabled={!onSaveNow}
          title="Có thay đổi chưa lưu — bấm để lưu ngay"
          className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-amber-100 hover:bg-amber-200 text-amber-800 dark:bg-amber-500/20 dark:hover:bg-amber-500/30 dark:text-amber-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-default"
        >
          <Save className="w-3 h-3 shrink-0" />
          <span>{label || 'Chưa lưu · Lưu ngay'}</span>
        </button>
      )
    }

    if (status === 'error') {
      return (
        <button
          type="button"
          data-global-save-indicator="error"
          onClick={() => onSaveNow?.()}
          title="Lưu thất bại — bấm để thử lại"
          className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-rose-100 hover:bg-rose-200 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <AlertCircle className="w-3 h-3 shrink-0" />
          <span>{label || 'Lỗi lưu'}</span>
        </button>
      )
    }

    return (
      <span
        data-global-save-indicator="saved"
        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300 whitespace-nowrap shrink-0"
      >
        <Check className="w-3 h-3 shrink-0" />
        <span>{label || 'Đã lưu'}</span>
      </span>
    )
  }

  return (
    <header
      data-app-top-header="1"
      className={`${
        compactHeight ? 'h-11 px-2.5 sm:px-3.5' : 'h-14 px-3 sm:px-5'
      } shrink-0 border-b border-slate-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs flex items-center justify-between gap-2.5 z-20`}
    >
      {/* Left: Mobile Drawer Button (when no persistent sidebar/rail) + Current Tab Title & Subtitle */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {showMenuButton && (
          <button
            type="button"
            onClick={onOpenMobileMenu}
            aria-label="Mở trình đơn chọn truyện và tập"
            className="!min-h-0 inline-flex items-center justify-center p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 shrink-0 cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>
        )}

        <div className="min-w-0 flex-1">
          <h2 className="text-sm sm:text-base font-bold tracking-tight text-slate-900 dark:text-zinc-100 leading-tight truncate">
            {headerMeta.title}
          </h2>
          {!compactHeight && (
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-tight truncate mt-0.5 hidden sm:block">
              {headerMeta.subtitle}
            </p>
          )}
        </div>
      </div>

      {/* Right: Global Save Indicator + Continuity Progress + Tìm trong truyện + Nhật ký AI + Thông báo + 3 Frameless Icons */}
      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
        {renderSaveIndicator()}

        {activeSection === 'characters' && continuityProgress && (
          <span
            data-continuity-progress-pill="1"
            title={`Tiến độ phân tích từng chương của tập hiện tại: ${continuityProgress.summarized}/${continuityProgress.total}`}
            className="inline-flex items-center px-2.5 py-1 rounded-full bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[11px] font-semibold whitespace-nowrap shrink-0"
          >
            Đã phân tích: {continuityProgress.summarized}/{continuityProgress.total}
          </span>
        )}

        {activeSection === 'glossary' && returnToProofread && (
          <button
            type="button"
            data-topheader-return-proofread="1"
            onClick={returnToProofread.onReturn}
            title={
              returnToProofread.searchTerm
                ? `Đang tra nhanh “${returnToProofread.searchTerm}” — Bấm để quay lại Hiệu đính`
                : 'Quay lại Hiệu đính'
            }
            className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
            <span>Quay lại Hiệu đính</span>
            {returnToProofread.searchTerm && (
              <span className="hidden lg:inline max-w-[110px] truncate opacity-90 font-normal">
                · “{returnToProofread.searchTerm}”
              </span>
            )}
          </button>
        )}

        {/* Tìm trong truyện — always accessible (compact icon on mobile, full pill on xl) */}
        <button
          type="button"
          data-topheader-search-btn="1"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onToggleGlobalSearch}
          disabled={!hasActiveVolume && !globalSearchOpen}
          aria-pressed={globalSearchOpen}
          aria-label="Tìm trong truyện"
          title="Tìm và thay thế trong toàn bộ tập truyện (Ctrl+Shift+F)"
          className={`!min-h-0 inline-flex items-center justify-center gap-1.5 ${
            hideUtilityButtonsOnCompact ? 'w-8 h-8 rounded-full' : 'px-2.5 py-1.5 rounded-lg'
          } text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 ${
            globalSearchOpen
              ? 'bg-indigo-600 text-white shadow-xs font-semibold'
              : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
          }`}
        >
          <Search className="w-4 h-4 shrink-0" />
          {!hideUtilityButtonsOnCompact && (
            <span className="hidden xl:inline">Tìm trong truyện</span>
          )}
        </button>

        {/* Nhật ký AI — always accessible (compact icon on mobile, full pill on xl) */}
        <button
          type="button"
          data-topheader-ailog-btn="1"
          onClick={onToggleAiLog}
          aria-pressed={aiLogOpen}
          aria-label="Mở Nhật ký AI"
          title="Mở ngăn Nhật ký AI theo thời gian thực"
          className={`relative !min-h-0 inline-flex items-center justify-center gap-1.5 ${
            hideUtilityButtonsOnCompact ? 'w-8 h-8 rounded-full' : 'px-2.5 py-1.5 rounded-lg'
          } text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            aiLogOpen
              ? 'bg-indigo-600 text-white shadow-xs font-semibold'
              : runningJobs.length > 0
                ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-semibold hover:bg-indigo-100 dark:hover:bg-indigo-500/25'
                : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
          }`}
        >
          {runningJobs.length > 0 ? (
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          ) : (
            <Terminal className="w-4 h-4 shrink-0" />
          )}
          {!hideUtilityButtonsOnCompact && (
            <span className="hidden xl:inline">Nhật ký AI</span>
          )}
          {runningJobs.length > 0 && (
            <span
              className={`${
                hideUtilityButtonsOnCompact
                  ? 'absolute -top-0.5 -right-0.5 min-w-[14px] h-3.5 text-[9px]'
                  : 'min-w-[16px] h-4 text-[10px]'
              } inline-flex items-center justify-center px-1 rounded-full bg-indigo-600 text-white font-bold leading-none`}
            >
              {runningJobs.length}
            </span>
          )}
        </button>

        {/* Trung tâm Thông báo */}
        <NotificationPopover
          notifications={notifications}
          onMarkAllRead={onMarkAllNotificationsRead}
          onMarkRead={onMarkNotificationRead}
          onClearAll={onClearNotifications}
        />

        <span
          aria-hidden="true"
          className="hidden sm:inline-block h-4 w-px bg-slate-200 dark:bg-zinc-800 mx-0.5 shrink-0"
        />

        {/* 3 Frameless Icon Buttons (no border, no square box, soft round hover only) */}
        <button
          type="button"
          data-header-frameless-icon="help"
          onClick={onOpenHelp}
          title="Hướng dẫn nhanh theo màn hình hiện tại"
          aria-label="Hướng dẫn nhanh"
          className="hidden sm:inline-flex !min-h-0 items-center justify-center w-8 h-8 rounded-full text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors shrink-0 cursor-pointer"
        >
          <HelpCircle className="w-[18px] h-[18px]" />
        </button>

        <button
          type="button"
          data-header-frameless-icon="theme"
          onClick={onToggleTheme}
          title={themeTooltip}
          aria-label={themeTooltip}
          className="!min-h-0 inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors shrink-0 cursor-pointer"
        >
          {isDark ? (
            <Sun className="w-[18px] h-[18px] text-amber-400" />
          ) : (
            <Moon className="w-[18px] h-[18px] text-slate-600" />
          )}
        </button>

        <button
          type="button"
          data-header-frameless-icon="server"
          title={serverTooltip}
          aria-label={serverTooltip}
          className="relative !min-h-0 inline-flex items-center justify-center w-8 h-8 rounded-full text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors shrink-0 cursor-default"
        >
          {backendOnline ? (
            <Wifi className="w-[18px] h-[18px] text-emerald-500" />
          ) : (
            <WifiOff className="w-[18px] h-[18px] text-rose-500" />
          )}
          <span
            aria-hidden="true"
            className={`absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full ${
              backendOnline ? 'bg-emerald-500' : 'bg-rose-500 animate-pulse'
            }`}
          />
        </button>
      </div>
    </header>
  )
}
