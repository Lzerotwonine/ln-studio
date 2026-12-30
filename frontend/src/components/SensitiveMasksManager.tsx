import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckSquare,
  FileText,
  Globe,
  Layers,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  bulkDeleteSensitiveMasks,
  bulkImportSensitiveMasks,
  bulkUpdateSensitiveMasks,
  createSensitiveMask,
  deleteSensitiveMask,
  extractErrorMessage,
  fetchAllSensitiveMasks,
  fetchSeriesList,
  seedDefaultSensitiveMasks,
  updateSensitiveMask,
} from '../lib/api'
import type { MaskSourceLang, SensitiveMaskItem, Series } from '../types'

interface SensitiveMasksManagerProps {
  defaultSeries?: Series | null
  fillViewport?: boolean
}

type SortKey = 'raw_phrase' | 'safe_replacement' | 'source_lang' | 'scope'
type SortDir = 'asc' | 'desc'

const LANG_OPTIONS: Array<{ value: MaskSourceLang; label: string }> = [
  { value: 'all', label: 'Mọi ngôn ngữ' },
  { value: 'ja', label: 'Tiếng Nhật' },
  { value: 'zh', label: 'Tiếng Trung' },
  { value: 'ko', label: 'Tiếng Hàn' },
  { value: 'en', label: 'Tiếng Anh' },
]

const LANG_SHORT: Record<string, string> = {
  all: 'Tất cả',
  ja: 'Nhật',
  zh: 'Trung',
  ko: 'Hàn',
  en: 'Anh',
}

