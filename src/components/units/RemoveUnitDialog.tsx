'use client'

import { useEffect, useState } from 'react'
import {
  KEEP_HISTORY_HELP, decideUnitRemoval, deleteWarning, describeCounts, removeButtonLabel, showsKeepHistory,
  type UnitCounts, type UnitProduct,
} from '@/lib/unit-removal'

// One dialog for both products: LD vehicles (Intel Hub customer profile) and HD units
// (HD Intel Hub unit panel). It reads the real counts first, then asks. The rules -
// what retire and delete do, and why a document is never deleted - are in
// lib/unit-removal.ts; this only shows them.

const DETAIL_URL: Record<UnitProduct, (id: string) => string> = {
  ld: id => `/api/vehicles/${id}`,
  hd: id => `/api/hd/fleet-units/${id}`,
}
const REMOVE_URL: Record<UnitProduct, (id: string) => string> = {
  ld: id => `/api/vehicles/${id}/remove`,
  hd: id => `/api/hd/fleet-units/${id}/remove`,
}

export type UnitRemoved = 'retire' | 'delete'

export default function RemoveUnitDialog({
  product, unitId, unitLabel, onClose, onDone,
}: {
  product:   UnitProduct
  unitId:    string
  unitLabel: string
  onClose:   () => void
  onDone:    (action: UnitRemoved) => void
}) {
  const [counts, setCounts]           = useState<UnitCounts | null>(null)
  const [retired, setRetired]         = useState(false)
  const [keepHistory, setKeepHistory] = useState(true)
  const [error, setError]             = useState<string | null>(null)
  const [busy, setBusy]               = useState(false)

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const res = await fetch(DETAIL_URL[product](unitId))
        const d   = await res.json()
        const r   = d?.removal as { counts: UnitCounts; retired: boolean } | null | undefined
        if (!res.ok || !r) throw new Error(d?.error ?? 'Could not count what is on file for this unit.')
        if (!live) return
        setCounts(r.counts)
        setRetired(!!r.retired)
        // Checked whenever anything links to the unit. A unit already retired can only
        // be deleted from here, so its box starts - and stays - unchecked.
        setKeepHistory(!r.retired && showsKeepHistory(product, r.counts))
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : 'Could not count what is on file for this unit.')
      }
    })()
    return () => { live = false }
  }, [product, unitId])

  const any      = counts ? showsKeepHistory(product, counts) : false
  const decision = counts ? decideUnitRemoval({ product, retired }, counts, { keepHistory }) : null
  const warning  = counts ? deleteWarning(product, counts, keepHistory) : null
  const label    = counts ? removeButtonLabel(product, counts, keepHistory) : 'Delete unit'

  async function confirm() {
    if (!counts || !decision || decision.action === 'refuse') return
    setBusy(true); setError(null)
    try {
      const res = await fetch(REMOVE_URL[product](unitId), {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ keepHistory }),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d?.error ?? 'Could not remove the unit.')
      onDone(d.action as UnitRemoved)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove the unit.')
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0,0,0,0.6)' }}
      onClick={() => { if (!busy) onClose() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid="remove-unit-dialog"
        className="w-full max-w-md rounded-xl p-5 space-y-4"
        style={{ background: '#151c24', border: '1px solid #2a3440', color: '#fff' }}
        onClick={e => e.stopPropagation()}
      >
        <div>
          <p className="font-condensed font-bold text-xl tracking-wide">{retired ? 'DELETE RETIRED UNIT' : 'REMOVE UNIT'}</p>
          <p className="text-sm mt-1" style={{ color: 'rgba(255,255,255,0.7)' }}>{unitLabel}</p>
        </div>

        {!counts && !error && <p className="text-sm" style={{ color: 'rgba(255,255,255,0.5)' }}>Checking what is on file…</p>}

        {counts && (
          <p data-testid="remove-unit-counts" className="text-sm" style={{ color: 'rgba(255,255,255,0.85)' }}>
            {any ? `On file: ${describeCounts(product, counts)}.` : 'Nothing on file links to this unit.'}
          </p>
        )}

        {counts && any && !retired && (
          <label className="flex items-start gap-2 text-sm cursor-pointer">
            <input
              type="checkbox"
              data-testid="remove-unit-keep-history"
              className="mt-0.5"
              checked={keepHistory}
              onChange={e => setKeepHistory(e.target.checked)}
              disabled={busy}
            />
            <span>
              <span className="font-semibold">Keep service history</span>
              <span className="block text-xs mt-0.5" style={{ color: 'rgba(255,255,255,0.55)' }}>{KEEP_HISTORY_HELP}</span>
            </span>
          </label>
        )}

        {warning && (
          <p data-testid="remove-unit-warning" className="text-sm rounded-lg p-3" style={{ background: '#EF444418', color: '#FCA5A5' }}>
            {warning}
          </p>
        )}

        {decision?.action === 'refuse' && (
          <p data-testid="remove-unit-refused" className="text-sm rounded-lg p-3" style={{ background: '#F59E0B18', color: '#FCD34D' }}>
            {decision.reason}
          </p>
        )}

        {error && <p className="text-sm" style={{ color: '#FCA5A5' }}>{error}</p>}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex-1 rounded-lg py-2 text-sm"
            style={{ border: '1px solid #2a3440', color: 'rgba(255,255,255,0.7)' }}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="remove-unit-confirm"
            onClick={confirm}
            disabled={busy || !counts || !decision || decision.action === 'refuse'}
            className="flex-1 rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
            style={{ background: label === 'Retire unit' ? '#1A6BAF' : '#DC2626', color: '#fff' }}
          >
            {busy ? 'Working…' : label}
          </button>
        </div>
      </div>
    </div>
  )
}

/** A button that opens the dialog. `onDone` runs after the unit was retired or deleted. */
export function RemoveUnitButton({
  product, unitId, unitLabel, retired = false, onDone, className, style,
}: {
  product:    UnitProduct
  unitId:     string
  unitLabel:  string
  retired?:   boolean
  onDone:     (action: UnitRemoved) => void
  className?: string
  style?:     React.CSSProperties
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        data-testid="remove-unit-open"
        onClick={() => setOpen(true)}
        className={className ?? 'text-xs rounded-lg px-3 py-1.5'}
        style={style ?? { border: '1px solid #DC262660', color: '#FCA5A5' }}
      >
        {retired ? 'Delete unit' : 'Remove unit'}
      </button>
      {open && (
        <RemoveUnitDialog
          product={product}
          unitId={unitId}
          unitLabel={unitLabel}
          onClose={() => setOpen(false)}
          onDone={a => { setOpen(false); onDone(a) }}
        />
      )}
    </>
  )
}
