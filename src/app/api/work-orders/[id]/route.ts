// GET    /api/work-orders/[id] — one work order
// PATCH  /api/work-orders/[id] — edit fields (not status; see ./status)
// DELETE /api/work-orders/[id]
//
// Status lives in its own route because changing it can text the customer, and a
// field edit must never do that as a side effect.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { writeToleratingMigration142 } from '@/lib/migration-142'
import { serviceCallFromBody, writeToleratingServiceCall } from '@/lib/service-call'
import { odometerFromBody, odometerRefusal, writeToleratingOdometer } from '@/lib/odometer'
import { syncParentExtrasQuietly } from '@/lib/segments/parent-extras'
import { hasWorkOrders } from '@/lib/work-orders'
import { WORK_ORDER_SELECT } from '../list'
import { discountForWrite, isMissing165Column, MIGRATION_165_MESSAGE } from '@/lib/document-discount'

import { allocateForWorkOrder, partLinesFromJson } from '@/lib/inventory/ledger'
import { exemptionForWrite, isMissing198Column, MIGRATION_198_MESSAGE } from '@/lib/tax-exemption'
import { vehicleFromSnapshot } from '@/lib/unit-removal'
import { ldVehicleOnChange } from '@/lib/vehicle-detail'
import { hasPayments } from '@/lib/payments-server'

export const dynamic = 'force-dynamic'

