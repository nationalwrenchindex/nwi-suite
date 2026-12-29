'use client'

import { useState, useEffect, useRef } from 'react'
import { useHdExtrasSettingsState } from '@/lib/hd/use-hd-extras-settings'
import { serviceCallColumns } from '@/lib/hd/hd-extras'
import { ExtrasInputs } from '@/components/shared/ExtrasFields'
import {
  computeExtras, extrasColumns, extrasDisplayRows, extrasDelta, extrasAgree,
} from '@/lib/billable-extras'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import VinDecodeField from '@/components/shared/VinDecodeField'
import { computeDueDate, termsDisplay } from '@/lib/hd/payment-terms'
import { useTaxSettings } from '@/lib/use-tax-settings'
import { useHdFeeSettings, shopHdLaborRate } from '@/lib/hd/use-fee-settings'
import { NO_HD_LABOR_RATE } from '@/lib/hd/labor-rate'
import { taxDisplayRows } from '@/lib/tax'
import { hdDocumentTax, hdTaxableBase } from '@/lib/hd/document-tax'
import { hdExemptSettings } from '@/lib/hd/document-exemption'
import { parseExemption } from '@/lib/tax-exemption'
import TaxExemptionField, {
  draftFromExemption, exemptionDraftError, exemptionFromDraft, type ExemptionDraft,
} from '@/components/shared/TaxExemptionField'
import { DEFAULT_HD_PARTS_MARKUP, sellPrice, lineAmount } from '@/lib/hd/parts-pricing'
import AddressAutofill from '@/components/hd/AddressAutofill'
import { money } from '@/lib/format'
import PaymentTermsSelect from '@/components/hd/PaymentTermsSelect'
import FeeInput from '@/components/hd/FeeInput'
import { addressLine } from '@/lib/hd/address-print'
import { deliverHDDocument, hasDeliveryTarget } from '@/lib/hd/deliver-document'
import { ReadingBox } from '@/components/hd/WorkOrderUnitHours'
import { readHandoffCustomer } from '@/lib/hd/qw-handoff'
import { parseAddress } from '@/lib/hd/address-parse'
import LaborLineModal from '@/components/hd/LaborLineModal'
import { laborCategories } from '@/lib/hd/labor-line-build'
import { hasCylinderDeactivation } from '@/lib/vehicle-detail'
import { mergePartLines } from '@/lib/hd/handoff-parts'

// Direct-invoice fast path: skip the quote/approval step and bill a trusted
// customer directly. Mirrors the quote form but posts straight to /api/hd/invoices.

const ORANGE = '#FF6600'
const BLUE   = '#2969B0'
const BG     = '#F4F5F7'
const CARD   = '#FFFFFF'
const BORDER = '#E5E7EB'
const TEXT   = '#1A1A1A'
const MUTED  = 'var(--paper-muted)'

// The manufacturer picker only ships the two reefer brands. A work order can bill
// any machine (tractor, box truck, aerial lift), so a prefilled value outside this
// list is surfaced as an extra option rather than silently dropped.
const REEFER_BRANDS = ['Thermo King', 'Carrier Transicold']

/** A labor line priced at a rate: its hours times the rate. */
function pricedLabor<T extends { mobile_hours: number; amount: number }>(i: T, rate: number): T {
  return { ...i, amount: parseFloat((i.mobile_hours * rate).toFixed(2)) }
}

interface LineItem {
  id: string
  type: 'labor' | 'parts'
  description: string
  mobile_hours: number
  part_number: string
  // Parts: unit_cost is the SELL price (cost + markup). The invoice document and
  // the public pay page print it beside the amount, so the tech's own cost must
  // never land here — it is kept separately below.
  quantity: number
  unit_cost: number
  unit_cost_base?: number
  markup_percent?: number
  amount: number
  /** The labor card this line came from (hd_repair_items.id), when it was picked from one. */
  repair_item_id?: string
}

interface CustomerHit {
  id: string
  first_name: string
  last_name: string
  phone: string | null
  email: string | null
}

const inp = {
  width: '100%', border: `1px solid ${BORDER}`, borderRadius: 8, padding: '10px 12px',
  fontSize: 14, color: TEXT, background: CARD, outline: 'none', minHeight: 44,
} as React.CSSProperties

const cardStyle = {
  background: CARD, borderRadius: 12, border: `1px solid ${BORDER}`, padding: 24, marginBottom: 20,
} as React.CSSProperties

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>{label}</label>
      {children}
    </div>
  )
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h2 className="font-condensed font-bold text-xl mb-4" style={{ color: TEXT, letterSpacing: '0.5px' }}>{children}</h2>
}

