import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { formatOdometer, formatUnitHours } from '@/lib/hd/unit-hours'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import QuoteDetailActions from './QuoteDetailActions'
import DiagnosticReference from '@/components/hd/DiagnosticReference'
import { loadSnapshots } from '@/lib/hd/diagnostic-snapshots'
import { money } from '@/lib/format'
import { feeRows } from '@/lib/invoice-document'
import { extrasDisplayRows, extrasFromDocument } from '@/lib/billable-extras'
import { parseBreakdown, taxDisplayRows } from '@/lib/tax'
import { discountPrintLabel, parseDiscount } from '@/lib/document-discount'
import { exemptionPrintLine, parseExemption } from '@/lib/tax-exemption'
import { cleanProcedure } from '@/lib/hd/procedures'
import { viewedLine } from '@/lib/document-views'
import { engineLine } from '@/lib/vehicle-detail'

const ORANGE = '#FF6600'
const BLUE   = '#2969B0'

const STATUS_STYLE: Record<string, { bg: string; color: string }> = {
  draft:    { bg: '#F3F4F6', color: 'var(--paper-muted)' },
  sent:     { bg: '#DBEAFE', color: '#2969B0' },
  approved: { bg: '#DCFCE7', color: '#15803d' },
  declined: { bg: '#FEE2E2', color: '#b91c1c' },
}

interface LineItem {
  id: string
  type: 'labor' | 'parts'
  description: string
  book_hours?: number
  mobile_hours?: number
  part_number?: string
  quantity?: number
  unit_cost?: number
  amount: number
}

/** "Subtotal" then the discount and its reason - nothing at all when there is none. */
function discountRows(doc: Record<string, unknown>): Array<{ label: string; val: number }> {
  const d = parseDiscount(doc.discount)
  return d ? [{ label: 'Subtotal', val: d.subtotal_before }, { label: discountPrintLabel(d), val: -d.amount }] : []
}

function fmt(n: number | null | undefined) {
  return `${money((n ?? 0))}`
}

