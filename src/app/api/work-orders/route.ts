// GET  /api/work-orders?status=&limit=&offset=  — one page of the list
// POST /api/work-orders                         — create (blank or from a source)
//
// Gated by profiles.work_orders_enabled. A business without the flag gets 403 from
// both verbs, not an empty list: an empty list would imply the feature exists here.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { writeToleratingMigration142 } from '@/lib/migration-142'
import { serviceCallFromBody, writeToleratingServiceCall } from '@/lib/service-call'
import { odometerFromBody, odometerRefusal, writeToleratingOdometer } from '@/lib/odometer'
import { syncParentExtrasQuietly } from '@/lib/segments/parent-extras'
import { hasWorkOrders } from '@/lib/work-orders'
import { exemptionForWrite, isMissing198Column, MIGRATION_198_MESSAGE } from '@/lib/tax-exemption'
import { insertWithWorkOrderNumber } from '@/lib/work-order-number'
import { WORK_ORDER_STATUSES, type WorkOrderStatus } from '@/types/work-orders'
import { WORK_ORDER_SELECT, WORK_ORDER_PAGE_SIZE } from './list'
import { discountForWrite, isMissing165Column, MIGRATION_165_MESSAGE } from '@/lib/document-discount'
import { vehicleFromSnapshot } from '@/lib/unit-removal'
import { ldVehicleCarryFor } from '@/lib/vehicle-detail'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (!await hasWorkOrders(supabase, user.id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 403 })
  }

  const sp     = request.nextUrl.searchParams
  const status = sp.get('status')
  const limit  = Math.min(Number(sp.get('limit') ?? WORK_ORDER_PAGE_SIZE), 100)
  const offset = Number(sp.get('offset') ?? 0)

  let rows  = supabase.from('work_orders').select(WORK_ORDER_SELECT).eq('user_id', user.id)
  let count = supabase.from('work_orders').select('id', { count: 'exact', head: true }).eq('user_id', user.id)

  if (status && WORK_ORDER_STATUSES.includes(status as WorkOrderStatus)) {
    rows  = rows.eq('status', status)
    count = count.eq('status', status)
  }

  const [{ data, error }, { count: total }] = await Promise.all([
    rows
      // created_at is not unique, so offset paging over it alone repeats and drops
      // rows between pages. id breaks every tie.
      .order('created_at', { ascending: false })
      .order('id',         { ascending: false })
      .range(offset, offset + limit - 1),
    count,
  ])

  if (error) {
    console.error('[GET /api/work-orders]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  // A deleted vehicle still prints from the work order's own snapshot (lib/unit-removal).
  return NextResponse.json({ work_orders: (data ?? []).map(vehicleFromSnapshot), count: total ?? 0 })
}

export async function POST(request: NextRequest) {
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

  // WO-YYYY-NNNN: the highest existing number plus one, allocated at insert time
  // below (lib/work-order-number - a count collided once the account had a gap).

  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null
  const num = (v: unknown): number | null =>
    v === null || v === undefined || v === '' ? null : Number(v)

  const insert = {
    user_id:              user.id,
    status:               'open' as const,
    // The tech's explicit choice, not an inference. 'segments' sends no money keys
    // at all, so every money column below resolves to NULL — not zero, which would
    // read as a job priced at nothing rather than one priced in its segments.
    pricing_mode:         body.pricing_mode === 'single' || body.pricing_mode === 'segments'
                            ? body.pricing_mode
                            : null,
    customer_id:          str(body.customer_id),
    vehicle_id:           str(body.vehicle_id),
    unit_label:           str(body.unit_label),
    job_description:      str(body.job_description),
    po_number:            str(body.po_number),
    line_items:           Array.isArray(body.line_items) ? body.line_items : [],
    labor_hours:          num(body.labor_hours),
    labor_rate:           num(body.labor_rate),
    parts_subtotal:       num(body.parts_subtotal),
    parts_markup_percent: num(body.parts_markup_percent),
    labor_subtotal:       num(body.labor_subtotal),
    tax_percent:          num(body.tax_percent),
    tax_amount:           num(body.tax_amount),
    grand_total:          num(body.grand_total),
    tech_notes:           str(body.tech_notes),
    source:               str(body.source) ?? 'manual',
    source_quote_id:      str(body.source_quote_id),
    // ── Migration 142 ──
    // The extras carry their rate in force, not just the input, so reopening the
    // record cannot re-price it from today's Settings.
    travel_hours:                  num(body.travel_hours),
    travel_rate:                   num(body.travel_rate),
    travel_amount:                 num(body.travel_amount),
    mileage_miles:                 num(body.mileage_miles),
    mileage_rate:                  num(body.mileage_rate),
    mileage_amount:                num(body.mileage_amount),
    shop_supplies_percent_applied: num(body.shop_supplies_percent_applied),
    shop_supplies_cap_applied:     num(body.shop_supplies_cap_applied),
    shop_supplies_fee:             num(body.shop_supplies_fee),
    unit_number:                   str(body.unit_number),
    internal_notes:                str(body.internal_notes),
  }

  // The discount (migration 165), checked to add up. Written only when there is one,
  // and before 165 a work order WITH one is refused rather than saved without it.
  const discount = discountForWrite(body.discount)
  if ('error' in discount) return NextResponse.json({ error: discount.error }, { status: 422 })
  if (!discount.skip && discount.value) (insert as Record<string, unknown>).discount = discount.value
  // The tax exemption (migration 198), certificate required. Written only when there is
  // one, and before 198 a work order WITH one is refused rather than saved taxed.
  const exemptionIn = exemptionForWrite(body.tax_exemption)
  if ('error' in exemptionIn) return NextResponse.json({ error: exemptionIn.error }, { status: 422 })
  if (exemptionIn.value) (insert as Record<string, unknown>).tax_exemption = exemptionIn.value
  // The service call fee (migration 180), only when sent. Before 180 a fee is refused
  // by writeToleratingServiceCall below; none is written without the columns.
  const serviceCall = serviceCallFromBody(body as Record<string, unknown>)
  if (serviceCall) Object.assign(insert as Record<string, unknown>, serviceCall)
  // The odometer at this service (migration 184), parsed; unreadable is a 400. Written
  // only when there is a reading, so a work order without one saves without 184.
  const odometer = odometerFromBody(body)
  if ('error' in odometer) return NextResponse.json({ error: odometer.error }, { status: 400 })
  if (odometer.update.mileage_at_service != null) {
    (insert as Record<string, unknown>).mileage_at_service = odometer.update.mileage_at_service
  }
  // The vehicle as it is today (migration 202, lib/vehicle-detail), frozen on the work order.
  Object.assign(insert, await ldVehicleCarryFor(supabase, insert as Record<string, unknown>))

  const { data, error } = await insertWithWorkOrderNumber(supabase, 'work_orders', user.id, work_order_number =>
    writeToleratingMigration142<Record<string, unknown>, Record<string, unknown>>(
      { ...(insert as unknown as Record<string, unknown>), work_order_number },
      row => writeToleratingServiceCall(row, r => writeToleratingOdometer(r, r2 => supabase.from('work_orders').insert(r2).select(WORK_ORDER_SELECT).single())),
    ))

  const refused = odometerRefusal(error)
  if (refused) return NextResponse.json({ error: refused }, { status: 409 })
  if (error && isMissing165Column(error)) {
    return NextResponse.json({ error: MIGRATION_165_MESSAGE }, { status: 409 })
  }
  if (error && isMissing198Column(error)) {
    return NextResponse.json({ error: MIGRATION_198_MESSAGE }, { status: 409 })
  }
  if (error || !data) {
    console.error('[POST /api/work-orders]', error)
    const msg = (error as { message?: string } | null)?.message
    return NextResponse.json({ error: msg ?? 'Failed to create work order' }, { status: 500 })
  }

  // Recompute the three extras SERVER-SIDE from this shop's own settings and store
  // them on the work order. This is what makes a LINE-ITEM priced job get a shop
  // supplies fee at all: the client form races the profile fetch and loses, which is
  // why WO-2026-0018 stored 0.00 at a NULL percent while a segment-priced job on the
  // same account stored 0.77 at 20%. Never allowed to fail this request.
  //
  // A new work order is priced on the shop's settings; one made from a quote carries
  // the quote's recorded extras and nothing more (absent stays absent). Every later
  // save bills only what the work order recorded.
  if (data?.id) {
    await syncParentExtrasQuietly(supabase, 'ld', String(data.id), user.id, {
      newDocument: !insert.source_quote_id,
    })
  }

  return NextResponse.json({ work_order: data }, { status: 201 })
}
