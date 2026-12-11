// AN LD INVOICE GOING BACK TO ITS WORK ORDER (Dec 11, 2026).
//
// The in-progress invoice is the last checkpoint before the customer sees anything, and
// its approved lines are a frozen copy of the work order's - read-only on that screen by
// design, because the work order is where lines are priced. So the edit control on that
// screen sends the invoice BACK: the work order unlocks, the shop corrects it there, and
// Create Invoice rebuilds the SAME invoice (same id, same number) from what was stored.
//
// While the work order is out, the invoice is HELD: finalize, saving it and marking it
// paid are all refused, because the work order is about to replace its figures.
//
// HELD has no column. It is read from the two rows: the invoice names its work order
// (invoices.source_work_order_id, migration 146) and that work order no longer points
// back at it (work_orders.converted_invoice_id). Nothing to migrate, and nothing that
// can disagree with the lock itself.
//
// Only an invoice the customer cannot have seen may go back: never finalized, never sent,
// never viewed, never paid. The lock moving to "sent" (1c of the Dec 11 pass) was NOT
// built - this is the narrow, explicit version of it.

import type { SupabaseClient } from '@supabase/supabase-js'

/** The invoice facts that decide whether it may go back. */
export interface ReturnFacts {
  invoice_status?:       unknown
  source_work_order_id?: unknown
  finalized_at?:         unknown
  sent_to_customer_at?:  unknown
  times_sent?:           unknown
  customer_viewed_at?:   unknown
  paid_at?:              unknown
}

/** Why this invoice may not go back to its work order, or null when it may. */
export function returnRefusal(inv: ReturnFacts): string | null {
  if (!inv.source_work_order_id)
    return 'This invoice was not made from a work order, so there is no work order to send it back to.'
  if (inv.paid_at)
    return 'This invoice has been paid, so it cannot go back to its work order.'
  if (inv.sent_to_customer_at || Number(inv.times_sent ?? 0) > 0 || inv.customer_viewed_at)
    return 'This invoice has been sent to the customer, so it cannot go back to its work order. Void it and issue a corrected invoice.'
  if (inv.invoice_status !== 'in_progress' || inv.finalized_at)
    return 'Only an invoice that has not been finalized can go back to its work order.'
  return null
}

/** The work order an LD invoice is waiting on, when it is held. */
export interface WorkOrderHold {
  workOrderId:     string
  workOrderNumber: string | null
  /** True while the work order is out for editing and the invoice must not move. */
  held:            boolean
}

/**
 * Reads the hold for one invoice. Null when the invoice did not come from a work order
 * (or the work order is gone). `held` is true when the work order no longer points at
 * this invoice.
 */
export async function readWorkOrderHold(
  supabase: SupabaseClient,
  userId: string,
  invoice: { id: string; source_work_order_id?: unknown },
): Promise<WorkOrderHold | null> {
  const woId = typeof invoice.source_work_order_id === 'string' ? invoice.source_work_order_id : null
  if (!woId) return null
  const { data } = await supabase
    .from('work_orders')
    .select('id, work_order_number, converted_invoice_id')
    .eq('id', woId)
    .eq('user_id', userId)
    .maybeSingle()
  if (!data) return null
  return {
    workOrderId:     String(data.id),
    workOrderNumber: (data.work_order_number as string | null) ?? null,
    held:            data.converted_invoice_id !== invoice.id,
  }
}

/** The one sentence every refused write on a held invoice returns. */
export function heldMessage(hold: WorkOrderHold): string {
  const wo = hold.workOrderNumber ?? 'its work order'
  return `This invoice is waiting on ${wo}, which is being edited. Open ${wo} and press Create Invoice to bring this invoice up to date.`
}
