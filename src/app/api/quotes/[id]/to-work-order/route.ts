// POST /api/quotes/[id]/to-work-order — open a work order from an approved quote.
//
// Server-side on purpose: the money comes off the quote row, not off the request,
// so a client cannot open a work order for a total the customer never approved.
//
// The quote is NOT marked 'converted' here. That status means "billed", and it is
// what api/quotes/[id]/convert sets when an invoice is created. A quote that became
// a work order is still awaiting billing, and the invoice will come from the work
// order once the job is done — flipping it now would lose that distinction and make
// the quote look paid.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { hasWorkOrders } from '@/lib/work-orders'
import { insertWithWorkOrderNumber } from '@/lib/work-order-number'
import { WORK_ORDER_SELECT } from '@/app/api/work-orders/list'
import { parseDiscount } from '@/lib/document-discount'
import { serviceCallColumns, serviceCallOf, writeToleratingServiceCall } from '@/lib/service-call'
import { odometerCarry, odometerRefusal, writeToleratingOdometer } from '@/lib/odometer'
import { parseExemption } from '@/lib/tax-exemption'
import { ldVehicleCarryFor } from '@/lib/vehicle-detail'

export const dynamic = 'force-dynamic'

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Same gate as everything else under the feature. Without this, the button being
  // hidden would be the only thing stopping a disabled business from using it.
  if (!await hasWorkOrders(supabase, user.id)) {
    return NextResponse.json({ error: 'Not found' }, { status: 403 })
  }

  const { data: quote, error: fetchErr } = await supabase
    .from('quotes')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (fetchErr || !quote) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // Deliberately NOT approved-only. The quote list offers this on approved quotes,
  // but QuickWrench offers it on a result the tech just built, which is still a
  // draft — they are standing at the truck about to start. What must be blocked is
  // a quote the customer turned down, and one already billed.
  if (quote.status === 'declined' || quote.status === 'converted') {
    return NextResponse.json(
      { error: `A ${quote.status} quote cannot become a work order.` },
      { status: 400 },
    )
  }

  // One work order per quote. Without this a double-click opens two, each of which
  // can be invoiced separately — the customer gets billed twice for one job.
  const { data: already } = await supabase
    .from('work_orders')
    .select('id')
    .eq('user_id', user.id)
    .eq('source_quote_id', id)
    .maybeSingle()

  if (already) {
    return NextResponse.json(
      { error: 'A work order already exists for this quote.', work_order_id: already.id },
      { status: 409 },
    )
  }

  // The highest existing number plus one, retried on a collision (lib/work-order-number).
  // The service call fee the customer agreed to (migration 180), copied with how it was
  // taxed. Only when there is one; a quote without one converts exactly as before.
  const call = serviceCallOf(quote as Record<string, unknown>)
  const vehicleCarry = await ldVehicleCarryFor(supabase, quote as Record<string, unknown>)
  const { data: wo, error: insertErr } = await insertWithWorkOrderNumber(supabase, 'work_orders', user.id, work_order_number =>
    writeToleratingServiceCall<Record<string, unknown>, Record<string, unknown>>({
      user_id:              user.id,
      work_order_number,
      status:               'open',
      customer_id:          quote.customer_id ?? null,
      vehicle_id:           quote.vehicle_id  ?? null,
      // The vehicle as it was (migration 202, lib/vehicle-detail): the source's recorded
      // engine, trim and the rest, the vehicle filling only what it left empty.
      ...vehicleCarry,
      // The quote's notes are what the customer agreed to, so they become the job
      // description rather than the internal tech notes.
      job_description:      quote.notes ?? null,
      po_number:            quote.po_number ?? null,
      line_items:           quote.line_items ?? [],
      labor_hours:          quote.labor_hours,
      labor_rate:           quote.labor_rate,
      parts_subtotal:       quote.parts_subtotal,
      parts_markup_percent: quote.parts_markup_percent,
      labor_subtotal:       quote.labor_subtotal,
      tax_percent:          quote.tax_percent,
      tax_amount:           quote.tax_amount,
      grand_total:          quote.grand_total,
      // WHAT THE TOTAL WAS MADE OF, carried with it. grand_total above already
      // included the quote's travel, mileage, supplies and tax split, and the work
      // order received none of them - so it re-taxed under today's settings and showed
      // a total its own columns did not explain. Copied, never recomputed.
      tax_breakdown:                 quote.tax_breakdown ?? null,
      travel_hours:                  quote.travel_hours   ?? 0,
      travel_rate:                   quote.travel_rate    ?? null,
      travel_amount:                 quote.travel_amount  ?? 0,
      mileage_miles:                 quote.mileage_miles  ?? 0,
      mileage_rate:                  quote.mileage_rate   ?? null,
      mileage_amount:                quote.mileage_amount ?? 0,
      shop_supplies_percent_applied: quote.shop_supplies_percent_applied ?? null,
      shop_supplies_cap_applied:     quote.shop_supplies_cap_applied     ?? null,
      shop_supplies_fee:             quote.shop_supplies_fee             ?? 0,
      // The discount the customer agreed to (migration 165), only when there is one.
      ...(parseDiscount(quote.discount) ? { discount: parseDiscount(quote.discount) } : {}),
      ...(call.fee > 0 ? serviceCallColumns(call.fee, call.tax) : {}),
      // The odometer taken at the quote (migration 184), frozen - never re-read from
      // the vehicle. Only when there is one, so a quote without one converts as before.
      ...odometerCarry(quote as Record<string, unknown>),
      // The tax exemption the quote was priced under (migration 198), with its
      // certificate. Only when there is one, so a quote without converts as before.
      ...(parseExemption(quote.tax_exemption) ? { tax_exemption: parseExemption(quote.tax_exemption) } : {}),
      source:               'quote',
      source_quote_id:      quote.id,
    }, row => writeToleratingOdometer(row, r => supabase.from('work_orders').insert(r).select(WORK_ORDER_SELECT).single())))

  const refused = odometerRefusal(insertErr)
  if (refused) return NextResponse.json({ error: refused }, { status: 409 })
  if (insertErr || !wo) {
    console.error('[POST /api/quotes/[id]/to-work-order]', insertErr)
    return NextResponse.json({ error: (insertErr as { message?: string } | null)?.message ?? 'Failed to create work order' }, { status: 500 })
  }

  return NextResponse.json({ work_order: wo, work_order_id: wo.id }, { status: 201 })
}
