import { Check, ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { COMMON_PRONOUN_PAIRS } from '../types'

interface PronounComboboxProps {
  value: string
  onChange: (nextValue: string) => void
  onCommit?: (finalValue: string) => void
  options?: readonly string[]
  placeholder?: string
  disabled?: boolean
  className?: string
  inputClassName?: string
  ariaLabel?: string
}

interface MenuCoords {
  left: number
  top: number
  width: number
  maxHeight: number
  openUp: boolean
}

function normalizeForFilter(text: string): string {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim()
}

export function PronounCombobox({
  value,
  onChange,
  onCommit,
  options = COMMON_PRONOUN_PAIRS,
  placeholder = 'VD: Tôi-Cậu',
  disabled = false,
  className = '',
  inputClassName = '',
  ariaLabel = 'Chọn hoặc nhập cặp xưng hô',
}: PronounComboboxProps) {
  const [open, setOpen] = useState(false)
  const [isFiltering, setIsFiltering] = useState(false)
  const [activeIndex, setActiveIndex] = useState<number>(-1)
  const [coords, setCoords] = useState<MenuCoords | null>(null)

  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const lastCommittedRef = useRef<string>(value)

  // Keep track of external value updates when not actively editing
  useEffect(() => {
    if (!open && document.activeElement !== inputRef.current) {
      lastCommittedRef.current = value
    }
  }, [value, open])

  const filteredOptions = useMemo(() => {
    if (!isFiltering || !value.trim()) {
      return [...options]
    }
    const needle = normalizeForFilter(value)
    if (!needle) return [...options]
    return options.filter((opt) => normalizeForFilter(opt).includes(needle))
  }, [options, isFiltering, value])

  const updateCoords = useCallback(() => {
    const el = wrapperRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    // Close if anchor scrolled completely out of viewport
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setOpen(false)
      return
    }
    const gap = 4
    const spaceBelow = window.innerHeight - rect.bottom - gap - 8
    const spaceAbove = rect.top - gap - 8
    const openUp = spaceBelow < 210 && spaceAbove > spaceBelow
    const maxHeight = Math.max(120, Math.min(256, openUp ? spaceAbove : spaceBelow))
    const width = Math.max(rect.width, 168)
    const left = Math.min(
      Math.max(8, rect.left),
      Math.max(8, window.innerWidth - width - 8),
    )
    const top = openUp ? Math.max(8, rect.top - gap) : rect.bottom + gap

    setCoords({ left, top, width, maxHeight, openUp })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updateCoords()
  }, [open, updateCoords, filteredOptions.length])

  useEffect(() => {
    if (!open) return
    const handleReposition = () => updateCoords()
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        wrapperRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return
      }
      setOpen(false)
      setIsFiltering(false)
    }
    window.addEventListener('scroll', handleReposition, true)
    window.addEventListener('resize', handleReposition)
    window.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('scroll', handleReposition, true)
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('mousedown', handlePointerDown)
    }
  }, [open, updateCoords])

  // Scroll highlighted option into view on keyboard navigation
  useEffect(() => {
    if (!open || activeIndex < 0 || !menuRef.current) return
    const item = menuRef.current.querySelector<HTMLElement>(
      `[data-combo-idx="${activeIndex}"]`,
    )
    item?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  const commitValue = useCallback(
    (nextVal: string, force = false) => {
      const trimmed = nextVal.trim()
      if (force || trimmed !== lastCommittedRef.current.trim()) {
        lastCommittedRef.current = trimmed
        onCommit?.(trimmed)
      }
    },
    [onCommit],
  )

  const handleSelectOption = (opt: string) => {
    onChange(opt)
    setOpen(false)
    setIsFiltering(false)
    setActiveIndex(-1)
    commitValue(opt, true)
  }

  const handleOpenFull = () => {
    if (disabled) return
    setIsFiltering(false)
    setOpen(true)
    const currentIdx = options.findIndex(
      (opt) => opt.toLowerCase() === value.trim().toLowerCase(),
    )
    setActiveIndex(currentIdx)
  }

  const handleToggleChevron = () => {
    if (disabled) return
    if (open) {
      setOpen(false)
      setIsFiltering(false)
      return
    }
    inputRef.current?.focus()
    handleOpenFull()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) {
        handleOpenFull()
        setActiveIndex(0)
        return
      }
      if (filteredOptions.length > 0) {
        setActiveIndex((prev) =>
          prev < filteredOptions.length - 1 ? prev + 1 : 0,
        )
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        handleOpenFull()
        setActiveIndex(Math.max(0, options.length - 1))
        return
      }
      if (filteredOptions.length > 0) {
        setActiveIndex((prev) =>
          prev > 0 ? prev - 1 : filteredOptions.length - 1,
        )
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (open && activeIndex >= 0 && activeIndex < filteredOptions.length) {
        handleSelectOption(filteredOptions[activeIndex])
      } else {
        setOpen(false)
        setIsFiltering(false)
        commitValue(value, true)
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        setOpen(false)
        setIsFiltering(false)
      }
    } else if (e.key === 'Tab') {
      setOpen(false)
      setIsFiltering(false)
    }
  }

  const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    const related = e.relatedTarget as Node | null
    if (
      related &&
      (wrapperRef.current?.contains(related) ||
        menuRef.current?.contains(related))
    ) {
      return
    }
    setOpen(false)
    setIsFiltering(false)
    commitValue(value, false)
  }

  const portalMenu =
    open && coords && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: 'fixed',
              left: `${coords.left}px`,
              top: `${coords.top}px`,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
              transform: coords.openUp ? 'translateY(-100%)' : undefined,
              fontFamily: 'var(--app-font-family)',
            }}
            className="z-[90] overflow-y-auto rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl py-1"
          >
            {filteredOptions.length === 0 ? (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleSelectOption(value.trim())}
                className="w-full !min-h-0 px-3 py-1.5 text-left text-xs text-indigo-600 dark:text-indigo-400 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              >
                Nhấn Enter để dùng “{value.trim()}”
              </button>
            ) : (
              filteredOptions.map((opt, idx) => {
                const isSelected =
                  opt.toLowerCase() === value.trim().toLowerCase()
                const isActive = idx === activeIndex
                return (
                  <button
                    key={opt}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-combo-idx={idx}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => handleSelectOption(opt)}
                    className={`w-full !min-h-0 flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 font-medium'
                        : isSelected
                          ? 'bg-slate-50 dark:bg-zinc-800/70 text-slate-900 dark:text-zinc-100 font-medium'
                          : 'text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <span className="truncate">{opt}</span>
                    {isSelected && (
                      <Check className="w-3.5 h-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" />
                    )}
                  </button>
                )
              })
            )}
          </div>,
          document.body,
        )
      : null

  return (
    <div ref={wrapperRef} className={`relative flex items-center ${className}`}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onFocus={handleOpenFull}
        onClick={handleOpenFull}
        onChange={(e) => {
          onChange(e.target.value)
          setIsFiltering(true)
          setOpen(true)
          setActiveIndex(0)
        }}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        className={`w-full pr-7 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/35 disabled:opacity-50 ${inputClassName}`}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="Mở danh sách xưng hô gợi ý"
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleToggleChevron}
        className="absolute right-1.5 !min-h-0 p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 disabled:opacity-40 transition-colors cursor-pointer"
      >
        <ChevronDown
          className={`w-3.5 h-3.5 transition-transform duration-150 ${
            open ? 'rotate-180 text-indigo-500' : ''
          }`}
        />
      </button>
      {portalMenu}
    </div>
  )
}
