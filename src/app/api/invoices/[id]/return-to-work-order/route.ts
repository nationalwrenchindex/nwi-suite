// POST /api/invoices/[id]/return-to-work-order - the edit control on the in-progress
// invoice (Dec 11, 2026). Unlocks the work order this invoice was built from, so its
// lines, description and tax can be corrected there; Create Invoice on the work order
// then rebuilds THIS invoice in place (api/work-orders/[id]/convert). See
// lib/invoice-work-order-hold for the rules and why nothing new is stored.
//
// Refused unless the invoice is in progress and the customer cannot have seen it.
// Idempotent: an invoice already held answers 200 with its work order.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { hasWorkOrders } from '@/lib/work-orders'
import { readWorkOrderHold, returnRefusal } from '@/lib/invoice-work-order-hold'

export const dynamic = 'force-dynamic'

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

  const { data: invoice } = await supabase
    .from('invoices')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()
  if (!invoice) return NextResponse.json({ error: 'Invoice not found.' }, { status: 404 })

  const refusal = returnRefusal(invoice as Record<string, unknown>)
  if (refusal) return NextResponse.json({ error: refusal }, { status: 409 })

  const hold = await readWorkOrderHold(supabase, user.id, invoice as { id: string; source_work_order_id?: unknown })
  if (!hold) {
    return NextResponse.json({ error: 'The work order this invoice was made from no longer exists.' }, { status: 409 })
  }
  if (hold.held) return NextResponse.json({ work_order_id: hold.workOrderId, already: true })

  // Only the work order that is locked to THIS invoice is unlocked - never another one.
  const { data: unlocked, error } = await supabase
    .from('work_orders')
    .update({ converted_invoice_id: null, converted_at: null })
    .eq('id', hold.workOrderId)
    .eq('user_id', user.id)
    .eq('converted_invoice_id', id)
    .select('id')
  if (error || !unlocked?.length) {
    console.error('[return-to-work-order]', error)
    return NextResponse.json({ error: error?.message ?? 'The work order could not be unlocked.' }, { status: 500 })
  }

  return NextResponse.json({ work_order_id: hold.workOrderId })
}
