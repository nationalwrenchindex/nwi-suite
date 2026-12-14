import { NextResponse, type NextRequest } from 'next/server'
import { inspectionInvoiceMoney } from '@/lib/hd/inspection-invoice'
import { logHDCustomer } from '@/lib/hd/customer-logging'
import { createClient } from '@/lib/supabase/server'
import { writeToleratingMigration142 } from '@/lib/migration-142'
import { checkHDStarterAccess } from '@/lib/hd-access'
import { CATEGORY_ITEMS, itemLabel } from '@/lib/hd/dot-categories'

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const hasAccess = await checkHDStarterAccess(user.id)
    if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

    let body: {
      unit_id?: string
      work_order_id?: string
      fleet_account_id?: string
      inspection_date: string
      inspector_name?: string
      inspector_cert_number?: string
      odometer_hours?: string
      location?: string
      carrier_address?: string
      license_plate?: string
      inspection_data: Record<string, { items: Record<string, { result: string; notes: string; outOfService?: boolean | null; oosNote?: string }> }>
      /** Derived from the items by the form. null = no failed item answered. */
      removed_from_service?: boolean | null
      signature_data?: string
      customer_name?: string
      unit_number?: string
      unit_manufacturer?: string
      unit_model?: string
      unit_serial?: string
      invoice_id?: string
      invoice_action?: string
    }

    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
    }

    if (!body.inspection_date || !body.inspection_data) {
      return NextResponse.json({ error: 'inspection_date and inspection_data required' }, { status: 400 })
    }

    // Derive overall result from item-level results
    const overallResult = Object.values(body.inspection_data).some(cat =>
      Object.values(cat.items ?? {}).some(item => item.result === 'fail')
    ) ? 'fail' : 'pass'

    // Build violations list at item level
    const violations: {
      category: string
      item: string
      label: string
      notes: string
      safetyCritical: boolean
    }[] = []

    for (const [catId, catData] of Object.entries(body.inspection_data)) {
      for (const [itemId, itemData] of Object.entries(catData.items ?? {})) {
        if (itemData.result === 'fail') {
          const itemDef = CATEGORY_ITEMS[catId]?.find(i => i.id === itemId)
          violations.push({
            category: catId,
            item: itemId,
            label: itemLabel(catId, itemId),
            notes: itemData.notes ?? '',
            safetyCritical: itemDef?.safetyCritical ?? false,
          })
        }
      }
    }

    // ── Resolve the invoice link: existing / create-new / standalone ──
    let linkedInvoiceId: string | null = null
    let invoiceError: string | null = null
    if (body.invoice_action === 'existing' && typeof body.invoice_id === 'string') {
      linkedInvoiceId = body.invoice_id
    } else if (body.invoice_action === 'create') {
      let customerPhone: string | null = null
      let customerEmail: string | null = null
      if (body.fleet_account_id) {
        const { data: fa } = await supabase
          .from('hd_fleet_accounts')
          .select('contact_phone, contact_email')
          .eq('id', body.fleet_account_id)
          .eq('user_id', user.id)
          .maybeSingle()
        customerPhone = (fa?.contact_phone as string | null) ?? null
        customerEmail = (fa?.contact_email as string | null) ?? null
      }
      const { count } = await supabase
        .from('hd_invoices')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id)
      const invoiceNumber = `INV-${new Date().getFullYear()}-${String((count ?? 0) + 1).padStart(4, '0')}`

      // Labor rate from the tech's profile; DOT Annual Inspection = 2.0 hrs.
      const { data: rateRow } = await supabase
        .from('profiles')
        .select('hd_labor_rate')
        .eq('id', user.id)
        .maybeSingle()
      const laborRate = Number(rateRow?.hd_labor_rate ?? 125)
      const hours     = 2.0
      const amount    = Math.round(hours * laborRate * 100) / 100

      // Priced through the shared helper rather than field by field: this is the

      // only place the fees and the tax are decided for an inspection invoice.

      const invoiceMoney = await inspectionInvoiceMoney(supabase, user.id, amount, body.fleet_account_id ?? null)


      const laborLine = {
        id: crypto.randomUUID(), type: 'labor',
        description: 'DOT Annual Inspection',
        book_hours: hours, mobile_hours: hours,
        part_number: '', quantity: 0, unit_cost: 0, amount,
      }
      // Resolve (or create) the customers row before billing, so this invoice has a
      // route back to that customer's no_sms / no_email flags. Without it, an invoice
      // generated from an inspection stays invisible to contact suppression and the
      // send paths silently text someone who asked not to be texted.
      const linkedCustomerId = await logHDCustomer({
        userId:        user.id,
        customerName:  body.customer_name || null,
        customerPhone: customerPhone,
        customerEmail: customerEmail,
        companyName:   null,
      })

      const { data: newInv, error: invErr } = await writeToleratingMigration142<Record<string, unknown>, { id: string }>(
        {
          user_id:           user.id,
          customer_id:       linkedCustomerId,
          invoice_number:    invoiceNumber,
          // Fleet Pro linkage — without these the invoice never reaches the
          // customer's portal, even though the inspection itself does.
          unit_id:           body.unit_id ?? null,
          fleet_account_id:  body.fleet_account_id ?? null,
          customer_name:     body.customer_name || 'Fleet Customer',
          customer_phone:    customerPhone,
          customer_email:    customerEmail,
          unit_number:       body.unit_number ?? null,
          unit_manufacturer: body.unit_manufacturer ?? null,
          unit_model:        body.unit_model ?? null,
          unit_serial:       body.unit_serial ?? null,
          line_items:        [laborLine],
          labor_rate:        laborRate,
          // EXPLICIT, every field. diagnostic_fee is DEFAULT 125.00 on this table, so
          // omitting it billed the customer a fee that was never charged and never
          // appeared in the total. Tax was never computed here either. Both come from
          // one helper now, so the labour follows tax_labor like everything else.
          ...invoiceMoney,
          status:            'unpaid',
          notes:             `Auto-created from DOT inspection on ${new Date().toISOString().slice(0, 10)}`,
        },
        row => supabase.from('hd_invoices').insert(row).select('id').single(),
      )
      if (invErr) {
        console.error('[dot-inspections] invoice create failed', invErr)
        invoiceError = (invErr as { message?: string }).message ?? 'Invoice creation failed'
      }
      else linkedInvoiceId = newInv?.id ?? null
    }

    const dateStr     = body.inspection_date.replace(/-/g, '')
    const suffix      = Math.random().toString(36).substring(2, 8).toUpperCase()
    const inspectionId = `DOT-${dateStr}-${suffix}`

    // THE RETRY MATTERS MORE HERE THAN ANYWHERE. This insert is a completed DOT
    // annual inspection — a tech has walked the vehicle and signed it. Failing it
    // because migration 142 has not been applied yet would throw away the
    // inspection itself, not a reporting field.
    const { data, error } = await writeToleratingMigration142<Record<string, unknown>, { id: string; inspection_id: string }>(
      {
        user_id:               user.id,
        unit_id:               body.unit_id ?? null,
        work_order_id:         body.work_order_id ?? null,
        fleet_account_id:      body.fleet_account_id ?? null,
        inspection_date:       body.inspection_date,
        inspector_name:        body.inspector_name ?? null,
        inspector_cert_number: body.inspector_cert_number ?? null,
        odometer_hours:        body.odometer_hours ?? null,
        location:              body.location ?? null,
        carrier_address:       body.carrier_address ?? null,
        license_plate:         body.license_plate ?? null,
        inspection_data:       body.inspection_data,
        violations:            violations.length > 0 ? violations : null,
        overall_result:        overallResult,
        // TRUE / FALSE / NULL, straight through. Null means no failed item answered
        // the question, and null is not false -- false is a certification.
        removed_from_service:
          typeof body.removed_from_service === 'boolean' ? body.removed_from_service : null,
        signature_data:        body.signature_data ?? null,
        customer_name:         body.customer_name ?? null,
        unit_number:           body.unit_number ?? null,
        unit_manufacturer:     body.unit_manufacturer ?? null,
        unit_model:            body.unit_model ?? null,
        unit_serial:           body.unit_serial ?? null,
        invoice_id:            linkedInvoiceId ?? body.invoice_id ?? null,
        locked:                true,
        locked_at:             new Date().toISOString(),
        inspection_id:         inspectionId,
      },
      row => supabase.from('hd_dot_inspections').insert(row).select('id, inspection_id').single(),
    )

    if (error || !data) {
      console.error('[dot-inspections] Insert error', error)
      return NextResponse.json({ error: 'Failed to save inspection' }, { status: 500 })
    }

    return NextResponse.json({ id: data.id, inspection_id: data.inspection_id, invoice_id: linkedInvoiceId, invoice_error: invoiceError })
  } catch (err) {
    console.error('[dot-inspections] Unhandled error', err)
    return NextResponse.json({ error: 'An unexpected error occurred' }, { status: 500 })
  }
}
