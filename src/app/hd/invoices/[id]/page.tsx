import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import InvoiceDetailActions from './InvoiceDetailActions'
import { termsWithDueDate, formatDueDate } from '@/lib/hd/payment-terms'
import { AERIAL_TYPE_LABEL } from '@/lib/hd/aerial/forms'
import { findInvoicePMChecklists } from '@/lib/hd/pm-report-attachment'
import { resolveLateFeeSettings, assessLateFee, lateFeeBlockMessage } from '@/lib/hd/late-fee'
import type { AerialInspectionType } from '@/types/aerial'
import { money } from '@/lib/format'
import { feeRows, documentDisclaimers } from '@/lib/invoice-document'
import { complianceLines, readTechCertNote, HD_SUITE_FOOTER } from '@/lib/hd/compliance-footer'
import { formatOdometer, formatUnitHours } from '@/lib/hd/unit-hours'
import { sourceQuoteNumber } from '@/lib/hd/invoice-source'
import { shopTimeZone, fmtShopDate } from '@/lib/shop-time'
import { extrasDisplayRows, extrasFromDocument } from '@/lib/billable-extras'
import { parseBreakdown, taxDisplayRows } from '@/lib/tax'
import { discountPrintLabel, parseDiscount } from '@/lib/document-discount'
import { invoiceJobGroups, jobLabel } from '@/lib/hd/work-order-jobs'
import { loadSnapshots } from '@/lib/hd/diagnostic-snapshots'
import DiagnosticReference from '@/components/hd/DiagnosticReference'
import { addressLine } from '@/lib/hd/address-print'
import { Fragment } from 'react'
import { isInvoiceLocked, holdsOlderCopy, lastSentAt, isDeletableDraft, canCustomerReturn } from '@/lib/hd/invoice-lock'
import { CUSTOMER_RETURN_REASON, negativeStockWarning } from '@/lib/inventory/ledger'
import ReturnPartsPanel from './ReturnPartsPanel'
import { exemptionPrintLine, parseExemption } from '@/lib/tax-exemption'
import PrintProceduresToggle from './PrintProceduresToggle'
import WorkPerformedPrint, { LineProcedurePrint } from '@/components/hd/WorkPerformedPrint'
import { hasProcedures } from '@/lib/hd/procedures'
import { engineLine } from '@/lib/vehicle-detail'
import PaymentsPanel from '@/components/payments/PaymentsPanel'
import InvoicePaymentsBlock, { PaidMark } from '@/components/payments/InvoicePaymentsBlock'
import { paymentsSummary, diagnosticFeeSatisfied } from '@/lib/payments'
import { listPayments } from '@/lib/payments-server'

const ORANGE = '#FF6600'
const BLUE   = '#2969B0'

const STATUS_STYLE: Record<string, { bg: string; color: string }> = {
  unpaid:  { bg: '#FEE2E2', color: '#b91c1c' },
  sent:    { bg: '#DBEAFE', color: '#1d4ed8' },
  overdue: { bg: '#FEE2E2', color: '#b91c1c' },
  paid:    { bg: '#DCFCE7', color: '#15803d' },
  partial: { bg: '#FEF3C7', color: '#92400e' },
  void:    { bg: '#F3F4F6', color: 'var(--paper-muted)' },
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
  /** The work order job this line came from (migration 177), on multi-job invoices. */
  job?: number
  job_label?: string
  /** The line's procedure (migration 197). The shop always sees it here. */
  detail?: string
}

/** "Subtotal" then the discount and its reason - nothing at all when there is none. */
function discountRows(doc: Record<string, unknown>): Array<{ label: string; val: number }> {
  const d = parseDiscount(doc.discount)
  return d ? [{ label: 'Subtotal', val: d.subtotal_before }, { label: discountPrintLabel(d), val: -d.amount }] : []
}

function fmt(n: number | null | undefined) {
  return `${money((n ?? 0))}`
}

