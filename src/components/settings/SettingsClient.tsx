'use client'

import { useState, useRef, useCallback } from 'react'
import { PAYMENT_TERMS, PAYMENT_TERMS_LABEL, DEFAULT_PAYMENT_TERMS } from '@/lib/hd/payment-terms'
import TaxSettingsFields from '@/components/settings/TaxSettingsFields'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import ShareBookingModal from '@/components/ShareBookingModal'
import DetailerPricingEditor, { type PricingRow } from '@/components/detailer/DetailerPricingEditor'
import MechanicServicesEditor from '@/components/settings/MechanicServicesEditor'
import type { AdjustmentPreset } from '@/types/financials'
import ExportButton from '@/components/settings/ExportButton'
import {
  BILLING_METHODS, billingMethodFrom, methodShows, togglesFor, type BillingMethod, type ServiceCallTax,
} from '@/lib/service-call'

const BOOKING_BASE = 'https://tools.nationalwrenchindex.com/book'

const DEFAULT_SMS = "Hey, thanks for reaching out! Easiest way to book your service is this link — pick any time that works for you and I'll get it on the calendar. {booking_url}"
const DEFAULT_EMAIL_SUBJECT = 'Book your service with {business_name}'
const DEFAULT_EMAIL_BODY =
  'Hi there,\n\nThanks for reaching out about your vehicle. The easiest way to get on the schedule is to use my online booking page — you can pick any available time that works for you, and I\'ll confirm the appointment right away.\n\nBook here: {booking_url}\n\nLooking forward to helping you out.\n\n— {tech_name}\n{business_name}'

const SHARE_VARS = ['{booking_url}', '{business_name}', '{tech_name}', '{first_name}']

interface ShareTemplates {
  share_sms_template:  string
  share_email_subject: string
  share_email_body:    string
}

// ─── Template editor card ─────────────────────────────────────────────────────

function TemplateEditor({
  label,
  badge,
  showSubject,
  subject,
  body,
  onSubjectChange,
  onBodyChange,
  onSave,
  saving,
}: {
  label:          string
  badge:          string
  showSubject:    boolean
  subject:        string
  body:           string
  onSubjectChange:(v: string) => void
  onBodyChange:   (v: string) => void
  onSave:         () => void
  saving:         boolean
}) {
  const bodyRef = useRef<HTMLTextAreaElement>(null)

  function insertVar(v: string) {
    const el = bodyRef.current
    if (!el) { onBodyChange(body + v); return }
    const start = el.selectionStart ?? body.length
    const end   = el.selectionEnd   ?? body.length
    onBodyChange(body.slice(0, start) + v + body.slice(end))
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(start + v.length, start + v.length)
    })
  }

  return (
    <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className={`inline-flex rounded-full px-2.5 py-0.5 text-[10px] font-semibold border ${badge}`}>
            {label}
          </span>
        </div>
        <span className="text-white/25 text-xs">{body.length} chars</span>
      </div>

      {showSubject && (
        <div>
          <label className="nwi-label">Email Subject</label>
          <input
            className="nwi-input"
            value={subject}
            onChange={e => onSubjectChange(e.target.value)}
            placeholder="Book your service with {business_name}"
          />
        </div>
      )}

      <div>
        <label className="nwi-label">Message Body</label>
        <textarea
          ref={bodyRef}
          rows={showSubject ? 6 : 3}
          className="nwi-input resize-none"
          value={body}
          onChange={e => onBodyChange(e.target.value)}
        />
        <div className="flex flex-wrap gap-1.5 mt-2">
          {SHARE_VARS.map(v => (
            <button
              key={v}
              type="button"
              onClick={() => insertVar(v)}
              className="text-[10px] rounded-full border border-[#333] text-white/50 hover:text-white hover:border-white/30 px-2 py-0.5 transition-colors"
            >
              {v}
            </button>
          ))}
        </div>
      </div>

      <button
        onClick={onSave}
        disabled={saving}
        className="px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
      >
        {saving ? 'Saving…' : 'Save Template'}
      </button>
    </div>
  )
}

// ─── Main ─────────────────────────────────────────────────────────────────────

/** The travel / mileage / shop-supplies defaults, as they arrive from profiles. */
export interface ExtrasDefaults {
  bill_travel:           boolean
  travel_rate_per_hour:  number | null
  bill_mileage:          boolean
  mileage_rate_per_mile: number | null
  bill_shop_supplies:    boolean
  shop_supplies_percent: number | null
  shop_supplies_cap:     number | null
}

/** Everything off. A shop that has never set these bills none of them. */
export const EXTRAS_DEFAULTS: ExtrasDefaults = {
  bill_travel: false, travel_rate_per_hour: null,
  bill_mileage: false, mileage_rate_per_mile: null,
  bill_shop_supplies: false, shop_supplies_percent: null, shop_supplies_cap: null,
}

/** LD's service call default (migration 180), as it arrives from profiles. */
export interface ServiceCallDefaults {
  bill_service_call: boolean
  service_call_fee:  number | null
  service_call_tax:  ServiceCallTax
}

/** null/undefined -> '', so a blank input stays distinguishable from a zero. */
function numStr(v: number | null | undefined): string {
  return v == null ? '' : String(v)
}

const BUSINESS_TYPE_LABELS: Record<string, string> = {
  mechanic: 'Mobile Mechanic',
  detailer: 'Mobile Detailer',
}

