'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type {
  Customer, CustomerListItem, Vehicle, ServiceRecord,
  CreateCustomerPayload, CreateVehiclePayload, CreateServicePayload,
} from '@/types/intel'
import { SERVICE_TYPES } from '@/lib/scheduler'
import { money } from '@/lib/format'
import { RemoveUnitButton } from '@/components/units/RemoveUnitDialog'
import { RemoveCustomerButton } from '@/components/units/RemoveCustomerDialog'
import AddressAutofill from '@/components/hd/AddressAutofill'
import BarcodeScanner, { isBarcodeDetectorSupported } from '@/components/inventory/BarcodeScanner'
import { checkVin } from '@/lib/vin-check'
import { lookupVin } from '@/components/shared/VinDecodeField'

// ─── Formatters ───────────────────────────────────────────────────────────────

/** The customer row as a plain record, for the migration-198 columns the type predates. */
const cx = (c: unknown) => c as Record<string, unknown>

function fmtDate(d: string) {
  const [y, m, day] = d.split('-').map(Number)
  return new Date(y, m - 1, day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

function fmtMoney(n: number | null) {
  if (n == null) return null
  return `${money(n)}`
}

// ─── Add Customer Form ────────────────────────────────────────────────────────

function AddCustomerForm({ onCreated }: { onCreated: (c: CustomerListItem) => void }) {
  const blank = {
    first_name: '', last_name: '', company_name: '', phone: '', email: '',
    address_line1: '', address_line2: '', city: '', state: '', zip: '',
    corp_address_line1: '', corp_address_line2: '', corp_city: '', corp_state: '', corp_zip: '',
    // No terms until someone sets them - a blank is "not set", never Net 30.
    payment_terms: '',
  }
  const [form, setForm]     = useState(blank)
  const [hasCorp, setHasCorp] = useState(false)
  const [loading, setLoad]  = useState(false)
  const [error, setError]   = useState<string | null>(null)

  function set(k: keyof typeof blank, v: string) { setForm(p => ({ ...p, [k]: v })) }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!form.first_name.trim() || !form.last_name.trim()) { setError('First and last name are required.'); return }
    setLoad(true); setError(null)
    const payload: CreateCustomerPayload = {
      first_name: form.first_name.trim(), last_name: form.last_name.trim(),
      // The business the work is for. Blank stays null - an empty string here would
      // make "no company" look like a company with no name in every picker.
      company_name: form.company_name.trim() || null,
      phone: form.phone || null, email: form.email || null,
      address_line1: form.address_line1 || null, address_line2: form.address_line2 || null,
      city: form.city || null, state: form.state || null, zip: form.zip || null,
      has_corp_address: hasCorp,
      corp_address_line1: hasCorp ? (form.corp_address_line1 || null) : null,
      corp_address_line2: hasCorp ? (form.corp_address_line2 || null) : null,
      corp_city: hasCorp ? (form.corp_city || null) : null,
      corp_state: hasCorp ? (form.corp_state || null) : null,
      corp_zip: hasCorp ? (form.corp_zip || null) : null,
      payment_terms: (form.payment_terms as CreateCustomerPayload['payment_terms']) || null,
    }
    try {
      const res = await fetch('/api/customers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Failed')
      onCreated({ ...data.customer, vehicles: [] })
      setForm(blank); setHasCorp(false)
    } catch (e) { setError(e instanceof Error ? e.message : 'Unknown error') }
    finally { setLoad(false) }
  }

  return (
    <form onSubmit={submit} className="nwi-card space-y-3 mb-4">
      <p className="font-condensed font-bold text-white text-base tracking-wide">+ ADD CUSTOMER</p>
      {error && <div className="alert-error">{error}</div>}
      <div className="grid grid-cols-2 gap-3">
        <div><label className="nwi-label">First name *</label><input value={form.first_name} onChange={e => set('first_name', e.target.value)} className="nwi-input" placeholder="Marcus" /></div>
        <div><label className="nwi-label">Last name *</label><input value={form.last_name} onChange={e => set('last_name', e.target.value)} className="nwi-input" placeholder="Rodriguez" /></div>
      </div>
      {/* THE COMPANY. customers.company_name has existed since migration 067 and
          there was nowhere to type it: this form had no field and POST /api/customers
          dropped the key, so the only writer was logHDCustomer as a side effect of
          saving an HD document. A heavy-duty customer is known by the name on the
          truck, and the HD quote picker searches this column. */}
      <div>
        <label className="nwi-label">Company</label>
        <input value={form.company_name} onChange={e => set('company_name', e.target.value)} className="nwi-input" placeholder="Black Horse Trucking LLC (optional)" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div><label className="nwi-label">Phone</label><input type="tel" value={form.phone} onChange={e => set('phone', e.target.value)} className="nwi-input" placeholder="(555) 867-5309" /></div>
        <div><label className="nwi-label">Email</label><input type="email" value={form.email} onChange={e => set('email', e.target.value)} className="nwi-input" placeholder="marcus@email.com" /></div>
      </div>

      <p className="nwi-label !mb-0 pt-1">Billing Address</p>
      {/* One line, typed or pasted, split into the fields below (lib/hd/address-parse,
          the HD forms' parser). No lookup service: nothing leaves the browser. */}
      <AddressAutofill dark
        value={{ address_line1: form.address_line1, address_line2: form.address_line2, city: form.city, state: form.state, zip: form.zip }}
        onChange={a => setForm(p => ({ ...p, ...a }))} />
      <div><label className="nwi-label">Address line 1</label><input value={form.address_line1} onChange={e => set('address_line1', e.target.value)} className="nwi-input" placeholder="4521 Main St" /></div>
      <div><label className="nwi-label">Address line 2</label><input value={form.address_line2} onChange={e => set('address_line2', e.target.value)} className="nwi-input" placeholder="Suite 200 (optional)" /></div>
      <div className="grid grid-cols-3 gap-3">
        <div><label className="nwi-label">City</label><input value={form.city} onChange={e => set('city', e.target.value)} className="nwi-input" placeholder="Dallas" /></div>
        <div><label className="nwi-label">State</label><input value={form.state} onChange={e => set('state', e.target.value)} className="nwi-input" placeholder="TX" /></div>
        <div><label className="nwi-label">ZIP</label><input value={form.zip} onChange={e => set('zip', e.target.value)} className="nwi-input" placeholder="75201" /></div>
      </div>

      <div><label className="nwi-label">Payment Terms</label>
        <select value={form.payment_terms} onChange={e => set('payment_terms', e.target.value)} className="nwi-input">
          <option value="">No terms set</option>
          <option value="net15">Net 15 (due in 15 days)</option>
          <option value="net30">Net 30 (due in 30 days)</option>
          <option value="net45">Net 45 (due in 45 days)</option>
        </select>
      </div>

      <label className="flex items-center gap-2 text-sm text-white/70 cursor-pointer pt-1">
        <input type="checkbox" checked={hasCorp} onChange={e => setHasCorp(e.target.checked)} className="accent-orange" />
        Different corporate/service address
      </label>
      {hasCorp && (
        <div className="space-y-3 border-l-2 border-orange/30 pl-3">
          <p className="nwi-label !mb-0">Corporate / Service Address</p>
          <div><label className="nwi-label">Address line 1</label><input value={form.corp_address_line1} onChange={e => set('corp_address_line1', e.target.value)} className="nwi-input" placeholder="100 Fleet Yard Rd" /></div>
          <div><label className="nwi-label">Address line 2</label><input value={form.corp_address_line2} onChange={e => set('corp_address_line2', e.target.value)} className="nwi-input" placeholder="Bay 4 (optional)" /></div>
          <div className="grid grid-cols-3 gap-3">
            <div><label className="nwi-label">City</label><input value={form.corp_city} onChange={e => set('corp_city', e.target.value)} className="nwi-input" placeholder="Fort Worth" /></div>
            <div><label className="nwi-label">State</label><input value={form.corp_state} onChange={e => set('corp_state', e.target.value)} className="nwi-input" placeholder="TX" /></div>
            <div><label className="nwi-label">ZIP</label><input value={form.corp_zip} onChange={e => set('corp_zip', e.target.value)} className="nwi-input" placeholder="76102" /></div>
          </div>
        </div>
      )}

      <button type="submit" disabled={loading} className="btn-primary text-sm py-2.5">{loading ? 'Saving…' : 'SAVE CUSTOMER'}</button>
    </form>
  )
}

