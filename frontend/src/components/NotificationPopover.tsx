import {
  AlertCircle,
  AlertTriangle,
  Bell,
  CheckCheck,
  CheckCircle2,
  Info,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AppNotification } from '../types'

interface NotificationPopoverProps {
  notifications: AppNotification[]
  onMarkAllRead: () => void
  onMarkRead: (id: string) => void
  onClearAll: () => void
}

function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - tsMs) / 1000))
  if (diffSec < 10) return 'Vừa xong'
  if (diffSec < 60) return `${diffSec}s trước`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min} phút trước`
  const hr = Math.floor(min / 60)
  return `${hr} giờ trước`
}

export function NotificationPopover({
  notifications,
  onMarkAllRead,
  onMarkRead,
  onClearAll,
}: NotificationPopoverProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; right: number }>({
    top: 56,
    right: 16,
  })
  const unreadCount = notifications.filter((n) => !n.read).length

  useEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const btn = triggerRef.current
      if (!btn) return
      const rect = btn.getBoundingClientRect()
      setPos({
        top: Math.round(rect.bottom + 8),
        right: Math.max(8, Math.round(window.innerWidth - rect.right)),
      })
    }
    updatePosition()

    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        triggerRef.current?.contains(target) ||
        panelRef.current?.contains(target)
      ) {
        return
      }
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Thông báo hệ thống"
        aria-expanded={open}
        title={
          unreadCount > 0
            ? `Thông báo (${unreadCount} chưa đọc)`
            : 'Thông báo hệ thống'
        }
        className={`relative !min-h-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
          open
            ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
            : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
        }`}
      >
        <Bell className="w-4 h-4 shrink-0" />
        <span className="hidden xl:inline whitespace-nowrap">Thông báo</span>
        {unreadCount > 0 && (
          <span
            data-notification-badge="1"
            className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-rose-600 text-white text-[10px] font-bold leading-none"
          >
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="Trung tâm Thông báo"
            data-notification-popover="1"
            style={{ top: pos.top, right: pos.right }}
            className="fixed w-80 sm:w-96 max-w-[calc(100vw-16px)] rounded-2xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl z-[70] overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-zinc-100">
                <Bell className="w-4 h-4 text-indigo-500" />
                <span>Thông báo ({notifications.length})</span>
              </div>
              <div className="flex items-center gap-1">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={onMarkAllRead}
                    title="Đánh dấu tất cả đã đọc"
                    className="!min-h-0 inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 cursor-pointer"
                  >
                    <CheckCheck className="w-3.5 h-3.5" />
                    Đã đọc
                  </button>
                )}
                {notifications.length > 0 && (
                  <button
                    type="button"
                    onClick={onClearAll}
                    title="Xóa sạch tất cả thông báo"
                    className="!min-h-0 p-1 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="Đóng hộp Thông báo"
                  className="!min-h-0 p-1 rounded-md text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800">
              {notifications.length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-slate-400">
                  Chưa có thông báo hay cảnh báo hệ thống nào.
                </div>
              ) : (
                notifications.map((item) => {
                  const Icon =
                    item.level === 'error'
                      ? AlertCircle
                      : item.level === 'warning'
                        ? AlertTriangle
                        : item.level === 'success'
                          ? CheckCircle2
                          : Info
                  const iconCls =
                    item.level === 'error'
                      ? 'text-rose-500'
                      : item.level === 'warning'
                        ? 'text-amber-500'
                        : item.level === 'success'
                          ? 'text-emerald-500'
                          : 'text-indigo-500'

                  return (
                    <div
                      key={item.id}
                      onClick={() => {
                        if (!item.read) onMarkRead(item.id)
                      }}
                      className={`p-3.5 space-y-1.5 text-xs transition-colors ${
                        item.read
                          ? 'bg-white dark:bg-zinc-900'
                          : 'bg-indigo-50/40 dark:bg-indigo-500/10'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${iconCls}`} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                              {item.title}
                            </span>
                            <span className="text-[10px] text-slate-400 shrink-0">
                              {formatRelativeTime(item.createdAt)}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-600 dark:text-zinc-300 leading-relaxed mt-0.5 break-words">
                            {item.message}
                          </p>
                          {item.actionLabel && item.onAction && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                onMarkRead(item.id)
                                item.onAction?.()
                                setOpen(false)
                              }}
                              className="!min-h-0 mt-1.5 inline-flex items-center px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                            >
                              {item.actionLabel}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
