'use client'

import { useEffect, useState } from 'react'
import { customerButtonLabel, describeCustomerCounts, type CustomerCounts, type CustomerProduct, type CustomerRemovalDecision } from '@/lib/customer-removal'

// Remove a customer from the Intel Hub (LD customers, HD fleet accounts). Reads what is
// on file first; deletes only a customer with nothing on file, retires otherwise. The
// rules are lib/customer-removal.ts - this only shows them. No bulk delete, no merge.

const URL: Record<CustomerProduct, (id: string) => string> = {
  ld: id => `/api/customers/${id}/remove`,
  hd: id => `/api/hd/fleet-accounts/${id}/remove`,
}

type Summary = CustomerRemovalDecision & { counts: CustomerCounts; retired: boolean }

export function RemoveCustomerButton({
  product, customerId, customerLabel, onDone, className, style,
}: {
  product:       CustomerProduct
  customerId:    string
  customerLabel: string
  onDone:        (action: 'delete' | 'retire') => void
  className?:    string
  style?:        React.CSSProperties
}) {
  const [open, setOpen]       = useState(false)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [error, setError]     = useState<string | null>(null)
  const [busy, setBusy]       = useState(false)

  useEffect(() => {
    if (!open) return
    let live = true
    setSummary(null); setError(null)
    fetch(URL[product](customerId))
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d?.error ?? 'Could not count what is on file.'); return d as Summary })
      .then(d => { if (live) setSummary(d) })
      .catch(e => { if (live) setError(e instanceof Error ? e.message : 'Could not count what is on file.') })
    return () => { live = false }
  }, [open, product, customerId])

  async function confirm() {
    if (!summary || summary.action === 'refuse') return
    setBusy(true); setError(null)
    try {
      const r = await fetch(URL[product](customerId), { method: 'POST' })
      const d = await r.json()
      if (!r.ok) throw new Error(d?.error ?? 'Could not remove the customer.')
      setOpen(false)
      onDone(d.action)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove the customer.')
    }
    setBusy(false)
  }

  const what = summary ? describeCustomerCounts(product, summary.counts) : ''

  return (
    <>
      <button
        type="button"
        data-testid="remove-customer-open"
        onClick={() => setOpen(true)}
        className={className ?? 'text-xs rounded-lg px-3 py-1.5'}
        style={style ?? { border: '1px solid #DC262660', color: '#FCA5A5' }}
      >
        Remove customer
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={() => { if (!busy) setOpen(false) }}>
          <div
            role="dialog" aria-modal="true" data-testid="remove-customer-dialog"
            className="w-full max-w-md rounded-xl p-5 space-y-4"
            style={{ background: '#151c24', border: '1px solid #2a3440', color: '#fff' }}
            onClick={e => e.stopPropagation()}
          >
            <div>
              <p className="font-condensed font-bold text-xl tracking-wide">REMOVE CUSTOMER</p>
              <p className="text-sm mt-1" style={{ color: 'rgba(255,255,255,0.7)' }}>{customerLabel}</p>
            </div>
            {!summary && !error && <p className="text-sm" style={{ color: 'rgba(255,255,255,0.5)' }}>Checking what is on file…</p>}
            {summary && (
              <p data-testid="remove-customer-counts" className="text-sm">
                {what ? `On file: ${what}.` : 'Nothing is on file for this customer.'}
              </p>
            )}
            {summary?.action === 'retire' && (
              <p className="text-sm" style={{ color: 'rgba(255,255,255,0.65)' }}>
                {product === 'ld' ? 'Vehicles' : 'Units'} and documents can&apos;t be deleted from here. Retiring hides the customer from every picker and leaves all of it exactly as it is.
              </p>
            )}
            {summary?.action === 'refuse' && (
              <p data-testid="remove-customer-refused" className="text-sm rounded-lg p-3" style={{ background: '#F59E0B18', color: '#FCD34D' }}>{summary.reason}</p>
            )}
            {error && <p className="text-sm" style={{ color: '#FCA5A5' }}>{error}</p>}
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setOpen(false)} disabled={busy} className="flex-1 rounded-lg py-2 text-sm" style={{ border: '1px solid #2a3440', color: 'rgba(255,255,255,0.7)' }}>
                Cancel
              </button>
              <button
                type="button" data-testid="remove-customer-confirm" onClick={confirm}
                disabled={busy || !summary || summary.action === 'refuse'}
                className="flex-1 rounded-lg py-2 text-sm font-semibold disabled:opacity-40"
                style={{ background: summary?.action === 'retire' ? '#1A6BAF' : '#DC2626', color: '#fff' }}
              >
                {busy ? 'Working…' : customerButtonLabel(summary)}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