// ─── Add Vehicle Form ─────────────────────────────────────────────────────────

function AddVehicleForm({ customerId, onCreated }: { customerId: string; onCreated: (v: Vehicle) => void }) {
  const blank = { year: '', make: '', model: '', trim: '', vin: '', color: '', mileage: '', license_plate: '', engine: '', transmission: '' }
  const [form, setForm]   = useState(blank)
  const [loading, setLoad] = useState(false)
  const [error, setError]  = useState<string | null>(null)

  function set(k: keyof typeof blank, v: string) { setForm(p => ({ ...p, [k]: v })) }

  // SCAN VIN (workstream 4). Offered only where the browser has a barcode detector,
  // decided after mount so the server render and the first client render agree.
  const [canScan, setCanScan] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [vinNote, setVinNote] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => { setCanScan(isBarcodeDetectorSupported()) }, [])

  /** A VIN that passed the check: decoded, and only EMPTY fields filled from it. */
  async function applyVin(vin: string) {
    setForm(p => ({ ...p, vin }))
    const r = await lookupVin(vin)
    if ('error' in r) { setVinNote({ ok: true, text: `VIN ${vin} checks out. ${r.error}` }); return }
    const v = r.vehicle
    setForm(p => ({
      ...p,
      year:   p.year.trim()   ? p.year   : (v.year ?? ''),
      make:   p.make.trim()   ? p.make   : (v.make ?? ''),
      model:  p.model.trim()  ? p.model  : (v.model ?? ''),
      engine: p.engine.trim() ? p.engine : (v.engine ?? ''),
    }))
    setVinNote({ ok: true, text: `VIN ${vin}: ${[v.year, v.make, v.model].filter(Boolean).join(' ')}` })
  }

  function scanned(raw: string) {
    setScanning(false)
    const c = checkVin(raw)
    // A misread is never put in the box, so it can never be saved.
    if (!c.ok) { setVinNote({ ok: false, text: `Scanned "${c.vin}" - ${c.reason}` }); return }
    void applyVin(c.vin)
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!form.make.trim() || !form.model.trim()) { setError('Make and model are required.'); return }
    // NEVER SAVE A FAILED VIN (lib/vin-check). Blank is fine: the VIN is optional.
    let vin = ''
    if (form.vin.trim()) {
      const c = checkVin(form.vin)
      if (!c.ok) { setError(`VIN: ${c.reason}`); return }
      vin = c.vin
    }
    setLoad(true); setError(null)
    const payload: CreateVehiclePayload = {
      customer_id: customerId, make: form.make.trim(), model: form.model.trim(),
      year: form.year ? Number(form.year) : null, trim: form.trim || null,
      vin: vin || null, color: form.color || null,
      mileage: form.mileage ? Number(form.mileage) : null,
      license_plate: form.license_plate || null, engine: form.engine || null,
      transmission: (form.transmission as CreateVehiclePayload['transmission']) || null,
    }
    try {
      const res = await fetch('/api/vehicles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Failed')
      onCreated({ ...data.vehicle, service_history: [] })
      setForm(blank)
    } catch (e) { setError(e instanceof Error ? e.message : 'Unknown error') }
    finally { setLoad(false) }
  }

  return (
    <form onSubmit={submit} className="bg-dark border border-dark-border rounded-xl p-4 space-y-3 mt-2">
      <p className="text-white/60 text-xs uppercase tracking-widest font-medium">Add Vehicle</p>
      {error && <div className="alert-error">{error}</div>}
      <div className="grid grid-cols-3 gap-2">
        <div><label className="nwi-label">Year</label><input type="number" value={form.year} onChange={e => set('year', e.target.value)} className="nwi-input" placeholder="2019" /></div>
        <div><label className="nwi-label">Make *</label><input value={form.make} onChange={e => set('make', e.target.value)} className="nwi-input" placeholder="Ford" /></div>
        <div><label className="nwi-label">Model *</label><input value={form.model} onChange={e => set('model', e.target.value)} className="nwi-input" placeholder="F-150" /></div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div><label className="nwi-label">Trim</label><input value={form.trim} onChange={e => set('trim', e.target.value)} className="nwi-input" placeholder="XLT" /></div>
        <div><label className="nwi-label">Color</label><input value={form.color} onChange={e => set('color', e.target.value)} className="nwi-input" placeholder="Magnetic Gray" /></div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="nwi-label">VIN</label>
          <div className="flex gap-1">
            <input value={form.vin} onChange={e => { set('vin', e.target.value.toUpperCase()); setVinNote(null) }}
              onBlur={e => { const c = checkVin(e.target.value); if (e.target.value.trim()) { if (c.ok) void applyVin(c.vin); else setVinNote({ ok: false, text: c.reason }) } }}
              className="nwi-input font-mono" placeholder="1FTFW1ET…" maxLength={18} data-testid="vehicle-vin" />
            {canScan && (
              <button type="button" onClick={() => { setVinNote(null); setScanning(true) }} data-testid="vin-scan"
                className="shrink-0 px-2 rounded-lg border border-dark-border text-white/70 text-xs hover:text-orange">Scan</button>
            )}
          </div>
          {vinNote && <p data-testid="vin-note" className={`text-xs mt-1 ${vinNote.ok ? 'text-white/50' : 'text-amber-300'}`}>{vinNote.text}</p>}
        </div>
        <div><label className="nwi-label">License Plate</label><input value={form.license_plate} onChange={e => set('license_plate', e.target.value.toUpperCase())} className="nwi-input" placeholder="ABC-1234" /></div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div><label className="nwi-label">Current Mileage</label><input type="number" value={form.mileage} onChange={e => set('mileage', e.target.value)} className="nwi-input" placeholder="85000" /></div>
        <div>
          <label className="nwi-label">Transmission</label>
          <select value={form.transmission} onChange={e => set('transmission', e.target.value)} className="nwi-input">
            <option value="">— Select —</option>
            <option value="automatic">Automatic</option>
            <option value="manual">Manual</option>
            <option value="cvt">CVT</option>
            <option value="other">Other</option>
          </select>
        </div>
      </div>
      <div className="flex gap-2">
        <button type="submit" disabled={loading} className="flex-1 btn-primary text-sm py-2">{loading ? 'Saving…' : 'ADD VEHICLE'}</button>
      </div>
      {scanning && <BarcodeScanner title="SCAN VIN" onScanned={scanned} onClose={() => setScanning(false)} />}
    </form>
  )
}

