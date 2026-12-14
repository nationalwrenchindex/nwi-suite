// GET /api/hd/invoices/[id]/pdf — the HD invoice print copy.
//
// Self-contained HTML with a print button; this codebase has no PDF library and
// every "PDF" route works the same way. The customer's on-screen copy is a
// different template (src/components/hd/PublicInvoicePay.tsx) — shared document
// rules live in src/lib/invoice-document.ts so the two cannot drift again.

import { NextResponse, type NextRequest } from 'next/server'
import { complianceLines, readTechCertNote } from '@/lib/hd/compliance-footer'
import { parseBreakdown, taxDisplayRows } from '@/lib/tax'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { termsWithDueDate } from '@/lib/hd/payment-terms'
import { discountPrintLabel, parseDiscount } from '@/lib/document-discount'
import { hdTermsBlockRows, parseTermsSnapshot } from '@/lib/document-terms'
import { AERIAL_TYPE_LABEL } from '@/lib/hd/aerial/forms'
import type { AerialInspectionType } from '@/types/aerial'
import { money } from '@/lib/format'
import { shopTimeZone, fmtShopDate } from '@/lib/shop-time'
import {
  SHOP_BLOCK_SELECT,
  SHOP_ADDRESS_SELECT_143,
  shopBlockFrom,
  serviceUnitLines,
  documentDisclaimers,
  inspectionOutcome,
  feeRows,
} from '@/lib/invoice-document'
import { extrasDisplayRows, extrasFromDocument } from '@/lib/billable-extras'
import { invoiceJobGroups } from '@/lib/hd/work-order-jobs'
import { sourceQuoteNumber } from '@/lib/hd/invoice-source'
import { addressLine } from '@/lib/hd/address-print'
import { exemptionPrintLine, parseExemption } from '@/lib/tax-exemption'
import { customerInvoiceProcedures, parseProcedureBlocks } from '@/lib/hd/procedures'

/** Everything interpolated into the HTML below goes through this first. */
function esc(v: unknown): string {
  if (v == null) return ''
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export const dynamic = 'force-dynamic'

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
  /** The line's procedure (197). Present only when the invoice prints procedures. */
  detail?: string
}

function fmt(n: number | null | undefined) {
  return `${money((n ?? 0))}`
}

