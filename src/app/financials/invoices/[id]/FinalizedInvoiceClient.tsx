'use client'

import { useState, useRef, useCallback, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import type { Invoice, MultiJobEntry, ServiceLine, Adjustment, ShopSupplyItem, AdditionalPartItem, AdditionalLaborItem } from '@/types/financials'
import { money } from '@/lib/format'
import { LineDetail } from '@/components/shared/LineItemEditor'
import { segmentedLine, segmentHeading } from '@/lib/invoice-document'
import { extrasDisplayRows, extrasFromDocument } from '@/lib/billable-extras'
import { serviceCallOf } from '@/lib/service-call'
import { discountLabel, parseDiscount } from '@/lib/document-discount'
import { ldVehicleDetailLine } from '@/lib/vehicle-detail'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://tools.nationalwrenchindex.com'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const fmt = (n: number) =>
  money(n)

function fmtDate(s: string | null | undefined, opts?: Intl.DateTimeFormatOptions) {
  if (!s) return '—'
  return new Date(s).toLocaleDateString('en-US', opts ?? { month: 'short', day: 'numeric', year: 'numeric' })
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

// ─── Per-job P&L drill-down row ───────────────────────────────────────────────

function JobBreakdownRow({ j, idx }: { j: MultiJobEntry; idx: number }) {
  const [open, setOpen] = useState(false)
  const partsRev  = j.parts.reduce((s, p) => s + p.unit_price * p.qty, 0)
  const partsCost = j.parts.reduce((s, p) => s + p.unit_cost  * p.qty, 0)
  const laborInc  = j.labor_hours * j.labor_rate
  const jobProfit = round2(partsRev + laborInc - partsCost)
  const profitColor = jobProfit >= 0 ? '#10b981' : '#ef4444'

  return (
    <div className="border border-white/8 rounded-lg overflow-hidden">
      <button
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-white/3 transition-colors"
      >
        <div className="flex items-center gap-2">
          <span className="w-5 h-5 rounded-full bg-success/15 border border-success/25 flex items-center justify-center text-success text-[9px] font-bold flex-shrink-0">
            {idx + 1}
          </span>
          <span className="text-white font-medium text-sm">{j.subtype}</span>
        </div>
        <div className="flex items-center gap-2">
          <span style={{ color: profitColor }} className="font-semibold text-sm">{fmt(jobProfit)}</span>
          <svg
            className={`w-4 h-4 text-white/30 transition-transform ${open ? 'rotate-180' : ''}`}
            fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </div>
      </button>
      {open && (
        <div className="px-4 pb-3 space-y-1.5 border-t border-white/5 pt-3">
          {partsRev > 0 && (
            <div className="flex justify-between text-xs">
              <span className="text-white/40">Parts Revenue</span>
              <span className="text-white/60">{fmt(partsRev)}</span>
            </div>
          )}
          {partsCost > 0 && (
            <div className="flex justify-between text-xs">
              <span className="text-white/40">Parts Cost</span>
              <span className="text-danger/70">−{fmt(partsCost)}</span>
            </div>
          )}
          {laborInc > 0 && (
            <div className="flex justify-between text-xs">
              <span className="text-white/40">Labor ({j.labor_hours}h @ {fmt(j.labor_rate)}/hr)</span>
              <span className="text-white/60">{fmt(laborInc)}</span>
            </div>
          )}
          <div className="flex justify-between text-xs pt-1 border-t border-white/5 font-medium">
            <span className="text-white/50">Job Profit</span>
            <span style={{ color: profitColor }}>{fmt(jobProfit)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Per-job P&L calculation (mirrors API calcBreakdown) ─────────────────────

function calcJobPnL(invoice: import('@/types/financials').Invoice) {
  const sq        = invoice.source_quote
  // The invoice's own column first (migration 142); the quote is the fallback for
  // invoices written before it. A work-order invoice has no source quote, so this
  // used to read 0 and report parts gross profit of exactly zero.
  const markupPct = Number(invoice.parts_markup_percent ?? sq?.parts_markup_percent ?? 0)

  const quotedPartsCost        = Number(invoice.parts_subtotal ?? sq?.parts_subtotal ?? 0)
  const additionalParts        = Array.isArray(invoice.additional_parts) ? invoice.additional_parts : []
  const additionalPartsCost    = additionalParts.reduce((s, p) => s + p.unit_cost * p.qty, 0)
  const totalPartsCost         = round2(quotedPartsCost + additionalPartsCost)
  const quotedPartsRevenue     = round2(quotedPartsCost * (1 + markupPct / 100))
  const additionalPartsRevenue = additionalParts.reduce((s, p) => s + p.total, 0)
  const partsRevenue           = round2(quotedPartsRevenue + additionalPartsRevenue)
  // A discount is revenue not collected - out of parts profit and labour income, as
  // the paid-invoice breakdown in api/invoices/[id] does it.
  const disc                   = parseDiscount((invoice as unknown as { discount?: unknown }).discount)
  const partsGrossProfit       = round2(partsRevenue - totalPartsCost - (disc?.parts_amount ?? 0))

  const additionalLabor     = Array.isArray(invoice.additional_labor) ? invoice.additional_labor : []
  const quotedLaborSubtotal = Number(sq?.labor_subtotal ?? 0)
  const laborIncome         = round2(quotedLaborSubtotal + additionalLabor.reduce((s, l) => s + l.subtotal, 0) - (disc?.labor_amount ?? 0))

  const shopSupplies      = Array.isArray(invoice.shop_supplies) ? invoice.shop_supplies : []
  const shopSuppliesTotal = round2(shopSupplies.reduce((s, ss) => s + ss.total, 0))
  // The service call fee (migration 180): revenue on its own line, never labor income.
  const serviceCallRevenue = serviceCallOf(invoice as unknown as Record<string, unknown>).fee

  const cogsTotal  = round2(totalPartsCost + shopSuppliesTotal)
  const taxAmount  = Number(invoice.tax_amount ?? 0)
  const grandTotal = Number(invoice.total ?? 0)
  const fuelCost   = Number(invoice.fuel_cost ?? 0)
  const netProfit  = round2(grandTotal - cogsTotal - taxAmount - fuelCost)
  const netMargin  = grandTotal > 0 ? Math.round((netProfit / grandTotal) * 100) : 0

  return {
    grandTotal,
    partsRevenue,
    laborIncome,
    serviceCallRevenue,
    shopSuppliesTotal,
    taxAmount,
    fuelCost,
    totalPartsCost,
    shopSuppliesCost: shopSuppliesTotal,
    cogsTotal,
    netProfit,
    netMargin,
    partsGrossProfit,
  }
}

// ─── Payment method constants ──────────────────────────────────────────────────

const PAYMENT_METHODS_FOR_MODAL = [
  { value: 'cash',    label: 'Cash' },
  { value: 'card',    label: 'Card' },
  { value: 'check',   label: 'Check' },
  { value: 'venmo',   label: 'Venmo' },
  { value: 'zelle',   label: 'Zelle' },
  { value: 'cashapp', label: 'Cash App' },
  { value: 'paypal',  label: 'PayPal' },
  { value: 'other',   label: 'Other' },
] as const

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash:    'Cash',
  card:    'Card',
  check:   'Check',
  venmo:   'Venmo',
  zelle:   'Zelle',
  cashapp: 'Cash App',
  paypal:  'PayPal',
  other:   'Other',
}

// ─── Toast ────────────────────────────────────────────────────────────────────

function Toast({ msg, type }: { msg: string; type: 'success' | 'error' | 'warning' }) {
  const color = type === 'success' ? 'border-success/40 bg-success/10 text-success'
    : type === 'error' ? 'border-danger/40 bg-danger/10 text-danger'
    : 'border-yellow-500/40 bg-yellow-500/10 text-yellow-400'
  return (
    <div className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] px-5 py-3 rounded-xl border shadow-2xl text-sm font-semibold whitespace-nowrap ${color}`}>
      {msg}
    </div>
  )
}

// ─── Section card ─────────────────────────────────────────────────────────────

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="bg-[#222222] border border-white/8 rounded-2xl overflow-hidden">
      <div className="px-5 py-3 border-b border-white/8 bg-white/[0.02]">
        <p className="text-white/50 text-xs font-semibold uppercase tracking-widest">{label}</p>
      </div>
      <div className="p-5">{children}</div>
    </div>
  )
}

// ─── ReadOnlyTable ────────────────────────────────────────────────────────────

function ReadOnlyTable({ rows }: {
  // `heading` is the segment the line belonged to and `note` its part number. Both
  // optional, so every existing caller passing {label, qty, amount} is unaffected.
  // `detail` and `flag` are spec 2.5: what the work involves, and "included" /
  // "customer supplied" said in words. Optional, so existing callers are unaffected.
  rows: Array<{
    label: string; qty?: string; amount: number; isComp?: boolean; heading?: string | null; note?: string | null
    detail?: string | null; flag?: string | null
  }>
}) {
  if (rows.length === 0) return null
  return (
    <div className="rounded-xl border border-white/8 overflow-hidden">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-white/8 bg-white/[0.02]">
            <th className="text-left px-4 py-2 text-white/40 font-medium">Description</th>
            {rows.some(r => r.qty) && <th className="text-right px-4 py-2 text-white/40 font-medium">Qty</th>}
            <th className="text-right px-4 py-2 text-white/40 font-medium">Total</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-white/5 last:border-0">
              <td className="px-4 py-2.5 text-white/70">
                {r.heading && (
                  <span className="block text-[10px] uppercase tracking-widest text-white/30">
                    {r.heading}
                  </span>
                )}
                {r.label}
                {r.flag && (
                  <span className="ml-1.5 text-[10px] uppercase tracking-wider text-white/45">{r.flag}</span>
                )}
                {r.note && (
                  <span className="block text-[11px] font-mono text-white/35">{r.note}</span>
                )}
                <LineDetail text={r.detail} />
              </td>
              {rows.some(x => x.qty) && <td className="px-4 py-2.5 text-white/50 text-right">{r.qty ?? ''}</td>}
              <td className="px-4 py-2.5 text-right">
                {r.isComp
                  ? <span className="text-emerald-400/70 font-medium">Complimentary</span>
                  : <span className="text-white font-medium">{fmt(r.amount)}</span>
                }
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ─── Timeline ─────────────────────────────────────────────────────────────────

interface TimelineEvent {
  label: string
  date: string | null
  icon: string
  highlight?: boolean
}

function Timeline({ events }: { events: TimelineEvent[] }) {
  const visible = events.filter(e => e.date)
  if (visible.length === 0) return null

  return (
    <Section label="Activity Timeline">
      <div className="space-y-3">
        {visible.map((e, i) => (
          <div key={i} className="flex items-start gap-3">
            <div className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 text-sm ${
              e.highlight ? 'bg-success/20 text-success' : 'bg-white/8 text-white/40'
            }`}>
              {e.icon}
            </div>
            <div className="flex-1 min-w-0">
              <p className={`text-sm ${e.highlight ? 'text-white' : 'text-white/60'}`}>{e.label}</p>
              <p className="text-white/30 text-xs">{fmtDate(e.date, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}</p>
            </div>
          </div>
        ))}
      </div>
    </Section>
  )
}

// ─── Confirmation Modal ───────────────────────────────────────────────────────

function FinalizeConfirmModal({
  grandTotal,
  onConfirm,
  onCancel,
  loading,
}: {
  grandTotal: number
  onConfirm: () => void
  onCancel: () => void
  loading: boolean
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-sm bg-[#1a1a1a] border border-white/10 rounded-2xl p-6 space-y-5">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-orange/15 flex items-center justify-center flex-shrink-0">
            <svg className="w-5 h-5 text-orange" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            </svg>
          </div>
          <div>
            <h2 className="text-white font-bold text-lg">Finalize this invoice?</h2>
            <p className="text-white/60 text-sm mt-1">
              Once finalized, the invoice is locked from further edits. The grand total will be{' '}
              <span className="text-orange font-semibold">{fmt(grandTotal)}</span>.
              Only finalize when the job is complete.
            </p>
          </div>
        </div>
        <div className="flex gap-3">
          <button
            onClick={onConfirm}
            disabled={loading}
            className="flex-1 py-3 bg-[#FF6600] hover:bg-orange-600 disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-xl transition-colors"
          >
            {loading ? 'Finalizing…' : 'Yes, Finalize'}
          </button>
          <button
            onClick={onCancel}
            disabled={loading}
            className="flex-1 py-3 border border-white/15 text-white/60 hover:text-white rounded-xl transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Mark as Paid Modal ───────────────────────────────────────────────────────

function MarkAsPaidModal({
  grandTotal,
  averageMpg,
  fuelType,
  onConfirm,
  onCancel,
  loading,
}: {
  grandTotal: number
  averageMpg: number | null
  fuelType:   string
  onConfirm: (method: string, reference: string, notes: string, miles: number | null) => void
  onCancel: () => void
  loading: boolean
}) {
  const [method,    setMethod]    = useState('cash')
  const [reference, setReference] = useState('')
  const [notes,     setNotes]     = useState('')
  const [miles,     setMiles]     = useState('')

  const milesNum = miles.trim() !== '' ? Number(miles) : null

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-sm bg-[#1a1a1a] border border-white/10 rounded-2xl p-6 space-y-5">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-success/15 flex items-center justify-center flex-shrink-0">
            <svg className="w-5 h-5 text-success" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
            </svg>
          </div>
          <div>
            <h2 className="text-white font-bold text-lg">Mark as Paid</h2>
            <p className="text-white/60 text-sm mt-1">
              Total collected:{' '}
              <span className="text-success font-semibold">{fmt(grandTotal)}</span>
            </p>
          </div>
        </div>

        <div className="space-y-4">
          <div>
            <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">Payment Method</label>
            <select
              value={method}
              onChange={e => setMethod(e.target.value)}
              className="nwi-input text-sm w-full"
            >
              {PAYMENT_METHODS_FOR_MODAL.map(m => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">
              Reference <span className="normal-case text-white/20">(optional — check #, transaction ID, etc.)</span>
            </label>
            <input
              type="text"
              className="nwi-input text-sm w-full"
              placeholder="e.g. Check #1042"
              value={reference}
              onChange={e => setReference(e.target.value)}
            />
          </div>

          <div>
            <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">
              Notes <span className="normal-case text-white/20">(optional)</span>
            </label>
            <textarea
              rows={2}
              className="nwi-input resize-none text-sm w-full"
              placeholder="Any notes about this payment…"
              value={notes}
              onChange={e => setNotes(e.target.value)}
            />
          </div>

          {/* ── Fuel tracking ── */}
          <div className="border-t border-white/8 pt-4">
            <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">
              Miles Driven to This Job <span className="normal-case text-white/20">(optional)</span>
            </label>
            <input
              type="number"
              min="0"
              step="0.1"
              className="nwi-input text-sm w-full"
              placeholder="e.g. 12"
              value={miles}
              onChange={e => setMiles(e.target.value)}
            />
            {averageMpg ? (
              <p className="text-white/30 text-xs mt-1.5">
                Auto-calculates fuel cost at current {fuelType} prices ({averageMpg} MPG on file)
              </p>
            ) : (
              <p className="text-white/25 text-xs mt-1.5">
                Tip: Set your vehicle MPG in{' '}
                <a href="/settings" className="text-orange/60 hover:text-orange underline">Settings</a>
                {' '}to enable automatic fuel cost tracking.
              </p>
            )}
          </div>
        </div>

        <div className="flex gap-3">
          <button
            onClick={() => onConfirm(method, reference, notes, milesNum)}
            disabled={loading}
            className="flex-1 py-3 bg-success hover:bg-green-600 disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-xl transition-colors"
          >
            {loading ? 'Saving…' : 'Confirm Payment'}
          </button>
          <button
            onClick={onCancel}
            disabled={loading}
            className="flex-1 py-3 border border-white/15 text-white/60 hover:text-white rounded-xl transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Send Invoice Modal ───────────────────────────────────────────────────────

type SendTab = 'sms' | 'email' | 'link'

function SendInvoiceModal({
  invoice,
  invoiceUrl,
  bizName,
  techName,
  onSent,
  onClose,
}: {
  invoice: Invoice
  invoiceUrl: string
  bizName: string
  techName: string
  onSent: (updated: Invoice) => void
  onClose: () => void
}) {
  const router = useRouter()
  const [tab,         setTab]         = useState<SendTab>('sms')
  const [phone,       setPhone]       = useState(invoice.customer?.phone ?? invoice.sent_to_phone ?? '')
  const [email,       setEmail]       = useState(invoice.customer?.email ?? invoice.sent_to_email ?? '')
  const [loading,     setLoading]     = useState(false)
  const [copied,      setCopied]      = useState(false)
  const [result,      setResult]      = useState<string | null>(null)
  const [resultType,  setResultType]  = useState<'success' | 'warning'>('success')
  // Odometer at service. Seeded from whatever is already recorded so a resend
  // does not blank it, but the mechanic is expected to correct it.
  const [mileage,     setMileage]     = useState(
    invoice.mileage_at_service != null ? String(invoice.mileage_at_service) : '',
  )

  // The public link. Seeded from the invoice's existing token, and minted on open when
  // there is none - which is every invoice that has not been sent yet.
  //
  // Before this, an unsent invoice had no public_token, so invoiceUrl was the empty
  // string: the Copy Link tab showed a blank box, Copy to Clipboard copied nothing, and
  // both message previews read "View and download here: ." The mint is a preview call -
  // it writes the token and nothing else, so opening this modal does not mark the
  // invoice sent.
  const [url, setUrl] = useState(invoiceUrl)
  useEffect(() => {
    if (url) return
    let live = true
    fetch(`/api/invoices/${invoice.id}/send`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ method: 'link', preview: true }),
    })
      .then(r => r.json())
      .then(j => { if (live && j?.invoice_url) setUrl(j.invoice_url as string) })
      .catch(() => {})
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const customerName = invoice.customer
    ? `${invoice.customer.first_name} ${invoice.customer.last_name}`.trim()
    : 'Customer'

  const grandTotal = fmt(invoice.total)

  const smsPreview =
    `Hi ${customerName}, your invoice from ${bizName} is ready. ` +
    `Total due: ${grandTotal}. View and download here: ${url}. Reply STOP to opt out.`

  const emailSubject = `Invoice from ${bizName} — Total Due: ${grandTotal}`
  const emailBodyPreview = `Hi ${customerName},\n\nYour invoice for service is ready.\n\nTotal Due: ${grandTotal}\n\nView and download your invoice: ${url}\n\n${invoice.payment_instructions ? `Payment Instructions:\n${invoice.payment_instructions}\n\n` : ''}Please contact ${bizName} directly with any questions.\n\nThanks,\n${techName}\n${bizName}`

  async function handleSend(method: SendTab) {
    setLoading(true)
    setResult(null)
    try {
      const body: Record<string, unknown> = { method }
      if (method === 'sms')   body.phone = phone
      if (method === 'email') body.email = email
      // Sent on every method: the odometer belongs to the service record, not to
      // how the invoice was delivered.
      const miles = Number.parseInt(mileage, 10)
      if (Number.isFinite(miles) && miles >= 0) body.mileage_at_service = miles

      const res  = await fetch(`/api/invoices/${invoice.id}/send`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Send failed')

      onSent(json.invoice)

      const delivered =
        (method === 'sms'   && json.sms_sent) ||
        (method === 'email' && json.email_sent)

      if (delivered) {
        // Nothing left to do on this screen, and leaving the modal open made
        // Back read as "edit this invoice" rather than "I'm finished". Close
        // and hand the mechanic the updated list.
        //
        // refresh() before push() so the list renders the just-sent status
        // instead of a cached copy of the page.
        onClose()
        router.refresh()
        router.push('/financials?tab=invoices')
        return
      }

      // Delivery failed but the invoice and its link were saved — stay put so
      // the mechanic can read why and copy the link manually.
      if (method === 'sms') {
        setResult(`Invoice link saved. SMS delivery failed: ${json.sms_error ?? 'Twilio not configured'}. Share the link manually.`)
        setResultType('warning')
      } else if (method === 'email') {
        setResult(`Invoice link saved. Email delivery failed: ${json.email_error ?? 'SMTP not configured'}. Share the link manually.`)
        setResultType('warning')
      }
    } catch (e) {
      setResult(e instanceof Error ? e.message : 'Failed to send')
      setResultType('warning')
    } finally {
      setLoading(false)
    }
  }

  function copyLink() {
    navigator.clipboard.writeText(url).catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 2500)
  }

  const tabCls = (t: SendTab) =>
    `flex-1 py-2.5 text-sm font-semibold rounded-lg transition-colors ${
      tab === t ? 'bg-white/10 text-white' : 'text-white/40 hover:text-white/70'
    }`

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm p-4"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="w-full max-w-md bg-[#1a1a1a] border border-white/10 rounded-2xl overflow-hidden shadow-2xl">

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
          <div>
            <p className="text-white font-semibold">
              {invoice.times_sent > 0 ? 'Resend Invoice' : 'Send Invoice'}
            </p>
            <p className="text-white/40 text-xs mt-0.5">
              {invoice.invoice_number}{invoice.po_number ? ` · PO # ${invoice.po_number}` : ''} · {grandTotal}
            </p>
          </div>
          <button onClick={onClose} className="p-2 text-white/40 hover:text-white rounded-lg hover:bg-white/10 transition-colors">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 p-3 border-b border-white/8 bg-white/[0.02]">
          <button className={tabCls('sms')}   onClick={() => setTab('sms')}>SMS</button>
          <button className={tabCls('email')} onClick={() => setTab('email')}>Email</button>
          <button className={tabCls('link')}  onClick={() => setTab('link')}>Copy Link</button>
        </div>

        <div className="p-5 space-y-4">

          {/* Odometer — applies to every send method, so it sits above the tabs'
              own fields rather than being duplicated in each. */}
          <div>
            <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">
              Mileage at Service
            </label>
            <input
              className="w-full bg-white/5 border border-white/15 rounded-xl px-4 py-2.5 text-white text-sm placeholder:text-white/25 focus:outline-none focus:border-white/30"
              type="number"
              min={0}
              inputMode="numeric"
              value={mileage}
              onChange={e => setMileage(e.target.value)}
              placeholder="Current odometer reading"
            />
            <p className="text-white/25 text-xs mt-1.5">
              Recorded on the invoice and posted to the customer&rsquo;s NWI Garage service history.
            </p>
          </div>

          {/* Result banner */}
          {result && (
            <div className={`text-sm px-4 py-3 rounded-xl border ${
              resultType === 'success'
                ? 'border-success/30 bg-success/10 text-success'
                : 'border-yellow-500/30 bg-yellow-500/10 text-yellow-400'
            }`}>
              {result}
            </div>
          )}

          {/* SMS tab */}
          {tab === 'sms' && (
            <div className="space-y-4">
              <div>
                <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">Customer Phone</label>
                <input
                  className="w-full bg-white/5 border border-white/15 rounded-xl px-4 py-2.5 text-white text-sm placeholder:text-white/25 focus:outline-none focus:border-white/30"
                  type="tel"
                  value={phone}
                  onChange={e => setPhone(e.target.value)}
                  placeholder="(555) 555-5555"
                />
              </div>
              <div className="bg-white/[0.03] border border-white/8 rounded-xl p-4">
                <p className="text-white/30 text-[10px] uppercase tracking-widest mb-2">Message Preview</p>
                <p className="text-white/60 text-xs leading-relaxed">{smsPreview}</p>
              </div>
              <button
                onClick={() => handleSend('sms')}
                disabled={loading || !phone.trim()}
                className="w-full py-3 bg-[#FF6600] hover:bg-orange-600 disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-xl transition-colors"
              >
                {loading ? 'Sending…' : 'Send SMS'}
              </button>
            </div>
          )}

          {/* Email tab */}
          {tab === 'email' && (
            <div className="space-y-4">
              <div>
                <label className="text-white/40 text-xs uppercase tracking-widest block mb-1.5">Customer Email</label>
                <input
                  className="w-full bg-white/5 border border-white/15 rounded-xl px-4 py-2.5 text-white text-sm placeholder:text-white/25 focus:outline-none focus:border-white/30"
                  type="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  placeholder="customer@email.com"
                />
              </div>
              <div className="bg-white/[0.03] border border-white/8 rounded-xl p-4 space-y-2">
                <p className="text-white/30 text-[10px] uppercase tracking-widest">Subject</p>
                <p className="text-white/70 text-xs">{emailSubject}</p>
                <p className="text-white/30 text-[10px] uppercase tracking-widest mt-3">Body Preview</p>
                <p className="text-white/60 text-xs leading-relaxed whitespace-pre-wrap">{emailBodyPreview}</p>
              </div>
              <button
                onClick={() => handleSend('email')}
                disabled={loading || !email.trim()}
                className="w-full py-3 bg-[#2969B0] hover:bg-blue-700 disabled:opacity-50 text-white font-condensed font-bold text-sm rounded-xl transition-colors"
              >
                {loading ? 'Sending…' : 'Send Email'}
              </button>
            </div>
          )}

          {/* Copy Link tab */}
          {tab === 'link' && (
            <div className="space-y-4">
              <div>
                <p className="text-white/40 text-xs uppercase tracking-widest mb-2">Public Invoice URL</p>
                <div className="flex items-center gap-2 bg-white/[0.03] border border-white/8 rounded-xl px-4 py-3">
                  <p className="flex-1 text-white/60 text-xs font-mono break-all">{url}</p>
                </div>
              </div>
              <button
                onClick={copyLink}
                className={`w-full py-3 font-condensed font-bold text-sm rounded-xl transition-colors ${
                  copied
                    ? 'bg-success/20 border border-success/30 text-success'
                    : 'bg-white/10 hover:bg-white/15 text-white'
                }`}
              >
                {copied ? '✓ Copied!' : 'Copy to Clipboard'}
              </button>
              <p className="text-white/30 text-xs text-center">
                Share this link directly with your customer via any channel.
                The link stays consistent even after resending.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function FinalizedInvoiceClient({
  invoice: initialInvoice,
  bizName,
  techName,
  averageMpg  = null,
  fuelType    = 'gasoline',
  isDetailer  = false,
}: {
  invoice:     Invoice
  bizName:     string
  techName:    string
  averageMpg?: number | null
  fuelType?:   string
  isDetailer?: boolean
}) {
  const router = useRouter()
  const [invoice,           setInvoice]          = useState(initialInvoice)
  const [paymentInstr,      setPaymentInstr]      = useState(initialInvoice.payment_instructions ?? '')
  const [savingInstr,       setSavingInstr]       = useState(false)
  const [showFinalizeModal, setShowFinalizeModal] = useState(false)
  const [finalizing,        setFinalizing]        = useState(false)
  const [showSendModal,     setShowSendModal]      = useState(false)
  const [reopening,         setReopening]          = useState(false)
  const [showPaidModal,     setShowPaidModal]      = useState(false)
  const [markingPaid,       setMarkingPaid]        = useState(false)
  const [toast,             setToast]             = useState<{ msg: string; type: 'success' | 'error' | 'warning' } | null>(null)
  // Open by default when the invoice's OWN lines are the only itemization on the
  // page - the work-order case. Collapsed, a finalized work-order invoice showed
  // "Authorized Work 156.66" with empty space under it and nothing else listing the
  // work, which reads as an invoice that lost its line items. This is the view the
  // shop looks at after finalizing, so it mattered more here than anywhere.
  // A quote-sourced invoice shows its lines in the quote block and stays collapsed.
  const [estimateOpen,      setEstimateOpen]      = useState(
    !invoice.source_quote_id &&
    Array.isArray(invoice.line_items) &&
    invoice.line_items.length > 0,
  )

  const toastRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function showToast(msg: string, type: 'success' | 'error' | 'warning' = 'success') {
    if (toastRef.current) clearTimeout(toastRef.current)
    setToast({ msg, type })
    toastRef.current = setTimeout(() => setToast(null), 4000)
  }

  const sq        = invoice.source_quote
  const vehicle   = invoice.vehicle
  const customer  = invoice.customer
  const markupPct = invoice.parts_markup_percent ?? sq?.parts_markup_percent ?? 0
  const taxRate   = invoice.tax_rate

  // An invoice converted from a work order has no source QUOTE. The work the customer
  // authorized lives on the invoice's own line_items, already labelled
  // "Segment N - ..." by the converter. This section rendered only from sq, so a
  // segmented invoice showed an EMPTY "Original Estimate" -- and a tech looking at a
  // blank estimate assumes the invoice is broken and won't send it.
  const ownLines     = Array.isArray(invoice.line_items) ? invoice.line_items : []
  const showOwnLines = !sq && ownLines.length > 0
  const hasEstimate  = !!sq || showOwnLines
  // Named for what it actually is: on a work-order invoice nothing was "estimated",
  // these are the segments the customer approved.
  const estimateTitle = sq ? 'Original Estimate' : 'Authorized Work'
  const estimateTotal = sq?.grand_total != null
    ? Number(sq.grand_total)
    : showOwnLines ? Number(invoice.total ?? 0) : null

  const invoiceUrl = invoice.public_token
    ? `${APP_URL}/invoice/${invoice.public_token}`
    : ''

  // Totals (read-only, from saved values)
  const shopSuppliesTotal    = (Array.isArray(invoice.shop_supplies)    ? invoice.shop_supplies    : []).reduce((s: number, i: { total: number }) => s + i.total, 0)
  const additionalPartsTotal = (Array.isArray(invoice.additional_parts) ? invoice.additional_parts : []).reduce((s: number, i: { total: number }) => s + i.total, 0)
  const additionalLaborTotal = (Array.isArray(invoice.additional_labor) ? invoice.additional_labor : []).reduce((s: number, i: { subtotal: number }) => s + i.subtotal, 0)

  const quotedPartsSubtotal = sq
    ? round2(Number(sq.parts_subtotal ?? 0) * (1 + markupPct / 100))
    : 0
  const quotedLaborSubtotal = Number(sq?.labor_subtotal ?? 0)
  const grandTotal          = invoice.total

  // Detailer: service_lines + adjustments, with computed totals (stored total may be 0 on older rows)
  const serviceLines: ServiceLine[] = Array.isArray(invoice.service_lines) ? invoice.service_lines : []
  const adjLines:     Adjustment[]  = Array.isArray(invoice.adjustments)   ? invoice.adjustments   : []

  const detailerServicesTotal = isDetailer ? round2(serviceLines.reduce((s, sl) => s + sl.price_cents, 0) / 100) : 0
  const detailerAdjTotal      = isDetailer ? round2(adjLines.reduce((s, a) => s + a.price_cents, 0) / 100) : 0
  const detailerSubtotal = isDetailer
    ? round2(detailerServicesTotal + detailerAdjTotal + shopSuppliesTotal + additionalPartsTotal + additionalLaborTotal)
    : null
  const detailerTaxRate = isDetailer ? Number(invoice.tax_rate ?? 0) : 0
  const detailerTax     = detailerSubtotal != null ? round2(detailerSubtotal * detailerTaxRate) : null
  const detailerTotal   = detailerSubtotal != null && detailerTax != null
    ? round2(detailerSubtotal + detailerTax)
    : null

  // Travel, mileage and shop supplies AS STORED. Read, never recomputed: this
  // invoice is finalized, and re-deriving a fee on a document already sent is the
  // class of bug the markup work was about. A zero extra returns no row.
  const finalExtraRows = extrasDisplayRows(extrasFromDocument(invoice as unknown as Record<string, unknown>))
  // The service call fee as stored, on its own line. Read, never recomputed.
  const finalCallFee = serviceCallOf(invoice as unknown as Record<string, unknown>).fee

  const displaySubtotal = detailerSubtotal ?? invoice.subtotal
  const displayTaxAmt   = detailerTax      ?? invoice.tax_amount
  const displayTotal    = detailerTotal    ?? grandTotal

  const tipAmountCents  = invoice.tip_amount_cents ?? 0
  const tipDollars      = tipAmountCents / 100
  const totalReceived   = tipAmountCents > 0 ? round2(displayTotal + tipDollars) : displayTotal

  const vehicleLabel = vehicle
    ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')
    : '—'

  const isInProgress      = invoice.invoice_status === 'in_progress'
  const isAwaitingPayment = invoice.invoice_status === 'awaiting_payment'
  const isPaid            = invoice.invoice_status === 'paid'
  const isFinalized       = isAwaitingPayment || isPaid

  // ── Timeline ──────────────────────────────────────────────────────────────

  const timelineEvents: TimelineEvent[] = [
    {
      label: sq ? `Source quote ${sq.quote_number} approved` : 'Invoice created',
      date:  invoice.started_at ?? invoice.invoice_date,
      icon:  sq ? '📄' : '🧾',
    },
    ...(invoice.shop_supplies.filter((s: ShopSupplyItem) => s.name?.trim() && s.total > 0).length > 0
      ? [{ label: isDetailer ? 'Detailing supplies added' : 'Shop supplies added', date: invoice.started_at ?? invoice.invoice_date, icon: '🔧' }]
      : []),
    ...(invoice.additional_parts.filter((p: AdditionalPartItem) => p.description?.trim() && p.total > 0).length > 0
      ? [{ label: isDetailer ? 'Add-ons added' : 'Additional parts added', date: invoice.started_at ?? invoice.invoice_date, icon: '⚙️' }]
      : []),
    ...(invoice.additional_labor.filter((l: AdditionalLaborItem) => l.description?.trim() && l.subtotal > 0).length > 0
      ? [{ label: isDetailer ? 'Additional services added' : 'Additional labor added', date: invoice.started_at ?? invoice.invoice_date, icon: '⏱️' }]
      : []),
    ...(invoice.job_notes
      ? [{ label: 'Job notes recorded', date: invoice.started_at ?? invoice.invoice_date, icon: '📝' }]
      : []),
    {
      label:     'Invoice finalized',
      date:      invoice.finalized_at ?? null,
      icon:      '✅',
      highlight: true,
    },
    {
      label: 'Sent to customer',
      date:  invoice.sent_to_customer_at ?? null,
      icon:  '📤',
    },
    {
      label:     'Viewed by customer',
      date:      invoice.customer_viewed_at ?? null,
      icon:      '👀',
      highlight: !!invoice.customer_viewed_at,
    },
    {
      label:     invoice.payment_method
        ? `Payment received via ${PAYMENT_METHOD_LABELS[invoice.payment_method] ?? invoice.payment_method}`
        : 'Payment received',
      date:      invoice.paid_at ?? null,
      icon:      '💰',
      highlight: !!invoice.paid_at,
    },
  ]

  // ── Finalize ──────────────────────────────────────────────────────────────

  async function handleFinalize() {
    setFinalizing(true)
    try {
      const res  = await fetch(`/api/invoices/${invoice.id}/finalize`, { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Finalize failed')
      setInvoice(json.invoice)
      setPaymentInstr(json.invoice.payment_instructions ?? '')
      setShowFinalizeModal(false)
      showToast('Invoice finalized. Ready to send to customer.')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Finalize failed', 'error')
      setShowFinalizeModal(false)
    } finally {
      setFinalizing(false)
    }
  }

  // ── Reopen ────────────────────────────────────────────────────────────────
  // A finalized invoice had no way back. Finalizing is one click and a typo in a part
  // number used to mean the invoice was stuck, so the only recourse was issuing a second
  // one and explaining the first to the customer.
  //
  // The confirmation says what reopening does NOT change, because that is the part
  // people get wrong: the customer's link keeps working and the due date stands.
  async function handleReopen() {
    const BREAK = String.fromCharCode(10) + String.fromCharCode(10)
    if (!confirm(
      'Reopen this invoice for editing?' + BREAK +
      'It goes back to In Progress so you can change it, then finalize again.' + BREAK +
      'The customer link keeps working and the payment terms and due date stay as they ' +
      'are - reopening is not a renegotiation.',
    )) return

    setReopening(true)
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/reopen`, { method: 'POST' })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? 'Could not reopen this invoice.')
      // Same page, different client - the server decides which to render from the status.
      router.refresh()
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not reopen this invoice.')
    } finally {
      setReopening(false)
    }
  }

  // ── Mark as Paid ──────────────────────────────────────────────────────────

  async function handleMarkAsPaid(method: string, reference: string, notes: string, miles: number | null) {
    setMarkingPaid(true)
    try {
      const body: Record<string, unknown> = {
        status:            'paid',
        payment_method:    method,
        payment_reference: reference || null,
        payment_notes:     notes     || null,
      }
      if (miles != null && miles > 0) body.miles_driven = miles

      const res  = await fetch(`/api/invoices/${invoice.id}`, {
        method:  'PUT',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(body),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Failed to mark as paid')
      setInvoice(json.invoice)
      setShowPaidModal(false)

      const fuelCost = Number(json.invoice?.fuel_cost ?? 0)
      if (miles && miles > 0 && !averageMpg) {
        showToast('Miles saved. Set MPG in Settings to calculate fuel cost automatically.', 'warning')
      } else if (fuelCost > 0) {
        showToast(`Invoice marked as paid. Fuel cost ${fmt(fuelCost)} posted.`)
      } else {
        showToast('Invoice marked as paid.')
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Failed to mark as paid', 'error')
      setShowPaidModal(false)
    } finally {
      setMarkingPaid(false)
    }
  }

  // ── Save payment instructions ─────────────────────────────────────────────

  const handleSaveInstructions = useCallback(async () => {
    setSavingInstr(true)
    try {
      const res  = await fetch(`/api/invoices/${invoice.id}`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ payment_instructions: paymentInstr || null }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Save failed')
      setInvoice(json.invoice)
      showToast('Payment instructions saved.')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Save failed', 'error')
    } finally {
      setSavingInstr(false)
    }
  }, [invoice.id, paymentInstr])

  // ─────────────────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-5 pb-8">

      {/* Page header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">
              {invoice.invoice_number}
            </h1>
            {isPaid && (
              <span
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold"
                style={{ backgroundColor: '#16a34a', color: '#fff' }}
              >
                Paid
              </span>
            )}
            {isAwaitingPayment && (
              <span
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold"
                style={{ backgroundColor: '#8b5cf6', color: '#fff' }}
              >
                Awaiting Payment
              </span>
            )}
            {isInProgress && (
              <span
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold"
                style={{ backgroundColor: '#f59e0b', color: '#fff' }}
              >
                In Progress
              </span>
            )}
          </div>
          {/* The fleet customer matches payment to their own PO, not to our invoice
              number, so it sits directly under it on every invoice view. */}
          {invoice.po_number && (
            <p className="text-white/50 text-sm mt-1 font-mono">PO # {invoice.po_number}</p>
          )}
          {isFinalized && invoice.finalized_at && (
            <p className="text-success text-sm mt-1 flex items-center gap-1.5">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
              </svg>
              Invoice Finalized on {fmtDate(invoice.finalized_at)}
            </p>
          )}
        </div>
        <button
          onClick={() => router.push('/financials?tab=invoices')}
          className="flex items-center gap-2 px-4 py-2 border border-white/15 hover:border-white/30 text-white/50 hover:text-white text-sm rounded-lg transition-colors"
        >
          ← Back to Invoices
        </button>
      </div>

      {/* Paid banner */}
      {isPaid && (
        <div className="flex items-start gap-3 px-4 py-4 rounded-xl border border-success/25 bg-success/8">
          <div className="w-8 h-8 rounded-full bg-success/20 flex items-center justify-center flex-shrink-0 mt-0.5">
            <svg className="w-4 h-4 text-success" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
            </svg>
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-success font-semibold text-sm">Payment Received</p>
            <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-1">
              {invoice.paid_at && (
                <span className="text-success/70 text-xs">
                  {fmtDate(invoice.paid_at, { month: 'short', day: 'numeric', year: 'numeric' })}
                </span>
              )}
              {invoice.payment_method && (
                <span className="text-success/70 text-xs">
                  via {PAYMENT_METHOD_LABELS[invoice.payment_method] ?? invoice.payment_method}
                </span>
              )}
              {invoice.payment_reference && (
                <span className="text-success/50 text-xs font-mono">{invoice.payment_reference}</span>
              )}
            </div>
            {invoice.payment_notes && (
              <p className="text-success/50 text-xs mt-1">{invoice.payment_notes}</p>
            )}
          </div>
        </div>
      )}

      {/* Posted to Financials banner */}
      {isPaid && invoice.financials_posted && (
        <div className="flex items-center gap-3 px-4 py-3 rounded-xl border border-white/10 bg-white/[0.03]">
          <svg className="w-4 h-4 text-success/60 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2a2 2 0 0 0 2-2zm0 0V9a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v10m-6 0a2 2 0 0 0 2 2h2a2 2 0 0 0 2-2m0 0V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2z"/>
          </svg>
          <div className="flex-1 min-w-0 flex items-center gap-3 flex-wrap">
            <span className="text-success/70 text-sm font-medium">Posted to Financials</span>
            {invoice.financials_posted_at && (
              <span className="text-white/30 text-xs">
                {fmtDate(invoice.financials_posted_at, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Source quote banner */}
      {sq && (
        <div className="flex items-center gap-3 px-4 py-3 rounded-xl border border-orange/25 bg-orange/8">
          <svg className="w-4 h-4 text-orange/70 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path d="M9 12h6m-6 4h6m2 5H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5.586a1 1 0 0 1 .707.293l5.414 5.414a1 1 0 0 1 .293.707V19a2 2 0 0 1-2 2z" />
          </svg>
          <span className="text-orange/80 text-sm">
            Based on approved quote{' '}
            <button
              onClick={() => router.push(`/financials?tab=quotes&quote=${sq.id}`)}
              className="font-mono font-semibold text-orange hover:underline"
            >
              {sq.quote_number}
            </button>
          </span>
        </div>
      )}

      {/* Send/view status banner (when sent) */}
      {invoice.sent_to_customer_at && (
        <div className="flex items-center gap-3 px-4 py-3 rounded-xl border border-purple-500/25 bg-purple-500/8">
          <svg className="w-4 h-4 text-purple-400/70 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/>
          </svg>
          <div className="text-sm">
            <span className="text-purple-300">
              Sent to customer {invoice.times_sent > 1 ? `${invoice.times_sent}×` : ''} on {fmtDate(invoice.sent_to_customer_at)}
            </span>
            {invoice.customer_viewed_at ? (
              <span className="text-white/40 ml-2">· Viewed {fmtDate(invoice.customer_viewed_at)}</span>
            ) : (
              <span className="text-white/30 ml-2">· Not yet viewed</span>
            )}
          </div>
        </div>
      )}

      {/* Vehicle & Customer */}
      <Section label="Vehicle & Customer">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div className="space-y-1">
            <p className="text-white/30 text-xs uppercase tracking-widest">Vehicle</p>
            <p className="text-white font-medium">{vehicleLabel}</p>
            {vehicle?.vin && <p className="text-white/40 text-xs font-mono">{vehicle.vin}</p>}
            {/* Trim and engine as this invoice recorded them (lib/vehicle-detail). */}
            {ldVehicleDetailLine(invoice as unknown as Record<string, unknown>) && <p className="text-white/50 text-xs" data-testid="invoice-vehicle-detail">{ldVehicleDetailLine(invoice as unknown as Record<string, unknown>)}</p>}
          </div>
          <div className="space-y-1">
            <p className="text-white/30 text-xs uppercase tracking-widest">Customer</p>
            {customer ? (
              <>
                <p className="text-white font-medium">{customer.first_name} {customer.last_name}</p>
                {customer.phone && <p className="text-white/50 text-sm">{customer.phone}</p>}
                {customer.email && <p className="text-white/50 text-sm">{customer.email}</p>}
              </>
            ) : (
              <p className="text-white/40">—</p>
            )}
          </div>
        </div>
        {invoice.job_category && (
          <div className="mt-4 pt-4 border-t border-white/8 space-y-1">
            <p className="text-white/30 text-xs uppercase tracking-widest">Job</p>
            <p className="text-white/70 text-sm">
              {[invoice.job_category, invoice.job_subtype].filter(Boolean).join(' / ')}
            </p>
          </div>
        )}
      </Section>

      {/* Original estimate / authorized work (accordion). Hidden entirely when there
          is neither -- an empty accordion is what made this look broken. */}
      {hasEstimate && (
      <div className="bg-[#222222] border border-white/8 rounded-2xl overflow-hidden">
        <button
          onClick={() => setEstimateOpen(v => !v)}
          className="w-full flex items-center justify-between px-5 py-3 border-b border-white/8 bg-white/[0.02] hover:bg-white/[0.04] transition-colors"
        >
          <p className="text-white/50 text-xs font-semibold uppercase tracking-widest">{estimateTitle}</p>
          <div className="flex items-center gap-2">
            {estimateTotal != null && (
              <span className="text-white/60 text-sm font-mono">{fmt(estimateTotal)}</span>
            )}
            <svg className={`w-4 h-4 text-white/30 transition-transform ${estimateOpen ? 'rotate-180' : ''}`}
              fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </div>
        </button>
        {estimateOpen && sq && (
          <div className="p-5 space-y-3">
            {Array.isArray(sq.jobs) && sq.jobs.length > 1 ? (
              <div className="space-y-2">
                {(sq.jobs as MultiJobEntry[]).map((j, ji) => {
                  const jobPartsRev = j.parts.reduce((s, p) => s + p.unit_price * p.qty, 0)
                  const jobLabor    = j.labor_hours * j.labor_rate
                  return (
                    <div key={ji} className="rounded-xl border border-white/8 overflow-hidden">
                      <div className="flex items-center justify-between px-4 py-2.5 bg-white/[0.02] border-b border-white/8">
                        <p className="text-white font-semibold text-sm">{j.subtype}</p>
                        <span className="text-orange font-bold text-sm">{fmt(jobPartsRev + jobLabor)}</span>
                      </div>
                      {j.parts.length > 0 && (
                        <table className="w-full text-sm">
                          <tbody>
                            {j.parts.map((p, pi) => (
                              <tr key={pi} className="border-b border-white/5">
                                <td className="px-4 py-2 text-white/70">{p.name}</td>
                                <td className="px-4 py-2 text-white/50 text-right">×{p.qty}</td>
                                <td className="px-4 py-2 text-white font-medium text-right">{fmt(p.unit_price * p.qty)}</td>
                              </tr>
                            ))}
                            <tr>
                              <td className="px-4 py-2 text-white/50" colSpan={2}>Labor ({j.labor_hours}h)</td>
                              <td className="px-4 py-2 text-white font-medium text-right">{fmt(jobLabor)}</td>
                            </tr>
                          </tbody>
                        </table>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : Array.isArray(sq.line_items) && sq.line_items.length > 0 && (
              <ReadOnlyTable
                rows={sq.line_items.map(li => ({
                  label:  li.description,
                  qty:    String(li.quantity),
                  amount: li.total,
                  detail: li.detail ?? null,
                  flag:   li.is_included ? 'included' : li.customer_supplied ? 'customer supplied' : null,
                }))}
              />
            )}
            <div className="space-y-1.5 border-t border-white/8 pt-3">
              {quotedPartsSubtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">
                    {isDetailer ? 'Add-ons' : `Parts${markupPct > 0 ? ` (incl. ${markupPct}% markup)` : ''}`}
                  </span>
                  <span className="text-white">{fmt(quotedPartsSubtotal)}</span>
                </div>
              )}
              {quotedLaborSubtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">{isDetailer ? 'Service Fee' : 'Labor'}</span>
                  <span className="text-white">{fmt(quotedLaborSubtotal)}</span>
                </div>
              )}
              <div className="flex justify-between items-baseline border-t border-white/8 pt-2 mt-1">
                <span className="text-white font-medium">Estimate Total</span>
                <span className="font-condensed font-bold text-orange text-xl">{fmt(Number(sq.grand_total ?? 0))}</span>
              </div>
            </div>
          </div>
        )}

        {/* Same lines the customer's copy shows, for a work-order invoice. */}
        {estimateOpen && showOwnLines && (
          <div className="p-5 space-y-3">
            {/*
              Read the same way the customer's copy and the in-progress editor do, so
              all three agree: the legacy "Segment 1 - " prefix stripped, the segment
              shown as its own heading, the part number under the description, and an
              untitled line naming its type instead of rendering a blank label beside
              a dollar figure. INV-2026-0011's first line stores description "".
            */}
            <ReadOnlyTable
              rows={ownLines.map(li => {
                const row = li as unknown as Record<string, unknown>
                const seg = segmentedLine(row)
                return {
                  label:   seg.description || (row.type === 'labor' ? 'Labor' : 'Parts'),
                  qty:     String(li.quantity),
                  amount:  li.total,
                  heading: segmentHeading(seg),
                  note:    typeof row.part_number === 'string' ? row.part_number : null,
                  detail:  li.detail ?? null,
                  flag:    li.is_included ? 'included' : li.customer_supplied ? 'customer supplied' : null,
                }
              })}
            />
            <div className="space-y-1.5 border-t border-white/8 pt-3">
              <div className="flex justify-between text-sm">
                <span className="text-white/50">Subtotal</span>
                <span className="text-white">{fmt(Number(invoice.subtotal ?? 0))}</span>
              </div>
              {(() => {
                const d = parseDiscount((invoice as unknown as { discount?: unknown }).discount)
                return d ? (
                  <div className="flex justify-between text-sm">
                    <span className="text-white/50">{discountLabel(d)}{d.reason ? ` · ${d.reason}` : ''}</span>
                    <span className="text-emerald-400">{'-' + fmt(d.amount)}</span>
                  </div>
                ) : null
              })()}
              {Number(invoice.tax_amount ?? 0) > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/40">Tax</span>
                  <span className="text-white/60">{fmt(Number(invoice.tax_amount))}</span>
                </div>
              )}
              <div className="flex justify-between items-baseline border-t border-white/8 pt-2 mt-1">
                <span className="text-white font-medium">Authorized Total</span>
                <span className="font-condensed font-bold text-orange text-xl">{fmt(Number(invoice.total ?? 0))}</span>
              </div>
            </div>
          </div>
        )}
      </div>
      )}

      {/* Job notes (read-only) */}
      {invoice.job_notes && (
        <Section label="Job Notes">
          <p className="text-white/70 text-sm whitespace-pre-wrap font-mono leading-relaxed">
            {invoice.job_notes}
          </p>
        </Section>
      )}

      {/* Services (detailer only, read-only) */}
      {isDetailer && serviceLines.length > 0 && (
        <Section label="Services">
          <ReadOnlyTable
            rows={serviceLines.map(sl => ({
              label:  sl.service_name + (sl.vehicle_category ? ` — ${sl.vehicle_category}` : ''),
              amount: sl.price_cents / 100,
              isComp: sl.price_cents === 0,
            }))}
          />
          <div className="flex justify-end pt-3 border-t border-white/8 mt-3">
            <div className="flex gap-6 text-sm">
              <span className="text-white/40">Subtotal</span>
              <span className="text-white w-20 text-right">{fmt(detailerServicesTotal)}</span>
            </div>
          </div>
        </Section>
      )}

      {/* Adjustments (detailer only, read-only) */}
      {isDetailer && adjLines.length > 0 && (
        <Section label="Adjustments">
          <div className="rounded-xl border border-white/8 overflow-hidden">
            {adjLines.map((a, i) => (
              <div key={i} className="flex items-center justify-between px-4 py-2.5 border-b border-white/5 last:border-0">
                <span className="text-white/70 text-sm">{a.name}</span>
                <span className={`text-sm font-medium ${a.price_cents < 0 ? 'text-emerald-400' : 'text-white'}`}>
                  {a.price_cents < 0 ? '−' : '+'}{fmt(Math.abs(a.price_cents) / 100)}
                </span>
              </div>
            ))}
          </div>
          <div className="flex justify-end pt-3 border-t border-white/8 mt-3">
            <div className="flex gap-6 text-sm">
              <span className="text-white/40">Total Adjustments</span>
              <span className={`w-24 text-right font-medium ${detailerAdjTotal < 0 ? 'text-emerald-400' : 'text-white'}`}>
                {detailerAdjTotal < 0 ? '−' : '+'}{fmt(Math.abs(detailerAdjTotal))}
              </span>
            </div>
          </div>
        </Section>
      )}

      {/* Shop supplies (read-only) */}
      {Array.isArray(invoice.shop_supplies) && invoice.shop_supplies.length > 0 && (
        <Section label={isDetailer ? 'Detailing Supplies' : 'Shop Supplies'}>
          <ReadOnlyTable
            rows={(invoice.shop_supplies as Array<{ id: string; name: string; qty: number; unit_cost: number; total: number }>).map(s => ({
              label:  s.name,
              qty:    `${s.qty}×`,
              amount: s.total,
            }))}
          />
          <div className="flex justify-end pt-3 border-t border-white/8 mt-3">
            <div className="flex gap-6 text-sm">
              <span className="text-white/40">Subtotal</span>
              <span className="text-white w-20 text-right">{fmt(shopSuppliesTotal)}</span>
            </div>
          </div>
        </Section>
      )}

      {/* Additional parts / add-ons (read-only) */}
      {Array.isArray(invoice.additional_parts) && invoice.additional_parts.length > 0 && (
        <Section label={isDetailer ? 'Add-ons / Products' : `Additional Parts${markupPct > 0 ? ` (${markupPct}% markup applied)` : ''}`}>
          <ReadOnlyTable
            rows={(invoice.additional_parts as Array<{ id: string; description: string; qty: number; unit_cost: number; total: number }>).map(p => ({
              label:  p.description,
              qty:    `${p.qty}×`,
              amount: p.total,
            }))}
          />
          <div className="flex justify-end pt-3 border-t border-white/8 mt-3">
            <div className="flex gap-6 text-sm">
              <span className="text-white/40">Subtotal</span>
              <span className="text-white w-20 text-right">{fmt(additionalPartsTotal)}</span>
            </div>
          </div>
        </Section>
      )}

      {/* Additional labor / services (read-only) */}
      {Array.isArray(invoice.additional_labor) && invoice.additional_labor.length > 0 && (
        <Section label={isDetailer ? 'Additional Services' : 'Additional Labor'}>
          <ReadOnlyTable
            rows={(invoice.additional_labor as Array<{ id: string; description: string; hours: number; rate: number; subtotal: number }>).map(l => ({
              label:  l.description,
              qty:    isDetailer ? undefined : `${l.hours}h`,
              amount: l.subtotal,
            }))}
          />
          <div className="flex justify-end pt-3 border-t border-white/8 mt-3">
            <div className="flex gap-6 text-sm">
              <span className="text-white/40">Subtotal</span>
              <span className="text-white w-20 text-right">{fmt(additionalLaborTotal)}</span>
            </div>
          </div>
        </Section>
      )}

      {/* Grand total summary */}
      <div className="bg-[#222222] border border-white/8 rounded-2xl p-5">
        <p className="text-white/50 text-xs font-semibold uppercase tracking-widest mb-4">Invoice Total</p>
        <div className="space-y-2">
          {isDetailer ? (
            <>
              {detailerServicesTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Services</span>
                  <span className="text-white">{fmt(detailerServicesTotal)}</span>
                </div>
              )}
              {detailerAdjTotal !== 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Adjustments</span>
                  <span className={detailerAdjTotal < 0 ? 'text-emerald-400' : 'text-white'}>{fmt(detailerAdjTotal)}</span>
                </div>
              )}
              {shopSuppliesTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Detailing Supplies</span>
                  <span className="text-white">{fmt(shopSuppliesTotal)}</span>
                </div>
              )}
              {additionalPartsTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Add-ons / Products</span>
                  <span className="text-white">{fmt(additionalPartsTotal)}</span>
                </div>
              )}
              {additionalLaborTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Additional Services</span>
                  <span className="text-white">{fmt(additionalLaborTotal)}</span>
                </div>
              )}
            </>
          ) : (
            <>
              {quotedPartsSubtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Quoted Parts</span>
                  <span className="text-white">{fmt(quotedPartsSubtotal)}</span>
                </div>
              )}
              {additionalPartsTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Additional Parts</span>
                  <span className="text-white">{fmt(additionalPartsTotal)}</span>
                </div>
              )}
              {shopSuppliesTotal > 0 && (
                <div className="flex justify-between text-sm">
                  {/* Itemised supplies are retired. Invoices that carry them still
                      show them exactly as sent; new ones get the percentage line. */}
                  <span className="text-white/50">Shop Supplies (itemised)</span>
                  <span className="text-white">{fmt(shopSuppliesTotal)}</span>
                </div>
              )}
              {quotedLaborSubtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Quoted Labor</span>
                  <span className="text-white">{fmt(quotedLaborSubtotal)}</span>
                </div>
              )}
              {additionalLaborTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Additional Labor</span>
                  <span className="text-white">{fmt(additionalLaborTotal)}</span>
                </div>
              )}
            </>
          )}
          {/* Each on its own labelled line, never folded into parts. */}
          {finalCallFee > 0 && (
            <div className="flex justify-between text-sm" data-testid="service-call-row">
              <span className="text-white/50">Service Call Fee</span>
              <span className="text-white">{fmt(finalCallFee)}</span>
            </div>
          )}
          {finalExtraRows.map(r => (
            <div key={r.key} className="flex justify-between text-sm">
              <span className="text-white/50">
                {r.label}
                {r.detail && <span className="text-white/30 text-xs ml-1.5">{r.detail}</span>}
              </span>
              <span className="text-white">{fmt(r.amount)}</span>
            </div>
          ))}
          <div className="flex justify-between text-sm border-t border-white/8 pt-2">
            <span className="text-white/50">Subtotal</span>
            <span className="text-white">{fmt(displaySubtotal)}</span>
          </div>
          {/* The discount this invoice recorded (migration 165). None, no row. */}
          {(() => {
            const d = isDetailer ? null : parseDiscount((invoice as unknown as { discount?: unknown }).discount)
            return d ? (
              <div className="flex justify-between text-sm" data-testid="discount-row">
                <span className="text-white/50">
                  {discountLabel(d)}
                  {d.reason && <span className="text-white/30 text-xs ml-1.5">· {d.reason}</span>}
                </span>
                <span className="text-emerald-400">{'-' + fmt(d.amount)}</span>
              </div>
            ) : null
          })()}
          {displayTaxAmt > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-white/40">Tax ({Math.round((isDetailer ? detailerTaxRate : taxRate) * 10000) / 100}%)</span>
              <span className="text-white/60">{fmt(displayTaxAmt)}</span>
            </div>
          )}
          <div className="flex justify-between items-baseline border-t border-white/8 pt-3 mt-1">
            <span className="font-condensed font-bold text-white text-lg tracking-wide">
              {tipAmountCents > 0 ? 'CUSTOMER TOTAL' : 'GRAND TOTAL'}
            </span>
            <span className="font-condensed font-bold text-orange text-4xl">{fmt(displayTotal)}</span>
          </div>
          {tipAmountCents > 0 && (
            <>
              <div className="flex justify-between text-sm border-t border-white/8 pt-3">
                <span className="text-white/50">Tip received</span>
                <span className="text-emerald-400 font-medium">+{fmt(tipDollars)}</span>
              </div>
              <div className="flex justify-between items-baseline border-t border-white/8 pt-3">
                <span className="font-condensed font-bold text-white text-lg tracking-wide">TOTAL RECEIVED</span>
                <span className="font-condensed font-bold text-emerald-400 text-4xl">{fmt(totalReceived)}</span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Tip pending indicator — visible while awaiting payment, hidden once paid */}
      {isAwaitingPayment && tipAmountCents > 0 && (
        <div className="flex items-start gap-3 bg-yellow-500/8 border border-yellow-500/25 rounded-xl px-4 py-3">
          <svg className="w-4 h-4 text-yellow-400 mt-0.5 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
          </svg>
          <p className="text-yellow-400/90 text-sm leading-snug">
            Customer added a <span className="font-semibold">{fmt(tipDollars)}</span> tip when confirming payment. Will appear in Total Received once you mark this invoice paid.
          </p>
        </div>
      )}

      {/* Per-Job P&L — shown only after financials are posted */}
      {isPaid && invoice.financials_posted && (() => {
        const pnl = calcJobPnL(invoice)
        return (
          <div className="bg-[#1a1f1a] border border-success/20 rounded-2xl overflow-hidden">
            <div className="px-5 py-3 border-b border-success/15 bg-success/[0.04]">
              <p className="text-success/70 text-xs font-semibold uppercase tracking-widest">Per-Job P&L</p>
            </div>
            <div className="p-5 space-y-3">

              {/* Revenue breakdown */}
              <div className="space-y-1.5">
                <div className="flex justify-between items-baseline text-sm">
                  <span className="text-white/70 font-medium">Revenue Collected</span>
                  <span className="text-white font-semibold">{fmt(pnl.grandTotal)}</span>
                </div>
                {pnl.partsRevenue > 0 && (
                  <div className="flex justify-between text-xs pl-4">
                    <span className="text-white/40">Parts Revenue</span>
                    <span className="text-white/60">{fmt(pnl.partsRevenue)}</span>
                  </div>
                )}
                {pnl.laborIncome > 0 && (
                  <div className="flex justify-between text-xs pl-4">
                    <span className="text-white/40">{isDetailer ? 'Service Income' : 'Labor Income'}</span>
                    <span className="text-white/60">{fmt(pnl.laborIncome)}</span>
                  </div>
                )}
                {pnl.serviceCallRevenue > 0 && (
                  <div className="flex justify-between text-xs pl-4">
                    <span className="text-white/40">Service Call Fees</span>
                    <span className="text-white/60">{fmt(pnl.serviceCallRevenue)}</span>
                  </div>
                )}
                {pnl.shopSuppliesTotal > 0 && (
                  <div className="flex justify-between text-xs pl-4">
                    <span className="text-white/40">{isDetailer ? 'Detailing Supplies Charged' : 'Shop Supplies Charged'}</span>
                    <span className="text-white/60">{fmt(pnl.shopSuppliesTotal)}</span>
                  </div>
                )}
                {pnl.taxAmount > 0 && (
                  <div className="flex justify-between text-xs pl-4">
                    <span className="text-white/40">Tax Collected</span>
                    <span className="text-white/60">{fmt(pnl.taxAmount)}</span>
                  </div>
                )}
              </div>

              {/* COGS */}
              {pnl.cogsTotal > 0 && (
                <div className="space-y-1.5 border-t border-white/8 pt-3">
                  <div className="flex justify-between items-baseline text-sm">
                    <span className="text-white/70 font-medium">Cost of Goods Sold</span>
                    <span className="text-danger">−{fmt(pnl.cogsTotal)}</span>
                  </div>
                  {pnl.totalPartsCost > 0 && (
                    <div className="flex justify-between text-xs pl-4">
                      <span className="text-white/40">Parts Cost</span>
                      <span className="text-danger/70">−{fmt(pnl.totalPartsCost)}</span>
                    </div>
                  )}
                  {pnl.shopSuppliesCost > 0 && (
                    <div className="flex justify-between text-xs pl-4">
                      <span className="text-white/40">{isDetailer ? 'Detailing Supplies Cost' : 'Shop Supplies Cost'}</span>
                      <span className="text-danger/70">−{fmt(pnl.shopSuppliesCost)}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Tax remitted */}
              {pnl.taxAmount > 0 && (
                <div className="flex justify-between text-sm border-t border-white/8 pt-3">
                  <span className="text-white/50">Tax Remitted</span>
                  <span className="text-white/40">−{fmt(pnl.taxAmount)}</span>
                </div>
              )}

              {/* Fuel cost */}
              {pnl.fuelCost > 0 && (
                <div className="space-y-1 border-t border-white/8 pt-3">
                  <div className="flex justify-between text-sm">
                    <span className="text-white/50">Fuel Cost</span>
                    <span className="text-danger/80">−{fmt(pnl.fuelCost)}</span>
                  </div>
                  {invoice.miles_driven != null && invoice.fuel_price_per_gallon != null && averageMpg && (
                    <div className="flex justify-between text-xs pl-4">
                      <span className="text-white/30">
                        {invoice.miles_driven} mi ÷ {averageMpg} MPG @ ${Number(invoice.fuel_price_per_gallon).toFixed(3)}/gal
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Per-job breakdown (multi-job only) */}
              {Array.isArray(invoice.jobs) && invoice.jobs.length > 1 && (
                <div className="space-y-2 border-t border-white/8 pt-3">
                  <p className="text-white/30 text-[10px] uppercase tracking-widest">By Service</p>
                  {(invoice.jobs as MultiJobEntry[]).map((j, i) => (
                    <JobBreakdownRow key={j.id ?? i} j={j} idx={i} />
                  ))}
                </div>
              )}

              {/* Net Profit */}
              <div className="flex justify-between items-baseline border-t border-success/20 pt-3 mt-1">
                <div>
                  <span className="font-condensed font-bold text-white text-lg tracking-wide">NET PROFIT</span>
                  <span className="text-white/30 text-xs ml-2">{pnl.netMargin}% margin</span>
                </div>
                <span
                  className="font-condensed font-bold text-4xl"
                  style={{ color: pnl.netProfit >= 0 ? '#10b981' : '#ef4444' }}
                >
                  {fmt(pnl.netProfit)}
                </span>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Payment Instructions */}
      <div className="bg-[#222222] border border-white/8 rounded-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3 border-b border-white/8 bg-white/[0.02]">
          <p className="text-white/50 text-xs font-semibold uppercase tracking-widest">Payment Instructions</p>
          <span className="text-white/25 text-xs">Shown to customer</span>
        </div>
        <div className="p-5 space-y-3">
          {isPaid ? (
            <p className="text-white/60 text-sm whitespace-pre-wrap leading-relaxed">
              {invoice.payment_instructions || <span className="text-white/25 italic">No payment instructions provided.</span>}
            </p>
          ) : (
            <>
              <textarea
                rows={5}
                className="nwi-input resize-y text-sm w-full"
                placeholder="Enter payment methods and instructions for your customer. Example: 'Payment accepted via Venmo (@username), Zelle (phone), Cash App ($cashtag), or cash on delivery. Please pay within 7 days of receiving this invoice.'"
                value={paymentInstr}
                onChange={e => setPaymentInstr(e.target.value)}
              />
              <button
                onClick={handleSaveInstructions}
                disabled={savingInstr || paymentInstr === (invoice.payment_instructions ?? '')}
                className="px-4 py-2 bg-white/10 hover:bg-white/15 disabled:opacity-40 text-white text-sm font-medium rounded-lg transition-colors"
              >
                {savingInstr ? 'Saving…' : 'Save Instructions'}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Action buttons */}
      {isInProgress && (
        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={() => setShowFinalizeModal(true)}
            className="flex items-center gap-2 px-6 py-3 bg-[#FF6600] hover:bg-orange-600 text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors shadow-md shadow-orange/20"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
            </svg>
            Finalize Invoice
          </button>
          <button
            onClick={() => router.push('/financials?tab=invoices')}
            className="px-5 py-3 border border-white/15 hover:border-white/30 text-white/50 hover:text-white text-sm font-medium rounded-xl transition-colors"
          >
            Back to Invoices
          </button>
        </div>
      )}

      {isAwaitingPayment && (
        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={() => setShowPaidModal(true)}
            className="flex items-center gap-2 px-6 py-3 bg-success hover:bg-green-600 text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors shadow-md shadow-success/20"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
            </svg>
            Mark as Paid
          </button>
          <button
            onClick={() => setShowSendModal(true)}
            className="flex items-center gap-2 px-6 py-3 border border-white/20 hover:border-white/35 text-white/70 hover:text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/>
            </svg>
            {invoice.times_sent > 0 ? 'Resend Invoice' : 'Send Invoice'}
          </button>
          {/* NOT shown once paid: the API refuses it, and offering a button that returns
              an error is worse than not offering one. */}
          {!isPaid && (
            <button
              onClick={handleReopen}
              disabled={reopening}
              className="flex items-center gap-2 px-6 py-3 border border-white/20 hover:border-white/35 disabled:opacity-50 text-white/70 hover:text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h10a5 5 0 010 10h-3m-7-10l4-4m-4 4l4 4" />
              </svg>
              {reopening ? 'Reopening...' : 'Reopen Invoice'}
            </button>
          )}
          <button
            onClick={() => router.push('/financials?tab=invoices')}
            className="px-5 py-3 border border-white/15 hover:border-white/30 text-white/50 hover:text-white text-sm font-medium rounded-xl transition-colors"
          >
            Back to Invoices
          </button>
        </div>
      )}

      {isPaid && (
        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={() => setShowSendModal(true)}
            className="flex items-center gap-2 px-6 py-3 border border-white/20 hover:border-white/35 text-white/70 hover:text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/>
            </svg>
            Resend as Receipt
          </button>
          <button
            onClick={() => router.push('/financials?tab=invoices')}
            className="px-5 py-3 border border-white/15 hover:border-white/30 text-white/50 hover:text-white text-sm font-medium rounded-xl transition-colors"
          >
            Back to Invoices
          </button>
        </div>
      )}

      {/* Timeline */}
      <Timeline events={timelineEvents} />

      {/* Modals */}
      {showFinalizeModal && (
        <FinalizeConfirmModal
          grandTotal={grandTotal}
          onConfirm={handleFinalize}
          onCancel={() => setShowFinalizeModal(false)}
          loading={finalizing}
        />
      )}

      {showPaidModal && (
        <MarkAsPaidModal
          grandTotal={grandTotal}
          averageMpg={averageMpg}
          fuelType={fuelType}
          onConfirm={handleMarkAsPaid}
          onCancel={() => setShowPaidModal(false)}
          loading={markingPaid}
        />
      )}

      {showSendModal && (
        <SendInvoiceModal
          invoice={invoice}
          invoiceUrl={invoiceUrl}
          bizName={bizName}
          techName={techName}
          onSent={updated => { setInvoice(updated); showToast('Invoice sent!') }}
          onClose={() => setShowSendModal(false)}
        />
      )}

      {toast && <Toast msg={toast.msg} type={toast.type} />}
    </div>
  )
}
