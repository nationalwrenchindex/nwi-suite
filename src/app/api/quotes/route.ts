// GET  /api/quotes  — list quotes for the authenticated user
// POST /api/quotes  — create a new draft quote (e.g. from a job)

import { NextResponse, type NextRequest } from 'next/server'
import { isMissingTaxBreakdownColumn, withoutTaxBreakdown } from '@/lib/tax'
import { discountForWrite, isMissing165Column, MIGRATION_165_MESSAGE } from '@/lib/document-discount'
import { exemptionForWrite, isMissing198Column, MIGRATION_198_MESSAGE } from '@/lib/tax-exemption'
import { createClient } from '@/lib/supabase/server'
import { isMissingServiceCallColumn, serviceCallFee, serviceCallFromBody, MIGRATION_180_MESSAGE } from '@/lib/service-call'
import { odometerFromBody, withoutMissingOdometer } from '@/lib/odometer'
import type { SupabaseClient } from '@supabase/supabase-js'
import { vehicleFromSnapshot } from '@/lib/unit-removal'
import { ldVehicleCarryFor } from '@/lib/vehicle-detail'

async function genQuoteNumber(supabase: SupabaseClient, userId: string): Promise<string> {
  const year   = new Date().getFullYear()
  const prefix = `QT-${year}-`
  const { data } = await supabase
    .from('quotes')
    .select('quote_number')
    .eq('user_id', userId)
    .like('quote_number', `${prefix}%`)
    .order('quote_number', { ascending: false })
    .limit(1)
  let seq = 1
  if (data && data.length > 0) {
    const parts  = (data[0].quote_number as string).split('-')
    const parsed = parseInt(parts[parts.length - 1], 10)
    if (!isNaN(parsed)) seq = parsed + 1
  }
  return `${prefix}${String(seq).padStart(4, '0')}`
}

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { searchParams } = new URL(req.url)
  const status     = searchParams.get('status') ?? ''
  const dateRange  = searchParams.get('date_range') ?? ''
  const customerId = searchParams.get('customer_id') ?? ''
  const limitParam = Number(searchParams.get('limit') ?? 0)

  let query = supabase
    .from('quotes')
    .select(`
      *,
      customer:customers(id, first_name, last_name, phone, email),
      vehicle:vehicles(id, year, make, model, vin)
    `)
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })

  if (status) {
    query = query.eq('status', status)
  }

  if (customerId) {
    query = query.eq('customer_id', customerId)
  }

  if (limitParam > 0) {
    query = query.limit(Math.min(limitParam, 50))
  }

  if (dateRange && dateRange !== 'all') {
    const days =
      dateRange === '7d'  ? 7  :
      dateRange === '30d' ? 30 :
      dateRange === '90d' ? 90 : null
    if (days) {
      const since = new Date()
      since.setDate(since.getDate() - days)
      query = query.gte('created_at', since.toISOString())
    }
  }

  const { data: quotes, error } = await query

  if (error) {
    console.error('[quotes] list failed:', error)
    return NextResponse.json({ error: 'Failed to load quotes.' }, { status: 500 })
  }

  // A deleted vehicle still prints from the quote's own snapshot (lib/unit-removal).
  return NextResponse.json({ quotes: (quotes ?? []).map(vehicleFromSnapshot) })
}