export default function NewInvoicePage() {
  const router = useRouter()

  const [saving, setSaving]       = useState(false)
  // The QuickWrench unit profile's LAST reading when a hand-off brought one - offered
  // under Unit Hours as "(not this job's)", never put in the box.
  const [unitLastHours, setUnitLastHours] = useState<number | null>(null)
  // HD gets the same three extras as LD, same tax treatment, same cap. Hours and
  // miles are the only inputs; the percentage is never a question.
  // HD's own defaults (migration 178), or LD's before it - what this form always read.
  const hdExtras = useHdExtrasSettingsState()
  const { settings: extrasSettings, loaded: extrasLoaded } = hdExtras
  const serviceCallTax = hdExtras.serviceCall.tax
  const [travelHours,  setTravelHours]  = useState(0)
  const [mileageMiles, setMileageMiles] = useState(0)
  const [toast, setToast]         = useState('')
  const [lineItems, setLineItems] = useState<LineItem[]>([])
  const [laborModal, setLaborModal] = useState(false)
  const [partsModal, setPartsModal] = useState(false)

  const [parts, setParts] = useState({ part_number: '', description: '', quantity: '1', unit_cost: '0.00', markup: String(DEFAULT_HD_PARTS_MARKUP) })
  // A part line opened from the list to price or change (a QuickWrench hand-off arrives at
  // $0 for the tech to fill). Saving puts it back in its place; null = adding a new line.
  const [editPartId, setEditPartId] = useState<string | null>(null)
  const [partsMarkupDefault, setPartsMarkupDefault] = useState(DEFAULT_HD_PARTS_MARKUP)

  const [customerSearch, setCustomerSearch]   = useState('')
  const [customerResults, setCustomerResults] = useState<CustomerHit[]>([])
  const [showResults, setShowResults]         = useState(false)

  const [form, setForm] = useState({
    work_order_id: '', work_order_number: '',
    fleet_account_id: '',
    company_name: '',
    customer_name: '', customer_phone: '', customer_email: '',
    address_line1: '', address_line2: '', city: '', state: '', zip: '',
    corp_address_line1: '', corp_address_line2: '', corp_city: '', corp_state: '', corp_zip: '',
    has_corp_address: false,
    // None until someone sets it, or a linked customer's account does (Brock, Oct 25).
    payment_terms: '',
    unit_number: '', unit_manufacturer: '', unit_model: '', unit_serial: '', unit_year: '',
    truck_make: '', truck_model: '', truck_year: '', vin: '',
    // The decoded engine (migration 202, lib/vehicle-detail).
    truck_engine: '', truck_engine_info: '',
    // The readings at this service (179 + 183). Optional; blank records none.
    unit_hours: '', vehicle_odometer: '',
    complaint: '', diagnosis: '',
    // 0 until the shop's HD rate arrives (seeded below) - never a borrowed 125.
    labor_rate: 0, diagnostic_fee: 125, include_diagnostic: false,
    road_call_fee: 0, include_road_call: false,
    // Migration 178. Ticked at the shop's figure when HD Settings bills one (below).
    service_call_fee: 0, include_service_call: false,
    tax_rate: 0, tax_rate_labor: 0, notes: '',
  })

  function setField(k: string, v: string | number | boolean) { setForm(f => ({ ...f, [k]: v })) }

  // ===========================================================================
  // THE SHOP'S OWN LABOR RATE AND FEES (migration 156)
  // ===========================================================================
  //
  // Same seeding the quote form does, and it has to match: a quote converts straight
  // into an invoice, so two forms that seed differently reprice the same job on
  // conversion. Each field fills only while it still holds the fallback it started on.
  // NULL from settings means the shop never set that fee, and the fallback stays - it
  // is not read as zero.
  const feeSettings = useHdFeeSettings()
  // True once the tech types a rate. A typed rate is never overwritten by the seed.
  const rateTyped = useRef(false)
  useEffect(() => {
    if (!feeSettings.loaded) return
    const seedRate = feeSettings.laborRate != null && !rateTyped.current ? feeSettings.laborRate : null
    // A labor line that arrived before the rate (a hand-off, a work order link) was
    // priced at no rate. It takes the rate now; a line with an amount keeps it.
    if (seedRate != null) setLineItems(l => l.map(i => (i.type === 'labor' && i.amount === 0 ? pricedLabor(i, seedRate) : i)))
    setForm(f => {
      const next = { ...f }
      if (seedRate != null && f.labor_rate === 0) next.labor_rate = seedRate
      if (feeSettings.diagnosticFee != null && f.diagnostic_fee === 125) next.diagnostic_fee = feeSettings.diagnosticFee
      if (feeSettings.roadCallFee   != null && f.road_call_fee  === 0)   next.road_call_fee  = feeSettings.roadCallFee
      return next
    })
  }, [feeSettings])

  useEffect(() => {
    if (!hdExtras.loaded || !hdExtras.serviceCallAvailable) return
    const sc = hdExtras.serviceCall
    if (!sc.bill || sc.fee == null || sc.fee <= 0) return
    setForm(f => (f.service_call_fee === 0 ? { ...f, service_call_fee: sc.fee ?? 0, include_service_call: true } : f))
  }, [hdExtras.loaded, hdExtras.serviceCallAvailable, hdExtras.serviceCall])

  // Seed the tax rate from the tech's saved default. Only fills while the field is
  // still untouched at 0, so a rate typed while the fetch was in flight survives.
  const taxSettings = useTaxSettings()

  // ── Tax exemption (migration 198, lib/hd/document-exemption) ─────────────
  // The linked fleet account's exemption is this invoice's default, set when the link
  // is (picked, handed off from a work order or QuickWrench); overridable here.
  const [exDraft, setExDraft] = useState<ExemptionDraft>(() => draftFromExemption(null))
  const exemptionKeyRef = useRef('')
  useEffect(() => {
    if (exemptionKeyRef.current === form.fleet_account_id) return
    exemptionKeyRef.current = form.fleet_account_id
    if (!form.fleet_account_id) return
    let cancelled = false
    fetch(`/api/hd/account-exemption?fleet_account_id=${encodeURIComponent(form.fleet_account_id)}`)
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (!cancelled && d) setExDraft(draftFromExemption(parseExemption(d.exemption))) })
      .catch(() => { /* the tech can still set it here */ })
    return () => { cancelled = true }
  }, [form.fleet_account_id])

  useEffect(() => {
    if (taxSettings == null) return
    setForm(f => (f.tax_rate === 0
      ? { ...f, tax_rate: taxSettings.tax_rate_parts, tax_rate_labor: taxSettings.tax_rate_labor }
      : f))
  }, [taxSettings])

  // Seed the parts markup from the subscriber's saved HD default (migration 121).
  // Deliberately hd_parts_markup_percent and not default_parts_markup_percent: the
  // latter is the LD default, LD bills from it, and reading it here handed 20% to
  // every subscriber who had ever opened LD Settings even though HD's number is 30.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/user/profile')
        if (!res.ok) return
        const json = await res.json()
        const n = Number(json.hd_parts_markup_percent)
        if (cancelled || !Number.isFinite(n)) return
        setPartsMarkupDefault(n)
        // Only reseed a draft still showing the fallback, so a markup typed while
        // the fetch was in flight is not overwritten.
        setParts(d => (d.markup === String(DEFAULT_HD_PARTS_MARKUP) ? { ...d, markup: String(n) } : d))
      } catch {
        // Leave DEFAULT_HD_PARTS_MARKUP in place rather than blocking the tech.
      }
    })()
    return () => { cancelled = true }
  }, [])

  // Prefill from a PM Schedules interval tap (?pm_type=...&unit_manufacturer=...) or
  // from the "Create Invoice" button on a work order, which carries the whole job in
  // the query string (?work_order_id=...&labor_hours=...).
  useEffect(() => {
    if (typeof window === 'undefined') return
    const sp = new URLSearchParams(window.location.search)
    const pmType = sp.get('pm_type')
    const mfr    = sp.get('unit_manufacturer')
    const woId   = sp.get('work_order_id')
    if (!pmType && !mfr && !woId) return

    const text = (k: string) => sp.get(k) ?? ''
    const num  = (k: string) => {
      const v = parseFloat(sp.get(k) ?? '')
      return Number.isFinite(v) ? v : null
    }

    const isReeferBrand = !!mfr && REEFER_BRANDS.includes(mfr)
    const serviceType   = text('service_type')
    const laborRate     = num('labor_rate')
    const laborHours    = num('labor_hours')

    setForm(f => ({
      ...f,
      work_order_id:     woId ?? '',
      work_order_number: text('work_order_number') || f.work_order_number,
      customer_name:     text('customer_name')  || f.customer_name,
      company_name:      text('company_name')   || f.company_name,
      customer_phone:    text('customer_phone') || f.customer_phone,
      customer_email:    text('customer_email') || f.customer_email,
      fleet_account_id:  text('fleet_account_id') || f.fleet_account_id,
      address_line1:     text('address_line1') || f.address_line1,
      city:              text('city')  || f.city,
      state:             text('state') || f.state,
      zip:               text('zip')   || f.zip,
      // A work order's manufacturer always lands in the field now that the select
      // carries prefilled values. The PM path keeps its original behavior of naming
      // a non-reefer brand in the complaint line instead.
      unit_manufacturer: (woId || isReeferBrand) ? (mfr || f.unit_manufacturer) : f.unit_manufacturer,
      unit_number:       text('unit_number') || f.unit_number,
      unit_model:        text('unit_model')  || f.unit_model,
      unit_serial:       text('unit_serial') || f.unit_serial,
      unit_year:         text('unit_year')   || f.unit_year,
      labor_rate:        laborRate ?? f.labor_rate,
      complaint: text('complaint') || (pmType
        ? `Preventive Maintenance — ${pmType}${mfr && !isReeferBrand ? ` (${mfr})` : ''}`
        : f.complaint),
      diagnosis: text('diagnosis') || f.diagnosis,
    }))

    // Work orders have no line items of their own — the billable record is
    // labor_hours × labor_rate, so seed the invoice with that single labor line.
    if (woId && laborHours && laborHours > 0) {
      // No rate on the link: unpriced until the shop's rate arrives (the seed above).
      const rate = laborRate ?? 0
      setLineItems(l => l.length ? l : [{
        id: crypto.randomUUID(), type: 'labor',
        description: serviceType || 'Service labor',
        mobile_hours: laborHours, part_number: '', quantity: 0, unit_cost: 0,
        amount: parseFloat((laborHours * rate).toFixed(2)),
      }])
    } else if (pmType) {
      setLineItems(l => l.length ? l : [{
        id: crypto.randomUUID(), type: 'labor',
        description: `Preventive Maintenance — ${pmType}`,
        mobile_hours: 0, part_number: '', quantity: 0, unit_cost: 0, amount: 0,
      }])
    }
  }, [])

  // Prefill from a QuickWrench diagnostic push. Same payload the quote form reads;
  // the key is cleared on read so only the destination the tech chose consumes it.
  // The diagnostic fee arrives as a dedicated field here rather than a labor line,
  // which is what the invoice form actually bills it with.
  useEffect(() => {
    void (async () => { try {
      const raw = localStorage.getItem('hd_guided_diagnostic_prefill')
      if (!raw) return
      localStorage.removeItem('hd_guided_diagnostic_prefill')
      const p = JSON.parse(raw) as {
        complaint?: string; diagnosis?: string; notes?: string
        unit_number?: string
        unit_manufacturer?: string; unit_model?: string; unit_serial?: string; unit_year?: string
        truck_make?: string; truck_model?: string; truck_year?: string; vin?: string
        vehicle_odometer?: number | string | null; unit_hours?: number | string | null
        unit_hours_last_known?: number | null
        labor_rate?: number; include_diagnostic?: boolean; diagnostic_fee?: number
        lineItems?: Array<{ description: string; mobile_hours: number; type?: unknown; part_number?: unknown; quantity?: unknown }>
      }
      // A hand-off without a rate is priced at the shop's HD rate from Settings, read
      // here. None set anywhere: the lines arrive unpriced and the rate box says so.
      const sent = Number.isFinite(p.labor_rate) && (p.labor_rate as number) > 0 ? p.labor_rate as number : null
      const rate = sent ?? await shopHdLaborRate() ?? 0
      const lastIn = Number(p.unit_hours_last_known)
      if (Number.isFinite(lastIn) && lastIn > 0) setUnitLastHours(lastIn)
      // The customer and unit from QuickWrench (lib/hd/qw-handoff), only what it sent.
      // This form has no customer or unit id - the fleet account link and the unit
      // number are what it records.
      const hc = readHandoffCustomer(p as Record<string, unknown>)
      const hAddr = hc.customer_address ? parseAddress(hc.customer_address) : null

      setForm(f => ({
        ...f,
        ...(hc.customer_name    ? { customer_name:  hc.customer_name }  : {}),
        ...(hc.company_name     ? { company_name:   hc.company_name }   : {}),
        ...(hc.customer_phone   ? { customer_phone: hc.customer_phone } : {}),
        ...(hc.customer_email   ? { customer_email: hc.customer_email } : {}),
        ...(hAddr ? {
          address_line1: hAddr.address_line1 ?? '', address_line2: hAddr.address_line2 ?? '',
          city: hAddr.city ?? '', state: hAddr.state ?? '', zip: hAddr.zip ?? '',
        } : {}),
        ...(hc.fleet_account_id ? { fleet_account_id: hc.fleet_account_id } : {}),
        ...(hc.unit_number      ? { unit_number: hc.unit_number } : {}),
        ...(p.complaint ? { complaint: p.complaint } : {}),
        ...(p.diagnosis ? { diagnosis: p.diagnosis } : {}),
        ...(p.notes     ? { notes:     p.notes     } : {}),
        ...(p.unit_manufacturer ? { unit_manufacturer: p.unit_manufacturer } : {}),
        ...(p.unit_number ? { unit_number: p.unit_number } : {}),
        ...(p.unit_model  ? { unit_model:  p.unit_model  } : {}),
        ...(p.unit_serial ? { unit_serial: p.unit_serial } : {}),
        ...(p.unit_year   ? { unit_year:   p.unit_year   } : {}),
        ...(p.truck_make  ? { truck_make:  p.truck_make  } : {}),
        ...(p.truck_model ? { truck_model: p.truck_model } : {}),
        ...(p.truck_year  ? { truck_year:  p.truck_year  } : {}),
        ...(p.vin         ? { vin:         p.vin         } : {}),
        ...(p.vehicle_odometer != null && String(p.vehicle_odometer).trim() !== '' ? { vehicle_odometer: String(p.vehicle_odometer) } : {}),
        ...(p.unit_hours != null && String(p.unit_hours).trim() !== '' ? { unit_hours: String(p.unit_hours) } : {}),
        labor_rate:         rate,
        include_diagnostic: !!p.include_diagnostic,
        diagnostic_fee:     Number.isFinite(p.diagnostic_fee) ? p.diagnostic_fee as number : f.diagnostic_fee,
      }))

      if (p.lineItems?.length) {
        // A PART line (lib/hd/handoff-parts): its quantity and its reason, cost and sell at
        // zero for the tech to price - never a guessed price. Added only when the invoice
        // does not already have the part; a line already here stays exactly as it is.
        const partsIn: LineItem[] = p.lineItems.filter(li => li.type === 'part').map(li => {
          const qty = Number(li.quantity)
          return {
            id: crypto.randomUUID(), type: 'parts' as const,
            description:  String(li.description ?? '').trim(),
            mobile_hours: 0,
            part_number:  typeof li.part_number === 'string' ? li.part_number.trim() : '',
            quantity:     Number.isFinite(qty) && qty > 0 ? qty : 1,
            unit_cost: 0, unit_cost_base: 0,
            amount: 0,
          }
        }).filter(li => li.description)
        const laborIn: LineItem[] = p.lineItems.filter(li => li.type !== 'part').map(li => ({
          id: crypto.randomUUID(), type: 'labor' as const,
          description:  li.description,
          mobile_hours: li.mobile_hours,
          part_number: '', quantity: 0, unit_cost: 0,
          amount: parseFloat((li.mobile_hours * rate).toFixed(2)),
        }))
        setLineItems(existing => mergePartLines([...existing, ...laborIn], partsIn, l => l.type === 'parts'))
      }
    } catch { /* ignore */ } })()
  }, [])

  // ── Customer picker ──
  useEffect(() => {
    const q = customerSearch.trim()
    if (q.length < 2) { setCustomerResults([]); return }
    const t = setTimeout(async () => {
      try {
        const res  = await fetch(`/api/customers?search=${encodeURIComponent(q)}&limit=8`)
        const data = await res.json()
        setCustomerResults((data.customers ?? []) as CustomerHit[])
        setShowResults(true)
      } catch { /* ignore */ }
    }, 300)
    return () => clearTimeout(t)
  }, [customerSearch])

  async function pickCustomer(hit: CustomerHit) {
    setShowResults(false)
    setCustomerSearch(`${hit.first_name} ${hit.last_name}`.trim())
    try {
      const res  = await fetch(`/api/customers/${hit.id}`)
      const data = await res.json()
      const c = data.customer ?? {}
      setForm(f => ({
        ...f,
        customer_name:  `${hit.first_name} ${hit.last_name}`.trim(),
        customer_phone: c.phone ?? hit.phone ?? '',
        customer_email: c.email ?? hit.email ?? '',
        address_line1:  c.address_line1 ?? '', address_line2: c.address_line2 ?? '',
        city: c.city ?? '', state: c.state ?? '', zip: c.zip ?? '',
        has_corp_address:   !!c.has_corp_address,
        corp_address_line1: c.corp_address_line1 ?? '', corp_address_line2: c.corp_address_line2 ?? '',
        corp_city: c.corp_city ?? '', corp_state: c.corp_state ?? '', corp_zip: c.corp_zip ?? '',
        // The account's terms set the invoice's; an account with none leaves them alone.
        ...(typeof c.payment_terms === 'string' && c.payment_terms.trim() ? { payment_terms: c.payment_terms } : {}),
      }))
    } catch {
      setForm(f => ({ ...f, customer_name: `${hit.first_name} ${hit.last_name}`.trim(), customer_phone: hit.phone ?? '', customer_email: hit.email ?? '' }))
    }
  }

  // ── Line items ──
  function fmt(n: number) { return `${money(n)}` }

  // The rate box prices the labor: every labor line here is its hours at the one rate,
  // and a changed rate used to leave the lines already added at the old one.
  function setLaborRate(rate: number) {
    rateTyped.current = true
    setField('labor_rate', rate)
    setLineItems(l => l.map(i => (i.type === 'labor' ? pricedLabor(i, rate) : i)))
  }

  function addParts() {
    const description = parts.description.trim()
    if (!description) { setToast('Enter a part description.'); return }
    const qty    = parseFloat(parts.quantity)  || 1
    const cost   = parseFloat(parts.unit_cost) || 0
    const markup = parseFloat(parts.markup)    || 0
    const line: LineItem = {
      id: editPartId ?? crypto.randomUUID(), type: 'parts', description,
      mobile_hours: 0, part_number: parts.part_number.trim(),
      quantity: qty,
      unit_cost: sellPrice(cost, markup),
      unit_cost_base: cost,
      markup_percent: markup,
      amount: lineAmount(qty, cost, markup),
    }
    // Editing: the line keeps its place. Adding: appended.
    if (editPartId) setLineItems(l => l.map(i => (i.id === editPartId ? { ...i, ...line } : i)))
    else setLineItems(l => [...l, line])
    setParts({ part_number: '', description: '', quantity: '1', unit_cost: '0.00', markup: String(partsMarkupDefault) })
    setEditPartId(null)
    setPartsModal(false)
  }

  /** Open a part line in the parts form to price or change it. */
  function editPartsLine(item: LineItem) {
    setParts({
      part_number: item.part_number ?? '',
      description: item.description,
      quantity:    String(item.quantity || 1),
      unit_cost:   (item.unit_cost_base ?? 0).toFixed(2),
      markup:      String(item.markup_percent ?? partsMarkupDefault),
    })
    setEditPartId(item.id)
    setPartsModal(true)
  }

  function removeItem(id: string) { setLineItems(l => l.filter(i => i.id !== id)) }

  // ── Totals ──
  const subtotalLabor = lineItems.filter(i => i.type === 'labor').reduce((s, i) => s + i.amount, 0)
  const subtotalParts = lineItems.filter(i => i.type === 'parts').reduce((s, i) => s + i.amount, 0)
  const diagFee = form.include_diagnostic ? form.diagnostic_fee : 0
  const roadFee = form.include_road_call  ? form.road_call_fee  : 0
  const callFee = hdExtras.serviceCallAvailable && form.include_service_call ? form.service_call_fee : 0
  // In the labor bucket unless the shop's setting says the service call is not taxed.
  const callFeeTaxed = serviceCallTax === 'none' ? 0 : callFee
  const taxBase = subtotalLabor + subtotalParts + diagFee + roadFee + callFee

  // The shop's settings with the exemption applied: an exempt bucket is untaxed.
  const exemption = exemptionFromDraft(exDraft)
  const invoiceTaxSettings = hdExemptSettings({
    tax_parts:      taxSettings?.tax_parts ?? true,
    tax_labor:      taxSettings?.tax_labor ?? true,
    tax_rate_parts: form.tax_rate,
    tax_rate_labor: form.tax_rate_labor,
  }, exemption)
  const taxedPartsFlag = invoiceTaxSettings.tax_parts
  const taxedLaborFlag = invoiceTaxSettings.tax_labor

  // ── Billable extras ──────────────────────────────────────────────────────
  // Supplies is a percentage of the PARTS subtotal only - never labour, and never
  // the diagnostic or road-call fee, both of which are labour. Travel is taxed as
  // labour, mileage is not taxed, supplies is taxed as parts.
  const extrasResult = computeExtras(
    subtotalParts,
    { travelHours, mileageMiles },
    extrasSettings,
    Number(form.labor_rate ?? 0),
  )
  const extras = extrasDelta(extrasResult, null)

  // THE TAX: each bucket's whole base - lines, fees, drive time and supplies summed -
  // taxed once and rounded once. Diagnostic and road call fees follow LABOR, not
  // parts. See lib/tax.ts and lib/hd/document-tax.ts.
  const tax = hdDocumentTax(
    hdTaxableBase({
      partsLines: subtotalParts,
      laborLines: subtotalLabor,
      taxedFees:  diagFee + roadFee + callFeeTaxed,
      travel:     extrasResult.travel.amount,
      supplies:   extrasResult.shopSupplies.amount,
    }),
    invoiceTaxSettings,
  )
  const subtotalWithExtras = parseFloat((taxBase + extras.subtotalDelta).toFixed(2))
  const taxWithExtras      = tax.taxAmount
  const totalWithExtras    = parseFloat((subtotalWithExtras + taxWithExtras).toFixed(2))
  // An HD invoice must not display a charge outside its total either.
  const extrasMismatch = extrasAgree(extrasResult, subtotalWithExtras, taxBase)


  // ── Save ──
  async function save(status: 'unpaid' | 'sent') {
    if (!form.customer_name.trim()) { setToast('Customer name is required.'); return }
    // Refuse rather than bill a figure that does not add up. Loud on purpose.
    if (extrasMismatch) { setToast('Cannot save: ' + extrasMismatch); return }
    if (exemptionDraftError(exDraft)) { setToast('Cannot save: ' + exemptionDraftError(exDraft)); return }
    // "Save & Send" SENDS. It used to insert the invoice as 'sent' with a sent_at and
    // deliver nothing. Now it saves the invoice unsent and hands it to the send route,
    // which marks it sent only once the email or text is confirmed
    // (lib/hd/deliver-document).
    const sendAfterSave = status === 'sent'
    if (sendAfterSave && !hasDeliveryTarget(form.customer_phone, form.customer_email)) {
      setToast('Add the customer\'s email or mobile number to send this invoice - or Save as Unpaid.')
      return
    }
    setSaving(true)
    try {
      // The due date runs from today when the tech asked to send - that is a fact about
      // the terms, not a claim of delivery. sent_at is the send route's to write.
      const dueFrom = sendAfterSave ? new Date().toISOString() : null
      const body = {
        // Only sent when this invoice was converted from a work order. The POST route
        // spreads the body straight into the insert, so omitting these keys entirely
        // keeps direct invoices working on databases where 102 has not been run yet.
        ...(form.work_order_id
          ? { work_order_id: form.work_order_id, work_order_number: form.work_order_number || null }
          : {}),
        // Same omit-when-empty rule: the column arrives with migration 105. The server
        // re-resolves and overrides this from the work order, so it is a hint, not a
        // trusted value — it only matters for a direct invoice with no work order.
        ...(form.fleet_account_id ? { fleet_account_id: form.fleet_account_id } : {}),
        company_name:      form.company_name || null,
        customer_name:     form.customer_name,
        customer_phone:    form.customer_phone || null,
        customer_email:    form.customer_email || null,
        address_line1:     form.address_line1 || null,
        address_line2:     form.address_line2 || null,
        city:              form.city || null,
        state:             form.state || null,
        zip:               form.zip || null,
        has_corp_address:  form.has_corp_address,
        corp_address_line1: form.has_corp_address ? (form.corp_address_line1 || null) : null,
        corp_address_line2: form.has_corp_address ? (form.corp_address_line2 || null) : null,
        corp_city:         form.has_corp_address ? (form.corp_city || null) : null,
        corp_state:        form.has_corp_address ? (form.corp_state || null) : null,
        corp_zip:          form.has_corp_address ? (form.corp_zip || null) : null,
        payment_terms:     form.payment_terms || null,
        unit_number:       form.unit_number || null,
        unit_manufacturer: form.unit_manufacturer || null,
        unit_model:        form.unit_model || null,
        unit_serial:       form.unit_serial || null,
        unit_year:         form.unit_year || null,
        truck_make:        form.truck_make || null,
        truck_model:       form.truck_model || null,
        truck_year:        form.truck_year || null,
        vin:               form.vin || null,
        truck_engine:      form.truck_engine.trim() || null,
        truck_engine_info: form.truck_engine_info.trim() || null,
        // Sent only when there is a reading, so a database without 183 is unaffected.
        ...(form.unit_hours.trim() ? { unit_hours: form.unit_hours.trim() } : {}),
        ...(form.vehicle_odometer.trim() ? { vehicle_odometer: form.vehicle_odometer.trim() } : {}),
        complaint:         form.complaint || null,
        diagnosis:         form.diagnosis || null,
        line_items:        lineItems,
        labor_rate:        form.labor_rate,
        subtotal_labor:    parseFloat(subtotalLabor.toFixed(2)),
        subtotal_parts:    parseFloat(subtotalParts.toFixed(2)),
        diagnostic_fee:    parseFloat(diagFee.toFixed(2)),
        road_call_fee:     parseFloat(roadFee.toFixed(2)),
        // Migration 178: the fee and the tax treatment it was priced with.
        ...(hdExtras.serviceCallAvailable ? serviceCallColumns(callFee, serviceCallTax) : {}),
        tax_rate:          form.tax_rate,
        // One bucket per category with the drive time and supplies already in its
        // base, so the stored breakdown sums to the stored tax_amount.
        tax_breakdown:     tax.breakdown,
        // With the extras in. taxWithExtras / totalWithExtras include travel and
        // supplies tax; mileage adds to the subtotal and attracts none.
        tax_amount:        taxWithExtras,
        total:             totalWithExtras,
        // Migration 198. Always sent - null included - because the tax above was figured
        // under it; the route never adds the account's default to a figured tax.
        tax_exemption:     exemption,
        // Computed, stored with the rate in force so a reopen cannot re-price them.
        ...extrasColumns(extrasResult),
        notes:             form.notes || null,
        status:            'unpaid',
        // On Save & Send, stamp the due date now (POST inserts as-is; no quote→invoice
        // PUT transition happens on this fast path). No terms, no due date.
        ...(dueFrom ? { due_date: computeDueDate(dueFrom, form.payment_terms) } : {}),
      }
      const res  = await fetch('/api/hd/invoices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const data = await res.json()
      // The serial matched a unit whose model disagrees (or several units pass): saved with
      // NO unit. Said before leaving, never silent (lib/hd/unit-match).
      if (data.unit_link_notice) window.alert(String(data.unit_link_notice))
      if (data.invoice?.id && sendAfterSave) {
        const result = await deliverHDDocument('invoice', String(data.invoice.id), {
          phone: form.customer_phone, email: form.customer_email,
        })
        const num = (data.invoice.invoice_number as string | null) ?? ''
        if (!result.delivered.length) {
          window.alert(
            `Invoice ${num} was saved as UNPAID and was NOT sent.\n\n${result.errors.join('\n')}\n\n` +
            'Use Send Invoice on the next screen to try again.',
          )
        } else if (result.errors.length) {
          window.alert(`Invoice ${num} was sent by ${result.delivered.join(' and ')}.\n\nBut:\n${result.errors.join('\n')}`)
        }
        router.push(`/hd/invoices/${data.invoice.id}`)
      } else if (data.invoice?.id) {
        router.push(`/hd/invoices/${data.invoice.id}`)
      } else {
        setToast(data.error ?? 'Save failed')
      }
    } finally {
      setSaving(false)
    }
  }

  const billingAddr = addressLine(form.address_line1, form.address_line2, form.city, form.state, form.zip)

  return (
    // paper-surface: a white document in BOTH themes, so shared inputs inside it take
    // the paper colours, not the app theme's (globals.css).
    <div className="paper-surface" style={{ background: BG, color: TEXT, minHeight: '100dvh', padding: '24px 20px' }}>
      <div style={{ maxWidth: 860, margin: '0 auto' }}>

        {/* Header */}
        <div className="flex items-center gap-3 mb-6">
          <Link href="/hd/invoices" style={{ color: MUTED, fontSize: 13 }}>← Invoices</Link>
          <span style={{ color: 'var(--paper-muted)' }}>/</span>
          <span className="font-condensed font-bold text-2xl" style={{ color: TEXT }}>NEW INVOICE</span>
          {form.work_order_number ? (
            <Link href={`/hd/work-orders/${form.work_order_id}`} className="text-xs px-2 py-0.5 rounded-full font-semibold" style={{ background: '#FFF7ED', color: 'var(--paper-text)' }}>
              From {form.work_order_number}
            </Link>
          ) : (
            <span className="text-xs px-2 py-0.5 rounded-full font-semibold" style={{ background: '#EBF5FF', color: BLUE }}>Direct — no quote</span>
          )}
        </div>

        {/* Customer & Unit */}
        <div style={cardStyle}>
          <SectionTitle>Customer &amp; Unit Info</SectionTitle>

          <div className="mb-4" style={{ position: 'relative' }}>
            <Field label="Link Intel Hub Customer (optional)">
              <input style={inp} value={customerSearch} onChange={e => setCustomerSearch(e.target.value)}
                onFocus={() => { if (customerResults.length) setShowResults(true) }}
                placeholder="Search saved customers by name, phone, or email" />
            </Field>
            {showResults && customerResults.length > 0 && (
              <div style={{ position: 'absolute', zIndex: 20, left: 0, right: 0, marginTop: 4, background: CARD, border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden', maxHeight: 240, overflowY: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
                {customerResults.map(hit => (
                  <button key={hit.id} type="button" onClick={() => pickCustomer(hit)} className="w-full text-left px-4 py-2.5 hover:bg-gray-50" style={{ borderBottom: `1px solid #F9FAFB` }}>
                    <p className="text-sm font-medium" style={{ color: TEXT }}>{hit.first_name} {hit.last_name}</p>
                    <p className="text-xs" style={{ color: MUTED }}>{[hit.phone, hit.email].filter(Boolean).join(' · ') || '—'}</p>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mb-4">
            <Field label="Business Name">
              <input style={inp} value={form.company_name} onChange={e => setField('company_name', e.target.value)} placeholder="Fleet company or business name (optional)" />
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
            <Field label="Customer Name *">
              <input style={inp} value={form.customer_name} onChange={e => setField('customer_name', e.target.value)} placeholder="Fleet name or customer" />
            </Field>
            <Field label="Phone">
              <input style={inp} value={form.customer_phone} onChange={e => setField('customer_phone', e.target.value)} placeholder="(555) 000-0000" />
            </Field>
            <Field label="Email">
              <input style={inp} value={form.customer_email} onChange={e => setField('customer_email', e.target.value)} placeholder="customer@email.com" type="email" />
            </Field>
          </div>

          {/* Billing address. Prefilled from the Intel Hub customer record or the work
              order's fleet account, but always editable — a fleet's registered address
              is often not where the invoice needs to go. */}
          <div className="mb-4">
            <AddressAutofill
              value={{ address_line1: form.address_line1, address_line2: form.address_line2, city: form.city, state: form.state, zip: form.zip }}
              onChange={a => setForm(f => ({ ...f, ...a }))}
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
            <Field label="Address Line 1">
              <input style={inp} value={form.address_line1} onChange={e => setField('address_line1', e.target.value)} placeholder="123 Main St" />
            </Field>
            <Field label="Address Line 2">
              <input style={inp} value={form.address_line2} onChange={e => setField('address_line2', e.target.value)} placeholder="Suite / Unit (optional)" />
            </Field>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
            <div className="col-span-2">
              <Field label="City">
                <input style={inp} value={form.city} onChange={e => setField('city', e.target.value)} placeholder="Wauchula" />
              </Field>
            </div>
            <Field label="State">
              <input style={inp} value={form.state} onChange={e => setField('state', e.target.value)} placeholder="FL" maxLength={2} />
            </Field>
            <Field label="Zip">
              <input style={inp} value={form.zip} onChange={e => setField('zip', e.target.value)} placeholder="33873" inputMode="numeric" />
            </Field>
          </div>

          {billingAddr && (
            <div className="mb-4 p-3 rounded-lg text-sm" style={{ background: '#F9FAFB', border: `1px solid ${BORDER}` }}>
              <p style={{ color: TEXT }}>📍 {billingAddr}</p>
              <p className="mt-1 text-xs" style={{ color: MUTED }}>Payment Terms: <strong style={{ color: TEXT }}>{form.payment_terms ? termsDisplay(form.payment_terms) : 'none set'}</strong></p>
            </div>
          )}

          {/* Unit number first, because it is the identifier the customer files
              this invoice against. Their convention, not ours — chassis 1,
              reefer 1R, APU 2APU. */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
            <Field label="Unit #">
              <input style={inp} value={form.unit_number} onChange={e => setField('unit_number', e.target.value)} placeholder="1R" />
            </Field>
            <Field label="Manufacturer">
              <select style={inp} value={form.unit_manufacturer} onChange={e => setField('unit_manufacturer', e.target.value)}>
                <option value="">Select...</option>
                {REEFER_BRANDS.map(b => <option key={b}>{b}</option>)}
                {form.unit_manufacturer && !REEFER_BRANDS.includes(form.unit_manufacturer) && (
                  <option>{form.unit_manufacturer}</option>
                )}
              </select>
            </Field>
            <Field label="Unit Model"><input style={inp} value={form.unit_model} onChange={e => setField('unit_model', e.target.value)} placeholder="e.g. S-600" /></Field>
            <Field label="Serial Number"><input style={inp} value={form.unit_serial} onChange={e => setField('unit_serial', e.target.value)} placeholder="10-digit serial" /></Field>
            <Field label="Unit Year"><input style={inp} value={form.unit_year} onChange={e => setField('unit_year', e.target.value)} placeholder="e.g. 2018" /></Field>
            <Field label="Unit Hours"><ReadingBox value={form.unit_hours} onChange={v => setField('unit_hours', v)} saved="" lastKnown={unitLastHours} testId="invoice-unit-hours" document="invoice" /></Field>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Field label="Truck Make"><input style={inp} value={form.truck_make} onChange={e => setField('truck_make', e.target.value)} placeholder="e.g. Freightliner" /></Field>
            <Field label="Truck Model"><input style={inp} value={form.truck_model} onChange={e => setField('truck_model', e.target.value)} placeholder="e.g. Cascadia" /></Field>
            <Field label="Truck Year"><input style={inp} value={form.truck_year} onChange={e => setField('truck_year', e.target.value)} placeholder="e.g. 2020" /></Field>
            {/* The decoded engine (lib/vehicle-detail) - editable; carried to the work order
                and the invoice. The decode's engine info says when it deactivates cylinders. */}
            <Field label="Engine">
              <input style={inp} value={form.truck_engine} onChange={e => setField('truck_engine', e.target.value)} placeholder="e.g. 14.8L 6-cyl Diesel" data-testid="invoice-engine" />
              {hasCylinderDeactivation(form.truck_engine_info) && <p className="text-xs mt-1" style={{ color: '#B45309' }} data-testid="invoice-afm">Cylinder deactivation (AFM/DOD)</p>}
            </Field>
            {/* The truck's (chassis) VIN - a reefer has none. Decode fills the truck fields. */}
            <Field label="VIN">
              <VinDecodeField value={form.vin} onChange={v => setField('vin', v)} testId="invoice-vin"
                inputStyle={inp} buttonStyle={{ background: ORANGE, color: '#fff', borderRadius: 8, padding: '0 14px', fontSize: 13, fontWeight: 600 }}
                onDecoded={d => { if (d.year) setField('truck_year', d.year); if (d.make) setField('truck_make', d.make); if (d.model) setField('truck_model', d.model); setField('truck_engine', d.engine ?? ''); setField('truck_engine_info', d.engine_info ?? '') }} />
            </Field>
            <Field label="Odometer (miles)"><input style={inp} value={form.vehicle_odometer} onChange={e => setField('vehicle_odometer', e.target.value)} placeholder="Truck / trailer miles (optional)" inputMode="numeric" /></Field>
          </div>
        </div>

        {/* Complaint & Diagnosis */}
        <div style={cardStyle}>
          <SectionTitle>Work Performed</SectionTitle>
          <div className="grid grid-cols-1 gap-4">
            <Field label="Complaint / Reason">
              <textarea style={{ ...inp, minHeight: 70, resize: 'vertical' }} value={form.complaint} onChange={e => setField('complaint', e.target.value)} placeholder="What was the issue?" />
            </Field>
            <Field label="Work Done / Diagnosis">
              <textarea style={{ ...inp, minHeight: 90, resize: 'vertical' }} value={form.diagnosis} onChange={e => setField('diagnosis', e.target.value)} placeholder="Describe the work performed..." />
            </Field>
          </div>
        </div>

        {/* Labor rate + fees */}
        <div style={cardStyle}>
          <SectionTitle>Rate &amp; Fees</SectionTitle>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label="Labor Rate / Hour">
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                <input style={{ ...inp, paddingLeft: 24 }} type="number" min={0}
                  value={form.labor_rate === 0 && !rateTyped.current ? '' : form.labor_rate}
                  placeholder={feeSettings.loaded && feeSettings.laborRate == null ? 'Set rate' : undefined}
                  onChange={e => setLaborRate(parseFloat(e.target.value) || 0)} />
              </div>
              {feeSettings.loaded && feeSettings.laborRate == null && !rateTyped.current && (
                <p className="text-xs mt-1" style={{ color: '#92400E' }}>{NO_HD_LABOR_RATE}</p>
              )}
            </Field>
            <div>
              <label className="flex items-center gap-2 mb-2 cursor-pointer">
                <input type="checkbox" checked={form.include_diagnostic} onChange={e => setField('include_diagnostic', e.target.checked)} className="w-4 h-4 rounded" style={{ accentColor: ORANGE }} />
                <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>Diagnostic Fee</span>
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                <FeeInput style={{ ...inp, paddingLeft: 24, opacity: form.include_diagnostic ? 1 : 0.4 }} value={form.diagnostic_fee} disabled={!form.include_diagnostic} onChange={n => setField('diagnostic_fee', n)} />
              </div>
            </div>
            <div>
              <label className="flex items-center gap-2 mb-2 cursor-pointer">
                <input type="checkbox" checked={form.include_road_call} onChange={e => setField('include_road_call', e.target.checked)} className="w-4 h-4 rounded" style={{ accentColor: ORANGE }} />
                <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>Road Call Fee</span>
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                <FeeInput style={{ ...inp, paddingLeft: 24, opacity: form.include_road_call ? 1 : 0.4 }} value={form.road_call_fee} disabled={!form.include_road_call} onChange={n => setField('road_call_fee', n)} />
              </div>
            </div>
            {hdExtras.serviceCallAvailable && (
              <div>
                <label className="flex items-center gap-2 mb-2 cursor-pointer">
                  <input type="checkbox" checked={form.include_service_call} onChange={e => setField('include_service_call', e.target.checked)} className="w-4 h-4 rounded" style={{ accentColor: ORANGE }} data-testid="invoice-include-service-call" />
                  <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>Service Call Fee</span>
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                  <FeeInput style={{ ...inp, paddingLeft: 24, opacity: form.include_service_call ? 1 : 0.4 }} value={form.service_call_fee} disabled={!form.include_service_call} onChange={n => setField('service_call_fee', n)} />
                </div>
                <p className="text-xs mt-1" style={{ color: MUTED }}>{serviceCallTax === 'none' ? 'Not taxed.' : 'Taxed as labor.'}</p>
              </div>
            )}
          </div>
        </div>

        {/* Line items */}
        <div style={cardStyle}>
          <SectionTitle>Line Items</SectionTitle>
          <div className="flex gap-3 mb-4">
            <button onClick={() => setLaborModal(true)} className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold text-on-accent" style={{ background: ORANGE, minHeight: 44 }}>+ Add Labor</button>
            <button onClick={() => setPartsModal(true)} className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold" style={{ background: '#EBF5FF', color: BLUE, border: `1px solid #BFDBFE`, minHeight: 44 }}>+ Add Parts</button>
          </div>

          {lineItems.length > 0 ? (
            <div style={{ border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden' }}>
              {lineItems.map(item => (
                <div key={item.id} className="flex items-center gap-3 px-4 py-3" style={{ borderBottom: `1px solid #F9FAFB` }}>
                  <span className="text-xs px-1.5 py-0.5 rounded font-semibold shrink-0" style={item.type === 'labor' ? { background: '#FFF7ED', color: 'var(--paper-text)' } : { background: '#EBF5FF', color: BLUE }}>
                    {item.type === 'labor' ? 'LAB' : 'PRT'}
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm" style={{ color: TEXT }}>{item.description}</p>
                    <p className="text-xs" style={{ color: MUTED }}>
                      {/* Parts show the sell price the customer sees, with the cost and
                          markup behind it so the tech can check the line before saving. */}
                      {item.type === 'labor'
                        ? `${item.mobile_hours} hrs × ${fmt(form.labor_rate)}/hr`
                        : `${item.quantity} × ${fmt(item.unit_cost)}${item.markup_percent ? ` (cost ${fmt(item.unit_cost_base ?? 0)} + ${item.markup_percent}%)` : ''}${item.part_number ? ` · ${item.part_number}` : ''}`}
                    </p>
                  </div>
                  {item.type === 'parts' && (
                    <button type="button" onClick={() => editPartsLine(item)} data-testid="hd-invoice-part-edit"
                      className="text-xs underline shrink-0" style={{ color: BLUE }}>
                      {item.amount === 0 && !item.unit_cost_base ? 'Price' : 'Edit'}
                    </button>
                  )}
                  <span className="text-sm font-semibold" style={{ color: TEXT }}>{fmt(item.amount)}</span>
                  <button onClick={() => removeItem(item.id)} style={{ color: 'var(--paper-muted)' }}>
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-8" style={{ border: `2px dashed ${BORDER}`, borderRadius: 8 }}>
              <p className="text-sm" style={{ color: MUTED }}>No line items yet — add labor or parts above</p>
            </div>
          )}

          {/* Totals */}
          <div className="flex justify-end mt-6">
            {/* Hours and miles. Hidden entirely unless the shop bills one of them.
                Shop supplies has no input - it is a percentage of parts. */}
            <div style={{ width: 280, marginBottom: 12 }}>
              <ExtrasInputs
                settings={extrasSettings}
                loaded={extrasLoaded}
                travelHours={travelHours}
                mileageMiles={mileageMiles}
                onTravelHours={setTravelHours}
                onMileageMiles={setMileageMiles}
                laborRate={Number(form.labor_rate ?? 0)}
              />
            </div>
            <div style={{ width: 280 }}>
              {[
                { label: 'Labor Subtotal', val: subtotalLabor },
                { label: 'Parts Subtotal', val: subtotalParts },
                ...(form.include_diagnostic ? [{ label: 'Diagnostic Fee', val: diagFee }] : []),
                ...(form.include_road_call ? [{ label: 'Road Call Fee', val: roadFee }] : []),
                ...(callFee > 0 ? [{ label: 'Service Call Fee', val: callFee }] : []),
                // Travel, mileage and shop supplies. extrasDisplayRows returns no row
                // for a zero amount, so nothing prints for an extra that is not charged.
                ...extrasDisplayRows(extrasResult).map(r => ({
                  label: r.detail ? `${r.label} (${r.detail})` : r.label,
                  val:   r.amount,
                })),
              ].map(r => (
                <div key={r.label} className="flex justify-between py-1.5 text-sm" style={{ color: MUTED }}>
                  <span>{r.label}</span><span>{fmt(r.val)}</span>
                </div>
              ))}
              {/* ONE TAX BLOCK, TWO RATES, EACH PRINTED ONCE - the same change as the
                  quote form, and it has to match: a quote converts straight into an
                  invoice, so a tax block the quote states clearly and the invoice
                  states twice is a discrepancy the customer sees on conversion.

                  This printed every tax figure twice, once as "Parts Tax %  $0.30" and
                  again as "Tax on parts (7.75%)  $0.30", because the two-rate editor
                  was added alongside the taxDisplayRows summary instead of replacing
                  it. The percentage now appears once, as the field that sets it. */}
              <div style={{ margin: '8px 0' }}>
                <TaxExemptionField value={exDraft} onChange={setExDraft} disabled={saving} testId="hd-invoice-tax-exemption"
                  tone="hd" accountWord="fleet account"
                  inputStyle={{ border: `1px solid ${BORDER}`, borderRadius: 6, padding: '6px 10px', fontSize: 13 }} />
              </div>
              <div style={{ borderTop: `1px solid ${BORDER}`, marginTop: 4 }}>
                {([
                  { key: 'parts', label: 'parts', taxed: taxedPartsFlag, rate: form.tax_rate,       field: 'tax_rate',       amount: tax.breakdown?.parts?.amount ?? 0 },
                  { key: 'labor', label: 'labor', taxed: taxedLaborFlag, rate: form.tax_rate_labor, field: 'tax_rate_labor', amount: tax.breakdown?.labor?.amount ?? 0 },
                ] as const).map(row => (
                  <div key={row.key} className="flex items-center gap-2 py-2">
                    <span className="text-sm flex-1" style={{ color: MUTED }}>
                      {row.taxed
                        ? `Tax on ${row.label}`
                        /* Same sentence the customer's copy uses, so a wrong setting
                           reads the same to the tech as it will to the customer. */
                        : `${row.label === 'parts' ? 'Parts' : 'Labor'} — not taxable`}
                    </span>
                    {row.taxed ? (
                      <>
                        <input
                          type="number"
                          min={0}
                          max={30}
                          step={0.1}
                          value={row.rate}
                          onChange={e => setField(row.field, parseFloat(e.target.value) || 0)}
                          style={{ width: 62, border: `1px solid ${BORDER}`, borderRadius: 6, padding: '4px 8px', fontSize: 13, textAlign: 'right' }}
                        />
                        <span className="text-xs" style={{ color: MUTED }}>%</span>
                      </>
                    ) : (
                      <span className="text-xs" style={{ color: MUTED }}>Settings</span>
                    )}
                    <span className="text-sm" style={{ color: MUTED, minWidth: 68, textAlign: 'right' }}>
                      {fmt(row.amount)}
                    </span>
                  </div>
                ))}
                {/* Anything else the breakdown carries - services are taxed at the
                    parts rate and have no field of their own, so they print as the
                    shared helper words them rather than being silently dropped. */}
                {taxDisplayRows(tax.breakdown)
                  .filter(r => r.category !== 'parts' && r.category !== 'labor')
                  .map(r => (
                    <div key={r.category} className="flex justify-between py-2 text-sm" style={{ color: MUTED }}>
                      <span>{r.text}</span><span>{fmt(r.amount)}</span>
                    </div>
                  ))}
                {/* The total: the two buckets plus the tax on travel and supplies.
                    Its own line so the figures above it visibly add up to it. */}
                <div className="flex items-center gap-3 py-1.5" style={{ borderTop: `1px solid ${BORDER}` }}>
                  <span className="text-sm flex-1 font-semibold" style={{ color: MUTED }}>Tax</span>
                  <span className="text-sm font-semibold" style={{ color: MUTED }}>{fmt(taxWithExtras)}</span>
                </div>
              </div>
              <div className="flex justify-between items-center pt-3" style={{ borderTop: `2px solid ${ORANGE}`, marginTop: 4 }}>
                <span className="font-bold text-base" style={{ color: TEXT }}>TOTAL</span>
                <span className="font-bold text-2xl" style={{ color: 'var(--paper-text)' }}>{fmt(totalWithExtras)}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Notes & terms */}
        <div style={cardStyle}>
          <SectionTitle>Notes &amp; Terms</SectionTitle>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2">
              <Field label="Notes">
                <textarea style={{ ...inp, minHeight: 70, resize: 'vertical' }} value={form.notes} onChange={e => setField('notes', e.target.value)} placeholder="Payment instructions, disclaimers, additional info..." />
              </Field>
            </div>
            <Field label="Payment Terms">
              <PaymentTermsSelect style={inp} value={form.payment_terms} onChange={v => setField('payment_terms', v)} />
            </Field>
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-col sm:flex-row gap-3 pb-8">
          <button onClick={() => save('unpaid')} disabled={saving} className="flex-1 py-3 rounded-lg font-semibold text-sm disabled:opacity-50" style={{ background: '#F3F4F6', color: '#374151', border: `1px solid ${BORDER}`, minHeight: 48 }}>
            {saving ? 'Saving...' : 'Save as Unpaid'}
          </button>
          <button onClick={() => save('sent')} disabled={saving} className="flex-1 py-3 rounded-lg font-semibold text-sm text-on-accent disabled:opacity-50" style={{ background: ORANGE, minHeight: 48 }}>
            {saving ? 'Sending...' : 'Save & Send Invoice'}
          </button>
        </div>
      </div>

      {/* ADD LABOR LINE: the quote's modal (components/hd/LaborLineModal). One number,
          no range - an invoice bills what the job took. A line picked from a labor card
          carries the card's id. */}
      <LaborLineModal
        open={laborModal}
        onClose={() => setLaborModal(false)}
        onToast={setToast}
        laborRate={form.labor_rate}
        categories={laborCategories(form.unit_manufacturer, form.truck_make, form.truck_model)}
        allowRange={false}
        docName="invoice"
        onAdd={picks => setLineItems(l => [...l, ...picks.map(p => ({
          id: crypto.randomUUID(), type: 'labor' as const, description: p.description,
          mobile_hours: p.mobile_hours, part_number: '', quantity: 0, unit_cost: 0, amount: p.amount,
          ...(p.repair_item_id ? { repair_item_id: p.repair_item_id } : {}),
        }))])}
      />

      {/* Parts modal */}
      {partsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.4)' }}>
          <div style={{ background: CARD, borderRadius: 12, padding: 24, width: '100%', maxWidth: 520 }}>
            <h3 className="font-condensed font-bold text-xl mb-4" style={{ color: TEXT }}>{editPartId ? 'EDIT PARTS LINE' : 'ADD PARTS LINE'}</h3>
            <div className="flex flex-col gap-4">
              <Field label="Part Number"><input style={inp} value={parts.part_number} onChange={e => setParts(d => ({ ...d, part_number: e.target.value }))} placeholder="11-9959 or 30-60143-01" autoFocus /></Field>
              <Field label="Description"><input style={inp} value={parts.description} onChange={e => setParts(d => ({ ...d, description: e.target.value }))} placeholder="Part description" /></Field>
              {/* Cost is what the tech paid; sell is what the customer is billed. The
                  sell column is read-only so the two can never be typed out of step. */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <Field label="Quantity"><input style={inp} type="number" min={1} value={parts.quantity} onChange={e => setParts(d => ({ ...d, quantity: e.target.value }))} /></Field>
                <Field label="Your Cost">
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                    <input style={{ ...inp, paddingLeft: 24 }} type="number" min={0} step={0.01} value={parts.unit_cost} onChange={e => setParts(d => ({ ...d, unit_cost: e.target.value }))} />
                  </div>
                </Field>
                <Field label="Markup %">
                  <input style={inp} type="number" min={0} step={1} value={parts.markup} onChange={e => setParts(d => ({ ...d, markup: e.target.value }))} />
                </Field>
                <Field label="Sell / Unit">
                  <div className="flex items-center" style={{ height: 44, paddingLeft: 12, fontWeight: 600, color: TEXT }}>
                    {fmt(sellPrice(parseFloat(parts.unit_cost) || 0, parseFloat(parts.markup) || 0))}
                  </div>
                </Field>
              </div>
              <p className="text-sm" style={{ color: MUTED }}>
                Line total: <strong style={{ color: TEXT }}>{fmt(lineAmount(parseFloat(parts.quantity) || 1, parseFloat(parts.unit_cost) || 0, parseFloat(parts.markup) || 0))}</strong>
              </p>
              <div className="flex gap-3">
                <button onClick={() => { setPartsModal(false); setEditPartId(null); setParts({ part_number: '', description: '', quantity: '1', unit_cost: '0.00', markup: String(partsMarkupDefault) }) }} className="flex-1 py-2.5 rounded-lg font-semibold text-sm" style={{ background: '#F3F4F6', color: '#374151' }}>Cancel</button>
                <button onClick={addParts} className="flex-1 py-2.5 rounded-lg font-semibold text-sm text-on-fill" style={{ background: BLUE }}>{editPartId ? 'Save Line' : 'Add Line'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-5 py-3 rounded-xl text-sm font-semibold text-on-fill shadow-xl" style={{ background: '#1A1A1A' }}>
          {toast}
          <button className="ml-4 opacity-60 hover:opacity-100" onClick={() => setToast('')}>×</button>
        </div>
      )}
    </div>
  )
}
