'use client'

import { exemptSettings, exemptionPrintLine, parseExemption } from '@/lib/tax-exemption'
import { useState, useEffect, useRef, useCallback } from 'react'
import { useTaxSettings } from '@/lib/use-tax-settings'
import { computeTax, parseBreakdown, taxDisplayRows, mergeBreakdowns, breakdownTaxTotal } from '@/lib/tax'
import { PAYMENT_TERMS, PAYMENT_TERMS_LABEL } from '@/lib/hd/payment-terms'
import { segmentedLine, segmentHeading } from '@/lib/invoice-document'
import { useExtrasSettingsState } from '@/lib/use-extras-settings'
import {
  computeExtras, extrasColumns, extrasDisplayRows, extrasFromDocument,
  extrasTaxBuckets, partsBaseFromLines, extrasAgree,
} from '@/lib/billable-extras'
import { useRouter } from 'next/navigation'
import type { WorkOrderHold } from '@/lib/invoice-work-order-hold'
import type { Invoice, ShopSupplyItem, AdditionalPartItem, AdditionalLaborItem, ServiceLine, Adjustment, AdjustmentPreset } from '@/types/financials'
import { money } from '@/lib/format'
import { useServiceCallSettingsState } from '@/lib/use-service-call-settings'
import { hasServiceCallColumn, serviceCallBuckets, serviceCallColumns, serviceCallOf, serviceCallRow } from '@/lib/service-call'
import ServiceCallField from '@/components/shared/ServiceCallField'
import { LineDetail } from '@/components/shared/LineItemEditor'
import OdometerField from '@/components/shared/OdometerField'
import { odometerBody, odometerText } from '@/lib/odometer'
import { applyDiscount, discountLabel, laborFromLines, parseDiscount } from '@/lib/document-discount'
import {
  DiscountEditor, draftFrom, discountFromDraft, type DiscountDraft,
} from '@/components/shared/DiscountEditor'
import { ldVehicleDetailLine } from '@/lib/vehicle-detail'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const fmt = (n: number) =>
  money(n)

function round2(n: number) {
  return Math.round(n * 100) / 100
}

function uuid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36)
}

// ─── Toast ────────────────────────────────────────────────────────────────────

function Toast({ msg, type }: { msg: string; type: 'success' | 'error' }) {
  return (
    <div className={`fixed bottom-24 sm:bottom-6 left-1/2 -translate-x-1/2 z-[100] px-5 py-3 rounded-xl border shadow-2xl text-sm font-semibold whitespace-nowrap ${
      type === 'success'
        ? 'border-success/40 bg-success/10 text-success'
        : 'border-danger/40 bg-danger/10 text-danger'
    }`}>
      {msg}
    </div>
  )
}

// ─── Section card wrapper ─────────────────────────────────────────────────────

function Section({ label, children, action }: {
  label: string
  children: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="bg-[#222222] border border-white/8 rounded-2xl overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3 border-b border-white/8 bg-white/[0.02]">
        <p className="text-white/50 text-xs font-semibold uppercase tracking-widest">{label}</p>
        {action}
      </div>
      <div className="p-5">{children}</div>
    </div>
  )
}

// ─── Diagnostics panel ───────────────────────────────────────────────────────

function DiagnosticsPanel({ vin, onClose }: { vin: string | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false)

  function copyVin() {
    if (!vin) return
    navigator.clipboard.writeText(vin).catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const tools = [
    { label: 'DTC Lookup',     icon: '🔍', hint: 'Diagnostic trouble codes' },
    { label: 'Recall Lookup',  icon: '⚠️', hint: 'NHTSA recall database' },
    { label: 'Known Issues',   icon: '📋', hint: 'Common complaints by model' },
    { label: 'Fluid Specs',    icon: '🛢️', hint: 'Oil, coolant, brake fluid' },
    { label: 'Tire Specs',     icon: '⭕', hint: 'Size, torque, pressure' },
  ]

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="w-full max-w-sm bg-[#1a1a1a] border border-white/10 rounded-2xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10">
          <div>
            <p className="text-white font-semibold">Diagnostic Tools</p>
            <p className="text-white/40 text-xs mt-0.5">Opens QuickWrench with this vehicle</p>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-white/40 hover:text-white rounded-lg hover:bg-white/10 transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {vin && (
          <div className="mx-5 mt-4 flex items-center gap-3 px-4 py-3 bg-white/5 rounded-xl border border-white/10">
            <div className="flex-1 min-w-0">
              <p className="text-white/30 text-[10px] uppercase tracking-widest">VIN</p>
              <p className="text-white font-mono text-sm truncate">{vin}</p>
            </div>
            <button
              onClick={copyVin}
              className="flex-shrink-0 text-xs px-3 py-1.5 border border-white/20 hover:border-orange/40 text-white/60 hover:text-orange rounded-lg transition-colors"
            >
              {copied ? '✓' : 'Copy'}
            </button>
          </div>
        )}

        <div className="p-5 space-y-2">
          {tools.map(t => (
            <a
              key={t.label}
              href={vin ? `/quickwrench?vin=${encodeURIComponent(vin)}` : '/quickwrench'}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-3 px-4 py-3 rounded-xl border border-white/8 hover:border-orange/30 hover:bg-orange/5 transition-colors group"
            >
              <span className="text-lg">{t.icon}</span>
              <div className="flex-1 min-w-0">
                <p className="text-white text-sm font-medium group-hover:text-orange transition-colors">{t.label}</p>
                <p className="text-white/30 text-xs">{t.hint}</p>
              </div>
              <svg className="w-4 h-4 text-white/20 group-hover:text-orange/60 transition-colors" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                <polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
              </svg>
            </a>
          ))}
        </div>
      </div>
    </div>
  )
}

// ─── Shop Supply row ──────────────────────────────────────────────────────────

function SupplyRow({
  item,
  onChange,
  onRemove,
}: {
  item: ShopSupplyItem
  onChange: (updated: ShopSupplyItem) => void
  onRemove: () => void
}) {
  function update(field: keyof ShopSupplyItem, val: string | number) {
    const updated = { ...item, [field]: val }
    updated.total = round2(Number(updated.qty) * Number(updated.unit_cost))
    onChange(updated)
  }

  return (
    <div className="grid grid-cols-[1fr_64px_88px_84px_32px] gap-2 items-center">
      <input
        className="nwi-input py-2 text-sm"
        placeholder="Name"
        value={item.name}
        onChange={e => update('name', e.target.value)}
      />
      <input
        type="number" min="0" step="1"
        className="nwi-input py-2 text-sm text-center"
        value={item.qty}
        onChange={e => update('qty', Number(e.target.value))}
      />
      <input
        type="number" min="0" step="0.01"
        className="nwi-input py-2 text-sm text-right"
        placeholder="0.00"
        value={item.unit_cost}
        onChange={e => update('unit_cost', Number(e.target.value))}
      />
      <div className="nwi-input py-2 text-sm text-right bg-white/5 text-white/60 cursor-default">
        {fmt(item.total)}
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="text-white/25 hover:text-danger transition-colors text-xl leading-none flex items-center justify-center"
      >
        ×
      </button>
    </div>
  )
}

// ─── Additional Part row ──────────────────────────────────────────────────────

function PartRow({
  item,
  markupPct,
  onChange,
  onRemove,
}: {
  item: AdditionalPartItem
  markupPct: number
  onChange: (updated: AdditionalPartItem) => void
  onRemove: () => void
}) {
  function update(field: keyof AdditionalPartItem, val: string | number) {
    const updated = { ...item, [field]: val }
    updated.total = round2(Number(updated.qty) * Number(updated.unit_cost) * (1 + markupPct / 100))
    onChange(updated)
  }

  return (
    <div className="grid grid-cols-[1fr_64px_88px_84px_32px] gap-2 items-center">
      <input
        className="nwi-input py-2 text-sm"
        placeholder="Part description"
        value={item.description}
        onChange={e => update('description', e.target.value)}
      />
      <input
        type="number" min="0" step="1"
        className="nwi-input py-2 text-sm text-center"
        value={item.qty}
        onChange={e => update('qty', Number(e.target.value))}
      />
      <input
        type="number" min="0" step="0.01"
        className="nwi-input py-2 text-sm text-right"
        placeholder="Cost"
        value={item.unit_cost}
        onChange={e => update('unit_cost', Number(e.target.value))}
      />
      <div className="nwi-input py-2 text-sm text-right bg-white/5 text-white/60 cursor-default">
        {fmt(item.total)}
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="text-white/25 hover:text-danger transition-colors text-xl leading-none flex items-center justify-center"
      >
        ×
      </button>
    </div>
  )
}

// ─── Additional Labor row ─────────────────────────────────────────────────────

function LaborRow({
  item,
  onChange,
  onRemove,
  isDetailer = false,
}: {
  item: AdditionalLaborItem
  onChange: (updated: AdditionalLaborItem) => void
  onRemove: () => void
  isDetailer?: boolean
}) {
  function update(field: keyof AdditionalLaborItem, val: string | number) {
    const updated = { ...item, [field]: val }
    if (isDetailer) {
      updated.hours    = 1
      updated.subtotal = round2(Number(updated.rate))
    } else {
      updated.subtotal = round2(Number(updated.hours) * Number(updated.rate))
    }
    onChange(updated)
  }

  if (isDetailer) {
    return (
      <div className="grid grid-cols-[1fr_88px_84px_32px] gap-2 items-center">
        <input
          className="nwi-input py-2 text-sm"
          placeholder="Service description"
          value={item.description}
          onChange={e => update('description', e.target.value)}
        />
        <input
          type="number" min="0" step="5"
          className="nwi-input py-2 text-sm text-right"
          placeholder="Price"
          value={item.rate}
          onChange={e => update('rate', Number(e.target.value))}
        />
        <div className="nwi-input py-2 text-sm text-right bg-white/5 text-white/60 cursor-default">
          {fmt(item.subtotal)}
        </div>
        <button
          type="button"
          onClick={onRemove}
          className="text-white/25 hover:text-danger transition-colors text-xl leading-none flex items-center justify-center"
        >
          ×
        </button>
      </div>
    )
  }

  return (
    <div className="grid grid-cols-[1fr_72px_88px_84px_32px] gap-2 items-center">
      <input
        className="nwi-input py-2 text-sm"
        placeholder="Description"
        value={item.description}
        onChange={e => update('description', e.target.value)}
      />
      <input
        type="number" min="0" step="0.1"
        className="nwi-input py-2 text-sm text-center"
        value={item.hours}
        onChange={e => update('hours', Number(e.target.value))}
      />
      <input
        type="number" min="0" step="5"
        className="nwi-input py-2 text-sm text-right"
        placeholder="Rate"
        value={item.rate}
        onChange={e => update('rate', Number(e.target.value))}
      />
      <div className="nwi-input py-2 text-sm text-right bg-white/5 text-white/60 cursor-default">
        {fmt(item.subtotal)}
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="text-white/25 hover:text-danger transition-colors text-xl leading-none flex items-center justify-center"
      >
        ×
      </button>
    </div>
  )
}

