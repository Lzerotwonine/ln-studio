import { ChevronDown } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export interface ActionMenuItem {
  label: string
  icon?: React.ReactNode
  onClick?: () => void
  href?: string
  disabled?: boolean
  danger?: boolean
  dividerBefore?: boolean
}

interface ActionMenuProps {
  label: string
  icon?: React.ReactNode
  items: ActionMenuItem[]
  align?: 'left' | 'right'
  compact?: boolean
  labelClassName?: string
  title?: string
}

export function ActionMenu({
  label,
  icon,
  items,
  align = 'right',
  compact = false,
  labelClassName,
  title,
}: ActionMenuProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>({
    top: 0,
    left: 0,
  })

  useEffect(() => {
    if (!open) return
    const updatePos = () => {
      const el = triggerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const menuW = 220
      const rawLeft = align === 'right' ? rect.right - menuW : rect.left
      const left = Math.max(8, Math.min(rawLeft, window.innerWidth - menuW - 8))
      const top = Math.min(rect.bottom + 6, window.innerHeight - 160)
      setPos({ top, left })
    }
    updatePos()
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return
      }
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', updatePos)
    window.addEventListener('scroll', updatePos, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', updatePos)
      window.removeEventListener('scroll', updatePos, true)
    }
  }, [open, align])

  return (
    <div className="relative inline-block">
      <button
        ref={triggerRef}
        type="button"
        title={title || label}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={`!min-h-0 inline-flex items-center gap-1.5 border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer whitespace-nowrap ${
          compact
            ? 'px-2.5 py-1.5 rounded-lg text-xs font-medium'
            : 'px-3 py-2 rounded-xl text-xs font-medium'
        }`}
      >
        {icon}
        <span className={labelClassName}>{label}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            style={{
              position: 'fixed',
              top: pos.top,
              left: pos.left,
              minWidth: 220,
              zIndex: 90,
            }}
            className="rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl py-1.5"
          >
            {items.map((item, idx) => {
              const baseCls = `w-full !min-h-0 flex items-center gap-2.5 px-3.5 py-2 text-xs text-left transition-colors ${
                item.disabled
                  ? 'opacity-40 pointer-events-none'
                  : item.danger
                    ? 'text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer'
                    : 'text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer'
              }`

              return (
                <div key={`${item.label}-${idx}`}>
                  {item.dividerBefore && (
                    <div className="my-1 border-t border-slate-100 dark:border-zinc-800" />
                  )}
                  {item.href ? (
                    <a
                      href={item.href}
                      onClick={() => setOpen(false)}
                      className={baseCls}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                    </a>
                  ) : (
                    <button
                      type="button"
                      disabled={item.disabled}
                      onClick={() => {
                        setOpen(false)
                        item.onClick?.()
                      }}
                      className={baseCls}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                    </button>
                  )}
                </div>
              )
            })}
          </div>,
          document.body,
        )}
    </div>
  )
}
