'use client'

// A VIN box with a Decode button beside it, as in HD QuickWrench: nothing is looked
// up while typing - only on the button (or Enter). A decode FILLS the document's
// year / make / model through onDecoded; those fields stay ordinary inputs the tech
// can correct. Identification only: year, make, model, engine.
//
// Cached by VIN twice over: here for the browser session (a quote, then its work
// order, then its invoice for the same truck ask once), and on the server
// (lib/vin-decode, 30 days).

import { useState, type CSSProperties } from 'react'
import type { DecodedVehicle } from '@/lib/vin-decode'

const memo = new Map<string, DecodedVehicle>()
const KEY = (vin: string) => `vin-decode:${vin}`

function cached(vin: string): DecodedVehicle | null {
  const m = memo.get(vin)
  if (m) return m
  try {
    const raw = sessionStorage.getItem(KEY(vin))
    if (raw) { const v = JSON.parse(raw) as DecodedVehicle; memo.set(vin, v); return v }
  } catch { /* storage unavailable: fall through to the server, which caches too */ }
  return null
}

export async function lookupVin(rawVin: string): Promise<{ vehicle: DecodedVehicle } | { error: string }> {
  const vin = rawVin.trim().toUpperCase()
  const hit = cached(vin)
  if (hit) return { vehicle: hit }
  try {
    const res  = await fetch(`/api/vin-decode/${encodeURIComponent(vin)}`)
    const json = await res.json().catch(() => ({}))
    if (!res.ok || !json.vehicle) return { error: typeof json.error === 'string' ? json.error : 'VIN not found — please enter vehicle info manually' }
    const v = json.vehicle as DecodedVehicle
    memo.set(vin, v)
    try { sessionStorage.setItem(KEY(vin), JSON.stringify(v)) } catch { /* ignore */ }
    return { vehicle: v }
  } catch {
    return { error: 'VIN not found — please enter vehicle info manually' }
  }
}

export function decodedSummary(v: DecodedVehicle): string {
  return [v.year, v.make, v.model].filter(Boolean).join(' ') + (v.engine ? ` — ${v.engine}` : '')
}

export default function VinDecodeField({
  value, onChange, onDecoded, disabled = false,
  inputStyle, inputClassName, buttonStyle, buttonClassName,
  okColor = '#16A34A', errColor = '#B45309', testId = 'vin-decode',
}: {
  value: string
  onChange: (v: string) => void
  onDecoded: (v: DecodedVehicle) => void
  disabled?: boolean
  inputStyle?: CSSProperties
  inputClassName?: string
  buttonStyle?: CSSProperties
  buttonClassName?: string
  okColor?: string
  errColor?: string
  testId?: string
}) {
  const [loading, setLoading] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const [decoded, setDecoded] = useState<string | null>(null)
  const ready = value.trim().length === 17

  async function decode() {
    if (!ready) { setError('A VIN is 17 characters.'); setDecoded(null); return }
    setLoading(true); setError(null)
    const r = await lookupVin(value)
    setLoading(false)
    if ('error' in r) { setError(r.error); setDecoded(null); return }
    onDecoded(r.vehicle)
    setDecoded(decodedSummary(r.vehicle))
  }

  return (
    <div>
      <div className="flex gap-2">
        <input
          type="text" value={value} maxLength={17} placeholder="17-digit VIN" disabled={disabled}
          onChange={e => { onChange(e.target.value.toUpperCase()); setError(null); setDecoded(null) }}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void decode() } }}
          className={`flex-1 min-w-0 font-mono uppercase ${inputClassName ?? ''}`} style={inputStyle}
          data-testid={`${testId}-input`}
        />
        <button
          type="button" onClick={() => void decode()} disabled={disabled || loading || !ready}
          className={`whitespace-nowrap disabled:opacity-50 ${buttonClassName ?? ''}`} style={buttonStyle}
          data-testid={`${testId}-button`}
        >
          {loading ? 'Decoding…' : 'Decode'}
        </button>
      </div>
      {error && <p className="text-xs mt-1" style={{ color: errColor }}>{error}</p>}
      {decoded && !error && (
        <p className="text-xs mt-1" style={{ color: okColor }} data-testid={`${testId}-result`}>
          ✓ {decoded} — filled in; edit if anything is wrong.
        </p>
      )}
    </div>
  )
}
