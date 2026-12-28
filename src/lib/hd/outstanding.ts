// What customers still owe, from /api/hd/invoices?totals=1 (bucketed by exact status).
// unpaid + sent + overdue. `sent` is where every invoice actually sent lands, and it was
// counted by neither card - a shop owed thousands saw $0. Draft, paid and void are not owed.
export const OWED_STATUSES = ['unpaid', 'sent', 'overdue'] as const

export function outstandingFromTotals(totals: Record<string, number> | null | undefined): number | null {
  if (!totals) return null
  return Math.round(OWED_STATUSES.reduce((s, k) => s + Number(totals[k] ?? 0), 0) * 100) / 100
}

/**
 * Workstream 2 (payments, migration 203): Outstanding DERIVED from the invoices and the
 * money received against them - sum of (total - payments) over every invoice still owed.
 * A partial payment falls out of the arithmetic; nobody maintains a status by hand.
 *
 * READING TAKEN (Dec 28, nobody awake to ask): "every non-void invoice" excludes void,
 * and also an invoice MARKED paid - Mark as Paid records no payment row, so without this
 * every paid invoice would count its whole total as owed. A draft is not yet billed.
 * A balance below zero (overpaid) counts as zero, never as a credit against others.
 */
export const NOT_OWED_STATUSES = ['void', 'voided', 'paid', 'draft'] as const

export function outstandingDerived(
  invoices: Array<{ id: string; status: string | null; total: number | string | null }>,
  receivedByInvoice: Map<string, number>,
): number {
  let sum = 0
  for (const inv of invoices) {
    if ((NOT_OWED_STATUSES as readonly string[]).includes(String(inv.status ?? '').toLowerCase())) continue
    const balance = Number(inv.total ?? 0) - (receivedByInvoice.get(inv.id) ?? 0)
    if (balance > 0) sum += balance
  }
  return Math.round(sum * 100) / 100
}
