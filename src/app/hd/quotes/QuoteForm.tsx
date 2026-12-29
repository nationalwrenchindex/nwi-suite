'use client'

import { useState, useEffect, useRef } from 'react'
import { useHdExtrasSettingsState } from '@/lib/hd/use-hd-extras-settings'
import { isServiceCallTax, serviceCallColumns } from '@/lib/hd/hd-extras'
import { ExtrasInputs } from '@/components/shared/ExtrasFields'
import {
  computeExtras, extrasColumns, extrasDisplayRows, extrasDelta, extrasAgree,
} from '@/lib/billable-extras'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import VinDecodeField from '@/components/shared/VinDecodeField'
import LaborLineModal from '@/components/hd/LaborLineModal'
import FeeInput from '@/components/hd/FeeInput'
import { useTaxSettings } from '@/lib/use-tax-settings'
import { useHdFeeSettings, shopHdLaborRate, shopHdDiagnosticFee } from '@/lib/hd/use-fee-settings'
import { doubleDiagnosticProblem, isDiagnosticChargeLine } from '@/lib/hd/diagnostic-charge'
import { NO_HD_LABOR_RATE } from '@/lib/hd/labor-rate'
import { taxDisplayRows, parseBreakdown } from '@/lib/tax'
import { hdDocumentTax, hdTaxableBase, savedDocumentTax } from '@/lib/hd/document-tax'
import { hdExemptSettings } from '@/lib/hd/document-exemption'
import { parseExemption, type TaxExemption } from '@/lib/tax-exemption'
import TaxExemptionField, {
  draftFromExemption, exemptionDraftError, exemptionFromDraft, type ExemptionDraft,
} from '@/components/shared/TaxExemptionField'
import { parseAddress } from '@/lib/hd/address-parse'
import { DEFAULT_HD_PARTS_MARKUP, sellPrice, lineAmount } from '@/lib/hd/parts-pricing'
import AddressAutofill from '@/components/hd/AddressAutofill'
import DocumentPartLookup, { type LookupPick } from '@/components/parts/DocumentPartLookup'
import { money } from '@/lib/format'
import PaymentTermsSelect from '@/components/hd/PaymentTermsSelect'
import { termsDisplay } from '@/lib/hd/payment-terms'
import { documentExtras } from '@/lib/document-money'
import { discountPrintLabel, parseDiscount } from '@/lib/document-discount'
import { hdApplyDiscount } from '@/lib/hd/hd-discount'
import { addressLine } from '@/lib/hd/address-print'
import { deliverHDDocument, hasDeliveryTarget } from '@/lib/hd/deliver-document'
import { ReadingBox } from '@/components/hd/WorkOrderUnitHours'
import { lastKnownHours } from '@/lib/hd/unit-hours'
import { readHandoffCustomer } from '@/lib/hd/qw-handoff'
import { estimateLabel, readLaborEstimate, type LaborEstimate } from '@/lib/labor-estimate'
import { readTypedJobSnapshots, type TypedJobSnapshot } from '@/lib/hd/typed-job'
import { parseAnalysis, stripLaborLines } from '@/lib/hd/qw-analysis'
import ProcedureComment, { WorkPerformedBox } from '@/components/hd/ProcedureComment'
import { cleanProcedure, recentQwFix } from '@/lib/hd/procedures'
import {
  DiscountEditor, draftFrom, discountFromDraft, type DiscountDraft,
} from '@/components/shared/DiscountEditor'
import { hasCylinderDeactivation } from '@/lib/vehicle-detail'
import { mergePartLines } from '@/lib/hd/handoff-parts'

const ORANGE  = '#FF6600'
const BLUE    = '#2969B0'
const BG      = '#F4F5F7'
const CARD    = '#FFFFFF'
const BORDER  = '#E5E7EB'
const TEXT    = '#1A1A1A'
const MUTED   = 'var(--paper-muted)'


// ─── Types ────────────────────────────────────────────────────────────────────

interface LineItem {
  id: string
  type: 'labor' | 'parts'
  description: string
  // labor — supports time ranges
  book_hours: number
  book_hours_max: number
  mobile_hours: number
  mobile_hours_max: number
  requires_refrigeration: boolean
  recharge_added: boolean
  // parts — unit_cost is the SELL price (cost + markup). The quote document and
  // the converted invoice both print it beside the amount, so the tech's own cost
  // never goes in this field; it is carried alongside for their records.
  part_number: string
  quantity: number
  unit_cost: number
  unit_cost_base?: number
  markup_percent?: number
  // billing amount uses mobile_hours (lower); amount_max for display
  amount: number
  amount_max: number
  /** The labor card this line came from (hd_repair_items.id), while it still has the
   *  card's name. Carried to the work order on approval (migration 187). */
  repair_item_id?: string
  /** The AI's stated range these hours started from (QuickWrench): the line reads
   *  ESTIMATED. Stored in the quote's line_items JSONB; never in the customer's copy. */
  labor_estimate?: LaborEstimate
  /** HD QuickWrench typed job: the machine it was on (lib/hd/typed-job). Shop only;
   *  recorded with an override of the AI's hours (migration 201). */
  equipment_type?: 'reefer' | 'truck' | 'trailer'
  /** The line's comment / procedure (migration 197). Shop and invoice only: the quote
   *  approval page's allowlist never carries it. */
  detail?: string
}

/** A labor line priced at a rate: its hours times the rate, low and high. */
function pricedLabor<T extends { mobile_hours: number; mobile_hours_max: number; amount: number; amount_max: number }>(i: T, rate: number): T {
  return {
    ...i,
    amount:     parseFloat((i.mobile_hours * rate).toFixed(2)),
    amount_max: parseFloat((i.mobile_hours_max * rate).toFixed(2)),
  }
}

interface PartsDraft {
  part_number: string
  description: string
  quantity: string
  unit_cost: string
  markup: string
}

// ─────────────────────────────────────────────────────────────────────────────
// THE PICKER SEARCHES BOTH INTEL HUBS
// ─────────────────────────────────────────────────────────────────────────────
//
// There are two, and this form only ever asked one of them:
//
//   /intel      (LD nav)  customers + vehicles
//   /hd/intel   (HD nav)  hd_fleet_accounts + hd_units
//
// This picker is labelled "Link Intel Hub Customer" and called GET /api/customers,
// which is the LD table. A fleet account entered in HD's own Intel Hub - the Intel
// Hub an HD tech actually opens - could not be selected on an HD quote at all. The
// ones that did appear were there by accident: logHDCustomer writes a `customers`
// row every time an HD quote or invoice is SAVED, so customers born of HD paperwork
// turned up and anything entered deliberately did not.
//
// Both sources are searched now and each hit says which it came from.
type HitSource = 'customer' | 'fleet'

interface PickerHit {
  source: HitSource
  id: string
  /** What the tech reads: a person's name, or the fleet's name. */
  label: string
  /** Phone, email, address - whatever identifies it. */
  sublabel: string
  phone: string | null
  email: string | null
  /** The company, when the record has one. */
  company: string | null
  /** hd_fleet_accounts.address is ONE free-text line, not line1/city/state/zip. */
  addressLine: string | null
}

/** One unit on a fleet account, for the "which unit?" step. */
interface FleetUnitHit {
  id: string
  unit_number: string | null
  manufacturer: string | null
  model: string | null
  serial_number: string | null
  year: number | null
  /** The unit record's last known hours - offered under the box, never put in it. */
  total_hours?: number | string | null
}

// One Gemini-suggested labor line
interface LaborSuggestion {
  description: string
  mobile_hours: number
  book_hours: number
  category: string
}

// Subtle inline-edit input for existing labor line rows (light row style)
const lineInp = {
  width: '100%',
  border: '1px solid transparent',
  borderBottom: `1px solid ${BORDER}`,
  borderRadius: 4,
  padding: '4px 6px',
  fontSize: 14,
  color: TEXT,
  background: 'transparent',
  outline: 'none',
} as React.CSSProperties

// ─── Helpers ─────────────────────────────────────────────────────────────────

// fmtAmtRange was here. It rounded to whole dollars - `$${min.toFixed(0)}` turned
// 202.50 into "$203" - and the labor modal's preview was its only caller, so the one
// figure a tech checked before adding a line was the one figure that did not match
// the line. Replaced by laborMath(), which prints the arithmetic at the real cent.

// ─── Sub-components ──────────────────────────────────────────────────────────

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>{label}</label>
      {children}
    </div>
  )
}

const inp = {
  width: '100%',
  border: `1px solid ${BORDER}`,
  borderRadius: 8,
  padding: '10px 12px',
  fontSize: 14,
  color: TEXT,
  background: CARD,
  outline: 'none',
  minHeight: 44,
} as React.CSSProperties

const cardStyle = {
  background: CARD,
  borderRadius: 12,
  border: `1px solid ${BORDER}`,
  padding: 24,
  marginBottom: 20,
} as React.CSSProperties

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="font-condensed font-bold text-xl mb-4" style={{ color: TEXT, letterSpacing: '0.5px' }}>
      {children}
    </h2>
  )
}

// ─── Editing a saved quote ───────────────────────────────────────────────────
//
// ONE FORM FOR NEW AND EDIT. Kurt built five work orders from quotes, made mistakes,
// and had to delete and rebuild all five because nothing could be edited. A DRAFT or
// SENT quote now opens in this same form, seeded from its row; an APPROVED one stays
// locked (see /hd/quotes/[id]/edit), because the customer agreed to those numbers.
//
// THE QUOTE'S RECORDED TERMS SEED THE FORM, NOT CURRENT SETTINGS. The settings-seeding
// effects below are skipped when editing - they would overwrite a stored fee of 0 or a
// stored tax rate of 0 - and the tax flags and extras rates come off the quote's own
// tax_breakdown and extras columns, the same rule EditInvoiceForm follows.

/** The blank form, overlaid with whatever the saved quote recorded for each field. */
function withQuote<T extends Record<string, unknown>>(q: Record<string, unknown> | null, blank: T): T {
  if (!q) return blank
  const out: Record<string, unknown> = { ...blank }
  for (const k of Object.keys(blank)) {
    const v = q[k]
    if (v == null) continue
    const b = blank[k]
    out[k] = typeof b === 'number'
      ? (Number.isFinite(Number(v)) ? Number(v) : b)
      : typeof b === 'boolean' ? Boolean(v) : String(v)
  }
  // A stored fee is an included fee; a zero one was not charged.
  out.include_diagnostic = Number(q.diagnostic_fee ?? 0) > 0
  out.include_road_call  = Number(q.road_call_fee ?? 0) > 0
  out.include_service_call = Number(q.service_call_fee ?? 0) > 0
  // hd_quotes.tax_rate is the PARTS rate (it is form.tax_rate on save); the labor rate
  // lives only in the stored breakdown. A legacy quote has none - one rate for both.
  const tb = parseBreakdown(q.tax_breakdown)
  out.tax_rate_labor = tb?.labor?.rate ?? Number(q.tax_rate ?? 0)
  return out as T
}

// ─── Main Component ──────────────────────────────────────────────────────────

