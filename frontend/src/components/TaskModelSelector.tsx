import { Brain, Check, ChevronDown, Cpu, Plus } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fetchTaskModels } from '../lib/api'
import { getCached, setCached } from '../lib/viewCache'
import {
  formatModelDisplayName,
  formatModelOptionLabel,
  getSupportedThinkingLevels,
  RECOMMENDED_MODEL_IDS,
  THINKING_LEVEL_META,
  type TaskModelKey,
  type TaskModelsResponse,
  type ThinkingLevel,
} from '../types'

const POPOVER_THINKING_LABEL: Record<ThinkingLevel, string> = {
  auto: 'Tự động',
  minimal: 'Tối thiểu',
  low: 'Thấp',
  medium: 'Trung bình',
  high: 'Cao',
  xhigh: 'Rất cao',
}

interface TaskModelSelectorProps {
  taskKey: TaskModelKey
  value: string
  onChange: (modelId: string) => void
  thinkingLevel?: ThinkingLevel | ''
  onChangeThinkingLevel?: (level: ThinkingLevel | '') => void
  compact?: boolean
  variant?: 'default' | 'sidebar'
}

function getCompactModelName(
  modelId: string,
  displayNames?: Record<string, string>,
): string {
  return formatModelDisplayName(modelId, displayNames) || 'Mặc định'
}