// ─── Log Service Form ─────────────────────────────────────────────────────────

function LogServiceForm({ vehicleId, onLogged }: { vehicleId: string; onLogged: (r: ServiceRecord) => void }) {
  const today = new Date().toISOString().slice(0, 10)
  const blank = { service_date: today, service_type: '', mileage: '', amount: '', tech_notes: '', next_service_date: '', next_service_mileage: '' }
  const [form, setForm]   = useState(blank)
  const [loading, setLoad] = useState(false)
  const [error, setError]  = useState<string | null>(null)

  function set(k: keyof typeof blank, v: string) { setForm(p => ({ ...p, [k]: v })) }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!form.service_date || !form.service_type) { setError('Date and service type are required.'); return }
    setLoad(true); setError(null)
    const payload: CreateServicePayload = {
      vehicle_id: vehicleId, service_date: form.service_date,
      service_type: form.service_type, tech_notes: form.tech_notes || null,
      mileage_at_service: form.mileage ? Number(form.mileage) : null,
      amount_charged: form.amount ? Number(form.amount) : null,
      next_service_date: form.next_service_date || null,
      next_service_mileage: form.next_service_mileage ? Number(form.next_service_mileage) : null,
    }
    try {
      const res = await fetch('/api/service-history', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Failed')
      onLogged(data.record)
      setForm(blank)
    } catch (e) { setError(e instanceof Error ? e.message : 'Unknown error') }
    finally { setLoad(false) }
  }

  return (
    <form onSubmit={submit} className="bg-dark border border-orange/20 rounded-xl p-4 space-y-3 mt-2">
      <p className="text-orange text-xs uppercase tracking-widest font-medium">Log Service Visit</p>
      {error && <div className="alert-error">{error}</div>}
      <div className="grid grid-cols-2 gap-2">
        <div><label className="nwi-label">Date *</label><input type="date" value={form.service_date} onChange={e => set('service_date', e.target.value)} className="nwi-input" /></div>
        <div>
          <label className="nwi-label">Service Type *</label>
          <select value={form.service_type} onChange={e => set('service_type', e.target.value)} className="nwi-input">
            <option value="">— Select —</option>
            {SERVICE_TYPES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div><label className="nwi-label">Mileage</label><input type="number" value={form.mileage} onChange={e => set('mileage', e.target.value)} className="nwi-input" placeholder="85,000" /></div>
        <div><label className="nwi-label">Amount Charged ($)</label><input type="number" step="0.01" value={form.amount} onChange={e => set('amount', e.target.value)} className="nwi-input" placeholder="89.99" /></div>
      </div>
      <div><label className="nwi-label">Tech Notes</label><textarea rows={2} value={form.tech_notes} onChange={e => set('tech_notes', e.target.value)} className="nwi-input resize-none" placeholder="Replaced oil filter, used 5W-30 full synthetic…" /></div>
      <div className="border-t border-dark-border pt-3">
        <p className="text-white/30 text-xs uppercase tracking-widest mb-2">Next Service Reminder (optional)</p>
        <div className="grid grid-cols-2 gap-2">
          <div><label className="nwi-label">Next Service Date</label><input type="date" value={form.next_service_date} onChange={e => set('next_service_date', e.target.value)} className="nwi-input" /></div>
          <div><label className="nwi-label">Next Service Mileage</label><input type="number" value={form.next_service_mileage} onChange={e => set('next_service_mileage', e.target.value)} className="nwi-input" placeholder="88,000" /></div>
        </div>
      </div>
      <button type="submit" disabled={loading} className="w-full bg-orange hover:bg-orange-hover text-white font-condensed font-semibold rounded-lg py-2 text-sm transition-colors disabled:opacity-50">
        {loading ? 'Logging…' : 'LOG SERVICE VISIT'}
      </button>
    </form>
  )
}

