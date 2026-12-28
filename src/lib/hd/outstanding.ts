// What customers still owe, from /api/hd/invoices?totals=1 (bucketed by exact status).
// unpaid + sent + overdue. `sent` is where every invoice actually sent lands, and it was
// counted by neither card - a shop owed thousands saw $0. Draft, paid and void are not owed.
export const OWED_STATUSES = ['unpaid', 'sent', 'overdue'] as const

export function outstandingFromTotals(totals: Record<string, number> | null | undefined): number | null {
  if (!totals) return null
  return Math.round(OWED_STATUSES.reduce((s, k) => s + Number(totals[k] ?? 0), 0) * 100) / 100
}