// The shop's calendar date, not the server's UTC one - see src/lib/shop-time.ts.
function fmtDate(s: string | null | undefined, tz: string) {
  return fmtShopDate(s, tz)
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return new NextResponse('Unauthorized', { status: 401 })

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_invoices'))
  if (!hasAccess) return new NextResponse('HD subscription required', { status: 403 })

  const { data: invRow, error } = await supabase
    .from('hd_invoices')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (error || !invRow) return new NextResponse('Not found', { status: 404 })
  // The customer's copy: procedures (migration 197) only when the invoice prints them -
  // otherwise every line comment and job write-up is removed before anything renders.
  const inv = customerInvoiceProcedures(invRow as Record<string, unknown>) as typeof invRow
  // The quote a directly-billed invoice came from, so the print cites it.
  const quoteNumber = await sourceQuoteNumber(supabase, inv as Record<string, unknown>)

  // Reports attached to this invoice. The customer should end up holding one
  // document that references everything performed, so the printed invoice carries
  // the report summary and an absolute link rather than leaving them to hunt.
  const [{ data: profile }, { data: pmChecklist }, { data: dotInspection }, { data: aerialInspection }] = await Promise.all([
    // Was 'business_name, phone' — and the phone was never even rendered. The
    // shop's logo, address and email all exist and none of them reached the
    // printed invoice. The 143 street columns are tried and then dropped, so an
    // unapplied migration costs a street line rather than the whole invoice.
    (async () => {
      const full = await supabase
        .from('profiles')
        .select(`${SHOP_BLOCK_SELECT}, ${SHOP_ADDRESS_SELECT_143}, hd_epa_cert_number, default_payment_instructions`)
        .eq('id', user.id)
        .single()
      if (!full.error) return full
      return supabase
        .from('profiles')
        .select(`${SHOP_BLOCK_SELECT}, hd_epa_cert_number, default_payment_instructions`)
        .eq('id', user.id)
        .single()
    })(),
    supabase
      .from('hd_pm_checklists')
      .select('id, pm_type, created_at, removed_from_service')
      .eq('invoice_id', id)
      .eq('user_id', user.id)
      .maybeSingle(),
    supabase
      .from('hd_dot_inspections')
      .select('id, inspection_id, overall_result, created_at, removed_from_service')
      .eq('invoice_id', id)
      .eq('user_id', user.id)
      .maybeSingle(),
    supabase
      .from('hd_aerial_inspections')
      .select('id, inspection_id, inspection_type, overall_result, removed_from_service, inspection_date')
      .eq('invoice_id', id)
      .eq('user_id', user.id)
      .maybeSingle(),
  ])

  // profiles.state is in SHOP_BLOCK_SELECT; the zone the printed dates use.
  const shopTz = shopTimeZone((profile as { state?: string | null } | null)?.state)

  const origin = req.nextUrl.origin
  const attachedReports = [
    pmChecklist && {
      title:  'PM Checklist',
      detail: [
        pmChecklist.pm_type,
        // A PM checklist has no overall_result column, so only the determination
        // can be stated — and only when one was recorded.
        ...inspectionOutcome(null, pmChecklist.removed_from_service),
        fmtDate(pmChecklist.created_at, shopTz),
      ].filter(Boolean).join(' · '),
      url:    `${origin}/hd/pm-checklist/${pmChecklist.id}`,
    },
    dotInspection && {
      title:  'DOT Annual Inspection',
      detail: [
        dotInspection.inspection_id,
        // A bare "FAIL" leaves the customer holding a document that does not say
        // whether the vehicle may be driven. inspectionOutcome adds the migration
        // 141 determination, and prints nothing when nobody was asked.
        ...inspectionOutcome(dotInspection.overall_result, dotInspection.removed_from_service),
        fmtDate(dotInspection.created_at, shopTz),
      ].filter(Boolean).join(' · '),
      url:    `${origin}/hd/dot-inspections/${dotInspection.id}`,
    },
    aerialInspection && {
      title:  `ANSI A92 Aerial Inspection${AERIAL_TYPE_LABEL[aerialInspection.inspection_type as AerialInspectionType] ? ` — ${AERIAL_TYPE_LABEL[aerialInspection.inspection_type as AerialInspectionType]}` : ''}`,
      detail: [
        aerialInspection.inspection_id,
        // OSHA takes a critically deficient machine out of service — the customer's
        // copy has to say so plainly, not leave it inside the linked report.
        ...inspectionOutcome(aerialInspection.overall_result, aerialInspection.removed_from_service),
        fmtDate(aerialInspection.inspection_date, shopTz),
      ].filter(Boolean).join(' · '),
      url:    `${origin}/hd/aerial-inspections/${aerialInspection.id}`,
    },
  ].filter(Boolean) as { title: string; detail: string; url: string }[]

  // Empty on a pre-140 invoice, which keeps the single Tax line it was printed with.
  const pdfTaxRows = taxDisplayRows(parseBreakdown((inv as { tax_breakdown?: unknown }).tax_breakdown))

  const reportsBlock = attachedReports.length ? `
  <div class="notes-box">
    <h3>Attached Reports</h3>
    ${attachedReports.map(r => `
      <p style="color:#444;line-height:1.5;font-size:13px;margin-bottom:6px">
        <strong>${r.title}</strong>${r.detail ? ` — ${r.detail}` : ''}<br>
        <a href="${r.url}" style="color:#2969B0;font-size:12px;word-break:break-all">${r.url}</a>
      </p>`).join('')}
  </div>` : ''

  const items: LineItem[] = Array.isArray(inv.line_items) ? inv.line_items : []

  // A line's procedure, under its description. Present only when the invoice prints them.
  const procHtml = (d: unknown) => typeof d === 'string' && d.trim()
    ? `<br><small data-testid="line-procedure-print" style="color:#555;white-space:pre-line">${esc(d.trim())}</small>` : ''
  const lineRow = (item: LineItem) => {
    if (item.type === 'labor') {
      return `<tr>
        <td>${esc(item.description)}${procHtml(item.detail)}</td>
        <td>Labor</td>
        <td>${esc(item.mobile_hours ?? 0)} hrs</td>
        <td>${fmt(inv.labor_rate)}/hr</td>
        <td>${fmt(item.amount)}</td>
      </tr>`
    }
    return `<tr>
      <td>${esc(item.description)}${item.part_number ? `<br><small style="color:#666">${esc(item.part_number)}</small>` : ''}${procHtml(item.detail)}</td>
      <td>Parts</td>
      <td>${esc(item.quantity ?? 1)} ea</td>
      <td>${fmt(item.unit_cost)}</td>
      <td>${fmt(item.amount)}</td>
    </tr>`
  }
  // Grouped by work order job when there are two or more (migration 177): a heading
  // row, the job's lines, and its subtotal. One job prints exactly as before.
  const groups = invoiceJobGroups(items)
  const lineRows = groups
    ? groups.map(g => [
        g.label ? `<tr><td colspan="5" style="font-weight:700;background:#F4F5F7">${esc(g.label)}</td></tr>` : '',
        ...g.lines.map(lineRow),
        g.label ? `<tr><td colspan="4" style="text-align:right;color:#555">${esc(g.label)} subtotal</td><td style="font-weight:700">${fmt(g.subtotal)}</td></tr>` : '',
      ].join('')).join('')
    : items.map(lineRow).join('')

  // ── The shop block, the unit block, and what may legally be claimed ─────────
  const shop = shopBlockFrom(profile)
  const unitLines = serviceUnitLines(inv as Record<string, unknown>)
  const disclaimers = documentDisclaimers(inv as Record<string, unknown>)
  const epaCert = (profile as { hd_epa_cert_number?: string | null } | null)?.hd_epa_cert_number ?? null
  // The shop's own technician certification note (migration 185), read on its own.
  const { note: techCertNote } = await readTechCertNote(supabase, user.id)

  const shopLogo = shop.logoUrl
    ? `<img src="${esc(shop.logoUrl)}" alt="${esc(shop.name)}" class="brand-logo">`
    : `<div class="brand-icon">
        <svg viewBox="0 0 24 24"><rect x="1" y="3" width="15" height="13" rx="2"/><path d="M16 8h4l3 5v3h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
      </div>`

  // The subscriber's name leads, not NWI's. This block used to print the literal
  // string "NWI HD SUITE" at 20px with the shop relegated to a subtitle, on a
  // document the shop hands to its own customer.
  const shopBlockHtml = `
    <div class="brand">
      ${shopLogo}
      <div>
        <div class="brand-name">${esc(shop.name)}</div>
        ${shop.addressLines.map(l => `<div class="brand-sub">${esc(l)}</div>`).join('')}
        ${shop.phone  ? `<div class="brand-sub">${esc(shop.phone)}</div>` : ''}
        ${shop.email  ? `<div class="brand-sub">${esc(shop.email)}</div>` : ''}
      </div>
    </div>`

  // Rendered only when the invoice knows something about the unit. An invoice
  // auto-created from an aerial inspection knows nothing, and printed a
  // "Service Unit" heading over blank space.
  const unitBlockHtml = unitLines.length > 0 ? `
    <div class="info-box">
      <h3>Service Unit</h3>
      ${unitLines.map(l => l.label
        ? `<p class="label">${esc(l.label)}: ${esc(l.value)}</p>`
        : `<p><strong>${esc(l.value)}</strong></p>`).join('')}
    </div>` : ''

  // MANUFACTURER AND CERTIFICATION CLAIMS ARE NOW CONDITIONAL.
  // This footer used to read "EPA Section 608 certified refrigeration work" on
  // every invoice the route generated, including a DOT inspection on an
  // International tractor and an aerial lift inspection. A refrigeration
  // certification asserted on an aerial inspection is a false statement on a
  // document the customer keeps.
  const footerLines = [
    // Only what the subscriber typed in HD Settings - nothing by default.
    ...complianceLines({ refrigerationWork: disclaimers.epa608, epaCertNumber: epaCert, techCertNote }),
    ...disclaimers.manufacturers,
  ]
  const footerHtml = footerLines.length > 0
    ? `<div class="footer">${footerLines.map(l => `<p>${esc(l)}</p>`).join('')}</div>`
    : ''

  // HOW TO PAY. hd_invoices has no payment_instructions column of its own, so
  // this is the shop's profile default — the same value the LD invoice uses. A
  // paid or voided invoice does not ask for money.
  const payInstructions = (profile as { default_payment_instructions?: string | null } | null)
    ?.default_payment_instructions?.trim() || null
  // Migration 168. An invoice that RECORDED its terms (at send, or from its quote)
  // prints them in the terms block below - warranty, customer-supplied parts, how to
  // pay - and not today's profile text. An older invoice keeps the block it printed.
  const snap = parseTermsSnapshot((inv as { terms_snapshot?: unknown }).terms_snapshot)
  const asksForMoney = inv.status !== 'paid' && inv.status !== 'void'
  const payBlock = !snap && payInstructions && asksForMoney
    ? `<div class="pay-box"><h3>How to Pay</h3><p>${esc(payInstructions)}</p></div>`
    : ''
  const termsRows = hdTermsBlockRows(snap).filter(r => r.key !== 'how_to_pay' || asksForMoney)
  const termsBlock = termsRows.length > 0
    ? `<div class="terms-box" data-testid="terms-block"><h3>Terms</h3>${termsRows.map(r =>
        `<div class="terms-row"><p class="terms-label">${esc(r.label)}</p>${r.text ? `<p>${esc(r.text)}</p>` : ''}${r.link ? `<p><a href="${esc(r.link)}">${esc(r.link)}</a></p>` : ''}</div>`).join('')}</div>`
    : ''

  // The invoice's own payment terms, else the ones it recorded, else no line at all.
  // termsWithDueDate on a NULL printed "Due on receipt" - a default nobody chose.
  const termsCode = (typeof inv.payment_terms === 'string' && inv.payment_terms.trim()) || snap?.payment_terms || null

  // The discount: between the subtotal and the tax, only when there is one. The
  // amount is ONE text node: "-$25.00" inside a single span, no entity, no split.
  const discount = parseDiscount((inv as { discount?: unknown }).discount)
  const discountHtml = discount
    ? `<div class="totals-row divider"><span>Subtotal</span><span>${fmt(discount.subtotal_before)}</span></div>` +
      `<div class="totals-row" data-testid="discount-row"><span>${esc(discountPrintLabel(discount))}</span><span>${'-' + fmt(discount.amount)}</span></div>`
    : ''

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Invoice ${inv.invoice_number}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  /* WCAG AA on white, measured. #888 was 3.54:1 and #aaa 2.32:1; #FF6600 as text is
     2.94:1, below AA even at the invoice number's size. Orange stays for the rules. */
  :root { --paper-text: #1a1a1a; --paper-muted: #4b5563; --paper-accent: #FF6600; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 13px; color: var(--paper-text); background: #f5f5f5; }
  .page { background: #fff; max-width: 800px; margin: 24px auto; padding: 48px; box-shadow: 0 2px 12px rgba(0,0,0,0.1); }
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 36px; border-bottom: 3px solid #FF6600; padding-bottom: 20px; }
  .brand { display: flex; align-items: flex-start; gap: 12px; }
  .brand-icon { width: 44px; height: 44px; border: 1px solid #e5e7eb; border-radius: 8px; display: flex; align-items: center; justify-content: center; }
  .brand-icon svg { width: 26px; height: 26px; stroke: #FF6600; fill: none; stroke-width: 2; }
  .brand-logo { height: 54px; max-width: 200px; object-fit: contain; display: block; }
  .brand-name { font-size: 20px; font-weight: 800; letter-spacing: 0.5px; color: #1a1a1a; }
  .brand-sub { font-size: 11px; color: #666; margin-top: 2px; line-height: 1.45; }
  .inv-meta { text-align: right; }
  .inv-number { font-size: 22px; font-weight: 700; color: var(--paper-text); }
  .inv-meta p { font-size: 12px; color: #555; margin-top: 4px; }
  .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 28px; }
  .info-box h3 { font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--paper-muted); margin-bottom: 8px; border-bottom: 1px solid #e5e7eb; padding-bottom: 4px; }
  .info-box p { font-size: 13px; color: #1a1a1a; line-height: 1.6; }
  .info-box p.label { font-size: 11px; color: var(--paper-muted); }
  .section-label { font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--paper-muted); margin-bottom: 6px; }
  .complaint-box { background: #f9f9f9; border: 1px solid #e5e7eb; border-radius: 6px; padding: 12px; margin-bottom: 20px; }
  .complaint-box p { font-size: 13px; color: #333; line-height: 1.5; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
  /* PRINT-SAFE. This header was a solid #1a1a1a bar with white text on a page
     the shop's customer prints on their own paper: a full-width band of black
     toner per invoice, and on a low-ink printer the labels vanish into it. */
  thead tr { background: #ffffff; color: #1a1a1a; border-bottom: 2px solid #1a1a1a; }
  thead th { padding: 10px 12px; text-align: left; font-size: 11px; font-weight: 700; letter-spacing: 0.5px; text-transform: uppercase; color: #555; }
  tbody tr:nth-child(even) { background: #f9f9f9; }
  tbody td { padding: 10px 12px; font-size: 13px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  .totals { display: flex; justify-content: flex-end; }
  .totals-box { width: 280px; }
  .totals-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 13px; }
  .totals-row.divider { border-top: 1px solid #e5e7eb; margin-top: 4px; padding-top: 8px; }
  /* TOTAL DUE is the largest thing on the page — bigger than the invoice number. */
  .totals-row.total { font-size: 26px; font-weight: 800; color: var(--paper-text); border-top: 2px solid #FF6600; margin-top: 4px; padding-top: 10px; align-items: baseline; }
  .totals-row.total span:first-child { font-size: 14px; font-weight: 700; color: #1a1a1a; text-transform: uppercase; letter-spacing: 0.5px; }
  .pay-box { margin-top: 24px; padding: 16px; border: 2px solid #FF6600; border-radius: 8px; }
  .pay-box h3 { font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--paper-muted); margin-bottom: 6px; }
  .pay-box p { font-size: 13px; color: #333; line-height: 1.55; white-space: pre-wrap; }
  .terms-box { margin-top: 28px; padding-top: 14px; border-top: 1px solid #e5e7eb; }
  .terms-box h3 { font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--paper-muted); margin-bottom: 8px; }
  .terms-row { margin-bottom: 10px; }
  .terms-row p { font-size: 12px; color: var(--paper-text); line-height: 1.5; white-space: pre-wrap; }
  .terms-row p.terms-label { font-size: 11px; font-weight: 700; color: var(--paper-muted); }
  .terms-row a { color: #1d4ed8; word-break: break-all; }
  .notes-box { margin-top: 28px; padding: 12px; background: #f9f9f9; border-radius: 6px; border: 1px solid #e5e7eb; }
  .notes-box h3 { font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--paper-muted); margin-bottom: 6px; }
  .footer { margin-top: 36px; text-align: center; font-size: 11px; color: var(--paper-muted); border-top: 1px solid #e5e7eb; padding-top: 16px; }
  .status-badge { display: inline-block; padding: 3px 10px; border-radius: 99px; font-size: 11px; font-weight: 600; letter-spacing: 0.5px; text-transform: uppercase; }
  .status-unpaid { background: #fee2e2; color: #b91c1c; }
  .status-sent { background: #dbeafe; color: #1d4ed8; }
  .status-overdue { background: #fee2e2; color: #b91c1c; }
  .status-paid { background: #dcfce7; color: #15803d; }
  .status-partial { background: #fef3c7; color: #92400e; }
  .status-void { background: #f3f4f6; color: #4b5563; }
  .due-highlight { color: #b91c1c; font-weight: 700; }
  .no-print { text-align: center; margin-bottom: 24px; }
  .print-btn { background: #FF6600; color: #1a1a1a; border: none; padding: 10px 28px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; }
  /* Single column at phone width, and no horizontal scroll. A customer opening
     this from a text has a 360px viewport; the two-column grid and the five-column
     table both overflowed it. */
  @media (max-width: 640px) {
    .page { padding: 20px 16px; margin: 0; }
    .header { flex-direction: column; gap: 14px; }
    .inv-meta { text-align: left; }
    .info-grid { grid-template-columns: 1fr; gap: 16px; }
    .totals { justify-content: stretch; }
    .totals-box { width: 100%; }
    /* Type and Rate are derivable from the description and the amount; dropping
       them is what keeps the remaining columns readable instead of scrolling. */
    thead th:nth-child(2), tbody td:nth-child(2),
    thead th:nth-child(4), tbody td:nth-child(4) { display: none; }
    thead th, tbody td { padding: 8px 6px; font-size: 12px; }
  }
  @media print {
    body { background: white; }
    .page { margin: 0; padding: 32px; box-shadow: none; max-width: 100%; }
    .no-print { display: none !important; }
    /* Never let a browser "print backgrounds" setting put a dark fill on paper. */
    thead tr { background: #ffffff !important; color: #1a1a1a !important; }
  }
</style>
</head>
<body>
<div class="no-print">
  <button class="print-btn" onclick="window.print()">Download / Print PDF</button>
</div>
<div class="page">
  <div class="header">
    ${shopBlockHtml}
    <div class="inv-meta">
      <div class="inv-number">${inv.invoice_number}</div>
      <p>Date: ${fmtDate(inv.created_at, shopTz)}</p>
      ${inv.work_order_number ? `<p>Work Order: ${esc(String(inv.work_order_number))}</p>` : ''}
      ${quoteNumber ? `<p data-testid="invoice-source-quote">Quote: ${esc(quoteNumber)}</p>` : ''}
      ${termsCode ? `<p${inv.due_date && inv.status === 'overdue' ? ' class="due-highlight"' : ''} data-testid="payment-terms">Terms: ${esc(termsWithDueDate(termsCode, inv.due_date))}</p>` : ''}
      <p>Status: <span class="status-badge status-${inv.status}">${inv.status}</span></p>
      ${inv.late_fee_applied && Number(inv.late_fee_amount) > 0 ? `<p class="due-highlight">Late Fee: ${fmt(inv.late_fee_amount)}</p>` : ''}
      ${inv.paid_at ? `<p>Paid: ${fmtDate(inv.paid_at, shopTz)}</p>` : ''}
    </div>
  </div>

  <div class="info-grid">
    <div class="info-box">
      <h3>Bill To</h3>
      <p><strong>${esc(inv.customer_name)}</strong></p>
      ${inv.address_line1 ? `<p>${inv.has_corp_address ? '<span class="label">Billing:</span> ' : ''}${esc(addressLine(inv.address_line1, inv.address_line2, inv.city, inv.state, inv.zip))}</p>` : ''}
      ${inv.has_corp_address && inv.corp_address_line1 ? `<p><span class="label">Service:</span> ${esc(addressLine(inv.corp_address_line1, inv.corp_address_line2, inv.corp_city, inv.corp_state, inv.corp_zip))}</p>` : ''}
      ${inv.customer_phone ? `<p>${esc(inv.customer_phone)}</p>` : ''}
      ${inv.customer_email ? `<p>${esc(inv.customer_email)}</p>` : ''}
    </div>
    ${unitBlockHtml}
  </div>

  ${inv.complaint ? `
  <div style="margin-bottom:12px">
    <div class="section-label">Complaint</div>
    <div class="complaint-box"><p>${esc(inv.complaint)}</p></div>
  </div>` : ''}

  ${inv.diagnosis ? `
  <div style="margin-bottom:20px">
    <div class="section-label">Diagnosis</div>
    <div class="complaint-box"><p>${esc(inv.diagnosis)}</p></div>
  </div>` : ''}

  <table>
    <thead>
      <tr>
        <th style="width:40%">Description</th>
        <th style="width:12%">Type</th>
        <th style="width:15%">Qty / Hours</th>
        <th style="width:15%">Rate</th>
        <th style="width:18%;text-align:right">Amount</th>
      </tr>
    </thead>
    <tbody>
      ${lineRows}
    </tbody>
  </table>

  ${(() => {
    const blocks = parseProcedureBlocks((inv as { job_work_performed?: unknown }).job_work_performed)
    if (!blocks.length) return ''
    return `<div class="section" data-testid="work-performed-print"><h3 style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:#555;margin:16px 0 6px">Work Performed</h3>${blocks.map(b =>
      `<div style="border:1px solid #E5E7EB;border-radius:6px;padding:8px 10px;margin-bottom:6px">${b.label ? `<p style="font-weight:700;margin:0 0 4px">${esc(b.label)}</p>` : ''}<p style="margin:0;white-space:pre-line">${esc(b.text)}</p></div>`).join('')}</div>`
  })()}

  <div class="totals">
    <div class="totals-box">
      <div class="totals-row"><span>Labor Subtotal</span><span>${fmt(inv.subtotal_labor)}</span></div>
      <div class="totals-row"><span>Parts Subtotal</span><span>${fmt(inv.subtotal_parts)}</span></div>
      ${feeRows(inv as Record<string, unknown>).map(r => `<div class="totals-row"><span>${esc(r.label)}</span><span>${fmt(r.amount)}</span></div>`).join('')}
      ${extrasDisplayRows(extrasFromDocument(inv as Record<string, unknown>)).map(r =>
        `<div class="totals-row"><span>${esc(r.label)}${r.detail ? ` <small style="color:var(--paper-muted)">(${esc(r.detail)})</small>` : ''}</span><span>${fmt(r.amount)}</span></div>`,
      ).join('')}
      ${discountHtml}
      ${pdfTaxRows.length > 0
        ? pdfTaxRows.map((r, i) => `<div class="totals-row${i === 0 ? ' divider' : ''}" data-testid="tax-row"><span>${esc(r.text)}</span><span>${r.taxed ? fmt(r.amount) : '—'}</span></div>`).join('')
        : Number(inv.tax_amount) > 0 ? `<div class="totals-row divider" data-testid="tax-row"><span>Tax (${esc(inv.tax_rate)}%)</span><span>${fmt(inv.tax_amount)}</span></div>` : ''}
      <div class="totals-row total"><span>${inv.status === 'paid' ? 'Total Paid' : inv.status === 'void' ? 'Total' : 'Total Due'}</span><span>${fmt(inv.total)}</span></div>
      ${(() => { const l = exemptionPrintLine(parseExemption((inv as { tax_exemption?: unknown }).tax_exemption)); return l ? `<div class="totals-row" data-testid="tax-exemption-line"><small>${esc(l)}</small></div>` : '' })()}
    </div>
  </div>

  ${payBlock}

  ${reportsBlock}

  ${inv.notes ? `
  <div class="notes-box">
    <h3>Notes</h3>
    <p style="color:#444;line-height:1.5;font-size:13px">${esc(inv.notes)}</p>
  </div>` : ''}

  ${termsBlock}

  ${footerHtml}
</div>
<script>
  // No auto-print — user clicks the button
</script>
</body>
</html>`

  return new NextResponse(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })
}
