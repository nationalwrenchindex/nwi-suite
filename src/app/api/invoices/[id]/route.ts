import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { vehicleFromSnapshot } from '@/lib/unit-removal'
import { heldMessage, readWorkOrderHold } from '@/lib/invoice-work-order-hold'
import { getCurrentFuelPrice } from '@/lib/fuel-price'
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseDiscount } from '@/lib/document-discount'

// ─── TorqueWrench: queue review request when invoice is marked paid ───────────

async function enqueueTorqueWrenchReview(
  supabase: SupabaseClient,
  userId: string,
  invoice: Record<string, unknown>,
): Promise<void> {
  try {
    const jobId      = invoice.job_id      as string | null
    const customerId = invoice.customer_id as string | null

    if (!customerId || !jobId) return

    // Load customer separately — invoices store customer_id FK, not a nested object
    const { data: customer } = await supabase
      .from('customers')
      .select('first_name, last_name, phone')
      .eq('id', customerId)
      .eq('user_id', userId)
      .single()

    const rawPhone = customer?.phone
    if (!rawPhone) return

    // Normalize phone to E.164 for consistent storage and matching
    const digits        = rawPhone.replace(/\D/g, '')
    const customerPhone = digits.startsWith('1') ? `+${digits}` : `+1${digits}`

    // Check TorqueWrench addon active on profile
    const { data: profile } = await supabase
      .from('profiles')
      .select('torquewrench_addon_active')
      .eq('id', userId)
      .single()
    if (!profile?.torquewrench_addon_active) return

    // Check settings is_enabled
    const { data: settings } = await supabase
      .from('torquewrench_settings')
      .select('is_enabled')
      .eq('user_id', userId)
      .single()
    if (!settings?.is_enabled) return

    // Dedupe: skip if a review row already exists for this job
    const { data: existing } = await supabase
      .from('torquewrench_reviews')
      .select('id')
      .eq('job_id', jobId)
      .maybeSingle()
    if (existing) return

    // Pull service_type from the linked job
    const { data: job } = await supabase
      .from('jobs')
      .select('service_type')
      .eq('id', jobId)
      .single()

    const firstName     = (customer.first_name ?? '').trim()
    const lastName      = (customer.last_name  ?? '').trim()
    const customerName  = [firstName, lastName].filter(Boolean).join(' ') || null

    await supabase.from('torquewrench_reviews').insert({
      user_id:        userId,
      job_id:         jobId,
      customer_name:  customerName,
      customer_phone: customerPhone,
      service_type:   job?.service_type ?? null,
      status:         'pending',
    })

    console.log(`[torquewrench] Queued review request for job ${jobId}`)
  } catch (err) {
    console.error('[torquewrench] enqueue error:', err instanceof Error ? err.message : String(err))
  }
}

// ─── P&L helpers ─────────────────────────────────────────────────────────────

function r2(n: number) { return Math.round(n * 100) / 100 }

interface InvoiceForBreakdown {
  total: number
  tax_amount: number
  shop_supplies: Array<{ qty: number; unit_cost: number; total: number }> | null
  additional_parts: Array<{ qty: number; unit_cost: number; total: number }> | null
  additional_labor: Array<{ subtotal: number }> | null
  source_quote: {
    parts_subtotal: number | null
    parts_markup_percent: number | null
    labor_subtotal: number | null
  } | null
  /** Migration 142: the invoice's own record of the terms it was billed under. */
  parts_markup_percent?: number | null
  parts_subtotal?:       number | null
  labor_subtotal?:       number | null
  /** Migration 142: billable extras. Revenue with no cost behind it. */
  travel_amount?:     number | null
  mileage_amount?:    number | null
  shop_supplies_fee?: number | null
  /** Migration 180: a flat service call fee. Its own revenue, never labor income. */
  service_call_fee?:  number | null
  /** Migration 165. Absent before it, null when there is none. */
  discount?:          unknown
}

