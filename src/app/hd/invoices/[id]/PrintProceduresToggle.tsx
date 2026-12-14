'use client'

// Whether this invoice's procedures (migration 197 - each line's comment and the jobs'
// write-ups) print on the customer's copy. DEFAULT OFF. Off, they are not on the pay
// page, the PDF or anything the customer is sent: removed from the payload, not hidden
// (lib/hd/procedures customerInvoiceProcedures). The shop always sees them here.

import { useState } from 'react'
import { useRouter } from 'next/navigation'

export default function PrintProceduresToggle({ invoiceId, initial, locked, lockedReason }: {
  invoiceId: string
  initial: boolean
  locked: boolean
  lockedReason?: string | null
}) {
  const router = useRouter()
  const [on, setOn] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function change(next: boolean) {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/hd/invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ print_procedures: next }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? 'Could not save')
      setOn(next)
      router.refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="print:hidden mb-3 rounded-lg px-4 py-3 text-sm" style={{ background: '#F9FAFB', border: '1px solid #E5E7EB' }}>
      <label className="flex items-center gap-2" style={{ color: '#1A1A1A' }}>
        <input type="checkbox" checked={on} disabled={busy || locked}
          onChange={e => void change(e.target.checked)} data-testid="print-procedures-toggle" />
        <span className="font-semibold">Print procedures on the customer&apos;s invoice</span>
      </label>
      <p className="text-xs mt-1" style={{ color: 'var(--paper-muted)' }}>
        {on
          ? 'On: line comments and work performed print on the pay page and the PDF.'
          : 'Off: line comments and work performed are shown to you only. The customer never receives them.'}
        {locked && lockedReason ? ` ${lockedReason}` : ''}
      </p>
      {error && <p className="text-xs mt-1" style={{ color: '#b91c1c' }}>{error}</p>}
    </div>
  )
}
