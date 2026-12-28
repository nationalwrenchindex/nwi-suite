import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import AppNav from '@/components/layout/AppNav'
import InvoiceInProgressClient from './InvoiceInProgressClient'
import FinalizedInvoiceClient from './FinalizedInvoiceClient'
import type { Invoice } from '@/types/financials'
import { readWorkOrderHold } from '@/lib/invoice-work-order-hold'
import { vehicleFromSnapshot } from '@/lib/unit-removal'
import PaymentsPanel from '@/components/payments/PaymentsPanel'

export const metadata = { title: 'Invoice — National Wrench Index Suite™' }

const INVOICE_SELECT = `
  *,
  customer:customers(id, first_name, last_name, phone, email),
  vehicle:vehicles(id, year, make, model, vin),
  source_quote:quotes!invoices_source_quote_id_fkey(id, quote_number, line_items, jobs, labor_hours, labor_rate, parts_subtotal, parts_markup_percent, labor_subtotal, tax_percent, tax_amount, grand_total)
`

export default async function InvoiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('full_name, business_name, average_mpg, fuel_type, business_type, work_orders_enabled')
    .eq('id', user.id)
    .single()

  if (!profile?.business_name) redirect('/onboarding')

  const { data: invoice, error } = await supabase
    .from('invoices')
    .select(INVOICE_SELECT)
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (error || !invoice) notFound()

  // A deleted vehicle still prints from the invoice's own snapshot (lib/unit-removal).
  const inv = vehicleFromSnapshot(invoice) as unknown as Invoice
  const p        = profile as { business_name?: string; full_name?: string; average_mpg?: number | null; fuel_type?: string | null; business_type?: string | null }
  const bizName  = p.business_name ?? ''
  const techName = p.full_name     ?? bizName
  const averageMpg = p.average_mpg ?? null
  const fuelType   = p.fuel_type   ?? 'gasoline'
  const businessType = p.business_type ?? undefined

  // in_progress → editable editor
  if (inv.invoice_status === 'in_progress') {
    // The work order it was built from, and whether that work order is out being
    // corrected (lib/invoice-work-order-hold). Null for a quote or from-scratch invoice.
    const workOrderHold = await readWorkOrderHold(supabase, user.id, inv as unknown as { id: string; source_work_order_id?: unknown })
    return (
      <div className="min-h-dvh bg-dark flex flex-col">
        <AppNav businessName={bizName} businessType={businessType} workOrdersEnabled={profile.work_orders_enabled ?? false} />
        <main className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 py-6">
          <InvoiceInProgressClient invoice={inv} isDetailer={businessType === 'detailer'} workOrderHold={workOrderHold} />
          <div className="mt-6"><PaymentsPanel doc="invoice" kind="ld" id={String(inv.id)} /></div>
        </main>
      </div>
    )
  }

  // awaiting_payment or paid → read-only finalized view
  if (inv.invoice_status === 'awaiting_payment' || inv.invoice_status === 'paid') {
    return (
      <div className="min-h-dvh bg-dark flex flex-col">
        <AppNav businessName={bizName} businessType={businessType} workOrdersEnabled={profile.work_orders_enabled ?? false} />
        <main className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 py-6">
          <FinalizedInvoiceClient invoice={inv} bizName={bizName} techName={techName} averageMpg={averageMpg} fuelType={fuelType} isDetailer={businessType === 'detailer'} />
          <div className="mt-6"><PaymentsPanel doc="invoice" kind="ld" id={String(inv.id)} /></div>
        </main>
      </div>
    )
  }

  // void or unknown → fall back to list
  redirect('/financials?tab=invoices')
}