function calcBreakdown(inv: InvoiceForBreakdown) {
  const sq = inv.source_quote

  // THE INVOICE'S OWN COLUMNS FIRST. This used to read only through source_quote,
  // so an invoice converted from a WORK ORDER — which has no source quote — got
  // markupPct = 0 and parts_subtotal = 0. The result was parts revenue equal to
  // parts cost and gross profit of exactly zero on every invoice billed that way.
  //
  // The quote remains the fallback for invoices written before migration 142.
  const markupPct = Number(inv.parts_markup_percent ?? sq?.parts_markup_percent ?? 0)

  // Parts
  const quotedPartsCost        = Number(inv.parts_subtotal ?? sq?.parts_subtotal ?? 0)
  const additionalParts        = Array.isArray(inv.additional_parts) ? inv.additional_parts : []
  const additionalPartsCost    = additionalParts.reduce((s, p) => s + p.unit_cost * p.qty, 0)
  const totalPartsCost         = r2(quotedPartsCost + additionalPartsCost)
  const quotedPartsRevenue     = r2(quotedPartsCost * (1 + markupPct / 100))
  const additionalPartsRevenue = additionalParts.reduce((s, p) => s + p.total, 0)
  // A discount (migration 165) is revenue not collected: what came off the parts
  // comes out of parts profit, what came off labour out of labour income. net_profit
  // already reads the post-discount total.
  const discount               = parseDiscount(inv.discount)
  const partsGrossProfit       = r2((quotedPartsRevenue + additionalPartsRevenue) - totalPartsCost - (discount?.parts_amount ?? 0))

  // Labor. Travel time is labour revenue: it is time billed at an hourly rate, and
  // leaving it out understated labour income on every mobile job.
  const additionalLabor        = Array.isArray(inv.additional_labor) ? inv.additional_labor : []
  const quotedLaborSubtotal    = Number(inv.labor_subtotal ?? sq?.labor_subtotal ?? 0)
  const travelRevenue          = Number(inv.travel_amount ?? 0)
  const laborIncome            = r2(quotedLaborSubtotal + travelRevenue + additionalLabor.reduce((s, l) => s + l.subtotal, 0) - (discount?.labor_amount ?? 0))

  // Shop supplies (no markup — cost = charged amount)
  const shopSupplies           = Array.isArray(inv.shop_supplies) ? inv.shop_supplies : []
  const shopSuppliesTotal      = r2(shopSupplies.reduce((s, ss) => s + ss.total, 0))

  // COGS
  const cogsTotal  = r2(totalPartsCost + shopSuppliesTotal)
  const taxAmount  = Number(inv.tax_amount ?? 0)
  const grandTotal = Number(inv.total ?? 0)
  const netProfit  = r2(grandTotal - cogsTotal - taxAmount)

  return {
    parts_cost:          totalPartsCost,
    labor_income:        laborIncome,
    shop_supplies_total: shopSuppliesTotal,
    parts_gross_profit:  partsGrossProfit,
    cogs_total:          cogsTotal,
    net_profit:          netProfit,
    // ── PROFIT AFTER TRAVEL (item 1c) ──
    // The two halves finally meet. Travel billed is revenue; fuel burned is cost,
    // already computed from miles_driven x average_mpg further down this route.
    // The difference is what a mobile operator has never been able to see: whether
    // driving to that job paid for itself.
    //
    // fuel_cost is only written when the invoice is marked paid AND miles were
    // entered, so this is NULL rather than 0 when either is missing — a zero would
    // read as "travel broke even" when the truth is "nobody recorded the miles".
    travel_revenue:      travelRevenue,
    mileage_revenue:     Number(inv.mileage_amount ?? 0),
    shop_supplies_fee:   Number(inv.shop_supplies_fee ?? 0),
    // Reported on its own and kept out of labor_income above: the fee is a flat charge
    // for coming out, not time billed at a rate.
    service_call_revenue: Number(inv.service_call_fee ?? 0),
  }
}

// profitAfterTravel lives in src/lib/billable-extras.ts. Next rejects any export
// from a route file that is not a handler or a route-segment config — the same
// constraint that put WORK_ORDER_SELECT in its own module.

const INVOICE_SELECT = `
  *,
  customer:customers(id, first_name, last_name, phone, email),
  vehicle:vehicles(id, year, make, model, vin),
  source_quote:quotes!invoices_source_quote_id_fkey(id, quote_number, line_items, labor_hours, labor_rate, parts_subtotal, parts_markup_percent, labor_subtotal, tax_percent, tax_amount, grand_total)
`