export function SensitiveMasksManager({
  defaultSeries = null,
  fillViewport = false,
}: SensitiveMasksManagerProps) {
  const [seriesList, setSeriesList] = useState<Series[]>([])
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'series'>(
    defaultSeries ? 'series' : 'all',
  )
  const [filterSeriesId, setFilterSeriesId] = useState<number | null>(
    defaultSeries?.id ?? null,
  )
  const [langFilter, setLangFilter] = useState<MaskSourceLang>('all')
  const [search, setSearch] = useState('')
  const [masks, setMasks] = useState<SensitiveMaskItem[]>([])
  const [loading, setLoading] = useState(false)

  // Sort state
  const [sortBy, setSortBy] = useState<SortKey>('raw_phrase')
  const [sortDir, setSortDir] = useState<SortDir>('asc')

  // Excel/Explorer multi-select state
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [anchorIdx, setAnchorIdx] = useState<number | null>(null)
  const [bulkActionBusy, setBulkActionBusy] = useState(false)
  const [bulkTargetLang, setBulkTargetLang] = useState<MaskSourceLang>('ja')
  const [bulkTargetScope, setBulkTargetScope] = useState<'global' | 'series'>(
    'global',
  )

  // Add single form
  const [newRaw, setNewRaw] = useState('')
  const [newRep, setNewRep] = useState('')
  const [newLang, setNewLang] = useState<MaskSourceLang>('ja')
  const [newScope, setNewScope] = useState<'global' | 'series'>(
    defaultSeries ? 'series' : 'global',
  )

  // Bulk import modal
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkText, setBulkText] = useState('')
  const [bulkLang, setBulkLang] = useState<MaskSourceLang>('ja')
  const [bulkScope, setBulkScope] = useState<'global' | 'series'>('global')
  const [bulkBusy, setBulkBusy] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!bulkOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !bulkBusy) setBulkOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [bulkOpen, bulkBusy])

  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  const notify = (msg: string) => {
    setToastMsg(msg)
    window.setTimeout(() => {
      setToastMsg((curr) => (curr === msg ? null : curr))
    }, 5000)
  }

  useEffect(() => {
    fetchSeriesList()
      .then((list) => {
        setSeriesList(list)
        if (!filterSeriesId && list.length > 0) {
          setFilterSeriesId(defaultSeries?.id ?? list[0].id)
        }
      })
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadMasks = useCallback(async () => {
    setLoading(true)
    setErrorMsg(null)
    try {
      const data = await fetchAllSensitiveMasks({
        only_global: scopeFilter === 'global',
        series_id:
          scopeFilter === 'series' && filterSeriesId ? filterSeriesId : null,
        include_global: scopeFilter === 'all',
        source_lang: langFilter === 'all' ? null : langFilter,
        search,
      })
      setMasks(data)
      setSelectedIds(new Set())
      setAnchorIdx(null)
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [scopeFilter, filterSeriesId, langFilter, search])

  useEffect(() => {
    void loadMasks()
  }, [loadMasks])

  const seriesNameById = useMemo(
    () => new Map(seriesList.map((s) => [s.id, s.title])),
    [seriesList],
  )

  const sortedMasks = useMemo(() => {
    const arr = [...masks]
    const dir = sortDir === 'asc' ? 1 : -1
    arr.sort((a, b) => {
      let va = ''
      let vb = ''
      if (sortBy === 'raw_phrase') {
        va = a.raw_phrase
        vb = b.raw_phrase
      } else if (sortBy === 'safe_replacement') {
        va = a.safe_replacement
        vb = b.safe_replacement
      } else if (sortBy === 'source_lang') {
        va = a.source_lang || 'all'
        vb = b.source_lang || 'all'
      } else {
        va =
          a.series_id === null
            ? '0_Toàn cục'
            : `1_${seriesNameById.get(a.series_id) || a.series_id}`
        vb =
          b.series_id === null
            ? '0_Toàn cục'
            : `1_${seriesNameById.get(b.series_id) || b.series_id}`
      }
      return va.localeCompare(vb, 'vi', { sensitivity: 'base' }) * dir
    })
    return arr
  }, [masks, sortBy, sortDir, seriesNameById])

  const toggleSort = (col: SortKey) => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortBy(col)
      setSortDir('asc')
    }
  }

  const renderSortIcon = (col: SortKey) => {
    if (sortBy !== col) {
      return <ArrowUpDown className="w-3 h-3 opacity-40" />
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
    ) : (
      <ArrowDown className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
    )
  }

  // Excel / Explorer multi-select handler
  const handleRowClick = (
    idx: number,
    id: number,
    e: React.MouseEvent<HTMLElement>,
  ) => {
    const target = e.target as HTMLElement
    if (
      target.tagName === 'INPUT' &&
      (target as HTMLInputElement).type === 'text'
    ) {
      return
    }
    if (target.closest('button')) return

    const ctrl = e.ctrlKey || e.metaKey
    const shift = e.shiftKey

    if (shift && anchorIdx !== null) {
      const start = Math.min(anchorIdx, idx)
      const end = Math.max(anchorIdx, idx)
      const rangeIds = sortedMasks.slice(start, end + 1).map((m) => m.id)
      setSelectedIds((prev) => {
        const next = ctrl ? new Set(prev) : new Set<number>()
        rangeIds.forEach((rid) => next.add(rid))
        return next
      })
    } else if (ctrl) {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      setAnchorIdx(idx)
    } else {
      setSelectedIds(new Set([id]))
      setAnchorIdx(idx)
    }
  }

  const toggleCheckbox = (idx: number, id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setAnchorIdx(idx)
  }

  const allFilteredSelected =
    sortedMasks.length > 0 && selectedIds.size === sortedMasks.length

  const handleToggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      setSelectedIds(new Set())
      setAnchorIdx(null)
    } else {
      setSelectedIds(new Set(sortedMasks.map((m) => m.id)))
    }
  }

  // ---------- CRUD & Bulk Actions ----------

  const handleAddOne = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newRaw.trim() || !newRep.trim()) return
    setErrorMsg(null)
    try {
      await createSensitiveMask({
        series_id: newScope === 'series' ? filterSeriesId : null,
        source_lang: newLang,
        raw_phrase: newRaw.trim(),
        safe_replacement: newRep.trim(),
      })
      setNewRaw('')
      setNewRep('')
      notify('Đã lưu quy tắc che từ nhạy cảm.')
      await loadMasks()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    }
  }

  const handleBulkImport = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!bulkText.trim()) return
    setBulkBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkImportSensitiveMasks({
        text: bulkText,
        series_id: bulkScope === 'series' ? filterSeriesId : null,
        source_lang: bulkLang,
      })
      notify(
        `Đã nhập hàng loạt: +${res.imported} mới, cập nhật ${res.updated}${res.skipped > 0 ? `, bỏ qua ${res.skipped} dòng sai định dạng` : ''}.`,
      )
      setBulkOpen(false)
      setBulkText('')
      await loadMasks()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleSeedDefault = async () => {
    setBulkBusy(true)
    setErrorMsg(null)
    try {
      const res = await seedDefaultSensitiveMasks()
      notify(
        `Đã nạp bộ từ mẫu Tiếng Nhật: +${res.imported} mới, cập nhật ${res.updated}${res.skipped > 0 ? ` (bỏ qua ${res.skipped} dòng thiếu dấu =)` : ''}.`,
      )
      await loadMasks()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleUploadTxt = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const text = await file.text()
    setBulkText(text)
  }

  const handleBulkChangeLang = async () => {
    if (selectedIds.size === 0) return
    setBulkActionBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkUpdateSensitiveMasks({
        mask_ids: Array.from(selectedIds),
        source_lang: bulkTargetLang,
      })
      notify(
        `Đã đổi ngôn ngữ cho ${res.updated} quy tắc sang ${LANG_SHORT[bulkTargetLang] || bulkTargetLang}.`,
      )
      await loadMasks()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkActionBusy(false)
    }
  }

  const handleBulkChangeScope = async () => {
    if (selectedIds.size === 0) return
    const targetSeriesId =
      bulkTargetScope === 'series'
        ? (defaultSeries?.id ?? filterSeriesId)
        : null
    if (bulkTargetScope === 'series' && !targetSeriesId) {
      setErrorMsg('Chưa có bộ truyện nào để chuyển phạm vi.')
      return
    }
    setBulkActionBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkUpdateSensitiveMasks({
        mask_ids: Array.from(selectedIds),
        update_scope: true,
        series_id: targetSeriesId,
      })
      notify(
        `Đã chuyển phạm vi ${res.updated} quy tắc sang ${
          targetSeriesId === null
            ? 'Toàn cục'
            : seriesNameById.get(targetSeriesId) || `Truyện #${targetSeriesId}`
        }${res.merged > 0 ? ` (gộp ${res.merged} từ trùng)` : ''}.`,
      )
      await loadMasks()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkActionBusy(false)
    }
  }

  const handleBulkDelete = async () => {
    if (selectedIds.size === 0) return
    if (
      !window.confirm(
        `Xóa vĩnh viễn ${selectedIds.size} quy tắc che từ nhạy cảm đang chọn?`,
      )
    ) {
      return
    }
    setBulkActionBusy(true)
    setErrorMsg(null)
    try {
      const res = await bulkDeleteSensitiveMasks(Array.from(selectedIds))
      notify(`Đã xóa ${res.deleted} quy tắc che từ nhạy cảm.`)
      await loadMasks()
    } catch (err) {
      setErrorMsg(extractErrorMessage(err))
    } finally {
      setBulkActionBusy(false)
    }
  }

  const targetSeriesLabel =
    defaultSeries?.title ||
    (filterSeriesId ? seriesNameById.get(filterSeriesId) : null) ||
    'Truyện hiện tại'

  return (
    <div
      data-sensitive-masks-manager={fillViewport ? 'locked' : 'inline'}
      className={
        fillViewport
          ? 'flex-1 min-h-0 flex flex-col gap-3'
          : 'space-y-4 pb-16'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-rose-500" />
            Kho từ nhạy cảm ({sortedMasks.length})
          </h3>
          <p className="text-xs text-slate-500 dark:text-zinc-400">
            Dùng cho Tự che từ nhạy cảm trước khi dịch và xử lý chương bị bộ lọc
            chặn. Hỗ trợ chọn nhiều dòng bằng Click, Shift + Click, Ctrl + Click.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={bulkBusy}
            onClick={() => void handleSeedDefault()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-45"
          >
            <Sparkles className="w-3.5 h-3.5 text-amber-500" />
            Nạp bộ từ mẫu Nhật
          </button>

          <button
            type="button"
            onClick={() => setBulkOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5" />
            Nhập / Dán hàng loạt
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {toastMsg && (
        <div className="px-3.5 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs font-medium">
          {toastMsg}
        </div>
      )}

      {/* Quick Add Form */}
      <form
        onSubmit={handleAddOne}
        className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3.5 grid grid-cols-1 md:grid-cols-12 gap-2 items-center text-xs"
      >
        <input
          type="text"
          required
          value={newRaw}
          onChange={(e) => setNewRaw(e.target.value)}
          placeholder="Cụm từ gốc..."
          className="md:col-span-3 px-3 py-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
        />
        <input
          type="text"
          required
          value={newRep}
          onChange={(e) => setNewRep(e.target.value)}
          placeholder="Cụm thay thế nhẹ..."
          className="md:col-span-3 px-3 py-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
        />
        <select
          aria-label="Ngôn ngữ quy tắc mới"
          value={newLang}
          onChange={(e) => setNewLang(e.target.value as MaskSourceLang)}
          className="md:col-span-2 px-2.5 py-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
        >
          {LANG_OPTIONS.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Phạm vi quy tắc mới"
          value={newScope}
          onChange={(e) => setNewScope(e.target.value as 'global' | 'series')}
          className="md:col-span-2 px-2.5 py-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
        >
          <option value="global">Toàn cục</option>
          {filterSeriesId && <option value="series">Riêng truyện</option>}
        </select>
        <button
          type="submit"
          className="md:col-span-2 inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg font-semibold bg-slate-900 dark:bg-zinc-100 text-white dark:text-zinc-900 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          Thêm
        </button>
      </form>

      {/* Filter Bar + Select All Filtered */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <div className="inline-flex rounded-lg bg-slate-100 dark:bg-zinc-950 p-1 font-medium">
          {(
            [
              ['all', 'Tất cả'],
              ['global', 'Toàn cục'],
              ['series', 'Riêng truyện'],
            ] as const
          ).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              onClick={() => setScopeFilter(val)}
              className={`px-2.5 py-1 rounded-md cursor-pointer ${
                scopeFilter === val
                  ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                  : 'text-slate-500 dark:text-zinc-400'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>

        {scopeFilter === 'series' && seriesList.length > 0 && (
          <select
            aria-label="Chọn bộ truyện lọc kho nhạy cảm"
            value={filterSeriesId ?? ''}
            onChange={(e) => setFilterSeriesId(Number(e.target.value) || null)}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            {seriesList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        )}

        <select
          aria-label="Lọc ngôn ngữ từ nhạy cảm"
          value={langFilter}
          onChange={(e) => setLangFilter(e.target.value as MaskSourceLang)}
          className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
        >
          {LANG_OPTIONS.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
        </select>

        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm từ gốc hoặc cụm thay thế..."
            className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          />
        </div>

        {sortedMasks.length > 0 && (
          <button
            type="button"
            onClick={handleToggleSelectAllFiltered}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border font-medium cursor-pointer ${
              allFilteredSelected
                ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-indigo-400'
            }`}
          >
            <CheckSquare className="w-3.5 h-3.5" />
            {allFilteredSelected
              ? 'Bỏ chọn tất cả'
              : `Chọn tất cả ${sortedMasks.length} kết quả đang lọc`}
          </button>
        )}
      </div>

      {/* Sortable Multi-Select Table */}
      <div
        className={
          fillViewport
            ? 'flex-1 min-h-0 flex flex-col rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden'
            : 'rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden'
        }
      >
        <div
          className={
            fillViewport
              ? 'flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable]'
              : 'max-h-[430px] overflow-y-auto'
          }
        >
          <table className="w-full text-left text-xs border-collapse select-none">
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-zinc-950 text-slate-500 dark:text-zinc-400 uppercase text-[11px] border-b border-slate-200 dark:border-zinc-800">
              <tr>
                <th className="w-9 px-2.5 py-2 text-center">
                  <input
                    type="checkbox"
                    aria-label="Chọn tất cả dòng hiển thị"
                    checked={allFilteredSelected}
                    onChange={handleToggleSelectAllFiltered}
                    className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                  />
                </th>
                <th className="px-3 py-2 font-semibold">
                  <button
                    type="button"
                    onClick={() => toggleSort('raw_phrase')}
                    className="inline-flex items-center gap-1 uppercase hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    Cụm từ gốc {renderSortIcon('raw_phrase')}
                  </button>
                </th>
                <th className="px-3 py-2 font-semibold">
                  <button
                    type="button"
                    onClick={() => toggleSort('safe_replacement')}
                    className="inline-flex items-center gap-1 uppercase hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    Cụm thay thế {renderSortIcon('safe_replacement')}
                  </button>
                </th>
                <th className="px-2.5 py-2 font-semibold w-28">
                  <button
                    type="button"
                    onClick={() => toggleSort('source_lang')}
                    className="inline-flex items-center gap-1 uppercase hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    Ngôn ngữ {renderSortIcon('source_lang')}
                  </button>
                </th>
                <th className="px-2.5 py-2 font-semibold w-40">
                  <button
                    type="button"
                    onClick={() => toggleSort('scope')}
                    className="inline-flex items-center gap-1 uppercase hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                  >
                    Phạm vi {renderSortIcon('scope')}
                  </button>
                </th>
                <th className="w-10 px-2 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
              {loading ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-slate-400">
                    Đang tải kho từ nhạy cảm...
                  </td>
                </tr>
              ) : sortedMasks.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-slate-400">
                    Chưa có quy tắc nào. Bấm{' '}
                    <strong>Nạp bộ từ mẫu Nhật</strong> hoặc{' '}
                    <strong>Nhập / Dán hàng loạt</strong> để khởi tạo nhanh.
                  </td>
                </tr>
              ) : (
                sortedMasks.map((m, idx) => {
                  const isSelected = selectedIds.has(m.id)
                  return (
                    <tr
                      key={m.id}
                      onClick={(e) => handleRowClick(idx, m.id, e)}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-indigo-50/80 dark:bg-indigo-500/15'
                          : 'hover:bg-slate-50/70 dark:hover:bg-zinc-800/40'
                      }`}
                    >
                      <td
                        className="px-2.5 py-2 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleCheckbox(idx, m.id)}
                          aria-label={`Chọn quy tắc ${m.raw_phrase}`}
                          className="rounded border-slate-300 text-indigo-600 cursor-pointer"
                        />
                      </td>
                      <td className="px-3 py-2 font-semibold text-slate-900 dark:text-zinc-100">
                        {m.raw_phrase}
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="text"
                          defaultValue={m.safe_replacement}
                          onBlur={(e) => {
                            const next = e.target.value.trim()
                            if (next && next !== m.safe_replacement) {
                              void updateSensitiveMask(m.id, {
                                safe_replacement: next,
                              }).then(() => loadMasks())
                            }
                          }}
                          className="w-full px-2 py-1 rounded border border-transparent hover:border-slate-200 dark:hover:border-zinc-700 focus:border-indigo-500 bg-transparent focus:bg-white dark:focus:bg-zinc-950 focus:outline-none select-text"
                        />
                      </td>
                      <td className="px-2.5 py-2">
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] font-semibold text-slate-700 dark:text-zinc-200">
                          {LANG_SHORT[m.source_lang || 'all'] || m.source_lang}
                        </span>
                      </td>
                      <td className="px-2.5 py-2 text-[11px] text-slate-500 dark:text-zinc-400 truncate max-w-[155px]">
                        {m.series_id === null
                          ? 'Toàn cục'
                          : seriesNameById.get(m.series_id) ||
                            `Truyện #${m.series_id}`}
                      </td>
                      <td className="px-2 py-2 text-center">
                        <button
                          type="button"
                          title="Xóa quy tắc"
                          onClick={(e) => {
                            e.stopPropagation()
                            void deleteSensitiveMask(m.id).then(() =>
                              loadMasks(),
                            )
                          }}
                          className="p-1 rounded text-slate-400 hover:text-rose-600 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Floating Bottom Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div className="sticky bottom-3 z-20 mx-auto max-w-4xl rounded-2xl border border-indigo-300 dark:border-indigo-500/40 bg-slate-900 dark:bg-zinc-950 text-white shadow-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 font-semibold">
            <span className="px-2 py-0.5 rounded-full bg-indigo-500 text-white font-mono">
              {selectedIds.size}
            </span>
            <span>quy tắc đang chọn</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Bulk Language */}
            <div className="inline-flex items-center gap-1 bg-white/10 rounded-lg p-1">
              <Globe className="w-3.5 h-3.5 text-sky-300 ml-1" />
              <select
                aria-label="Ngôn ngữ áp dụng hàng loạt"
                value={bulkTargetLang}
                onChange={(e) =>
                  setBulkTargetLang(e.target.value as MaskSourceLang)
                }
                className="bg-transparent text-white text-xs focus:outline-none cursor-pointer pr-1"
              >
                {LANG_OPTIONS.map((l) => (
                  <option
                    key={l.value}
                    value={l.value}
                    className="text-slate-900"
                  >
                    {l.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={bulkActionBusy}
                onClick={() => void handleBulkChangeLang()}
                className="px-2 py-1 rounded-md bg-sky-600 hover:bg-sky-500 disabled:opacity-50 font-semibold cursor-pointer"
              >
                Đổi ngôn ngữ
              </button>
            </div>

            {/* Bulk Scope */}
            <div className="inline-flex items-center gap-1 bg-white/10 rounded-lg p-1">
              <Layers className="w-3.5 h-3.5 text-emerald-300 ml-1" />
              <select
                aria-label="Phạm vi áp dụng hàng loạt"
                value={bulkTargetScope}
                onChange={(e) =>
                  setBulkTargetScope(e.target.value as 'global' | 'series')
                }
                className="bg-transparent text-white text-xs focus:outline-none cursor-pointer pr-1 max-w-[150px]"
              >
                <option value="global" className="text-slate-900">
                  Toàn cục
                </option>
                {(defaultSeries?.id ?? filterSeriesId) && (
                  <option value="series" className="text-slate-900">
                    Riêng: {targetSeriesLabel}
                  </option>
                )}
              </select>
              <button
                type="button"
                disabled={bulkActionBusy}
                onClick={() => void handleBulkChangeScope()}
                className="px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 font-semibold cursor-pointer"
              >
                Đổi phạm vi
              </button>
            </div>

            {/* Bulk Delete */}
            <button
              type="button"
              disabled={bulkActionBusy}
              onClick={() => void handleBulkDelete()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 font-semibold cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xóa hàng loạt
            </button>

            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set())
                setAnchorIdx(null)
              }}
              className="px-2 py-1.5 text-slate-300 hover:text-white cursor-pointer"
            >
              Bỏ chọn
            </button>
          </div>
        </div>
      )}

      {/* Bulk Import Modal (3-tier fixed header/body/footer + Esc/backdrop) */}
      {bulkOpen && (
        <div
          onClick={() => {
            if (!bulkBusy) setBulkOpen(false)
          }}
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleBulkImport}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-zinc-100">
                  Nhập / Dán hàng loạt từ nhạy cảm
                </h3>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  Mỗi dòng 1 cặp theo định dạng <code>từ gốc = từ thay thế</code>
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!bulkBusy) setBulkOpen(false)
                }}
                aria-label="Đóng"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-600 dark:text-zinc-300 mb-1">
                    Phạm vi lưu
                  </label>
                  <select
                    value={bulkScope}
                    onChange={(e) =>
                      setBulkScope(e.target.value as 'global' | 'series')
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    <option value="global">Toàn cục (áp dụng mọi truyện)</option>
                    {filterSeriesId && (
                      <option value="series">
                        Riêng truyện (
                        {seriesNameById.get(filterSeriesId) ||
                          `#${filterSeriesId}`}
                        )
                      </option>
                    )}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-600 dark:text-zinc-300 mb-1">
                    Ngôn ngữ áp dụng
                  </label>
                  <select
                    value={bulkLang}
                    onChange={(e) =>
                      setBulkLang(e.target.value as MaskSourceLang)
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    {LANG_OPTIONS.map((l) => (
                      <option key={l.value} value={l.value}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="font-semibold text-slate-600 dark:text-zinc-300">
                    Nội dung danh sách *
                  </label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".txt,.tsv,.csv"
                    onChange={(e) => void handleUploadTxt(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 hover:underline font-semibold cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Nạp từ tệp .txt
                  </button>
                </div>
                <textarea
                  rows={10}
                  required
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder={'幼女 = bé gái\n少女 = thiếu nữ\n全裸 = khỏa thân'}
                  className="w-full resize-y p-3 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs leading-relaxed"
                />
              </div>
            </div>

            <div className="shrink-0 px-6 py-4 border-t border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 flex justify-end gap-2 text-xs">
              <button
                type="button"
                onClick={() => {
                  if (!bulkBusy) setBulkOpen(false)
                }}
                className="px-4 py-2 rounded-xl font-medium text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={bulkBusy || !bulkText.trim()}
                className="px-5 py-2 rounded-xl font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white cursor-pointer"
              >
                {bulkBusy ? 'Đang nhập...' : 'Nhập vào Kho từ nhạy cảm'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
