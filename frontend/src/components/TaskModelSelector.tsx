import { Cpu } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fetchTaskModels } from '../lib/api'
import { getCached, setCached } from '../lib/viewCache'
import {
  formatModelOptionLabel,
  RECOMMENDED_MODEL_IDS,
  type TaskModelKey,
  type TaskModelsResponse,
} from '../types'

interface TaskModelSelectorProps {
  taskKey: TaskModelKey
  value: string
  onChange: (modelId: string) => void
  compact?: boolean
  variant?: 'default' | 'sidebar'
}

const CUSTOM_SENTINEL = '__custom__'

export function TaskModelSelector({
  taskKey,
  value,
  onChange,
  compact = false,
  variant = 'default',
}: TaskModelSelectorProps) {
  const cachedTaskModels = getCached<TaskModelsResponse>('task-models:all')
  const [defaultModel, setDefaultModel] = useState<string>(
    () => cachedTaskModels?.tasks?.[taskKey]?.primary ?? '',
  )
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
  const [customMode, setCustomMode] = useState(false)
  const [customInput, setCustomInput] = useState('')

  useEffect(() => {
    const cached = getCached<TaskModelsResponse>('task-models:all')
    if (cached) {
      const assigned = cached.tasks?.[taskKey]
      if (assigned?.primary) {
        setDefaultModel(assigned.primary)
      }
      const merged = Array.from(
        new Set([...(cached.available_models ?? []), ...RECOMMENDED_MODEL_IDS]),
      )
      setOptions(merged)
      return
    }
    let active = true
    fetchTaskModels()
      .then((res) => {
        setCached('task-models:all', res)
        if (!active) return
        const assigned = res.tasks?.[taskKey]
        if (assigned?.primary) {
          setDefaultModel(assigned.primary)
        }
        const merged = Array.from(
          new Set([...(res.available_models ?? []), ...RECOMMENDED_MODEL_IDS]),
        )
        setOptions(merged)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [taskKey])

  const allOptions =
    value && !options.includes(value) ? [value, ...options] : options

  if (customMode) {
    return (
      <div
        className={`flex items-center gap-1 rounded-xl border border-indigo-300 dark:border-indigo-500/40 bg-white dark:bg-zinc-900 ${
          variant === 'sidebar'
            ? 'w-full px-2.5 py-1.5 text-xs'
            : compact
              ? 'inline-flex px-2 py-0.5 text-[11px]'
              : 'inline-flex px-2.5 py-1 text-xs'
        }`}
      >
        <Cpu className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
        <input
          type="text"
          autoFocus
          value={customInput}
          onChange={(e) => setCustomInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              const trimmed = customInput.trim()
              if (trimmed) onChange(trimmed)
              setCustomMode(false)
            } else if (e.key === 'Escape') {
              setCustomMode(false)
            }
          }}
          placeholder="Nhập mã Model..."
          className="flex-1 min-w-0 bg-transparent font-mono focus:outline-none text-slate-800 dark:text-zinc-100"
        />
        <button
          type="button"
          onClick={() => {
            const trimmed = customInput.trim()
            if (trimmed) onChange(trimmed)
            setCustomMode(false)
          }}
          className="!min-h-0 px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-semibold cursor-pointer shrink-0"
        >
          OK
        </button>
        <button
          type="button"
          onClick={() => setCustomMode(false)}
          className="!min-h-0 px-1 text-slate-400 hover:text-slate-600 text-[10px] cursor-pointer shrink-0"
        >
          Hủy
        </button>
      </div>
    )
  }

  const effectiveLabel = value || defaultModel || 'Mặc định'

  if (variant === 'sidebar') {
    return (
      <div
        className="w-full flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/70 hover:border-indigo-300 dark:hover:border-indigo-500/40 transition-colors"
        title={`Chọn nhanh Model AI (${effectiveLabel}) — để Mặc định sẽ dùng cấu hình trong Cài đặt`}
      >
        <Cpu className="w-4 h-4 text-indigo-500 shrink-0" />
        <select
          aria-label={`Chọn model cho ${taskKey}`}
          value={value}
          onChange={(e) => {
            if (e.target.value === CUSTOM_SENTINEL) {
              setCustomInput(value)
              setCustomMode(true)
              return
            }
            onChange(e.target.value)
          }}
          className="flex-1 min-w-0 !min-h-0 bg-transparent text-xs font-medium text-slate-700 dark:text-zinc-200 truncate focus:outline-none cursor-pointer"
        >
          <option value="" className="bg-white dark:bg-zinc-900">
            {defaultModel || 'Model mặc định'}
          </option>
          {allOptions.map((m) => (
            <option key={m} value={m} className="bg-white dark:bg-zinc-900">
              {formatModelOptionLabel(m)}
            </option>
          ))}
          <option value={CUSTOM_SENTINEL} className="bg-white dark:bg-zinc-900">
            + Nhập mã model mới...
          </option>
        </select>
      </div>
    )
  }

  return (
    <div
      className={`inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 ${
        compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs'
      }`}
      title="Đổi nhanh Model AI cho riêng lần chạy này (để Mặc định sẽ dùng cấu hình theo tác vụ trong Cài đặt)"
    >
      <Cpu className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
      <select
        aria-label={`Chọn model cho ${taskKey}`}
        value={value}
        onChange={(e) => {
          if (e.target.value === CUSTOM_SENTINEL) {
            setCustomInput(value)
            setCustomMode(true)
            return
          }
          onChange(e.target.value)
        }}
        className="bg-transparent text-slate-700 dark:text-zinc-200 font-medium focus:outline-none cursor-pointer max-w-[230px]"
      >
        <option value="" className="bg-white dark:bg-zinc-900">
          Mặc định{defaultModel ? ` (${defaultModel})` : ''}
        </option>
        {allOptions.map((m) => (
          <option key={m} value={m} className="bg-white dark:bg-zinc-900">
            {formatModelOptionLabel(m)}
          </option>
        ))}
        <option value={CUSTOM_SENTINEL} className="bg-white dark:bg-zinc-900">
          + Nhập mã model mới...
        </option>
      </select>
    </div>
  )
}