// ─── Service Line row (detailer) ──────────────────────────────────────────────

function ServiceLineRow({
  item,
  onChange,
  onRemove,
}: {
  item: ServiceLine
  onChange: (updated: ServiceLine) => void
  onRemove: () => void
}) {
  return (
    <div className="grid grid-cols-[1fr_120px_32px] gap-2 items-center">
      <input
        className="nwi-input py-2 text-sm"
        placeholder="Service name"
        value={item.service_name}
        onChange={e => onChange({ ...item, service_name: e.target.value })}
      />
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">$</span>
        <input
          type="number" min="0" step="5"
          className="nwi-input py-2 text-sm text-right pl-6"
          placeholder="0"
          value={item.price_cents / 100}
          onChange={e => onChange({ ...item, price_cents: Math.round((Number(e.target.value) || 0) * 100) })}
        />
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="text-white/25 hover:text-danger transition-colors text-xl leading-none flex items-center justify-center"
      >
        ×
      </button>
    </div>
  )
}

// ─── Adjustment row (detailer) ────────────────────────────────────────────────

function AdjustmentRow({
  item,
  onChange,
  onRemove,
}: {
  item: Adjustment
  onChange: (updated: Adjustment) => void
  onRemove: () => void
}) {
  return (
    <div className="grid grid-cols-[1fr_120px_32px] gap-2 items-center">
      <input
        className="nwi-input py-2 text-sm"
        placeholder="Adjustment name"
        value={item.name}
        onChange={e => onChange({ ...item, name: e.target.value })}
      />
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40 text-sm">$</span>
        <input
          type="number" step="0.01"
          className="nwi-input py-2 text-sm text-right pl-6"
          placeholder="0.00"
          value={item.price_cents / 100}
          onChange={e => onChange({ ...item, price_cents: Math.round((Number(e.target.value) || 0) * 100) })}
        />
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="text-white/25 hover:text-danger transition-colors text-xl leading-none flex items-center justify-center"
      >
        ×
      </button>
    </div>
  )
}

// ─── Column headers for editable lists ────────────────────────────────────────

function ListHeader({ cols }: { cols: string[] }) {
  return (
    <div className={`hidden sm:grid gap-2 px-1 mb-1`}
      style={{ gridTemplateColumns: cols.map((_, i) => i === 0 ? '1fr' : i === cols.length - 1 ? '32px' : (cols[i] === 'Total' ? '84px' : cols[i] === 'Rate' || cols[i] === 'Cost' ? '88px' : '64px')).join(' ') }}>
      {cols.map(c => (
        <span key={c} className={`text-white/25 text-[10px] uppercase tracking-widest ${c === 'Total' || c === 'Rate' || c === 'Cost' ? 'text-right' : c === 'Qty' || c === 'Hrs' ? 'text-center' : ''}`}>
          {c}
        </span>
      ))}
    </div>
  )
}

// ─── Finalize Confirm Modal ───────────────────────────────────────────────────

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
              <span className="text-orange font-semibold">
                {money(grandTotal)}
              </span>.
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

// ─── Main component ───────────────────────────────────────────────────────────

