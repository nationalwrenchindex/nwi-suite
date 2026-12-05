'use client'

import { useState } from 'react'
import { MECHANIC_SERVICES } from '@/lib/scheduler'

// Which MECHANIC_SERVICES this shop offers on its public booking page (migration 195).
// Same toggle as the detailer services editor. Only the public page follows it; the
// internal scheduler still lists every service.
export default function MechanicServicesEditor({
  initialHidden,
}: {
  /** Services turned off. Null when migration 195 is not applied yet. */
  initialHidden: string[] | null
}) {
  const [hidden, setHidden] = useState<Set<string>>(new Set(initialHidden ?? []))
  const [saving, setSaving] = useState(false)
  const [saved,  setSaved]  = useState(false)
  const [error,  setError]  = useState<string | null>(null)

  if (initialHidden === null) {
    return (
      <div className="rounded-xl border border-dark-border bg-dark-card px-4 py-3">
        <p className="text-white/50 text-sm">
          Not available yet - the database update for this setting has not been applied.
          Your booking page offers every service until then.
        </p>
      </div>
    )
  }

  const offeredCount = MECHANIC_SERVICES.length - hidden.size

  function toggle(svc: string) {
    setSaved(false)
    setError(null)
    setHidden(prev => {
      const next = new Set(prev)
      if (next.has(svc)) next.delete(svc)
      else next.add(svc)
      return next
    })
  }

  async function save() {
    if (offeredCount === 0) {
      setError('Leave at least one service on, or customers have nothing to book.')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await fetch('/api/booking-services', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          services: MECHANIC_SERVICES.map(s => ({ service_name: s, is_offered: !hidden.has(s) })),
        }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error((data as { error?: string }).error ?? 'Failed to save services')
      }
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3">
      {error && <div className="alert-error">{error}</div>}
      {saved && <div className="alert-success">Booking services saved.</div>}

      {MECHANIC_SERVICES.map(svc => {
        const isOffered = !hidden.has(svc)
        return (
          <div key={svc} className={`rounded-xl border transition-colors ${
            isOffered ? 'border-dark-border bg-dark-card' : 'border-dark-border/50 bg-dark opacity-60'
          }`}>
            <div className="flex items-center gap-3 px-4 py-3">
              <button
                type="button"
                role="switch"
                aria-checked={isOffered}
                aria-label={`Offer ${svc} on booking page`}
                data-booking-service={svc}
                onClick={() => toggle(svc)}
                className={`relative inline-flex w-10 h-5 rounded-full transition-colors focus:outline-none flex-shrink-0 ${
                  isOffered ? 'bg-orange' : 'bg-dark-border'
                }`}
              >
                <span className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${
                  isOffered ? 'translate-x-5' : 'translate-x-0'
                }`} />
              </button>
              <span className={`flex-1 text-sm font-medium ${isOffered ? 'text-white' : 'text-white/40'}`}>
                {svc}
              </span>
            </div>
          </div>
        )
      })}

      <div className="flex gap-3 pt-2 justify-end">
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="btn-primary disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? 'Saving...' : 'Save Booking Services'}
        </button>
      </div>
    </div>
  )
}
