'use client'

// ─── Work order create / edit ─────────────────────────────────────────────────
// One component for both, because a work order is edited far more than it is
// created — it is open while the job is on the lift — and two forms would drift.
//
// Money maths comes from components/shared/line-items, the same module the quote
// editor uses, so a work order and the quote it came from agree to the cent.

import { useEffect, useRef, useState } from 'react'
import { useTaxSettings } from '@/lib/use-tax-settings'
import { useExtrasSettingsState } from '@/lib/use-extras-settings'
import { documentTaxSettings } from '@/lib/tax'
import { useRouter } from 'next/navigation'
import LineItemEditor from '@/components/shared/LineItemEditor'
import {
  confirmZeroPriced,
  fromLineItems, validateLines, totalLaborHours,
  markupOnReopen, markupLabel,
  type EditItem,
} from '@/components/shared/line-items'
import { documentMoney, documentExtras, storedDiscount } from '@/lib/document-money'
import {
  DiscountEditor, draftFrom, discountFromDraft, type DiscountDraft,
} from '@/components/shared/DiscountEditor'
import type { PricingMode } from '@/components/shared/segments'
import {
  STATUS_META, NEXT_STATUS,
  type WorkOrder, type WorkOrderStatus,
} from '@/types/work-orders'
import CustomerUnitPicker from './CustomerUnitPicker'
import WorkOrderPhotos, { type PhotoWithUrl } from './WorkOrderPhotos'
import { useServiceCallSettingsState } from '@/lib/use-service-call-settings'
import { hasServiceCallColumn, serviceCallColumns, serviceCallOf, serviceCallSeed } from '@/lib/service-call'
import ServiceCallField from '@/components/shared/ServiceCallField'
import DocumentTotals from '@/components/shared/DocumentTotals'
import OdometerField from '@/components/shared/OdometerField'
import { hasOdometerColumn, odometerBody, odometerText } from '@/lib/odometer'
import { saveThen } from '@/lib/save-before-acting'
import { customerExemption, exemptSettings, parseExemption } from '@/lib/tax-exemption'
import TaxExemptionField, {
  draftFromExemption, exemptionDraftError, exemptionFromDraft, type ExemptionDraft,
} from '@/components/shared/TaxExemptionField'

/** Why a locked work order's lines cannot be changed - said on every disabled control. */
export const WO_LOCKED_REASON = 'This work order has been invoiced and is read-only.'