export default async function InvoiceDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_invoices'))
  if (!hasAccess) redirect('/hd/signup')

  const [{ data: inv }, { data: profile }, { data: dotInspection }, { data: aerialInspection }] = await Promise.all([
    supabase.from('hd_invoices').select('*').eq('id', id).eq('user_id', user.id).single(),
    // state, for the shop's time zone: the server renders in UTC, so an invoice made at
    // 11 pm Eastern printed the next day's date. See src/lib/shop-time.ts.
    supabase.from('profiles').select('business_name, phone, state, hd_epa_cert_number').eq('id', user.id).single(),
    supabase.from('hd_dot_inspections').select('id, inspection_id, overall_result').eq('invoice_id', id).eq('user_id', user.id).maybeSingle(),
    supabase.from('hd_aerial_inspections').select('id, inspection_type, overall_result, removed_from_service').eq('invoice_id', id).eq('user_id', user.id).maybeSingle(),
  ])

  if (!inv) notFound()
  // Payments (203). None -> null, and the totals below print exactly as before.
  const paymentRows = await listPayments(supabase, user.id, 'invoice', 'hd', String(inv.id)).catch(() => [])
  const payments = paymentsSummary(Number(inv.total ?? 0), paymentRows)
  const diagPaid = diagnosticFeeSatisfied(Number(inv.diagnostic_fee ?? 0), paymentRows)
  const { note: techCertNote } = await readTechCertNote(supabase, user.id)
  const compliance = complianceLines({
    refrigerationWork: documentDisclaimers(inv as Record<string, unknown>).epa608,
    epaCertNumber:     (profile as { hd_epa_cert_number?: string | null } | null)?.hd_epa_cert_number,
    techCertNote,
  })
  // The quote a directly-billed invoice came from, so it cites what was approved.
  const quoteNumber = await sourceQuoteNumber(supabase, inv as Record<string, unknown>)

  const shopTz = shopTimeZone((profile as { state?: string | null } | null)?.state)
  const fmtDate = (s: string | null | undefined) => fmtShopDate(s, shopTz)

  // PMs reach an invoice two ways — attached directly, or performed on the same work
  // order. The second link is the newer writer, and a PM that used only that one was
  // invisible here. Runs after the invoice because it needs the invoice's work_order_id,
  // and returns a list because one job can carry several PMs.
  const pmChecklists = await findInvoicePMChecklists(
    supabase, user.id, id, (inv.work_order_id as string | null) ?? null,
  )

  // The QuickWrench results saved on the work order this invoice bills (migration 196),
  // read through work_order_id the same way the PM checklists above are - nothing is
  // copied onto the invoice, so it shows what the work order holds now. SHOP ONLY:
  // DiagnosticReference is print-hidden and this page is the shop's own; the customer's
  // pay page, the PDF, invoice-print and the fleet view never read snapshots
  // (scripts/verify-diagnostic-snapshots.ts guards those files). A standalone invoice,
  // or one billed straight from a quote, has no work order and shows none.
  const woId = (inv.work_order_id as string | null) ?? null
  const diagnosticSnapshots = woId ? await loadSnapshots(supabase, { workOrderId: woId }) : []
  const diagnosticJobLabels: Record<number, string> = {}
  if (woId && diagnosticSnapshots.some(s => s.job_number != null)) {
    const { data: jobs } = await supabase
      .from('hd_work_order_jobs')
      .select('job_number, description')
      .eq('work_order_id', woId)
    for (const j of jobs ?? []) {
      diagnosticJobLabels[Number(j.job_number)] = jobLabel({ job_number: Number(j.job_number), description: j.description as string | null })
    }
  }

  // PARTS RETURNED TO STOCK (migration 189), read off the ledger - the invoice row is
  // never written by a return, so this is the only place it shows. Read through RLS:
  // stock_movement's SELECT policy scopes it to this account.
  const { data: movementRows } = await supabase.from('stock_movement')
    .select('part_id, delta, reason, note, created_at')
    .eq('user_id', user.id).eq('source_type', 'hd_invoice').eq('source_id', id)
    .order('created_at', { ascending: true })
  const returnRows = (movementRows ?? []).filter(r => r.reason === CUSTOMER_RETURN_REASON)
  // Parts this invoice has off the shelf now - for the below-zero warning.
  const takenNow = new Map<string, number>()
  for (const r of movementRows ?? []) takenNow.set(String(r.part_id), (takenNow.get(String(r.part_id)) ?? 0) - Number(r.delta))
  const takenIds = [...takenNow.entries()].filter(([, n]) => n > 0).map(([pid]) => pid)
  const movedPartIds = [...new Set((movementRows ?? []).map(r => String(r.part_id)))]
  const [{ data: movedParts }, { data: negRows }] = await Promise.all([
    movedPartIds.length
      ? supabase.from('parts').select('id, part_number').in('id', movedPartIds)
      : Promise.resolve({ data: [] as Array<{ id: string; part_number: string }> }),
    takenIds.length
      ? supabase.from('inventory').select('part_id, on_hand, location_name').eq('user_id', user.id).in('part_id', takenIds).lt('on_hand', 0)
      : Promise.resolve({ data: [] as Array<{ part_id: string; on_hand: number; location_name: string | null }> }),
  ])
  const partNo = new Map((movedParts ?? []).map(p => [String(p.id), String(p.part_number)]))
  const customerReturns = returnRows.map(r => ({
    partNumber: partNo.get(String(r.part_id)) ?? 'part', quantity: Number(r.delta),
    at: String(r.created_at), note: r.note == null ? '' : String(r.note),
  }))
  // NEGATIVE STOCK: a warning, never a block - the invoice went through.
  const negativeWarning = negativeStockWarning((negRows ?? []).map(r => ({
    partId: String(r.part_id), partNumber: partNo.get(String(r.part_id)) ?? 'part',
    onHand: Number(r.on_hand), locationName: r.location_name == null ? null : String(r.location_name),
  })).sort((a, b) => a.partNumber.localeCompare(b.partNumber)))
  const invRecord = inv as Record<string, unknown>

  const items: LineItem[] = Array.isArray(inv.line_items) ? inv.line_items : []
  // Migration 197: whether the customer's copy prints the procedures. The shop sees them
  // here either way; off, they are hidden when this page is printed.
  const printProcedures = invRecord.print_procedures === true
  const showProcedureToggle = 'print_procedures' in invRecord && (printProcedures || hasProcedures(invRecord))
  // Grouped by work order job when there are two or more; otherwise one plain group,
  // so a single-job invoice renders exactly as before.
  const lineGroups = invoiceJobGroups(items) ?? [{ job: null, label: null, lines: items, subtotal: 0 }]
  const st =STATUS_STYLE[inv.status] ?? STATUS_STYLE.unpaid

  // Each tax bucket as the document recorded it: its own rate, its own amount, and
  // whether that category was taxed at all. Empty for an invoice written before
  // migration 140, which has no breakdown - the totals column falls back to the
  // single Tax line for those.
  const taxRows = taxDisplayRows(parseBreakdown(inv.tax_breakdown))

  // Late fee, computed by the same module the send route charges from
  // (src/lib/hd/late-fee.ts), off the same late_fee_settings row the nightly cron
  // reads. The number shown here is therefore the number that gets charged — if
  // this page did its own arithmetic the tech could be quoted one figure and the
  // customer billed another.
  const lateFeeSettings   = await resolveLateFeeSettings(supabase, user.id)
  const lateFee           = assessLateFee(inv, lateFeeSettings, new Date())
  const lateFeeApplied    = Boolean(inv.late_fee_applied) && Number(inv.late_fee_amount) > 0
  // The rate recorded on the row (migration 130) is what actually produced the
  // charge; settings may have moved since. undefined on a pre-130 database.
  const appliedRate       = inv.late_fee_percentage == null ? null : Number(inv.late_fee_percentage)

  return (
    <div style={{ background: '#F4F5F7', color: '#1A1A1A', minHeight: '100dvh', padding: '24px 20px' }}>
      <div style={{ maxWidth: 860, margin: '0 auto' }}>

        {/* Page header + actions */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-4 mb-6">
          <div className="flex items-center gap-3 flex-1">
            <Link href="/hd/invoices" style={{ color: 'var(--paper-muted)', fontSize: 13 }}>← Invoices</Link>
            <span style={{ color: 'var(--paper-muted)' }}>/</span>
            <span className="font-condensed font-bold text-2xl" style={{ color: '#1A1A1A' }}>{inv.invoice_number}</span>
            {/* Work order this invoice was converted from. The number is denormalized,
                so it survives the work order being deleted — only then is it not a link. */}
            {inv.work_order_number && (
              inv.work_order_id ? (
                <Link href={`/hd/work-orders/${inv.work_order_id}`} className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#FFF7ED', color: 'var(--paper-text)' }}>
                  {inv.work_order_number}
                </Link>
              ) : (
                <span className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#FFF7ED', color: 'var(--paper-text)' }}>
                  {inv.work_order_number}
                </span>
              )
            )}
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full capitalize" style={{ background: st.bg, color: st.color }}>
              {inv.status}
            </span>

            {/* OVERDUE is a fact about the calendar, not a status. An invoice can sit
                at 'sent' for sixty days and nothing moves it to 'overdue' until the
                cron touches it — and the cron has never run. This badge is computed
                from due_date on every render, so the tech sees the truth today. */}
            {lateFee.isOverdue && !lateFeeApplied && (
              <span className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#FEE2E2', color: '#b91c1c' }}>
                Overdue {lateFee.daysOverdue}d
              </span>
            )}

            {lateFeeApplied && (
              <span className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ background: '#FEF3C7', color: '#92400e' }}>
                Late fee applied · {fmt(inv.late_fee_amount)}
              </span>
            )}
          </div>
          <InvoiceDetailActions
            locked={isInvoiceLocked(inv.status)}
            invoiceId={inv.id}
            invoiceNumber={inv.invoice_number}
            currentStatus={inv.status}
            customerPhone={inv.customer_phone}
            customerEmail={(inv.customer_email as string | null) ?? null}
            /* The modal offers "Resend with Late Fee" only when this says it can be
               charged, and prints lateFeeBlockedReason instead when it cannot. Both
               come from the shared calculator, so the amount on the button is the
               amount the send route writes. */
            lateFeeChargeable={lateFee.chargeable}
            lateFeeAmount={lateFee.feeAmount}
            lateFeeDaysOverdue={lateFee.daysOverdue}
            lateFeePercentage={lateFee.percentage}
            lateFeeBlockedReason={lateFee.chargeable ? null : lateFeeBlockMessage(lateFee)}
            lateFeeAlreadyApplied={lateFeeApplied}
            pmChecklistId={pmChecklists[0]?.id ?? null}
            dotInspectionId={dotInspection?.id ?? null}
            aerialInspectionId={aerialInspection?.id ?? null}
            /* Columns arrive in migration 129. Reading them off a row that predates it
               yields undefined, which these defaults absorb — the page renders either way. */
            sentCount={(inv.sent_count as number) ?? 0}
            lastSentAt={(inv.last_sent_at as string | null) ?? null}
            deletable={isDeletableDraft(invRecord)}
          />
        </div>

        {negativeWarning && (
          <div data-negative-stock="true" className="mb-4 rounded-lg px-4 py-3 text-sm"
            style={{ background: '#FEF3C7', border: '1px solid #F59E0B', color: '#78350F' }}>
            {negativeWarning}
          </div>
        )}

        {/* PARTS BACK ON THE SHELF. Every customer return against this invoice, from
            the ledger: what, how many, when, and the note saying which job. The bill
            above is unchanged by any of them. */}
        {customerReturns.length > 0 && (
          <div data-returned-to-stock="true" className="mb-4 rounded-lg px-4 py-3 text-sm"
            style={{ background: '#EFF6FF', border: '1px solid #93C5FD', color: '#1E3A8A' }}>
            <strong>Parts returned to stock.</strong>{' '}
            The bill is unchanged; only the shelf count moved.
            <ul className="mt-1 list-disc pl-5">
              {customerReturns.map((r, i) => (
                <li key={i} data-returned-line="true">
                  {r.quantity} x {r.partNumber} on {fmtDate(r.at)}{r.note ? ` - ${r.note.replace(/^Returned to stock from [^:]*: /, '')}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}

        {canCustomerReturn(invRecord) && (
          <ReturnPartsPanel invoiceId={inv.id} invoiceNumber={inv.invoice_number} />
        )}

        {/* Money received against this invoice (203) - shop only, hidden when printed. */}
        <PaymentsPanel doc="invoice" kind="hd" id={String(inv.id)} />

        {/* The work order's saved QuickWrench results - shop only, hidden when printed. */}
        <DiagnosticReference snapshots={diagnosticSnapshots} variant="paper" jobLabels={diagnosticJobLabels} />

        {/* CHANGED AFTER SENDING. The invoice was edited or refreshed after the customer
            last received it (migration 188's stamp), so the copy they hold - and the
            figure they may pay from - is not this one until it is sent again. */}
        {holdsOlderCopy(inv as Record<string, unknown>) && (
          <div data-older-copy="true" className="mb-4 rounded-lg px-4 py-3 text-sm"
            style={{ background: '#FEF3C7', border: '1px solid #F59E0B', color: '#78350F' }}>
            <strong>Changed after it was sent.</strong>{' '}
            This invoice was changed on {fmtDate(String(inv.changed_after_send_at))}, after it was last sent
            {lastSentAt(inv as Record<string, unknown>) ? ` on ${fmtDate(lastSentAt(inv as Record<string, unknown>))}` : ''}.
            {' '}The customer is holding an older copy. Send it again so they have this one.
          </div>
        )}

        {/* Invoice document */}
        <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #E5E7EB', overflow: 'hidden' }}>

          {/* Invoice header bar */}
          <div className="flex items-center justify-between px-8 py-6" style={{ borderBottom: `3px solid ${ORANGE}` }}>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg flex items-center justify-center" style={{ background: ORANGE }}>
                <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <rect x="1" y="3" width="15" height="13" rx="2" />
                  <path d="M16 8h4l3 5v3h-7V8z" />
                  <circle cx="5.5" cy="18.5" r="2.5" /><circle cx="18.5" cy="18.5" r="2.5" />
                </svg>
              </div>
              <div>
                <p className="font-condensed font-bold text-lg tracking-wide" style={{ color: '#1A1A1A' }}>NWI HD SUITE</p>
                <p className="text-xs" style={{ color: 'var(--paper-muted)' }}>{profile?.business_name ?? 'Heavy Duty Service'}</p>
              </div>
            </div>
            <div className="text-right">
              <p className="font-bold text-xl" style={{ color: 'var(--paper-text)' }}>{inv.invoice_number}</p>
              {inv.work_order_number && (
                <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>Work Order: {inv.work_order_number}</p>
              )}
              {quoteNumber && (
                <p className="text-sm" style={{ color: 'var(--paper-muted)' }} data-testid="invoice-source-quote">Quote: {quoteNumber}</p>
              )}
              {/* The customer's PO (migration 157), carried from the work order and
                  before that the approved quote. A fleet that pays on PO does not pay
                  a bill without one printed on it - this is the field their accounts
                  payable matches against, and without it the invoice sits. */}
              {inv.customer_po_number && (
                <p className="text-sm font-semibold" style={{ color: '#374151' }}>PO #: {inv.customer_po_number}</p>
              )}
              <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>Date: {fmtDate(inv.created_at)}</p>
              <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>Terms: {termsWithDueDate(inv.payment_terms, inv.due_date)}</p>
              {inv.due_date && (
                <p className="text-sm font-semibold" style={{ color: inv.status === 'overdue' ? '#b91c1c' : '#6B7280' }}>Payment Due: {formatDueDate(inv.due_date)}</p>
              )}
              {lateFeeApplied && (
                <p className="text-sm font-semibold" style={{ color: '#b91c1c' }}>
                  Late Fee: {fmt(inv.late_fee_amount)}
                  {/* The rate is printed from the invoice's own record of it, not from
                      current settings — that is what makes the charge explainable to a
                      customer months later even if the tech has since changed it. */}
                  {appliedRate != null && appliedRate > 0 && (
                    <span style={{ color: 'var(--paper-muted)', fontWeight: 400 }}> ({appliedRate}%/mo)</span>
                  )}
                </p>
              )}
              {inv.paid_at && (
                <p className="text-sm font-semibold" style={{ color: '#15803d' }}>Paid: {fmtDate(inv.paid_at)}</p>
              )}
            </div>
          </div>

          <div className="px-8 py-6">

            {/* Bill To + Unit Info */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-8 mb-8 pb-8" style={{ borderBottom: '1px solid #E5E7EB' }}>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: 'var(--paper-muted)' }}>Bill To</h3>
                <p className="font-semibold text-base" style={{ color: '#1A1A1A' }}>{inv.customer_name}</p>
                {inv.address_line1 && (
                  <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>
                    {inv.has_corp_address && <span style={{ color: 'var(--paper-muted)' }}>Billing: </span>}
                    {addressLine(inv.address_line1, inv.address_line2, inv.city, inv.state, inv.zip)}
                  </p>
                )}
                {inv.has_corp_address && inv.corp_address_line1 && (
                  <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>
                    <span style={{ color: 'var(--paper-muted)' }}>Service: </span>
                    {addressLine(inv.corp_address_line1, inv.corp_address_line2, inv.corp_city, inv.corp_state, inv.corp_zip)}
                  </p>
                )}
                {inv.customer_phone && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>{inv.customer_phone}</p>}
                {inv.customer_email && <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>{inv.customer_email}</p>}
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: 'var(--paper-muted)' }}>Service Unit</h3>
                {/* The unit number the fleet files this invoice under, as recorded on it. */}
                {inv.unit_number && <p className="font-semibold text-base" style={{ color: '#1A1A1A' }}>Unit {inv.unit_number}</p>}
                {(inv.unit_manufacturer || inv.unit_model) && (
                  <p className="font-semibold text-base" style={{ color: '#1A1A1A' }}>
                    {[inv.unit_manufacturer, inv.unit_model].filter(Boolean).join(' ')}
                  </p>
                )}
                {inv.unit_serial && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>Serial: {inv.unit_serial}</p>}
                {/* Migration 179: the hour reading recorded on THIS invoice - frozen, never the
                    unit's hours today. An invoice with none prints no line. */}
                {formatUnitHours((inv as Record<string, unknown>).unit_hours) && (
                  <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>Hours: {formatUnitHours((inv as Record<string, unknown>).unit_hours)}</p>
                )}
                {inv.unit_year   && <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>Year: {inv.unit_year}</p>}
                {/* Who did the work, carried from the quote by way of the work order. */}
                {inv.tech_name && <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>Tech: {inv.tech_name}</p>}
                {(inv.truck_make || inv.truck_model) && (
                  <p className="text-sm mt-1" style={{ color: 'var(--paper-muted)' }}>
                    Truck: {[inv.truck_year, inv.truck_make, inv.truck_model].filter(Boolean).join(' ')}
                  </p>
                )}
                {inv.vin && <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>VIN: {inv.vin}</p>}
                {engineLine((inv as Record<string, unknown>).truck_engine, (inv as Record<string, unknown>).truck_engine_info) && <p className="text-sm" style={{ color: 'var(--paper-muted)' }} data-testid="invoice-engine">Engine: {engineLine((inv as Record<string, unknown>).truck_engine, (inv as Record<string, unknown>).truck_engine_info)}</p>}
                {/* Migration 183: the truck or trailer's odometer at this service, frozen. */}
                {formatOdometer((inv as Record<string, unknown>).vehicle_odometer) && (
                  <p className="text-sm" style={{ color: 'var(--paper-muted)' }} data-testid="invoice-odometer">Odometer: {formatOdometer((inv as Record<string, unknown>).vehicle_odometer)} mi</p>
                )}
              </div>
            </div>

            {/* Complaint + Diagnosis */}
            {(inv.complaint || inv.diagnosis) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 mb-8 pb-8" style={{ borderBottom: '1px solid #E5E7EB' }}>
                {inv.complaint && (
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--paper-muted)' }}>Complaint</h3>
                    <p className="text-sm leading-relaxed" style={{ color: '#374151' }}>{inv.complaint}</p>
                  </div>
                )}
                {inv.diagnosis && (
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--paper-muted)' }}>Diagnosis</h3>
                    <p className="text-sm leading-relaxed" style={{ color: '#374151' }}>{inv.diagnosis}</p>
                  </div>
                )}
              </div>
            )}

            {/* Line Items */}
            <div className="mb-8">
              <h3 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: 'var(--paper-muted)' }}>Services &amp; Parts</h3>
              {items.length === 0 ? (
                <p className="text-sm" style={{ color: 'var(--paper-muted)' }}>No line items</p>
              ) : (
                <div style={{ border: '1px solid #E5E7EB', borderRadius: 8, overflow: 'hidden' }}>
                  {/* Desktop table (md+) */}
                  <div className="hidden md:block">
                    <div className="grid text-xs font-semibold uppercase tracking-wide px-4 py-2.5" style={{ gridTemplateColumns: '70px 1fr 100px 100px 100px', background: '#1A1A1A', color: '#FFFFFF', gap: 8 }}>
                      <span>Type</span><span>Description</span><span className="text-right">Hrs/Qty</span><span className="text-right">Rate</span><span className="text-right">Amount</span>
                    </div>
                    {lineGroups.map(g => (
                      <Fragment key={g.job ?? 'other'}>
                      {g.label && (
                        <div className="px-4 py-2 text-sm font-semibold" style={{ background: '#F4F5F7', color: '#1A1A1A', borderBottom: '1px solid #E5E7EB' }}>{g.label}</div>
                      )}
                    {g.lines.map(item => (
                      <div key={item.id} className="grid px-4 py-3 items-center" style={{ gridTemplateColumns: '70px 1fr 100px 100px 100px', gap: 8, borderBottom: '1px solid #F9FAFB' }}>
                        <span className="text-xs px-2 py-0.5 rounded-full font-semibold w-fit" style={item.type === 'labor' ? { background: '#FFF7ED', color: 'var(--paper-text)' } : { background: '#EBF5FF', color: BLUE }}>
                          {item.type}
                        </span>
                        <div>
                          <span className="text-sm" style={{ color: '#1A1A1A' }}>{item.description}</span>
                          {item.part_number && <span className="block text-xs font-mono" style={{ color: 'var(--paper-muted)' }}>{item.part_number}</span>}
                          <div className={printProcedures ? undefined : 'print:hidden'}><LineProcedurePrint detail={item.detail} /></div>
                        </div>
                        <span className="text-sm text-right" style={{ color: 'var(--paper-muted)' }}>
                          {item.type === 'labor' ? `${item.mobile_hours}h` : `${item.quantity}×`}
                        </span>
                        <span className="text-sm text-right" style={{ color: 'var(--paper-muted)' }}>
                          {item.type === 'labor' ? `${fmt(inv.labor_rate)}/hr` : fmt(item.unit_cost)}
                        </span>
                        <span className="text-sm font-semibold text-right" style={{ color: '#1A1A1A' }}>{fmt(item.amount)}</span>
                      </div>
                    ))}
                      {g.label && (
                        <div className="flex justify-end gap-6 px-4 py-2 text-sm" style={{ borderBottom: '1px solid #E5E7EB' }}>
                          <span style={{ color: 'var(--paper-muted)' }}>{g.label} subtotal</span>
                          <span className="font-semibold" style={{ color: '#1A1A1A', minWidth: 100, textAlign: 'right' }}>{fmt(g.subtotal)}</span>
                        </div>
                      )}
                      </Fragment>
                    ))}
                  </div>

                  {/* Mobile cards (below md) */}
                  <div className="block md:hidden">
                    {lineGroups.map(g => (
                      <Fragment key={g.job ?? 'other'}>
                      {g.label && (
                        <div className="px-4 py-2 text-sm font-semibold" style={{ background: '#F4F5F7', color: '#1A1A1A', borderBottom: '1px solid #E5E7EB' }}>{g.label}</div>
                      )}
                    {g.lines.map(item => (
                      <div key={item.id} className="px-4 py-3" style={{ borderBottom: '1px solid #F3F4F6' }}>
                        <div className="flex items-start gap-2">
                          <span className="text-xs px-2 py-0.5 rounded-full font-semibold flex-shrink-0" style={item.type === 'labor' ? { background: '#FFF7ED', color: 'var(--paper-text)' } : { background: '#EBF5FF', color: BLUE }}>
                            {item.type}
                          </span>
                          <div className="min-w-0">
                            <span className="text-sm" style={{ color: '#1A1A1A' }}>{item.description}</span>
                            {item.part_number && <span className="block text-xs font-mono" style={{ color: 'var(--paper-muted)' }}>{item.part_number}</span>}
                            <div className={printProcedures ? undefined : 'print:hidden'}><LineProcedurePrint detail={item.detail} /></div>
                          </div>
                        </div>
                        <div className="flex items-center justify-between mt-2 text-xs" style={{ color: 'var(--paper-muted)' }}>
                          <span>
                            {item.type === 'labor'
                              ? `${item.mobile_hours}h · ${fmt(inv.labor_rate)}/hr`
                              : `${item.quantity} × ${fmt(item.unit_cost)}`}
                          </span>
                          <span className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>{fmt(item.amount)}</span>
                        </div>
                      </div>
                    ))}
                      {g.label && (
                        <div className="flex justify-between px-4 py-2 text-sm" style={{ borderBottom: '1px solid #E5E7EB' }}>
                          <span style={{ color: 'var(--paper-muted)' }}>{g.label} subtotal</span>
                          <span className="font-semibold" style={{ color: '#1A1A1A' }}>{fmt(g.subtotal)}</span>
                        </div>
                      )}
                      </Fragment>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Procedures (197): the jobs' write-ups, and whether the customer gets them. */}
            {showProcedureToggle && (
              <PrintProceduresToggle invoiceId={String(inv.id)} initial={printProcedures}
                locked={isInvoiceLocked(inv.status)}
                lockedReason={isInvoiceLocked(inv.status) ? 'This invoice is locked, so the setting cannot change.' : null} />
            )}
            <div className={printProcedures ? undefined : 'print:hidden'}>
              <WorkPerformedPrint blocks={invRecord.job_work_performed} />
            </div>

            {/* Totals */}
            <div className="flex justify-end mb-8">
              <div style={{ width: 300 }}>
                {[
                  { label: 'Labor Subtotal', val: inv.subtotal_labor },
                  { label: 'Parts Subtotal', val: inv.subtotal_parts },
                  // One shared rule for every surface: a zero fee prints no row at
                  // all. The inline `> 0` checks that were here were correct but
                  // were the fourth copy of the rule.
                  ...feeRows(inv as Record<string, unknown>).map(r => ({ label: r.label, val: r.amount, paid: diagPaid && r.label === 'Diagnostic Fee' })),
                  ...extrasDisplayRows(extrasFromDocument(inv as Record<string, unknown>))
                    .map(r => ({ label: r.detail ? `${r.label} (${r.detail})` : r.label, val: r.amount })),
                  // Migration 168. Between the subtotal and the tax, and only when there is
                  // one: the stored tax and total below are already after it.
                  ...discountRows(inv as Record<string, unknown>),
                  // THE TAX, PER BUCKET WHERE THE DOCUMENT RECORDED IT THAT WAY.
                  //
                  // This printed one line, `Tax (${inv.tax_rate}%)`, and tax_rate is
                  // the PARTS rate. On an invoice that taxes parts at 7% and labor at
                  // 0% - what the Sales Tax settings exist to express, and what the
                  // invoice form can now set per document - that line claimed 7%
                  // against a figure taxed at an effective 4-point-something, and the
                  // customer can do that division.
                  //
                  // Read off tax_breakdown, which stores each bucket's own rate and
                  // whether it was taxed. The amounts are the ones the document saved;
                  // nothing is recomputed. The single line stays as the fallback for an
                  // invoice written before migration 140, which has no breakdown.
                  ...(taxRows.length > 0
                    ? taxRows.filter(r => r.taxed && r.amount > 0).map(r => ({ label: r.text, val: r.amount }))
                    : Number(inv.tax_amount) > 0 ? [{ label: `Tax (${inv.tax_rate}%)`, val: inv.tax_amount }] : []),
                ].map((r: { label: string; val: unknown; paid?: boolean }) => (
                  <div key={r.label} className="flex justify-between py-2 text-sm" style={{ color: 'var(--paper-muted)', borderBottom: '1px solid #F3F4F6' }}>
                    <span>{r.label}{r.paid && <PaidMark />}</span><span>{fmt(r.val as number | null | undefined)}</span>
                  </div>
                ))}
                <div className="flex justify-between items-center py-3" style={{ borderTop: `2px solid ${ORANGE}`, marginTop: 4 }}>
                  {/* With payments the charge stays at full price as TOTAL and the balance
                      is printed under it. Without, this line is exactly what it was. */}
                  <span className="font-bold text-base" style={{ color: '#1A1A1A' }}>{payments ? 'TOTAL' : 'TOTAL DUE'}</span>
                  <span className="font-bold text-3xl" style={{ color: 'var(--paper-text)' }}>{fmt(inv.total)}</span>
                </div>
                {payments && <InvoicePaymentsBlock summary={payments} />}
                {exemptionPrintLine(parseExemption((inv as Record<string, unknown>).tax_exemption)) && (
                  <p className="text-xs" style={{ color: 'var(--paper-muted)' }} data-testid="tax-exemption-line">
                    {exemptionPrintLine(parseExemption((inv as Record<string, unknown>).tax_exemption))}
                  </p>
                )}

                {/* NOT yet charged, and deliberately outside the totals column above —
                    the customer's copy must not imply a fee that has not been added.
                    This is the quote for what "Resend with Late Fee" would add, shown
                    to the tech so the decision is made with the number in front of them. */}
                {lateFee.chargeable && (
                  <div className="mt-3 p-3 rounded-lg" style={{ background: '#FFFBEB', border: '1px solid #FDE68A' }}>
                    <div className="flex justify-between items-baseline gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: '#92400e' }}>
                        Late fee available
                      </span>
                      <span className="text-base font-bold" style={{ color: '#92400e' }}>{fmt(lateFee.feeAmount)}</span>
                    </div>
                    <p className="text-xs mt-1" style={{ color: '#a16207' }}>
                      {lateFee.daysOverdue} day{lateFee.daysOverdue === 1 ? '' : 's'} past due
                      {lateFee.percentage != null ? ` · ${lateFee.percentage}% per month` : ' · flat fee'}
                      {lateFeeSettings.isDefault ? ' (default — not yet configured in Settings)' : ''}.
                      Not charged until you choose “Resend with Late Fee”.
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Attached reports (PM checklist / DOT inspection) */}
            {(pmChecklists.length > 0 || dotInspection || aerialInspection) && (
              <div className="mb-8">
                <div className="flex items-baseline justify-between mb-3 gap-3 flex-wrap">
                  <h3 className="text-xs font-semibold uppercase tracking-widest" style={{ color: 'var(--paper-muted)' }}>Attached Reports</h3>
                  {/* The printed invoice carries these too, so the customer ends up
                      with one document that links out to every report. */}
                  <a
                    href={`/api/hd/invoices/${inv.id}/pdf`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-semibold"
                    style={{ color: BLUE }}
                  >
                    Print invoice with reports →
                  </a>
                </div>
                <div className="space-y-2">
                  {pmChecklists.map(pm => (
                    <div key={pm.id} className="flex items-center justify-between gap-3 p-4 rounded-lg flex-wrap" style={{ background: '#F9FAFB', border: '1px solid #E5E7EB' }}>
                      <div>
                        <p className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>📋 PM Checklist</p>
                        <p className="text-xs" style={{ color: 'var(--paper-muted)' }}>
                          Preventive Maintenance report attached{pm.pm_type ? ` — ${pm.pm_type}` : ''} · {fmtDate(pm.completed_at ?? pm.created_at)}
                        </p>
                        {/* The pass/fail split comes from the same join the report itself is
                            built from, so this line can never disagree with the document. */}
                        <p className="text-xs mt-0.5" style={{ color: pm.report.failed > 0 ? '#b91c1c' : '#15803d' }}>
                          {pm.report.total} inspected · {pm.report.passed} pass · {pm.report.failed} fail · {pm.report.na} N/A
                        </p>
                      </div>
                      <div className="flex items-center gap-4">
                        <Link href={`/hd/pm-checklist/${pm.id}`} className="text-sm font-semibold" style={{ color: BLUE }}>View →</Link>
                        <a href={`/api/hd/pm-checklist/${pm.id}/pdf`} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold" style={{ color: BLUE }}>
                          Print PM report →
                        </a>
                      </div>
                    </div>
                  ))}
                  {dotInspection && (
                    <Link href={`/hd/dot-inspections/${dotInspection.id}`} className="flex items-center justify-between p-4 rounded-lg" style={{ background: '#F9FAFB', border: '1px solid #E5E7EB' }}>
                      <div>
                        <p className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>🔍 DOT Inspection</p>
                        <p className="text-xs" style={{ color: 'var(--paper-muted)' }}>Annual CVSA inspection attached{dotInspection.overall_result ? ` — ${String(dotInspection.overall_result).toUpperCase()}` : ''}</p>
                      </div>
                      <span className="text-sm font-semibold" style={{ color: BLUE }}>View DOT Inspection →</span>
                    </Link>
                  )}
                  {aerialInspection && (
                    <Link href={`/hd/aerial-inspections/${aerialInspection.id}`} className="flex items-center justify-between p-4 rounded-lg" style={{ background: '#F9FAFB', border: '1px solid #E5E7EB' }}>
                      <div>
                        <p className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>🏗 Aerial Inspection</p>
                        <p className="text-xs" style={{ color: 'var(--paper-muted)' }}>
                          ANSI A92 {AERIAL_TYPE_LABEL[aerialInspection.inspection_type as AerialInspectionType] ?? ''} inspection attached
                          {aerialInspection.overall_result ? ` — ${String(aerialInspection.overall_result).toUpperCase()}` : ''}
                        </p>
                        {/* OSHA requires a machine with a critical deficiency be taken out of
                            service — that belongs on the customer's copy, not buried in the report. */}
                        {aerialInspection.removed_from_service && (
                          <p className="text-xs font-semibold mt-0.5" style={{ color: '#b91c1c' }}>Machine removed from service</p>
                        )}
                      </div>
                      <span className="text-sm font-semibold" style={{ color: BLUE }}>View Aerial Inspection →</span>
                    </Link>
                  )}
                </div>
              </div>
            )}

            {/* Notes */}
            {inv.notes && (
              <div className="p-4 rounded-lg mb-6" style={{ background: '#F9FAFB', border: '1px solid #E5E7EB' }}>
                <h3 className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--paper-muted)' }}>Notes</h3>
                <p className="text-sm leading-relaxed" style={{ color: '#374151' }}>{inv.notes}</p>
              </div>
            )}

            {/* Footer. The neutral attribution, then ONLY the certification lines the
                shop typed in HD Settings (lib/hd/compliance-footer). It used to claim
                EPA 608 certified work and certified technicians for every subscriber. */}
            <p className="text-center text-xs" style={{ color: 'var(--paper-muted)' }} data-testid="hd-invoice-footer">
              {HD_SUITE_FOOTER}
            </p>
            {compliance.map((l, i) => (
              <p key={i} className="text-center text-xs mt-1" style={{ color: 'var(--paper-muted)' }} data-testid="hd-compliance-line">{l}</p>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
