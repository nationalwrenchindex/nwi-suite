// POST /api/work-orders/[id]/convert — bill a completed work order.
//
// Creates an in_progress invoice from the work order and locks the work order to
// it, exactly as api/quotes/[id]/convert does for a quote. The invoice numbering is
// the same parse-the-last-number scheme, so work orders and quotes draw from one
// sequence rather than two that can collide.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { writeToleratingMigration142 } from '@/lib/migration-142'
import { hasWorkOrders } from '@/lib/work-orders'
import { WORK_ORDER_SELECT } from '../../list'
import { PARENTS } from '@/lib/segments/parent'
import { SEGMENT_SELECT, shapeSegments } from '@/lib/segments/select'
import { isBillable } from '@/types/segments'
import { invoiceFromSegments, jobNotesFromSegments } from '@/lib/segments/invoice'
import {
  taxSettingsFrom, TAX_SETTINGS_SELECT, mergeBreakdowns, breakdownTaxTotal, computeTax, documentTaxSettings,
} from '@/lib/tax'
import { applyDiscount, parseDiscount, isMissing165Column, MIGRATION_165_MESSAGE } from '@/lib/document-discount'
import { carriedTerms } from '@/lib/document-terms'
import {
  extrasFromDocument, extrasDelta, extrasAgree, extrasColumns, partsBaseFromLines,
} from '@/lib/billable-extras'
import { serviceCallBuckets, serviceCallColumns, serviceCallOf, writeToleratingServiceCall } from '@/lib/service-call'
import { odometerCarry } from '@/lib/odometer'
import { returnRefusal } from '@/lib/invoice-work-order-hold'
import { exemptSettings, isMissing198Column, MIGRATION_198_MESSAGE, parseExemption } from '@/lib/tax-exemption'
import { ldVehicleCarryFor } from '@/lib/vehicle-detail'
import { repointToInvoice } from '@/lib/payments-server'

export const dynamic = 'force-dynamic'

/** Local, so this route does not depend on a money module for one line. */
const round2 = (n: number) => Math.round(n * 100) / 100

