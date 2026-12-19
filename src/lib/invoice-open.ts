// Which LD invoices open from the Financials list (Dec 19, 2026).
//
// Exactly the invoice_status values the invoice page renders
// (app/financials/invoices/[id]/page.tsx): in_progress -> the editor, awaiting_payment
// and paid -> the finalized view. Anything else (void, null) the page sends back to the
// list, so the row is not made clickable for it. A DRAFT is in_progress: before this, the
// list also demanded a source_quote_id, so drafts from a work order or typed from scratch
// could not be opened at all.
export const LIST_OPENABLE_STATUSES = ['in_progress', 'awaiting_payment', 'paid'] as const

export function invoiceOpensFromList(invoiceStatus: string | null | undefined): boolean {
  return (LIST_OPENABLE_STATUSES as readonly string[]).includes(String(invoiceStatus ?? ''))
}