export function TaskModelSelector({
  taskKey,
  value,
  onChange,
  thinkingLevel = '',
  onChangeThinkingLevel,
  compact = false,
  variant = 'default',
}: TaskModelSelectorProps) {
  const cachedTaskModels = getCached<TaskModelsResponse>('task-models:all')
  const [defaultModel, setDefaultModel] = useState<string>(
    () => cachedTaskModels?.tasks?.[taskKey]?.primary ?? '',
  )
  const [defaultThinking, setDefaultThinking] = useState<ThinkingLevel>(
    () => cachedTaskModels?.tasks?.[taskKey]?.thinking_level ?? 'auto',
  )
  const [displayNames, setDisplayNames] = useState<Record<string, string>>(
    () => cachedTaskModels?.display_names ?? {},
  )
  const [thinkingSupport, setThinkingSupport] = useState<
    Record<string, ThinkingLevel[]>
  >(() => cachedTaskModels?.model_thinking_support ?? {})
  const [options, setOptions] = useState<string[]>(() =>
    cachedTaskModels
      ? Array.from(
          new Set([
            ...(cachedTaskModels.available_models ?? []),
            ...RECOMMENDED_MODEL_IDS,
          ]),
        )
      : RECOMMENDED_MODEL_IDS,
  )

  const [open, setOpen] = useState(false)
  const [customInput, setCustomInput] = useState('')
  const [showCustomRow, setShowCustomRow] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [popoverStyle, setPopoverStyle] = useState<{
    top?: number
    bottom?: number
    left: number
    width: number
  }>({ left: 16, bottom: 72, width: 296 })

  useEffect(() => {
    const syncFromData = (data: TaskModelsResponse) => {
      const assigned = data.tasks?.[taskKey]
      if (assigned?.primary) setDefaultModel(assigned.primary)
      setDefaultThinking(assigned?.thinking_level ?? 'auto')
      if (data.display_names) {
        setDisplayNames(data.display_names)
      }
      if (data.model_thinking_support) {
        setThinkingSupport(data.model_thinking_support)
      }
      const merged = Array.from(
        new Set([...(data.available_models ?? []), ...RECOMMENDED_MODEL_IDS]),
      )
      setOptions(merged)
    }

    const loadFresh = () => {
      fetchTaskModels()
        .then((res) => {
          setCached('task-models:all', res)
          if (active) syncFromData(res)
        })
        .catch(() => {})
    }

    let active = true
    const cached = getCached<TaskModelsResponse>('task-models:all')
    if (cached) {
      syncFromData(cached)
    } else {
      loadFresh()
    }
    const onModelsUpdated = () => loadFresh()
    window.addEventListener('ln-studio-task-models-updated', onModelsUpdated)
    return () => {
      active = false
      window.removeEventListener('ln-studio-task-models-updated', onModelsUpdated)
    }
  }, [taskKey])

  const effectiveModel = value || defaultModel || ''
  const supportedLevels = useMemo(
    () => getSupportedThinkingLevels(effectiveModel, thinkingSupport),
    [effectiveModel, thinkingSupport],
  )
  const effectiveThinking: ThinkingLevel = useMemo(() => {
    const raw = (thinkingLevel || defaultThinking || 'auto') as ThinkingLevel
    return supportedLevels.includes(raw) ? raw : 'auto'
  }, [thinkingLevel, defaultThinking, supportedLevels])

  const allOptions = useMemo(
    () => (value && !options.includes(value) ? [value, ...options] : options),
    [value, options],
  )

  // Compute dynamic Portal position
  useEffect(() => {
    if (!open) return
    const updatePos = () => {
      const el = triggerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const maxViewportWidth = Math.max(180, window.innerWidth - 16)
      const popWidth =
        variant === 'sidebar'
          ? Math.min(Math.round(rect.width), maxViewportWidth)
          : Math.min(Math.max(Math.round(rect.width), 260), maxViewportWidth)
      const left =
        variant === 'sidebar'
          ? Math.max(8, Math.min(Math.round(rect.left), window.innerWidth - popWidth - 8))
          : Math.max(12, Math.min(rect.left, window.innerWidth - popWidth - 12))
      const spaceBelow = window.innerHeight - rect.bottom
      if (variant === 'sidebar' || spaceBelow < 320) {
        setPopoverStyle({
          bottom: Math.max(12, window.innerHeight - rect.top + 8),
          left,
          width: popWidth,
        })
      } else {
        setPopoverStyle({
          top: rect.bottom + 6,
          left,
          width: popWidth,
        })
      }
    }
    updatePos()
    window.addEventListener('resize', updatePos)
    window.addEventListener('scroll', updatePos, true)
    return () => {
      window.removeEventListener('resize', updatePos)
      window.removeEventListener('scroll', updatePos, true)
    }
  }, [open, variant])

  // Close on outside click or Escape
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return
      }
      setOpen(false)
      setShowCustomRow(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        setShowCustomRow(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const shortThinkingBadge =
    supportedLevels.length > 1
      ? THINKING_LEVEL_META[effectiveThinking]?.short || 'TĐ'
      : null

  const triggerLabel = getCompactModelName(effectiveModel, displayNames)
  const triggerFullLabel = effectiveModel
    ? formatModelOptionLabel(effectiveModel, displayNames)
    : 'Mặc định'

  const handleSelectModel = (nextModel: string) => {
    onChange(nextModel)
    const targetId = nextModel || defaultModel
    const nextLevels = getSupportedThinkingLevels(targetId)
    if (
      onChangeThinkingLevel &&
      thinkingLevel &&
      !nextLevels.includes(thinkingLevel as ThinkingLevel)
    ) {
      onChangeThinkingLevel('')
    }
  }

  const popover = open
    ? createPortal(
        <div
          ref={popoverRef}
          data-task-model-popover="1"
          style={{
            position: 'fixed',
            top: popoverStyle.top,
            bottom: popoverStyle.bottom,
            left: popoverStyle.left,
            width: popoverStyle.width,
            zIndex: 90,
          }}
          className="rounded-2xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-2xl overflow-hidden flex flex-col max-h-[75vh]"
        >
          {/* Header */}
          <div className="px-3.5 py-2.5 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2 bg-slate-50/80 dark:bg-zinc-950/60">
            <span className="text-xs font-semibold text-slate-800 dark:text-zinc-100 flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-indigo-500" />
              Chọn nhanh Model AI
            </span>
            {(value || thinkingLevel) && (
              <button
                type="button"
                onClick={() => {
                  onChange('')
                  onChangeThinkingLevel?.('')
                }}
                className="!min-h-0 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
              >
                Về mặc định
              </button>
            )}
          </div>

          {/* Model List */}
          <div className="p-2 overflow-y-auto max-h-56 space-y-0.5">
            <button
              type="button"
              onClick={() => handleSelectModel('')}
              className={`!min-h-0 w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs transition-colors cursor-pointer ${
                value === ''
                  ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 font-semibold'
                  : 'text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
              }`}
            >
              <span className="truncate">
                Mặc định{' '}
                {defaultModel
                  ? `(${getCompactModelName(defaultModel, displayNames)})`
                  : ''}
              </span>
              {value === '' && <Check className="w-3.5 h-3.5 shrink-0" />}
            </button>

            {allOptions.map((m) => {
              const selected = value === m
              const supportsThink = getSupportedThinkingLevels(m).length > 1
              const cleanName = getCompactModelName(m, displayNames)
              const fullLabel = formatModelOptionLabel(m, displayNames)
              const hasSeparateId =
                cleanName.toLowerCase() !== m.toLowerCase()
              return (
                <button
                  key={m}
                  type="button"
                  title={fullLabel}
                  onClick={() => handleSelectModel(m)}
                  className={`!min-h-0 w-full flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg text-left text-xs transition-colors cursor-pointer ${
                    selected
                      ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 font-semibold'
                      : 'text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <span className="truncate min-w-0">
                    {hasSeparateId ? (
                      <>
                        <span>{cleanName}</span>
                        <span className="text-[10.5px] font-mono opacity-60">
                          {' · '}
                          {m}
                        </span>
                      </>
                    ) : (
                      <span className="font-mono">{m}</span>
                    )}
                  </span>
                  <span className="flex items-center gap-1 shrink-0">
                    {supportsThink && (
                      <Brain
                        className="w-3 h-3 text-violet-500"
                        aria-label="Hỗ trợ cấp độ suy nghĩ"
                      />
                    )}
                    {selected && <Check className="w-3.5 h-3.5" />}
                  </span>
                </button>
              )
            })}

            {showCustomRow ? (
              <div className="flex items-center gap-1 pt-1 px-1">
                <input
                  type="text"
                  autoFocus
                  value={customInput}
                  onChange={(e) => setCustomInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      const trimmed = customInput.trim()
                      if (trimmed) handleSelectModel(trimmed)
                      setShowCustomRow(false)
                    }
                  }}
                  placeholder="vd: gemini-3.8-flash"
                  className="flex-1 min-w-0 !min-h-0 px-2 py-1 rounded-lg border border-indigo-300 dark:border-indigo-500/50 bg-white dark:bg-zinc-950 text-xs font-mono text-slate-800 dark:text-zinc-100 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    const trimmed = customInput.trim()
                    if (trimmed) handleSelectModel(trimmed)
                    setShowCustomRow(false)
                  }}
                  className="!min-h-0 px-2 py-1 rounded-lg bg-indigo-600 text-white text-[11px] font-semibold cursor-pointer"
                >
                  OK
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setCustomInput(value)
                  setShowCustomRow(true)
                }}
                className="!min-h-0 w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Nhập mã model tùy chỉnh...
              </button>
            )}
          </div>

          {/* Thinking Level Selector */}
          {onChangeThinkingLevel && (
            <div className="px-2.5 py-2.5 border-t border-slate-100 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-slate-700 dark:text-zinc-300 flex items-center gap-1">
                  <Brain className="w-3.5 h-3.5 text-violet-500" />
                  Mức suy nghĩ
                </span>
                <span className="text-[10px] text-slate-500 dark:text-zinc-400">
                  {THINKING_LEVEL_META[effectiveThinking]?.label}
                </span>
              </div>
              {supportedLevels.length > 1 ? (
                <div
                  data-thinking-level-grid="1"
                  className="grid grid-cols-3 gap-1"
                >
                  {supportedLevels.map((lvl) => {
                    const active = effectiveThinking === lvl
                    const meta = THINKING_LEVEL_META[lvl]
                    return (
                      <button
                        key={lvl}
                        type="button"
                        title={`${meta.label}: ${meta.desc}`}
                        onClick={() =>
                          onChangeThinkingLevel(lvl === defaultThinking ? '' : lvl)
                        }
                        className={`!min-h-0 px-1 py-1 rounded-lg text-[10.5px] leading-tight font-medium border text-center whitespace-nowrap transition-colors cursor-pointer ${
                          active
                            ? 'bg-violet-600 text-white border-violet-600 shadow-xs'
                            : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-700 hover:border-violet-300 dark:hover:border-violet-500/50'
                        }`}
                      >
                        {POPOVER_THINKING_LABEL[lvl]}
                      </button>
                    )
                  })}
                </div>
              ) : (
                <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                  Model này chạy ở chế độ suy luận tự động.
                </p>
              )}
            </div>
          )}
        </div>,
        document.body,
      )
    : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-label={`Chọn model cho ${taskKey}`}
        aria-expanded={open}
        title={`Model: ${triggerFullLabel} · Mức suy nghĩ: ${THINKING_LEVEL_META[effectiveThinking]?.label ?? 'Tự động'}`}
        className={
          variant === 'sidebar'
            ? 'w-full !min-h-0 flex items-center gap-2 px-2.5 py-2 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/70 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors cursor-pointer text-left'
            : `inline-flex !min-h-0 items-center gap-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:border-indigo-300 transition-colors cursor-pointer ${
                compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs'
              }`
        }
      >
        <Cpu className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
        <span className="flex-1 min-w-0 truncate text-xs font-medium text-slate-700 dark:text-zinc-200">
          {triggerLabel}
        </span>
        {shortThinkingBadge && (
          <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300 text-[10px] font-semibold">
            {shortThinkingBadge}
          </span>
        )}
        <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
      </button>
      {popover}
    </>
  )
}
