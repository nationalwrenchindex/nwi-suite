'use client'

import { useEffect, useRef, useState } from 'react'
import type { DraftForm } from '@/lib/hd/work-order-draft'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import AddressAutofill, { type AddressValue } from '@/components/hd/AddressAutofill'
import { parseAddress } from '@/lib/hd/address-parse'
import { addressFrom, isAddressEmpty } from '@/lib/address'
import { tint } from '@/lib/hd/text-tone'

const HD_ORANGE = '#E85D24'

const JOB_TYPES = ['Diagnostic', 'PM Service', 'Repair', 'Tire Service', 'Road Call', 'Other']

interface Unit {
  id: string
  unit_number: string
  manufacturer: string
  model: string
  serial_number: string | null
  fleet_account_id: string | null
}
interface FleetAccount { id: string; fleet_name: string; address: string | null }

const inputStyle = { background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }
const inputCls = 'w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/25'
const lblCls = 'block text-xs uppercase tracking-widest mb-1.5'

export default function NewWorkOrderForm({ units, fleetAccounts, presetAccountId, draft = null, draftMissing = false }: {
  units: Unit[]; fleetAccounts: FleetAccount[]; presetAccountId?: string | null
  /** A saved draft to restore (lib/hd/work-order-draft): what was entered comes back. */
  draft?: { id: string; form: DraftForm } | null
  /** A ?draft= link whose draft is gone (saved or discarded since). */
  draftMissing?: boolean
}) {
  const router = useRouter()

  const preset = presetAccountId ? fleetAccounts.find(a => a.id === presetAccountId) ?? null : null
  const today = new Date().toISOString().slice(0, 10)
  const d = draft?.form ?? null
  const [customerName, setCustomerName]   = useState(d ? d.customer_name : (preset?.fleet_name ?? ''))
  const [accountId, setAccountId]         = useState(d ? d.fleet_account_id : (preset?.id ?? ''))
  const [showAccts, setShowAccts]         = useState(false)
  const [unitId, setUnitId]               = useState(d?.unit_id ?? '')
  const [serviceType, setServiceType]     = useState(d?.service_type || 'Diagnostic')
  const [jobDescription, setJobDescription] = useState(d?.job_description ?? '')
  const [scheduledDate, setScheduledDate] = useState(d ? (d.scheduled_date || today) : today)
  const [scheduledTime, setScheduledTime] = useState(d?.scheduled_time || '09:00')
  const [estHours, setEstHours]           = useState(d ? (d.estimated_duration_hours || '1') : '1')
  const [notes, setNotes]                 = useState(d?.notes ?? '')
  // Structured service address (migration 120). Separate from the free-text notes
  // field, which holds gate codes and directions — those are not a mailing address
  // and cannot be prefilled into the invoice form's line1/city/state/zip inputs.
  const [address, setAddress]             = useState<AddressValue>({
    address_line1: d?.address_line1 ?? '', address_line2: d?.address_line2 ?? '',
    city: d?.city ?? '', state: d?.state ?? '', zip: d?.zip ?? '',
  })
  const [saving, setSaving]               = useState(false)
  const [error, setError]                 = useState<string | null>(null)

  // ── DRAFT (lib/hd/work-order-draft). Saved once a customer is typed, then kept in
  // step as the tech types (1.2s after the last change). No number until saved. ──
  const [draftId, setDraftId]       = useState<string | null>(draft?.id ?? null)
  const [draftNote, setDraftNote]   = useState<string>(draft ? 'Draft restored.' : '')
  const draftBusy = useRef(false)
  const finished  = useRef(false)
  const firstRun  = useRef(true)

  const acctMatches = customerName.trim()
    ? fleetAccounts.filter(a => a.fleet_name.toLowerCase().includes(customerName.trim().toLowerCase())).slice(0, 8)
    : fleetAccounts.slice(0, 8)
  const visibleUnits = accountId ? units.filter(u => u.fleet_account_id === accountId) : units
  const selectedUnit = units.find(u => u.id === unitId) ?? null

  function pickAccount(a: FleetAccount) {
    setAccountId(a.id)
    setCustomerName(a.fleet_name)
    setShowAccts(false)
    if (unitId && !units.some(u => u.id === unitId && u.fleet_account_id === a.id)) setUnitId('')

    // Fill the service address from the account we already have on file, instead of
    // making the tech retype it. hd_fleet_accounts stores ONE free-text line, so it
    // goes through the same parser the paste box uses rather than being dumped into
    // line 1 whole -- dumping it there is the behaviour migration 120 added these
    // five columns to replace.
    //
    // Only fills a blank address: a tech who has already typed one has said something
    // more specific than the account's default, and this must not overwrite it. What
    // lands is ordinary editable text, never locked.
    if (!a.address?.trim()) return
    setAddress(prev => (isAddressEmpty(addressFrom(prev)) ? addressFrom(parseAddress(a.address ?? '')) : prev))
  }

  function formBody(): Record<string, unknown> {
    return {
      customer_name:            customerName.trim(),
      fleet_account_id:         accountId || undefined,
      unit_id:                  unitId || undefined,
      unit_manufacturer:        selectedUnit?.manufacturer || undefined,
      unit_model:               selectedUnit?.model || undefined,
      unit_serial:              selectedUnit?.serial_number || undefined,
      service_type:             serviceType,
      job_description:          jobDescription || undefined,
      scheduled_date:           scheduledDate,
      scheduled_time:           scheduledTime || undefined,
      estimated_duration_hours: estHours || undefined,
      notes:                    notes || undefined,
      address_line1:            address.address_line1 || undefined,
      address_line2:            address.address_line2 || undefined,
      city:                     address.city || undefined,
      state:                    address.state || undefined,
      zip:                      address.zip || undefined,
    }
  }

  const bodyKey = JSON.stringify(formBody())
  useEffect(() => {
    // A restored draft is already saved as it stands; nothing to write until it changes.
    if (firstRun.current) { firstRun.current = false; return }
    if (finished.current || !customerName.trim()) return
    const t = setTimeout(async () => {
      if (draftBusy.current || finished.current) return
      draftBusy.current = true
      try {
        const res = await fetch(draftId ? `/api/hd/work-orders/drafts/${draftId}` : '/api/hd/work-orders/drafts', {
          method: draftId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: bodyKey,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) { setDraftNote(`Draft not saved: ${json.error ?? res.status}`); return }
        if (!draftId && json.draft?.id) {
          setDraftId(String(json.draft.id))
          // The address bar carries the draft, so a reload or Back returns to it.
          window.history.replaceState(null, '', `/hd/work-orders?draft=${json.draft.id}`)
        }
        setDraftNote(`Draft saved ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} - no number until you save the work order.`)
      } catch {
        setDraftNote('Draft not saved - check your connection.')
      } finally {
        draftBusy.current = false
      }
    }, 1200)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bodyKey])

  async function discardDraft() {
    if (!draftId) return
    if (!confirm('Discard this draft? What was entered on it is deleted.')) return
    finished.current = true
    await fetch(`/api/hd/work-orders/drafts/${draftId}`, { method: 'DELETE' }).catch(() => null)
    router.push('/hd/work-orders')
    router.refresh()
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!customerName.trim()) { setError('Customer name is required.'); return }
    if (!scheduledDate) { setError('Scheduled date is required.'); return }
    setSaving(true)
    // No autosave may land after this: the draft is becoming the work order.
    finished.current = true
    try {
      const res = await fetch('/api/hd/work-orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // With draft_id the draft itself becomes the work order and gets its number.
        body: JSON.stringify({ ...formBody(), ...(draftId ? { draft_id: draftId } : {}) }),
      })
      const data = await res.json()
      if (!res.ok) { finished.current = false; setError(data.error ?? 'Could not create work order.'); return }
      // A customer or unit that could not be linked in Intel Hub (lib/hd/document-links), said.
      if (data.unit_link_notice) window.alert(String(data.unit_link_notice))
      // Show in the list.
      router.push('/hd/work-orders')
      router.refresh()
    } catch {
      setError('Could not create work order — check your connection.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} className="rounded-xl p-6 mb-6 space-y-4" style={{ background: 'var(--hd-card)', border: `1px solid ${tint(HD_ORANGE, 31)}` }}>
      <div className="flex flex-wrap items-center gap-3">
        <p className="font-condensed font-bold text-white text-lg tracking-wide">NEW WORK ORDER</p>
        {draftId && (
          <span data-testid="hd-wo-draft-badge" className="text-[10px] font-bold px-2 py-0.5 rounded" style={{ background: 'var(--hd-inner)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>
            DRAFT - NO NUMBER YET
          </span>
        )}
        {draftNote && <span data-testid="hd-wo-draft-note" className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{draftNote}</span>}
      </div>
      {draftMissing && (
        <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'var(--hd-inner)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>
          That draft is gone - it was saved as a work order or discarded. This is a new, empty form.
        </p>
      )}
      {error && (
        <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: '#b91c1c', border: '1px solid rgba(239,68,68,0.3)' }}>{error}</p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* Customer search */}
        <div style={{ position: 'relative' }}>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Customer *</label>
          <input
            value={customerName}
            onChange={e => { setCustomerName(e.target.value); if (accountId) setAccountId(''); setShowAccts(true) }}
            onFocus={() => setShowAccts(true)}
            placeholder="Search fleet accounts or type a name"
            className={inputCls}
            style={inputStyle}
          />
          {showAccts && acctMatches.length > 0 && !accountId && (
            <div style={{ position: 'absolute', zIndex: 20, left: 0, right: 0, marginTop: 4, background: 'var(--hd-card)', border: '1px solid var(--hd-border)', borderRadius: 8, overflow: 'hidden', maxHeight: 220, overflowY: 'auto' }}>
              {acctMatches.map(a => (
                <button key={a.id} type="button" onMouseDown={ev => { ev.preventDefault(); pickAccount(a) }}
                  className="w-full text-left px-3 py-2.5 text-sm text-white hover:bg-white/5" style={{ borderBottom: '1px solid var(--hd-border)' }}>
                  {a.fleet_name}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Unit dropdown (filtered by customer) */}
        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Unit</label>
          <select value={unitId} onChange={e => setUnitId(e.target.value)} className={inputCls} style={inputStyle}>
            <option value="">— Select unit —</option>
            {visibleUnits.map(u => (
              <option key={u.id} value={u.id}>{u.unit_number} — {u.manufacturer} {u.model}</option>
            ))}
          </select>
        </div>

        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Job Type</label>
          <select value={serviceType} onChange={e => setServiceType(e.target.value)} className={inputCls} style={inputStyle}>
            {JOB_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>

        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Estimated Hours</label>
          <input type="number" min="0" step="0.1" inputMode="decimal" value={estHours} onChange={e => setEstHours(e.target.value)} className={inputCls} style={inputStyle} />
        </div>

        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Scheduled Date *</label>
          <input type="date" value={scheduledDate} onChange={e => setScheduledDate(e.target.value)} className={inputCls} style={inputStyle} />
        </div>

        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Scheduled Time</label>
          <input type="time" value={scheduledTime} onChange={e => setScheduledTime(e.target.value)} className={inputCls} style={inputStyle} />
        </div>
      </div>

      {/* Service address. The single-line box parses a pasted address into the five
          fields below it; those stay visible and editable because the parser leaves a
          field blank rather than guessing it.
          AddressAutofill is the light-suite component shared with the quote and
          invoice forms, so it is inset on a light panel here rather than restyled —
          one parser and one input, not a dark-suite fork of both that could drift. */}
      <div>
        <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Service Address</label>
        <div className="rounded-lg p-3" style={{ background: '#F4F5F7', border: '1px solid var(--hd-border)' }}>
          <AddressAutofill value={address} onChange={setAddress} />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Address Line 1</label>
          <input value={address.address_line1} onChange={e => setAddress(a => ({ ...a, address_line1: e.target.value }))}
            placeholder="123 Main St" className={inputCls} style={inputStyle} />
        </div>
        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Address Line 2</label>
          <input value={address.address_line2} onChange={e => setAddress(a => ({ ...a, address_line2: e.target.value }))}
            placeholder="Suite / Unit (optional)" className={inputCls} style={inputStyle} />
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="col-span-2">
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>City</label>
          <input value={address.city} onChange={e => setAddress(a => ({ ...a, city: e.target.value }))}
            placeholder="Wauchula" className={inputCls} style={inputStyle} />
        </div>
        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>State</label>
          <input value={address.state} onChange={e => setAddress(a => ({ ...a, state: e.target.value }))}
            placeholder="FL" maxLength={2} className={inputCls} style={inputStyle} />
        </div>
        <div>
          <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Zip</label>
          <input value={address.zip} onChange={e => setAddress(a => ({ ...a, zip: e.target.value }))}
            placeholder="33873" inputMode="numeric" className={inputCls} style={inputStyle} />
        </div>
      </div>

      <div>
        <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Job Description</label>
        <textarea rows={2} value={jobDescription} onChange={e => setJobDescription(e.target.value)} placeholder="What needs to be done?" className={`${inputCls} resize-none`} style={inputStyle} />
      </div>

      <div>
        <label className={lblCls} style={{ color: 'var(--hd-text-faint)' }}>Notes</label>
        <textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Location, gate code, on-site contact…" className={`${inputCls} resize-none`} style={inputStyle} />
      </div>

      <div className="flex gap-3 pt-1">
        <button type="submit" disabled={saving} className="px-6 py-2.5 rounded-lg text-sm font-semibold text-on-accent disabled:opacity-60" style={{ background: HD_ORANGE }}>
          {saving ? 'Saving…' : 'Save Work Order'}
        </button>
        <Link href="/hd/work-orders" className="px-4 py-2.5 rounded-lg text-sm border" style={{ color: 'var(--hd-text-muted)', borderColor: 'var(--hd-border)' }}>{draftId ? 'Close (keep draft)' : 'Cancel'}</Link>
        {draftId && (
          <button type="button" onClick={() => void discardDraft()} className="px-4 py-2.5 rounded-lg text-sm border"
            style={{ color: 'var(--hd-negative)', borderColor: 'rgba(239,68,68,0.3)' }}>Discard draft</button>
        )}
      </div>
    </form>
  )
}
