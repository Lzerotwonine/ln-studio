import { Check, ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  formatModelDisplayName,
  formatModelOptionLabel,
} from '../types'

export interface ModelComboboxProps {
  value: string
  onChange: (nextValue: string) => void
  onCommit?: (finalValue: string) => void
  onEnterSubmit?: () => void
  options: readonly string[]
  displayNames?: Record<string, string>
  mode?: 'single' | 'multi'
  excludeValues?: readonly string[]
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

function parseMultiTokens(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function getModelDisplayMeta(
  modelId: string,
  displayNames?: Record<string, string>,
): {
  label: string | null
  optionLabel: string
  searchText: string
} {
  const display = formatModelDisplayName(modelId, displayNames)
  const hasDistinctLabel = Boolean(
    display && display.toLowerCase() !== modelId.toLowerCase(),
  )
  const optionLabel = formatModelOptionLabel(modelId, displayNames)
  return {
    label: hasDistinctLabel ? display : null,
    optionLabel,
    searchText: `${modelId} ${display} ${optionLabel}`,
  }
}

export function ModelCombobox({
  value,
  onChange,
  onCommit,
  onEnterSubmit,
  options,
  displayNames,
  mode = 'single',
  excludeValues,
  placeholder = 'Chọn hoặc nhập mã model...',
  disabled = false,
  className = '',
  inputClassName = '',
  ariaLabel = 'Chọn hoặc nhập mã model AI',
}: ModelComboboxProps) {
  const [open, setOpen] = useState(false)
  const [isFiltering, setIsFiltering] = useState(false)
  const [activeIndex, setActiveIndex] = useState<number>(-1)
  const [coords, setCoords] = useState<MenuCoords | null>(null)
  // Keep raw draft text in multi mode so trailing commas/spaces don't jump while typing
  const [multiDraft, setMultiDraft] = useState<string>(value)

  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const lastCommittedRef = useRef<string>(value)

  const displayValue = mode === 'multi' ? multiDraft : value

  useEffect(() => {
    if (mode === 'multi' && document.activeElement !== inputRef.current) {
      setMultiDraft(value)
    }
    if (!open && document.activeElement !== inputRef.current) {
      lastCommittedRef.current = value
    }
  }, [value, open, mode])

  const excludeSet = useMemo(() => {
    const s = new Set<string>()
    if (excludeValues) {
      for (const v of excludeValues) {
        const trimmed = v.trim().toLowerCase()
        if (trimmed) s.add(trimmed)
      }
    }
    return s
  }, [excludeValues])

  const availableOptions = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const opt of options) {
      const trimmed = opt.trim()
      if (!trimmed) continue
      const lower = trimmed.toLowerCase()
      if (excludeSet.has(lower) || seen.has(lower)) continue
      seen.add(lower)
      out.push(trimmed)
    }
    return out
  }, [options, excludeSet])

  const selectedTokens = useMemo(() => {
    if (mode === 'multi') {
      return parseMultiTokens(displayValue)
    }
    const trimmed = displayValue.trim()
    return trimmed ? [trimmed] : []
  }, [mode, displayValue])

  const selectedSet = useMemo(
    () => new Set(selectedTokens.map((t) => t.toLowerCase())),
    [selectedTokens],
  )

  const activeFilterQuery = useMemo(() => {
    if (!isFiltering) return ''
    if (mode === 'multi') {
      const parts = displayValue.split(',')
      return (parts[parts.length - 1] ?? '').trim()
    }
    return displayValue.trim()
  }, [isFiltering, mode, displayValue])

  const filteredOptions = useMemo(() => {
    if (!activeFilterQuery) {
      return availableOptions
    }
    const needle = normalizeForFilter(activeFilterQuery)
    if (!needle) return availableOptions
    return availableOptions.filter((opt) => {
      const meta = getModelDisplayMeta(opt, displayNames)
      return normalizeForFilter(meta.searchText).includes(needle)
    })
  }, [availableOptions, activeFilterQuery, displayNames])

  const updateCoords = useCallback(() => {
    const el = wrapperRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setOpen(false)
      return
    }
    const gap = 4
    const spaceBelow = window.innerHeight - rect.bottom - gap - 8
    const spaceAbove = rect.top - gap - 8
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow
    const maxHeight = Math.max(132, Math.min(280, openUp ? spaceAbove : spaceBelow))
    const width = Math.min(
      Math.max(rect.width, 280),
      Math.max(200, window.innerWidth - 16),
    )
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

  useEffect(() => {
    if (!open || activeIndex < 0 || !menuRef.current) return
    const item = menuRef.current.querySelector<HTMLElement>(
      `[data-model-combo-idx="${activeIndex}"]`,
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
    if (mode === 'multi') {
      const lowerOpt = opt.toLowerCase()
      const currentParts = displayValue.split(',')
      const hasTrailingPartial =
        isFiltering &&
        currentParts.length > 0 &&
        (currentParts[currentParts.length - 1] ?? '').trim().length > 0

      // Build existing full tokens (dropping the trailing filter fragment if user was typing one)
      const baseTokens = (
        hasTrailingPartial ? currentParts.slice(0, -1) : currentParts
      )
        .map((s) => s.trim())
        .filter(Boolean)

      const exists = baseTokens.some((t) => t.toLowerCase() === lowerOpt)
      const nextTokens = exists
        ? baseTokens.filter((t) => t.toLowerCase() !== lowerOpt)
        : [...baseTokens, opt]

      const nextStr = nextTokens.join(', ')
      setMultiDraft(nextStr)
      onChange(nextStr)
      setIsFiltering(false)
      commitValue(nextStr, true)
      // Keep menu open in multi mode so user can easily select/deselect multiple fallbacks
      return
    }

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
    if (mode === 'single') {
      const currentIdx = availableOptions.findIndex(
        (opt) => opt.toLowerCase() === displayValue.trim().toLowerCase(),
      )
      setActiveIndex(currentIdx)
    } else {
      setActiveIndex(-1)
    }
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
        setActiveIndex(Math.max(0, availableOptions.length - 1))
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
        commitValue(displayValue, true)
        onEnterSubmit?.()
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
    if (mode === 'multi') {
      const normalized = parseMultiTokens(multiDraft).join(', ')
      setMultiDraft(normalized)
      onChange(normalized)
      commitValue(normalized, false)
    } else {
      commitValue(value, false)
    }
  }

  const portalMenu =
    open && coords && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-multiselectable={mode === 'multi' ? true : undefined}
            data-model-combobox-menu="1"
            style={{
              position: 'fixed',
              left: `${coords.left}px`,
              top: `${coords.top}px`,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
              transform: coords.openUp ? 'translateY(-100%)' : undefined,
              fontFamily: 'var(--app-font-family)',
            }}
            className="z-[95] overflow-y-auto rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl py-1"
          >
            {mode === 'multi' && (
              <div className="px-3 py-1 text-[10px] font-medium text-slate-400 dark:text-zinc-500 border-b border-slate-100 dark:border-zinc-800">
                Chọn nhiều model dự phòng (bấm để bật/tắt)
              </div>
            )}
            {filteredOptions.length === 0 ? (
              activeFilterQuery ? (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelectOption(activeFilterQuery)}
                  className="w-full !min-h-0 px-3 py-2 text-left text-xs text-indigo-600 dark:text-indigo-400 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  Nhấn Enter để dùng mã tùy chỉnh “
                  <span className="font-mono">{activeFilterQuery}</span>”
                </button>
              ) : (
                <div className="px-3 py-2 text-xs text-slate-400 dark:text-zinc-500">
                  Không có model gợi ý. Nhập trực tiếp mã model tùy ý.
                </div>
              )
            ) : (
              filteredOptions.map((opt, idx) => {
                const isSelected = selectedSet.has(opt.toLowerCase())
                const isActive = idx === activeIndex
                const meta = getModelDisplayMeta(opt, displayNames)
                return (
                  <button
                    key={opt}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-model-combo-idx={idx}
                    title={meta.optionLabel}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => handleSelectOption(opt)}
                    className={`w-full !min-h-0 flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-indigo-50 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300'
                        : isSelected
                          ? 'bg-slate-50 dark:bg-zinc-800/70 text-slate-900 dark:text-zinc-100'
                          : 'text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <div className="min-w-0 flex-1 flex items-center gap-1.5 truncate">
                      {meta.label ? (
                        <span className="truncate">
                          <span className="font-semibold">{meta.label}</span>
                          <span className="text-slate-400 dark:text-zinc-500 font-mono text-[11px]">
                            {' · '}
                            {opt}
                          </span>
                        </span>
                      ) : (
                        <span className="font-mono text-xs truncate font-medium">
                          {opt}
                        </span>
                      )}
                    </div>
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
        value={displayValue}
        disabled={disabled}
        placeholder={placeholder}
        onFocus={handleOpenFull}
        onClick={handleOpenFull}
        onChange={(e) => {
          const next = e.target.value
          if (mode === 'multi') {
            setMultiDraft(next)
          }
          onChange(next)
          setIsFiltering(true)
          setOpen(true)
          setActiveIndex(0)
        }}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        className={`w-full pr-7 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/35 disabled:opacity-50 ${inputClassName}`}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="Mở danh sách model gợi ý"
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