// ─── POST /api/quotes ─────────────────────────────────────────────────────────
// Creates a new draft quote, optionally linked to a job.
// For detailers with a job_id, pre-populates labor_rate from saved service catalog pricing.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: Record<string, unknown>
  try { body = await req.json() }
  catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }

  const { job_id, customer_id, vehicle_id, notes } = body

  // Before this, POST accepted exactly these four fields and hard-coded
  // line_items: [] — it could only ever mint an empty shell for the editor to fill.
  // That was fine when the only caller was "Generate Quote" on a scheduled job, and
  // useless for a from-scratch quote, which knows its lines and its money up front.
  //
  // Money is taken as sent rather than recomputed here. The editor and this route
  // would otherwise be two implementations of one sum, which is exactly the failure
  // components/shared/line-items exists to prevent. grand_total is sanity-checked
  // because a negative total is never a rounding artefact.
  const num = (v: unknown): number | null => {
    if (v === null || v === undefined) return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const money: Record<string, unknown> = {}
  for (const key of [
    'labor_hours', 'labor_rate', 'parts_subtotal', 'parts_markup_percent',
    'labor_subtotal', 'tax_percent', 'tax_amount', 'grand_total',
    // THE EXTRAS (migration 142, applied). NewQuoteForm always sent them and this
    // route dropped them, so a quote with travel stored a grand_total that included
    // travel its own travel columns did not record.
    'travel_hours', 'travel_rate', 'travel_amount', 'mileage_miles', 'mileage_rate', 'mileage_amount',
    'shop_supplies_percent_applied', 'shop_supplies_cap_applied', 'shop_supplies_fee',
  ] as const) {
    const n = num(body[key])
    if (n !== null) money[key] = n
  }
  // The service call fee (migration 180) and how it is taxed - only when sent.
  const serviceCall = serviceCallFromBody(body as Record<string, unknown>)
  if (typeof money.grand_total === 'number' && money.grand_total < 0) {
    return NextResponse.json({ error: 'Grand total cannot be negative.' }, { status: 422 })
  }
  // The discount (migration 165), checked to add up. Written only when there is one.
  const discount = discountForWrite(body.discount)
  if ('error' in discount) return NextResponse.json({ error: discount.error }, { status: 422 })
  // The tax exemption (migration 198), certificate required. Written only when there is one.
  const exemptionIn = exemptionForWrite(body.tax_exemption)
  if ('error' in exemptionIn) return NextResponse.json({ error: exemptionIn.error }, { status: 422 })

  // The odometer at this service (migration 184), parsed; unreadable is a 400. Written
  // only when there is a reading, so a quote without one saves on a database without 184.
  const odometer = odometerFromBody(body)
  if ('error' in odometer) return NextResponse.json({ error: odometer.error }, { status: 400 })

  const lineItems = Array.isArray(body.line_items) ? body.line_items : null

  // What was taxed, so the customer copy can say "Labor — not taxable" and a
  // converted invoice inherits the split instead of losing it.
  const taxBreakdown = body.tax_breakdown && typeof body.tax_breakdown === 'object'
    ? body.tax_breakdown
    : null

  // Check business type; detailers get service catalog pre-population
  const { data: profile } = await supabase
    .from('profiles')
    .select('business_type')
    .eq('id', user.id)
    .single()
  const isDetailer = profile?.business_type === 'detailer'

  let prePopLaborRate: number | null = null
  let prePopLaborHours: number | null = null
  let prePopMarkupPct: number | null = null
  let prePopServiceLines: Array<{ service_name: string; vehicle_category: string | null; price_cents: number }> = []

  if (isDetailer) {
    prePopLaborRate  = 0
    prePopLaborHours = 0
    prePopMarkupPct  = 0

    if (job_id) {
      const { data: jobRow } = await supabase
        .from('jobs')
        .select('services, service_type, vehicle_category')
        .eq('id', String(job_id))
        .eq('user_id', user.id)
        .single()

      if (jobRow) {
        const services: string[] = Array.isArray(jobRow.services) && jobRow.services.length > 0
          ? jobRow.services
          : (jobRow.service_type ? [jobRow.service_type] : [])
        const vehicleCategory: string | null = jobRow.vehicle_category ?? null

        if (services.length > 0 && vehicleCategory) {
          const { data: pricingRows } = await supabase
            .from('detailer_service_pricing')
            .select('service_name, base_price')
            .eq('profile_id', user.id)
            .in('service_name', services)
            .eq('vehicle_category', vehicleCategory)
            .eq('is_offered', true)

          if (pricingRows && pricingRows.length > 0) {
            prePopServiceLines = pricingRows.map(p => ({
              service_name:     p.service_name as string,
              vehicle_category: vehicleCategory,
              price_cents:      Math.round((Number(p.base_price) || 0) * 100),
            }))
          }
        }
      }
    }
  }

  const quoteNumber = await genQuoteNumber(supabase, user.id)

  const insertData: Record<string, unknown> = {
    user_id:      user.id,
    quote_number: quoteNumber,
    status:       'draft',
    // NO LONGER HARD-CODED TO 'job'. A quote typed from nothing is not from a job,
    // and labelling it that way made the one honest thing on the row a lie. Free text
    // with no CHECK constraint, and the existing values are quickwrench and job.
    source:       job_id ? 'job' : 'manual',
    job_id:       job_id      ? String(job_id)      : null,
    customer_id:  customer_id ? String(customer_id) : null,
    vehicle_id:   vehicle_id  ? String(vehicle_id)  : null,
    notes:        notes       ? String(notes)        : null,
    line_items:   lineItems ?? [],
    ...money,
    ...(serviceCall ?? {}),
  }
  if (taxBreakdown) insertData.tax_breakdown = taxBreakdown
  // The vehicle as it is today (migration 202, lib/vehicle-detail), frozen on the quote.
  Object.assign(insertData, await ldVehicleCarryFor(supabase, insertData))
  if (!discount.skip && discount.value) insertData.discount = discount.value
  if (exemptionIn.value) insertData.tax_exemption = exemptionIn.value
  if (body.po_number) insertData.po_number = String(body.po_number)
  if (odometer.update.mileage_at_service != null) insertData.mileage_at_service = odometer.update.mileage_at_service

  if (prePopLaborRate  !== null) insertData.labor_rate           = prePopLaborRate
  if (prePopLaborHours !== null) insertData.labor_hours          = prePopLaborHours
  if (prePopMarkupPct  !== null) insertData.parts_markup_percent = prePopMarkupPct
  if (isDetailer) {
    insertData.service_lines = prePopServiceLines
    insertData.adjustments   = []
  }

  let { data: quote, error } = await supabase
    .from('quotes')
    .insert(insertData)
    .select('*')
    .single()

  // Before 180: a quote WITH a service call fee is refused rather than saved with a
  // total that holds a fee it does not record; one without is retried without the columns.
  if (error && isMissingServiceCallColumn(error)) {
    if (serviceCallFee(insertData) > 0) return NextResponse.json({ error: MIGRATION_180_MESSAGE }, { status: 409 })
    delete insertData.service_call_fee; delete insertData.service_call_tax
    ;({ data: quote, error } = await supabase
      .from('quotes')
      .insert(insertData)
      .select('*')
      .single())
  }

  // tax_breakdown is a display column; the quote is complete without it. Retry rather
  // than lose a quote a tech just typed if 140 has not reached this database.
  if (error && isMissingTaxBreakdownColumn(error)) {
    console.error('[POST /api/quotes] tax_breakdown missing — run migration 140', error.message)
    ;({ data: quote, error } = await supabase
      .from('quotes')
      .insert(withoutTaxBreakdown(insertData))
      .select('*')
      .single())
  }

  // A discounted total with no record of the discount would print as a mystery
  // shortfall, so before 165 a quote WITH a discount is refused, not trimmed.
  if (error && isMissing165Column(error)) {
    return NextResponse.json({ error: MIGRATION_165_MESSAGE }, { status: 409 })
  }
  // Before 198 a quote WITH an exemption is refused, never saved untaxed without why.
  if (error && isMissing198Column(error)) {
    return NextResponse.json({ error: MIGRATION_198_MESSAGE }, { status: 409 })
  }

  // Before 184: a quote WITH a reading is refused, naming the migration, rather than
  // saved without the reading the tech typed. Checked after the other retries so it is
  // reached whichever missing column PostgREST named first.
  if (error) {
    const r = withoutMissingOdometer(insertData, error)
    if ('error' in r) return NextResponse.json({ error: r.error }, { status: 409 })
  }

  if (error) {
    console.error('[POST /api/quotes]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ quote }, { status: 201 })
}