const JOB_STATUS_COLORS: Record<string, string> = {
  scheduled:   'text-blue-300',
  en_route:    'text-yellow-400',
  in_progress: 'text-orange',
  completed:   'text-success',
  cancelled:   'text-white/30',
  no_show:     'text-danger',
}

// ─── Vehicle Card ─────────────────────────────────────────────────────────────

function VehicleCard({ vehicle, onServiceLogged, onRemoved, slug }: {
  vehicle: Vehicle
  onServiceLogged: (vehicleId: string, record: ServiceRecord) => void
  onRemoved: () => void
  slug?: string
}) {
  // Retired (lib/unit-removal): off every job picker, history kept, nothing new logged.
  const retired = !!vehicle.retired_at
  const [expanded, setExpanded] = useState(false)
  const [showLog, setShowLog]   = useState(false)
  const history  = vehicle.service_history ?? []
  const jobsList = (vehicle.jobs ?? []).filter(j => j.status !== 'cancelled')

  return (
    <div className="rounded-xl border border-dark-border bg-dark overflow-hidden">
      {/* Vehicle header */}
      <button className="w-full flex items-center justify-between p-3 text-left hover:bg-dark-lighter transition-colors" onClick={() => setExpanded(e => !e)}>
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 bg-blue/10 border border-blue/30 rounded-lg flex items-center justify-center flex-shrink-0">
            <svg className="w-4 h-4 text-blue-light" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24">
              <path d="M5 17H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v5a2 2 0 0 1-2 2h-2" />
              <circle cx="7.5" cy="17.5" r="2.5" /><circle cx="17.5" cy="17.5" r="2.5" />
            </svg>
          </div>
          <div>
            <p className="text-white font-semibold text-sm">
              {vehicle.year ? `${vehicle.year} ` : ''}{vehicle.make} {vehicle.model}
              {vehicle.trim ? <span className="text-white/40 font-normal"> {vehicle.trim}</span> : null}
              {retired && <span data-testid="vehicle-retired-badge" className="ml-2 text-[10px] font-bold bg-white/10 text-white/50 rounded px-1.5 py-0.5">RETIRED</span>}
            </p>
            <p className="text-white/40 text-xs">
              {[vehicle.color, vehicle.license_plate, vehicle.mileage ? `${vehicle.mileage.toLocaleString()} mi` : null].filter(Boolean).join(' · ')}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-white/30 text-xs">{history.length} visit{history.length !== 1 ? 's' : ''}</span>
          <svg className={`w-4 h-4 text-white/30 transition-transform ${expanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {expanded && (
        <div className="px-3 pb-3 border-t border-dark-border space-y-3 pt-3">
          {/* Vehicle detail chips */}
          <div className="flex flex-wrap gap-1.5">
            {vehicle.vin && <span className="text-[10px] bg-dark-input border border-dark-border rounded px-2 py-0.5 text-white/50 font-mono">{vehicle.vin}</span>}
            {vehicle.engine && <span className="text-[10px] bg-dark-input border border-dark-border rounded px-2 py-0.5 text-white/50">{vehicle.engine}</span>}
            {vehicle.transmission && <span className="text-[10px] bg-dark-input border border-dark-border rounded px-2 py-0.5 text-white/50 capitalize">{vehicle.transmission}</span>}
          </div>

          {/* Service history timeline */}
          {history.length > 0 ? (
            <div className="space-y-2">
              <p className="text-white/30 text-xs uppercase tracking-widest">Service History</p>
              {history.map((r, idx) => (
                <div key={r.id} className="flex gap-3">
                  <div className="flex flex-col items-center">
                    <div className={`w-2 h-2 rounded-full mt-1 flex-shrink-0 ${idx === 0 ? 'bg-orange' : 'bg-white/20'}`} />
                    {idx < history.length - 1 && <div className="w-px flex-1 bg-dark-border mt-1" />}
                  </div>
                  <div className="pb-3 min-w-0">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span className="text-white text-xs font-semibold">{r.service_type}</span>
                      <span className="text-white/40 text-xs">{fmtDate(r.service_date)}</span>
                      {r.amount_charged && <span className="text-success text-xs font-medium">{fmtMoney(r.amount_charged)}</span>}
                    </div>
                    {r.mileage_at_service && <p className="text-white/30 text-xs">{r.mileage_at_service.toLocaleString()} mi</p>}
                    {r.tech_notes && <p className="text-white/50 text-xs mt-0.5 leading-relaxed">{r.tech_notes}</p>}
                    {r.next_service_date && (
                      <p className="text-blue-light text-[10px] mt-1">
                        Next: {fmtDate(r.next_service_date)}
                        {r.next_service_mileage ? ` · ${r.next_service_mileage.toLocaleString()} mi` : ''}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-white/25 text-xs">No service records yet.</p>
          )}

          {/* Booked job history */}
          {jobsList.length > 0 && (
            <div className="space-y-1.5 border-t border-dark-border pt-3">
              <div className="flex items-center justify-between">
                <p className="text-white/30 text-xs uppercase tracking-widest">Job History</p>
                {slug && (
                  <a
                    href={`/book/${slug}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[11px] bg-orange hover:bg-orange-hover text-white font-condensed font-semibold rounded px-2.5 py-1 transition-colors whitespace-nowrap"
                  >
                    + Rebook
                  </a>
                )}
              </div>
              {jobsList.map(j => {
                const label = j.services && j.services.length > 1
                  ? j.services.join(', ')
                  : j.service_type
                return (
                  <div key={j.id} className="flex items-center gap-2 text-xs">
                    <span className="text-white/40 whitespace-nowrap">{fmtDate(j.job_date)}</span>
                    <span className="text-white/70 min-w-0 truncate">{label}</span>
                    <span className={`ml-auto whitespace-nowrap font-medium capitalize ${JOB_STATUS_COLORS[j.status] ?? 'text-white/30'}`}>
                      {j.status.replace('_', ' ')}
                    </span>
                  </div>
                )
              })}
            </div>
          )}

          <div className="flex justify-end">
            <RemoveUnitButton
              product="ld"
              unitId={vehicle.id}
              unitLabel={[vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') + (vehicle.vin ? ` · ${vehicle.vin}` : '')}
              retired={retired}
              onDone={onRemoved}
            />
          </div>

          {/* Log service toggle */}
          {!retired && <button
            onClick={() => setShowLog(s => !s)}
            className="w-full text-xs border border-orange/30 text-orange hover:bg-orange/10 rounded-lg py-1.5 transition-colors"
          >
            {showLog ? '× Cancel' : '+ Log Service Visit'}
          </button>}

          {showLog && !retired && (
            <LogServiceForm
              vehicleId={vehicle.id}
              onLogged={(record) => {
                onServiceLogged(vehicle.id, record)
                setShowLog(false)
              }}
            />
          )}
        </div>
      )}
    </div>
  )
}

