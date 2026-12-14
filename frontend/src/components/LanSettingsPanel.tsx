import {
  Check,
  Copy,
  Eye,
  EyeOff,
  RefreshCw,
  Save,
  ShieldCheck,
  Smartphone,
  Wifi,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import {
  extractErrorMessage,
  fetchLanSettings,
  updateLanSettings,
} from '../lib/api'
import type { LanSettingsResponse } from '../types'

interface LanSettingsPanelProps {
  onNotify: (msg: string) => void
  onError: (msg: string) => void
}

export function LanSettingsPanel({ onNotify, onError }: LanSettingsPanelProps) {
  const [lan, setLan] = useState<LanSettingsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [showPin, setShowPin] = useState(false)
  const [customPin, setCustomPin] = useState('')
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null)

  const loadLan = useCallback(async () => {
    setLoading(true)
    try {
      const data = await fetchLanSettings()
      setLan(data)
      setCustomPin(data.pin)
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [onError])

  useEffect(() => {
    void loadLan()
  }, [loadLan])

  const handleToggleEnabled = async () => {
    if (!lan) return
    setSaving(true)
    try {
      const next = await updateLanSettings({ enabled: !lan.enabled })
      setLan(next)
      setCustomPin(next.pin)
      onNotify(
        next.enabled
          ? 'Đã bật truy cập qua Wi-Fi (LAN) cho điện thoại.'
          : 'Đã tắt truy cập qua mạng LAN.',
      )
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleRegeneratePin = async () => {
    setSaving(true)
    try {
      const next = await updateLanSettings({ regenerate_pin: true })
      setLan(next)
      setCustomPin(next.pin)
      setShowPin(true)
      onNotify('Đã tạo mã PIN 6 số mới. Các thiết bị cũ sẽ cần nhập PIN mới.')
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSaveCustomPin = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleaned = customPin.trim()
    if (!/^\d{6,12}$/.test(cleaned)) {
      onError('Mã PIN phải gồm từ 6 đến 12 chữ số (0–9).')
      return
    }
    setSaving(true)
    try {
      const next = await updateLanSettings({ pin: cleaned })
      setLan(next)
      setCustomPin(next.pin)
      onNotify('Đã lưu mã PIN mới cho mạng LAN.')
    } catch (err) {
      onError(extractErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedUrl(url)
      onNotify(`Đã sao chép địa chỉ ${url}`)
      window.setTimeout(() => setCopiedUrl((c) => (c === url ? null : c)), 2000)
    } catch {
      onError('Không thể sao chép địa chỉ vào bộ nhớ tạm.')
    }
  }

  if (loading && !lan) {
    return (
      <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center text-sm text-slate-500 dark:text-zinc-400">
        Đang tải cấu hình mạng LAN...
      </div>
    )
  }

  if (!lan) return null

  return (
    <div className="space-y-5">
      {/* Main Toggle Card */}
      <div className="rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 shadow-xs flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-start gap-3.5 min-w-0">
          <div
            className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${
              lan.enabled
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400'
            }`}
          >
            <Wifi className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">
                Truy cập trên điện thoại cùng Wi-Fi (LAN)
              </h3>
              <span
                className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                  lan.enabled
                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                    : 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400'
                }`}
              >
                {lan.enabled ? 'Đang bật' : 'Đang tắt'}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">
              Cho phép điện thoại hoặc máy tính bảng trong cùng mạng Wi-Fi mở LN-Studio, hiệu đính và đồng bộ trực tiếp với máy tính. Có hiệu lực ngay, không cần khởi động lại máy chủ.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={saving}
          onClick={() => void handleToggleEnabled()}
          data-lan-toggle="1"
          className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors cursor-pointer shrink-0 ${
            lan.enabled
              ? 'bg-rose-600 hover:bg-rose-700 text-white'
              : 'bg-indigo-600 hover:bg-indigo-700 text-white'
          }`}
        >
          <Smartphone className="w-4 h-4" />
          {lan.enabled ? 'Tắt truy cập LAN' : 'Bật truy cập LAN'}
        </button>
      </div>

      {/* QR Code + LAN Addresses + PIN */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: QR Code & URLs */}
        <div className="lg:col-span-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 space-y-4 shadow-xs">
          <div>
            <h4 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              Quét mã QR hoặc mở địa chỉ trên điện thoại
            </h4>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
              Đảm bảo điện thoại và máy tính kết nối cùng một mạng Wi-Fi.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-5">
            {lan.qr_svg && (
              <div
                data-lan-qr="1"
                className="w-40 h-40 shrink-0 rounded-2xl border border-slate-200 bg-white p-2.5 shadow-xs"
                dangerouslySetInnerHTML={{ __html: lan.qr_svg }}
              />
            )}
            <div className="flex-1 min-w-0 w-full space-y-2.5">
              <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                Địa chỉ trong mạng nội bộ:
              </div>
              {(lan.lan_urls.length > 0 ? lan.lan_urls : [lan.primary_url]).map(
                (url) => (
                  <div
                    key={url}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950"
                  >
                    <span className="font-mono text-xs text-slate-800 dark:text-zinc-100 truncate">
                      {url}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyUrl(url)}
                      className="!min-h-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-xs font-medium text-slate-700 dark:text-zinc-200 hover:border-indigo-400 cursor-pointer shrink-0"
                    >
                      {copiedUrl === url ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                          Đã chép
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Sao chép
                        </>
                      )}
                    </button>
                  </div>
                ),
              )}
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed">
                Khởi chạy máy chủ với <code className="font-mono">--host 0.0.0.0</code> để thiết bị trong mạng nội bộ kết nối được vào cổng {lan.port}.
              </p>
            </div>
          </div>
        </div>

        {/* Right: PIN Security */}
        <div className="lg:col-span-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 sm:p-6 space-y-4 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-indigo-500" />
                Mã PIN bảo vệ truy cập LAN
              </h4>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                Máy tính cục bộ luôn vào thẳng; mọi thiết bị khác trong Wi-Fi phải nhập đúng mã PIN này.
              </p>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleRegeneratePin()}
              className="!min-h-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border border-slate-200 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Sinh PIN mới
            </button>
          </div>

          <form onSubmit={handleSaveCustomPin} className="space-y-3">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  type={showPin ? 'text' : 'password'}
                  inputMode="numeric"
                  value={customPin}
                  onChange={(e) =>
                    setCustomPin(e.target.value.replace(/\D/g, '').slice(0, 12))
                  }
                  placeholder="Nhập 6–12 chữ số..."
                  aria-label="Mã PIN LAN"
                  className="w-full px-3.5 py-2.5 pr-10 rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 font-mono text-base tracking-[0.25em] text-slate-900 dark:text-zinc-100"
                />
                <button
                  type="button"
                  onClick={() => setShowPin((v) => !v)}
                  aria-label={showPin ? 'Ẩn mã PIN' : 'Hiện mã PIN'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 !min-h-0 p-1.5 rounded-lg text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <button
                type="submit"
                disabled={saving || customPin.length < 6 || customPin === lan.pin}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer shrink-0"
              >
                <Save className="w-3.5 h-3.5" />
                Lưu PIN
              </button>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400">
              Khi đổi mã PIN hoặc bấm <em>Sinh PIN mới</em>, toàn bộ phiên đã đăng nhập trên điện thoại cũ sẽ tự động đăng xuất ngay lập tức.
            </p>
          </form>

          <div className="rounded-xl border border-amber-200/80 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
            <strong>Lưu ý Windows Firewall:</strong> Lần đầu chạy máy chủ lắng nghe mạng LAN, nếu Windows Defender hiện hộp thoại hỏi quyền tường lửa, hãy tích chọn <strong>Private networks (Mạng riêng tư)</strong> để điện thoại cùng Wi-Fi kết nối được.
          </div>
        </div>
      </div>
    </div>
  )
}
