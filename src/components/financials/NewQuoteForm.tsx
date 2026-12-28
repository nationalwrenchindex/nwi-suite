'use client'

// ─── Create a quote from nothing ──────────────────────────────────────────────
//
// LD had three ways to get a quote — QuickWrench, a failed multi-point inspection, and
// "Generate Quote" on a scheduled job — and every one of them required something to
// already exist. There was no way to quote a customer who was not already in the
// system as a job, which is why the Quotes tab's empty state used to read "Build one
// in QuickWrench and save as a quote".
//
// Follows InvoicesTab's showForm pattern deliberately: a panel above the list, not a
// route and not a modal, so both money tabs behave the same way.
//
// NO PRICING MATH LIVES HERE. computeTotals in components/shared/line-items owns it,
// including the parts/labor tax split, so this form and the quote editor cannot
// disagree about one job's money.

import { customerExemption, exemptSettings } from '@/lib/tax-exemption'
import TaxExemptionField, {
  draftFromExemption, exemptionDraftError, exemptionFromDraft, type ExemptionDraft,
} from '@/components/shared/TaxExemptionField'
import { useEffect, useRef, useState } from 'react'
import CustomerUnitPicker from '@/components/work-orders/CustomerUnitPicker'
import LineItemEditor from '@/components/shared/LineItemEditor'
import { totalLaborHours, confirmZeroPriced, type EditItem } from '@/components/shared/line-items'
import { documentMoney } from '@/lib/document-money'
import {
  DiscountEditor, EMPTY_DISCOUNT, discountFromDraft, type DiscountDraft,
} from '@/components/shared/DiscountEditor'
import { useTaxSettings } from '@/lib/use-tax-settings'
import { useExtrasSettingsState } from '@/lib/use-extras-settings'
import { BLANK_QUOTE_SEED, seedNotes, type QuoteSeed } from '@/types/quote-seed'
import { useServiceCallSettingsState } from '@/lib/use-service-call-settings'
import { serviceCallSeed } from '@/lib/service-call'
import ServiceCallField from '@/components/shared/ServiceCallField'
import DocumentTotals from '@/components/shared/DocumentTotals'
import OdometerField from '@/components/shared/OdometerField'
import { odometerBody } from '@/lib/odometer'
import { defaultsReady, initialRates, ratesSeeded, rateWaitingText, seedUntouchedRates, type DocumentRates } from '@/lib/document-rate-seed'