function fmtDate(s: string | null | undefined) {
  if (!s) return '—'
  return new Date(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

export default async function QuoteDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) redirect('/hd/signup')

  const { data: q } = await supabase
    .from('hd_quotes')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (!q) notFound()
  // A draft (lib/hd/quote-draft) is not a quote yet: it opens in its own form.
  if (q.is_autosave === true) redirect(`/hd/quotes/new?draft=${id}`)

  // Saved QuickWrench results (migration 196). Shop only; empty until 196 is applied.
  const snapshots = await loadSnapshots(supabase, { quoteId: String(q.id) })

  const items: LineItem[] = Array.isArray(q.line_items) ? q.line_items : []
  const st = STATUS_STYLE[q.status] ?? STATUS_STYLE.draft

  // Each tax bucket as the quote recorded it. Empty for a quote written before
  // migration 140, which the single-line fallback in the totals column covers.
  const taxRows = taxDisplayRows(parseBreakdown(q.tax_breakdown))

  return (
    <div style={{ background: '#F4F5F7', color: '#1A1A1A', minHeight: '100dvh', padding: '24px 20px' }}>
      <div style={{ maxWidth: 860, margin: '0 auto' }}>

        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-4 mb-6">
          <div className="flex items-center gap-3 flex-1">
            <Link href="/hd/quotes" style={{ color: 'var(--paper-muted)', fontSize: 13 }}>← Quotes</Link>
            <span style={{ color: 'var(--paper-muted)' }}>/</span>
            <span className="font-condensed font-bold text-2xl" style={{ color: '#1A1A1A' }}>{q.quote_number}</span>
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full capitalize" style={{ background: st.bg, color: st.color }}>
              {q.status}
            </span>
          </div>
          <QuoteDetailActions quoteId={q.id} quoteNumber={q.quote_number} quoteData={q} />
        </div>
        {/* Opened by the customer (migration 199): shop only, never printed. */}
        {(() => {
          const line = viewedLine(q as Record<string, unknown>, q.status !== 'draft' && !!(q as Record<string, unknown>).public_token)
          return line ? (
            <p data-testid="hd-quote-viewed" className="print:hidden text-xs mb-3" style={{ color: 'var(--paper-muted)' }}>{line}</p>
          ) : null
        })()}

        {/* Outside the document card on purpose: it is not part of the quote. */}
        <DiagnosticReference snapshots={snapshots} variant="paper" />

        {/* Procedures (migration 197): shop only, never printed from here and never on the
            customer's approval page. They carry to the work order and the invoice. */}
        {(() => {
          const lines = (Array.isArray(q.line_items) ? q.line_items : []) as Array<Record<string, unknown>>
          const notes = lines.map(l => ({ d: String(l.description ?? ''), c: cleanProcedure(l.detail) })).filter(x => x.c)
          const work = cleanProcedure((q as Record<string, unknown>).work_performed)
          if (!notes.length && !work) return null
          return (
            <div className="print:hidden mb-4 rounded-xl px-5 py-4" data-testid="hd-quote-procedures"
              style={{ background: '#FFFFFF', border: '1px dashed #D1D5DB' }}>
              <p className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--paper-muted)' }}>
                Procedures - shop only
              </p>
              {notes.map((n, i) => (
                <div key={i} className="mb-2">
                  <p className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>{n.d}</p>
                  <p className="text-sm whitespace-pre-line" style={{ color: '#374151' }}>{n.c}</p>
                </div>
              ))}
              {work && (
                <div>
                  <p className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>Work performed</p>
                  <p className="text-sm whitespace-pre-line" style={{ color: '#374151' }}>{work}</p>
                </div>
              )}
            </div>
          )
        })()}

        <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #E5E7EB', padding: 32, marginBottom: 20 }}>

          {/* Customer + Unit Info */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-8 mb-8 pb-8" style={{ borderBottom: '1px solid #E5E7EB' }}>
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: 'var(--paper-muted)' }}>Customer</h3>
              <p className="font-semibold text-base" style={{ color: '#1A1A1A' }}>{q.customer_name}</p>
              {q.customer_phone && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>{q.customer_phone}</p>}
              {q.customer_email && <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>{q.customer_email}</p>}
            </div>
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: 'var(--paper-muted)' }}>Service Unit</h3>
              {(q.unit_manufacturer || q.unit_model) && (
                <p className="font-semibold text-base" style={{ color: '#1A1A1A' }}>{[q.unit_manufacturer, q.unit_model].filter(Boolean).join(' ')}</p>
              )}
              {q.unit_number && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>Unit #: {q.unit_number}</p>}
              {q.unit_serial && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>Serial: {q.unit_serial}</p>}
              {q.unit_year   && <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>Year: {q.unit_year}</p>}
              {(q.truck_make || q.truck_model) && (
                <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>
                  Truck: {[q.truck_year, q.truck_make, q.truck_model].filter(Boolean).join(' ')}
                </p>
              )}
              {q.vin && <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>VIN: {q.vin}</p>}
              {engineLine(q.truck_engine, q.truck_engine_info) && <p className="text-sm" style={{ color: 'var(--paper-muted)' }} data-testid="quote-engine">Engine: {engineLine(q.truck_engine, q.truck_engine_info)}</p>}
              {/* The readings at this service (179 + 183). None recorded, no line. */}
              {formatUnitHours(q.unit_hours) && <p className="text-sm" style={{ color: 'var(--paper-muted)' }} data-testid="quote-hours">Hours: {formatUnitHours(q.unit_hours)}</p>}
              {formatOdometer(q.vehicle_odometer) && <p className="text-sm" style={{ color: 'var(--paper-muted)' }} data-testid="quote-odometer-print">Odometer: {formatOdometer(q.vehicle_odometer)} mi</p>}
              {/* Who is doing the work (migration 160). Shop view only - the public
                  approval page does not select it. */}
              {q.tech_name && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>Tech: {q.tech_name}</p>}
            </div>
          </div>

          {/* Complaint & Diagnosis */}
          {(q.complaint || q.diagnosis) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 mb-8 pb-8" style={{ borderBottom: '1px solid #E5E7EB' }}>
              {q.complaint && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--paper-muted)' }}>Complaint</h3>
                  <p className="text-sm leading-relaxed" style={{ color: '#374151' }}>{q.complaint}</p>
                </div>
              )}
              {q.diagnosis && (
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--paper-muted)' }}>Diagnosis</h3>
                  <p className="text-sm leading-relaxed" style={{ color: '#374151' }}>{q.diagnosis}</p>
                </div>
              )}
            </div>
          )}

          {/* Line Items */}
          <div className="mb-8">
            <h3 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: 'var(--paper-muted)' }}>Line Items</h3>
            {items.length === 0 ? (
              <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>No line items</p>
            ) : (
              <div style={{ border: '1px solid #E5E7EB', borderRadius: 8, overflow: 'hidden' }}>
                <div className="grid text-xs font-semibold uppercase tracking-wide px-4 py-2.5" style={{ gridTemplateColumns: '70px 1fr 100px 100px 100px', background: '#F9FAFB', color: 'var(--paper-muted)', borderBottom: '1px solid #E5E7EB' }}>
                  <span>Type</span><span>Description</span><span className="text-right">Hrs/Qty</span><span className="text-right">Rate</span><span className="text-right">Amount</span>
                </div>
                {items.map(item => (
                  <div key={item.id} className="grid px-4 py-3 items-center" style={{ gridTemplateColumns: '70px 1fr 100px 100px 100px', borderBottom: '1px solid #F9FAFB' }}>
                    <span className="text-xs px-2 py-0.5 rounded-full font-semibold w-fit" style={item.type === 'labor' ? { background: '#FFF7ED', color: 'var(--paper-text)' } : { background: '#EBF5FF', color: BLUE }}>
                      {item.type}
                    </span>
                    <div>
                      <span className="text-sm" style={{ color: '#1A1A1A' }}>{item.description}</span>
                      {item.part_number && <span className="block text-xs font-mono" style={{ color: 'var(--paper-muted)' }}>{item.part_number}</span>}
                    </div>
                    <span className="text-sm text-right" style={{ color: 'var(--paper-muted)' }}>
                      {item.type === 'labor' ? `${item.mobile_hours}h` : `${item.quantity}×`}
                    </span>
                    <span className="text-sm text-right" style={{ color: 'var(--paper-muted)' }}>
                      {item.type === 'labor' ? `${fmt(q.labor_rate)}/hr` : fmt(item.unit_cost)}
                    </span>
                    <span className="text-sm font-semibold text-right" style={{ color: '#1A1A1A' }}>{fmt(item.amount)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Totals */}
          <div className="flex justify-end mb-8">
            <div style={{ width: 280 }}>
              {[
                { label: 'Labor Subtotal', val: q.subtotal_labor },
                { label: 'Parts Subtotal', val: q.subtotal_parts },
                // One shared rule: a zero fee prints no row at all. See feeRows.
                ...feeRows(q as Record<string, unknown>).map(r => ({ label: r.label, val: r.amount })),
                ...extrasDisplayRows(extrasFromDocument(q as Record<string, unknown>))
                  .map(r => ({ label: r.detail ? `${r.label} (${r.detail})` : r.label, val: r.amount })),
                // Migration 168. Between the subtotal and the tax, and only when there is
                // one: the stored tax and total below are already after it.
                ...discountRows(q as Record<string, unknown>),
                // ===================================================================
                // THE TAX, PER BUCKET WHERE THE DOCUMENT RECORDED IT THAT WAY.
                // ===================================================================
                //
                // This printed one line, `Tax (${q.tax_rate}%)`, and tax_rate is the
                // PARTS rate. On a quote that taxes parts at 7% and labor at 0% - what
                // the Sales Tax settings exist to express, and what the quote form can
                // now set per document - that line claimed 7% against a figure taxed
                // at an effective 4-point-something. The customer can do that division.
                //
                // tax_breakdown already carries each bucket's own rate and whether it
                // was taxed, so the rows are read from it and the amounts shown are the
                // ones the document stored. Nothing is recomputed here.
                //
                // The single line stays as the fallback for a quote saved before
                // migration 140, which has no breakdown to read.
                ...(taxRows.length > 0
                  ? taxRows.filter(r => r.taxed && r.amount > 0).map(r => ({ label: r.text, val: r.amount }))
                  : Number(q.tax_amount) > 0 ? [{ label: `Tax (${q.tax_rate}%)`, val: q.tax_amount }] : []),
              ].map(r => (
                <div key={r.label} className="flex justify-between py-1.5 text-sm" style={{ color: 'var(--paper-muted)' }}>
                  <span>{r.label}</span><span>{fmt(r.val)}</span>
                </div>
              ))}
              <div className="flex justify-between items-center pt-3 mt-1" style={{ borderTop: `2px solid ${ORANGE}` }}>
                <span className="font-bold" style={{ color: '#1A1A1A' }}>TOTAL</span>
                <span className="font-bold text-2xl" style={{ color: 'var(--paper-text)' }}>{fmt(q.total)}</span>
              </div>
              {exemptionPrintLine(parseExemption((q as Record<string, unknown>).tax_exemption)) && (
                <p className="text-xs mt-2" style={{ color: 'var(--paper-muted)' }} data-testid="tax-exemption-line">
                  {exemptionPrintLine(parseExemption((q as Record<string, unknown>).tax_exemption))}
                </p>
              )}
            </div>
          </div>

          {/* Meta */}
          <div className="flex flex-wrap gap-6 text-xs" style={{ color: 'var(--paper-muted)', borderTop: '1px solid #E5E7EB', paddingTop: 16 }}>
            <span>Created: {fmtDate(q.created_at)}</span>
            {/* The customer's PO, whether the tech typed it on the quote or the
                customer typed it at the approval link. A fleet that pays on PO does
                not pay a bill without one, so it has to be visible here - it is what
                the work order and the invoice inherit. */}
            {q.customer_po_number && <span>PO #: {q.customer_po_number}</span>}
            {q.valid_until && <span>Valid until: {fmtDate(q.valid_until)}</span>}
            {q.notes && <span className="flex-1">Notes: {q.notes}</span>}
          </div>
        </div>
      </div>
    </div>
  )
}