// ─── GET /api/invoices/[id] ───────────────────────────────────────────────────
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { id } = await params

  const { data, error } = await supabase
    .from('invoices')
    .select(INVOICE_SELECT)
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (error || !data) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
  }

  return NextResponse.json({ invoice: vehicleFromSnapshot(data) })
}

// ─── PATCH /api/invoices/[id] ────────────────────────────────────────────────
// Body: { payment_instructions: string }
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params

  let body: Record<string, unknown>
  try { body = await request.json() } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const updates: Record<string, unknown> = {}
  if ('payment_instructions' in body) updates.payment_instructions = body.payment_instructions ?? null
  if ('po_number' in body)            updates.po_number            = (body.po_number as string | null)?.trim() || null

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No valid fields to update.' }, { status: 400 })
  }

  const { data, error } = await supabase
    .from('invoices')
    .update(updates)
    .eq('id', id)
    .eq('user_id', user.id)
    .select(INVOICE_SELECT)
    .single()

  if (error || !data) {
    return NextResponse.json({ error: error?.message ?? 'Update failed.' }, { status: 500 })
  }

  return NextResponse.json({ invoice: data })
}

// ─── PUT /api/invoices/[id] ───────────────────────────────────────────────────
// Body: { status: 'paid' | 'unpaid' | 'overdue', payment_method?: string }
export async function PUT(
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

  const { status, payment_method, payment_reference, payment_notes, miles_driven } = body as {
    status?: string
    payment_method?: string
    payment_reference?: string | null
    payment_notes?: string | null
    miles_driven?: number | null
  }

  if (!status) {
    return NextResponse.json({ error: 'status is required' }, { status: 400 })
  }

  // 'unpaid' is a UI-friendly alias for 'sent' (outstanding but not past due)
  const dbStatus = status === 'unpaid' ? 'sent' : status

  const validStatuses = ['draft', 'sent', 'viewed', 'paid', 'overdue', 'cancelled']
  if (!validStatuses.includes(dbStatus)) {
    return NextResponse.json(
      { error: 'status must be one of: paid, unpaid, overdue, draft, sent, viewed, cancelled' },
      { status: 400 }
    )
  }

  const updates: Record<string, unknown> = { status: dbStatus }

  // HELD (lib/invoice-work-order-hold): never mark paid an invoice whose work order is
  // out being corrected - the payment would record against figures about to change.
  if (dbStatus === 'paid') {
    const { data: srcRow } = await supabase.from('invoices').select('source_work_order_id').eq('id', id).eq('user_id', user.id).single()
    const hold = await readWorkOrderHold(supabase, user.id, { id, source_work_order_id: srcRow?.source_work_order_id })
    if (hold?.held) return NextResponse.json({ error: heldMessage(hold) }, { status: 409 })
  }

  if (dbStatus === 'paid') {
    updates.paid_at        = new Date().toISOString()
    updates.invoice_status = 'paid'
    if (payment_method)                updates.payment_method    = payment_method
    if (payment_reference !== undefined) updates.payment_reference = payment_reference ?? null
    if (payment_notes     !== undefined) updates.payment_notes     = payment_notes     ?? null
  } else {
    // Revert paid fields when un-marking as paid
    updates.paid_at = null
    if (dbStatus !== 'sent') updates.payment_method = null
    if (dbStatus === 'cancelled') updates.invoice_status = 'void'
  }

  const { data, error } = await supabase
    .from('invoices')
    .update(updates)
    .eq('id', id)
    .eq('user_id', user.id)
    .select(INVOICE_SELECT)
    .single()

  if (error) {
    console.error('[PUT /api/invoices/[id]]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (!data) {
    return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
  }

  // ── TorqueWrench: queue review request on first paid transition ───────────
  const inv = data as Record<string, unknown>
  if (dbStatus === 'paid') {
    await enqueueTorqueWrenchReview(supabase, user.id, inv)
  }

  // ── Phase 6: Auto-Financial Breakdown ─────────────────────────────────────
  // Runs exactly once per invoice when it is first marked paid.
  // financials_posted acts as an idempotency guard.
  if (dbStatus === 'paid' && !inv.financials_posted) {
    try {
      const bd         = calcBreakdown(inv as unknown as InvoiceForBreakdown)
      const paidDate   = new Date().toISOString().slice(0, 10)
      const invNumber  = String(inv.invoice_number ?? id)

      const expenseInserts: Record<string, unknown>[] = []

      if (bd.parts_cost > 0) {
        expenseInserts.push({
          user_id:           user.id,
          expense_date:      paidDate,
          category:          'parts_cogs',
          description:       `Parts cost for ${invNumber}`,
          amount:            bd.parts_cost,
          linked_invoice_id: id,
          transaction_type:  'auto_invoice',
        })
      }

      if (bd.shop_supplies_total > 0) {
        expenseInserts.push({
          user_id:           user.id,
          expense_date:      paidDate,
          category:          'shop_supplies',
          description:       `Shop supplies for ${invNumber}`,
          amount:            bd.shop_supplies_total,
          linked_invoice_id: id,
          transaction_type:  'auto_invoice',
        })
      }

      if (expenseInserts.length > 0) {
        await supabase.from('expenses').insert(expenseInserts)
      }

      // ── Phase 7: Fuel Cost Calculation ──────────────────────────────────
      // Runs in the same transaction window as Phase 6.
      // Requires miles_driven in the request AND average_mpg set on the profile.
      let fuelCost           = 0
      let fuelPricePerGallon: number | null = null
      const milesNum         = miles_driven != null ? Number(miles_driven) : 0

      if (milesNum > 0) {
        // Warn if distance looks unusually high for a mobile tech job
        if (milesNum > 500) {
          console.warn(`[fuel] Invoice ${invNumber}: miles_driven=${milesNum} is unusually high (>500)`)
        }

        const { data: profileRow } = await supabase
          .from('profiles')
          .select('average_mpg, fuel_type')
          .eq('id', user.id)
          .single()

        const avgMpg   = profileRow?.average_mpg ? Number(profileRow.average_mpg) : null
        const fuelType = profileRow?.fuel_type ?? 'gasoline'

        if (avgMpg && avgMpg > 0) {
          try {
            fuelPricePerGallon = await getCurrentFuelPrice(fuelType)
            const gallons      = milesNum / avgMpg
            fuelCost           = Math.round(gallons * fuelPricePerGallon * 100) / 100

            expenseInserts.push({
              user_id:           user.id,
              expense_date:      paidDate,
              category:          'fuel',
              description:       `Fuel for ${invNumber} — ${milesNum} mi @ ${avgMpg} MPG`,
              amount:            fuelCost,
              linked_invoice_id: id,
              transaction_type:  'auto_fuel',
            })

            await supabase.from('expenses').insert(expenseInserts.slice(-1))
            console.log(`[fuel] Posted $${fuelCost} fuel expense for ${invNumber} (${milesNum} mi / ${avgMpg} MPG @ $${fuelPricePerGallon}/gal)`)
          } catch (fuelErr) {
            console.error('[fuel] Fuel expense failed (non-fatal):', fuelErr)
            fuelCost           = 0
            fuelPricePerGallon = null
          }
        }
      }

      const invoiceUpdate: Record<string, unknown> = {
        cogs_total:           bd.cogs_total,
        labor_income:         bd.labor_income,
        shop_supplies_total:  bd.shop_supplies_total,
        parts_gross_profit:   bd.parts_gross_profit,
        net_profit:           Math.round((bd.net_profit - fuelCost) * 100) / 100,
        financials_posted:    true,
        financials_posted_at: new Date().toISOString(),
      }

      if (milesNum > 0) {
        invoiceUpdate.miles_driven = milesNum
        invoiceUpdate.fuel_posted  = fuelCost > 0
        if (fuelPricePerGallon != null) invoiceUpdate.fuel_price_per_gallon = fuelPricePerGallon
        if (fuelCost           > 0)     invoiceUpdate.fuel_cost             = fuelCost
      }

      await supabase
        .from('invoices')
        .update(invoiceUpdate)
        .eq('id', id)
        .eq('user_id', user.id)

      // Re-fetch so response reflects posted P&L + fuel fields
      const { data: refreshed } = await supabase
        .from('invoices')
        .select(INVOICE_SELECT)
        .eq('id', id)
        .eq('user_id', user.id)
        .single()

      if (refreshed) return NextResponse.json({ invoice: refreshed })
    } catch (breakdownErr) {
      console.error('[PUT /api/invoices/[id]] breakdown error', breakdownErr)
      // Still return the paid invoice — breakdown failure should not block payment confirmation
    }
  }

  return NextResponse.json({ invoice: data })
}
