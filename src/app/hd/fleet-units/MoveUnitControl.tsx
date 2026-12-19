'use client'

// "Move to another customer" on the EDIT FLEET UNIT form (Dec 19, 2026).
//
// WHY HERE: an HD unit has no detail page of its own - this edit form is where a unit's
// record is changed, and every unit row and every customer's scoped unit list reaches it
// (Edit). It sits OUTSIDE the form, with its own button, so a move writes only
// hd_units.fleet_account_id (api/hd/fleet-units/[id]/transfer) and never rides along with
// a half-edited set of the unit's other fields. Documents already written for the old
// customer keep that customer.

import { useState } from 'react'
import { useRouter } from 'next/navigation'

export default function MoveUnitControl({
  unitId, currentAccountId, accounts,
}: {
  unitId: string
  currentAccountId: string | null
  accounts: Array<{ id: string; fleet_name: string | null }>
}) {
  const router = useRouter()
  const [target, setTarget] = useState(currentAccountId ?? '')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const current = accounts.find(a => a.id === currentAccountId)
  const changed = target !== (currentAccountId ?? '')

  async function move() {
    setBusy(true); setMsg(null)
    try {
      const res = await fetch(`/api/hd/fleet-units/${unitId}/transfer`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fleet_account_id: target || null }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) { setMsg({ ok: false, text: json.error ?? 'Could not move the unit.' }); return }
      const name = accounts.find(a => a.id === target)?.fleet_name
      setMsg({ ok: true, text: target ? `Moved to ${name ?? 'the customer'}.` : 'Unit is no longer on any customer.' })
      router.refresh()
    } catch {
      setMsg({ ok: false, text: 'Could not move the unit.' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="unit-move-customer" className="rounded-xl p-4 mb-6 space-y-2" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
      <p className="font-condensed font-bold text-white tracking-wide">MOVE TO ANOTHER CUSTOMER</p>
      <p className="text-xs" style={{ color: 'var(--hd-text-muted)' }}>
        Now on: <span className="text-white">{current?.fleet_name ?? (currentAccountId ? 'a customer' : 'no customer')}</span>.
        Moves the unit only - quotes, work orders and invoices already written keep their customer.
      </p>
      <div className="flex flex-wrap gap-2 items-center">
        <select value={target} onChange={e => { setTarget(e.target.value); setMsg(null) }} disabled={busy}
          aria-label="Customer to move this unit to" data-testid="unit-move-target"
          className="px-3 py-2 rounded-lg text-sm text-white" style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }}>
          <option value="">No customer</option>
          {accounts.map(a => <option key={a.id} value={a.id}>{a.fleet_name || '(no name)'}</option>)}
        </select>
        <button type="button" onClick={move} disabled={busy || !changed} data-testid="unit-move-submit"
          className="px-4 py-2 rounded-lg text-sm font-semibold disabled:opacity-40"
          style={{ background: 'var(--hd-sunken)', color: 'var(--hd-info)', border: '1px solid var(--hd-border)' }}>
          {busy ? 'Moving...' : 'Move unit'}
        </button>
      </div>
      {msg && <p role={msg.ok ? 'status' : 'alert'} className="text-sm" style={{ color: msg.ok ? 'var(--hd-positive)' : 'var(--hd-negative)' }}>{msg.text}</p>}
    </div>
  )
}