// ─── Customer Profile Panel ───────────────────────────────────────────────────

function CustomerProfile({
  customerId,
  onClose,
  onUpdated,
  onRemoved,
  slug,
}: {
  customerId: string
  onClose: () => void
  onUpdated: (c: CustomerListItem) => void
  onRemoved: (id: string) => void
  slug?: string
}) {
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [loading, setLoading]   = useState(true)
  const [error, setError]       = useState<string | null>(null)
  const [editMode, setEditMode] = useState(false)
  const [showAddVehicle, setShowAddVehicle] = useState(false)
  const [editForm, setEditForm] = useState<Record<string, string>>({})
  const [editHasCorp, setEditHasCorp] = useState(false)
  const [saving, setSaving]     = useState(false)
  // The Retired filter: retired vehicles are hidden until asked for.
  const [showRetired, setShowRetired] = useState(false)

  const fetchCustomer = useCallback(async () => {
    setLoading(true); setError(null)
    try {
      // include_retired: this is the one screen that lists them (behind the filter).
      const res = await fetch(`/api/customers/${customerId}?include_retired=1`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setCustomer(data.customer)
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed') }
    finally { setLoading(false) }
  }, [customerId])

  useEffect(() => { fetchCustomer() }, [fetchCustomer])

  function startEdit() {
    if (!customer) return
    setEditForm({
      first_name: customer.first_name, last_name: customer.last_name,
      phone: customer.phone ?? '', email: customer.email ?? '',
      address_line1: customer.address_line1 ?? '', address_line2: customer.address_line2 ?? '',
      city: customer.city ?? '', state: customer.state ?? '', zip: customer.zip ?? '',
      corp_address_line1: customer.corp_address_line1 ?? '', corp_address_line2: customer.corp_address_line2 ?? '',
      corp_city: customer.corp_city ?? '', corp_state: customer.corp_state ?? '', corp_zip: customer.corp_zip ?? '',
      payment_terms: customer.payment_terms ?? '',
      notes: customer.notes ?? '',
      // Tax exemption (migration 198), as strings like the rest of this form.
      tax_exempt_parts: cx(customer).tax_exempt_parts === true ? 'true' : '',
      tax_exempt_labor: cx(customer).tax_exempt_labor === true ? 'true' : '',
      tax_exempt_certificate: String(cx(customer).tax_exempt_certificate ?? ''),
    })
    setEditHasCorp(!!customer.has_corp_address)
    setEditMode(true)
  }

  async function saveEdit(e: React.FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await fetch(`/api/customers/${customerId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          first_name: editForm.first_name, last_name: editForm.last_name,
          phone: editForm.phone || null, email: editForm.email || null,
          address_line1: editForm.address_line1 || null, address_line2: editForm.address_line2 || null,
          city: editForm.city || null, state: editForm.state || null, zip: editForm.zip || null,
          has_corp_address: editHasCorp,
          corp_address_line1: editHasCorp ? (editForm.corp_address_line1 || null) : null,
          corp_address_line2: editHasCorp ? (editForm.corp_address_line2 || null) : null,
          corp_city: editHasCorp ? (editForm.corp_city || null) : null,
          corp_state: editHasCorp ? (editForm.corp_state || null) : null,
          corp_zip: editHasCorp ? (editForm.corp_zip || null) : null,
          payment_terms: editForm.payment_terms || null,
          notes: editForm.notes || null,
          // Only once 198 is applied (the row then carries the columns); the server
          // refuses an exemption with no certificate number.
          ...(customer && 'tax_exempt_parts' in cx(customer) ? {
            tax_exempt_parts: editForm.tax_exempt_parts === 'true',
            tax_exempt_labor: editForm.tax_exempt_labor === 'true',
            tax_exempt_certificate: editForm.tax_exempt_certificate || null,
          } : {}),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setCustomer(prev => prev ? { ...prev, ...data.customer } : data.customer)
      onUpdated({ id: customerId, first_name: data.customer.first_name, last_name: data.customer.last_name, phone: data.customer.phone, email: data.customer.email, vehicles: (customer?.vehicles ?? []).map(v => ({ id: v.id })) })
      setEditMode(false)
    } catch (e) { alert(e instanceof Error ? e.message : 'Failed to save') }
    finally { setSaving(false) }
  }

  function handleVehicleAdded(v: Vehicle) {
    setCustomer(prev => prev ? { ...prev, vehicles: [...(prev.vehicles ?? []), v] } : prev)
    onUpdated({ id: customerId, first_name: customer!.first_name, last_name: customer!.last_name, phone: customer!.phone, email: customer!.email, vehicles: [...(customer?.vehicles ?? []).map(vv => ({ id: vv.id })), { id: v.id }] })
    setShowAddVehicle(false)
  }

  // After a retire or delete: re-read, and give the list the count of vehicles in service.
  async function handleVehicleRemoved() {
    try {
      const res  = await fetch(`/api/customers/${customerId}?include_retired=1`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      const c = data.customer as Customer
      setCustomer(c)
      onUpdated({ id: customerId, first_name: c.first_name, last_name: c.last_name, phone: c.phone, email: c.email, vehicles: (c.vehicles ?? []).filter(v => !v.retired_at).map(v => ({ id: v.id })) })
    } catch { void fetchCustomer() }
  }

  function handleServiceLogged(vehicleId: string, record: ServiceRecord) {
    setCustomer(prev => {
      if (!prev) return prev
      return {
        ...prev,
        vehicles: (prev.vehicles ?? []).map(v =>
          v.id === vehicleId
            ? { ...v, service_history: [record, ...(v.service_history ?? [])] }
            : v,
        ),
      }
    })
  }

  return (
    <div className="flex flex-col h-full">
      {/* Panel header */}
      <div className="flex items-center justify-between p-4 border-b border-dark-border flex-shrink-0">
        {loading || !customer ? (
          <div className="h-6 w-40 bg-dark-lighter rounded animate-pulse" />
        ) : (
          <div>
            <h2 className="font-condensed font-bold text-xl text-white tracking-wide">
              {customer.first_name} {customer.last_name}
            </h2>
            <p className="text-white/40 text-xs">{(customer.vehicles ?? []).filter(v => !v.retired_at).length} vehicle{(customer.vehicles ?? []).filter(v => !v.retired_at).length !== 1 ? 's' : ''}</p>
          </div>
        )}
        <div className="flex items-center gap-2">
          {customer?.retired_at && (
            <span data-testid="customer-retired-badge" className="text-[10px] font-bold bg-white/10 text-white/50 rounded px-1.5 py-0.5">RETIRED</span>
          )}
          {!editMode && customer && (
            <RemoveCustomerButton
              product="ld"
              customerId={customerId}
              customerLabel={[customer.first_name, customer.last_name].filter(Boolean).join(' ')}
              onDone={() => onRemoved(customerId)}
            />
          )}
          {!editMode && customer && (
            <button onClick={startEdit} className="text-xs border border-dark-border rounded-lg px-3 py-1.5 text-white/50 hover:text-white hover:border-white/30 transition-colors">Edit</button>
          )}
          <button onClick={onClose} className="w-7 h-7 flex items-center justify-center rounded-lg border border-dark-border text-white/40 hover:text-white hover:border-white/30 transition-colors">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>
      </div>

      {/* Panel body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-5">
        {loading && <div className="text-white/30 text-sm text-center py-10">Loading…</div>}
        {error && <div className="alert-error">{error}</div>}

        {customer && !loading && (
          <>
            {/* Edit form */}
            {editMode ? (
              <form onSubmit={saveEdit} className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <div><label className="nwi-label">First name</label><input value={editForm.first_name} onChange={e => setEditForm(p => ({ ...p, first_name: e.target.value }))} className="nwi-input" /></div>
                  <div><label className="nwi-label">Last name</label><input value={editForm.last_name} onChange={e => setEditForm(p => ({ ...p, last_name: e.target.value }))} className="nwi-input" /></div>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div><label className="nwi-label">Phone</label><input value={editForm.phone} onChange={e => setEditForm(p => ({ ...p, phone: e.target.value }))} className="nwi-input" /></div>
                  <div><label className="nwi-label">Email</label><input type="email" value={editForm.email} onChange={e => setEditForm(p => ({ ...p, email: e.target.value }))} className="nwi-input" /></div>
                </div>
                <p className="nwi-label !mb-0 pt-1">Billing Address</p>
                <div><label className="nwi-label">Address line 1</label><input value={editForm.address_line1} onChange={e => setEditForm(p => ({ ...p, address_line1: e.target.value }))} className="nwi-input" /></div>
                <div><label className="nwi-label">Address line 2</label><input value={editForm.address_line2} onChange={e => setEditForm(p => ({ ...p, address_line2: e.target.value }))} className="nwi-input" placeholder="Suite 200 (optional)" /></div>
                <div className="grid grid-cols-3 gap-2">
                  <div><label className="nwi-label">City</label><input value={editForm.city} onChange={e => setEditForm(p => ({ ...p, city: e.target.value }))} className="nwi-input" /></div>
                  <div><label className="nwi-label">State</label><input value={editForm.state} onChange={e => setEditForm(p => ({ ...p, state: e.target.value }))} className="nwi-input" /></div>
                  <div><label className="nwi-label">ZIP</label><input value={editForm.zip} onChange={e => setEditForm(p => ({ ...p, zip: e.target.value }))} className="nwi-input" /></div>
                </div>
                <div><label className="nwi-label">Payment Terms</label>
                  <select value={editForm.payment_terms} onChange={e => setEditForm(p => ({ ...p, payment_terms: e.target.value }))} className="nwi-input">
                    <option value="">No terms set</option>
                    <option value="net15">Net 15 (due in 15 days)</option>
                    <option value="net30">Net 30 (due in 30 days)</option>
                    <option value="net45">Net 45 (due in 45 days)</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 text-sm text-white/70 cursor-pointer pt-1">
                  <input type="checkbox" checked={editHasCorp} onChange={e => setEditHasCorp(e.target.checked)} className="accent-orange" />
                  Different corporate/service address
                </label>
                {editHasCorp && (
                  <div className="space-y-2 border-l-2 border-orange/30 pl-3">
                    <p className="nwi-label !mb-0">Corporate / Service Address</p>
                    <div><label className="nwi-label">Address line 1</label><input value={editForm.corp_address_line1} onChange={e => setEditForm(p => ({ ...p, corp_address_line1: e.target.value }))} className="nwi-input" /></div>
                    <div><label className="nwi-label">Address line 2</label><input value={editForm.corp_address_line2} onChange={e => setEditForm(p => ({ ...p, corp_address_line2: e.target.value }))} className="nwi-input" placeholder="Bay 4 (optional)" /></div>
                    <div className="grid grid-cols-3 gap-2">
                      <div><label className="nwi-label">City</label><input value={editForm.corp_city} onChange={e => setEditForm(p => ({ ...p, corp_city: e.target.value }))} className="nwi-input" /></div>
                      <div><label className="nwi-label">State</label><input value={editForm.corp_state} onChange={e => setEditForm(p => ({ ...p, corp_state: e.target.value }))} className="nwi-input" /></div>
                      <div><label className="nwi-label">ZIP</label><input value={editForm.corp_zip} onChange={e => setEditForm(p => ({ ...p, corp_zip: e.target.value }))} className="nwi-input" /></div>
                    </div>
                  </div>
                )}
                <div><label className="nwi-label">Notes</label><textarea rows={2} value={editForm.notes} onChange={e => setEditForm(p => ({ ...p, notes: e.target.value }))} className="nwi-input resize-none" /></div>
                {/* Tax exemption (migration 198): every new quote, work order and invoice for
                    this customer starts exempt on what is ticked. Parts and labor separately. */}
                {customer && 'tax_exempt_parts' in cx(customer) && (
                  <div className="rounded-lg border border-white/10 p-3 space-y-2" data-testid="customer-tax-exemption">
                    <p className="nwi-label">Sales tax exemption</p>
                    <div className="flex gap-5 flex-wrap text-sm text-white/80">
                      <label className="flex items-center gap-2"><input type="checkbox" checked={editForm.tax_exempt_parts === 'true'}
                        onChange={e => setEditForm(p => ({ ...p, tax_exempt_parts: e.target.checked ? 'true' : '' }))} /> Exempt on parts</label>
                      <label className="flex items-center gap-2"><input type="checkbox" checked={editForm.tax_exempt_labor === 'true'}
                        onChange={e => setEditForm(p => ({ ...p, tax_exempt_labor: e.target.checked ? 'true' : '' }))} /> Exempt on labor</label>
                    </div>
                    <div><label className="nwi-label">Exemption certificate number</label>
                      <input value={editForm.tax_exempt_certificate} placeholder="Required when exempt"
                        onChange={e => setEditForm(p => ({ ...p, tax_exempt_certificate: e.target.value }))} className="nwi-input" /></div>
                  </div>
                )}
                <div className="flex gap-2">
                  <button type="button" onClick={() => setEditMode(false)} className="flex-1 border border-dark-border rounded-lg py-2 text-white/50 hover:text-white text-sm transition-colors">Cancel</button>
                  <button type="submit" disabled={saving} className="flex-1 bg-orange hover:bg-orange-hover text-white font-condensed font-semibold rounded-lg py-2 text-sm transition-colors disabled:opacity-50">{saving ? 'Saving…' : 'SAVE'}</button>
                </div>
              </form>
            ) : (
              /* Customer info display */
              <div className="space-y-1">
                {customer.phone  && <p className="text-white/70 text-sm">📞 {customer.phone}</p>}
                {customer.email  && <p className="text-white/70 text-sm">✉️ {customer.email}</p>}
                {customer.address_line1 && (
                  <p className="text-white/50 text-sm">
                    {customer.has_corp_address && <span className="text-white/30">Billing: </span>}📍 {[customer.address_line1, customer.address_line2, customer.city, customer.state, customer.zip].filter(Boolean).join(', ')}
                  </p>
                )}
                {customer.has_corp_address && customer.corp_address_line1 && (
                  <p className="text-white/50 text-sm">
                    <span className="text-white/30">Service: </span>🏢 {[customer.corp_address_line1, customer.corp_address_line2, customer.corp_city, customer.corp_state, customer.corp_zip].filter(Boolean).join(', ')}
                  </p>
                )}
                <p className="text-white/40 text-xs">Terms: {customer.payment_terms ? customer.payment_terms.replace('net', 'Net ') : 'not set'}</p>
                {customer.notes  && <p className="text-white/40 text-xs mt-2 italic">{customer.notes}</p>}
              </div>
            )}

            {/* Vehicles */}
            <div>
              <div className="flex items-center justify-between mb-3">
                <p className="text-white/40 text-xs uppercase tracking-widest">Vehicles</p>
                <button onClick={() => setShowAddVehicle(s => !s)} className="text-xs text-orange hover:text-orange-light transition-colors">
                  {showAddVehicle ? '× Cancel' : '+ Add Vehicle'}
                </button>
              </div>

              {showAddVehicle && (
                <AddVehicleForm customerId={customerId} onCreated={handleVehicleAdded} />
              )}

              <div className="space-y-2 mt-2">
                {(customer.vehicles ?? []).filter(v => !v.retired_at).length === 0 && !showAddVehicle && (
                  <p className="text-white/25 text-xs text-center py-4">No vehicles on file. Add one above.</p>
                )}
                {(customer.vehicles ?? []).filter(v => !v.retired_at).map(v => (
                  <VehicleCard key={v.id} vehicle={v} onServiceLogged={handleServiceLogged} onRemoved={handleVehicleRemoved} slug={slug} />
                ))}
                {(customer.vehicles ?? []).some(v => v.retired_at) && (
                  <button
                    type="button"
                    data-testid="vehicles-retired-filter"
                    onClick={() => setShowRetired(s => !s)}
                    className="text-xs text-white/40 hover:text-white/70 transition-colors"
                  >
                    {showRetired ? 'Hide retired' : `Show retired (${(customer.vehicles ?? []).filter(v => v.retired_at).length})`}
                  </button>
                )}
                {showRetired && (customer.vehicles ?? []).filter(v => v.retired_at).map(v => (
                  <VehicleCard key={v.id} vehicle={v} onServiceLogged={handleServiceLogged} onRemoved={handleVehicleRemoved} slug={slug} />
                ))}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function CustomersTab({ slug }: { slug?: string }) {
  const [customers,    setCustomers]  = useState<CustomerListItem[]>([])
  const [loading,      setLoading]    = useState(true)
  const [error,        setError]      = useState<string | null>(null)
  const [search,       setSearch]     = useState('')
  const [selectedId,   setSelectedId] = useState<string | null>(null)
  const [showAddForm,  setShowAddForm] = useState(false)
  // The Retired filter: retired customers (lib/customer-removal) are listed only here.
  const [showRetired,  setShowRetired] = useState(false)
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetchCustomers = useCallback(async (q?: string) => {
    setLoading(true); setError(null)
    try {
      const qs  = new URLSearchParams({ ...(q ? { search: q } : {}), ...(showRetired ? { retired: '1' } : {}) })
      const url = `/api/customers${qs.size ? `?${qs}` : ''}`
      const res = await fetch(url)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      setCustomers(data.customers ?? [])
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed') }
    finally { setLoading(false) }
  }, [showRetired])

  useEffect(() => { fetchCustomers(search || undefined) }, [fetchCustomers]) // eslint-disable-line react-hooks/exhaustive-deps

  function handleSearchChange(val: string) {
    setSearch(val)
    if (searchTimeout.current) clearTimeout(searchTimeout.current)
    searchTimeout.current = setTimeout(() => fetchCustomers(val || undefined), 300)
  }

  function handleCustomerCreated(c: CustomerListItem) {
    setCustomers(prev => [c, ...prev].sort((a, b) => a.last_name.localeCompare(b.last_name)))
    setShowAddForm(false)
    setSelectedId(c.id)
  }

  function handleCustomerUpdated(c: CustomerListItem) {
    setCustomers(prev => prev.map(x => x.id === c.id ? { ...x, ...c } : x))
  }

  return (
    <div className="flex gap-5 h-[calc(100vh-220px)] min-h-[500px]">
      {/* ── Left: customer list ── */}
      <div className={`flex flex-col ${selectedId ? 'hidden lg:flex lg:w-80 flex-shrink-0' : 'flex-1'}`}>
        {/* Search + Add */}
        <div className="flex gap-2 mb-3">
          <div className="relative flex-1">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-white/30" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <circle cx="11" cy="11" r="8" /><path strokeLinecap="round" d="M21 21l-4.35-4.35" />
            </svg>
            <input
              type="text"
              placeholder="Search customers…"
              value={search}
              onChange={e => handleSearchChange(e.target.value)}
              className="nwi-input pl-9"
            />
          </div>
          <button
            onClick={() => setShowAddForm(s => !s)}
            className={`flex-shrink-0 px-3 rounded-lg border text-sm font-medium transition-colors ${showAddForm ? 'bg-orange text-white border-orange' : 'border-dark-border text-white/50 hover:text-white hover:border-white/30'}`}
          >
            {showAddForm ? '×' : '+'}
          </button>
        </div>

        {showAddForm && (
          <AddCustomerForm onCreated={handleCustomerCreated} />
        )}

        <button
          type="button"
          data-testid="customers-retired-filter"
          onClick={() => { setShowRetired(s => !s); setSelectedId(null) }}
          className="self-start text-xs text-white/40 hover:text-white/70 transition-colors mb-2"
        >
          {showRetired ? 'Showing retired customers - show active' : 'Show retired customers'}
        </button>

        {/* List */}
        <div className="flex-1 overflow-y-auto space-y-1 pr-1">
          {loading && <div className="text-white/30 text-sm text-center py-10">Loading…</div>}
          {error   && <div className="alert-error">{error}</div>}

          {!loading && customers.length === 0 && (
            <div className="text-center py-16">
              <p className="text-4xl mb-3">👤</p>
              <p className="font-condensed font-bold text-xl text-white mb-2">NO CUSTOMERS YET</p>
              <p className="text-white/40 text-sm">{search ? 'No results for that search.' : 'Add your first customer above.'}</p>
            </div>
          )}

          {customers.map(c => (
            <button
              key={c.id}
              onClick={() => setSelectedId(c.id)}
              className={`w-full text-left rounded-xl border px-4 py-3 transition-colors ${
                selectedId === c.id
                  ? 'border-orange bg-orange/10'
                  : 'border-dark-border hover:border-white/20 bg-dark-card'
              }`}
            >
              <p className="font-semibold text-white text-sm">{c.last_name}, {c.first_name}</p>
              <div className="flex items-center gap-3 mt-0.5">
                {c.phone && <span className="text-white/40 text-xs">{c.phone}</span>}
                <span className="text-white/30 text-xs ml-auto">{(c.vehicles ?? []).length} vehicle{(c.vehicles ?? []).length !== 1 ? 's' : ''}</span>
              </div>
              {c.email && <p className="text-white/30 text-xs truncate">{c.email}</p>}
            </button>
          ))}
        </div>
      </div>

      {/* ── Right: customer profile ── */}
      {selectedId ? (
        <div className="flex-1 min-w-0 nwi-card p-0 overflow-hidden">
          <CustomerProfile
            customerId={selectedId}
            onClose={() => setSelectedId(null)}
            onUpdated={handleCustomerUpdated}
            onRemoved={id => { setCustomers(prev => prev.filter(x => x.id !== id)); setSelectedId(null) }}
            slug={slug}
          />
        </div>
      ) : (
        <div className="hidden lg:flex flex-1 items-center justify-center nwi-card">
          <div className="text-center">
            <div className="w-14 h-14 bg-blue/10 border border-blue/30 rounded-2xl flex items-center justify-center mx-auto mb-4">
              <svg className="w-7 h-7 text-blue-light" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
            </div>
            <p className="font-condensed font-bold text-xl text-white mb-1">SELECT A CUSTOMER</p>
            <p className="text-white/40 text-sm">Pick a customer from the list to view their profile, vehicles, and service history.</p>
          </div>
        </div>
      )}
    </div>
  )
}