export default function QuoteForm({ initial = null, savedQwFix = null, draft = false, draftMissing = false }: {
  initial?: Record<string, unknown> | null
  /** `initial` is a DRAFT (lib/hd/quote-draft): restore what was entered; saving it
   *  makes it the quote. Seeded exactly as an edit is, so nothing typed is re-priced. */
  draft?: boolean
  /** A ?draft= link whose draft is gone (saved or discarded since). */
  draftMissing?: boolean
  /** The COMMON FIX of the newest QuickWrench result saved on this quote (edit only). */
  savedQwFix?: { fix: string; source: string } | null
}) {
  const router = useRouter()
  const editing = initial != null
  const quoteId = editing ? String(initial.id) : null
  const editingStatus = editing ? String(initial.status ?? 'draft') : null
  // ── THE DRAFT (lib/hd/quote-draft) - the work order's C2 mechanism. Saved once a
  // customer is typed, then on a debounce as it changes; no number until the quote is
  // saved. A saved quote being edited is never a draft.
  const [draftId, setDraftId]     = useState<string | null>(draft && initial ? String(initial.id) : null)
  const [draftNote, setDraftNote] = useState<string>(draft ? 'Draft restored.' : '')
  const draftBusy    = useRef(false)
  const draftFinished = useRef(false)
  const draftFirstRun = useRef(true)
  const savedQuote   = editing && !draft
  // What THIS quote taxed, off its own breakdown. NULL for a new quote or a legacy one,
  // which then follows the shop's settings exactly as before.
  const storedTax = editing ? parseBreakdown(initial.tax_breakdown) : null
  // The saved quote's own tax, carried rather than re-derived (lib/hd/document-tax).
  const savedTax = editing ? savedDocumentTax(initial) : null

  const [saving, setSaving]               = useState(false)
  // HD gets the same three extras as LD, same tax treatment, same cap. Hours and
  // miles are the only inputs; the percentage is never a question.
  // HD's own defaults (migration 178), or LD's before it - what this form always read.
  const hdExtras = useHdExtrasSettingsState()
  const { settings: currentExtras, loaded: currentExtrasLoaded } = hdExtras
  // A SAVED quote bills exactly the extras it recorded, at the rates it recorded - the
  // same reader LD's editors use. A supplies percentage (or a travel or mileage rate)
  // it never recorded stays off on edit; it does not pick up today's setting. A new
  // quote uses the shop's settings.
  const docExtras      = editing ? documentExtras(initial) : null
  const extrasSettings = docExtras ? docExtras.settings : currentExtras
  const extrasLoaded   = docExtras ? true : currentExtrasLoaded
  // The discount this quote recorded (migration 168). Its amounts are re-derived from
  // the lines on every render, exactly like the tax.
  const [discountDraft, setDiscountDraft] = useState<DiscountDraft>(() =>
    draftFrom(editing ? parseDiscount(initial.discount) : null))
  const [travelHours,  setTravelHours]  = useState(editing ? Number(initial.travel_hours ?? 0) || 0 : 0)
  const [mileageMiles, setMileageMiles] = useState(editing ? Number(initial.mileage_miles ?? 0) || 0 : 0)
  const [toast, setToast]                 = useState('')
  // QuickWrench typed jobs' whole answers, saved as diagnostic snapshots on the quote once
  // it is created, so their safety warnings reach the work order's banner (lib/hd/typed-
  // job typedJobSnapshot). Keyed to THIS form's line id; a line removed before saving
  // takes its snapshot with it.
  const typedSnapshots = useRef<Array<TypedJobSnapshot & { form_line_id: string }>>([])
  const [customerToast, setCustomerToast] = useState(false)
  const [laborModal, setLaborModal]       = useState(false)
  const [partsModal, setPartsModal]       = useState(false)
  const [lineItems, setLineItems]         = useState<LineItem[]>(() =>
    editing && Array.isArray(initial.line_items) ? initial.line_items as LineItem[] : [])
  const [qwAvailable, setQwAvailable]     = useState(false)
  const [qwPulledNote, setQwPulledNote]   = useState('')
  // Procedures (migration 197): the quote's write-up, and the fix a line's box pulls -
  // the quote's own saved QuickWrench result first, else this browser's last one.
  const [workPerformed, setWorkPerformed] = useState(() => editing ? String(initial.work_performed ?? '') : '')
  const [browserQwFix, setBrowserQwFix]   = useState<{ fix: string; source: string } | null>(null)
  const lineFix = savedQwFix ?? browserQwFix
  // A number typed in the line's Part Number box, handed to the lookup by "Lookup".
  const [partLookup, setPartLookup]       = useState<{ text: string; nonce: number } | null>(null)


  const [parts, setParts] = useState<PartsDraft>({ part_number: '', description: '', quantity: '1', unit_cost: '0.00', markup: String(DEFAULT_HD_PARTS_MARKUP) })
  // A part line opened from the list to price or change (a QuickWrench hand-off arrives at
  // $0 for the tech to fill). Saving puts it back in its place; null = adding a new line.
  const [editPartId, setEditPartId] = useState<string | null>(null)
  const [partsMarkupDefault, setPartsMarkupDefault] = useState(DEFAULT_HD_PARTS_MARKUP)

  const [form, setForm] = useState(() => withQuote(initial, {
    company_name: '',
    customer_name: '', customer_phone: '', customer_email: '',
    customer_id: '',
    // The HD Intel Hub records this quote is for. Both stay '' for a customers-table
    // pick or a typed-in customer: there is no fleet account or hd_units row then.
    fleet_account_id: '', unit_id: '',
    // Billing + optional corporate/service address (auto-filled from Intel Hub).
    address_line1: '', address_line2: '', city: '', state: '', zip: '',
    corp_address_line1: '', corp_address_line2: '', corp_city: '', corp_state: '', corp_zip: '',
    has_corp_address: false,
    // None until someone sets it, or a linked customer's account does (Brock, Oct 25).
    payment_terms: '',
    unit_number: '', unit_manufacturer: '', unit_model: '', unit_serial: '', unit_year: '',
    truck_make: '', truck_model: '', truck_year: '', vin: '',
    // The decoded engine (migration 202, lib/vehicle-detail).
    truck_engine: '', truck_engine_info: '',
    // The readings at THIS service (migrations 179 + 183): the reefer unit's hour meter
    // and the truck or trailer's odometer. Optional; blank records none and prints none.
    unit_hours: '', vehicle_odometer: '',
    complaint: '', diagnosis: '',
    // include_diagnostic STARTS OFF, and diagnostic_fee starts at 0.
    //
    // It used to default ON at $125 - a fee nobody configured, switched on before the
    // tech touched anything, on every quote. A charge the shop never agreed to should
    // not be the default. It turns on by itself only once hd_diagnostic_fee is set in
    // HD Settings, at that value: see the seeding effect below.
    // 0 until the shop's HD rate arrives (the seeding effect below). It opened at 125,
    // someone else's rate, on every quote of a shop that charges anything else.
    labor_rate: 0, diagnostic_fee: 0, include_diagnostic: false,
    road_call_fee: 0, include_road_call: false,
    // Migration 178. Its own on/off in Settings; seeded below when the shop bills one.
    service_call_fee: 0, include_service_call: false,
    tax_rate: 0, tax_rate_labor: 0, notes: '', valid_until: '',
    // The customer's own PO, when they give one. Travels to the work order and the
    // invoice; see the field in Notes & Validity.
    customer_po_number: '',
    // Who is doing the work. Optional; carried to the work order and the invoice.
    tech_name: '',
  }))

  // ===========================================================================
  // THE SHOP'S OWN LABOR RATE AND FEES (migration 156)
  // ===========================================================================
  //
  // This form opened at labor_rate 125, diagnostic_fee 125, road_call_fee 0 for every
  // shop, and include_diagnostic defaults ON - so $125 of someone else's diagnostic
  // fee was on the quote before the tech touched anything. There was nowhere to put
  // the right figure: profiles had hd_labor_rate but no fee columns at all.
  //
  // Each field is only seeded while it still holds the fallback it started on, so a
  // number typed while the fetch was in flight survives. NULL from settings means the
  // shop never set that fee, and nothing is filled in for it - NOT read as zero,
  // because a shop that charges nothing to diagnose and a shop that never answered are
  // different, and neither wants $125 put on the quote by default.
  //
  // A CONFIGURED DIAGNOSTIC FEE ALSO TICKS THE BOX. That is the whole difference
  // between the two states: a shop that has said "I charge $150 to diagnose" means it
  // on every job and should not re-tick it each time, while a shop that has said
  // nothing gets no charge it never agreed to. The road call fee does NOT auto-tick -
  // whether a job was a road call is a fact about that job, not a standing policy.
  // ── Tax exemption (migration 198, lib/hd/document-exemption) ─────────────
  // A saved quote opens with its own; a new one takes the linked fleet account's (else
  // the customers row's) when the tech links one - by picking, by a QuickWrench
  // hand-off, any way the link is set. Overridable here for this quote only.
  const recordedExemption: TaxExemption | null = editing ? parseExemption(initial.tax_exemption) : null
  const [exDraft, setExDraft] = useState<ExemptionDraft>(() => draftFromExemption(recordedExemption))
  const exemptionKey = `${form.fleet_account_id}|${form.customer_id}`
  const exemptionKeyRef = useRef(editing ? exemptionKey : '|')
  useEffect(() => {
    if (exemptionKeyRef.current === exemptionKey) return
    exemptionKeyRef.current = exemptionKey
    if (!form.fleet_account_id && !form.customer_id) return
    let cancelled = false
    const qs = new URLSearchParams({ fleet_account_id: form.fleet_account_id, customer_id: form.customer_id })
    fetch(`/api/hd/account-exemption?${qs}`).then(r => r.ok ? r.json() : null).then(d => {
      if (!cancelled && d) setExDraft(draftFromExemption(parseExemption(d.exemption)))
    }).catch(() => { /* the tech can still set it here */ })
    return () => { cancelled = true }
  }, [exemptionKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const feeSettings = useHdFeeSettings()
  // True once a QuickWrench / guided hand-off said whether to charge the diagnostic fee.
  // Its answer stands: the Settings seed below never re-ticks a fee the hand-off left off.
  const diagFromHandoff = useRef(false)
  // The deliberate second tick: a diagnostic labor line AND the fee, on purpose.
  const [bothDiagConfirmed, setBothDiagConfirmed] = useState(false)
  // True once the tech types a rate. A typed rate is never overwritten by the seed.
  const rateTyped = useRef(false)
  useEffect(() => {
    // Never over a saved quote: its fees are what it recorded, including a 0.
    if (editing || !feeSettings.loaded) return
    const seedRate = feeSettings.laborRate != null && !rateTyped.current ? feeSettings.laborRate : null
    // A labor line added before the rate arrived was priced at no rate. It takes the
    // rate now; a line that already has an amount keeps it.
    if (seedRate != null) setLineItems(l => l.map(i => (i.type === 'labor' && i.amount === 0 ? pricedLabor(i, seedRate) : i)))
    setForm(f => {
      const next = { ...f }
      if (seedRate != null && f.labor_rate === 0) next.labor_rate = seedRate
      if (feeSettings.diagnosticFee != null && f.diagnostic_fee === 0 && !diagFromHandoff.current) {
        next.diagnostic_fee = feeSettings.diagnosticFee
        next.include_diagnostic = true
      }
      if (feeSettings.roadCallFee != null && f.road_call_fee === 0) next.road_call_fee = feeSettings.roadCallFee
      return next
    })
  }, [feeSettings])

  // The service call fee (migration 178): ticked at the shop's figure when HD Settings
  // bills one. Never over a saved quote - its fee is what it recorded, including none.
  useEffect(() => {
    if (editing || !hdExtras.loaded || !hdExtras.serviceCallAvailable) return
    const sc = hdExtras.serviceCall
    if (!sc.bill || sc.fee == null || sc.fee <= 0) return
    setForm(f => (f.service_call_fee === 0 ? { ...f, service_call_fee: sc.fee ?? 0, include_service_call: true } : f))
  }, [hdExtras.loaded, hdExtras.serviceCallAvailable, hdExtras.serviceCall, editing])
  // Its tax treatment: the saved quote's record, the shop's setting for a new one.
  const serviceCallTax = editing && isServiceCallTax(initial?.service_call_tax) ? initial.service_call_tax : hdExtras.serviceCall.tax
  const serviceCallAvailable = editing ? ('service_call_fee' in (initial ?? {})) : hdExtras.serviceCallAvailable

  // Seed the tax rate from the tech's saved default. A converted quote carries its
  // tax_rate onto the invoice, so this is what keeps quote-sourced invoices taxed.
  const taxSettings = useTaxSettings()
  useEffect(() => {
    // Never over a saved quote: a stored tax rate of 0 is a rate, not a blank.
    if (editing || taxSettings == null) return
    // Prefill BOTH rates, and only while the tech has not typed one.
    setForm(f => (f.tax_rate === 0
      ? { ...f, tax_rate: taxSettings.tax_rate_parts, tax_rate_labor: taxSettings.tax_rate_labor }
      : f))
  }, [taxSettings])

  // Seed the parts markup from the subscriber's saved HD default (migration 121).
  // Deliberately hd_parts_markup_percent and not default_parts_markup_percent: the
  // latter is the LD default, LD bills from it, and reading it here handed 20% to
  // every subscriber who had ever opened LD Settings even though HD's number is 30.
  // A quote converts straight into an invoice, so both forms must seed identically
  // or the same job reprices itself on conversion.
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

  // ── Intel Hub customer picker ──
  const [customerSearch, setCustomerSearch]       = useState('')
  const [customerResults, setCustomerResults]     = useState<PickerHit[]>([])
  const [showCustomerResults, setShowCustomerResults] = useState(false)
  // Units on a linked fleet account, when there is more than one to choose from.
  const [fleetUnits, setFleetUnits]               = useState<FleetUnitHit[]>([])
  // The unit's LAST KNOWN hours (the linked unit record, or the QuickWrench unit profile a
  // hand-off came from) - shown under Unit Hours as "(not this job's)" with a Use it
  // button, and never put in the box. A stale reading recorded as this job's is a false
  // record; on a warranty claim that is worse than none (Brock, Nov 8).
  const [unitLastHours, setUnitLastHours]         = useState<number | null>(null)
  // What this quote has recorded - '' for a new quote. The box's state line reads off it.
  const savedUnitHours = editing && initial?.unit_hours != null && String(initial.unit_hours).trim() !== ''
    ? String(Number(initial.unit_hours)) : ''
  // What the link did, said out loud: which account, and whether it filled the unit.
  const [fleetNote, setFleetNote]                 = useState('')
  // The linked customer's terms, when linking set this quote's. Shown beside the picker
  // while the quote still matches them, so a Net 30 account visibly gets a Net 30 quote.
  const [termsFrom, setTermsFrom] = useState<{ name: string; terms: string } | null>(null)
  // Which picker source did not answer on the last search, or ''.
  const [pickerFailure, setPickerFailure]         = useState('')

  // ── Gemini labor suggestions ──
  const [suggestLoading, setSuggestLoading]   = useState(false)
  const [suggestions, setSuggestions]         = useState<LaborSuggestion[]>([])
  const [suggestNote, setSuggestNote]         = useState('')

  useEffect(() => {
    try {
      const raw = localStorage.getItem('hd_last_quickwrench_result')
      if (raw) {
        const stored = JSON.parse(raw) as { timestamp: string }
        const age = Date.now() - new Date(stored.timestamp).getTime()
        setQwAvailable(age < 24 * 60 * 60 * 1000)
      }
      setBrowserQwFix(recentQwFix(raw))
    } catch {}
  }, [])

  useEffect(() => {
    // A QuickWrench handoff is for a NEW quote; it must not land on a saved one.
    if (editing) return
    void (async () => { try {
      const raw = localStorage.getItem('hd_guided_diagnostic_prefill')
      if (!raw) return
      localStorage.removeItem('hd_guided_diagnostic_prefill')
      const prefill = JSON.parse(raw) as {
        complaint?: string
        diagnosis?: string
        notes?: string
        labor_rate?: number
        unit_manufacturer?: string; unit_model?: string; unit_serial?: string; unit_year?: string
        truck_make?: string; truck_model?: string; truck_year?: string; vin?: string
        /** Taken at the point the VIN was entered in QuickWrench. */
        vehicle_odometer?: number | string | null
        unit_hours?: number | string | null
        /** The unit profile's last reading, NOT this job's (QuickWrench). Offered, never filled in. */
        unit_hours_last_known?: number | null
        /** The hand-off's diagnostic fee decision (lib/hd/diagnostic-charge). */
        include_diagnostic?: boolean
        diagnostic_fee?: number | null
        lineItems?: Array<{
          description: string
          book_hours: number; book_hours_max: number
          mobile_hours: number; mobile_hours_max: number
          /** The AI's stated range behind the hours (HD QuickWrench, lib/labor-estimate). */
          labor_estimate?: unknown
          /** A typed job's machine and its repair procedure (lib/hd/typed-job). */
          equipment_type?: unknown
          detail?: unknown
          /** 'part' (Dec 30, 2026): a part from the answer's PARTS NEEDED. */
          type?: unknown
          part_number?: unknown
          quantity?: unknown
        }>
      }
      // QuickWrench sends the tech's configured rate. A hand-off without one (the
      // guided diagnostic, or a rate Settings had not answered yet) is priced at the
      // shop's HD rate from Settings, read here. No rate set anywhere: the lines arrive
      // unpriced and the rate box says so - never a stand-in 125.
      const sent = Number.isFinite(prefill.labor_rate) && (prefill.labor_rate as number) > 0 ? prefill.labor_rate as number : null
      // Said BEFORE the first await, so the Settings seed cannot tick the fee meanwhile.
      const diagDecided = typeof prefill.include_diagnostic === 'boolean'
      if (diagDecided) diagFromHandoff.current = true
      const rate = sent ?? await shopHdLaborRate() ?? 0
      // Asked for with no figure (the guided diagnostic): the shop's own fee, else one
      // hour at the rate - what this hand-off billed as a labor line before.
      const sentFee = Number(prefill.diagnostic_fee)
      const diagFee = prefill.include_diagnostic
        ? (Number.isFinite(sentFee) && sentFee > 0 ? sentFee : (await shopHdDiagnosticFee()) ?? rate)
        : 0
      const lastIn = Number(prefill.unit_hours_last_known)
      if (Number.isFinite(lastIn) && lastIn > 0) setUnitLastHours(lastIn)
      // The customer and unit QuickWrench linked or typed (lib/hd/qw-handoff) - only the
      // keys it sent. A fleet account and a unit link exactly as picking them here does.
      const hc = readHandoffCustomer(prefill as Record<string, unknown>)
      const hAddr = hc.customer_address ? parseAddress(hc.customer_address) : null
      if (hc.fleet_account_id || hc.customer_id) {
        setFleetNote(`Linked ${hc.customer_name ?? 'the customer'} from QuickWrench.`)
      }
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
        ...(hc.customer_id      ? { customer_id: hc.customer_id, fleet_account_id: '' } : {}),
        ...(hc.fleet_account_id ? { fleet_account_id: hc.fleet_account_id, customer_id: '' } : {}),
        ...(hc.unit_id          ? { unit_id: hc.unit_id } : {}),
        ...(hc.unit_number      ? { unit_number: hc.unit_number } : {}),
        ...(prefill.complaint ? { complaint:  prefill.complaint  } : {}),
        ...(prefill.diagnosis ? { diagnosis:  prefill.diagnosis  } : {}),
        ...(prefill.notes     ? { notes:      prefill.notes      } : {}),
        ...(prefill.unit_manufacturer ? { unit_manufacturer: prefill.unit_manufacturer } : {}),
        ...(prefill.unit_model  ? { unit_model:  prefill.unit_model  } : {}),
        ...(prefill.unit_serial ? { unit_serial: prefill.unit_serial } : {}),
        ...(prefill.unit_year   ? { unit_year:   prefill.unit_year   } : {}),
        ...(prefill.truck_make  ? { truck_make:  prefill.truck_make  } : {}),
        ...(prefill.truck_model ? { truck_model: prefill.truck_model } : {}),
        ...(prefill.truck_year  ? { truck_year:  prefill.truck_year  } : {}),
        ...(prefill.vin         ? { vin:         prefill.vin         } : {}),
        ...(prefill.vehicle_odometer != null && String(prefill.vehicle_odometer).trim() !== '' ? { vehicle_odometer: String(prefill.vehicle_odometer) } : {}),
        ...(prefill.unit_hours != null && String(prefill.unit_hours).trim() !== '' ? { unit_hours: String(prefill.unit_hours) } : {}),
        ...(diagDecided ? { include_diagnostic: !!prefill.include_diagnostic && diagFee > 0, diagnostic_fee: diagFee } : {}),
        labor_rate: rate,
      }))
      if (prefill.lineItems?.length) {
        const sentSnaps = readTypedJobSnapshots((prefill as Record<string, unknown>).typed_job_snapshots)
        const formSnaps: Array<TypedJobSnapshot & { form_line_id: string }> = []
        // A PART line (lib/hd/handoff-parts): its quantity and its reason, cost and sell at
        // zero for the tech to price - never a guessed price. Added only when the quote
        // does not already have the part; a line already here stays exactly as it is.
        const handoffPartsIn: LineItem[] = prefill.lineItems.filter(li => li.type === 'part').map(li => {
          const qty = Number(li.quantity)
          return {
            id:                     crypto.randomUUID(),
            type:                   'parts' as const,
            description:            String(li.description ?? '').trim(),
            book_hours: 0, book_hours_max: 0, mobile_hours: 0, mobile_hours_max: 0,
            requires_refrigeration: false, recharge_added: false,
            part_number:            typeof li.part_number === 'string' ? li.part_number.trim() : '',
            quantity:               Number.isFinite(qty) && qty > 0 ? qty : 1,
            unit_cost: 0, unit_cost_base: 0,
            amount: 0, amount_max: 0,
          }
        }).filter(li => li.description)
        const handoffLabor = prefill.lineItems.filter(li => li.type !== 'part')
        setLineItems(existing => mergePartLines([...existing, ...handoffLabor.map((li): LineItem => {
          const estimate = readLaborEstimate(li.labor_estimate)
          const formId = crypto.randomUUID()
          const handoffId = (li as { id?: unknown }).id
          for (const snap of sentSnaps) if (snap.line_id && snap.line_id === handoffId) formSnaps.push({ ...snap, form_line_id: formId })
          return {
            id:                     formId,
            type:                   'labor' as const,
            description:            li.description,
            book_hours:             li.book_hours,
            book_hours_max:         li.book_hours_max,
            mobile_hours:           li.mobile_hours,
            mobile_hours_max:       li.mobile_hours_max,
            requires_refrigeration: false,
            recharge_added:         false,
            part_number: '', quantity: 0, unit_cost: 0,
            amount:     parseFloat((li.mobile_hours     * rate).toFixed(2)),
            amount_max: parseFloat((li.mobile_hours_max * rate).toFixed(2)),
            ...(estimate ? { labor_estimate: estimate } : {}),
            ...(li.equipment_type === 'reefer' || li.equipment_type === 'truck' || li.equipment_type === 'trailer'
              ? { equipment_type: li.equipment_type } : {}),
            ...(typeof li.detail === 'string' && li.detail.trim() ? { detail: li.detail.trim() } : {}),
          }
        })], handoffPartsIn, l => l.type === 'parts'))
        typedSnapshots.current = formSnaps
      }
    } catch {} })()
  }, [])


  function pullFromQW() {
    try {
      const raw = localStorage.getItem('hd_last_quickwrench_result')
      if (!raw) {
        setToast('No recent QuickWrench results — run a diagnosis first.')
        return
      }
      const stored = JSON.parse(raw) as { analysis: string; timestamp: string; model?: string }
      const age = Date.now() - new Date(stored.timestamp).getTime()
      if (age >= 24 * 60 * 60 * 1000) {
        setToast('No recent QuickWrench results — run a diagnosis first.')
        setQwAvailable(false)
        return
      }
      // COMMON FIX ONLY (Brock, Dec 2026). The diagnosis box prints on the customer's
      // quote, so it takes the repair the shop is quoting - never the alarm meaning,
      // the causes, the diagnostic steps or the safety warnings, which are the tech's
      // and stay on the work order's saved result. Labor lines come out too: the hours
      // are priced on the labor line, never stated in the write-up.
      const fix = stripLaborLines(parseAnalysis(stored.analysis).find(sec => sec.key === 'COMMON FIX')?.content ?? '')
      if (!fix) {
        setToast('That QuickWrench result has no Common Fix to pull - nothing was changed.')
        return
      }
      setForm(f => ({ ...f, diagnosis: fix }))
      const ts = new Date(stored.timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
      setQwPulledNote(`Pulled from QuickWrench — ${stored.model ?? ''} at ${ts}`)
    } catch {
      setToast('No recent QuickWrench results — run a diagnosis first.')
    }
  }

  function setField(k: string, v: string | number | boolean) {
    setForm(f => ({ ...f, [k]: v }))
  }

  // ── Intel Hub picker: BOTH sources, in parallel ───────────────────────────
  useEffect(() => {
    const q = customerSearch.trim()
    if (q.length < 2) { setCustomerResults([]); return }
    const t = setTimeout(async () => {
      const term = encodeURIComponent(q)
      // Promise.allSettled, not all: HD's fleet endpoint is tier-gated and answers
      // 403 on a Starter plan. One source being unavailable must not blank the other.
      const [custRes, fleetRes] = await Promise.allSettled([
        fetch(`/api/customers?search=${term}&limit=8`),
        fetch(`/api/hd/fleet-accounts?search=${term}&limit=8`),
      ])

      const hits: PickerHit[] = []
      // A source that failed is NAMED, never dropped. A silent half-result reads as
      // "that fleet does not exist" when it means "fleet accounts did not answer".
      const failed: string[] = []
      if (!(custRes.status === 'fulfilled' && custRes.value.ok)) {
        failed.push(`customers (${custRes.status === 'fulfilled' ? custRes.value.status : 'network error'})`)
      }
      if (!(fleetRes.status === 'fulfilled' && fleetRes.value.ok)) {
        const code = fleetRes.status === 'fulfilled' ? fleetRes.value.status : 0
        failed.push(code === 403
          ? 'fleet accounts (not included in this plan)'
          : `fleet accounts (${code || 'network error'})`)
      }

      if (custRes.status === 'fulfilled' && custRes.value.ok) {
        try {
          const data = await custRes.value.json() as {
            customers?: Array<Record<string, unknown>>
          }
          for (const c of data.customers ?? []) {
            const person = `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim()
            const company = (c.company_name as string | null) ?? null
            hits.push({
              source:  'customer',
              id:      String(c.id),
              // The company leads when there is one: a fleet is known by the name on
              // the truck, not by whoever happened to answer the phone.
              label:   company || person || '(no name)',
              sublabel: [company && person ? person : null, c.phone, c.email]
                .filter(Boolean).join(' - '),
              phone:   (c.phone as string | null) ?? null,
              email:   (c.email as string | null) ?? null,
              company,
              addressLine: null,
            })
          }
        } catch { /* a malformed page from one source is not a reason to show none */ }
      }

      if (fleetRes.status === 'fulfilled' && fleetRes.value.ok) {
        try {
          const data = await fleetRes.value.json() as {
            fleet_accounts?: Array<Record<string, unknown>>
          }
          for (const a of data.fleet_accounts ?? []) {
            hits.push({
              source:  'fleet',
              id:      String(a.id),
              label:   String(a.fleet_name ?? '(unnamed fleet)'),
              sublabel: [a.contact_name, a.contact_phone, a.address]
                .filter(Boolean).join(' - '),
              phone:   (a.contact_phone as string | null) ?? null,
              email:   (a.contact_email as string | null) ?? null,
              company: String(a.fleet_name ?? '') || null,
              addressLine: (a.address as string | null) ?? null,
            })
          }
        } catch { /* ditto */ }
      }

      // Fleet accounts FIRST. Saving an HD quote writes a customers row with the same
      // name, so a fleet soon has a Customer twin listed above it - and picking the
      // twin fills the name and loses the units, which looked like a regression.
      setCustomerResults([...hits.filter(h => h.source === 'fleet'), ...hits.filter(h => h.source !== 'fleet')])
      setPickerFailure(failed.length ? `Could not search ${failed.join(' or ')}.` : '')
      setShowCustomerResults(true)
    }, 300)
    return () => clearTimeout(t)
  }, [customerSearch])

  async function pickCustomer(hit: PickerHit) {
    // Immediately fill from the search hit so name/phone/email populate even before the
    // full-record fetch resolves (and even if it fails).
    setShowCustomerResults(false)
    setCustomerResults([])
    setCustomerSearch(hit.label)

    // ── A FLEET ACCOUNT from HD's Intel Hub ─────────────────────────────────
    //
    // customer_id is deliberately NOT set: it is a `customers` foreign key and a
    // fleet account id is not one. Writing it would hand the quote route an id that
    // does not resolve, and logHDCustomer will create or match the real customers
    // row on save anyway.
    if (hit.source === 'fleet') {
      // hd_fleet_accounts records no payment terms, so linking one leaves the quote's.
      setTermsFrom(null)
      const parsed = hit.addressLine ? parseAddress(hit.addressLine) : null
      setForm(f => ({
        ...f,
        customer_id:    '',
        // The link itself. It was thrown away here: the fields filled and the work
        // order showed Fleet as a dash.
        fleet_account_id: hit.id,
        unit_id:          '',
        customer_name:  hit.label,
        company_name:   hit.company ?? hit.label,
        customer_phone: hit.phone ?? '',
        customer_email: hit.email ?? '',
        // hd_fleet_accounts stores the address as one line. parseAddress is the same
        // conservative splitter the address field above uses - it leaves a city blank
        // rather than guess, and every field stays editable underneath.
        address_line1:  parsed?.address_line1 ?? '',
        address_line2:  parsed?.address_line2 ?? '',
        city:           parsed?.city ?? '',
        state:          parsed?.state ?? '',
        zip:            parsed?.zip ?? '',
      }))
      setFleetNote(hit.addressLine && !parsed?.city
        ? `Linked ${hit.label}. The address on file is one line - check the city and state.`
        : `Linked ${hit.label} from HD Intel Hub.`)
      await loadFleetUnits(hit.id)
      return
    }

    setForm(f => ({
      ...f,
      customer_id:    hit.id,
      // A customers row is not a fleet account; a link left over from an earlier
      // pick would carry the wrong fleet onto the work order.
      fleet_account_id: '',
      unit_id:          '',
      customer_name:  hit.label,
      customer_phone: hit.phone ?? '',
      customer_email: hit.email ?? '',
    }))

    // Then fetch the full record to fill address + payment terms.
    try {
      const res  = await fetch(`/api/customers/${hit.id}`)
      if (!res.ok) return
      const data = await res.json()
      const c = data.customer
      if (!c) return
      const person = `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim()
      // The company leads, same as in the dropdown, so what the tech picked and what
      // lands in the field are the same words.
      const fullName = (c.company_name as string | null) || person || hit.label
      // The account's terms SET this quote's - visibly, and still overridable below. An
      // account with none leaves the quote's terms as they are: no guessed net30.
      const accountTerms = typeof c.payment_terms === 'string' && c.payment_terms.trim() ? c.payment_terms : null
      setTermsFrom(accountTerms ? { name: fullName || hit.label, terms: accountTerms } : null)
      setForm(f => ({
        ...f,
        customer_id:    c.id ?? hit.id,
        customer_name:  fullName || f.customer_name,
        ...(c.company_name ? { company_name: String(c.company_name) } : {}),
        customer_phone: c.phone ?? hit.phone ?? '',
        customer_email: c.email ?? hit.email ?? '',
        address_line1:  c.address_line1 ?? '',
        address_line2:  c.address_line2 ?? '',
        city:           c.city ?? '',
        state:          c.state ?? '',
        zip:            c.zip ?? '',
        has_corp_address:   !!c.has_corp_address,
        corp_address_line1: c.corp_address_line1 ?? '',
        corp_address_line2: c.corp_address_line2 ?? '',
        corp_city:          c.corp_city ?? '',
        corp_state:         c.corp_state ?? '',
        corp_zip:           c.corp_zip ?? '',
        ...(accountTerms ? { payment_terms: accountTerms } : {}),
      }))
    } catch {
      // Search-hit fields are already applied above; nothing more to do.
    }
  }

  /**
   * The units on a fleet account, loaded when one is linked.
   *
   * ONE unit fills the machine straight away - that is the whole point of linking a
   * customer who has one. SEVERAL are offered as a choice rather than guessed,
   * because picking the wrong reefer puts the wrong serial on a quote the customer
   * approves. NONE leaves the fields alone and says so.
   */
  async function loadFleetUnits(fleetAccountId: string) {
    setFleetUnits([])
    try {
      const res = await fetch(`/api/hd/fleet-units?fleet_account_id=${encodeURIComponent(fleetAccountId)}&limit=50`)
      if (!res.ok) return
      const data = await res.json() as { units?: FleetUnitHit[] }
      const units = data.units ?? []
      if (units.length === 1) {
        applyFleetUnit(units[0])
        setFleetNote(`Linked, and filled the unit from HD Intel Hub.`)
        return
      }
      if (units.length > 1) {
        setFleetUnits(units)
        setFleetNote(`${units.length} units on this account - pick the one this quote is for.`)
      }
      // Zero units: whatever the link already said stands. The unit fields are
      // required below, so an unlinked machine cannot slip through silently.
    } catch { /* the link itself already succeeded; the units are a bonus */ }
  }

  function applyFleetUnit(u: FleetUnitHit) {
    setForm(f => ({
      ...f,
      unit_id:           u.id,
      unit_number:       u.unit_number ?? f.unit_number,
      unit_manufacturer: u.manufacturer ?? f.unit_manufacturer,
      unit_model:        u.model ?? f.unit_model,
      unit_serial:       u.serial_number ?? f.unit_serial,
      unit_year:         u.year != null ? String(u.year) : f.unit_year,
    }))
    const last = lastKnownHours(u as unknown as Record<string, unknown>)
    if (last != null) setUnitLastHours(last)
    setFleetUnits([])
  }

  function clearCustomerLink() {
    setCustomerSearch('')
    setCustomerResults([])
    setFleetUnits([])
    setFleetNote('')
    setForm(f => ({
      ...f,
      customer_id: '', fleet_account_id: '', unit_id: '', address_line1: '', address_line2: '', city: '', state: '', zip: '',
      has_corp_address: false, corp_address_line1: '', corp_address_line2: '', corp_city: '', corp_state: '', corp_zip: '',
    }))
  }

  const billingAddr = addressLine(form.address_line1, form.address_line2, form.city, form.state, form.zip)
  const serviceAddr = addressLine(form.corp_address_line1, form.corp_address_line2, form.corp_city, form.corp_state, form.corp_zip)

  // ── Gemini labor suggestions ───────────────────────────────────────────────
  const isTruckUnit = !!(form.truck_make.trim() || form.truck_model.trim() || form.truck_year.trim() || (form.vin.trim() && !form.unit_manufacturer.trim()))

  async function getLaborSuggestions() {
    if (!form.complaint.trim() && !form.diagnosis.trim()) { setToast('Enter a complaint or diagnosis first.'); return }
    setSuggestLoading(true); setSuggestNote(''); setSuggestions([])
    try {
      const res = await fetch('/api/hd/labor-suggestions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          complaint: form.complaint, diagnosis: form.diagnosis, vin: form.vin,
          unit_manufacturer: form.unit_manufacturer, unit_model: form.unit_model, unit_year: form.unit_year,
          truck_make: form.truck_make, truck_model: form.truck_model, truck_year: form.truck_year,
          is_truck: isTruckUnit,
        }),
      })
      const data = await res.json()
      if (!res.ok) { setToast(data.error ?? 'Suggestions failed'); return }
      const list = (data.suggestions ?? []) as LaborSuggestion[]
      setSuggestions(list)
      setSuggestNote(list.length ? `${list.length} suggestion${list.length === 1 ? '' : 's'} from AI — tap to add` : 'No suggestions returned. Try adding more detail.')
    } catch {
      setToast('Suggestions failed — check your connection.')
    } finally {
      setSuggestLoading(false)
    }
  }

  function addSuggestion(s: LaborSuggestion) {
    const mobile = Math.max(0, s.mobile_hours || 0)
    const book   = Math.max(0, s.book_hours || mobile)
    setLineItems(l => [...l, {
      id: crypto.randomUUID(),
      type: 'labor',
      description: s.description,
      book_hours: book, book_hours_max: book,
      mobile_hours: mobile, mobile_hours_max: mobile,
      requires_refrigeration: false, recharge_added: false,
      part_number: '', quantity: 0, unit_cost: 0,
      amount:     parseFloat((mobile * form.labor_rate).toFixed(2)),
      amount_max: parseFloat((mobile * form.labor_rate).toFixed(2)),
    }])
    // Remove the card once added so the tech sees what's left.
    setSuggestions(prev => prev.filter(x => x !== s))
  }

  // THE RATE BOX PRICES THE LABOR. Every labor line on this form is its hours at the
  // quote's one rate, and changing the rate used to leave the lines already added at the
  // old one - the line read "$145.00/hr" beside an amount figured at 125. Only on the
  // tech's own edit: opening a saved quote re-prices nothing.
  function setLaborRate(rate: number) {
    rateTyped.current = true
    setField('labor_rate', rate)
    setLineItems(l => l.map(i => (i.type === 'labor' ? pricedLabor(i, rate) : i)))
  }

  // Derived totals
  const subtotalLabor = lineItems.filter(i => i.type === 'labor').reduce((s, i) => s + i.amount, 0)
  const subtotalParts = lineItems.filter(i => i.type === 'parts').reduce((s, i) => s + i.amount, 0)
  const diagFee       = form.include_diagnostic ? form.diagnostic_fee : 0
  const diagLaborLines = lineItems.filter(isDiagnosticChargeLine).length
  const doubleDiagnostic = doubleDiagnosticProblem({ includeFee: form.include_diagnostic, fee: form.diagnostic_fee, lines: lineItems, bothConfirmed: bothDiagConfirmed })
  const roadFee       = form.include_road_call  ? form.road_call_fee  : 0
  const callFee       = serviceCallAvailable && form.include_service_call ? form.service_call_fee : 0
  // In the labor bucket unless the shop (or this quote) says it is not taxed.
  const callFeeTaxed  = serviceCallTax === 'none' ? 0 : callFee
  const taxBase       = subtotalLabor + subtotalParts + diagFee + roadFee + callFee

  // Whether parts and labor are taxed: the saved quote's own record when editing, the
  // shop's settings for a new one.
  const recordedPartsFlag = storedTax?.parts ? storedTax.parts.taxed : (taxSettings?.tax_parts ?? true)
  const recordedLaborFlag = storedTax?.labor ? storedTax.labor.taxed : (taxSettings?.tax_labor ?? true)

  // The exemption applied bucket by bucket: an exempt bucket is untaxed; one whose
  // exemption is lifted here goes back to the shop's setting at this quote's rate.
  const exemption = exemptionFromDraft(exDraft)
  const quoteTaxSettings = hdExemptSettings(
    { tax_parts: recordedPartsFlag, tax_labor: recordedLaborFlag, tax_rate_parts: form.tax_rate, tax_rate_labor: form.tax_rate_labor },
    exemption, recordedExemption,
    { tax_parts: taxSettings?.tax_parts ?? true, tax_labor: taxSettings?.tax_labor ?? true, tax_rate_parts: form.tax_rate, tax_rate_labor: form.tax_rate_labor },
  )
  const taxedPartsFlag = quoteTaxSettings.tax_parts
  const taxedLaborFlag = quoteTaxSettings.tax_labor

  // ── Billable extras ──────────────────────────────────────────────────────
  // Supplies is a percentage of the PARTS subtotal only - never labour, and never
  // the diagnostic or road-call fee, both of which are labour. Travel is taxed as
  // labour, mileage is not taxed, supplies is taxed as parts.
  const extrasResult = computeExtras(
    subtotalParts,
    {
      travelHours,
      mileageMiles,
      // A saved quote's recorded extras rates win over current settings - and over
      // the "bills nothing" useExtrasSettings reports before its fetch resolves.
      ...(docExtras ? {
        travelRateOverride:          docExtras.input.travelRateOverride,
        mileageRateOverride:         docExtras.input.mileageRateOverride,
        shopSuppliesPercentOverride: docExtras.input.shopSuppliesPercentOverride,
        shopSuppliesCapOverride:     docExtras.input.shopSuppliesCapOverride,
      } : {}),
    },
    extrasSettings,
    Number(form.labor_rate ?? 0),
  )
  const extras = extrasDelta(extrasResult, null)

  // THE TAX: each bucket's whole base - lines, fees, drive time and supplies summed -
  // taxed once and rounded once. THE DIAGNOSTIC FEE AND THE ROAD CALL FEE ARE LABOR;
  // leaving them on the parts side would have a shop in a state that exempts labor
  // taxing its own call-out. A saved quote carries its stored tax and moves only by
  // the tax on what is changed here.
  const tax = hdDocumentTax(
    hdTaxableBase({
      partsLines: subtotalParts,
      laborLines: subtotalLabor,
      taxedFees:  diagFee + roadFee + callFeeTaxed,
      travel:     extrasResult.travel.amount,
      supplies:   extrasResult.shopSupplies.amount,
    }),
    quoteTaxSettings,
    savedTax,
  )
  const subtotalWithExtras = parseFloat((taxBase + extras.subtotalDelta).toFixed(2))
  const taxWithExtras      = tax.taxAmount
  const totalWithExtras    = parseFloat((subtotalWithExtras + taxWithExtras).toFixed(2))
  // An HD invoice must not display a charge outside its total either.
  const extrasMismatch = extrasAgree(extrasResult, subtotalWithExtras, taxBase)

  // ── Discount (migration 168) ─────────────────────────────────────────────
  // Off the labor and parts LINES only; travel, mileage, supplies and the fees ride in
  // the subtotal and are never discounted. The tax is the merged split above, reduced
  // per bucket on the discounted base - the shared engine, not a copy of it.
  const preDiscountBreakdown = tax.breakdown
  const disc = hdApplyDiscount({
    discount:   discountFromDraft(discountDraft),
    laborLines: parseFloat(subtotalLabor.toFixed(2)),
    partsLines: parseFloat(subtotalParts.toFixed(2)),
    subtotal:   subtotalWithExtras,
    breakdown:  preDiscountBreakdown,
    taxAmount:  taxWithExtras,
    taxRatePct: form.tax_rate,
  })
  const discountApplied = disc.ok ? disc.discount : null
  const discountError   = disc.ok ? null : disc.error
  const taxFinal        = disc.ok ? disc.taxAmount : taxWithExtras
  const totalFinal      = disc.ok ? disc.grandTotal : totalWithExtras
  const breakdownFinal  = disc.ok ? disc.breakdown : preDiscountBreakdown


  function fmt(n: number) { return `${money(n)}` }

  // ── Labor modal: the unit-type filter for its library search ─────────────
  // Filter the labor library by unit type. Reefer is primary when both are present.
  // Items with no category are treated as universal so a tech's own saves never vanish.
  const activeCategories = form.unit_manufacturer.trim()
    ? ['refrigeration', 'electrical', 'mechanical', 'sensors']
    : (form.truck_make.trim() || form.truck_model.trim())
      ? ['engine', 'fuel', 'electrical', 'brakes', 'suspension', 'cooling']
      : null

  // ── Inline editing of existing labor line items ──────────────────────────
  function updateLineDescription(id: string, value: string) {
    setLineItems(l => l.map(i => i.id === id ? { ...i, description: value } : i))
  }

  function updateLineHours(id: string, field: 'book' | 'mobile', raw: string) {
    const n = Math.max(0, parseFloat(raw) || 0)
    setLineItems(l => l.map(i => {
      if (i.id !== id) return i
      if (field === 'book') {
        return { ...i, book_hours: n, book_hours_max: n }
      }
      return {
        ...i,
        mobile_hours: n,
        mobile_hours_max: n,
        amount: parseFloat((n * form.labor_rate).toFixed(2)),
        amount_max: parseFloat((n * form.labor_rate).toFixed(2)),
      }
    }))
  }

  // ── Parts modal ──
  //
  // SEARCHING AND NAMING ARE TWO FIELDS. The lookup (components/parts/DocumentPartLookup)
  // searches the catalog filtered to this quote's unit; the Description box below is
  // only the line's name. Before Nov 6 one Description box was both the search text
  // and the line's name, against the old hd_parts table filtered by make alone.
  function pickPart(p: LookupPick) {
    // The catalog's own description and number, and the shop's last cost when it has
    // one. Every field stays editable; the markup is the quote's.
    setParts(d => ({
      ...d,
      part_number: p.part_number,
      description: p.description,
      ...(p.unit_cost != null ? { unit_cost: p.unit_cost.toFixed(2) } : {}),
    }))
  }

  function addPartsItem() {
    const qty    = parseFloat(parts.quantity)  || 1
    const cost   = parseFloat(parts.unit_cost) || 0
    const markup = parseFloat(parts.markup)    || 0
    // The LINE's description - its own box now, never the search text.
    if (!parts.description.trim()) { setToast('Enter the line description, or pick a part to fill it.'); return }
    const amount = lineAmount(qty, cost, markup)
    const item: LineItem = {
      id: editPartId ?? crypto.randomUUID(),
      type: 'parts',
      description: parts.description.trim(),
      book_hours: 0, book_hours_max: 0,
      mobile_hours: 0, mobile_hours_max: 0,
      requires_refrigeration: false, recharge_added: false,
      part_number: parts.part_number.trim(),
      quantity: qty,
      unit_cost: sellPrice(cost, markup),
      unit_cost_base: cost,
      markup_percent: markup,
      // Parts carry no hours range, so min and max are the same figure.
      amount,
      amount_max: amount,
    }
    // Editing: the line keeps its place and everything on it the form does not set (its
    // comment). Adding: appended.
    if (editPartId) setLineItems(l => l.map(i => (i.id === editPartId ? { ...i, ...item } : i)))
    else setLineItems(l => [...l, item])
    setParts({ part_number: '', description: '', quantity: '1', unit_cost: '0.00', markup: String(partsMarkupDefault) })
    setPartLookup(null)
    setEditPartId(null)
    setPartsModal(false)
  }

  /** Open a part line in the parts form to price or change it. */
  function editPartsItem(item: LineItem) {
    setParts({
      part_number: item.part_number ?? '',
      description: item.description,
      quantity:    String(item.quantity || 1),
      unit_cost:   (item.unit_cost_base ?? 0).toFixed(2),
      markup:      String(item.markup_percent ?? partsMarkupDefault),
    })
    setPartLookup(null)
    setEditPartId(item.id)
    setPartsModal(true)
  }

  function removeItem(id: string) {
    setLineItems(l => l.filter(i => i.id !== id))
  }

  function updateLineDetail(id: string, value: string) {
    setLineItems(l => l.map(i => i.id === id ? { ...i, detail: value } : i))
  }

  // ── Save ──
  // THE QUOTE AS THE FORM HOLDS IT - what a save sends, and what a draft autosaves
  // (lib/hd/quote-draft). The status is the caller's.
  function quoteBody(): Record<string, unknown> {
    return {
      company_name:      form.company_name || null,
      customer_name:     form.customer_name,
      customer_phone:    form.customer_phone || null,
      customer_email:    form.customer_email || null,
      customer_id:       form.customer_id || null,
      fleet_account_id:  form.fleet_account_id || null,
      unit_id:           form.unit_id || null,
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
      unit_number:       form.unit_number.trim() || null,
      unit_manufacturer: form.unit_manufacturer || null,
      unit_model:        form.unit_model || null,
      unit_serial:       form.unit_serial || null,
      unit_year:         form.unit_year || null,
      truck_make:        form.truck_make || null,
      truck_model:       form.truck_model || null,
      truck_year:        form.truck_year || null,
      truck_engine:      form.truck_engine.trim() || null,
      truck_engine_info: form.truck_engine_info.trim() || null,
      vin:               form.vin || null,
      // The readings, as typed: the route parses them and refuses one it cannot read.
      // A new quote sends a key only when there is a reading; an edit always sends
      // both, so clearing one records none.
      ...(editing || form.unit_hours.trim() ? { unit_hours: form.unit_hours.trim() || null } : {}),
      ...(editing || form.vehicle_odometer.trim() ? { vehicle_odometer: form.vehicle_odometer.trim() || null } : {}),
      complaint:         form.complaint || null,
      diagnosis:         form.diagnosis || null,
      // Each line's comment trimmed; an empty one is not stored at all.
      line_items:        lineItems.map(({ detail, ...rest }) => {
        const d = cleanProcedure(detail)
        return d ? { ...rest, detail: d } : rest
      }),
      // Migration 197. The quote's write-up; null clears it.
      work_performed:    cleanProcedure(workPerformed),
      labor_rate:        form.labor_rate,
      subtotal_labor:    parseFloat(subtotalLabor.toFixed(2)),
      subtotal_parts:    parseFloat(subtotalParts.toFixed(2)),
      diagnostic_fee:    parseFloat(diagFee.toFixed(2)),
      road_call_fee:     parseFloat(roadFee.toFixed(2)),
      // Migration 178: the fee and the tax treatment it was priced with. Omitted on a
      // database without 178, where the form offers no fee.
      ...(serviceCallAvailable ? serviceCallColumns(callFee, serviceCallTax) : {}),
      tax_rate:          form.tax_rate,
      // What was actually taxed, so the customer copy can say so and no later
      // reader has to guess the split back out of a blended subtotal.
      // One bucket per category with the drive time and supplies already in its
      // base, so the stored breakdown sums to the stored tax_amount.
      //
      // AFTER THE DISCOUNT, when there is one: the record below holds the split and
      // the tax as they stood before it.
      tax_breakdown:     breakdownFinal,
      // With the extras in. taxWithExtras / totalWithExtras include travel and
      // supplies tax; mileage adds to the subtotal and attracts none.
      tax_amount:        taxFinal,
      total:             totalFinal,
      // NULL clears it. The route refuses a record whose parts do not add up.
      discount:          discountApplied,
      // Migration 198. Always sent - null included - because the tax above was figured
      // under it; the route never adds the account's default to a figured tax.
      tax_exemption:     exemption,
      // Computed, stored with the rate in force so a reopen cannot re-price them.
      ...extrasColumns(extrasResult),
      notes:             form.notes || null,
      valid_until:       form.valid_until || null,
      // Trimmed to null rather than saved as '': a blank PO must read as absent,
      // because the invoice prints a PO row only when there is one.
      customer_po_number: form.customer_po_number.trim() || null,
      tech_name:         form.tech_name.trim() || null,
    }
  }

  // THE AUTOSAVE. Only a new quote or a restored draft; only once there is a customer.
  const draftKey = savedQuote ? '' : JSON.stringify(quoteBody())
  useEffect(() => {
    // A restored draft is already saved as it stands; nothing to write until it changes.
    if (draftFirstRun.current) { draftFirstRun.current = false; return }
    if (savedQuote || draftFinished.current || !form.customer_name.trim()) return
    const timer = setTimeout(async () => {
      if (draftBusy.current || draftFinished.current) return
      draftBusy.current = true
      try {
        const res = await fetch(draftId ? `/api/hd/quotes/drafts/${draftId}` : '/api/hd/quotes/drafts', {
          method: draftId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: draftKey,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) { setDraftNote(`Draft not saved: ${json.error ?? res.status}`); return }
        if (!draftId && json.draft?.id) {
          setDraftId(String(json.draft.id))
          // The address bar carries the draft, so a reload or Back returns to it.
          window.history.replaceState(null, '', `/hd/quotes/new?draft=${json.draft.id}`)
        }
        setDraftNote(`Draft saved ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} - no number until you save the quote.`)
      } catch {
        setDraftNote('Draft not saved - check your connection.')
      } finally {
        draftBusy.current = false
      }
    }, 1200)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])

  async function discardDraft() {
    if (!draftId) return
    if (!confirm('Discard this draft? What was entered on it is deleted.')) return
    draftFinished.current = true
    await fetch(`/api/hd/quotes/drafts/${draftId}`, { method: 'DELETE' }).catch(() => null)
    router.push('/hd/quotes')
    router.refresh()
  }

  async function save(status: 'draft' | 'sent') {
    if (!form.customer_name.trim()) { setToast('Customer name is required.'); return }

    // ===========================================================================
    // THE MACHINE HAS TO BE IDENTIFIED.
    // ===========================================================================
    //
    // Manufacturer and model were both optional, so a reefer quote could be saved,
    // sent, approved and converted without ever saying what the job was on. That
    // work order reaches a tech with no machine named on it and reaches an invoice
    // the customer cannot match to a unit in their yard.
    //
    // A TRUCK job is identified by its truck fields instead, so this asks for one or
    // the other rather than insisting on a reefer that is not there. isTruckUnit is
    // the same test the labor suggestions already use.
    if (!isTruckUnit && !(form.unit_manufacturer.trim() && form.unit_model.trim())) {
      setToast('Unit manufacturer and model are required - or fill in the truck details if this is a truck job.')
      return
    }

    // Refuse rather than bill a figure that does not add up. Loud on purpose.
    if (extrasMismatch) { setToast('Cannot save: ' + extrasMismatch); return }
    if (discountError) { setToast('Cannot save: ' + discountError); return }
    if (exemptionDraftError(exDraft)) { setToast('Cannot save: ' + exemptionDraftError(exDraft)); return }
    // One diagnostic charge unless the tech ticked "Bill both" (lib/hd/diagnostic-charge).
    if (doubleDiagnostic) { setToast('Cannot save: ' + doubleDiagnostic); return }

    // "Send Quote" SENDS. It used to save the row as 'sent' and deliver nothing, so a
    // quote read "sent" that no customer ever received. Now the quote is saved as a
    // draft and handed to the send route, which marks it sent only after the email or
    // text is confirmed (lib/hd/deliver-document). An already-sent quote's "Save
    // Changes" is not a send and keeps its status, as before.
    const sendAfterSave = status === 'sent' && editingStatus !== 'sent'
    if (sendAfterSave && !hasDeliveryTarget(form.customer_phone, form.customer_email)) {
      setToast('Add the customer\'s email or mobile number to send this quote - or Save as Draft.')
      return
    }
    const saveStatus: 'draft' | 'sent' = sendAfterSave ? 'draft' : status

    // After the save: deliver, and say plainly when nothing arrived. The quote stays a
    // draft and the send dialog opens so the link can still be copied by hand.
    async function deliverOrExplain(id: string, number: string | null) {
      const result = await deliverHDDocument('quote', id, {
        phone: form.customer_phone, email: form.customer_email,
      })
      if (!result.delivered.length) {
        window.alert(
          `Quote ${number ?? ''} was saved as a DRAFT and was NOT sent.\n\n` +
          result.errors.join('\n') +
          '\n\nThe send window will open so you can try again or copy the link.',
        )
        router.push(`/hd/quotes/${id}?resend=1`)
        return false
      }
      if (result.errors.length) {
        window.alert(`Quote ${number ?? ''} was sent by ${result.delivered.join(' and ')}.\n\nBut:\n${result.errors.join('\n')}`)
      }
      return true
    }

    setSaving(true)
    try {
      const body = { ...quoteBody(), status: saveStatus }
      if (savedQuote) {
        // PUT, not POST: the same quote, same number, same customer link. A SENT quote
        // stays sent - its token is never rotated (see the route) - and the tech is
        // offered the re-send rather than having it happen behind their back.
        const keepStatus = editingStatus === 'sent' ? 'sent' : saveStatus
        const res  = await fetch(`/api/hd/quotes/${quoteId}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, status: keepStatus }),
        })
        const data = await res.json()
        if (!res.ok || !data.quote?.id) { setToast(data.error ?? 'Save failed'); return }
        // A customer or unit that could not be linked in Intel Hub (lib/hd/document-links), said.
        if (data.unit_link_notice) window.alert(String(data.unit_link_notice))
        if (sendAfterSave) {
          if (await deliverOrExplain(String(quoteId), (data.quote.quote_number as string | null) ?? null)) {
            router.push(`/hd/quotes/${quoteId}`)
          }
          return
        }
        const resend = keepStatus === 'sent' && editingStatus === 'sent' && window.confirm(
          'Saved. The customer already has a link to this quote, and it now shows the changes.\n\n' +
          'Send it to them again so they know it changed?',
        )
        router.push(`/hd/quotes/${quoteId}${resend ? '?resend=1' : ''}`)
        return
      }
      // No autosave may land after this: the draft is becoming the quote.
      draftFinished.current = true
      // With draft_id the draft itself becomes the quote and gets its number.
      const res  = await fetch('/api/hd/quotes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...(draftId ? { draft_id: draftId } : {}) }) })
      const data = await res.json()
      if (!res.ok) draftFinished.current = false
      // Typed jobs' answers onto the new quote as snapshots (safety on the work order).
      // Only for lines still on the quote; a failed save never blocks the quote.
      if (data.quote?.id && typedSnapshots.current.length) {
        const onQuote = new Set(lineItems.map(l => l.id))
        const snaps = typedSnapshots.current.filter(s => onQuote.has(s.form_line_id))
        typedSnapshots.current = []
        for (const s of snaps) {
          try {
            const r = await fetch('/api/hd/diagnostic-snapshots', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ quote_id: data.quote.id, tool: s.tool, analysis: s.analysis, manufacturer: s.manufacturer, model: s.model, symptom: s.symptom }),
            })
            if (!r.ok) console.error('[QuoteForm] typed-job snapshot not saved:', r.status)
          } catch (e) { console.error('[QuoteForm] typed-job snapshot not saved:', e) }
        }
      }
      // A customer or unit that could not be linked in Intel Hub (lib/hd/document-links), said.
      if (data.quote?.id && data.unit_link_notice) window.alert(String(data.unit_link_notice))
      if (data.quote?.id && sendAfterSave) {
        if (await deliverOrExplain(String(data.quote.id), (data.quote.quote_number as string | null) ?? null)) {
          router.push(`/hd/quotes/${data.quote.id}`)
        }
        return
      }
      if (data.quote?.id) {
        if (data.customer_id) {
          // Green confirmation that the customer was logged; auto-dismiss at 3s.
          setCustomerToast(true)
          setTimeout(() => setCustomerToast(false), 3000)
          setTimeout(() => router.push(`/hd/quotes/${data.quote.id}`), 1200)
        } else {
          router.push(`/hd/quotes/${data.quote.id}`)
        }
      } else {
        setToast(data.error ?? 'Save failed')
      }
    } finally {
      setSaving(false)
    }
  }

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    // paper-surface: a white document in BOTH themes, so shared inputs inside it take
    // the paper colours, not the app theme's (globals.css).
    <div className="paper-surface" style={{ background: BG, color: TEXT, minHeight: '100dvh', padding: '24px 20px' }}>
      <div style={{ maxWidth: 860, margin: '0 auto' }}>

        {/* Page header */}
        <div className="flex items-center gap-3 mb-6">
          <Link href={savedQuote ? `/hd/quotes/${quoteId}` : '/hd/quotes'} style={{ color: MUTED, fontSize: 13 }}>
            {savedQuote ? '← Quote' : '← Quotes'}
          </Link>
          <span style={{ color: 'var(--paper-muted)' }}>/</span>
          <span className="font-condensed font-bold text-2xl" style={{ color: TEXT }}>
            {savedQuote ? `EDIT QUOTE ${String(initial.quote_number ?? '')}` : 'NEW QUOTE'}
          </span>
          {draftId && (
            <span data-testid="hd-quote-draft-badge" className="text-[10px] font-bold px-2 py-0.5 rounded" style={{ background: '#F3F4F6', color: '#374151', border: `1px solid ${BORDER}` }}>
              DRAFT
            </span>
          )}
          {draftNote && <span data-testid="hd-quote-draft-note" className="text-xs" style={{ color: MUTED }}>{draftNote}</span>}
        </div>
        {draftMissing && (
          <p data-testid="hd-quote-draft-missing" className="text-sm mb-4" style={{ color: '#B45309' }}>
            That draft is gone - it was saved as a quote or discarded. This is a new, empty form.
          </p>
        )}
        {editingStatus === 'sent' && savedQuote && (
          <p className="text-sm mb-4" style={{ color: '#B45309' }}>
            This quote has been sent. Saving keeps the same customer link, which will show the changes.
          </p>
        )}

        {/* ─ Section 1: Customer & Unit ─ */}
        <div style={cardStyle}>
          <SectionTitle>Customer &amp; Unit Info</SectionTitle>

          {/* Link an Intel Hub customer — auto-fills contact, address, and payment terms */}
          <div className="mb-4" style={{ position: 'relative' }}>
            <Field label="Link Intel Hub Customer (optional)">
              <div style={{ position: 'relative' }}>
                <input
                  style={inp}
                  value={customerSearch}
                  onChange={e => { setCustomerSearch(e.target.value); if (form.customer_id) setField('customer_id', '') }}
                  onFocus={() => { if (customerResults.length) setShowCustomerResults(true) }}
                  placeholder="Search customers and fleet accounts by name, company, or phone"
                />
                {form.customer_id && (
                  <button
                    type="button"
                    onClick={clearCustomerLink}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-xs font-semibold px-2 py-1 rounded"
                    style={{ background: '#F3F4F6', color: MUTED }}
                  >
                    Unlink
                  </button>
                )}
              </div>
            </Field>
            {showCustomerResults && customerResults.length > 0 && !form.customer_id && (
              <div style={{ position: 'absolute', zIndex: 20, left: 0, right: 0, marginTop: 4, background: CARD, border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden', maxHeight: 240, overflowY: 'auto', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
                {customerResults.map(hit => (
                  <button
                    key={hit.id}
                    type="button"
                    onMouseDown={e => { e.preventDefault(); pickCustomer(hit) }}
                    className="w-full text-left px-4 py-2.5 hover:bg-gray-50"
                    style={{ borderBottom: `1px solid #F9FAFB` }}
                  >
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium" style={{ color: TEXT }}>{hit.label}</p>
                      {/* WHICH Intel Hub this came from. Two customers can have the
                          same name in the two tables, and a tech choosing between
                          them needs to know which record he is attaching. */}
                      <span
                        className="text-xs px-1.5 py-0.5 rounded font-semibold"
                        style={hit.source === 'fleet'
                          ? { background: '#FFF7ED', color: 'var(--paper-text)' }
                          : { background: '#EBF5FF', color: BLUE }}
                      >
                        {hit.source === 'fleet' ? 'Fleet' : 'Customer'}
                      </span>
                    </div>
                    <p className="text-xs" style={{ color: MUTED }}>{hit.sublabel || '—'}</p>
                  </button>
                ))}
              </div>
            )}

            {pickerFailure && customerSearch.trim().length >= 2 && (
              <p className="text-xs mt-2" style={{ color: '#B45309' }}>{pickerFailure}</p>
            )}

            {fleetNote && (
              <p className="text-xs mt-2" style={{ color: MUTED }}>{fleetNote}</p>
            )}

            {/* More than one unit on the account. Offered, never guessed - the wrong
                serial on an approved quote is the wrong machine on the invoice. */}
            {fleetUnits.length > 1 && (
              <div className="mt-2" style={{ border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden' }}>
                {fleetUnits.map(u => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => applyFleetUnit(u)}
                    className="w-full text-left px-4 py-2.5 hover:bg-gray-50"
                    style={{ borderBottom: `1px solid #F9FAFB`, background: CARD }}
                  >
                    <p className="text-sm font-medium" style={{ color: TEXT }}>
                      {[u.unit_number, u.manufacturer, u.model].filter(Boolean).join(' / ') || '(unnamed unit)'}
                    </p>
                    {u.serial_number && (
                      <p className="text-xs" style={{ color: MUTED }}>Serial {u.serial_number}</p>
                    )}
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
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
            <div className="sm:col-span-1">
              <Field label="Customer Name *">
                <input style={inp} value={form.customer_name} onChange={e => setField('customer_name', e.target.value)} placeholder="Fleet name or customer" />
              </Field>
            </div>
            <Field label="Phone">
              <input style={inp} value={form.customer_phone} onChange={e => setField('customer_phone', e.target.value)} placeholder="(555) 000-0000" />
            </Field>
            <Field label="Email">
              <input style={inp} value={form.customer_email} onChange={e => setField('customer_email', e.target.value)} placeholder="customer@email.com" type="email" />
            </Field>
          </div>

          {/* Billing address. Auto-filled when an Intel Hub customer is linked, but the
              fields are always editable — the address on file is often not where this
              quote needs to go, and the single-line parser above is deliberately
              conservative about what it fills in. */}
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

          {/* Auto-filled address + terms from the linked Intel Hub customer */}
          {(billingAddr || form.customer_id) && (
            <div className="mb-6 p-3 rounded-lg text-sm" style={{ background: '#F9FAFB', border: `1px solid ${BORDER}` }}>
              {billingAddr && (
                <p style={{ color: TEXT }}>
                  {form.has_corp_address && <span style={{ color: MUTED }}>Billing: </span>}📍 {billingAddr}
                </p>
              )}
              {form.has_corp_address && serviceAddr && (
                <p className="mt-1" style={{ color: TEXT }}>
                  <span style={{ color: MUTED }}>Service: </span>🏢 {serviceAddr}
                </p>
              )}
              <p className="mt-1 text-xs" style={{ color: MUTED }}>
                Payment Terms: <strong style={{ color: TEXT }}>{form.payment_terms ? termsDisplay(form.payment_terms) : 'none set'}</strong>
                {termsFrom && termsFrom.terms === form.payment_terms && ' (from this account - set on the quote below)'}
                {!billingAddr && ' · no address on file for this customer'}
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
            {/* REQUIRED unless this is a truck job - a reefer quote with no machine
                named reaches a tech with nothing to work on and a customer with
                nothing to match it to. The serial is NOT required: it is often not in
                hand on the phone, and the work order carries a flag for that instead
                of the quote refusing to save. */}
            {/* The fleet's own number for the trailer. A tech in a yard reads this off
                the side of the box, not the serial off the data plate. */}
            <Field label="Unit Number">
              <input style={inp} value={form.unit_number} onChange={e => setField('unit_number', e.target.value)} placeholder="e.g. 53169" />
            </Field>
            <Field label={isTruckUnit ? 'Manufacturer' : 'Manufacturer *'}>
              <select style={inp} value={form.unit_manufacturer} onChange={e => setField('unit_manufacturer', e.target.value)}>
                <option value="">Select...</option>
                <option>Thermo King</option>
                <option>Carrier Transicold</option>
              </select>
            </Field>
            <Field label={isTruckUnit ? 'Unit Model' : 'Unit Model *'}>
              <input style={inp} value={form.unit_model} onChange={e => setField('unit_model', e.target.value)} placeholder="e.g. S-600" />
            </Field>
            <Field label="Serial Number">
              <input style={inp} value={form.unit_serial} onChange={e => setForm(f => ({ ...f, unit_serial: e.target.value, unit_id: '' }))} placeholder="10-digit serial" />
            </Field>
            <Field label="Unit Year">
              <input style={inp} value={form.unit_year} onChange={e => setField('unit_year', e.target.value)} placeholder="e.g. 2018" />
            </Field>
            {/* The reefer unit's hour meter at this service. Optional; carries to the work
                order and the invoice and prints on the customer copy. The work order's own
                box (ReadingBox): never pre-filled, the state said in words, the unit's last
                reading underneath as "(not this job's)" with Use it. */}
            <Field label="Unit Hours">
              <ReadingBox value={form.unit_hours} onChange={v => setField('unit_hours', v)} saved={savedUnitHours}
                lastKnown={unitLastHours} testId="quote-unit-hours" document="quote" />
            </Field>
            {/* A typed unit is saved to this customer's units in Intel Hub when the quote
                saves (lib/hd/document-links) - found first by number or serial, created only
                with a unit number, manufacturer and model. Said here so the tech knows. */}
            {!form.unit_id && !!form.unit_number.trim() && (
              <p className="col-span-2 sm:col-span-4 text-xs" data-testid="quote-unit-saved-note" style={{ color: MUTED }}>
                Saved to this customer&apos;s units when you save.
              </p>
            )}
            {/* Said at the point of entry, not only after conversion. The work order
                carries the same flag, so this is a heads-up rather than the record. */}
            {!isTruckUnit && !form.unit_serial.trim() && (
              <p className="col-span-2 sm:col-span-4 text-xs" style={{ color: '#B45309' }}>
                No serial number. This will save, and the work order will be flagged
                &quot;unit not identified&quot; so it is not forgotten.
              </p>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <Field label="Truck Make">
              <input style={inp} value={form.truck_make} onChange={e => setField('truck_make', e.target.value)} placeholder="e.g. Freightliner" />
            </Field>
            <Field label="Truck Model">
              <input style={inp} value={form.truck_model} onChange={e => setField('truck_model', e.target.value)} placeholder="e.g. Cascadia" />
            </Field>
            <Field label="Truck Year">
              <input style={inp} value={form.truck_year} onChange={e => setField('truck_year', e.target.value)} placeholder="e.g. 2020" />
            </Field>
            {/* The decoded engine (lib/vehicle-detail) - editable; carried to the work order
                and the invoice. The decode's engine info says when it deactivates cylinders. */}
            <Field label="Engine">
              <input style={inp} value={form.truck_engine} onChange={e => setField('truck_engine', e.target.value)} placeholder="e.g. 14.8L 6-cyl Diesel" data-testid="quote-engine" />
              {hasCylinderDeactivation(form.truck_engine_info) && <p className="text-xs mt-1" style={{ color: '#B45309' }} data-testid="quote-afm">Cylinder deactivation (AFM/DOD)</p>}
            </Field>
            {/* The truck's (chassis) VIN - a reefer has none. Decode fills the truck
                year / make / model above, which stay editable. */}
            <Field label="VIN">
              <VinDecodeField value={form.vin} onChange={v => setField('vin', v)} testId="quote-vin"
                inputStyle={inp} buttonStyle={{ background: ORANGE, color: '#fff', borderRadius: 8, padding: '0 14px', fontSize: 13, fontWeight: 600 }}
                onDecoded={d => { if (d.year) setField('truck_year', d.year); if (d.make) setField('truck_make', d.make); if (d.model) setField('truck_model', d.model); setField('truck_engine', d.engine ?? ''); setField('truck_engine_info', d.engine_info ?? '') }} />
            </Field>
            {/* The truck or trailer's odometer at this service - the warranty record.
                Optional; carries to the work order and the invoice. */}
            <Field label="Odometer (miles)">
              <input style={inp} value={form.vehicle_odometer} onChange={e => setField('vehicle_odometer', e.target.value)} placeholder="Truck / trailer miles (optional)" inputMode="numeric" data-testid="quote-odometer" />
            </Field>
          </div>
        </div>

        {/* ─ Section 2: Complaint & Diagnosis ─ */}
        <div style={cardStyle}>
          <SectionTitle>Complaint &amp; Diagnosis</SectionTitle>
          <div className="grid grid-cols-1 gap-4">
            <Field label="Complaint">
              <textarea
                style={{ ...inp, minHeight: 80, resize: 'vertical' }}
                value={form.complaint}
                onChange={e => setField('complaint', e.target.value)}
                placeholder="What is the customer reporting?"
              />
            </Field>
            <Field label="Diagnosis">
              <textarea
                style={{ ...inp, minHeight: 100, resize: 'vertical' }}
                value={form.diagnosis}
                onChange={e => setField('diagnosis', e.target.value)}
                placeholder="Technician diagnosis and findings..."
              />
            </Field>
            <div>
              <button
                onClick={pullFromQW}
                className="flex items-center gap-2 text-sm font-semibold px-4 py-2 rounded-lg"
                style={{ background: qwAvailable ? '#EBF5FF' : '#F3F4F6', color: qwAvailable ? BLUE : MUTED, border: `1px solid ${qwAvailable ? '#BFDBFE' : BORDER}`, minHeight: 44 }}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
                </svg>
                Pull from QuickWrench
              </button>
              {qwPulledNote ? (
                <p className="text-xs mt-1.5 font-medium" style={{ color: BLUE }}>{qwPulledNote}</p>
              ) : (
                <p className="text-xs mt-1.5" style={{ color: MUTED }}>
                  {qwAvailable ? 'Recent QuickWrench result available (within 24 hrs).' : 'No recent QuickWrench results — run a diagnosis first.'}
                </p>
              )}
            </div>
          </div>

          {/* ─ Gemini labor suggestions ─ */}
          {(form.complaint.trim() || form.diagnosis.trim()) && (
            <div className="mt-4 pt-4" style={{ borderTop: `1px solid ${BORDER}` }}>
              <button
                onClick={getLaborSuggestions}
                disabled={suggestLoading}
                className="flex items-center gap-2 text-sm font-semibold px-4 py-2 rounded-lg text-on-fill disabled:opacity-60"
                style={{ background: BLUE, minHeight: 44 }}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8" />
                </svg>
                {suggestLoading ? 'Thinking…' : 'Get Labor Suggestions'}
              </button>
              {suggestNote && <p className="text-xs mt-2" style={{ color: MUTED }}>{suggestNote}</p>}

              {suggestions.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                  {suggestions.map((s, i) => (
                    <div key={`${s.description}-${i}`} className="p-3 rounded-lg flex flex-col gap-2" style={{ background: '#F9FAFB', border: `1px solid ${BORDER}` }}>
                      <div>
                        <p className="text-sm font-semibold" style={{ color: TEXT }}>{s.description}</p>
                        <p className="text-xs mt-0.5" style={{ color: MUTED }}>
                          {s.mobile_hours} hrs mobile &nbsp;•&nbsp; {fmt(s.mobile_hours * form.labor_rate)}
                          {s.category && <span className="ml-1" style={{ color: 'var(--paper-muted)' }}>· {s.category}</span>}
                        </p>
                      </div>
                      <button
                        onClick={() => addSuggestion(s)}
                        className="self-start text-xs font-semibold px-3 py-1.5 rounded-lg text-on-accent"
                        style={{ background: ORANGE }}
                      >
                        + Add to Quote
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* ─ Section 3: Labor Rate Settings ─ */}
        <div style={cardStyle}>
          <SectionTitle>Labor Rate Settings</SectionTitle>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Field label="Labor Rate / Hour">
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                <input
                  style={{ ...inp, paddingLeft: 24 }}
                  type="number"
                  min={0}
                  value={form.labor_rate === 0 && !rateTyped.current ? '' : form.labor_rate}
                  placeholder={!editing && feeSettings.loaded && feeSettings.laborRate == null ? 'Set rate' : undefined}
                  onChange={e => setLaborRate(parseFloat(e.target.value) || 0)}
                />
              </div>
              {/* No rate to start from: said plainly, never a made-up number. */}
              {!editing && feeSettings.loaded && feeSettings.laborRate == null && !rateTyped.current && (
                <p className="text-xs mt-1" style={{ color: '#92400E' }}>{NO_HD_LABOR_RATE}</p>
              )}
            </Field>
            <div>
              <label className="flex items-center gap-2 mb-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.include_diagnostic}
                  onChange={e => setField('include_diagnostic', e.target.checked)}
                  className="w-4 h-4 rounded"
                  style={{ accentColor: ORANGE }}
                />
                <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>Include Diagnostic Fee</span>
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                {/* Blank rather than a 0 the tech did not type, leading zeros
                    stripped as they type. See FeeInput. */}
                <FeeInput
                  style={{ ...inp, paddingLeft: 24, opacity: form.include_diagnostic ? 1 : 0.4 }}
                  value={form.diagnostic_fee}
                  disabled={!form.include_diagnostic}
                  onChange={n => setField('diagnostic_fee', n)}
                />
              </div>
              {/* The fee AND a diagnostic labor line: never by accident. Saving is off until
                  one goes, or the tech ticks this box saying both are meant. */}
              {form.include_diagnostic && form.diagnostic_fee > 0 && diagLaborLines > 0 && (
                <div role="alert" data-testid="quote-double-diagnostic" className="mt-2 rounded-lg px-3 py-2 text-xs" style={{ background: '#FFFBEB', border: '1px solid #FCD34D', color: '#92400E' }}>
                  <p className="font-semibold">{`Diagnostic charged twice: this fee and ${diagLaborLines === 1 ? 'a labor line' : `${diagLaborLines} labor lines`} named as a diagnostic charge.`}</p>
                  <label className="flex items-center gap-2 mt-1 cursor-pointer">
                    <input type="checkbox" checked={bothDiagConfirmed} onChange={e => setBothDiagConfirmed(e.target.checked)} className="w-4 h-4 rounded" style={{ accentColor: ORANGE }} />
                    <span>Bill both - I mean to charge the diagnosis twice</span>
                  </label>
                </div>
              )}
              {/* Only while the shop has no configured fee. Once HD Settings holds one
                  the box ticks itself at that value and this note is wrong, so it goes.
                  feesAvailable is false when migration 156 has not been applied, and
                  pointing at a Settings field that cannot save would be worse than
                  saying nothing. */}
              {feeSettings.loaded && feeSettings.diagnosticFee == null && (
                <p className="text-xs mt-1" style={{ color: MUTED }}>
                  {feeSettings.feesAvailable
                    ? 'No diagnostic fee set — add one in HD Settings to have it default on.'
                    : 'No diagnostic fee set.'}
                </p>
              )}
            </div>
            <div>
              <label className="flex items-center gap-2 mb-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.include_road_call}
                  onChange={e => setField('include_road_call', e.target.checked)}
                  className="w-4 h-4 rounded"
                  style={{ accentColor: ORANGE }}
                />
                <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>Include Road Call Fee</span>
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                {/* A number-typed input left "035.00" on screen after 35 was typed
                    over the 0. See FeeInput. */}
                <FeeInput
                  style={{ ...inp, paddingLeft: 24, opacity: form.include_road_call ? 1 : 0.4 }}
                  value={form.road_call_fee}
                  disabled={!form.include_road_call}
                  onChange={n => setField('road_call_fee', n)}
                />
              </div>
            </div>
            {serviceCallAvailable && (
              <div>
                <label className="flex items-center gap-2 mb-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.include_service_call}
                    onChange={e => setField('include_service_call', e.target.checked)}
                    className="w-4 h-4 rounded"
                    style={{ accentColor: ORANGE }}
                    data-testid="quote-include-service-call"
                  />
                  <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: MUTED }}>Include Service Call Fee</span>
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm" style={{ color: MUTED }}>$</span>
                  <FeeInput
                    style={{ ...inp, paddingLeft: 24, opacity: form.include_service_call ? 1 : 0.4 }}
                    value={form.service_call_fee}
                    disabled={!form.include_service_call}
                    onChange={n => setField('service_call_fee', n)}
                  />
                </div>
                <p className="text-xs mt-1" style={{ color: MUTED }}>{serviceCallTax === 'none' ? 'Not taxed.' : 'Taxed as labor.'}</p>
              </div>
            )}
          </div>
        </div>

        {/* ─ Section 4: Line Items ─ */}
        <div style={cardStyle}>
          <SectionTitle>Line Items</SectionTitle>

          <div className="flex gap-3 mb-4">
            <button
              onClick={() => setLaborModal(true)}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold text-on-accent"
              style={{ background: ORANGE, minHeight: 44 }}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              Add Labor
            </button>
            <button
              onClick={() => setPartsModal(true)}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold"
              style={{ background: '#EBF5FF', color: BLUE, border: `1px solid #BFDBFE`, minHeight: 44 }}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              Add Parts
            </button>
          </div>

          {/* Line items table */}
          {lineItems.length > 0 ? (
            <div style={{ border: `1px solid ${BORDER}`, borderRadius: 8, overflow: 'hidden' }}>
              <div
                className="grid grid-cols-[1fr_110px_80px_90px_28px] md:grid-cols-[1fr_90px_110px_80px_90px_28px] text-xs font-semibold uppercase tracking-wide px-4 py-2.5"
                style={{ gap: 8, background: '#F9FAFB', color: MUTED, borderBottom: `1px solid ${BORDER}` }}
              >
                <span>Description</span>
                <span className="text-right hidden md:block">Book</span>
                <span className="text-right">Mobile</span>
                <span className="text-right">Rate</span>
                <span className="text-right">Amount</span>
                <span />
              </div>
              {lineItems.map(item => (
                <div key={item.id} data-testid="hd-quote-line" style={{ borderBottom: '1px solid #F3F4F6' }}>
                <div
                  className="grid grid-cols-[1fr_110px_80px_90px_28px] md:grid-cols-[1fr_90px_110px_80px_90px_28px] items-center px-4 py-3 gap-2"
                  style={{ borderBottom: `1px solid #F9FAFB` }}
                >
                  {item.type === 'labor' ? (
                    <>
                      {/* Editable description */}
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs px-1.5 py-0.5 rounded font-semibold shrink-0" style={{ background: '#FFF7ED', color: 'var(--paper-text)' }}>LAB</span>
                          <input
                            value={item.description}
                            onChange={e => updateLineDescription(item.id, e.target.value)}
                            style={{ ...lineInp }}
                            aria-label="Labor description"
                          />
                        </div>
                        {item.recharge_added && (
                          <span className="block text-xs mt-0.5 ml-7" style={{ color: '#9A3412' }}>+ refrigeration recovery &amp; recharge</span>
                        )}
                        {/* The AI's stated range behind these hours: ESTIMATED, and where the
                            number came from (lib/labor-estimate). Shop-only - the customer's
                            copy is an allowlist that never carries labor_estimate. */}
                        {item.labor_estimate && (
                          <span data-testid="hd-quote-labor-estimate" className="block text-xs mt-0.5 ml-7 uppercase tracking-wide" style={{ color: '#9A3412' }}>
                            {estimateLabel(item.labor_estimate)}
                          </span>
                        )}
                      </div>
                      {/* Editable book hours */}
                      <input
                        type="number" min={0} step={0.1}
                        value={item.book_hours}
                        onChange={e => updateLineHours(item.id, 'book', e.target.value)}
                        className="hidden md:block"
                        style={{ ...lineInp, textAlign: 'right' }}
                        aria-label="Book hours"
                      />
                      {/* Editable mobile hours */}
                      <input
                        type="number" min={0} step={0.1}
                        value={item.mobile_hours}
                        onChange={e => updateLineHours(item.id, 'mobile', e.target.value)}
                        style={{ ...lineInp, textAlign: 'right' }}
                        aria-label="Mobile hours"
                      />
                      <span className="text-xs text-right" style={{ color: MUTED }}>{`${fmt(form.labor_rate)}/hr`}</span>
                      <span className="text-sm font-semibold text-right" style={{ color: TEXT }}>{fmt(item.amount)}</span>
                    </>
                  ) : (
                    <>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs px-1.5 py-0.5 rounded font-semibold shrink-0" style={{ background: '#EBF5FF', color: BLUE }}>PRT</span>
                          <span className="text-sm" style={{ color: TEXT }}>{item.description}</span>
                          <button type="button" onClick={() => editPartsItem(item)} data-testid="hd-quote-part-edit"
                            className="text-xs underline shrink-0" style={{ color: BLUE }}>
                            {item.amount === 0 && !item.unit_cost_base ? 'Price' : 'Edit'}
                          </button>
                        </div>
                        {item.part_number && (
                          <span className="block text-xs font-mono mt-0.5 ml-7" style={{ color: MUTED }}>{item.part_number}</span>
                        )}
                        {/* The Mobile column shows the sell price; the cost behind it is
                            spelled out here so the tech can check the line before saving. */}
                        {item.markup_percent ? (
                          <span className="block text-xs mt-0.5 ml-7" style={{ color: MUTED }}>
                            cost {fmt(item.unit_cost_base ?? 0)} + {item.markup_percent}% markup
                          </span>
                        ) : null}
                      </div>
                      <span className="text-xs text-right hidden md:block" style={{ color: MUTED }}>{`${item.quantity}×`}</span>
                      <span className="text-xs text-right" style={{ color: MUTED }}>{fmt(item.unit_cost)}</span>
                      <span className="text-xs text-right" style={{ color: MUTED }} />
                      <span className="text-sm font-semibold text-right" style={{ color: TEXT }}>{fmt(item.amount)}</span>
                    </>
                  )}
                  <button onClick={() => removeItem(item.id)} style={{ color: 'var(--paper-muted)', lineHeight: 1 }}>
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
                {/* The line's comment / procedure (migration 197), with its QuickWrench box. */}
                <div className="px-4 pb-3">
                  <ProcedureComment
                    tone="paper" testId="hd-quote-line-comment"
                    value={item.detail ?? ''} onChange={v => updateLineDetail(item.id, v)}
                    fix={lineFix?.fix ?? null} fixSource={lineFix?.source ?? null}
                  />
                </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center py-8" style={{ border: `2px dashed ${BORDER}`, borderRadius: 8 }}>
              <p className="text-sm" style={{ color: MUTED }}>No line items yet — add labor or parts above</p>
            </div>
          )}

          {/* The quote's write-up (migration 197). Carried to job 1 of the work order and
              to the invoice; printed only on an invoice with Print procedures on. */}
          <WorkPerformedBox
            tone="paper" label="Work performed / procedure" testId="hd-quote-work-performed"
            value={workPerformed} onChange={setWorkPerformed}
          />

          {/* Running totals */}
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
              {/* ===================================================================
                  ONE TAX BLOCK. TWO RATES, EACH PRINTED ONCE.
                  ===================================================================
                  THIS PRINTED TAX TWICE, in two different formats:

                      Parts Tax %  $0.30 / Labor Tax %  $9.69 / Tax  $9.99
                      Tax on parts (7.75%)  $0.30 / Tax on labor (7.75%)  $9.69

                  The two-rate editor was added ALONGSIDE the existing taxDisplayRows
                  summary instead of replacing it, so every figure appeared twice. And
                  the labels said "Parts Tax %" above a column of dollars.

                  Now one block, worded the way the customer-facing page words it -
                  "Tax on parts", "Labor - not taxable" - with the percentage appearing
                  exactly once, as the field that sets it. The parenthetical (7.75%)
                  that taxDisplayRows produces is deliberately NOT used here: on a form
                  the rate is editable, so printing it in the label too would be the
                  same duplication in miniature.

                  Both rows render whether or not the document has that category yet.
                  taxDisplayRows emits nothing for a category with no base, and keying
                  the inputs off it would leave a tech with nowhere to type the rate
                  until after he had added a line. */}
              {/* The discount sits between the subtotal and the tax. Nothing at all
                  prints for a quote without one. */}
              {discountApplied && (
                <>
                  <div className="flex justify-between py-1.5 text-sm" style={{ color: TEXT, borderTop: `1px solid ${BORDER}`, marginTop: 4 }}>
                    <span>Subtotal</span><span>{fmt(subtotalWithExtras)}</span>
                  </div>
                  <div className="flex justify-between py-1.5 text-sm" style={{ color: '#047857' }} data-testid="discount-row">
                    <span>{discountPrintLabel(discountApplied)}</span><span>{'-' + fmt(discountApplied.amount)}</span>
                  </div>
                </>
              )}
              <div style={{ margin: '8px 0' }}>
                <TaxExemptionField value={exDraft} onChange={setExDraft} disabled={saving} testId="hd-quote-tax-exemption"
                  tone="hd" accountWord="fleet account"
                  inputStyle={{ border: `1px solid ${BORDER}`, borderRadius: 6, padding: '6px 10px', fontSize: 13 }} />
              </div>
              <div style={{ borderTop: `1px solid ${BORDER}`, marginTop: 4 }}>
                {([
                  // With a discount, each bucket's tax AFTER it (extras included), so
                  // the rows add up to the Tax line beneath them.
                  { key: 'parts', label: 'parts', taxed: taxedPartsFlag, rate: form.tax_rate,       field: 'tax_rate',       amount: (discountApplied ? breakdownFinal?.parts?.amount : tax.breakdown?.parts?.amount) ?? 0 },
                  { key: 'labor', label: 'labor', taxed: taxedLaborFlag, rate: form.tax_rate_labor, field: 'tax_rate_labor', amount: (discountApplied ? breakdownFinal?.labor?.amount : tax.breakdown?.labor?.amount) ?? 0 },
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
                {/* The total of the buckets above, drive time and supplies inside
                    them. Its own line so the figures above it visibly add up to it. */}
                <div className="flex items-center gap-3 py-1.5" style={{ borderTop: `1px solid ${BORDER}` }}>
                  <span className="text-sm flex-1 font-semibold" style={{ color: MUTED }}>Tax</span>
                  <span className="text-sm font-semibold" style={{ color: MUTED }}>{fmt(taxFinal)}</span>
                </div>
              </div>
              <div className="flex justify-between items-center pt-3" style={{ borderTop: `2px solid ${ORANGE}`, marginTop: 4 }}>
                <span className="font-bold text-base" style={{ color: TEXT }}>TOTAL</span>
                <span className="font-bold text-2xl" style={{ color: 'var(--paper-text)' }}>{fmt(totalFinal)}</span>
              </div>
              {/* Labor and parts lines only. Travel, mileage, supplies and the fees are
                  never discounted. */}
              <div style={{ marginTop: 16 }}>
                <DiscountEditor theme="light" value={discountDraft} onChange={setDiscountDraft}
                  applied={discountApplied} error={discountError} notice={disc.ok ? disc.notice : null} />
              </div>
            </div>
          </div>
        </div>

        {/* ─ Section 5: Notes & Validity ─ */}
        <div style={cardStyle}>
          <SectionTitle>Notes &amp; Validity</SectionTitle>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2">
              <Field label="Notes">
                <textarea
                  style={{ ...inp, minHeight: 80, resize: 'vertical' }}
                  value={form.notes}
                  onChange={e => setField('notes', e.target.value)}
                  placeholder="Payment terms, disclaimers, additional info..."
                />
              </Field>
            </div>
            <Field label="Valid Until">
              <input style={inp} type="date" value={form.valid_until} onChange={e => setField('valid_until', e.target.value)} />
            </Field>
            <Field label="Payment Terms">
              <PaymentTermsSelect style={inp} value={form.payment_terms} onChange={v => setField('payment_terms', v)} />
              {termsFrom && (termsFrom.terms === form.payment_terms
                ? <p className="text-xs mt-1" style={{ color: MUTED }} data-testid="terms-from-account">{`Set from ${termsFrom.name}'s account.`}</p>
                : <p className="text-xs mt-1" style={{ color: '#92400E' }} data-testid="terms-overridden">{`Changed from ${termsFrom.name}'s account terms (${termsDisplay(termsFrom.terms)}).`}</p>)}
            </Field>
            {/* THE CUSTOMER'S PO NUMBER.
                Migration 153 added hd_quotes.customer_po_number, and the only thing
                that could write it was the customer typing it into the approval page.
                A fleet dispatcher who gives the PO over the phone had nowhere for it
                to go, and a fleet that pays on PO does not pay an invoice without one
                - which is a bill that sits unpaid until somebody calls about it.
                It travels: quote -> work order -> invoice. */}
            {/* WHO IS DOING THE WORK. Optional here, but it travels: quote -> work order
                -> invoice, so per-tech reporting has a name on the billed labor. Free
                text, the same notion of a tech as hd_work_orders.tech_name. */}
            <Field label="Assigned Tech (optional)">
              <input
                style={inp}
                value={form.tech_name}
                onChange={e => setField('tech_name', e.target.value)}
                placeholder="Who is doing the work"
                maxLength={200}
              />
            </Field>
            <Field label="Customer PO # (optional)">
              <input
                style={inp}
                value={form.customer_po_number}
                onChange={e => setField('customer_po_number', e.target.value)}
                placeholder="PO from the customer, if they have one"
              />
            </Field>
          </div>
        </div>

        {/* ─ Action Buttons ─ */}
        <div className="flex flex-col sm:flex-row gap-3 pb-8">
          {editingStatus === 'sent' ? (
            <button
              onClick={() => save('sent')}
              disabled={saving}
              className="flex-1 py-3 rounded-lg font-semibold text-sm text-on-accent disabled:opacity-50"
              style={{ background: ORANGE, minHeight: 48 }}
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          ) : (
            <>
              <button
                onClick={() => save('draft')}
                disabled={saving}
                className="flex-1 py-3 rounded-lg font-semibold text-sm disabled:opacity-50"
                style={{ background: '#F3F4F6', color: '#374151', border: `1px solid ${BORDER}`, minHeight: 48 }}
              >
                {saving ? 'Saving...' : editing ? 'Save Draft' : 'Save as Draft'}
              </button>
              <button
                onClick={() => save('sent')}
                disabled={saving}
                className="flex-1 py-3 rounded-lg font-semibold text-sm text-on-accent disabled:opacity-50"
                style={{ background: ORANGE, minHeight: 48 }}
              >
                {saving ? 'Sending...' : 'Send Quote'}
              </button>
            </>
          )}
        </div>
        {draftId && (
          <div className="flex items-center justify-between gap-3 mt-3">
            <Link href="/hd/quotes" data-testid="hd-quote-draft-close" className="text-sm" style={{ color: MUTED }}>Close (keep draft)</Link>
            <button type="button" onClick={() => void discardDraft()} data-testid="hd-quote-draft-discard"
              className="px-3 py-2 rounded-lg text-sm border" style={{ color: '#DC2626', borderColor: 'rgba(239,68,68,0.3)' }}>
              Discard draft
            </button>
          </div>
        )}
      </div>

      {/* ─ ADD LABOR LINE: the shared modal (components/hd/LaborLineModal) ─ */}
      <LaborLineModal
        open={laborModal}
        onClose={() => setLaborModal(false)}
        onToast={setToast}
        laborRate={form.labor_rate}
        categories={activeCategories}
        allowRange
        docName="quote"
        onAdd={picks => setLineItems(l => [...l, ...picks.map(p => ({
          id: crypto.randomUUID(), type: 'labor' as const, ...p, part_number: '', quantity: 0, unit_cost: 0,
        }))])}
      />

      {/* ─ Parts Modal ─ */}
      {partsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.4)' }}>
          <div style={{ background: CARD, borderRadius: 12, padding: 24, width: '100%', maxWidth: 620, maxHeight: '92vh', overflowY: 'auto' }}>
            <h3 className="font-condensed font-bold text-xl mb-4" style={{ color: TEXT }}>{editPartId ? 'EDIT PARTS LINE' : 'ADD PARTS LINE'}</h3>
            <div className="flex flex-col gap-4">
              {/* 1. FIND IT - filtered to the unit on this quote. */}
              <DocumentPartLookup
                unit={{ manufacturer: form.unit_manufacturer || null, model: form.unit_model || null, serial: form.unit_serial || null }}
                onPick={pickPart}
                numberQuery={partLookup}
              />

              {/* 2. THE LINE - what prints on the quote. Filled from the pick, editable. */}
              <div className="flex gap-2">
                <div className="flex-1">
                  <Field label="Part Number">
                    <input style={inp} value={parts.part_number} onChange={e => setParts(d => ({ ...d, part_number: e.target.value }))} placeholder="11-9959 or 30-60143-01"
                      onKeyDown={e => { if (e.key === 'Enter' && parts.part_number.trim()) setPartLookup({ text: parts.part_number, nonce: Date.now() }) }} />
                  </Field>
                </div>
                <div className="flex flex-col justify-end">
                  <button
                    type="button"
                    onClick={() => parts.part_number.trim() && setPartLookup({ text: parts.part_number, nonce: Date.now() })}
                    className="px-4 py-2.5 rounded-lg text-sm font-semibold text-on-fill disabled:opacity-50"
                    style={{ background: BLUE, minHeight: 44 }}
                  >
                    Lookup
                  </button>
                </div>
              </div>

              <Field label="Line description (prints on the quote)">
                <input style={inp} value={parts.description} onChange={e => setParts(d => ({ ...d, description: e.target.value }))} placeholder="Filled from the part you pick" data-testid="part-line-description" />
              </Field>
              {/* Cost is what the tech paid; sell is what the customer is billed. The
                  sell column is read-only so the two can never be typed out of step. */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <Field label="Quantity">
                  <input style={inp} type="number" min={1} value={parts.quantity} onChange={e => setParts(d => ({ ...d, quantity: e.target.value }))} />
                </Field>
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
                <button
                  onClick={() => { setPartsModal(false); setEditPartId(null); setParts({ part_number: '', description: '', quantity: '1', unit_cost: '0.00', markup: String(partsMarkupDefault) }); setPartLookup(null) }}
                  className="flex-1 py-2.5 rounded-lg font-semibold text-sm"
                  style={{ background: '#F3F4F6', color: '#374151' }}
                >
                  Cancel
                </button>
                <button onClick={addPartsItem} className="flex-1 py-2.5 rounded-lg font-semibold text-sm text-on-fill" style={{ background: BLUE }}>
                  {editPartId ? 'Save Line' : 'Add Line'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Customer-saved toast (green, auto-dismisses at 3s) */}
      {customerToast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-5 py-3 rounded-xl text-sm font-semibold text-on-fill shadow-xl" style={{ background: '#16A34A' }}>
          Customer saved to your contacts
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