export default function WorkOrderForm({
  workOrder,
  defaults,
  defaultsFailed = false,
  photos = [],
  ownsPricing = true,
  seed,
}: {
  /** A NEW work order opened from a booking (lib/booking-carry): starting values only. */
  seed?: { customerId: string | null; vehicleId: string | null; jobDescription: string; originLabel: string }
  workOrder?: WorkOrder
  defaults:   { labor_rate: number; markup_percent: number; tax_percent: number }
  /** The page's read of those defaults failed: they are zeroes, not the shop's rates.
   *  "Single job" then refuses to seed them (lib/document-rate-seed). */
  defaultsFailed?: boolean
  photos?:    PhotoWithUrl[]
  /** False when SEGMENTS price this work order. The form then stops rendering and
   *  stops WRITING the parent money columns — writing them would put parent line
   *  items on a segment-priced record, which is exactly what the segments guard
   *  refuses, and the record would end up carrying two totals. */
  ownsPricing?: boolean
}) {
  const router   = useRouter()
  const isNew    = !workOrder
  // Once billed, the work order is the customer's record of what they agreed to.
  const isLocked = !!workOrder?.converted_invoice_id

  const [customerId, setCustomerId] = useState<string | null>(workOrder?.customer_id ?? seed?.customerId ?? null)
  const [vehicleId,  setVehicleId]  = useState<string | null>(workOrder?.vehicle_id  ?? seed?.vehicleId  ?? null)
  const [unitLabel,  setUnitLabel]  = useState(workOrder?.unit_label ?? '')
  const [jobDesc,    setJobDesc]    = useState(workOrder?.job_description ?? seed?.jobDescription ?? '')
  const [poNumber,   setPoNumber]   = useState(workOrder?.po_number ?? '')
  const [techNotes,  setTechNotes]  = useState(workOrder?.tech_notes ?? '')
  // The odometer at this service (migration 184): this work order's own reading, or
  // carried from its quote - never the vehicle's current mileage.
  const woRow = workOrder as unknown as Record<string, unknown> | undefined
  const [odometer,   setOdometer]   = useState(odometerText(woRow))

  // ── Pricing mode ────────────────────────────────────────────────────────────
  // On a NEW work order the tech chooses before any money exists. Nothing was wrong
  // with the segments feature except that there was no way in: this form required a
  // line item, which made every new record parent-priced, which made the segments
  // guard refuse every one of them.
  //
  // Starts null so no choice is assumed. An existing record's mode is resolved by the
  // detail page — it can see the segments — and arrives as `ownsPricing`.
  const [mode, setMode] = useState<PricingMode | null>(
    isNew ? null : (workOrder?.pricing_mode ?? null),
  )
  const owns = isNew ? mode === 'single' : ownsPricing

  // THE MARKUP BUG. This was `workOrder?.parts_markup_percent ?? defaults.markup_percent`,
  // which meant a work order with no recorded markup had its stored prices divided by
  // TODAY'S Settings value and multiplied back by it on save. See markupOnReopen.
  //
  // A NEW work order still seeds from Settings — but through chooseMode(), at the
  // moment the tech picks "Single job", and it is then stored on the record.
  const storedMarkup = markupOnReopen(workOrder?.parts_markup_percent)
  // Labour loads AS LINES, in stored order, so a work order can carry several -
  // the same editor and the same model as the quote it came from.
  const [items, setItems] = useState<EditItem[]>(
    () => fromLineItems(workOrder?.line_items, storedMarkup.percent, undefined, { withLabor: true }),
  )
  // A new work order starts with NO rates seeded. The defaults land only when the tech
  // picks "Single job" — pre-filling them meant a segment-priced record still had a
  // labour rate and a markup sitting on it, waiting to be written.
  //
  // The old single hours x rate pair stays at 0: labour is in the lines.
  const [laborHours, setLaborHours] = useState(0)
  const [laborRate,  setLaborRate]  = useState(isNew ? 0 : (workOrder?.labor_rate  ?? defaults.labor_rate))
  const [markupPct,  setMarkupPct]  = useState(isNew ? 0 : storedMarkup.percent)
  /** True until the tech types a markup on a record that never had one recorded. */
  const [markupTouched, setMarkupTouched] = useState(false)
  const [taxPct,     setTaxPct]     = useState(isNew ? 0 : (workOrder?.tax_percent ?? defaults.tax_percent))
  const taxSettings = useTaxSettings()

  // ── Tax exemption (migration 198, lib/tax-exemption) ──
  // This work order's own record, or for a new one the customer's default once the
  // customer is picked. Changing it here is this work order only. Offered only where the
  // column exists (a new record, or a stored row that carries it), so nothing is sent to
  // a database without 198.
  const recordedExemption = parseExemption(woRow?.tax_exemption)
  const exemptionColumn   = isNew || (!!woRow && 'tax_exemption' in woRow)
  const [exDraft, setExDraft] = useState<ExemptionDraft>(() => draftFromExemption(recordedExemption))
  const initialCustomer = useRef(workOrder?.customer_id ?? null)
  useEffect(() => {
    // The customer's default lands when the customer is picked or CHANGED - never on
    // opening an existing work order, whose own record is what it bills.
    if (!exemptionColumn || !customerId || customerId === initialCustomer.current) return
    initialCustomer.current = customerId
    let live = true
    fetch(`/api/customers/${customerId}`)
      .then(r => r.json())
      .then(j => { if (live) setExDraft(draftFromExemption(customerExemption(j?.customer))) })
      .catch(() => {})
    return () => { live = false }
  }, [customerId, exemptionColumn])
  const exemption = exemptionFromDraft(exDraft)

  // ── Billable extras ──
  // The inputs come off the work order, never recomputed from today's Settings —
  // the stored amount is what the customer was told.
  const { settings: currentExtras, loaded: currentExtrasLoaded } = useExtrasSettingsState()
  // An EXISTING single-job work order bills the extras it recorded, at the rates it
  // recorded - not whatever Settings say today. A new one, or a segment-priced one
  // (whose extras the server keeps in step with its segments), uses the shop's.
  const docExtras    = documentExtras(workOrder as unknown as Record<string, unknown>)
  const recordedTerms = !isNew && ownsPricing
  const extras       = recordedTerms ? docExtras.settings : currentExtras
  const extrasLoaded = recordedTerms ? true : currentExtrasLoaded
  const [travelHours,  setTravelHours]  = useState(Number(workOrder?.travel_hours  ?? 0))
  const [mileageMiles, setMileageMiles] = useState(Number(workOrder?.mileage_miles ?? 0))
  const [discountDraft, setDiscountDraft] = useState<DiscountDraft>(() =>
    draftFrom(storedDiscount(workOrder as unknown as Record<string, unknown>)))

  // ── The service call fee (migration 180) ──
  // On the work order itself on either pricing mode, like the drive time: one trip, one
  // fee. A new work order is seeded from Settings once they arrive; an existing one
  // keeps the fee and tax treatment it recorded, and the tech can change the amount.
  const callState     = useServiceCallSettingsState()
  const storedCall    = serviceCallOf(workOrder as unknown as Record<string, unknown> | undefined)
  const callAvailable = isNew ? callState.available : hasServiceCallColumn(workOrder as unknown as Record<string, unknown>)
  const [callFee, setCallFee] = useState<number | null>(isNew ? null : storedCall.fee)
  useEffect(() => {
    if (isNew && callState.loaded && callFee === null) setCallFee(serviceCallSeed(callState.settings).fee)
  }, [isNew, callState.loaded, callState.settings, callFee])
  const callTax     = !isNew && storedCall.fee > 0 ? storedCall.tax : callState.settings.tax
  const serviceCall = callAvailable ? { fee: callFee ?? 0, tax: callTax } : null
  const showCall    = callAvailable && (storedCall.fee > 0 || (callFee ?? 0) > 0 || callState.settings.bill)

  /** Seeds the shop's defaults at the moment "Single job" is chosen, and clears them
   *  again if the tech switches to segments before saving. */
  function chooseMode(next: PricingMode) {
    setMode(next)
    setErr(null)
    if (next === 'single') {
      // The defaults are read on the SERVER before this page renders, so there is no
      // client fetch to race. A FAILED read is the gap: its zeroes must not be seeded
      // as the shop's rates. Refuse, and say why.
      if (defaultsFailed) {
        setMode(null)
        setErr('Your labor rate, markup and tax did not load, so this work order cannot be priced yet. Reload the page and try again.')
        return
      }
      setLaborRate(defaults.labor_rate)
      setMarkupPct(defaults.markup_percent)
      setTaxPct(defaults.tax_percent)
    } else {
      setItems([])
      setLaborHours(0)
      setLaborRate(0)
      setMarkupPct(0)
      setTaxPct(0)
    }
  }

  const [saving,   setSaving]   = useState(false)
  const [busy,     setBusy]     = useState(false)
  const [err,      setErr]      = useState<string | null>(null)
  const [msg,      setMsg]      = useState<string | null>(null)

  // Parts and labor are taxed per the shop's settings. Until the fetch resolves,
  // taxSettings is null and computeTotals falls back to the old single-rate maths,
  // so the figures on screen are never momentarily wrong in the exempt direction.
  // One calculator, the same one the quote editor uses (lib/document-money): the
  // lines, the extras on top of the POST-markup parts total, everything taxed in its
  // own bucket. An existing work order is re-totalled under the tax it RECORDED.
  const docMoney = documentMoney({
    items, markupPct, laborRate, laborHours, taxPct, recordLineCost: true,
    // The exemption is applied per bucket on top of the terms this work order is priced
    // under; a lifted one goes back to the shop's setting (lib/tax-exemption).
    taxSettings: exemptSettings(
      recordedTerms
        ? documentTaxSettings((workOrder as { tax_breakdown?: unknown }).tax_breakdown, taxSettings, taxPct)
        : taxSettings,
      exemption, recordedExemption, taxSettings,
    ),
    exemption,
    extrasSettings: extras,
    extras: recordedTerms
      ? { ...docExtras.input, travelHours, mileageMiles }
      : { travelHours, mileageMiles },
    // The discount it recorded or carried from its quote (migration 165).
    discount: owns ? discountFromDraft(discountDraft) : null,
    serviceCall: owns ? serviceCall : null,
    stored: recordedTerms ? workOrder as unknown as Record<string, unknown> : null,
  })
  // A segment-priced work order's money lives in its segments, so its fee is sent on
  // its own and billed by the converter with the drive time. Only when there is one, or
  // to clear one it had, so a work order without one writes nothing new.
  const callColumns = serviceCall && (serviceCall.fee > 0 || storedCall.fee > 0)
    ? serviceCallColumns(serviceCall.fee, serviceCall.tax)
    : {}
  const withExtras   = docMoney
  const laborHoursShown = totalLaborHours({ items, laborHours })
  const status = (workOrder?.status ?? 'open') as WorkOrderStatus
  const next   = NEXT_STATUS[status]

  function flash(m: string) {
    setMsg(m)
    setTimeout(() => setMsg(null), 3000)
  }

  function body() {
    const base = {
      customer_id:     customerId,
      vehicle_id:      vehicleId,
      unit_label:      unitLabel,
      job_description: jobDesc,
      po_number:       poNumber,
      tech_notes:      techNotes,
      ...odometerBody(odometer, hasOdometerColumn(woRow)),
    }
    // Segments own the money on a segment-priced work order. Sending the parent
    // columns anyway is how a record ends up with two totals.
    // pricing_mode is only ever sent on CREATE. Changing it later goes through the
    // dedicated PATCH path, which checks that nothing is priced on either side yet.
    const withMode = isNew && mode ? { ...base, pricing_mode: mode } : base
    if (!owns) return { ...withMode, ...callColumns }
    // lineMoneyColumns owns parts/labour; extrasColumns owns the three extras. The
    // tax and grand total are overwritten from withExtras because the extras are
    // inside them — otherwise the stored total would exclude travel the customer
    // was shown.
    return {
      ...withMode,
      ...docMoney.columns,
      ...(exemptionColumn ? { tax_exemption: exemption } : {}),
    }
  }

  // ── SAVE BEFORE ACTING ──────────────────────────────────────────────────────
  //
  // THE BUG THIS FIXES (Dec 11, 2026, WO-2026-0003): the tech deleted the parts the
  // customer declined, then pressed Mark In Progress, Mark Complete and Create Invoice
  // without pressing Save. Those buttons act on the STORED row, and router.refresh()
  // keeps this form's state, so the screen went on showing the parts as deleted while
  // the database still held every line from the quote. The invoice was built, as it
  // should be, from the stored work order: the quote's lines and total, and none of
  // the typed description. Then the work order locked to that invoice.
  //
  // So every action that moves the job forward saves what is on screen first, and does
  // not move it if the save fails. Returns whether the screen is now what is stored.
  async function persist(): Promise<boolean> {
    const v = owns
      ? validateLines({ items, laborHours, laborRate, grandTotal: withExtras.grandTotal })
      : null
    if (v) { setErr(v); return false }
    if (owns && docMoney.discountError) { setErr(docMoney.discountError); return false }
    if (!customerId)                   { setErr('Pick or create a customer.'); return false }
    if (!vehicleId && !unitLabel.trim()) { setErr('Pick a vehicle or describe the unit.'); return false }
    if (!jobDesc.trim())                { setErr('A job description is required.'); return false }
    if (owns && exemptionDraftError(exDraft)) { setErr(exemptionDraftError(exDraft)); return false }
    if (isNew && !mode)                 { setErr('Choose how this job is priced first.'); return false }
    // A work order records its extras when it is written, and the server sync now bills
    // exactly what it recorded (lib/segments/parent-extras). Saving before the shop's
    // settings arrive would record "no extras" for good, so wait for them.
    if (!extrasLoaded)                  { setErr('Your shop settings are still loading. Try again in a moment.'); return false }
    if (isNew && !callState.loaded)     { setErr('Your shop settings are still loading. Try again in a moment.'); return false }

    setErr(null); setSaving(true)
    try {
      const res = await fetch(isNew ? '/api/work-orders' : `/api/work-orders/${workOrder!.id}`, {
        method:  isNew ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body()),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d.error ?? 'Save failed')
      if (isNew) router.push(`/work-orders/${d.work_order.id}`)
      setSaving(false)
      return true
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Save failed')
    }
    setSaving(false)
    return false
  }

  async function save() {
    if (!confirmZeroPriced(items)) return
    if (await persist() && !isNew) { flash('Saved.'); router.refresh() }
  }

  // What is on screen is stored first (persist above, lib/save-before-acting). On a
  // failed save the status does not move and no invoice is built, and the save's own
  // error is what the tech reads.
  const moveTo        = (to: WorkOrderStatus, notify: boolean) => saveThen(persist, () => moveStored(to, notify))
  const createInvoice = () => saveThen(persist, convertStored)

  // notify=false is the quiet path for a tech correcting their own misclick.
  async function moveStored(to: WorkOrderStatus, notify: boolean) {
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/work-orders/${workOrder!.id}/status`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ status: to, notify }),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d.error ?? 'Could not update status')
      const sent = (d.notified as { success?: boolean } | null)?.success
      flash(notify && sent ? `Marked ${STATUS_META[to].label} — customer notified.` : `Marked ${STATUS_META[to].label}.`)
      router.refresh()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not update status')
    }
    setBusy(false)
  }

  // The invoice is built from the STORED work order - which is why the screen is stored
  // first. Without that, lines deleted here and never saved came back on the invoice.
  async function convertStored() {
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/work-orders/${workOrder!.id}/convert`, { method: 'POST' })
      const d = await res.json()
      if (!res.ok) throw new Error(d.error ?? 'Could not create invoice')
      router.push(`/financials/invoices/${d.invoice_id}`)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not create invoice')
      setBusy(false)
    }
  }

  return (
    <div className="space-y-6">
      {err && <div className="alert-error">{err}</div>}
      {msg && <div className="alert-success">{msg}</div>}

      {isLocked && (
        <div className="rounded-xl border border-white/10 bg-white/5 px-4 py-3">
          <p className="text-white/70 text-sm">
            This work order has been invoiced and is read-only.
          </p>
        </div>
      )}

      {/* ── Who and what ── */}
      <section className="nwi-card space-y-5">
        <CustomerUnitPicker
          customerId={customerId}
          onCustomerChange={id => setCustomerId(id)}
          vehicleId={vehicleId}
          onVehicleChange={setVehicleId}
          unitLabel={unitLabel}
          onUnitLabelChange={setUnitLabel}
          disabled={isLocked}
        />

        <div>
          <label className="nwi-label">Job Description</label>
          <textarea
            className="nwi-input min-h-[80px]"
            placeholder="What is being done, in the words the customer authorised."
            value={jobDesc}
            onChange={e => setJobDesc(e.target.value)}
            disabled={isLocked}
          />
        </div>

        <div>
          <label className="nwi-label">PO Number</label>
          <input
            className="nwi-input"
            placeholder="Customer's purchase order reference"
            value={poNumber}
            onChange={e => setPoNumber(e.target.value)}
            disabled={isLocked}
          />
          <p className="text-white/30 text-[11px] mt-1">
            Carries onto the invoice, the emailed invoice and the customer&apos;s copy.
          </p>
        </div>

        <OdometerField value={odometer} onChange={setOdometer} disabled={isLocked} testId="wo-odometer" />
      </section>

      {/* Rendered only when this form owns pricing. A segment-priced work order gets
          its money from SegmentList instead. */}
      {/* ── How is this job priced? ─────────────────────────────────────────────
          Asked BEFORE any money is written, and only on a new work order. The choice
          is what decides the record's shape; inferring it from whether a line item
          happened to be entered is what left segments with no way in. */}
      {isNew && (
        <section className="nwi-card space-y-3">
          <div>
            <p className="text-white/30 text-xs uppercase tracking-widest">How is this job priced?</p>
            <p className="text-white/40 text-xs mt-1">
              Pick one. You can change it until you enter money on either side.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => chooseMode('single')}
              className={`text-left rounded-xl p-4 border transition-colors ${
                mode === 'single'
                  ? 'border-orange bg-orange/10'
                  : 'border-white/10 hover:border-white/25'
              }`}
            >
              <p className="text-white text-sm font-semibold">Single job</p>
              <p className="text-white/40 text-xs mt-1">
                One set of parts and labor on the work order. How it has always worked.
              </p>
            </button>
            <button
              type="button"
              onClick={() => chooseMode('segments')}
              className={`text-left rounded-xl p-4 border transition-colors ${
                mode === 'segments'
                  ? 'border-orange bg-orange/10'
                  : 'border-white/10 hover:border-white/25'
              }`}
            >
              <p className="text-white text-sm font-semibold">Multiple jobs</p>
              <p className="text-white/40 text-xs mt-1">
                One segment per complaint, each priced and approved on its own. The
                customer can take the PCM and decline the clutch.
              </p>
            </button>
          </div>
          {defaultsFailed && (
            <p className="text-amber-400 text-xs" data-testid="wo-defaults-failed">
              Your labor rate, markup and tax did not load. Single job needs them - reload the page.
            </p>
          )}
          {mode === 'segments' && (
            <p className="text-white/40 text-xs">
              No parts or labor go on the work order itself. Save it, then add segment 1
              with its own complaint, cause, correction and lines.
            </p>
          )}
        </section>
      )}
      {/* ── Travel and mileage ──
          OUTSIDE the Parts & Labor section on purpose. That section is gated on
          `owns`, which is false for a SEGMENT-PRICED work order - so these two inputs
          used to disappear entirely on exactly the jobs most likely to involve a
          truck roll, and there was nowhere to type travel hours at all.

          Travel is one trip per VISIT, not per complaint, and mileage is the same.
          Both are properties of the job, which is why they live on the parent row and
          why they belong here rather than inside the parts block. See
          lib/segments/parent-extras.ts for the storage side of the same argument.

          Mileage is typed by hand on purpose: deriving it from addresses needs a
          distance API and a monthly bill. */}
      {(!extrasLoaded || extras.billTravel || extras.billMileage) && (
      <section className="nwi-card space-y-3">
        <p className="text-white/30 text-xs uppercase tracking-widest">Travel &amp; Mileage</p>
        <div className="grid grid-cols-2 gap-2">
          {(!extrasLoaded || extras.billTravel) && (
            <div>
              <label className="nwi-label text-[10px]">Travel Hours</label>
              <input type="number" min={0} step={0.1} className="nwi-input text-sm"
                value={travelHours} disabled={isLocked}
                onChange={e => setTravelHours(Number(e.target.value) || 0)} />
            </div>
          )}
          {(!extrasLoaded || extras.billMileage) && (
            <div>
              <label className="nwi-label text-[10px]">Miles Driven</label>
              <input type="number" min={0} step={1} className="nwi-input text-sm"
                value={mileageMiles} disabled={isLocked}
                onChange={e => setMileageMiles(Number(e.target.value) || 0)} />
            </div>
          )}
        </div>
        <p className="text-white/35 text-[11px]">
          The charge computes from the rates in Settings and prints as its own line.
        </p>
      </section>
      )}

      {/* ── Service call fee ── outside the Parts & Labor section for the same reason as
          travel: a segment-priced job has a trip too. */}
      {showCall && (
      <section className="nwi-card space-y-3">
        <p className="text-white/30 text-xs uppercase tracking-widest">Service Call</p>
        <ServiceCallField fee={callFee ?? 0} tax={callTax} taxFrom={!isNew && storedCall.fee > 0 ? 'document' : 'settings'} loaded={(!isNew && storedCall.fee > 0) || callState.loaded} onFee={setCallFee} disabled={isLocked} />
      </section>
      )}

      {/* ── Parts and labor ── */}
      {owns && (
      <section className="nwi-card space-y-4">
        <p className="text-white/30 text-xs uppercase tracking-widest">Parts &amp; Labor</p>

        {/* Locked: the editor's controls are DISABLED with the reason, never a no-op
            onChange behind live-looking buttons (Dec 19, 2026). */}
        {isLocked
          ? <LineItemEditor items={items} onChange={() => {}} allowLabor laborRate={laborRate} lockedReason={WO_LOCKED_REASON} />
          : <LineItemEditor items={items} onChange={setItems} allowLabor laborRate={laborRate} />}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            {/* Labour is entered as lines above; this is their total. */}
            <label className="nwi-label text-[10px]">Labor Hours (from lines)</label>
            <div className="nwi-input text-sm bg-white/5 text-white/60 pointer-events-none">{laborHoursShown}</div>
          </div>
          <div>
            <label className="nwi-label text-[10px]">Rate for new labor lines ($)</label>
            <input type="number" min={0} step={1} className="nwi-input text-sm"
              value={laborRate} disabled={isLocked}
              onChange={e => setLaborRate(Number(e.target.value) || 0)} />
          </div>
          <div>
            <label className="nwi-label text-[10px]">Parts Markup %</label>
            <input type="number" min={0} step={1} className="nwi-input text-sm"
              value={markupPct} disabled={isLocked}
              onChange={e => { setMarkupPct(Number(e.target.value) || 0); setMarkupTouched(true) }} />
            {/* Said plainly rather than shown as 0%. This record predates the markup
                being stored, so nobody knows what it was — and a 0% that looks like a
                decision is worse than an admission that it was not recorded. */}
            {!isNew && !storedMarkup.recorded && !markupTouched && (
              <p className="text-[10px] mt-0.5 text-white/40">
                {markupLabel(storedMarkup)} on this work order — its prices are billed as stored.
              </p>
            )}
          </div>
          <div>
            <label className="nwi-label text-[10px]">Tax %</label>
            <input type="number" min={0} step={0.01} className="nwi-input text-sm"
              value={taxPct} disabled={isLocked}
              onChange={e => setTaxPct(Number(e.target.value) || 0)} />
          </div>
        </div>

        <div className="pt-2 border-t border-white/10 space-y-2">
          {exemptionColumn && (
            <TaxExemptionField value={exDraft} onChange={setExDraft} disabled={isLocked} testId="wo-tax-exemption" />
          )}
          <DiscountEditor value={discountDraft} onChange={setDiscountDraft} disabled={isLocked}
            applied={docMoney.discount} error={docMoney.discountError} />
          {/* lib/document-money's answer in the shared rows (lib/document-totals): the same
              rows the quote this came from prints, tax one row per bucket, every extra and
              the service call inside the subtotal. FROM docMoney, NOT the line totals: the
              line totals tax the lines alone, so they put 7.75% of 390.00 = 30.23 on screen
              while the stored breakdown had supplies in the parts bucket at 429.00 = 33.25 -
              WO-2026-0021 could not be invoiced because of exactly that disagreement. */}
          <DocumentTotals
            money={docMoney}
            markupText={!isNew && !storedMarkup.recorded && !markupTouched ? markupLabel(storedMarkup) : `${markupPct}%`}
            laborHours={laborHoursShown}
            taxPct={taxPct}
          />
        </div>
      </section>
      )}

      {/* ── Photos ── */}
      {/* Only once the work order exists: a photo needs a record to belong to,
          and the storage path is keyed on its id. */}
      {!isNew && (
        <section className="nwi-card space-y-3">
          <p className="text-white/30 text-xs uppercase tracking-widest">Photos</p>
          <WorkOrderPhotos
            workOrderId={workOrder!.id}
            initialPhotos={photos}
            disabled={isLocked}
          />
        </section>
      )}

      {/* ── Tech notes ── */}
      <section className="nwi-card">
        <label className="nwi-label">Tech Notes</label>
        <textarea
          className="nwi-input min-h-[80px]"
          placeholder="Internal. Never shown to the customer and never copied onto the invoice."
          value={techNotes}
          onChange={e => setTechNotes(e.target.value)}
          disabled={isLocked}
        />
      </section>

      {/* ── Actions ── */}
      {!isLocked && (
        <div className="flex flex-wrap items-center gap-3">
          <button onClick={save} disabled={saving || (isNew && !mode)} className="btn-primary w-auto px-6 disabled:opacity-50">
            {saving ? 'Saving…' : isNew ? 'Create Work Order' : 'Save Changes'}
          </button>

          {!isNew && next && (
            <button
              onClick={() => moveTo(next, true)}
              disabled={busy || saving}
              className="px-5 py-3 rounded-lg border border-white/15 text-white/70 hover:text-white hover:border-white/30 text-sm font-semibold transition-colors disabled:opacity-50"
            >
              Mark {STATUS_META[next].label}
            </button>
          )}

          {!isNew && next && (
            <button
              onClick={() => moveTo(next, false)}
              disabled={busy || saving}
              title="Change the status without texting the customer"
              className="text-xs text-white/35 hover:text-white/70 transition-colors disabled:opacity-50"
            >
              quietly
            </button>
          )}

          {!isNew && status === 'complete' && (
            <button
              onClick={createInvoice}
              disabled={busy || saving}
              className="px-5 py-3 rounded-lg bg-blue hover:bg-blue-hover text-white text-sm font-semibold transition-colors disabled:opacity-50"
            >
              Create Invoice
            </button>
          )}
        </div>
      )}

      {isLocked && workOrder?.converted_invoice_id && (
        <a
          href={`/financials/invoices/${workOrder.converted_invoice_id}`}
          className="inline-block px-5 py-3 rounded-lg bg-blue hover:bg-blue-hover text-white text-sm font-semibold transition-colors"
        >
          View Invoice
        </a>
      )}
    </div>
  )
}

