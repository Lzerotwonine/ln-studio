import { Eye, EyeOff, Lock, ShieldCheck, Wifi } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { extractErrorMessage, verifyLanPinApi } from '../lib/api'

interface LanPinGateProps {
  onUnlocked: () => void
}

export function LanPinGate({ onUnlocked }: LanPinGateProps) {
  const [pin, setPin] = useState('')
  const [showPin, setShowPin] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const cleaned = pin.trim()
    if (!cleaned) {
      setError('Vui lòng nhập mã PIN hiển thị trên máy tính chủ.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await verifyLanPinApi(cleaned)
      onUnlocked()
    } catch (err) {
      setError(extractErrorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen w-full flex items-center justify-center p-4 bg-slate-50 dark:bg-zinc-950">
      <div className="w-full max-w-sm rounded-3xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xl p-6 space-y-5">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-12 h-12 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shadow-md">
            <Wifi className="w-6 h-6" />
          </div>
          <h1 className="text-lg font-bold text-slate-900 dark:text-zinc-100">
            Kết nối LN-Studio qua Wi-Fi
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
            Nhập mã PIN hiển thị trong mục <strong>Cài đặt → Điện thoại (LAN)</strong> trên máy tính để mở khóa phiên làm việc.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="lan-pin-input"
              className="text-xs font-semibold text-slate-700 dark:text-zinc-300 flex items-center gap-1.5"
            >
              <Lock className="w-3.5 h-3.5 text-indigo-500" />
              Mã PIN (6–12 chữ số)
            </label>
            <div className="relative">
              <input
                id="lan-pin-input"
                type={showPin ? 'text' : 'password'}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 12))}
                placeholder="••••••"
                className="w-full px-4 py-3 pr-11 rounded-2xl border border-slate-300 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-center text-xl font-mono tracking-[0.35em] text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
              />
              <button
                type="button"
                onClick={() => setShowPin((v) => !v)}
                aria-label={showPin ? 'Ẩn mã PIN' : 'Hiện mã PIN'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 !min-h-0 p-2 rounded-xl text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
              >
                {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || pin.length < 6}
            className="w-full py-3 rounded-2xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <ShieldCheck className="w-4 h-4" />
            {submitting ? 'Đang xác thực...' : 'Mở khóa LN-Studio'}
          </button>
        </form>
      </div>
    </div>
  )
}