export default function NewQuoteForm({
  defaults,
  defaultsState,
  seed = BLANK_QUOTE_SEED,
  onCreated,
  onCancel,
}: {
  defaults: { labor_rate: number; markup_percent: number; tax_percent: number }
  /** useDocumentDefaults' loaded/failed. Until loaded (and not failed) `defaults` are
   *  NO_DOCUMENT_DEFAULTS zeroes and must not be seeded (lib/document-rate-seed). */
  defaultsState: { loaded: boolean; failed: boolean }
  /**
   * Optional origin. The blank path passes none.
   *
   * THE SEAM: a failed inspection item will pass its unit, checkpoint label and tech
   * note through here, and nothing about this form changes when it does.
   */
  seed?:     QuoteSeed
  onCreated: (quote: { id: string; quote_number: string }) => void
  onCancel:  () => void
}) {
  const taxSettings = useTaxSettings()
  const { settings: extrasSettings, loaded: extrasLoaded } = useExtrasSettingsState()
  // Hours and miles are the only inputs. A percentage is not a question.
  const [travelHours,  setTravelHours]  = useState(0)
  const [mileageMiles, setMileageMiles] = useState(0)
  // The service call fee (migration 180): seeded from Settings once they arrive, then
  // the tech's to change. null until seeded, so a save cannot slip in before it.
  const callState = useServiceCallSettingsState()
  const [callFee, setCallFee] = useState<number | null>(null)
  useEffect(() => {
    if (callState.loaded && callFee === null) setCallFee(serviceCallSeed(callState.settings).fee)
  }, [callState.loaded, callState.settings, callFee])
  const serviceCall = callState.available ? { fee: callFee ?? 0, tax: callState.settings.tax } : null
  const showCall = callState.available && (callState.settings.bill || (callFee ?? 0) > 0)

  const [customerId, setCustomerId] = useState<string | null>(seed.customerId ?? null)
  // CustomerUnitPicker hands over the whole customer and every caller was taking the
  // id and dropping the rest. quotes has no name/phone/email columns -- the id is
  // what carries them, through the join -- but the EDITOR re-resolves a customer from
  // the typed name and phone on save, so holding them here means the quote arrives in
  // the editor already matching its own customer instead of being re-derived.
  const [customer, setCustomer] = useState<{
    first_name: string; last_name: string; phone: string | null; email: string | null
  } | null>(null)
  const [vehicleId,  setVehicleId]  = useState<string | null>(seed.vehicleId ?? null)
  const [unitLabel,  setUnitLabel]  = useState('')
  const [notes,      setNotes]      = useState(seedNotes(seed))
  // The odometer at this service (migration 184). Optional; sent only when typed.
  const [odometer,   setOdometer]   = useState('')

  // Parts and labour are LINES, in the same editor the quote and the work order use -
  // several labour lines if the job has several, each with what the work involves.
  // THE RATES (lib/document-rate-seed): null until the shop's defaults have arrived,
  // then seeded ONCE into whatever is still null. useState(defaults.x) captured the
  // pre-fetch zeroes forever and saved quotes at $0/hr with no tax.
  const ready = defaultsReady(defaultsState)
  const [rates, setRates] = useState<DocumentRates>(() => initialRates(defaults, ready))
  // The appointment's labor line, created before the rate is known, gets the rate when it lands.
  const seedLaborPending = useRef(!ready && (seed.laborHours ?? 0) > 0)
  useEffect(() => {
    if (!ready) return
    setRates(r => seedUntouchedRates(r, defaults, ready))
    if (seedLaborPending.current) {
      seedLaborPending.current = false
      // Only while it still holds the placeholder 0 - never over a price the tech typed.
      setItems(its => its.map(i => i._id === 'seed-labor' && i.unit_price === 0 ? { ...i, unit_price: defaults.labor_rate } : i))
    }
  }, [ready, defaults])
  const laborRate = rates.labor_rate ?? 0
  const markupPct = rates.markup_percent ?? 0
  const taxPct    = rates.tax_percent ?? 0
  const seeded    = ratesSeeded(rates)
  const setRate = (k: keyof DocumentRates) => (v: number) => setRates(r => ({ ...r, [k]: v }))

  const [items, setItems] = useState<EditItem[]>(() => [
    ...(seed.lines ?? []).map((l, i) => ({
      _id: `seed-${i}`, description: l.description, quantity: l.quantity, unit_price: l.unit_price,
      part_number: l.part_number ?? '',
    })),
    ...((seed.laborHours ?? 0) > 0 ? [{
      _id: 'seed-labor', kind: 'labor' as const, description: 'Labor', part_number: '',
      quantity: seed.laborHours ?? 0, unit_price: ready ? defaults.labor_rate : 0,
    }] : []),
  ])
  const [discountDraft, setDiscountDraft] = useState<DiscountDraft>(EMPTY_DISCOUNT)

  const [saving, setSaving] = useState(false)
  const [error,  setError]  = useState<string | null>(null)

  // One calculator, the same one the quote editor and the work order use. A NEW quote
  // is priced under the shop's current settings, which it then stores. Until the tax
  // fetch resolves this falls back to the single rate, so nothing on screen is ever
  // briefly wrong in the exempt direction. Shop supplies is a percentage of the PARTS
  // TOTAL AS QUOTED - post-markup - so a quote and the invoice it becomes agree.
  // THE TAX EXEMPTION (migration 198): the customer's default when one is picked, and
  // editable for this quote alone. Applied per bucket to the settings it is priced under.
  const [exDraft, setExDraft] = useState<ExemptionDraft>(() => draftFromExemption(null))
  useEffect(() => {
    if (!customerId) { setExDraft(draftFromExemption(null)); return }
    let live = true
    fetch(`/api/customers/${customerId}`)
      .then(r => r.json())
      .then(j => { if (live) setExDraft(draftFromExemption(customerExemption(j?.customer))) })
      .catch(() => {})
    return () => { live = false }
  }, [customerId])
  const exemption = exemptionFromDraft(exDraft)
  const docMoney = documentMoney({
    items, markupPct, laborRate, taxPct, recordLineCost: true,
    taxSettings: exemptSettings(taxSettings, exemption, null, taxSettings),
    extrasSettings, extras: { travelHours, mileageMiles },
    discount: discountFromDraft(discountDraft),
    serviceCall,
  })
  const withExtras   = docMoney
  const laborHours   = totalLaborHours({ items, laborHours: 0 })

  async function submit() {
    if (!confirmZeroPriced(items)) return
    setError(null)
    // Never price or save on rates that have not arrived (lib/document-rate-seed).
    if (!seeded) {
      setError(defaultsState.failed
        ? 'Your shop settings did not load, so this quote has no labor rate, markup or tax. Reload the page and try again.'
        : 'Your shop settings are still loading. Try again in a moment.')
      return
    }
    if (items.length === 0) {
      setError('Add a labor or part line before saving.')
      return
    }
    if (docMoney.discountError) {
      setError(docMoney.discountError)
      return
    }
    if (exemptionDraftError(exDraft)) {
      setError(exemptionDraftError(exDraft))
      return
    }
    if (withExtras.grandTotal < 0) {
      setError('Grand total cannot be negative.')
      return
    }
    // The fee is seeded from Settings; saving before they arrive would record none.
    if (!callState.loaded) {
      setError('Your shop settings are still loading. Try again in a moment.')
      return
    }

    setSaving(true)
    try {
      const res = await fetch('/api/quotes', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          // The ID IS the prefill. quotes has no name/phone/email columns -- those
          // reach every reader through the customers join, and the editor picks them
          // up from it. Sending them as well would be three keys the route ignores.
          customer_id: customerId,
          vehicle_id:  vehicleId,
          // The appointment it was opened from (quotes.job_id), so the quote traces back.
          ...(seed.jobId ? { job_id: seed.jobId } : {}),
          notes:       notes.trim() || null,
          // Every money column from lib/document-money: lines stored post-markup in
          // the order arranged, labour hours summed off the labour lines, the extras
          // inside tax_amount and grand_total, and what was taxed.
          ...docMoney.columns,
          ...odometerBody(odometer, false),
          // Only when exempt, so a quote without one saves on a database without 198.
          ...(exemption ? { tax_exemption: exemption } : {}),
        }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Could not create the quote')
      onCreated(json.quote)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create the quote')
    }
    setSaving(false)
  }

  return (
    <div className="nwi-card space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-condensed font-bold text-white text-lg tracking-wide">NEW QUOTE</p>
          {seed.originLabel && (
            <p className="text-white/40 text-xs mt-0.5">From {seed.originLabel}</p>
          )}
        </div>
        <button onClick={onCancel} className="text-white/40 hover:text-white text-sm">Cancel</button>
      </div>

      {/* Same picker LD work orders use, so a customer is chosen the same way in both */}
      <CustomerUnitPicker
        customerId={customerId}
        onCustomerChange={(id, c) => {
          setCustomerId(id)
          setCustomer(c ? {
            first_name: c.first_name, last_name: c.last_name, phone: c.phone, email: c.email,
          } : null)
        }}
        vehicleId={vehicleId}
        onVehicleChange={setVehicleId}
        unitLabel={unitLabel}
        onUnitLabelChange={setUnitLabel}
        disabled={saving}
      />

      {/* The picker shows name and phone-OR-email; a customer with both never sees
          their email. Shown in full here because this is the screen where a tech
          confirms they are quoting the right person. */}
      {customer && (customer.phone || customer.email) && (
        <p className="text-white/35 text-xs -mt-2">
          {[customer.phone, customer.email].filter(Boolean).join('  ·  ')}
        </p>
      )}

      <OdometerField value={odometer} onChange={setOdometer} disabled={saving} testId="quote-odometer" />

      {/* ── Lines: labour and parts ── */}
      <div className="space-y-2">
        <p className="nwi-label">Labor and parts</p>
        {/* A labor line added before the rate lands would start at $0 - the editor waits too. */}
        {seeded
          ? <LineItemEditor items={items} onChange={setItems} allowLabor laborRate={laborRate} />
          : <p className="text-white/40 text-sm py-2" data-testid="quote-lines-waiting">{defaultsState.failed ? 'Your shop settings did not load. Reload the page to add lines.' : 'Loading your labor rate…'}</p>}
        <p className="text-white/25 text-[11px]">
          Parts: enter what you pay. {seeded ? `The ${markupPct}% markup is added for the customer.` : 'Your markup is loading.'}
          Labor: hours at the rate on the line.
        </p>
      </div>

      {/* ── Rates ── */}
      <div className="grid grid-cols-3 gap-3">
        {([
          ['Rate for new labor lines', 'labor_rate',     1,     'quote-rate-labor'],
          ['Markup %',                 'markup_percent', 1,     'quote-rate-markup'],
          ['Tax %',                    'tax_percent',    0.001, 'quote-rate-tax'],
        ] as const).map(([label, key, step, testId]) => (
          <div key={label}>
            <label className="nwi-label">{label}</label>
            {/* Null = not arrived yet: disabled and saying so, never a 0 that looks real. */}
            <input
              type="number" min={0} step={step} className="nwi-input text-sm w-full"
              data-testid={testId}
              value={rates[key] ?? ''} disabled={saving || rates[key] === null}
              placeholder={rates[key] === null ? rateWaitingText(defaultsState) : undefined}
              onChange={e => setRate(key)(Number(e.target.value) || 0)}
            />
          </div>
        ))}
      </div>

      <div>
        <label className="nwi-label">Notes</label>
        <textarea
          className="nwi-input text-sm w-full" rows={2}
          value={notes} disabled={saving}
          onChange={e => setNotes(e.target.value)}
          placeholder="What the customer should see"
        />
      </div>

      {/* ── Travel and mileage. HOURS AND MILES ONLY. ──
          Hidden unless the shop bills one of them: an input for something that is
          not charged invites a tech to type hours that are silently dropped.
          Shop supplies has no input - it is a percentage of parts. */}
      {(!extrasLoaded || extrasSettings.billTravel || extrasSettings.billMileage) && (
        <div className="grid grid-cols-2 gap-3 pt-3 border-t border-white/8">
          {(!extrasLoaded || extrasSettings.billTravel) && (
            <label className="block">
              <span className="text-white/50 text-xs">Travel hours</span>
              <input
                type="number" min="0" step="0.1" inputMode="decimal"
                className="nwi-input text-sm w-full mt-1"
                value={travelHours || ''}
                onChange={e => setTravelHours(Math.max(0, Number(e.target.value) || 0))}
              />
            </label>
          )}
          {(!extrasLoaded || extrasSettings.billMileage) && (
            <label className="block">
              <span className="text-white/50 text-xs">Miles</span>
              <input
                type="number" min="0" step="1" inputMode="decimal"
                className="nwi-input text-sm w-full mt-1"
                value={mileageMiles || ''}
                onChange={e => setMileageMiles(Math.max(0, Number(e.target.value) || 0))}
              />
            </label>
          )}
        </div>
      )}

      {/* ── The service call fee: a flat fee, its own line, shown when the shop bills
          one or this quote has one. ── */}
      {showCall && (
        <div className="pt-3 border-t border-white/8">
          <ServiceCallField fee={callFee ?? 0} tax={callState.settings.tax} taxFrom="settings" loaded={callState.loaded} onFee={setCallFee} disabled={saving} />
        </div>
      )}

      <div className="pt-3 border-t border-white/8">
        <TaxExemptionField value={exDraft} onChange={setExDraft} disabled={saving} testId="quote-tax-exemption" />
        <DiscountEditor value={discountDraft} onChange={setDiscountDraft}
          applied={docMoney.discount} error={docMoney.discountError} />
      </div>

      {/* ── Totals: the shared calculator's answer in the shared rows - the same rows the
          quote editor and the work order print (lib/document-totals). ── */}
      <div className="pt-3 border-t border-white/8">
        {seeded
          ? <DocumentTotals money={docMoney} markupText={`${markupPct}%`} laborHours={laborHours} taxPct={taxPct} />
          : <p className="text-white/40 text-sm" data-testid="quote-rates-waiting">
              {defaultsState.failed ? 'Your shop settings did not load - totals cannot be shown. Reload the page.' : 'Loading your labor rate, markup and tax…'}
            </p>}
      </div>

      {error && <p className="text-danger text-xs">{error}</p>}

      <div className="flex gap-2">
        <button
          onClick={submit} disabled={saving || !seeded}
          className="px-5 py-2 bg-orange hover:bg-orange-hover disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
        >
          {saving ? 'Creating…' : 'Create Quote'}
        </button>
        <button
          onClick={onCancel} disabled={saving}
          className="px-5 py-2 border border-white/15 text-white/60 hover:text-white text-sm rounded-lg transition-colors"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
