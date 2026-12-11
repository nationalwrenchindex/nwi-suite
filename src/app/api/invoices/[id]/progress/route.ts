import { NextResponse, type NextRequest } from 'next/server'
import { isMissingTaxBreakdownColumn } from '@/lib/tax'
import { missingMigration142Column, withoutMigration142Columns } from '@/lib/migration-142'
import { createClient } from '@/lib/supabase/server'
import { heldMessage, readWorkOrderHold } from '@/lib/invoice-work-order-hold'
import { discountForWrite, isMissing165Column, MIGRATION_165_MESSAGE } from '@/lib/document-discount'
import { isMissingServiceCallColumn, serviceCallFee, serviceCallFromBody, withoutServiceCall, MIGRATION_180_MESSAGE } from '@/lib/service-call'
import { odometerFromBody } from '@/lib/odometer'

const INVOICE_SELECT = `
  *,
  customer:customers(id, first_name, last_name, phone, email),
  vehicle:vehicles(id, year, make, model, vin),
  source_quote:quotes!invoices_source_quote_id_fkey(id, quote_number, line_items, labor_hours, labor_rate, parts_subtotal, parts_markup_percent, labor_subtotal, tax_percent, tax_amount, grand_total)
`

// ─── PATCH /api/invoices/[id]/progress ───────────────────────────────────────
// Saves in-progress job details: notes, shop supplies, additional parts/labor,
// and the recalculated running totals.
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { id } = await params

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  // Verify the invoice exists, belongs to this user, and is in_progress
  const { data: existing } = await supabase
    .from('invoices')
    .select('id, invoice_status')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (!existing) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
  }

  if (existing.invoice_status !== 'in_progress') {
    return NextResponse.json(
      { error: 'Can only edit invoices that are In Progress' },
      { status: 400 }
    )
  }

  // HELD (lib/invoice-work-order-hold): its work order is out for editing and is about
  // to replace these figures, so an edit here would be overwritten without a word.
  {
    const { data: srcRow } = await supabase.from('invoices').select('source_work_order_id').eq('id', id).eq('user_id', user.id).single()
    const hold = await readWorkOrderHold(supabase, user.id, { id, source_work_order_id: srcRow?.source_work_order_id })
    if (hold?.held) return NextResponse.json({ error: heldMessage(hold) }, { status: 409 })
  }

  const updates: Record<string, unknown> = {}

  if (body.job_notes        !== undefined) updates.job_notes        = body.job_notes        ?? null
  if (body.po_number        !== undefined) updates.po_number        = (body.po_number as string | null)?.trim() || null
  if (body.shop_supplies    !== undefined) updates.shop_supplies    = body.shop_supplies    ?? []
  if (body.additional_parts !== undefined) updates.additional_parts = body.additional_parts ?? []
  if (body.additional_labor !== undefined) updates.additional_labor = body.additional_labor ?? []
  if (body.service_lines    !== undefined) updates.service_lines    = Array.isArray(body.service_lines) ? body.service_lines : []
  if (body.adjustments      !== undefined) updates.adjustments      = Array.isArray(body.adjustments)   ? body.adjustments   : []
  if (body.subtotal         !== undefined) updates.subtotal         = Number(body.subtotal)
  if (body.tax_amount       !== undefined) updates.tax_amount       = Number(body.tax_amount)
  if (body.total            !== undefined) updates.total            = Number(body.total)
  // Written as sent, including an explicit null: a null means "the split could not be
  // established", and clearing a stale breakdown is the correct outcome then.
  if (body.tax_breakdown    !== undefined) updates.tax_breakdown    = body.tax_breakdown ?? null
  // Migration 142. Shop-only; nothing customer-facing reads it.
  if (body.internal_notes   !== undefined) updates.internal_notes   = (body.internal_notes as string | null)?.trim() || null
  // ── THE EXTRAS (migration 142) ──
  // THE BUG THIS CLOSES: the editor has always sent drive time, mileage and shop
  // supplies, and this route kept none of them - so a save stored a subtotal and total
  // that included the drive time while the invoice recorded no drive time at all, and
  // reopening it lost the hours. Written only when sent; the editor sends them only
  // when they changed. Dropped with the rest of 142 by the retry below on a database
  // without it.
  for (const k of [
    'travel_hours', 'travel_rate', 'travel_amount', 'mileage_miles', 'mileage_rate', 'mileage_amount',
    'shop_supplies_percent_applied', 'shop_supplies_cap_applied', 'shop_supplies_fee',
  ] as const) {
    if (body[k] === undefined) continue
    const v = body[k]
    if (v !== null && !Number.isFinite(Number(v))) return NextResponse.json({ error: `${k} must be a number` }, { status: 422 })
    if (v !== null && Number(v) < 0) return NextResponse.json({ error: `${k} cannot be negative` }, { status: 422 })
    updates[k] = v === null ? null : Number(v)
  }

  // The service call fee (migration 180) and how it is taxed - only when sent.
  const serviceCall = serviceCallFromBody(body)
  if (serviceCall) Object.assign(updates, serviceCall)

  // The odometer at this service: the same invoices.mileage_at_service the send dialog
  // writes (column since 098). Only when sent; unreadable is a 400; blank clears it.
  const odometer = odometerFromBody(body)
  if ('error' in odometer) return NextResponse.json({ error: odometer.error }, { status: 400 })
  Object.assign(updates, odometer.update)

  // ── THE DISCOUNT (migration 165) ──
  // An in-progress invoice takes a discount without being recreated: it is its own
  // field, not a line, so the read-only approved lines do not stand in its way.
  // Checked to add up; null clears it; discount_amount (an existing column) always
  // follows it so nothing that already reads that column can disagree.
  const disc = discountForWrite(body.discount)
  if ('error' in disc) return NextResponse.json({ error: disc.error }, { status: 422 })
  if (!disc.skip) {
    updates.discount        = disc.value
    updates.discount_amount = disc.value?.amount ?? 0
    if (disc.value && typeof updates.total === 'number' && updates.total < 0) {
      return NextResponse.json({ error: 'The total cannot be negative.' }, { status: 422 })
    }
  }

  let { data, error } = await supabase
    .from('invoices')
    .update(updates)
    .eq('id', id)
    .eq('user_id', user.id)
    .select(INVOICE_SELECT)
    .single()

  // Before 180: setting a service call fee is refused, never stored as a total with no
  // record of the fee; clearing one that cannot exist is dropped and the save retried.
  if (error && isMissingServiceCallColumn(error)) {
    if (serviceCallFee(updates) > 0) return NextResponse.json({ error: MIGRATION_180_MESSAGE }, { status: 409 })
    const stripped = withoutServiceCall(updates)
    for (const k of Object.keys(updates)) delete updates[k]
    Object.assign(updates, stripped)
    ;({ data, error } = await supabase
      .from('invoices')
      .update(updates)
      .eq('id', id)
      .eq('user_id', user.id)
      .select(INVOICE_SELECT)
      .single())
  }

  // Migration 140 is applied by hand. A tech saving progress on an invoice must not
  // lose the save because a display column is not there yet.
  if (error && isMissingTaxBreakdownColumn(error)) {
    console.error('[invoices/progress] tax_breakdown missing — run migration 140', error.message)
    delete updates.tax_breakdown
    ;({ data, error } = await supabase
      .from('invoices')
      .update(updates)
      .eq('id', id)
      .eq('user_id', user.id)
      .select(INVOICE_SELECT)
      .single())
  }

  // Same window, migration 142. A tech's internal note is worth less than the rest
  // of the save, so it is the thing that gets dropped — not the save.
  if (error && missingMigration142Column(error)) {
    console.error('[invoices/progress] internal_notes missing — run migration 142', (error as { message?: string }).message)
    ;({ data, error } = await supabase
      .from('invoices')
      .update(withoutMigration142Columns(updates))
      .eq('id', id)
      .eq('user_id', user.id)
      .select(INVOICE_SELECT)
      .single())
  }

  // Before 165: setting a discount is refused, never saved as a discounted total with
  // no record of why; clearing one that cannot exist is dropped and the save retried.
  if (error && isMissing165Column(error)) {
    if (updates.discount) return NextResponse.json({ error: MIGRATION_165_MESSAGE }, { status: 409 })
    delete updates.discount
    ;({ data, error } = await supabase
      .from('invoices')
      .update(updates)
      .eq('id', id)
      .eq('user_id', user.id)
      .select(INVOICE_SELECT)
      .single())
  }

  if (error || !data) {
    console.error('[PATCH /api/invoices/[id]/progress]', error)
    return NextResponse.json({ error: error?.message ?? 'Failed to save' }, { status: 500 })
  }

  return NextResponse.json({ invoice: data })
}