export default function SettingsClient({
  slug,
  businessName,
  techName,
  businessType = 'mechanic',
  initialTemplates,
  defaultPaymentInstructions: initialPaymentInstr = '',
  initialAverageMpg   = null,
  initialFuelType     = 'gasoline',
  hasQwAccess         = false,
  initialOfferMpi     = false,
  initialLaborRate    = 125,
  initialMarkupPct    = 20,
  initialExtras       = EXTRAS_DEFAULTS,
  initialServiceCall  = null,
  initialAddress      = {},
  initialDefaultTerms = DEFAULT_PAYMENT_TERMS,
  initialDocumentTerms,

  initialPricingRows       = [],
  initialHiddenBookingServices = null,
  initialBillConsumables   = false,
  initialWorkOrdersEnabled = false,
  initialAdjustmentPresets = [] as AdjustmentPreset[],
  initialPhone             = null,
  initialSmsBookingNotif   = true,
  initialCity              = '',
  initialState             = '',
  alreadyListed            = false,
}: {
  slug:                        string | null
  businessName:                string
  techName:                    string
  businessType?:               string
  initialTemplates:            Partial<ShareTemplates>
  defaultPaymentInstructions?: string
  initialAverageMpg?:          number | null
  initialFuelType?:            string
  hasQwAccess?:                boolean
  initialOfferMpi?:            boolean
  initialLaborRate?:           number
  initialMarkupPct?:           number
  initialExtras?:              ExtrasDefaults
  /** Migration 180. Null when it is not applied yet. */
  initialServiceCall?:         ServiceCallDefaults | null
  initialAddress?:             { address_line1?: string | null; address_line2?: string | null; zip?: string | null }
  initialDefaultTerms?:        string
  /** Migration 164. Undefined when it is not applied yet. */
  initialDocumentTerms?:       { warranty_terms: string; customer_supplied_parts_clause: string; pay_link_url: string }

  initialPricingRows?:         PricingRow[]
  /** Migration 195: mechanic services turned off. Null when it is not applied yet. */
  initialHiddenBookingServices?: string[] | null
  initialBillConsumables?:     boolean
  initialWorkOrdersEnabled?:   boolean
  initialAdjustmentPresets?:   AdjustmentPreset[]
  initialPhone?:               string | null
  initialSmsBookingNotif?:     boolean
  initialCity?:                string
  initialState?:               string
  alreadyListed?:              boolean
}) {
  const [shareOpen, setShareOpen] = useState(false)

  const [smsTpl,    setSmsTpl]    = useState(initialTemplates.share_sms_template  || DEFAULT_SMS)
  const [emailSubj, setEmailSubj] = useState(initialTemplates.share_email_subject || DEFAULT_EMAIL_SUBJECT)
  const [emailBody, setEmailBody] = useState(initialTemplates.share_email_body    || DEFAULT_EMAIL_BODY)

  const [paymentInstr,        setPaymentInstr]        = useState(initialPaymentInstr)
  const [savingPaymentInstr,  setSavingPaymentInstr]  = useState(false)
  // The terms block (migration 164): printed on every quote and invoice, recorded onto
  // each one when it is sent or finalized.
  const [docTerms, setDocTerms] = useState(initialDocumentTerms ?? {
    warranty_terms: '', customer_supplied_parts_clause: '', pay_link_url: '',
  })

  const [mpg,         setMpg]         = useState(initialAverageMpg != null ? String(initialAverageMpg) : '')
  const [fuelType,    setFuelType]    = useState(initialFuelType)
  const [savingFuel,  setSavingFuel]  = useState(false)

  const [offerMpi,    setOfferMpi]    = useState(initialOfferMpi)
  const [savingMpi,   setSavingMpi]   = useState(false)

  const [billConsumables,      setBillConsumables]      = useState(initialBillConsumables)
  const [savingBillConsumables, setSavingBillConsumables] = useState(false)
  const router = useRouter()
  const [workOrdersEnabled,    setWorkOrdersEnabled]    = useState(initialWorkOrdersEnabled)
  const [savingWorkOrders,     setSavingWorkOrders]     = useState(false)

  const [smsNotifEnabled,   setSmsNotifEnabled]   = useState(initialSmsBookingNotif)
  const [savingSmsNotif,    setSavingSmsNotif]    = useState(false)
  const [notifPhone,        setNotifPhone]        = useState(initialPhone ?? '')
  const [savingNotifPhone,  setSavingNotifPhone]  = useState(false)

  const [laborRate,     setLaborRate]     = useState(String(initialLaborRate))
  const [markupPct,     setMarkupPct]     = useState(String(initialMarkupPct))

  // Travel, mileage and shop supplies. Strings, not numbers, because '' has to be
  // distinguishable from 0: a blank travel rate means "bill at the labour rate"
  // and 0 means "travel is free", and those are different answers.
  const [billTravel,       setBillTravel]       = useState(initialExtras.bill_travel)
  const [travelRate,       setTravelRate]       = useState(numStr(initialExtras.travel_rate_per_hour))
  const [billMileage,      setBillMileage]      = useState(initialExtras.bill_mileage)
  const [mileageRate,      setMileageRate]      = useState(numStr(initialExtras.mileage_rate_per_mile))
  const [billShopSupplies, setBillShopSupplies] = useState(initialExtras.bill_shop_supplies)
  const [shopSuppliesPct,  setShopSuppliesPct]  = useState(numStr(initialExtras.shop_supplies_percent))
  const [shopSuppliesCap,  setShopSuppliesCap]  = useState(numStr(initialExtras.shop_supplies_cap))

  // The service call fee (migration 180): on/off, amount, and its own tax treatment.
  const callAvailable = initialServiceCall != null
  const [billCall, setBillCall] = useState(initialServiceCall?.bill_service_call ?? false)
  const [callFee,  setCallFee]  = useState(numStr(initialServiceCall?.service_call_fee))
  const [callTax,  setCallTax]  = useState<ServiceCallTax>(initialServiceCall?.service_call_tax ?? 'labor')

  // HOW THE SHOP BILLS FOR GETTING TO THE JOB. The picker SETS the toggles above - it
  // does not replace them - and it opens on whatever the shop has on today, so nothing
  // it bills changes until it picks something else. Shop supplies is not part of it.
  const [method, setMethod] = useState<BillingMethod>(() => billingMethodFrom({
    billServiceCall: initialServiceCall?.bill_service_call ?? false,
    billTravel:      initialExtras.bill_travel,
    billMileage:     initialExtras.bill_mileage,
  }))
  function pickMethod(m: BillingMethod) {
    const t = togglesFor(m)
    setMethod(m)
    setBillTravel(t.billTravel)
    setBillMileage(t.billMileage)
    if (callAvailable) setBillCall(t.billServiceCall)
  }
  const shows = methodShows(method)

  const [savingRates,   setSavingRates]   = useState(false)

  const [adjPresets,     setAdjPresets]     = useState<AdjustmentPreset[]>(initialAdjustmentPresets)
  const [adjEdits,       setAdjEdits]       = useState<{ id: string; name: string; price_cents: number }[]>(
    initialAdjustmentPresets.map(p => ({ id: p.id, name: p.name, price_cents: p.price_cents }))
  )
  const [addingPreset,   setAddingPreset]   = useState(false)
  const [newPresetVals,  setNewPresetVals]  = useState({ name: '', price_cents: 0 })
  const [savingPresets,  setSavingPresets]  = useState(false)

  // Business address (migration 143). city/state are the SAME columns the public
  // directory listing uses — it is one business address, not two.
  const [addr1,         setAddr1]         = useState(initialAddress.address_line1 ?? '')
  const [addr2,         setAddr2]         = useState(initialAddress.address_line2 ?? '')
  const [zip,           setZip]           = useState(initialAddress.zip ?? '')
  const [savingAddress, setSavingAddress] = useState(false)
  const [defaultTerms,  setDefaultTerms]  = useState<string>(initialDefaultTerms)

  const [city,          setCity]          = useState(initialCity)
  const [stateCode,     setStateCode]     = useState(initialState)
  const [listed,        setListed]        = useState(alreadyListed)
  const [publishing,    setPublishing]    = useState(false)
  const [listingError,  setListingError]  = useState<string | null>(null)

  const [savingSMS,   setSavingSMS]   = useState(false)
  const [savingEmail, setSavingEmail] = useState(false)
  const [savedMsg,    setSavedMsg]    = useState<string | null>(null)

  const bookingUrl = slug ? `${BOOKING_BASE}/${slug}` : null

  async function saveTemplates(fields: Partial<ShareTemplates>, done: () => void) {
    try {
      const res = await fetch('/api/user/share-templates', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      })
      if (res.ok) {
        setSavedMsg('Template saved.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* network error - silently fail */ }
    done()
  }

  async function savePaymentInstructions() {
    setSavingPaymentInstr(true)
    try {
      await fetch('/api/user/share-templates', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default_payment_instructions: paymentInstr || null }),
      })
      // The terms go to the profile route, which owns the structured pricing fields.
      const res = await fetch('/api/user/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default_payment_terms: defaultTerms }),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => ({}))
        setSavedMsg((j as { error?: string }).error ?? 'Instructions saved, but the terms were not.')
        setTimeout(() => setSavedMsg(null), 8000)
        setSavingPaymentInstr(false)
        return
      }
      // Its own request, so a missing migration 164 cannot stop the payment terms
      // above from saving. Sent only once 164 is applied (the page knows).
      if (initialDocumentTerms) {
        const r2 = await fetch('/api/user/profile', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(docTerms),
        })
        if (!r2.ok) {
          const j = await r2.json().catch(() => ({}))
          setSavedMsg((j as { error?: string }).error ?? 'Payment terms saved, but the warranty, parts clause and pay link were not.')
          setTimeout(() => setSavedMsg(null), 8000)
          setSavingPaymentInstr(false)
          return
        }
      }
      setSavedMsg('Payment terms and instructions saved.')
      setTimeout(() => setSavedMsg(null), 3000)
    } catch {
      setSavedMsg('Could not reach the server. Nothing was saved.')
      setTimeout(() => setSavedMsg(null), 6000)
    }
    setSavingPaymentInstr(false)
  }

  async function saveBusinessAddress() {
    setSavingAddress(true)
    try {
      const res = await fetch('/api/user/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address_line1: addr1.trim() || null,
          address_line2: addr2.trim() || null,
          city:          city.trim()  || null,
          state:         stateCode.trim() || null,
          zip:           zip.trim()   || null,
        }),
      })
      if (res.ok) {
        setSavedMsg('Business address saved.')
        setTimeout(() => setSavedMsg(null), 3000)
      } else {
        const j = await res.json().catch(() => ({}))
        setSavedMsg((j as { error?: string }).error ?? 'Could not save the business address.')
        setTimeout(() => setSavedMsg(null), 8000)
      }
    } catch {
      setSavedMsg('Could not reach the server. Nothing was saved.')
      setTimeout(() => setSavedMsg(null), 6000)
    }
    setSavingAddress(false)
  }

  async function saveMpiSetting(value: boolean) {
    setSavingMpi(true)
    try {
      const res = await fetch('/api/user/profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ offer_mpi_on_booking: value }),
      })
      if (res.ok) {
        setOfferMpi(value)
        setSavedMsg(value ? '25-Point Inspection enabled on booking page.' : '25-Point Inspection removed from booking page.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* silently fail */ }
    setSavingMpi(false)
  }

  async function saveBillConsumables(value: boolean) {
    setSavingBillConsumables(true)
    try {
      const res = await fetch('/api/user/profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ bill_consumables_separately: value }),
      })
      if (res.ok) {
        setBillConsumables(value)
        setSavedMsg(value ? 'Consumables will appear as separate invoice lines.' : 'Consumable costs absorbed into service price.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* silently fail */ }
    setSavingBillConsumables(false)
  }

  // Turning this on makes the Work Orders nav item and its routes appear. The flag is
  // read server-side wherever AppNav renders, so refresh() is what stops the nav from
  // looking stuck until the next navigation.
  async function saveWorkOrdersEnabled(value: boolean) {
    setSavingWorkOrders(true)
    try {
      const res = await fetch('/api/user/profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ work_orders_enabled: value }),
      })
      if (res.ok) {
        setWorkOrdersEnabled(value)
        setSavedMsg(value ? 'Work orders enabled.' : 'Work orders disabled.')
        setTimeout(() => setSavedMsg(null), 3000)
        router.refresh()
      }
    } catch { /* silently fail */ }
    setSavingWorkOrders(false)
  }

  async function saveSmsNotifSetting(value: boolean) {
    setSavingSmsNotif(true)
    try {
      const res = await fetch('/api/user/profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ sms_booking_notifications_enabled: value }),
      })
      if (res.ok) {
        setSmsNotifEnabled(value)
        setSavedMsg(value ? 'Booking SMS notifications enabled.' : 'Booking SMS notifications disabled.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* silently fail */ }
    setSavingSmsNotif(false)
  }

  async function saveNotifPhone() {
    setSavingNotifPhone(true)
    try {
      const res = await fetch('/api/user/profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ phone: notifPhone.trim() || null }),
      })
      if (res.ok) {
        setSavedMsg('Phone number saved.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* silently fail */ }
    setSavingNotifPhone(false)
  }

  // Saves city/state, then publishes the free directory listing. Existing
  // mechanics onboarded before city/state existed, so this is their path onto
  // nationalwrenchindex.com.
  async function publishListing() {
    setListingError(null)
    if (!city.trim())              { setListingError('Enter your city.'); return }
    if (stateCode.trim().length !== 2) { setListingError('Enter your 2-letter state code.'); return }

    setPublishing(true)
    try {
      const saveRes = await fetch('/api/user/profile', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ city: city.trim(), state: stateCode.trim() }),
      })
      if (!saveRes.ok) {
        const j = (await saveRes.json().catch(() => ({}))) as { error?: string }
        setListingError(j.error ?? 'Could not save your location.')
        setPublishing(false)
        return
      }

      const res  = await fetch('/api/onboarding/complete', { method: 'POST' })
      const json = (await res.json()) as { published?: boolean; reason?: string }

      if (json.published || json.reason === 'already_listed') {
        setListed(true)
        setSavedMsg('Your directory listing is now live at nationalwrenchindex.com')
        setTimeout(() => setSavedMsg(null), 5000)
      } else if (json.reason === 'publishing_disabled') {
        setListingError('Directory publishing is not switched on yet. Your location was saved.')
      } else {
        setListingError('Location saved, but the listing could not be created. Try again shortly.')
      }
    } catch {
      setListingError('Something went wrong. Please try again.')
    }
    setPublishing(false)
  }

  async function savePricingRates() {
    setSavingRates(true)
    try {
      const lr = parseFloat(laborRate)
      const mp = parseFloat(markupPct)

      if (isNaN(lr) || lr < 0) { setSavedMsg('Enter a valid labor rate.'); setTimeout(() => setSavedMsg(null), 3000); setSavingRates(false); return }
      if (isNaN(mp) || mp < 0) { setSavedMsg('Enter a valid markup %.'); setTimeout(() => setSavedMsg(null), 3000); setSavingRates(false); return }

      // '' means "not set" and must be sent as null, never coerced to 0.
      const optNum = (s: string): number | null => {
        const t = s.trim()
        if (!t) return null
        const n = Number(t)
        return Number.isFinite(n) && n >= 0 ? n : null
      }
      if (billMileage && optNum(mileageRate) == null) {
        setSavedMsg('Enter a mileage rate, or switch mileage billing off.')
        setTimeout(() => setSavedMsg(null), 4000); setSavingRates(false); return
      }
      if (billShopSupplies && optNum(shopSuppliesPct) == null) {
        setSavedMsg('Enter a shop supplies percentage, or switch it off.')
        setTimeout(() => setSavedMsg(null), 4000); setSavingRates(false); return
      }
      if (callAvailable && billCall && optNum(callFee) == null) {
        setSavedMsg('Enter a service call fee, or pick drive time and mileage.')
        setTimeout(() => setSavedMsg(null), 4000); setSavingRates(false); return
      }

      const res = await fetch('/api/user/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          default_labor_rate:           lr,
          default_parts_markup_percent: mp,
          // default_tax_percent is NOT written here any more. Sales tax moved to its
          // own section below, which writes tax_rate_parts / tax_rate_labor. Two
          // writers for one rate is how the two drift apart.
          bill_travel:            billTravel,
          travel_rate_per_hour:   optNum(travelRate),
          bill_mileage:           billMileage,
          mileage_rate_per_mile:  optNum(mileageRate),
          bill_shop_supplies:     billShopSupplies,
          shop_supplies_percent:  optNum(shopSuppliesPct),
          shop_supplies_cap:      optNum(shopSuppliesCap),
          // Migration 180. Not sent before it is applied, so the rest still saves.
          ...(callAvailable ? {
            bill_service_call: billCall,
            service_call_fee:  optNum(callFee),
            service_call_tax:  callTax,
          } : {}),
        }),
      })
      if (res.ok) {
        setSavedMsg('Pricing defaults saved.')
        setTimeout(() => setSavedMsg(null), 3000)
      } else {
        // Was a bare `if (res.ok)` with no else: pressing Save on a rejected
        // request did nothing at all on screen, so a shop could not tell a failed
        // save from a successful one.
        const j = await res.json().catch(() => ({}))
        setSavedMsg((j as { error?: string }).error ?? 'Could not save pricing defaults.')
        setTimeout(() => setSavedMsg(null), 8000)
      }
    } catch {
      setSavedMsg('Could not reach the server. Nothing was saved.')
      setTimeout(() => setSavedMsg(null), 6000)
    }
    setSavingRates(false)
  }

  async function saveAdjPresets() {
    setSavingPresets(true)
    try {
      const committed = adjEdits.filter(e => e.name.trim().length > 0)
      // Flush any preset still in the "Add" form that wasn't confirmed with the Add button
      const flushed = (addingPreset && newPresetVals.name.trim())
        ? [{ name: newPresetVals.name.trim(), price_cents: newPresetVals.price_cents }]
        : []
      const rows = [
        ...committed.map((e, i) => ({ name: e.name.trim(), price_cents: e.price_cents, sort_order: i })),
        ...flushed.map((p, j) => ({ name: p.name, price_cents: p.price_cents, sort_order: committed.length + j })),
      ]
      const res  = await fetch('/api/detailer-adjustments', {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ presets: rows }),
      })
      const json = res.ok ? await res.json() : null
      if (res.ok && json?.presets) {
        setAdjPresets(json.presets)
        setAdjEdits(json.presets.map((p: AdjustmentPreset) => ({ id: p.id, name: p.name, price_cents: p.price_cents })))
        setAddingPreset(false)
        setNewPresetVals({ name: '', price_cents: 0 })
        setSavedMsg('Adjustment presets saved.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* silently fail */ }
    setSavingPresets(false)
  }

  async function saveFuelSettings() {
    setSavingFuel(true)
    try {
      const body: Record<string, unknown> = { fuel_type: fuelType }
      if (mpg.trim() === '') {
        body.average_mpg = null
      } else {
        const n = parseFloat(mpg)
        if (isNaN(n) || n <= 0) {
          setSavedMsg('Enter a valid MPG (e.g. 18).')
          setTimeout(() => setSavedMsg(null), 3000)
          setSavingFuel(false)
          return
        }
        body.average_mpg = n
      }
      const res = await fetch('/api/user/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (res.ok) {
        setSavedMsg('Vehicle & fuel settings saved.')
        setTimeout(() => setSavedMsg(null), 3000)
      }
    } catch { /* silently fail */ }
    setSavingFuel(false)
  }

  return (
    <div className="space-y-8">

      {savedMsg && (
        <div className="alert-success" role="status" aria-live="polite">{savedMsg}</div>
      )}

      {/* ── Directory Listing ── */}
      {businessType !== 'hd_tech' && (
        <section>
          <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Directory Listing</p>
          <p className="text-white/40 text-xs mb-4">
            Your free listing on nationalwrenchindex.com — no lead fees, no middleman.
          </p>
          <div className="nwi-card space-y-4">
            {listed ? (
              <div className="flex items-start gap-3">
                <div className="w-5 h-5 bg-success rounded-full flex items-center justify-center flex-shrink-0 mt-0.5">
                  <svg className="w-3 h-3 text-white" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                  </svg>
                </div>
                <div>
                  <p className="text-white text-sm font-semibold">Your listing is live</p>
                  <p className="text-white/40 text-xs mt-0.5">
                    Customers near {city || 'you'} can find you at nationalwrenchindex.com
                  </p>
                </div>
              </div>
            ) : (
              <>
                <p className="text-white/60 text-sm">
                  Add your city and state to get listed. Customers searching your area will
                  find you and book directly.
                </p>
                <div className="flex gap-3">
                  <div className="flex-1">
                    <label htmlFor="listingCity" className="nwi-label">City</label>
                    <input
                      id="listingCity"
                      type="text"
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      placeholder="Dallas"
                      className="nwi-input"
                    />
                  </div>
                  <div className="w-28">
                    <label htmlFor="listingState" className="nwi-label">State</label>
                    <input
                      id="listingState"
                      type="text"
                      maxLength={2}
                      value={stateCode}
                      onChange={(e) => setStateCode(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))}
                      placeholder="TX"
                      className="nwi-input"
                    />
                  </div>
                </div>
                {listingError && (
                  <p className="text-danger text-xs" role="alert">{listingError}</p>
                )}
                <button
                  type="button"
                  onClick={publishListing}
                  disabled={publishing}
                  className="btn-primary w-full disabled:opacity-50"
                >
                  {publishing ? 'PUBLISHING…' : 'PUBLISH MY FREE LISTING'}
                </button>
              </>
            )}
          </div>
        </section>
      )}

      {/* ── Business Info ── */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-4">Business Info</p>
        <div className="nwi-card space-y-4">
          <div>
            <p className="nwi-label">Business Name</p>
            <p className="text-white text-sm">{businessName || '—'}</p>
          </div>
          <div>
            <p className="nwi-label">Your Name</p>
            <p className="text-white text-sm">{techName || '—'}</p>
          </div>
          <div>
            <p className="nwi-label">Business Type</p>
            <p className="text-white text-sm">{BUSINESS_TYPE_LABELS[businessType] ?? 'Mobile Mechanic'}</p>
            <p className="text-white/30 text-xs mt-0.5">Contact support to change your business type.</p>
          </div>
          <div>
            <p className="nwi-label">Booking URL</p>
            {bookingUrl ? (
              <p className="text-white/70 text-sm break-all">{bookingUrl}</p>
            ) : (
              <p className="text-white/30 text-sm">Not set —{' '}
                <a href="/onboarding" className="text-[#FF6600] hover:text-[#FF8533] underline">complete onboarding</a>
              </p>
            )}
          </div>

          <div className="pt-2 border-t border-[#333] flex flex-col sm:flex-row gap-3">
            <button
              onClick={() => setShareOpen(true)}
              aria-label="Share your booking link"
              className="flex items-center justify-center gap-2 bg-[#FF6600] hover:bg-[#E55A00] text-white font-condensed font-bold text-base tracking-wide rounded-xl px-6 py-3 transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24">
                <circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>
                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>
              </svg>
              Share My Booking Link
            </button>
            {bookingUrl && (
              <a
                href={`/book/${slug}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 border border-[#333] hover:border-white/20 text-white/50 hover:text-white font-condensed font-bold text-base rounded-xl px-5 py-3 transition-colors"
              >
                Preview Page
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/>
                </svg>
              </a>
            )}
          </div>
        </div>
      </section>

      {/* ── Share Link Templates ── */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Share Link Templates</p>
        <p className="text-white/30 text-xs mb-4">
          Customize the messages sent when you share your booking link via SMS or email.
        </p>

        <div className="space-y-4">
          <TemplateEditor
            label="SMS Template"
            badge="bg-orange/15 text-orange border-orange/30"
            showSubject={false}
            subject=""
            body={smsTpl}
            onSubjectChange={() => {}}
            onBodyChange={setSmsTpl}
            onSave={() => {
              setSavingSMS(true)
              saveTemplates({ share_sms_template: smsTpl }, () => setSavingSMS(false))
            }}
            saving={savingSMS}
          />

          <TemplateEditor
            label="Email Template"
            badge="bg-blue/15 text-blue-light border-blue/30"
            showSubject={true}
            subject={emailSubj}
            body={emailBody}
            onSubjectChange={setEmailSubj}
            onBodyChange={setEmailBody}
            onSave={() => {
              setSavingEmail(true)
              saveTemplates({ share_email_subject: emailSubj, share_email_body: emailBody }, () => setSavingEmail(false))
            }}
            saving={savingEmail}
          />
        </div>
      </section>

      {/* ── Business Address ──
          profiles had city and state and nothing else, so the shop block on a
          customer's invoice could print "Winston-Salem, NC" and no more.
          city and state are the SAME columns the directory listing uses, because
          it is one business address — editing here changes both, which is right. */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Business Address</p>
        <p className="text-white/30 text-xs mb-4">
          Printed at the top of every invoice, quote and work order your customers see.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-4">
          <div>
            <label className="nwi-label">Street Address</label>
            <input className="nwi-input text-sm w-full" placeholder="2140 Fiddlers Ct"
              value={addr1} onChange={e => setAddr1(e.target.value)} />
          </div>
          <div>
            <label className="nwi-label">Suite / Unit (optional)</label>
            <input className="nwi-input text-sm w-full" placeholder="Suite B"
              value={addr2} onChange={e => setAddr2(e.target.value)} />
          </div>
          <div className="grid grid-cols-[1fr_72px_110px] gap-3">
            <div>
              <label className="nwi-label">City</label>
              <input className="nwi-input text-sm w-full" placeholder="Winston-Salem"
                value={city} onChange={e => setCity(e.target.value)} />
            </div>
            <div>
              <label className="nwi-label">State</label>
              <input className="nwi-input text-sm w-full" maxLength={2} placeholder="NC"
                value={stateCode}
                onChange={e => setStateCode(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))} />
            </div>
            <div>
              <label className="nwi-label">ZIP</label>
              <input className="nwi-input text-sm w-full" placeholder="27107"
                value={zip} onChange={e => setZip(e.target.value)} />
            </div>
          </div>
          <button
            onClick={saveBusinessAddress}
            disabled={savingAddress}
            className="px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
          >
            {savingAddress ? 'Saving…' : 'Save Business Address'}
          </button>
          <p className="text-white/30 text-[11px]">
            City and state are shared with your public directory listing.
          </p>
        </div>
      </section>

      {/* ── Default Payment Instructions + Terms ── */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Payment Terms &amp; Instructions</p>
        <p className="text-white/30 text-xs mb-4">
          Pre-filled into each invoice when you finalize it. Edit per-invoice in the invoice view.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-4">
          {/* The business default. Per-invoice override lives on the invoice. */}
          <div>
            <label className="nwi-label">Default Payment Terms</label>
            <select
              className="nwi-input text-sm w-full"
              value={defaultTerms}
              onChange={e => setDefaultTerms(e.target.value)}
            >
              {PAYMENT_TERMS.map(t => (
                <option key={t} value={t}>{PAYMENT_TERMS_LABEL[t]}</option>
              ))}
            </select>
            <p className="text-white/30 text-[11px] mt-1">
              Sets the due date on new invoices. Due on receipt is past due the day after you send it.
            </p>
          </div>
          <div>
            <label className="nwi-label">How to pay - remit address and instructions</label>
            <textarea
              rows={6}
              className="nwi-input resize-y text-sm w-full"
              placeholder="Payment accepted via Venmo (@username), Zelle (your-phone), Cash App ($cashtag), or cash. Checks payable to Your Shop LLC, 123 Main St, City, ST 00000."
              value={paymentInstr}
              onChange={e => setPaymentInstr(e.target.value)}
            />
          </div>

          {/* ── The terms block (spec 2.8) ── */}
          {initialDocumentTerms ? (
            <>
              <div>
                <label className="nwi-label">Pay link (optional)</label>
                <input
                  type="url" inputMode="url"
                  className="nwi-input text-sm w-full"
                  placeholder="https://pay.example.com/your-shop"
                  value={docTerms.pay_link_url}
                  onChange={e => setDocTerms(t => ({ ...t, pay_link_url: e.target.value }))}
                />
                <p className="text-white/30 text-[11px] mt-1">
                  A Square, Stripe, PayPal or other https:// payment page. Printed under How to pay.
                </p>
              </div>
              <div>
                <label className="nwi-label">Warranty terms</label>
                <textarea
                  rows={3}
                  className="nwi-input resize-y text-sm w-full"
                  placeholder="90 days / 4,000 miles on workmanship. Parts carry the manufacturer's warranty."
                  value={docTerms.warranty_terms}
                  onChange={e => setDocTerms(t => ({ ...t, warranty_terms: e.target.value }))}
                />
              </div>
              <div>
                <label className="nwi-label">Customer-supplied parts</label>
                <textarea
                  rows={3}
                  className="nwi-input resize-y text-sm w-full"
                  placeholder="Parts supplied by the customer are installed without warranty. If a customer-supplied part fails or is incorrect, re-diagnosis and re-installation are billable."
                  value={docTerms.customer_supplied_parts_clause}
                  onChange={e => setDocTerms(t => ({ ...t, customer_supplied_parts_clause: e.target.value }))}
                />
              </div>
              <p className="text-white/30 text-[11px]">
                Printed in the Terms block of every quote and invoice. Each document keeps the terms
                in force when it was sent or finalized - changing them here does not rewrite a
                document a customer already has.
              </p>
            </>
          ) : (
            <p className="text-white/40 text-xs">
              Warranty terms, a customer-supplied parts clause and a pay link need migration 164
              applied first.
            </p>
          )}
          <button
            onClick={savePaymentInstructions}
            disabled={savingPaymentInstr}
            className="px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
          >
            {savingPaymentInstr ? 'Saving…' : 'Save Default Instructions'}
          </button>
        </div>
      </section>

      {/* ── Mechanic: Booking Page Services ── */}
      {businessType === 'mechanic' && (
        <section>
          <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Booking Page Services</p>
          <p className="text-white/30 text-xs mb-4">
            Toggle services on or off. Customers will only see services you have turned on. Your own scheduler still lists every service.
          </p>
          <MechanicServicesEditor initialHidden={initialHiddenBookingServices} />
        </section>
      )}

      {/* ── Detailer: Service Pricing ── */}
      {businessType === 'detailer' && (
        <section>
          <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Detailer Services &amp; Pricing</p>
          <p className="text-white/30 text-xs mb-4">
            Toggle services on or off and set your base prices per vehicle type. Customers will only see services you have turned on.
          </p>
          <DetailerPricingEditor
            initialRows={initialPricingRows}
            onSave={async (rows) => {
              const res = await fetch('/api/detailer-pricing', {
                method:  'PUT',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ rows }),
              })
              if (!res.ok) throw new Error('Failed to save pricing')
            }}
            saveLabel="Save Detailer Pricing"
          />
        </section>
      )}

      {/* ── Detailer: Adjustment Presets ── */}
      {businessType === 'detailer' && (
        <section>
          <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Adjustment Presets</p>
          <p className="text-white/30 text-xs mb-4">
            Quick-add chips shown when building a quote. Negative amounts are discounts.
          </p>
          <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-3">
            {adjEdits.map((p, i) => (
              <div key={p.id || i} className="flex items-center gap-2">
                <input
                  className="nwi-input text-sm flex-1"
                  placeholder="Name"
                  value={p.name}
                  onChange={e => setAdjEdits(prev => prev.map((x, j) => j === i ? { ...x, name: e.target.value } : x))}
                />
                <div className="relative w-32">
                  <input
                    type="number" step={1}
                    className="nwi-input text-sm w-full pl-6"
                    placeholder="0.00"
                    value={(p.price_cents / 100).toFixed(2)}
                    onChange={e => setAdjEdits(prev => prev.map((x, j) => j === i ? { ...x, price_cents: Math.round((Number(e.target.value) || 0) * 100) } : x))}
                  />
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">$</span>
                </div>
                <button
                  onClick={() => setAdjEdits(prev => prev.filter((_, j) => j !== i))}
                  className="p-2 text-white/25 hover:text-danger transition-colors rounded flex-shrink-0"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                  </svg>
                </button>
              </div>
            ))}

            {addingPreset ? (
              <div className="flex items-center gap-2 pt-1">
                <input
                  autoFocus
                  className="nwi-input text-sm flex-1"
                  placeholder="Preset name"
                  value={newPresetVals.name}
                  onChange={e => setNewPresetVals(v => ({ ...v, name: e.target.value }))}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && newPresetVals.name.trim()) {
                      setAdjEdits(prev => [...prev, { id: `new-${Date.now()}`, name: newPresetVals.name.trim(), price_cents: newPresetVals.price_cents }])
                      setNewPresetVals({ name: '', price_cents: 0 })
                      setAddingPreset(false)
                    }
                  }}
                />
                <div className="relative w-32">
                  <input
                    type="number" step={1}
                    className="nwi-input text-sm w-full pl-6"
                    placeholder="0.00"
                    value={(newPresetVals.price_cents / 100).toFixed(2)}
                    onChange={e => setNewPresetVals(v => ({ ...v, price_cents: Math.round((Number(e.target.value) || 0) * 100) }))}
                  />
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">$</span>
                </div>
                <div className="flex gap-1.5 flex-shrink-0">
                  <button
                    onClick={() => {
                      if (!newPresetVals.name.trim()) return
                      setAdjEdits(prev => [...prev, { id: `new-${Date.now()}`, name: newPresetVals.name.trim(), price_cents: newPresetVals.price_cents }])
                      setNewPresetVals({ name: '', price_cents: 0 })
                      setAddingPreset(false)
                    }}
                    className="px-3 py-1.5 bg-orange hover:bg-orange-hover text-white text-xs font-semibold rounded-lg transition-colors"
                  >Add</button>
                  <button
                    onClick={() => { setAddingPreset(false); setNewPresetVals({ name: '', price_cents: 0 }) }}
                    className="px-3 py-1.5 border border-white/15 text-white/50 hover:text-white text-xs rounded-lg transition-colors"
                  >Cancel</button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => setAddingPreset(true)}
                className="flex items-center gap-2 text-white/40 hover:text-orange text-xs transition-colors pt-1"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                  <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
                </svg>
                Add Preset
              </button>
            )}

            <button
              onClick={saveAdjPresets}
              disabled={savingPresets}
              className="mt-2 px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
            >
              {savingPresets ? 'Saving…' : 'Save Adjustment Presets'}
            </button>
          </div>
        </section>
      )}

      {/* ── Pricing & Rates (mechanic only) ── */}
      {businessType !== 'detailer' && (
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Pricing &amp; Rates</p>
        <p className="text-white/30 text-xs mb-4">
          Default values pre-filled in QuickWrench quotes and MPI-generated quotes. Edit per-quote any time.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-4">
          <div>
            <label className="nwi-label">Labor Rate ($/hr)</label>
            <input
              type="number"
              min="0"
              max="9999"
              step="1"
              className="nwi-input text-sm w-full"
              placeholder="125"
              value={laborRate}
              onChange={e => setLaborRate(e.target.value)}
            />
          </div>
          <div>
            <label className="nwi-label">Parts Markup (%)</label>
            <input
              type="number"
              min="0"
              max="999"
              step="1"
              className="nwi-input text-sm w-full"
              placeholder="20"
              value={markupPct}
              onChange={e => setMarkupPct(e.target.value)}
            />
          </div>
          {/* ── Travel, mileage and shop supplies ──
              In this box rather than their own section, because they are the same
              decision a shop makes once: what do I charge, and at what rate. Each
              is off by default — a shop that does not bill travel sees zero and
              nothing prints on the document. */}
          <div className="pt-2 border-t border-white/10 space-y-4">
            <p className="text-white/40 text-xs uppercase tracking-widest">Travel, Mileage &amp; Supplies</p>

            {/* ── How you bill for getting to the job ── */}
            <fieldset className="space-y-2" data-testid="billing-method">
              <legend className="text-white/80 text-sm mb-1">How do you bill for getting to the job?</legend>
              {BILLING_METHODS.map(m => {
                const needs180 = !callAvailable && m.value !== 'drive_time'
                return (
                  <label key={m.value} className={`flex items-start gap-2.5 ${needs180 ? 'opacity-40' : 'cursor-pointer'}`}>
                    <input type="radio" name="billing-method" className="mt-0.5" value={m.value}
                      checked={method === m.value} disabled={needs180}
                      onChange={() => pickMethod(m.value)} data-testid={`billing-method-${m.value}`} />
                    <span className="text-white/80 text-sm">
                      {m.label}
                      <span className="block text-white/35 text-xs mt-0.5">{m.hint}</span>
                    </span>
                  </label>
                )
              })}
              {!callAvailable && (
                <p className="text-white/35 text-xs" data-testid="service-call-unavailable">
                  The flat service call fee needs migration 180. Until it is applied, drive time and mileage work as before.
                </p>
              )}
            </fieldset>

            {shows.serviceCall && callAvailable && (
              <div className="grid grid-cols-2 gap-3" data-testid="ld-service-call-settings">
                <div>
                  <label className="nwi-label">Service Call Fee ($)</label>
                  <input
                    type="number" min="0" max="99999" step="0.01"
                    className="nwi-input text-sm w-full"
                    placeholder="0.00"
                    value={callFee}
                    onChange={e => setCallFee(e.target.value)}
                    data-testid="ld-service-call-fee"
                  />
                </div>
                <div>
                  <label className="nwi-label">Tax</label>
                  <select className="nwi-input text-sm w-full" value={callTax}
                    onChange={e => setCallTax(e.target.value === 'none' ? 'none' : 'labor')}
                    data-testid="ld-service-call-tax">
                    <option value="labor">Taxed as labor</option>
                    <option value="none">Not taxed</option>
                  </select>
                </div>
                <p className="col-span-2 text-white/30 text-xs">
                  A flat fee on each new quote, work order and invoice, on its own line. The tech can
                  change or clear it on the job. &quot;Taxed as labor&quot; follows your labor tax setting;
                  check your state&apos;s rule.
                </p>
              </div>
            )}

            {shows.driveTime && (<>
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={billTravel}
                onChange={e => setBillTravel(e.target.checked)} />
              <span className="text-white/80 text-sm">
                Bill travel time
                <span className="block text-white/35 text-xs mt-0.5">
                  Hours × rate, as its own line. Taxed as labor.
                </span>
              </span>
            </label>
            {billTravel && (
              <div>
                <label className="nwi-label">Travel Rate ($/hr)</label>
                <input
                  type="number" min="0" max="9999" step="1"
                  className="nwi-input text-sm w-full"
                  placeholder={laborRate || '125'}
                  value={travelRate}
                  onChange={e => setTravelRate(e.target.value)}
                />
                <p className="text-white/30 text-xs mt-1">
                  Leave blank to bill travel at your labor rate. Enter 0 if travel is free.
                </p>
              </div>
            )}

            <label className="flex items-start gap-2.5 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={billMileage}
                onChange={e => setBillMileage(e.target.checked)} />
              <span className="text-white/80 text-sm">
                Bill mileage
                <span className="block text-white/35 text-xs mt-0.5">
                  Miles × rate, entered by hand. Nothing is calculated from addresses.
                </span>
              </span>
            </label>
            {billMileage && (
              <div>
                <label className="nwi-label">Mileage Rate ($/mile)</label>
                <input
                  type="number" min="0" max="99" step="0.0001"
                  className="nwi-input text-sm w-full"
                  placeholder="0.70"
                  value={mileageRate}
                  onChange={e => setMileageRate(e.target.value)}
                />
              </div>
            )}
            </>)}

            <label className="flex items-start gap-2.5 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={billShopSupplies}
                onChange={e => setBillShopSupplies(e.target.checked)} />
              <span className="text-white/80 text-sm">
                Bill shop supplies
                <span className="block text-white/35 text-xs mt-0.5">
                  A percentage of the parts total only — never labor, travel or mileage.
                  A labor-only job is charged nothing.
                </span>
              </span>
            </label>
            {billShopSupplies && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="nwi-label">Shop Supplies (%)</label>
                  <input
                    type="number" min="0" max="100" step="0.1"
                    className="nwi-input text-sm w-full"
                    placeholder="8"
                    value={shopSuppliesPct}
                    onChange={e => setShopSuppliesPct(e.target.value)}
                  />
                </div>
                <div>
                  <label className="nwi-label">Cap ($, optional)</label>
                  <input
                    type="number" min="0" max="99999" step="1"
                    className="nwi-input text-sm w-full"
                    placeholder="No cap"
                    value={shopSuppliesCap}
                    onChange={e => setShopSuppliesCap(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>

          <button
            onClick={savePricingRates}
            disabled={savingRates}
            className="px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
          >
            {savingRates ? 'Saving…' : 'Save Pricing Defaults'}
          </button>
        </div>
      </section>
      )}

      {/* ── Sales Tax ──
          Its own section rather than a third box inside Pricing Defaults: this is two
          decisions (what is taxed) plus two rates, and it is the setting most likely
          to be wrong for a given state. */}
      {businessType !== 'detailer' && (
      <section className="nwi-card">
        <p className="font-condensed font-bold text-white text-lg tracking-wide mb-1">SALES TAX</p>
        <p className="text-white/40 text-xs mb-4">What you charge tax on, and at what rate.</p>
        <TaxSettingsFields variant="ld" />
      </section>
      )}

      {/* ── Vehicle & Fuel Tracking (mechanic only) ── */}
      {businessType !== 'detailer' && (
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Vehicle &amp; Fuel Tracking</p>
        <p className="text-white/30 text-xs mb-4">
          Used to auto-calculate fuel cost per job when you mark invoices as paid. Enter miles driven at payment time.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-4">
          <div>
            <label className="nwi-label">Average MPG</label>
            <input
              type="number"
              min="1"
              max="200"
              step="0.1"
              className="nwi-input text-sm w-full"
              placeholder="e.g. 18"
              value={mpg}
              onChange={e => setMpg(e.target.value)}
            />
            <p className="text-white/30 text-xs mt-1.5">
              Your work vehicle&apos;s average fuel economy. Used to calculate per-job fuel costs when you mark invoices as paid.
            </p>
          </div>
          <div>
            <label className="nwi-label">Fuel Type</label>
            <select
              className="nwi-input text-sm w-full"
              value={fuelType}
              onChange={e => setFuelType(e.target.value)}
            >
              <option value="gasoline">Gasoline</option>
              <option value="diesel">Diesel</option>
            </select>
            <p className="text-white/30 text-xs mt-1.5">Affects which current fuel price is used in the calculation.</p>
          </div>
          <button
            onClick={saveFuelSettings}
            disabled={savingFuel}
            className="px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
          >
            {savingFuel ? 'Saving…' : 'Save Vehicle Settings'}
          </button>
        </div>
      </section>
      )}

      {/* ── QuickWrench: 25-Point Inspection (mechanic only) ── */}
      {businessType !== 'detailer' && (
        hasQwAccess ? (
          <section>
            <p className="text-white/40 text-xs uppercase tracking-widest mb-1">QuickWrench — 25-Point Inspection</p>
            <p className="text-white/30 text-xs mb-4">
              When enabled, customers will see a checkbox on your booking page to add the 25-point inspection.
              This adds 0.5 labor hours to their invoice. You can waive the charge per-job.
            </p>
            <div className="rounded-xl border border-[#333] bg-[#222] p-5">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-white text-sm font-medium">Offer 25-Point Inspection on Booking Page</p>
                  <p className="text-white/40 text-xs mt-1">
                    {offerMpi ? 'Customers will see the inspection add-on checkbox.' : 'Inspection add-on is hidden from your booking page.'}
                  </p>
                </div>
                <button
                  disabled={savingMpi}
                  onClick={() => saveMpiSetting(!offerMpi)}
                  aria-pressed={offerMpi}
                  className={`relative inline-flex h-7 w-12 flex-shrink-0 cursor-pointer rounded-full border-2 transition-colors duration-200 focus:outline-none disabled:opacity-50 ${
                    offerMpi ? 'border-[#FF6600] bg-[#FF6600]' : 'border-[#444] bg-[#333]'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                      offerMpi ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
              <p className={`mt-3 text-xs font-semibold ${offerMpi ? 'text-success' : 'text-white/30'}`}>
                {offerMpi ? 'YES — Offering on booking page' : 'NO — Not offering'}
              </p>
            </div>
          </section>
        ) : (
          <section>
            <p className="text-white/40 text-xs uppercase tracking-widest mb-1">QuickWrench — 25-Point Inspection</p>
            <div className="rounded-xl border border-[#333] bg-[#222]/50 p-5 flex items-center gap-4 opacity-60">
              <div className="flex-1">
                <p className="text-white/50 text-sm font-medium">Offer 25-Point Inspection on Booking Page</p>
                <p className="text-white/30 text-xs mt-1">Available on QuickWrench ($69/mo) and Elite ($99/mo) plans.</p>
              </div>
              <a
                href="/billing"
                className="flex-shrink-0 px-4 py-2 bg-[#FF6600] hover:bg-[#E55A00] text-white font-condensed font-bold text-xs rounded-lg transition-colors"
              >
                Upgrade
              </a>
            </div>
          </section>
        )
      )}

      {/* ── Bill Consumables Separately (detailer only) ── */}
      {businessType === 'detailer' && (
        <section>
          <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Inventory &amp; Consumables</p>
          <p className="text-white/30 text-xs mb-4">
            When enabled, products used per job appear as separate line items on invoices visible to the customer.
            When disabled (default), consumable costs are absorbed into your service price — P&amp;L tracking is unaffected.
          </p>
          <div className="rounded-xl border border-[#333] bg-[#222] p-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-white text-sm font-medium">Bill Consumables Separately</p>
                <p className="text-white/40 text-xs mt-1">
                  {billConsumables
                    ? 'Products like ceramic coating, wax, etc. will show as separate invoice line items.'
                    : 'Consumable costs are absorbed into your service price (default).'}
                </p>
              </div>
              <button
                disabled={savingBillConsumables}
                onClick={() => saveBillConsumables(!billConsumables)}
                aria-pressed={billConsumables}
                className={`relative inline-flex h-7 w-12 flex-shrink-0 cursor-pointer rounded-full border-2 transition-colors duration-200 focus:outline-none disabled:opacity-50 ${
                  billConsumables ? 'border-[#FF6600] bg-[#FF6600]' : 'border-[#444] bg-[#333]'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                    billConsumables ? 'translate-x-5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
            <p className={`mt-3 text-xs font-semibold ${billConsumables ? 'text-success' : 'text-white/30'}`}>
              {billConsumables ? 'ON — Consumables billed separately' : 'OFF — Absorbed into service price'}
            </p>
          </div>
        </section>
      )}

      {/* ── Work Orders ── */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Work Orders</p>
        <p className="text-white/30 text-xs mb-4">
          Track a job from authorisation through to invoicing, with parts, labor, photos and a PO number.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-white text-sm font-medium">Enable work orders</p>
              <p className="text-white/40 text-xs mt-1">
                For shops and techs who do fleet or commercial work.
              </p>
            </div>
            <button
              type="button"
              onClick={() => saveWorkOrdersEnabled(!workOrdersEnabled)}
              disabled={savingWorkOrders}
              aria-pressed={workOrdersEnabled}
              className={`relative inline-flex h-7 w-12 flex-shrink-0 cursor-pointer rounded-full border-2 transition-colors duration-200 focus:outline-none disabled:opacity-50 ${
                workOrdersEnabled ? 'border-[#FF6600] bg-[#FF6600]' : 'border-[#444] bg-[#333]'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                  workOrdersEnabled ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
        </div>
      </section>

      {/* ── Notifications ── */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Notifications</p>
        <p className="text-white/30 text-xs mb-4">
          Get notified on your phone when a customer books through your public booking link.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-5">

          {/* Toggle */}
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-white text-sm font-medium">Text me when a customer books</p>
              <p className="text-white/40 text-xs mt-1">
                Get an SMS to your phone every time someone books through your public booking link.
              </p>
            </div>
            <button
              disabled={savingSmsNotif}
              onClick={() => saveSmsNotifSetting(!smsNotifEnabled)}
              aria-pressed={smsNotifEnabled}
              className={`relative inline-flex h-7 w-12 flex-shrink-0 cursor-pointer rounded-full border-2 transition-colors duration-200 focus:outline-none disabled:opacity-50 ${
                smsNotifEnabled ? 'border-[#FF6600] bg-[#FF6600]' : 'border-[#444] bg-[#333]'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                  smsNotifEnabled ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
          <p className={`text-xs font-semibold -mt-3 ${smsNotifEnabled ? 'text-success' : 'text-white/30'}`}>
            {smsNotifEnabled ? 'ON — You\'ll receive an SMS on new bookings' : 'OFF — No SMS on new bookings'}
          </p>

          {/* Phone number */}
          <div className="border-t border-[#333] pt-4 space-y-3">
            <div>
              <label className="nwi-label">Your Phone Number</label>
              <input
                type="tel"
                className="nwi-input text-sm w-full"
                placeholder="e.g. 336-555-0144"
                value={notifPhone}
                onChange={e => setNotifPhone(e.target.value)}
              />
              {smsNotifEnabled && !notifPhone.trim() && (
                <p className="mt-2 text-yellow-400/80 text-xs flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                  </svg>
                  Add a phone number to receive booking notifications.
                </p>
              )}
            </div>
            <button
              onClick={saveNotifPhone}
              disabled={savingNotifPhone}
              className="px-5 py-2 bg-[#FF6600] hover:bg-[#E55A00] disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-lg transition-colors"
            >
              {savingNotifPhone ? 'Saving…' : 'Save Phone Number'}
            </button>
          </div>
        </div>
      </section>

      {/* ── Data Export ── */}
      <section>
        <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Your Data</p>
        <p className="text-white/30 text-xs mb-4">
          Download a complete export of all your customers, vehicles, jobs, invoices, expenses, and quotes.
        </p>
        <div className="rounded-xl border border-[#333] bg-[#222] p-5 space-y-4">
          <ExportButton />
          <div className="border-t border-[#333] pt-4">
            <Link
              href="/settings/import"
              className="flex items-center gap-2 text-white/50 hover:text-orange text-xs transition-colors group"
            >
              <svg className="w-3.5 h-3.5 text-white/30 group-hover:text-orange transition-colors" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/>
                <line x1="12" y1="3" x2="12" y2="15"/>
              </svg>
              Switching from another system? Import your existing data →
            </Link>
          </div>
        </div>
      </section>

      <ShareBookingModal
        slug={slug}
        businessName={businessName}
        techName={techName}
        open={shareOpen}
        onClose={() => setShareOpen(false)}
      />
    </div>
  )
}