export async function GET(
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

  const [{ data, error }, { data: photos }] = await Promise.all([
    supabase.from('work_orders').select(WORK_ORDER_SELECT).eq('id', id).eq('user_id', user.id).single(),
    supabase.from('work_order_photos').select('id, work_order_id, file_url, caption, created_at')
      .eq('work_order_id', id).eq('user_id', user.id).order('created_at', { ascending: true }),
  ])

  if (error || !data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json({ work_order: { ...vehicleFromSnapshot(data), photos: photos ?? [] } })
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!await hasWorkOrders(supabase, user.id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 403 })
  }

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  // A completed work order that has already been billed is the customer's record of
  // what they agreed to pay. Editing it after the fact would make the invoice and
  // the work order disagree with no trace of which came first.
  const { data: existing } = await supabase
    .from('work_orders')
    .select('converted_invoice_id')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (existing?.converted_invoice_id) {
    return NextResponse.json(
      { error: 'This work order has been invoiced and can no longer be edited.' },
      { status: 409 },
    )
  }

  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null
  const num = (v: unknown): number | null =>
    v === null || v === undefined || v === '' ? null : Number(v)

  const updates: Record<string, unknown> = {}
  // Switching pricing mode is allowed ONLY while the record has money on neither
  // side. Once either does, the 137 guard owns the decision and moving across is the
  // separate "convert to segments" action.
  if ('pricing_mode' in body) {
    const next = body.pricing_mode === 'single' || body.pricing_mode === 'segments'
      ? body.pricing_mode
      : null
    if (!next) {
      return NextResponse.json({ error: 'pricing_mode must be "single" or "segments".' }, { status: 400 })
    }
    const [{ data: cur }, { count: segCount }] = await Promise.all([
      supabase.from('work_orders').select('line_items').eq('id', id).eq('user_id', user.id).single(),
      supabase.from('work_order_segments').select('id', { count: 'exact', head: true })
        .eq('ld_work_order_id', id).eq('user_id', user.id),
    ])
    const hasParent = Array.isArray(cur?.line_items) && cur.line_items.length > 0
    if (hasParent || (segCount ?? 0) > 0) {
      return NextResponse.json(
        { error: 'This work order already has pricing on it, so its mode is fixed. Clear it, or start a new work order.' },
        { status: 409 },
      )
    }
    updates.pricing_mode = next
  }

  if ('customer_id'          in body) updates.customer_id          = str(body.customer_id)
  if ('vehicle_id'           in body) updates.vehicle_id           = str(body.vehicle_id)
  if ('unit_label'           in body) updates.unit_label           = str(body.unit_label)
  if ('job_description'      in body) updates.job_description      = str(body.job_description)
  if ('po_number'            in body) updates.po_number            = str(body.po_number)
  if ('tech_notes'           in body) updates.tech_notes           = str(body.tech_notes)
  if ('line_items'           in body) updates.line_items           = Array.isArray(body.line_items) ? body.line_items : []
  if ('labor_hours'          in body) updates.labor_hours          = num(body.labor_hours)
  if ('labor_rate'           in body) updates.labor_rate           = num(body.labor_rate)
  if ('parts_subtotal'       in body) updates.parts_subtotal       = num(body.parts_subtotal)
  if ('parts_markup_percent' in body) updates.parts_markup_percent = num(body.parts_markup_percent)
  if ('labor_subtotal'       in body) updates.labor_subtotal       = num(body.labor_subtotal)
  if ('tax_percent'          in body) updates.tax_percent          = num(body.tax_percent)
  if ('tax_amount'           in body) updates.tax_amount           = num(body.tax_amount)
  if ('grand_total'          in body) updates.grand_total          = num(body.grand_total)
  if ('tax_breakdown'        in body) updates.tax_breakdown        = body.tax_breakdown ?? null
  // The discount (migration 165): checked to add up; null clears it.
  if ('discount' in body) {
    const d = discountForWrite(body.discount)
    if ('error' in d) return NextResponse.json({ error: d.error }, { status: 422 })
    if (!d.skip) updates.discount = d.value
  }

  // The tax exemption (migration 198): checked, certificate required; null clears it.
  if ('tax_exemption' in body) {
    const ex = exemptionForWrite(body.tax_exemption)
    if ('error' in ex) return NextResponse.json({ error: ex.error }, { status: 422 })
    updates.tax_exemption = ex.value
  }

  // ── Migration 142 ──
  for (const k of [
    'travel_hours', 'travel_rate', 'travel_amount',
    'mileage_miles', 'mileage_rate', 'mileage_amount',
    'shop_supplies_percent_applied', 'shop_supplies_cap_applied', 'shop_supplies_fee',
  ] as const) {
    if (k in body) updates[k] = num(body[k])
  }
  if ('unit_number'    in body) updates.unit_number    = str(body.unit_number)
  if ('internal_notes' in body) updates.internal_notes = str(body.internal_notes)
  // The service call fee (migration 180): only when sent. It lives on the work order on
  // either pricing mode, like the drive time.
  const serviceCall = serviceCallFromBody(body as Record<string, unknown>)
  if (serviceCall) Object.assign(updates, serviceCall)
  // The odometer at this service (migration 184): only when sent; unreadable is a 400.
  const odometer = odometerFromBody(body)
  if ('error' in odometer) return NextResponse.json({ error: odometer.error }, { status: 400 })
  Object.assign(updates, odometer.update)

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No valid fields to update.' }, { status: 400 })
  }

  const write = (u: Record<string, unknown>) => writeToleratingMigration142<Record<string, unknown>, Record<string, unknown>>(
    u,
    row => writeToleratingServiceCall(row, r => writeToleratingOdometer(r, r2 => supabase
      .from('work_orders')
      .update(r2)
      .eq('id', id)
      .eq('user_id', user.id)
      .select(WORK_ORDER_SELECT)
      .single())),
  )
  // A changed vehicle re-takes the snapshot (migration 202, lib/vehicle-detail).
  if ('vehicle_id' in updates) Object.assign(updates, await ldVehicleOnChange(supabase, 'work_orders', id, updates.vehicle_id))

  let { data, error } = await write(updates)

  // Before 184: a reading is refused with the migration named, never dropped silently.
  const refused = odometerRefusal(error)
  if (refused) return NextResponse.json({ error: refused }, { status: 409 })

  // Before 165: clearing a discount that cannot exist is dropped and retried; setting
  // one is refused, never stored as a discounted total with no record of why.
  if (error && isMissing165Column(error)) {
    if (updates.discount) return NextResponse.json({ error: MIGRATION_165_MESSAGE }, { status: 409 })
    delete updates.discount
    ;({ data, error } = await write(updates))
  }

  // Before 198: clearing an exemption that cannot exist is dropped and retried; setting
  // one is refused, never stored as an untaxed total with no record of why.
  if (error && isMissing198Column(error)) {
    if (updates.tax_exemption) return NextResponse.json({ error: MIGRATION_198_MESSAGE }, { status: 409 })
    delete updates.tax_exemption
    ;({ data, error } = await write(updates))
  }

  if (error || !data) {
    console.error('[PATCH /api/work-orders/[id]]', error)
    const msg = (error as { message?: string } | null)?.message
    return NextResponse.json({ error: msg ?? 'Failed to save' }, { status: 500 })
  }
  // Recompute the three extras SERVER-SIDE from this shop's own settings and store
  // them on the work order. This is what makes a LINE-ITEM priced job get a shop
  // supplies fee at all: the client form races the profile fetch and loses, which is
  // why WO-2026-0018 stored 0.00 at a NULL percent while a segment-priced job on the
  // same account stored 0.77 at 20%. Never allowed to fail this request.
  await syncParentExtrasQuietly(supabase, 'ld', id, user.id)

  // ------------------------------------------------------------ ALLOCATE
  //
  // A part on an OPEN work order is ALLOCATED, never deducted. on_hand does not move
  // until the invoice finalizes; available = on_hand - allocated, so the counter can
  // show the part as committed to a job without pretending it has left the shelf.
  //
  // Called on every save, and it SETS the allocation rather than adding to it: a part
  // taken off the job stops being allocated. Best-effort and never able to fail the
  // save - a work order that will not save because of a stock problem is the wrong
  // trade, same reasoning as syncParentExtrasQuietly above.
  if ('line_items' in body) {
    try {
      await allocateForWorkOrder({
        userId:      user.id,
        kind:        'ld',
        workOrderId: id,
        lines:       partLinesFromJson((data as Record<string, unknown>).line_items),
      })
    } catch (err: unknown) {
      console.error('[PATCH /api/work-orders/[id]] allocation failed, work order still saved:',
        err instanceof Error ? err.message : String(err))
    }
  }

  return NextResponse.json({ work_order: data })
}