const INVOICE_SELECT = `
  *,
  customer:customers(id, first_name, last_name, phone, email),
  vehicle:vehicles(id, year, make, model, vin)
`

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!await hasWorkOrders(supabase, user.id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 403 })
  }

  const { data: wo, error: fetchErr } = await supabase
    .from('work_orders')
    .select(WORK_ORDER_SELECT)
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (fetchErr || !wo) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // The shop's tax settings, needed to tax the parent's extras. Null is tolerated:
  // taxSettingsFrom falls back to default_tax_percent with labour taxed, which is
  // what this code did before the split existed. It never falls to a 0% rate,
  // because under-collected tax is money the shop owes out of its own pocket.
  const { data: shopProfile } = await supabase
    .from('profiles')
    .select(TAX_SETTINGS_SELECT)
    .eq('id', user.id)
    .single()
  // RECORDED VALUES BEAT CURRENT SETTINGS: the work order's own tax split, bucket by
  // bucket, when it recorded one; today's settings only fill what it never recorded
  // (lib/tax documentTaxSettings). This read today's settings outright, so a rate
  // change between authorization and billing re-taxed work the customer had approved.
  const recordedTaxSettings = documentTaxSettings(
    (wo as { tax_breakdown?: unknown }).tax_breakdown,
    taxSettingsFrom(shopProfile),
    Number(wo.tax_percent ?? 0),
  ) ?? taxSettingsFrom(shopProfile)
  // THE TAX EXEMPTION (migration 198): an exempt bucket is billed untaxed even where the
  // work order recorded no split. It is also carried onto the invoice, certificate and all.
  const woExemption = parseExemption((wo as { tax_exemption?: unknown }).tax_exemption)
  const taxSettings = exemptSettings(recordedTaxSettings, woExemption, null, taxSettingsFrom(shopProfile)) ?? recordedTaxSettings

  // Billing an unfinished job is almost always a misclick, and the customer gets a
  // bill for work still on the lift.
  if (wo.status !== 'complete') {
    return NextResponse.json(
      { error: 'Only a completed work order can be invoiced.' },
      { status: 400 },
    )
  }

  if (wo.converted_invoice_id) {
    return NextResponse.json(
      { error: 'This work order has already been invoiced.', invoice_id: wo.converted_invoice_id },
      { status: 409 },
    )
  }

  // Same numbering as the quote converter: read recent numbers and continue the
  // sequence, tolerating older invoices whose numbers do not parse.
  const year = new Date().getFullYear()
  const { data: lastInvoices } = await supabase
    .from('invoices')
    .select('invoice_number')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })
    .limit(50)

  let nextNum = 1
  for (const inv of lastInvoices ?? []) {
    const parts = String(inv.invoice_number).split('-')
    if (parts.length === 3 && parts[1] === String(year)) {
      const n = parseInt(parts[2], 10)
      if (!isNaN(n) && n >= nextNum) nextNum = n + 1
    }
  }
  const invoice_number = `INV-${year}-${String(nextNum).padStart(4, '0')}`

  const today = new Date().toISOString().slice(0, 10)
  const now   = new Date().toISOString()

  // ── Segment-priced or parent-priced ─────────────────────────────────────────
  // A work order is one or the other and never both (the segments route refuses to
  // mix them). With segments, ONLY authorized and complete ones are billed: a
  // declined clutch must not appear on the invoice for the PCM, and a segment still
  // awaiting the customer's OK must not either.
  const { data: segRows } = await supabase
    .from('work_order_segments')
    .select(SEGMENT_SELECT)
    .eq(PARENTS.ld.fkColumn, id)
    .eq('user_id', user.id)
    .order('sequence', { ascending: true })

  const segments = shapeSegments(segRows)
  const billable = segments.filter(seg => isBillable(seg.status))

  if (segments.length > 0 && billable.length === 0) {
    return NextResponse.json(
      { error: 'Nothing on this work order has been authorized yet, so there is nothing to invoice.' },
      { status: 422 },
    )
  }

  // ── THE PARENT'S EXTRAS ─────────────────────────────────────────────────────
  //
  // THE BUG THIS FIXES: the invoice insert below copies travel_amount, mileage_amount
  // and shop_supplies_fee off the parent work order, but invoiceFromSegments builds
  // subtotal and total from SEGMENT money only. So a work order carrying travel
  // produced an invoice that PRINTED a travel charge and did not BILL it. Nothing
  // was wrong in production only because every extras column was still zero.
  //
  // TAX TREATMENT, as decided on 2026-10-05:
  //   travel   -> labour bucket, follows tax_labor
  //   supplies -> parts bucket, follows tax_parts
  //   mileage  -> NOT TAXED. Reimbursement of a cost, not a sale. Still in the
  //               subtotal, which is what extrasTaxBuckets().untaxed carries.
  //
  // Per-bucket rounding is preserved: extrasDelta rounds each bucket through
  // computeTax, and mergeBreakdowns SUMS already-rounded amounts rather than
  // re-deriving one figure from a combined base.
  const parentExtras = extrasFromDocument(wo as unknown as Record<string, unknown>)
  // THE SERVICE CALL FEE (migration 180), as the work order recorded it, folded in with
  // the extras: taxed in the same call as the drive time unless recorded untaxed, and
  // in the subtotal either way. None on a work order without one, so nothing differs.
  const parentCall   = serviceCallOf(wo as unknown as Record<string, unknown>)
  const extras       = extrasDelta(parentExtras, taxSettings, parentCall)

  // The parent's own parts and labour, read off its LINE ITEMS, with tax on those alone
  // and the extras deliberately excluded - the fold below adds those for both modes.
  //
  // Reading the stored tax_amount and grand_total instead is what blocked WO-2026-0021:
  // the form had written them excluding a 39.00 supplies fee, the sync had stamped the
  // fee onto the row separately, and nothing could reconcile the two. Computing the base
  // here removes the dependency on whatever an earlier writer happened to leave behind.
  // There is also no work_orders.subtotal column to read even if we wanted one.
  const parentPartsBase = partsBaseFromLines((wo as { line_items?: unknown }).line_items)
  const parentLaborBase = (() => {
    const raw = (wo as { line_items?: unknown }).line_items
    const lines = Array.isArray(raw) ? raw as Array<Record<string, unknown>> : []
    const n = lines
      .filter(l => l.type === 'labor' || (l.type === undefined &&
        typeof l.description === 'string' && /^labor/i.test(l.description.trim())))
      .reduce((s, l) => s + Number(l.total ?? 0), 0)
    return n > 0 ? round2(n) : round2(Number(wo.labor_subtotal ?? 0))
  })()
  const parentBase = {
    subtotal: round2(parentPartsBase + parentLaborBase),
    tax:      computeTax({ parts: parentPartsBase, labor: parentLaborBase }, taxSettings),
  }

  // WHICH MODE DECIDES WHETHER THE EXTRAS ARE ADDED, and getting this wrong is what
  // blocked WO-2026-0021.
  //
  //   SEGMENT-PRICED  segment money excludes the extras, so they are added here.
  //   LINE-ITEM       the parent's own columns ALREADY include them - syncParentExtras
  //                   recomputes subtotal, tax, breakdown and total together on every
  //                   write - so adding them again would double-charge.
  const segmented = segments.length > 0

  const segmentMoney = segmented
    ? invoiceFromSegments(billable)
    : {
        // Legacy parent-priced, computed exactly as it was before segments existed.
        line_items: (wo.line_items ?? []) as unknown[],
        // Computed from parentBase above, NOT read off the row, and without the extras.
        subtotal:      parentBase.subtotal,
        tax_amount:    parentBase.tax.taxAmount,
        tax_rate:      Number(wo.tax_percent ?? 0) / 100,
        total:         round2(parentBase.subtotal + parentBase.tax.taxAmount),
        tax_breakdown: parentBase.tax.breakdown,
      }

  // ONE FOLD, BOTH MODES. The base never contains the extras, so this is always where
  // they enter, the breakdown is always complete, and the guards below always have
  // something real to check. The previous version added them only in some cases and
  // tried to detect which - that detection is what refused WO-2026-0021.
  const money = {
    ...segmentMoney,
    subtotal:      round2(Number(segmentMoney.subtotal) + extras.subtotalDelta),
    tax_amount:    round2(Number(segmentMoney.tax_amount) + extras.taxDelta),
    total:         round2(Number(segmentMoney.total) + extras.totalDelta),
    tax_breakdown: mergeBreakdowns([segmentMoney.tax_breakdown, extras.breakdown]),
  }

  // Effective rate, recomputed so the single tax_rate column stays truthful once the
  // extras are in. Zero taxable means zero rather than a divide-by-zero NaN reaching
  // a money column.
  const effectiveRate = money.subtotal > 0
    ? Math.round((money.tax_amount / money.subtotal) * 10000) / 10000
    : 0

  // ── THE ASSERTION. Loud on purpose. ────────────────────────────────────────
  // An invoice must never display a charge that is not inside its total. These are
  // the three figures the document prints; this checks that exactly that much money
  // reached the subtotal. A mismatch means somebody changed one side of the fold
  // above without the other, and the customer would be the one to find it.
  // Only meaningful when this route ADDED the extras. When the parent already carried
  // them, segmentMoney.subtotal and money.subtotal are the same figure by construction
  // and the difference is zero - so asking "did 39.00 of extras reach the subtotal"
  // would answer no and refuse a correct invoice. That is precisely what blocked
  // WO-2026-0021.
  const disagreement = extrasAgree(
    parentExtras,
    Number(money.subtotal),
    Number(segmentMoney.subtotal),
    parentCall,
  )
  if (disagreement) {
    console.error('[convert] REFUSING TO BILL - ' + disagreement)
    return NextResponse.json(
      {
        error: 'This work order could not be billed: its travel, mileage, shop supplies or ' +
               'service call fee do not add up to its total. Nothing has been created. Please report this.',
        detail: disagreement,
      },
      { status: 500 },
    )
  }

  // The tax must also add up to its own buckets, for the same reason.
  // ONLY when the breakdown is COMPLETE. A work order written before migration 140
  // has tax_breakdown null, so merging it with the extras' buckets yields a breakdown
  // covering the extras alone - 3.02 against a tax_amount of 54.18 on WO-2026-0021 -
  // and comparing those blocks a conversion whose arithmetic is correct.
  //
  // The breakdown is complete when its bases account for the whole taxable subtotal.
  // Anything less is a partial record, not a disagreement, and is carried as-is.
  const breakdownTax = breakdownTaxTotal(money.tax_breakdown)
  const bd = money.tax_breakdown
  const breakdownBases = bd
    ? round2((bd.parts?.base ?? 0) + (bd.labor?.base ?? 0) + (bd.services?.base ?? 0))
    : 0
  // Mileage is in the subtotal and in no bucket, so it is excluded from the comparison;
  // so is a service call fee recorded as untaxed.
  const taxableSubtotal = round2(Number(money.subtotal) - parentExtras.mileage.amount - serviceCallBuckets(parentCall).untaxed)
  const breakdownIsComplete = !!bd && Math.abs(breakdownBases - taxableSubtotal) <= 0.02

  if (breakdownIsComplete && Math.abs(breakdownTax - Number(money.tax_amount)) > 0.005) {
    console.error(
      `[convert] REFUSING TO BILL - tax_amount ${money.tax_amount} does not equal its ` +
      `buckets ${breakdownTax}`,
    )
    return NextResponse.json(
      {
        error: 'This work order could not be billed: its tax does not match its own ' +
               'breakdown. Nothing has been created. Please report this.',
      },
      { status: 500 },
    )
  }

  // ── THE DISCOUNT, carried (migration 165) ───────────────────────────────────
  // The work order's recorded discount - type, value, scope, reason - applied to the
  // same lines it was applied to there, after the checks above have passed on the
  // undiscounted figures. Same lines, same terms, same discount: the invoice bills
  // what the work order showed. Segment-priced work is priced per segment and has no
  // single set of lines to take it off, so a discount there is refused readably rather
  // than dropped.
  const woDiscount = parseDiscount((wo as { discount?: unknown }).discount)
  if (woDiscount && segmented) {
    return NextResponse.json(
      { error: 'This work order has a discount, but its work is priced by segment. Remove the discount from the work order and add it on the invoice instead.' },
      { status: 422 },
    )
  }
  const applied = applyDiscount({
    discount:   woDiscount,
    laborLines: parentLaborBase,
    partsLines: parentPartsBase,
    subtotal:   money.subtotal,
    breakdown:  money.tax_breakdown,
    taxAmount:  money.tax_amount,
    taxPct:     round2(effectiveRate * 100),
  })
  if (!applied.ok) {
    return NextResponse.json({ error: `This work order's discount cannot be billed: ${applied.error}` }, { status: 422 })
  }
  const discounted = applied.discount

  // The terms the customer approved on the quote this work order came from (if any).
  // Carried onto the NEW invoice only; finalize keeps them. See carriedTerms.
  let sourceQuote: Record<string, unknown> | null = null
  if (wo.source_quote_id) {
    const { data: sq } = await supabase
      .from('quotes').select('terms_snapshot').eq('id', String(wo.source_quote_id)).eq('user_id', user.id).maybeSingle()
    sourceQuote = (sq ?? null) as Record<string, unknown> | null
  }

  const vehicleCarry = await ldVehicleCarryFor(supabase, wo as Record<string, unknown>)
  const invoiceInsert = {
    user_id:          user.id,
    invoice_number,
    invoice_date:     today,
    customer_id:      wo.customer_id ?? null,
    vehicle_id:       wo.vehicle_id  ?? null,
    // The vehicle as it was (migration 202, lib/vehicle-detail): the source's recorded
    // engine, trim and the rest, the vehicle filling only what it left empty.
    ...vehicleCarry,
    line_items:       money.line_items,
    // Before the discount, as invoices.subtotal has always meant; the discount and
    // the total after it are their own columns.
    subtotal:         money.subtotal,
    // Recomputed with the extras in, so the single-rate column is not the
    // segments-only rate applied to a larger subtotal.
    tax_rate:         discounted && applied.subtotalAfter > 0
                        ? Math.round((applied.taxAmount / applied.subtotalAfter) * 10000) / 10000
                        : effectiveRate,
    tax_amount:       applied.taxAmount,
    // Carried forward from the segments rather than recomputed: the customer already
    // approved these figures, and re-deriving them here is how two screens start
    // disagreeing about one job. With a discount, only the buckets it touched differ.
    tax_breakdown:    applied.breakdown,
    discount_amount:  discounted?.amount ?? 0,
    ...(discounted ? { discount: discounted } : {}),
    total:            applied.grandTotal,
    status:           'draft',
    source:           'work_order',
    // The work order this invoice bills (migration 146). work_orders.converted_invoice_id
    // already records the forward direction; this is the one a reader of an INVOICE
    // needs, and without it nothing can get from a bill back to the segments that
    // priced it. Tolerated by writeToleratingMigration142 until 146 is applied.
    source_work_order_id: wo.id,
    ...(woExemption ? { tax_exemption: woExemption } : {}),
    // The job description is what the customer authorised; the tech notes are
    // internal and deliberately not carried onto a document the customer reads.
    // The job description is what the customer authorised; the tech notes are
    // internal and deliberately not carried onto a document the customer reads.
    //
    // unit_label is appended when there is no vehicle_id: invoices have no free-text
    // unit field, so an invoice for a "boat trailer" would otherwise name nothing at
    // all for the customer to recognise.
    notes:            [wo.job_description, !wo.vehicle_id && wo.unit_label ? `Unit: ${wo.unit_label}` : null]
                        .filter(Boolean).join(' — ') || null,
    invoice_status:   'in_progress',
    // Everything the work order carried, including the PO the fleet will match the
    // payment against. Retyping it is how invoice and PO stop agreeing.
    po_number:        wo.po_number ?? null,
    // The odometer recorded on the work order (migration 184), frozen - never re-read
    // from the vehicle. invoices has had the column since 098; only when there is one.
    ...odometerCarry(wo as unknown as Record<string, unknown>),
    // What was DONE, carried from the segments and labelled by segment rather than
    // retyped. Customer-visible (/invoice/[token] renders job_notes) and fully
    // editable afterwards — nothing here is locked. Parent-priced work orders have
    // no segments to describe, so they keep the null they have always had.
    job_notes:        segments.length > 0 ? jobNotesFromSegments(billable) : null,
    shop_supplies:    [],
    additional_parts: [],
    additional_labor: [],
    started_at:       now,

    // ── The pricing terms, recorded on the invoice itself (migration 142) ──
    // Previously reachable only through source_quote_id, which a work-order
    // conversion does not have — so the markup read 0 and gross profit came out
    // as exactly zero on every invoice billed this way.
    parts_markup_percent: wo.parts_markup_percent ?? null,
    parts_subtotal:       wo.parts_subtotal ?? null,
    labor_subtotal:       wo.labor_subtotal ?? null,
    labor_hours:          wo.labor_hours ?? null,
    labor_rate:           wo.labor_rate ?? null,

    unit_number:    wo.unit_number ?? null,
    // 2c: the tech notes finally have somewhere to go that is NOT customer-facing.
    // They used to be dropped entirely, because `notes` and `job_notes` both print.
    internal_notes: wo.tech_notes ?? null,

    // ── Billable extras, carried at the rate that was charged ──
    // Copied, never recomputed: the customer was shown these figures.
    travel_hours:                  wo.travel_hours   ?? 0,
    travel_rate:                   wo.travel_rate    ?? null,
    travel_amount:                 wo.travel_amount  ?? 0,
    mileage_miles:                 wo.mileage_miles  ?? 0,
    mileage_rate:                  wo.mileage_rate   ?? null,
    mileage_amount:                wo.mileage_amount ?? 0,
    shop_supplies_percent_applied: wo.shop_supplies_percent_applied ?? null,
    shop_supplies_cap_applied:     wo.shop_supplies_cap_applied     ?? null,
    shop_supplies_fee:             wo.shop_supplies_fee             ?? 0,
    // The service call fee and how it was taxed, copied. Only when there is one, so an
    // invoice without one is written exactly as before (and before 180 is applied).
    ...(parentCall.fee > 0 ? serviceCallColumns(parentCall.fee, parentCall.tax) : {}),

    ...carriedTerms(sourceQuote),
  }

  // ── AN INVOICE SENT BACK TO THIS WORK ORDER (lib/invoice-work-order-hold) ──
  // The edit control on the in-progress invoice unlocked this work order for a
  // correction. That invoice is REBUILT here, in place: same id, same number, same
  // start date, every figure from the work order as now stored. A new number for the
  // same job would leave a gap the shop's books have to explain. Only an invoice the
  // customer cannot have seen qualifies - anything else gets a new invoice as before.
  const { data: heldRows } = await supabase
    .from('invoices')
    .select('*')
    .eq('user_id', user.id)
    .eq('source_work_order_id', id)
    .eq('invoice_status', 'in_progress')
    .order('created_at', { ascending: false })
    .limit(1)
  const held = (heldRows ?? []).find(r => !returnRefusal(r as Record<string, unknown>)) as Record<string, unknown> | undefined

  const row: Record<string, unknown> = held
    ? (() => {
        // What the rebuild keeps: who it is, its number and the day it started.
        const { user_id: _u, invoice_number: _n, invoice_date: _d, started_at: _s, ...refill } =
          invoiceInsert as unknown as Record<string, unknown>
        void _u; void _n; void _d; void _s
        // The insert writes the discount and the service call fee ONLY when there is
        // one. A rebuild must also take OFF one the work order no longer carries, or the
        // old invoice's would survive beside a total that excludes it. Cleared only where
        // the invoice holds one, so a database without 165 / 180 is never asked to.
        if (!discounted && held.discount != null) refill.discount = null
        // Same for the tax exemption (198): lifted on the work order, lifted here.
        if (!woExemption && held.tax_exemption != null) refill.tax_exemption = null
        if (parentCall.fee <= 0 && Number(held.service_call_fee ?? 0) > 0) {
          Object.assign(refill, serviceCallColumns(0, parentCall.tax))
        }
        return refill
      })()
    : invoiceInsert as unknown as Record<string, unknown>

  const { data: invoice, error: insertErr } = await writeToleratingMigration142<
    Record<string, unknown>,
    Record<string, unknown>
  >(
    row,
    r0 => writeToleratingServiceCall(r0, r => held
      ? supabase.from('invoices').update(r).eq('id', String(held.id)).eq('user_id', user.id).select(INVOICE_SELECT).single()
      : supabase.from('invoices').insert(r).select(INVOICE_SELECT).single()),
  )

  if (insertErr && isMissing165Column(insertErr)) {
    return NextResponse.json({ error: MIGRATION_165_MESSAGE }, { status: 409 })
  }
  if (insertErr && isMissing198Column(insertErr)) {
    return NextResponse.json({ error: MIGRATION_198_MESSAGE }, { status: 409 })
  }
  if (insertErr || !invoice) {
    console.error('[POST /api/work-orders/[id]/convert] insert invoice', insertErr)
    const msg = (insertErr as { message?: string } | null)?.message
    return NextResponse.json({ error: msg ?? 'Failed to create invoice' }, { status: 500 })
  }

  // Lock the work order to the invoice. Done after the insert so a failure here
  // cannot lose the invoice; an unlocked work order can be retried, and the
  // already-invoiced guard above is what stops a duplicate.
  const { error: lockErr } = await supabase
    .from('work_orders')
    .update({ converted_invoice_id: invoice.id, converted_at: now })
    .eq('id', id)
    .eq('user_id', user.id)

  if (lockErr) console.error('[work-orders/convert] lock failed', lockErr)

  // Payments taken on the work order MOVE to the invoice - re-pointed, never copied, so
  // the money counts once (lib/payments-server). A rebuilt invoice keeps its id, so
  // payments already on it stay where they are.
  await repointToInvoice(supabase, user.id, 'ld', id, String(invoice.id))

  return NextResponse.json(
    { invoice, invoice_id: invoice.id, ...(held ? { rebuilt: true } : {}) },
    { status: held ? 200 : 201 },
  )
}