export default function InvoiceInProgressClient({
  invoice, isDetailer = false, workOrderHold = null,
}: {
  invoice: Invoice
  isDetailer?: boolean
  /** The work order this invoice was built from, and whether it is out being corrected
   *  (lib/invoice-work-order-hold). Null for a quote or from-scratch invoice. */
  workOrderHold?: WorkOrderHold | null
}) {
  const router = useRouter()
  // ── EDIT ON THE WORK ORDER (Dec 11, 2026) ──
  // The approved lines above are the work order's, read-only here because the work
  // order is where they are priced. This sends the invoice back so they can be fixed
  // there; Create Invoice on the work order then rebuilds THIS invoice, same number.
  const held = !!workOrderHold?.held
  const [showReturnModal, setShowReturnModal] = useState(false)
  const [returning,       setReturning]       = useState(false)
  async function handleReturnToWorkOrder() {
    if (!workOrderHold) return
    setReturning(true)
    try {
      const res  = await fetch(`/api/invoices/${invoice.id}/return-to-work-order`, { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Could not send this invoice back to its work order')
      window.location.href = `/work-orders/${json.work_order_id ?? workOrderHold.workOrderId}`
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Could not send this invoice back to its work order', 'error')
      setReturning(false)
      setShowReturnModal(false)
    }
  }

  // Editable state
  const [jobNotes,        setJobNotes]        = useState(invoice.job_notes ?? '')
  // Shop-only (migration 142). Nothing customer-facing reads this.
  const [internalNotes,   setInternalNotes]   = useState(invoice.internal_notes ?? '')
  // '' means "use the business default", resolved at finalize time rather than
  // baked in here — so changing the default in Settings still affects an invoice
  // that has not been finalized.
  const [paymentTerms,    setPaymentTerms]    = useState(invoice.payment_terms ?? '')
  const [shopDefaultTerms, setShopDefaultTerms] = useState<string>('')
  const [poNumber,        setPoNumber]        = useState(invoice.po_number ?? '')
  // The odometer at this service: invoices.mileage_at_service (since 098), the column the
  // send dialog writes too. Carried from the quote or work order; editable here.
  const [odometer,        setOdometer]        = useState(odometerText(invoice as unknown as Record<string, unknown>))
  // The ONLY extras inputs. Shop supplies has none on purpose - it is a percentage
  // from Settings, not a question anybody answers per invoice.
  const { settings: extrasSettings, loaded: extrasLoaded } = useExtrasSettingsState()
  const [travelHours,  setTravelHours]  = useState(Number(invoice.travel_hours  ?? 0))
  const [mileageMiles, setMileageMiles] = useState(Number(invoice.mileage_miles ?? 0))
  // THE SERVICE CALL FEE (migration 180): the amount this invoice recorded or carried,
  // editable while it is in progress. Its tax treatment is the invoice's own record; a
  // fee first added here takes the shop's. Not on a detailer's invoice, and not offered
  // on a database without the column.
  const storedCall    = serviceCallOf(invoice as unknown as Record<string, unknown>)
  const callAvailable = !isDetailer && hasServiceCallColumn(invoice as unknown as Record<string, unknown>)
  const callState     = useServiceCallSettingsState()
  const [callFee, setCallFee] = useState(storedCall.fee)
  const callTax  = storedCall.fee > 0 ? storedCall.tax : callState.settings.tax
  const showCall = callAvailable && (storedCall.fee > 0 || callFee > 0 || callState.settings.bill)
  const [shopSupplies,    setShopSupplies]    = useState<ShopSupplyItem[]>(
    Array.isArray(invoice.shop_supplies)    ? invoice.shop_supplies    : []
  )
  const [additionalParts, setAdditionalParts] = useState<AdditionalPartItem[]>(
    Array.isArray(invoice.additional_parts) ? invoice.additional_parts : []
  )
  const [additionalLabor, setAdditionalLabor] = useState<AdditionalLaborItem[]>(
    Array.isArray(invoice.additional_labor) ? invoice.additional_labor : []
  )
  // Detailer-only editable state
  const [serviceLines,    setServiceLines]    = useState<ServiceLine[]>(
    Array.isArray(invoice.service_lines) ? invoice.service_lines : []
  )
  const [adjLines,        setAdjLines]        = useState<Adjustment[]>(
    Array.isArray(invoice.adjustments) ? invoice.adjustments : []
  )
  const [adjPresets,      setAdjPresets]      = useState<AdjustmentPreset[]>([])
  // The discount this invoice recorded or carried from its quote or work order
  // (migration 165). Editable while the invoice is in progress.
  const storedDisc = parseDiscount((invoice as unknown as { discount?: unknown }).discount)
  const [discountDraft, setDiscountDraft] = useState<DiscountDraft>(() => draftFrom(storedDisc))

  // UI state
  const [saving,          setSaving]          = useState(false)
  const [finalizing,      setFinalizing]      = useState(false)
  const [showFinalizeModal, setShowFinalizeModal] = useState(false)
  const [toast,           setToast]           = useState<{ msg: string; type: 'success' | 'error' } | null>(null)
  // Open by default when the invoice's OWN lines are the only itemization on the page.
  // A work-order invoice has no source quote, so collapsed it showed "Authorized Work
  // $156.66" with empty space under it and nothing else on the screen listing the
  // work - which reads as an invoice that lost its line items. A quote-sourced invoice
  // shows its lines in the quote block, so that one stays collapsed.
  const [estimateOpen,    setEstimateOpen]    = useState(
    !invoice.source_quote_id &&
    Array.isArray(invoice.line_items) &&
    invoice.line_items.length > 0,
  )
  const [showDiagPanel,   setShowDiagPanel]   = useState(false)

  const toastRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function showToast(msg: string, type: 'success' | 'error' = 'success') {
    if (toastRef.current) clearTimeout(toastRef.current)
    setToast({ msg, type })
    toastRef.current = setTimeout(() => setToast(null), 3500)
  }

  // The shop's default terms, so the picker's "Use my default" option can name it.
  useEffect(() => {
    fetch('/api/user/profile')
      .then(r => r.json())
      .then(j => { if (typeof j?.default_payment_terms === 'string') setShopDefaultTerms(j.default_payment_terms) })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!isDetailer) return
    fetch('/api/detailer-adjustments')
      .then(r => r.json())
      .then(json => { if (Array.isArray(json.presets)) setAdjPresets(json.presets) })
      .catch(() => {})
  }, [isDetailer])

  // ── Derived values ─────────────────────────────────────────────────────────

  // THE TAX EXEMPTION (migration 198), carried from the quote or work order with its
  // certificate. Read-only here: the approved buckets already carry it, and anything
  // added on this screen is priced under it too. Changing it means changing the quote
  // or work order, because the carried tax is never recomputed on the invoice.
  const shopTaxSettings  = useTaxSettings()
  const invoiceExemption = parseExemption((invoice as unknown as { tax_exemption?: unknown }).tax_exemption)
  const taxSettings      = exemptSettings(shopTaxSettings, invoiceExemption, null, shopTaxSettings)
  const sq          = invoice.source_quote
  // The invoice's own column first (migration 142). A work-order invoice has no
  // source quote, so this read 0 and the Original Estimate showed parts at cost.
  const markupPct   = invoice.parts_markup_percent ?? sq?.parts_markup_percent ?? 0
  const taxRate     = invoice.tax_rate          // decimal, e.g. 0.0875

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

  // Original quote totals (what was estimated) — mechanic model only
  const quotedPartsSubtotal  = sq
    ? round2(Number(sq.parts_subtotal ?? 0) * (1 + markupPct / 100))
    : 0
  const quotedLaborSubtotal  = Number(sq?.labor_subtotal ?? 0)
  const originalSubtotal     = invoice.subtotal  // mechanic baseline (parts + labor from quote)

  // Additional items totals (shared between mechanic and detailer)
  const shopSuppliesTotal    = round2(shopSupplies.reduce((s, i) => s + i.total, 0))
  const additionalPartsTotal = round2(additionalParts.reduce((s, i) => s + i.total, 0))
  const additionalLaborTotal = round2(additionalLabor.reduce((s, i) => s + i.subtotal, 0))

  // THE ADDITIONS THE INVOICE ALREADY STORED. A save writes subtotal = baseline plus
  // the additions, so invoice.subtotal holds them from then on; adding the current
  // additions on top of it counted every one twice on reopen (INV-2026-0001 opened at
  // 1,997.48 against a stored 998.74, and a second save would have written that).
  // They come out first and the current ones go back in, as the extras do - nothing
  // moves when nothing was edited. The converters write all three empty, so an
  // invoice never saved has nothing to take out.
  const storedSuppliesItems = round2((Array.isArray(invoice.shop_supplies) ? invoice.shop_supplies : []).reduce((s, i) => s + Number(i.total ?? 0), 0))
  const storedAddedParts    = round2((Array.isArray(invoice.additional_parts) ? invoice.additional_parts : []).reduce((s, i) => s + Number(i.total ?? 0), 0))
  const storedAddedLabor    = round2((Array.isArray(invoice.additional_labor) ? invoice.additional_labor : []).reduce((s, i) => s + Number(i.subtotal ?? 0), 0))
  const storedAdditions     = round2(storedSuppliesItems + storedAddedParts + storedAddedLabor)
  // The baseline: what the invoice was converted with, without the additions.
  const baselineSubtotal    = round2(Number(originalSubtotal ?? 0) - storedAdditions)

  // Detailer: service lines and adjustments drive the base subtotal (not originalSubtotal)
  // Sum cents first to avoid floating-point accumulation, then divide once
  const serviceLinesTotal = isDetailer ? serviceLines.reduce((s, sl) => s + sl.price_cents, 0) / 100 : 0
  const adjLinesTotal     = isDetailer ? adjLines.reduce((s, a) => s + a.price_cents, 0) / 100 : 0

  // ── BILLABLE EXTRAS: computed, never added as items ────────────────────────
  //
  // Shop supplies is a PERCENTAGE OF PARTS, not something anybody types in. It is set
  // once in Settings and after that it computes itself: parts change, the fee changes,
  // zero parts means no line at all. Travel and mileage are the same once hours or
  // miles are entered. All three print as their own labelled line rather than being
  // folded into parts.
  //
  // THE PARTS BASE is the parts on THIS document - the approved parts lines plus any
  // parts added since - and deliberately not a taxable base, which would already
  // contain a supplies fee and so charge supplies on supplies.
  // ── RETIREMENT OF THE ITEMISED SUPPLIES LIST ───────────────────────────────
  // Detailers keep it; the percentage fee does not apply to them. Everyone else sees
  // the percentage only. An invoice that ALREADY carries items keeps showing them
  // read-only, because they are part of what was sent.
  const legacySupplyItems  = shopSupplies
  const showSuppliesEditor = isDetailer

  // THE DOUBLE-CHARGE GUARD. If this invoice carries itemised supplies, the percentage
  // fee is suppressed - the customer has already been charged for supplies once and
  // must not be charged again when somebody reopens the document. This is what makes
  // the retirement safe for invoices that already exist rather than only for new ones.
  // The rule below covers it: no percentage the invoice did not record is ever applied.
  // SHOP SUPPLIES ON AN INVOICE: ONLY AT THE PERCENTAGE IT RECORDED. An invoice is an
  // existing document - it came from a quote or a work order, which recorded whether
  // and at what percentage it bills supplies - so the shop's current percentage never
  // reaches it. Reading Settings here would put a fee on an invoice that never had
  // one the moment it is opened (eight live ones on Nov 4, once Settings were read
  // correctly). A recorded percentage still bills: computeExtras treats it as proof.
  // Travel and mileage take the shop's current rates only for hours or miles typed
  // here, and a recorded rate wins.
  const extrasSettingsInForce = {
    ...extrasSettings, billShopSupplies: false, shopSuppliesPercent: null, shopSuppliesCap: null,
  }

  const approvedPartsBase = partsBaseFromLines(invoice.line_items)
  const partsOnDocument   = round2(approvedPartsBase + additionalPartsTotal + shopSuppliesTotal)

  // THE PERCENTAGE IN FORCE: the one stored on the document wins over the current
  // Settings value, so reopening an invoice cannot re-price it after the shop changes
  // its rate. Same rule as parts markup. NULL falls through to Settings, which is the
  // case for every document that predates the column.
  const extrasResult = computeExtras(
    partsOnDocument,
    {
      travelHours,
      mileageMiles,
      // THE TERMS THIS INVOICE WAS PRICED UNDER, read back off the document. These
      // win over the shop's current settings, and critically over the EXTRAS_OFF that
      // useExtrasSettings reports before the profile fetch resolves. Without them this
      // screen recomputed every extra as zero on first render and showed a subtotal
      // 0.77 BELOW the stored one - a charge silently removed from a live invoice.
      shopSuppliesPercentOverride: invoice.shop_supplies_percent_applied ?? null,
      shopSuppliesCapOverride:     invoice.shop_supplies_cap_applied ?? null,
      travelRateOverride:          invoice.travel_rate  ?? null,
      mileageRateOverride:         invoice.mileage_rate ?? null,
    },
    extrasSettingsInForce,
    Number(invoice.labor_rate ?? sq?.labor_rate ?? 0),
  )
  const extraRows = extrasDisplayRows(extrasResult)

  // What the document ALREADY had stored, so recomputing cannot double-charge. A
  // work-order invoice inherits the work order's extras inside its stored tax
  // breakdown; those amounts are removed from the approved bases below and the freshly
  // computed ones added back, which nets to zero change when nothing moved.
  const storedExtras = extrasFromDocument(invoice as unknown as Record<string, unknown>)

  // The service call fee the same way: the stored fee is inside the approved subtotal
  // and its labor base already, so only the CHANGE moves the figures - nothing when the
  // fee is as stored, and nothing at all on an invoice without one.
  const callNow     = callAvailable ? { fee: callFee, tax: callTax } : storedCall
  const callChanged = callNow.fee !== storedCall.fee || (callNow.fee > 0 && callNow.tax !== storedCall.tax)
  const callDelta   = callChanged ? round2(callNow.fee - storedCall.fee) : 0
  const callLaborDelta = callChanged
    ? round2(serviceCallBuckets(callNow).labor - serviceCallBuckets(storedCall).labor)
    : 0
  const callRowNow  = serviceCallRow(callNow)
  // Written when there is one, or to clear one the invoice had.
  const callPayload = callAvailable && (callFee > 0 || storedCall.fee > 0) ? serviceCallColumns(callFee, callTax) : {}

  // The extras columns, written only when something about them changed - hours, miles
  // or an amount - so saving an invoice nobody touched writes exactly what it had.
  const extrasChanged =
    extrasResult.travel.input  !== storedExtras.travel.input  || extrasResult.travel.amount  !== storedExtras.travel.amount ||
    extrasResult.mileage.input !== storedExtras.mileage.input || extrasResult.mileage.amount !== storedExtras.mileage.amount ||
    extrasResult.shopSupplies.amount !== storedExtras.shopSupplies.amount
  const extrasPayload = extrasChanged ? extrasColumns(extrasResult) : {}

  // Running total
  const newSubtotal  = isDetailer
    ? round2(serviceLinesTotal + adjLinesTotal + shopSuppliesTotal + additionalPartsTotal + additionalLaborTotal)
    // The extras are part of the subtotal, and the document's STORED extras come out
    // first so a recompute replaces them rather than stacking on top of them.
    : callDelta !== 0
      ? round2(
          baselineSubtotal + shopSuppliesTotal + additionalPartsTotal + additionalLaborTotal
          - storedExtras.total + extrasResult.total + callDelta,
        )
      : round2(
          baselineSubtotal + shopSuppliesTotal + additionalPartsTotal + additionalLaborTotal
          - storedExtras.total + extrasResult.total,
        )
  // ── Splitting the tax on an in-progress invoice ────────────────────────────
  // invoice.subtotal is ONE BLENDED NUMBER: parts, markup and labor are already
  // added together and there is no column that says how much of it was which. So the
  // baseline split has to come from somewhere it was recorded:
  //
  //   1. the invoice's own stored breakdown, if it was written after migration 140
  //   2. the source quote's parts_subtotal / labor_subtotal, if it came from a quote
  //
  // and if neither is available the split is simply unknown. It is only trusted when
  // the two components actually add back up to the subtotal -- without that check a
  // stale or partial baseline would silently tax the wrong amounts, which is worse
  // than not splitting at all.
  //
  // Additions are unambiguous: shop supplies and additional parts are parts,
  // additional labor is labor.
  // WITH A DISCOUNT STORED, the stored breakdown is AFTER it, and rebuilding the
  // baseline from that would take the discount off twice. The discount recorded the
  // split before it, and that is the baseline; it is applied once, below, to the
  // baseline plus whatever has been added. No discount: exactly as before.
  const storedTax  = storedDisc ? storedDisc.pre_tax_breakdown : parseBreakdown(invoice.tax_breakdown)
  const baseParts  = storedTax?.parts?.base ?? (sq ? quotedPartsSubtotal : null)
  const baseLabor  = storedTax?.labor?.base ?? (sq ? quotedLaborSubtotal : null)
  // MILEAGE IS IN THE SUBTOTAL AND IN NO TAX BUCKET, and so is a service call fee
  // recorded as untaxed. They come out before the split is checked against the
  // subtotal. Leaving the mileage in made every work-order invoice with mileage fail
  // this check and fall to the single-rate path below - which taxed the mileage.
  const untaxedStored = round2(serviceCallBuckets(storedCall).untaxed + storedExtras.mileage.amount)
  // A STORED breakdown was written by the same save that stored the additions, so its
  // bases hold them, and it is checked against the stored subtotal as it always was.
  // The quote's bases never held them: they are checked against the baseline without
  // the additions. That used to fail on any saved quote invoice with additions, which
  // sent it to the single-rate path.
  const subtotalForSplit = storedTax ? Number(originalSubtotal ?? 0) : baselineSubtotal
  const baselineReconciles =
    baseParts != null && baseLabor != null &&
    Math.abs((baseParts + baseLabor) - (untaxedStored > 0
      ? round2(subtotalForSplit - untaxedStored)
      : subtotalForSplit)) < 0.02

  // ── THE APPROVED FIGURE IS CARRIED, NOT RE-DERIVED ─────────────────────────
  //
  // This used to add the baseline and the additions together and tax the sum, which
  // re-rounds the baseline and lands a cent or two away from what the customer
  // approved on the work order. WO-2026-0011 approved 156.66; this screen showed
  // 156.67. WO-2026-0009 approved 374.85 and showed 374.87. The customer agrees to
  // one number and gets billed another, which is the kind of discrepancy a fleet
  // customer's AP department rejects the whole invoice over.
  //
  // ONE METHOD NOW, on both documents: tax is rounded per bucket where it is first
  // agreed, and after that it is SUMMED, never recomputed. The work order rounds each
  // segment; the invoice carries those figures and prices only what has been ADDED
  // since. mergeBreakdowns sums already-rounded amounts, which is exactly that rule.
  // The extras go in their own tax buckets: travel and mileage follow labour, shop
  // supplies follows parts, which is how the calculator already classifies them. The
  // document's stored extras are subtracted first for the same reason as the subtotal -
  // a work-order invoice already carries the work order's extras in its baseline, and
  // adding the recomputed figures without removing those would tax them twice.
  // Both are needed because the stored figures are the BASELINE the invoice already
  // carries: invoice.subtotal and the stored tax_breakdown include them. Recomputing
  // replaces rather than stacks. Now that recorded terms win, the two agree whenever
  // nothing has been edited, which is what extrasAgree asserts below.
  const storedExtraBuckets = extrasTaxBuckets(storedExtras)
  const extraBuckets       = extrasTaxBuckets(extrasResult)

  // The stored breakdown already taxed the stored additions, so only the change since
  // is priced here; the quote's bases never held them, so all of them are.
  const additionsTaxed = storedTax ? { parts: round2(storedSuppliesItems + storedAddedParts), labor: storedAddedLabor } : { parts: 0, labor: 0 }
  const addedParts = round2(
    shopSuppliesTotal + additionalPartsTotal - additionsTaxed.parts - storedExtraBuckets.parts + extraBuckets.parts,
  )
  const addedLabor = callLaborDelta !== 0
    ? round2(additionalLaborTotal - additionsTaxed.labor - storedExtraBuckets.labor + extraBuckets.labor + callLaborDelta)
    : round2(
        additionalLaborTotal - additionsTaxed.labor - storedExtraBuckets.labor + extraBuckets.labor,
      )

  // What was agreed. A work-order invoice has it stored; a quote-sourced one is priced
  // from the quote's own bases, which is what this screen already did.
  const approvedBreakdown = storedTax ?? (
    !isDetailer && baselineReconciles && taxSettings
      ? computeTax({ parts: baseParts ?? 0, labor: baseLabor ?? 0 }, taxSettings).breakdown
      : null
  )

  // Priced fresh, because nobody has agreed to it yet.
  const addedBreakdown = !isDetailer && taxSettings && (addedParts !== 0 || addedLabor !== 0)
    ? computeTax({ parts: addedParts, labor: addedLabor }, taxSettings).breakdown
    : null

  // Detailers are deliberately excluded: their service lines are neither parts nor
  // separately-stated repair labor, and they keep taxing the whole subtotal.
  const tax = !isDetailer && baselineReconciles && taxSettings
    ? { breakdown: mergeBreakdowns([approvedBreakdown, addedBreakdown]) }
    : null

  // The single-rate path (no split known) taxes the subtotal - never the mileage, and
  // never a service call fee recorded as untaxed. Mileage is not taxed, in any state.
  const untaxedNow = isDetailer ? 0 : round2(extrasResult.mileage.amount + serviceCallBuckets(callNow).untaxed)
  const preDiscountTax = tax ? breakdownTaxTotal(tax.breakdown)
    : untaxedNow > 0 ? round2(round2(newSubtotal - untaxedNow) * taxRate)
    : round2(newSubtotal * taxRate)

  // ── THE DISCOUNT (lib/document-discount, migration 165) ────────────────────
  // Applied LAST, to the approved lines plus the lines added since: the labour lines
  // and the parts lines, never the extras. Only the tax buckets it touches are
  // re-taxed, at this invoice's own rates; the rest keep the tax they carry.
  // Detailers are left out, as they are of the tax split.
  const discounting = isDetailer ? null : applyDiscount({
    discount:   discountFromDraft(discountDraft),
    laborLines: round2(laborFromLines(invoice.line_items) + additionalLaborTotal),
    partsLines: round2(approvedPartsBase + additionalPartsTotal),
    subtotal:   newSubtotal,
    breakdown:  tax ? tax.breakdown : null,
    taxAmount:  preDiscountTax,
    taxPct:     Number(taxRate ?? 0) * 100,
  })
  const discountOk      = !!discounting && discounting.ok
  const discountApplied = discounting && discounting.ok ? discounting.discount : null
  const discountError   = discounting && !discounting.ok ? discounting.error : null
  const finalBreakdown  = discounting && discounting.ok ? discounting.breakdown : (tax ? tax.breakdown : null)

  const newTaxAmount = discounting && discounting.ok ? discounting.taxAmount : preDiscountTax
  // Computed once: the Running Total needs to know whether a split exists before it
  // decides whether its total line still has to carry a rate.
  const taxSplitRows = tax && finalBreakdown ? taxDisplayRows(finalBreakdown) : []
  const grandTotal   = discounting && discounting.ok ? discounting.grandTotal : round2(newSubtotal + newTaxAmount)
  // What a save writes for the discount: the one applied, a null that clears one this
  // invoice had, or nothing at all - so an invoice that never had one writes nothing new.
  const discountPayload: Record<string, unknown> = isDetailer || !discountOk
    ? {}
    : discountApplied ? { discount: discountApplied } : storedDisc ? { discount: null } : {}

  // ── extrasAgree ON AN IN-PROGRESS INVOICE ──────────────────────────────────
  // It used to run only at convert and at finalize, which are the two moments nobody
  // is looking. In progress is the state a tech reads, and it is where INV-2026-0015
  // showed two different totals on one screen without anything objecting.
  //
  // Checked against the running subtotal minus the extras, so it asks the only
  // question that matters: is every charge this screen PRINTS inside the total it
  // shows? Surfaced in the UI rather than thrown - a tech mid-edit needs to be told,
  // not have the page collapse.
  const runningExtrasMismatch = extrasAgree(
    extrasResult,
    newSubtotal,
    round2(newSubtotal - extrasResult.total),
  )

  // ── Shop supply helpers ────────────────────────────────────────────────────

  function addSupply() {
    setShopSupplies(p => [...p, { id: uuid(), name: '', qty: 1, unit_cost: 0, total: 0 }])
  }

  const updateSupply = useCallback((id: string, updated: ShopSupplyItem) => {
    setShopSupplies(p => p.map(s => s.id === id ? updated : s))
  }, [])

  const removeSupply = useCallback((id: string) => {
    setShopSupplies(p => p.filter(s => s.id !== id))
  }, [])

  // ── Additional parts helpers ───────────────────────────────────────────────

  function addPart() {
    setAdditionalParts(p => [...p, { id: uuid(), description: '', qty: 1, unit_cost: 0, total: 0 }])
  }

  const updatePart = useCallback((id: string, updated: AdditionalPartItem) => {
    setAdditionalParts(p => p.map(x => x.id === id ? updated : x))
  }, [])

  const removePart = useCallback((id: string) => {
    setAdditionalParts(p => p.filter(x => x.id !== id))
  }, [])

  // ── Additional labor helpers ───────────────────────────────────────────────

  function addLabor() {
    const defaultRate = Number(sq?.labor_rate ?? 95)
    setAdditionalLabor(p => [...p, { id: uuid(), description: '', hours: 0, rate: defaultRate, subtotal: 0 }])
  }

  const updateLabor = useCallback((id: string, updated: AdditionalLaborItem) => {
    setAdditionalLabor(p => p.map(x => x.id === id ? updated : x))
  }, [])

  const removeLabor = useCallback((id: string) => {
    setAdditionalLabor(p => p.filter(x => x.id !== id))
  }, [])

  // ── Detailer: service line helpers ────────────────────────────────────────

  function addServiceLine() {
    setServiceLines(p => [...p, { service_name: '', vehicle_category: null, price_cents: 0 }])
  }

  const updateServiceLine = useCallback((idx: number, updated: ServiceLine) => {
    setServiceLines(p => p.map((s, i) => i === idx ? updated : s))
  }, [])

  const removeServiceLine = useCallback((idx: number) => {
    setServiceLines(p => p.filter((_, i) => i !== idx))
  }, [])

  // ── Detailer: adjustment helpers ──────────────────────────────────────────

  function addAdjLine(preset?: { name: string; price_cents: number }) {
    setAdjLines(p => [...p, { name: preset?.name ?? '', price_cents: preset?.price_cents ?? 0 }])
  }

  const updateAdjLine = useCallback((idx: number, updated: Adjustment) => {
    setAdjLines(p => p.map((a, i) => i === idx ? updated : a))
  }, [])

  const removeAdjLine = useCallback((idx: number) => {
    setAdjLines(p => p.filter((_, i) => i !== idx))
  }, [])

  // ── Finalize invoice ───────────────────────────────────────────────────────

  async function handleFinalize() {
    // Refuse rather than write a total that disagrees with its own printed lines.
    // This is the check that was missing: it ran at convert and at finalize-time on
    // the server, but not on the figures this screen was about to send.
    if (runningExtrasMismatch) {
      showToast('Cannot finalize: ' + runningExtrasMismatch)
      return
    }
    if (discountError) {
      showToast('Cannot finalize: ' + discountError, 'error')
      return
    }
    setFinalizing(true)
    try {
      // Save current progress first, then finalize
      await fetch(`/api/invoices/${invoice.id}/progress`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          job_notes:        jobNotes || null,
          internal_notes:   internalNotes || null,
          payment_terms:    paymentTerms || null,
          po_number:        poNumber || null,
          ...odometerBody(odometer, true),
          shop_supplies:    shopSupplies,
          // Computed, stored with the rate in force so a reopen cannot re-price it -
          // only when they changed (extrasPayload).
          ...extrasPayload,
          additional_parts: additionalParts,
          additional_labor: additionalLabor,
          ...(isDetailer ? { service_lines: serviceLines, adjustments: adjLines } : {}),
          subtotal:         newSubtotal,
          tax_amount:       newTaxAmount,
          // Null when the split could not be established -- see the derivation above.
          // A null here means the invoice keeps reading as pre-split rather than
          // claiming nothing was taxed.
          tax_breakdown:    tax ? finalBreakdown : null,
          total:            grandTotal,
          ...discountPayload,
          ...callPayload,
        }),
      })
      const res  = await fetch(`/api/invoices/${invoice.id}/finalize`, { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Finalize failed')
      showToast('Invoice finalized. Ready to send to customer.')
      setShowFinalizeModal(false)
      // Navigate to the same page — server will now render FinalizedInvoiceClient
      setTimeout(() => router.push(`/financials/invoices/${invoice.id}`), 1200)
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Finalize failed', 'error')
      setShowFinalizeModal(false)
    } finally {
      setFinalizing(false)
    }
  }

  // ── Save progress ──────────────────────────────────────────────────────────

  async function handleSave() {
    if (discountError) {
      showToast('Cannot save: ' + discountError, 'error')
      return
    }
    setSaving(true)
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/progress`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          job_notes:        jobNotes || null,
          internal_notes:   internalNotes || null,
          payment_terms:    paymentTerms || null,
          po_number:        poNumber || null,
          ...odometerBody(odometer, true),
          shop_supplies:    shopSupplies,
          // Computed, stored with the rate in force so a reopen cannot re-price it -
          // only when they changed (extrasPayload).
          ...extrasPayload,
          additional_parts: additionalParts,
          additional_labor: additionalLabor,
          ...(isDetailer ? { service_lines: serviceLines, adjustments: adjLines } : {}),
          subtotal:         newSubtotal,
          tax_amount:       newTaxAmount,
          // Null when the split could not be established -- see the derivation above.
          // A null here means the invoice keeps reading as pre-split rather than
          // claiming nothing was taxed.
          tax_breakdown:    tax ? finalBreakdown : null,
          total:            grandTotal,
          ...discountPayload,
          ...callPayload,
        }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Save failed')
      showToast('Progress saved')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Save failed', 'error')
    } finally {
      setSaving(false)
    }
  }

  // ── Vehicle & customer data ────────────────────────────────────────────────

  const vehicle     = invoice.vehicle
  const customer    = invoice.customer
  const vehicleLabel = vehicle
    ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')
    : '—'

  // ─────────────────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-5 pb-24 sm:pb-8">

      {/* Page header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">
              {invoice.invoice_number}
            </h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold" style={{ backgroundColor: '#f59e0b', color: '#ffffff' }}>
              In Progress
            </span>
          </div>
          {/* Live from the field below, so a PO typed here appears under the number
              immediately rather than only after the next save. */}
          {poNumber.trim() && (
            <p className="text-white/50 text-sm mt-1 font-mono">PO # {poNumber.trim()}</p>
          )}
          <p className="text-white/40 text-sm mt-1">
            Started {invoice.started_at
              ? new Date(invoice.started_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
              : '—'}
          </p>
        </div>
        <button
          onClick={() => router.push('/financials?tab=invoices')}
          className="flex items-center gap-2 px-4 py-2 border border-white/15 hover:border-white/30 text-white/50 hover:text-white text-sm rounded-lg transition-colors"
        >
          ← Return to Invoices
        </button>
      </div>

      {/* ── SECTION A0: the work order it was built from (lib/invoice-work-order-hold) ── */}
      {workOrderHold && held && (
        <div data-testid="invoice-held" className="px-4 py-3 rounded-xl border border-amber-400/40 bg-amber-400/10 space-y-2">
          <p className="text-amber-200 text-sm font-semibold">
            {workOrderHold.workOrderNumber ?? 'The work order'} is being edited.
          </p>
          <p className="text-white/60 text-sm">
            This invoice is out of date until you press Create Invoice on the work order. It keeps
            its number. Finalize and Save are off until then.
          </p>
          <a href={`/work-orders/${workOrderHold.workOrderId}`} className="inline-block text-orange text-sm font-semibold hover:underline">
            Open {workOrderHold.workOrderNumber ?? 'the work order'} →
          </a>
        </div>
      )}
      {workOrderHold && !held && (
        <div className="flex items-center justify-between gap-3 flex-wrap px-4 py-3 rounded-xl border border-white/10 bg-white/5">
          <span className="text-white/60 text-sm">
            Built from <span className="font-mono text-white/80">{workOrderHold.workOrderNumber ?? 'its work order'}</span>.
            Lines, description or tax wrong? Change them there.
          </span>
          <button
            data-testid="edit-work-order"
            onClick={() => setShowReturnModal(true)}
            disabled={saving || finalizing || returning}
            className="px-4 py-2 rounded-lg border border-white/20 hover:border-white/40 text-white text-sm font-semibold transition-colors disabled:opacity-50"
          >
            Edit work order
          </button>
        </div>
      )}

      {/* ── SECTION A: Source quote banner ── */}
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

      {invoiceExemption && (
        <div data-testid="invoice-tax-exempt" className="px-4 py-3 rounded-xl border border-blue/30 bg-blue/10 text-blue-light text-sm">
          {exemptionPrintLine(invoiceExemption)}
        </div>
      )}

      {/* ── SECTION B: Vehicle & customer ── */}
      <Section label="Vehicle & Customer">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <div className="space-y-1">
            <p className="text-white/30 text-xs uppercase tracking-widest">Vehicle</p>
            <p className="text-white font-medium">{vehicleLabel}</p>
            {vehicle?.vin && (
              <p className="text-white/40 text-xs font-mono">{vehicle.vin}</p>
            )}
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

      {/* ── SECTION C: Original estimate / authorized work (accordion) ──
          Hidden entirely when there is neither -- an empty accordion is what made
          this look broken. */}
      {hasEstimate && (
      <div className="bg-[#222222] border border-white/8 rounded-2xl overflow-hidden">
        <button
          onClick={() => setEstimateOpen(v => !v)}
          className="w-full flex items-center justify-between px-5 py-3 border-b border-white/8 bg-white/[0.02] hover:bg-white/[0.04] transition-colors"
        >
          <p className="text-white/50 text-xs font-semibold uppercase tracking-widest">{estimateTitle}</p>
          <div className="flex items-center gap-2">
            {estimateTotal != null && (
              <span className="text-white/60 text-sm font-mono">
                {fmt(estimateTotal)}
              </span>
            )}
            <svg
              className={`w-4 h-4 text-white/30 transition-transform ${estimateOpen ? 'rotate-180' : ''}`}
              fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </div>
        </button>
        {estimateOpen && sq && (
          <div className="p-5 space-y-3">
            {/* Original line items — grouped by job if multi-job */}
            {Array.isArray(sq.jobs) && sq.jobs.length > 1 ? (
              <div className="space-y-3">
                {sq.jobs.map((j, ji) => {
                  const jobPartsRev = j.parts.reduce((s, p) => s + p.unit_price * p.qty, 0)
                  const jobLabor    = j.labor_hours * j.labor_rate
                  return (
                    <div key={ji} className="rounded-xl border border-white/8 overflow-hidden">
                      <div className="flex items-center justify-between px-4 py-2.5 bg-white/[0.02] border-b border-white/8">
                        <p className="text-white font-semibold text-sm">{j.subtype}</p>
                        <span className="text-orange font-bold text-sm">
                          {fmt(jobPartsRev + jobLabor)}
                        </span>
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
              <div className="rounded-xl border border-white/8 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-white/8 bg-white/[0.02]">
                      <th className="text-left px-4 py-2 text-white/40 font-medium">Description</th>
                      <th className="text-right px-4 py-2 text-white/40 font-medium">Qty</th>
                      <th className="text-right px-4 py-2 text-white/40 font-medium">Unit</th>
                      <th className="text-right px-4 py-2 text-white/40 font-medium">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sq.line_items.map((li, i) => (
                      <tr key={i} className="border-b border-white/5 last:border-0">
                        <td className="px-4 py-2.5 text-white/70">
                          {li.description}
                          {li.customer_supplied && <span className="ml-1.5 text-[10px] uppercase tracking-wider text-white/45">customer supplied</span>}
                          <LineDetail text={li.detail} />
                        </td>
                        <td className="px-4 py-2.5 text-white/50 text-right">{li.quantity}</td>
                        <td className="px-4 py-2.5 text-white/50 text-right">{li.is_included ? 'included' : fmt(li.unit_price)}</td>
                        <td className="px-4 py-2.5 text-white font-medium text-right">{fmt(li.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {/* Financial breakdown */}
            <div className="space-y-1.5 border-t border-white/8 pt-3">
              {quotedPartsSubtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">
                    {isDetailer
                      ? 'Add-ons'
                      : `Parts${markupPct > 0 ? ` (incl. ${markupPct}% markup)` : ''}`}
                  </span>
                  <span className="text-white">{fmt(quotedPartsSubtotal)}</span>
                </div>
              )}
              {quotedLaborSubtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">
                    {isDetailer
                      ? 'Service Fee'
                      : `Labor${sq?.labor_hours && sq?.labor_rate
                          ? ` (${sq.labor_hours}h × ${fmt(sq.labor_rate)}/hr)`
                          : ''}`}
                  </span>
                  <span className="text-white">{fmt(quotedLaborSubtotal)}</span>
                </div>
              )}
              {Number(sq?.tax_amount ?? 0) > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/40">Tax ({sq?.tax_percent}%)</span>
                  <span className="text-white/60">{fmt(Number(sq.tax_amount))}</span>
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
            <div className="rounded-xl border border-white/8 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/8 bg-white/[0.02]">
                    <th className="text-left px-4 py-2 text-white/40 font-medium">Description</th>
                    <th className="text-right px-4 py-2 text-white/40 font-medium">Qty</th>
                    <th className="text-right px-4 py-2 text-white/40 font-medium">Unit</th>
                    <th className="text-right px-4 py-2 text-white/40 font-medium">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {ownLines.map((li, i) => {
                    // Same reading the customer's copy uses, so the two agree: the
                    // legacy "Segment 1 - " prefix is stripped, the segment is shown
                    // as its own tag, and an untitled line names its type instead of
                    // printing a blank cell against a dollar figure.
                    const seg = segmentedLine(li as unknown as Record<string, unknown>)
                    const partNo = (li as { part_number?: string | null }).part_number
                    const heading = segmentHeading(seg)
                    return (
                    <tr key={i} className="border-b border-white/5 last:border-0">
                      <td className="px-4 py-2.5 text-white/70">
                        {heading && (
                          <span className="block text-[10px] uppercase tracking-widest text-white/30">
                            {heading}
                          </span>
                        )}
                        {seg.description || ((li as { type?: string }).type === 'labor' ? 'Labor' : 'Parts')}
                        {partNo && (
                          <span className="block text-[11px] font-mono text-white/35">{partNo}</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-white/50 text-right">{li.quantity}</td>
                      <td className="px-4 py-2.5 text-white/50 text-right">{fmt(li.unit_price)}</td>
                      <td className="px-4 py-2.5 text-white font-medium text-right">{fmt(li.total)}</td>
                    </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="space-y-1.5 border-t border-white/8 pt-3">
              {/* ITEMIZED, because this block's subtotal already contains them. On
                  INV-2026-0015 the two lines summed to 138.86 and the subtotal read
                  139.63, and the missing 0.77 of shop supplies was nowhere on screen.
                  A charge folded silently into a subtotal is the thing the customer
                  phones about. Read as stored, never recomputed. */}
              {storedCall.fee > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Service Call Fee</span>
                  <span className="text-white">{fmt(storedCall.fee)}</span>
                </div>
              )}
              {extrasDisplayRows(storedExtras).map(r => (
                <div key={r.key} className="flex justify-between text-sm">
                  <span className="text-white/50">
                    {r.label}
                    {r.detail && <span className="text-white/30 text-xs ml-1.5">{r.detail}</span>}
                  </span>
                  <span className="text-white">{fmt(r.amount)}</span>
                </div>
              ))}
              <div className="flex justify-between text-sm">
                <span className="text-white/50">Subtotal</span>
                <span className="text-white">{fmt(Number(invoice.subtotal ?? 0))}</span>
              </div>
              {/* As stored: the discount the saved total already includes. */}
              {storedDisc && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">{discountLabel(storedDisc)}{storedDisc.reason ? ` · ${storedDisc.reason}` : ''}</span>
                  <span className="text-emerald-400">{'-' + fmt(storedDisc.amount)}</span>
                </div>
              )}
              {Number(invoice.tax_amount ?? 0) > 0 && (
                <div className="flex justify-between text-sm">
                  {/*
                    Qualified, not deleted. This is the tax on what was AUTHORIZED at
                    conversion; the Running Total below shows tax on the invoice as it
                    stands now. They are equal until something is added, which is why
                    an unqualified "Tax" here read as the same figure printed twice.
                  */}
                  <span className="text-white/40">Tax (authorized)</span>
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

      {/* ── SECTION C2: Detailer — Services ── */}
      {isDetailer && (
        <Section
          label="Services"
          action={
            <button
              onClick={addServiceLine}
              className="flex items-center gap-1.5 text-xs text-orange hover:text-orange/80 font-semibold transition-colors"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
              </svg>
              Add Service
            </button>
          }
        >
          {serviceLines.length === 0 ? (
            <button
              onClick={addServiceLine}
              className="w-full py-6 text-white/25 hover:text-white/50 text-sm text-center border border-dashed border-white/10 hover:border-white/20 rounded-xl transition-colors"
            >
              + Add a service line…
            </button>
          ) : (
            <div className="space-y-2">
              <div className="hidden sm:grid grid-cols-[1fr_120px_32px] gap-2 px-1 mb-1">
                <span className="text-white/25 text-[10px] uppercase tracking-widest">Service</span>
                <span className="text-white/25 text-[10px] uppercase tracking-widest text-right">Price</span>
                <span />
              </div>
              {serviceLines.map((sl, i) => (
                <ServiceLineRow
                  key={i}
                  item={sl}
                  onChange={updated => updateServiceLine(i, updated)}
                  onRemove={() => removeServiceLine(i)}
                />
              ))}
              <div className="flex justify-end pt-2 border-t border-white/8">
                <div className="flex gap-6 text-sm">
                  <span className="text-white/40">Services Subtotal</span>
                  <span className="text-white font-medium w-20 text-right">{fmt(serviceLinesTotal)}</span>
                </div>
              </div>
            </div>
          )}
        </Section>
      )}

      {/* ── SECTION C3: Detailer — Adjustments ── */}
      {isDetailer && (
        <Section
          label="Adjustments"
          action={
            <button
              onClick={() => addAdjLine()}
              className="flex items-center gap-1.5 text-xs text-orange hover:text-orange/80 font-semibold transition-colors"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
              </svg>
              Add Adjustment
            </button>
          }
        >
          <div className="space-y-3">
            {/* Preset chips */}
            {adjPresets.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {adjPresets.map(p => (
                  <button
                    key={p.id}
                    onClick={() => addAdjLine({ name: p.name, price_cents: p.price_cents })}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-white/15 hover:border-orange/40 bg-white/5 hover:bg-orange/10 text-white/60 hover:text-orange text-xs font-medium transition-colors"
                  >
                    <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                      <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
                    </svg>
                    {p.name} {fmt(p.price_cents / 100)}
                  </button>
                ))}
              </div>
            )}
            {adjLines.length > 0 && (
              <div className="space-y-2">
                <div className="hidden sm:grid grid-cols-[1fr_120px_32px] gap-2 px-1 mb-1">
                  <span className="text-white/25 text-[10px] uppercase tracking-widest">Adjustment</span>
                  <span className="text-white/25 text-[10px] uppercase tracking-widest text-right">Amount</span>
                  <span />
                </div>
                {adjLines.map((a, i) => (
                  <AdjustmentRow
                    key={i}
                    item={a}
                    onChange={updated => updateAdjLine(i, updated)}
                    onRemove={() => removeAdjLine(i)}
                  />
                ))}
                <div className="flex justify-end pt-2 border-t border-white/8">
                  <div className="flex gap-6 text-sm">
                    <span className="text-white/40">Adjustments Subtotal</span>
                    <span className={`font-medium w-20 text-right ${adjLinesTotal < 0 ? 'text-emerald-400' : 'text-white'}`}>
                      {adjLinesTotal < 0 ? '-' : ''}{fmt(Math.abs(adjLinesTotal))}
                    </span>
                  </div>
                </div>
              </div>
            )}
            {adjLines.length === 0 && adjPresets.length === 0 && (
              <button
                onClick={() => addAdjLine()}
                className="w-full py-6 text-white/25 hover:text-white/50 text-sm text-center border border-dashed border-white/10 hover:border-white/20 rounded-xl transition-colors"
              >
                + Add adjustment or discount…
              </button>
            )}
          </div>
        </Section>
      )}

      {/* ── Odometer at this service ── */}
      <Section label="Odometer">
        <OdometerField value={odometer} onChange={setOdometer} testId="invoice-odometer" />
      </Section>

      {/* ── PO number ── */}
      <Section label="PO Number">
        <input
          className="nwi-input text-sm w-full font-mono"
          placeholder="Customer's purchase order reference"
          value={poNumber}
          onChange={e => setPoNumber(e.target.value)}
        />
        <p className="text-white/30 text-[11px] mt-1.5">
          Printed on the customer&apos;s copy and included in the emailed invoice.
        </p>

        {/* ── PAYMENT TERMS (migration 143) ──
            Defaults to the business default from Settings; this is the per-invoice
            override. The DUE DATE is set when the invoice is finalized, not here —
            that is the moment it stops being editable and becomes something the
            customer can be held to. */}
        <div className="mt-4">
          <label className="nwi-label">Payment Terms</label>
          <select
            className="nwi-input text-sm w-full"
            value={paymentTerms}
            onChange={e => setPaymentTerms(e.target.value)}
          >
            <option value="">Use my default{shopDefaultTerms ? ` (${PAYMENT_TERMS_LABEL[shopDefaultTerms as keyof typeof PAYMENT_TERMS_LABEL] ?? shopDefaultTerms})` : ''}</option>
            {PAYMENT_TERMS.map(t => (
              <option key={t} value={t}>{PAYMENT_TERMS_LABEL[t]}</option>
            ))}
          </select>
          <p className="text-white/30 text-[11px] mt-1.5">
            The due date is set when you finalize this invoice.
          </p>
        </div>
      </Section>

      {/* ── SECTION D: Job notes ── */}
      <Section label="Job Notes">
        <textarea
          rows={5}
          className="nwi-input resize-y text-sm w-full font-mono"
          placeholder="Log observations, what was done, issues encountered, additional approvals from customer…"
          value={jobNotes}
          onChange={e => setJobNotes(e.target.value)}
        />
        {/* Said out loud, because it was not obvious and it is the reason the
            internal field below exists. */}
        <p className="text-white/30 text-[11px] mt-1.5">
          Printed on the customer&apos;s copy under &ldquo;Work Performed&rdquo;.
        </p>
      </Section>

      {/* ── SECTION D1b: Travel and mileage ──
          HOURS AND MILES ONLY. The amounts are computed from the rates in Settings
          and appear in the Running Total as their own labelled lines - nobody adds
          them as items. Shop supplies has no input here at all, deliberately: it is a
          percentage of parts, so there is nothing for a tech to decide.

          The section is hidden entirely unless the shop bills at least one of them,
          because an input for something that is not billed invites a tech to type
          hours that are then silently not charged. See useExtrasSettings. */}
      {!isDetailer && (!extrasLoaded || extrasSettings.billTravel || extrasSettings.billMileage) && (
        <Section label="Travel & Mileage">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(!extrasLoaded || extrasSettings.billTravel) && (
              <label className="block">
                <span className="text-white/50 text-xs">Travel hours</span>
                <input
                  type="number" min="0" step="0.1" inputMode="decimal"
                  className="nwi-input text-sm w-full mt-1"
                  value={travelHours || ''}
                  onChange={e => setTravelHours(Math.max(0, Number(e.target.value) || 0))}
                />
                <span className="block text-white/35 text-[11px] mt-1">
                  {fmt(extrasSettings.travelRatePerHour ?? Number(invoice.labor_rate ?? 0))}/hr
                </span>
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
                <span className="block text-white/35 text-[11px] mt-1">
                  {fmt(extrasSettings.mileageRatePerMile ?? 0)}/mi
                </span>
              </label>
            )}
          </div>
          <p className="text-white/40 text-[11px] mt-2">
            Entered as hours and miles. The charge computes into the Running Total.
            Mileage is manual on purpose - deriving it from addresses needs a distance
            API and a monthly bill.
          </p>
        </Section>
      )}

      {/* ── SECTION D1c: The service call fee - a flat fee, its own line. ── */}
      {showCall && (
        <Section label="Service Call">
          <ServiceCallField fee={callFee} tax={callTax} taxFrom={storedCall.fee > 0 ? 'document' : 'settings'} loaded={storedCall.fee > 0 || callState.loaded} onFee={setCallFee} />
        </Section>
      )}

      {/* ── SECTION D2: Internal notes (migration 142) ──
          LD had NOWHERE to put a note the customer does not see: `notes` and
          `job_notes` both print on /invoice/[token]. That is why the work-order
          converter could not carry a tech's notes forward — publishing them was
          the only option available, and silently publishing internal remarks is
          not a choice a converter should make. Carried automatically now. */}
      <Section label="Internal Notes">
        <textarea
          rows={4}
          className="nwi-input resize-y text-sm w-full font-mono"
          placeholder="Shop-only. Parts on order, who to call, what to watch next visit…"
          value={internalNotes}
          onChange={e => setInternalNotes(e.target.value)}
        />
        <p className="text-white/40 text-[11px] mt-1.5">
          <strong className="text-white/60">Never shown to the customer.</strong>{' '}
          Not on the invoice page, not in the PDF, not in the email or the text.
        </p>
      </Section>

      {/* ── SECTION E: Supplies ──
          RETIRED FOR THE MECHANIC MODEL. Shop supplies is now a percentage of parts
          computed from Settings and printed in the Running Total. Keeping an item list
          as well meant a customer could be charged for supplies twice, and nothing
          prevented it.

          STILL SHOWN FOR DETAILERS, and not as an oversight: the percentage fee
          explicitly excludes detailers - their service lines are neither parts nor
          separately-stated labour - so there is no fee to double up against, and this
          is their only mechanism. Two sent invoices use it for COMPLIMENTARY entries.

          The data is untouched either way. shopSuppliesTotal stays in the subtotal
          below, so the three invoices that carry items still total exactly what was
          sent. Nothing is hidden from a document; only the ADD control is gone. */}
      {showSuppliesEditor ? (
      <Section
        label={isDetailer ? 'Detailing Supplies' : 'Shop Supplies'}
        action={
          <button
            onClick={addSupply}
            className="flex items-center gap-1.5 text-xs text-orange hover:text-orange/80 font-semibold transition-colors"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
              <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
            Add Supply
          </button>
        }
      >
        {shopSupplies.length === 0 ? (
          <button
            onClick={addSupply}
            className="w-full py-6 text-white/25 hover:text-white/50 text-sm text-center border border-dashed border-white/10 hover:border-white/20 rounded-xl transition-colors"
          >
            + Add brake cleaner, shop rags, thread locker…
          </button>
        ) : (
          <div className="space-y-2">
            <ListHeader cols={['Name', 'Qty', 'Cost', 'Total', '']} />
            {shopSupplies.map(item => (
              <SupplyRow
                key={item.id}
                item={item}
                onChange={updated => updateSupply(item.id, updated)}
                onRemove={() => removeSupply(item.id)}
              />
            ))}
            {shopSupplies.length > 0 && (
              <div className="flex justify-end pt-2 border-t border-white/8">
                <div className="flex gap-6 text-sm">
                  <span className="text-white/40">Supplies Subtotal</span>
                  <span className="text-white font-medium w-20 text-right">{fmt(shopSuppliesTotal)}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </Section>
      ) : legacySupplyItems.length > 0 ? (
        /* The invoice already carries supply items, so they are shown read-only rather
           than disappearing from a document that has them. Still in the subtotal. */
        <Section label="Shop Supplies (retired)">
          <div className="space-y-1.5">
            {legacySupplyItems.map(item => (
              <div key={item.id} className="flex justify-between text-sm">
                <span className="text-white/60">{item.name?.trim() || 'Supplies'}</span>
                <span className="text-white">{fmt(Number(item.total ?? 0))}</span>
              </div>
            ))}
          </div>
          <p className="text-white/40 text-[11px] mt-2.5">
            Itemised supplies are retired. These stay on this invoice exactly as sent.
            Shop supplies is now a percentage of parts, set in Settings and shown in the
            Running Total. Bill a consumable to a customer under{' '}
            <strong className="text-white/60">Additional Parts</strong> - a can of brake
            cleaner is a part.
          </p>
        </Section>
      ) : (
        <p className="text-white/35 text-[11px] px-1">
          Shop supplies is {extrasResult.shopSupplies.input > 0
            ? `${extrasResult.shopSupplies.input}% of parts`
            : 'a percentage of parts'}, set in Settings. It shows as its own line in the
          Running Total{extrasResult.shopSupplies.amount > 0
            ? ` - currently ${fmt(extrasResult.shopSupplies.amount)}.`
            : ' when there are parts to charge it on.'} To bill a consumable, add it
          under <strong className="text-white/55">Additional Parts</strong>.
        </p>
      )}

      {/* ── SECTION F: Additional parts / add-ons ── */}
      <Section
        label={isDetailer ? 'Add-ons / Products' : `Additional Parts${markupPct > 0 ? ` (${markupPct}% markup applied)` : ''}`}
        action={
          <button
            onClick={addPart}
            className="flex items-center gap-1.5 text-xs text-orange hover:text-orange/80 font-semibold transition-colors"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
              <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
            {isDetailer ? 'Add Add-on' : 'Add Part'}
          </button>
        }
      >
        {additionalParts.length === 0 ? (
          <button
            onClick={addPart}
            className="w-full py-6 text-white/25 hover:text-white/50 text-sm text-center border border-dashed border-white/10 hover:border-white/20 rounded-xl transition-colors"
          >
            {isDetailer
              ? '+ Add products, conditioners, coatings not in the original quote…'
              : '+ Add parts not in the original quote…'}
          </button>
        ) : (
          <div className="space-y-2">
            <ListHeader cols={['Description', 'Qty', 'Cost', 'Total', '']} />
            {additionalParts.map(item => (
              <PartRow
                key={item.id}
                item={item}
                markupPct={markupPct}
                onChange={updated => updatePart(item.id, updated)}
                onRemove={() => removePart(item.id)}
              />
            ))}
            {additionalParts.length > 0 && (
              <div className="flex justify-end pt-2 border-t border-white/8">
                <div className="flex gap-6 text-sm">
                  <span className="text-white/40">{isDetailer ? 'Add-ons Subtotal' : 'Additional Parts Subtotal'}</span>
                  <span className="text-white font-medium w-20 text-right">{fmt(additionalPartsTotal)}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </Section>

      {/* ── SECTION G: Additional labor / services ── */}
      <Section
        label={isDetailer ? 'Additional Services' : 'Additional Labor'}
        action={
          <button
            onClick={addLabor}
            className="flex items-center gap-1.5 text-xs text-orange hover:text-orange/80 font-semibold transition-colors"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
              <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
            {isDetailer ? 'Add Service' : 'Add Labor'}
          </button>
        }
      >
        {additionalLabor.length === 0 ? (
          <button
            onClick={addLabor}
            className="w-full py-6 text-white/25 hover:text-white/50 text-sm text-center border border-dashed border-white/10 hover:border-white/20 rounded-xl transition-colors"
          >
            {isDetailer
              ? '+ Add extra services, treatments, corrections…'
              : '+ Add extra diagnostic time, wire brushing, additional repairs…'}
          </button>
        ) : (
          <div className="space-y-2">
            <ListHeader cols={isDetailer ? ['Description', 'Price', 'Total', ''] : ['Description', 'Hrs', 'Rate', 'Subtotal', '']} />
            {additionalLabor.map(item => (
              <LaborRow
                key={item.id}
                item={item}
                isDetailer={isDetailer}
                onChange={updated => updateLabor(item.id, updated)}
                onRemove={() => removeLabor(item.id)}
              />
            ))}
            {additionalLabor.length > 0 && (
              <div className="flex justify-end pt-2 border-t border-white/8">
                <div className="flex gap-6 text-sm">
                  <span className="text-white/40">{isDetailer ? 'Additional Services Subtotal' : 'Additional Labor Subtotal'}</span>
                  <span className="text-white font-medium w-20 text-right">{fmt(additionalLaborTotal)}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </Section>

      {/* ── SECTION H: Running total (desktop, inline) ── */}
      <div className="hidden sm:block bg-[#222222] border border-white/8 rounded-2xl p-5">
        <p className="text-white/50 text-xs font-semibold uppercase tracking-widest mb-4">Running Total</p>
        <div className="space-y-2">
          {isDetailer ? (
            <>
              {serviceLinesTotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Services</span>
                  <span className="text-white">{fmt(serviceLinesTotal)}</span>
                </div>
              )}
              {adjLinesTotal !== 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/50">Adjustments</span>
                  <span className={adjLinesTotal < 0 ? 'text-emerald-400' : 'text-white'}>
                    {adjLinesTotal < 0 ? '-' : ''}{fmt(Math.abs(adjLinesTotal))}
                  </span>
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
                  <span className="text-white/50">Shop Supplies</span>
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
          <div className="flex justify-between text-sm border-t border-white/8 pt-2">
            <span className="text-white/50">Subtotal</span>
            <span className="text-white">{fmt(newSubtotal)}</span>
          </div>
          {/*
            Travel, mileage and shop supplies - computed, each on its own labelled
            line. extrasDisplayRows returns NO row for a zero extra, so a labour-only
            job shows no shop supplies line at all and a job with no travel shows no
            travel line. Nobody adds these; they are a percentage and two rates.
          */}
          {callRowNow && (
            <div className="flex justify-between text-sm" data-testid="service-call-row">
              <span className="text-white/50">{callRowNow.label}</span>
              <span className="text-white">{fmt(callRowNow.amount)}</span>
            </div>
          )}
          {extraRows.map(r => (
            <div key={r.key} className="flex justify-between text-sm">
              <span className="text-white/50">
                {r.label}
                {r.detail && <span className="text-white/30 text-xs ml-1.5">{r.detail}</span>}
              </span>
              <span className="text-white">{fmt(r.amount)}</span>
            </div>
          ))}
          {extrasResult.shopSupplies.capped && (
            <p className="text-[11px] text-white/35 -mt-1">
              Shop supplies capped at {fmt(extrasResult.shopSupplies.rate ?? 0)}.
            </p>
          )}
          {/* The discount: its own row under the subtotal, so the customer's copy and
              this screen both show the break. Not a line - the approved lines above stay
              read-only, and this is editable for as long as the invoice is in progress. */}
          {!isDetailer && (
            <>
              {discountApplied && (
                <div className="flex justify-between text-sm" data-testid="discount-row">
                  <span className="text-white/50">
                    {discountLabel(discountApplied)}
                    {discountApplied.reason && <span className="text-white/30 text-xs ml-1.5">· {discountApplied.reason}</span>}
                  </span>
                  <span className="text-emerald-400">{'-' + fmt(discountApplied.amount)}</span>
                </div>
              )}
              <div className="py-1">
                <DiscountEditor value={discountDraft} onChange={setDiscountDraft}
                  applied={discountApplied} error={discountError} />
              </div>
            </>
          )}
          {/*
            Tax reads ONCE: the split, then its total.

            It used to print a blended "Tax (7.75%)" line AND the per-category split,
            which says the same thing twice and gets worse the moment two categories
            carry different rates - the blended figure would then match neither. When
            the split is known the rate lives on each split row, so the total above
            them is just "Tax". With no split there is nothing to break down, so the
            single line keeps its rate.
          */}
          {taxSplitRows.map(r => (
            <div key={r.category} className="flex justify-between text-xs">
              <span className="text-white/35">{r.text}</span>
              <span className="text-white/50">{r.taxed ? fmt(r.amount) : '—'}</span>
            </div>
          ))}
          {newTaxAmount > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-white/40">
                {taxSplitRows.length > 0 ? 'Tax' : `Tax (${Math.round(taxRate * 10000) / 100}%)`}
              </span>
              <span className="text-white/60">{fmt(newTaxAmount)}</span>
            </div>
          )}
          {runningExtrasMismatch && (
            <div className="rounded-lg px-3 py-2 mt-1" style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)' }}>
              <p className="text-[11px] text-red-300">
                <strong>This invoice does not add up.</strong> {runningExtrasMismatch}.
                Do not send it - report this.
              </p>
            </div>
          )}
          <div className="flex justify-between items-baseline border-t border-white/8 pt-3 mt-1">
            <span className="font-condensed font-bold text-white text-lg tracking-wide">GRAND TOTAL</span>
            <span className="font-condensed font-bold text-orange text-4xl">{fmt(grandTotal)}</span>
          </div>
        </div>
      </div>

      {/* ── SECTION I: Action buttons (desktop) ── */}
      <div className="hidden sm:flex items-center gap-3 flex-wrap">
        <button
          onClick={handleSave}
          disabled={saving || held}
          className="flex items-center gap-2 px-6 py-3 bg-white/10 hover:bg-white/15 disabled:opacity-50 text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors border border-white/15"
        >
          {saving ? (
            <>
              <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
              </svg>
              Saving…
            </>
          ) : (
            <>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
                <polyline points="17 21 17 13 7 13 7 21"/>
                <polyline points="7 3 7 8 15 8"/>
              </svg>
              Save Progress
            </>
          )}
        </button>
        <button
          onClick={() => setShowFinalizeModal(true)}
          disabled={saving || finalizing || held}
          className="flex items-center gap-2 px-6 py-3 bg-[#FF6600] hover:bg-orange-600 disabled:opacity-50 text-white font-condensed font-bold text-sm tracking-wide rounded-xl transition-colors shadow-md shadow-orange/20"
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
          Return to Invoices List
        </button>
      </div>

      {/* ── Sticky mobile footer (total + save + finalize) ── */}
      <div className="fixed bottom-0 inset-x-0 z-30 sm:hidden bg-[#1a1a1a]/95 backdrop-blur-sm border-t border-white/10 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-white/30 text-[10px] uppercase tracking-widest">Grand Total</p>
            <p className="font-condensed font-bold text-orange text-2xl leading-none">{fmt(grandTotal)}</p>
          </div>
          <button
            onClick={handleSave}
            disabled={saving || held}
            className="flex items-center justify-center gap-1.5 px-4 py-3 bg-white/10 hover:bg-white/15 disabled:opacity-50 text-white font-condensed font-bold text-xs tracking-wide rounded-xl transition-colors border border-white/15"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            onClick={() => setShowFinalizeModal(true)}
            disabled={saving || finalizing || held}
            className="flex items-center justify-center gap-1.5 px-4 py-3 bg-[#FF6600] hover:bg-orange-600 disabled:opacity-50 text-white font-condensed font-bold text-xs tracking-wide rounded-xl transition-colors"
          >
            Finalize
          </button>
        </div>
      </div>

      {/* ── Floating diagnostics button (mechanic only) ── */}
      {!isDetailer && (
        <button
          onClick={() => setShowDiagPanel(true)}
          className="fixed bottom-20 sm:bottom-6 right-4 sm:right-6 z-20 flex items-center gap-2 px-4 py-3 bg-[#2969B0] hover:bg-blue-700 text-white font-semibold text-sm rounded-xl shadow-xl shadow-blue-900/30 transition-colors"
          title="Diagnostic Tools"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
          </svg>
          <span className="hidden sm:inline">Diagnostics</span>
        </button>
      )}

      {/* ── Modals ── */}
      {!isDetailer && showDiagPanel && (
        <DiagnosticsPanel
          vin={invoice.vehicle?.vin ?? null}
          onClose={() => setShowDiagPanel(false)}
        />
      )}

      {showReturnModal && workOrderHold && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4">
          <div className="w-full max-w-sm bg-[#1a1a1a] border border-white/15 rounded-2xl p-6 space-y-4">
            <p className="text-white font-semibold">Edit {workOrderHold.workOrderNumber ?? 'the work order'}?</p>
            <p className="text-white/50 text-sm leading-relaxed">
              This sends <span className="font-mono text-orange">{invoice.invoice_number}</span> back to its work
              order so you can change the lines, the description and the tax there. When you press Create
              Invoice on the work order, this invoice is rebuilt from it and keeps its number. Anything added
              on this screen since (extra parts, labor, notes) is replaced by what the work order holds.
            </p>
            <div className="flex gap-3">
              <button onClick={handleReturnToWorkOrder} disabled={returning}
                className="flex-1 px-4 py-2.5 bg-[#FF6600] hover:bg-orange-600 disabled:opacity-50 text-white font-semibold text-sm rounded-lg transition-colors">
                {returning ? 'Opening…' : 'Yes, edit work order'}
              </button>
              <button onClick={() => setShowReturnModal(false)} disabled={returning}
                className="flex-1 px-4 py-2.5 border border-white/15 text-white/60 hover:text-white text-sm rounded-lg transition-colors">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {showFinalizeModal && (
        <FinalizeConfirmModal
          grandTotal={grandTotal}
          onConfirm={handleFinalize}
          onCancel={() => setShowFinalizeModal(false)}
          loading={finalizing}
        />
      )}

      {toast && <Toast msg={toast.msg} type={toast.type} />}
    </div>
  )
}
