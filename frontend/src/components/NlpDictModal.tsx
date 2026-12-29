import { History, Loader2, RotateCcw, Save, SlidersHorizontal, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import {
  extractErrorMessage,
  fetchNlpDict,
  rollbackNlpDict,
  saveNlpDict,
} from '../lib/api'
import type { NlpDictStateResponse, SourceLang } from '../types'
import { LANG_META } from '../types'

interface NlpDictModalProps {
  lang: SourceLang
  seriesId: number | null
  seriesTitle?: string
  onClose: () => void
  onSaved?: (msg: string) => void
}

function parseEntryList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  )
}

export function NlpDictModal({
  lang,
  seriesId,
  seriesTitle,
  onClose,
  onSaved,
}: NlpDictModalProps) {
  const [scope, setScope] = useState<'series' | 'global'>(
    seriesId ? 'series' : 'global',
  )
  const [state, setState] = useState<NlpDictStateResponse | null>(null)
  const [headsText, setHeadsText] = useState('')
  const [stopsText, setStopsText] = useState('')
  const [note, setNote] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const effectiveSeriesId = scope === 'series' ? seriesId : null

  const loadState = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetchNlpDict(lang, effectiveSeriesId)
      setState(res)
      setHeadsText((res.custom_heads ?? []).join('\n'))
      setStopsText((res.custom_stopwords ?? []).join('\n'))
    } catch (err) {
      setError(extractErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [lang, effectiveSeriesId])

  useEffect(() => {
    void loadState()
  }, [loadState])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      const res = await saveNlpDict({
        lang,
        series_id: effectiveSeriesId,
        custom_heads: parseEntryList(headsText),
        custom_stopwords: parseEntryList(stopsText),
        note: note.trim(),
      })
      setState(res)
      setHeadsText(res.custom_heads.join('\n'))
      setStopsText(res.custom_stopwords.join('\n'))
      setNote('')
      onSaved?.(
        `Đã lưu từ điển tách từ (${scope === 'series' ? 'Riêng truyện' : 'Toàn cục'} · ${LANG_META[lang].label}).`,
      )
    } catch (err) {
      setError(extractErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleRollback = async (versionId?: number | null, toDefault = false) => {
    const confirmMsg = toDefault
      ? 'Khôi phục từ điển tách từ phạm vi này về mặc định (xóa các mục bổ sung)?'
      : 'Khôi phục từ điển tách từ về phiên bản đã chọn?'
    if (!window.confirm(confirmMsg)) return
    setSaving(true)
    setError(null)
    try {
      const res = await rollbackNlpDict({
        lang,
        series_id: effectiveSeriesId,
        version_id: versionId ?? null,
        to_default: toDefault,
      })
      setState(res)
      setHeadsText(res.custom_heads.join('\n'))
      setStopsText(res.custom_stopwords.join('\n'))
      onSaved?.(
        toDefault
          ? 'Đã khôi phục từ điển tách từ về mặc định.'
          : 'Đã khôi phục phiên bản từ điển tách từ.',
      )
    } catch (err) {
      setError(extractErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <SlidersHorizontal className="w-4 h-4 text-indigo-500 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 truncate">
                Từ điển tách từ mở rộng · {LANG_META[lang].label}
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                Bổ sung hậu tố/cụm ưu tiên hoặc từ dừng loại trừ có lưu lịch sử để khôi phục bất kỳ lúc nào.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {/* Scope switch */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-xl bg-slate-100 dark:bg-zinc-950 p-1">
              {seriesId !== null && (
                <button
                  type="button"
                  onClick={() => setScope('series')}
                  className={`px-3 py-1.5 rounded-lg font-semibold transition-colors cursor-pointer ${
                    scope === 'series'
                      ? 'bg-white dark:bg-zinc-800 text-indigo-600 dark:text-indigo-300 shadow-xs'
                      : 'text-slate-500 dark:text-zinc-400'
                  }`}
                >
                  Riêng truyện{seriesTitle ? ` (${seriesTitle.slice(0, 24)})` : ''}
                </button>
              )}
              <button
                type="button"
                onClick={() => setScope('global')}
                className={`px-3 py-1.5 rounded-lg font-semibold transition-colors cursor-pointer ${
                  scope === 'global'
                    ? 'bg-white dark:bg-zinc-800 text-indigo-600 dark:text-indigo-300 shadow-xs'
                    : 'text-slate-500 dark:text-zinc-400'
                }`}
              >
                Toàn cục ({LANG_META[lang].short})
              </button>
            </div>

            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void handleRollback(null, true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-45"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Khôi phục mặc định
            </button>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {loading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-slate-500">
              <Loader2 className="w-4 h-4 animate-spin" />
              Đang tải cấu hình từ điển...
            </div>
          ) : (
            <form onSubmit={handleSave} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1">
                  <label className="block font-semibold text-slate-700 dark:text-zinc-200">
                    Hậu tố / Cụm ưu tiên bắt (mỗi dòng 1 từ)
                  </label>
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                    Giúp bộ đếm từ ưu tiên gom các cụm trang bị, kỹ năng, danh hiệu mang hậu tố này.
                  </p>
                  <textarea
                    rows={6}
                    value={headsText}
                    onChange={(e) => setHeadsText(e.target.value)}
                    placeholder="VD: 이어링, 허리띠, 쇼핑몰, 업..."
                    className="w-full resize-y px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block font-semibold text-slate-700 dark:text-zinc-200">
                    Từ dừng loại trừ (mỗi dòng 1 từ)
                  </label>
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                    Loại bỏ các từ rác lặp nhiều không muốn xuất hiện khi đếm từ.
                  </p>
                  <textarea
                    rows={6}
                    value={stopsText}
                    onChange={(e) => setStopsText(e.target.value)}
                    placeholder="VD: từ nhiễu không muốn trích..."
                    className="w-full resize-y px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Ghi chú phiên bản (tùy chọn)..."
                  className="flex-1 min-w-[200px] px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                />
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Save className="w-3.5 h-3.5" />
                  )}
                  Lưu phiên bản mới
                </button>
              </div>
            </form>
          )}

          {/* Version History & Rollback */}
          {state && state.versions.length > 0 && (
            <div className="pt-3 border-t border-slate-200 dark:border-zinc-800 space-y-2">
              <div className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-zinc-300">
                <History className="w-3.5 h-3.5 text-indigo-500" />
                Lịch sử phiên bản (bấm để khôi phục)
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                {state.versions.map((ver, idx) => (
                  <div
                    key={ver.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-slate-700 dark:text-zinc-200">
                          #{ver.id}
                        </span>
                        {idx === 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                            Đang dùng
                          </span>
                        )}
                        <span className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                          +{ver.custom_heads.length} hậu tố · -{ver.custom_stopwords.length} từ dừng
                          {ver.note ? ` · ${ver.note}` : ''}
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-400">{ver.created_at}</div>
                    </div>
                    {idx > 0 && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleRollback(ver.id, false)}
                        className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-indigo-200 dark:border-indigo-500/40 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-500/15 font-medium cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Khôi phục
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