export async function DELETE(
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

  const { data: existing } = await supabase
    .from('work_orders')
    .select('converted_invoice_id')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (existing?.converted_invoice_id) {
    return NextResponse.json(
      { error: 'This work order has been invoiced and cannot be deleted.' },
      { status: 409 },
    )
  }
  // Money received against it (203) is history: deleting the work order would orphan it.
  if (await hasPayments(supabase, user.id, 'work_order', 'ld', id)) {
    return NextResponse.json(
      { error: 'This work order has payments recorded against it, so it cannot be deleted. Reverse the payments first if they were made in error.' },
      { status: 409 },
    )
  }

  // A work order sent back from its in-progress invoice (lib/invoice-work-order-hold)
  // is unlocked, but its invoice is still waiting on it. Deleting it would strand that
  // invoice with nothing to rebuild it from.
  const { data: waiting } = await supabase
    .from('invoices')
    .select('invoice_number')
    .eq('user_id', user.id)
    .eq('source_work_order_id', id)
    .eq('invoice_status', 'in_progress')
    .limit(1)
  if (waiting?.length) {
    return NextResponse.json(
      { error: `Invoice ${waiting[0].invoice_number} is waiting on this work order, so it cannot be deleted. Press Create Invoice to bring the invoice up to date.` },
      { status: 409 },
    )
  }

  const { error } = await supabase.from('work_orders').delete().eq('id', id).eq('user_id', user.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
