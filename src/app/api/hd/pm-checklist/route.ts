import { NextResponse, type NextRequest } from 'next/server'
import { inspectionInvoiceMoney } from '@/lib/hd/inspection-invoice'
import { logHDCustomer } from '@/lib/hd/customer-logging'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { sendPmReportEmail } from '@/lib/hd/pm-report-email'
import { unitSnapshot } from '@/lib/invoice-document'

// Labor hours for an auto-created PM invoice, by PM type. Handles both the checklist
// codes (dry/3000hr/full_belts_*) and the human labels used elsewhere. Order matters:
// "No Belts" must be checked before the generic "belt" case.
function pmLaborHours(pmType: string): number {
  const t = (pmType || '').toLowerCase()
  if (t.includes('aftermarket')) return 2.0
  if (t.includes('no belt') || t.includes('no_belt')) return 2.5
  if (t.includes('belt')) return 3.25
  if (t.includes('coolant') || t.includes('flush')) return 1.5
  if (t.includes('dry') || t.includes('visual')) return 1.0
  if (t.includes('wet') || t.includes('full') || t.includes('3000')) return 2.5
  if (t.includes('12month') || t.includes('24month')) return 2.5
  return 2.0
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_pm'))
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  const {
    unit_id, work_order_id, pm_type,
    invoice_action, invoice_id, customer_name, fleet_account_id,
    checklist_data, tech_initials, safety_acknowledged,
    safety_acknowledged_at, alarm_codes_found, alarm_codes_cleared,
    battery_cca, flagged_items, signature_base64, tech_name,
  } = body

  if (!pm_type) return NextResponse.json({ error: 'pm_type required' }, { status: 400 })

  const svc = createServiceClient()

  // ── Resolve the invoice link: existing / create-new / standalone ──
  let linkedInvoiceId: string | null = null
  let invoiceError: string | null = null
  if (invoice_action === 'existing' && typeof invoice_id === 'string') {
    linkedInvoiceId = invoice_id
  } else if (invoice_action === 'create') {
    // Customer comes from the PM customer selection first, then the unit's fleet account.
    let customerName = typeof customer_name === 'string' && customer_name.trim() ? customer_name.trim() : ''
    let customerPhone: string | null = null
    let customerEmail: string | null = null
    let unitRow: { unit_number?: string; manufacturer?: string; model?: string; serial_number?: string; year?: number | null } | null = null
    // Fleet Pro: the auto-created invoice needs a structural fleet link or it never
    // reaches the customer's portal. Resolved here because the unit lookup below is
    // the only place the unit's fleet is known.
    let resolvedFleetAccountId: string | null =
      typeof fleet_account_id === 'string' && fleet_account_id ? fleet_account_id : null

    // Explicitly-selected fleet account → authoritative for contact info + name.
    if (typeof fleet_account_id === 'string' && fleet_account_id) {
      const { data: fa } = await svc
        .from('hd_fleet_accounts')
        .select('fleet_name, contact_phone, contact_email')
        .eq('id', fleet_account_id)
        .eq('user_id', user.id)
        .maybeSingle()
      if (fa) {
        if (!customerName && fa.fleet_name) customerName = fa.fleet_name as string
        customerPhone = (fa.contact_phone as string | null) ?? null
        customerEmail = (fa.contact_email as string | null) ?? null
      }
    }

    if (unit_id) {
      const { data: unit } = await svc
        .from('hd_units')
        .select('unit_number, manufacturer, model, serial_number, year, fleet_account_id')
        .eq('id', unit_id)
        .eq('user_id', user.id)
        .single()
      unitRow = unit ?? null
      if (!resolvedFleetAccountId && unit?.fleet_account_id) {
        resolvedFleetAccountId = unit.fleet_account_id as string
      }
      // Fall back to the unit's fleet account only when no explicit customer was chosen.
      if (unit?.fleet_account_id && (!customerName || !customerPhone)) {
        const { data: fa } = await svc
          .from('hd_fleet_accounts')
          .select('fleet_name, contact_phone, contact_email')
          .eq('id', unit.fleet_account_id)
          .maybeSingle()
        if (fa) {
          if (!customerName && fa.fleet_name) customerName = fa.fleet_name as string
          if (!customerPhone) customerPhone = (fa.contact_phone as string | null) ?? null
          if (!customerEmail) customerEmail = (fa.contact_email as string | null) ?? null
        }
      }
    }
    if (!customerName) customerName = 'Fleet Customer'

    const { count } = await svc
      .from('hd_invoices')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
    const invoiceNumber = `INV-${new Date().getFullYear()}-${String((count ?? 0) + 1).padStart(4, '0')}`

    // Labor rate from the tech's profile; hours from the PM type.
    const { data: rateRow } = await svc
      .from('profiles')
      .select('hd_labor_rate')
      .eq('id', user.id)
      .maybeSingle()
    const laborRate = Number(rateRow?.hd_labor_rate ?? 125)
    const hours     = pmLaborHours(String(pm_type))
    const amount    = Math.round(hours * laborRate * 100) / 100

    // Priced through the shared helper rather than field by field: this is the

    // only place the fees and the tax are decided for an inspection invoice.

    const invoiceMoney = await inspectionInvoiceMoney(supabase, user.id, amount, resolvedFleetAccountId)


    const laborLine = {
      id: crypto.randomUUID(),
      type: 'labor',
      description: `Preventive Maintenance — ${pm_type}`,
      book_hours: hours, mobile_hours: hours,
      part_number: '', quantity: 0, unit_cost: 0, amount,
    }

    // Resolve (or create) the customers row before billing, so this invoice has a
    // route back to that customer's no_sms / no_email flags. Without it, an invoice
    // generated from an inspection stays invisible to contact suppression and the
    // send paths silently text someone who asked not to be texted.
    const linkedCustomerId = await logHDCustomer({
      userId:        user.id,
      customerName:  customerName || null,
      customerPhone: customerPhone,
      customerEmail: customerEmail,
      companyName:   null,
    })

    const { data: newInv, error: invErr } = await svc
      .from('hd_invoices')
      .insert({
        user_id:           user.id,
        customer_id:       linkedCustomerId,
        invoice_number:    invoiceNumber,
        // Fleet Pro linkage — see resolvedFleetAccountId above.
        unit_id:           (unit_id as string | undefined) ?? null,
        fleet_account_id:  resolvedFleetAccountId,
        customer_name:     customerName,
        customer_phone:    customerPhone,
        customer_email:    customerEmail,
        // One snapshot helper rather than a hand-copied block per call site —
        // unit_number was about to be the fifth field to add in eleven places.
        ...unitSnapshot(unitRow as Record<string, unknown> | null),
        line_items:        [laborLine],
        labor_rate:        laborRate,
        // EXPLICIT, every field. diagnostic_fee is DEFAULT 125.00 on this table, so
        // omitting it billed the customer a fee that was never charged and never
        // appeared in the total. Tax was never computed here either. Both come from
        // one helper now, so the labour follows tax_labor like everything else.
        ...invoiceMoney,
        status:            'unpaid',
        notes:             `Auto-created from PM checklist (${pm_type}) on ${new Date().toISOString().slice(0, 10)}`,
      })
      .select('id')
      .single()

    if (invErr) {
      console.error('[hd/pm-checklist] invoice create failed', invErr)
      invoiceError = invErr.message
    } else {
      linkedInvoiceId = newInv?.id ?? null
    }
  }

  // Save checklist record
  const { data: checklist, error } = await svc
    .from('hd_pm_checklists')
    .insert({
      user_id:               user.id,
      unit_id:               unit_id ?? null,
      work_order_id:         work_order_id ?? null,
      invoice_id:            linkedInvoiceId,
      customer_name:         customer_name ?? null,
      pm_type,
      checklist_data:        checklist_data ?? {},
      safety_acknowledged:   safety_acknowledged ?? false,
      safety_acknowledged_at: safety_acknowledged_at ?? null,
      tech_initials:         tech_initials ?? null,
      alarm_codes_found:     alarm_codes_found ?? null,
      alarm_codes_cleared:   alarm_codes_cleared ?? null,
      battery_cca:           battery_cca ?? null,
      flagged_items:         flagged_items ?? null,
      signature_base64:      signature_base64 ?? null,
      tech_name:             tech_name ?? null,
      completed_at:          new Date().toISOString(),
      // Locked on creation, matching the DOT, aerial and equipment routes: the form
      // only posts on submit, so a row exists only once it has been signed. There is
      // no draft state to leave unlocked.
      locked:                true,
      locked_at:             new Date().toISOString(),
    })
    .select('id')
    .single()

  if (error) {
    console.error('[hd/pm-checklist]', error)
    return NextResponse.json({ error: 'Database error' }, { status: 500 })
  }

  // Update unit with PM completion details
  if (unit_id) {
    const PM_INTERVALS: Record<string, number> = {
      dry:                1500,
      '3000hr':           3000,
      full_belts_trailer: 3000,
      full_belts_truck:   3000,
      '12month':          3000,
      '24month':          3000,
    }
    const interval    = PM_INTERVALS[pm_type as string] ?? 3000
    const today       = new Date().toISOString().slice(0, 10)

    const { data: unit } = await svc
      .from('hd_units')
      .select('total_hours')
      .eq('id', unit_id)
      .eq('user_id', user.id)
      .single()

    const currentHours  = Number(unit?.total_hours ?? 0)
    const nextPmHours   = currentHours + interval

    await svc.from('hd_units').update({
      last_pm_date:      today,
      last_pm_hours:     currentHours,
      last_pm_type:      pm_type,
      next_pm_due_hours: nextPmHours,
    }).eq('id', unit_id).eq('user_id', user.id)
  }

  // Mark work order in_progress → completed if linked
  if (work_order_id) {
    await svc.from('hd_work_orders')
      .update({ status: 'completed', completed_at: new Date().toISOString() })
      .eq('id', work_order_id)
      .eq('user_id', user.id)
      .eq('status', 'in_progress')
  }

  // Email the completion report to the tech's business email (best-effort — never blocks).
  const emailResult = await sendPmReportEmail({ userId: user.id, checklistId: checklist.id })
  if (!emailResult.success) console.warn('[hd/pm-checklist] report email skipped:', emailResult.error)

  return NextResponse.json({ ok: true, id: checklist.id, invoice_id: linkedInvoiceId, invoice_error: invoiceError, emailed: emailResult.success })
}
