// OPENED BY THE CUSTOMER - the LD invoice's pattern (api/invoices/public/[token]/view),
// shared by the HD quote and the LD work order (migration 199, Brief F C3).
//
//   customer_view_count  every time the customer's link is opened (page mount, from the
//                        browser - a link preview that never runs the page is not counted)
//   customer_viewed_at   the FIRST open, kept - as on the invoice
//
// "Opened" is not "delivered": whether the text or email reached the customer is a
// Twilio / Resend delivery status, which nothing records yet.

import type { SupabaseClient } from '@supabase/supabase-js'

export type ViewTable = 'hd_quotes' | 'work_orders'

/**
 * Count one open of the document whose public_token this is. Never throws: a telemetry
 * write must not break the customer's page. Returns the new count, or null when the
 * token matched nothing or the write failed.
 */
export async function recordCustomerView(sc: SupabaseClient, table: ViewTable, token: string): Promise<number | null> {
  const clean = (token ?? '').trim()
  if (clean.length < 16) return null
  try {
    const { data, error } = await sc.from(table)
      .select('id, customer_view_count, customer_viewed_at')
      .eq('public_token', clean)
      .maybeSingle()
    if (error || !data) return null
    const row = data as { id: string; customer_view_count: number | null; customer_viewed_at: string | null }
    const next = (row.customer_view_count ?? 0) + 1
    const patch: Record<string, unknown> = { customer_view_count: next }
    if (!row.customer_viewed_at) patch.customer_viewed_at = new Date().toISOString()
    const { error: upd } = await sc.from(table).update(patch).eq('id', row.id)
    if (upd) { console.error(`[document-views] ${table} update failed:`, upd.message); return null }
    return next
  } catch (e) {
    console.error(`[document-views] ${table} threw:`, e instanceof Error ? e.message : String(e))
    return null
  }
}

/** "Opened 3 times - first Dec 13, 2026", "Not opened yet", or null when never sent. */
export function viewedLine(doc: { customer_view_count?: unknown; customer_viewed_at?: unknown }, sent: boolean): string | null {
  const n = Number(doc.customer_view_count ?? 0) || 0
  const at = typeof doc.customer_viewed_at === 'string' && doc.customer_viewed_at ? doc.customer_viewed_at : null
  if (n > 0 || at) {
    const day = at ? new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null
    return `Opened by the customer ${n} time${n === 1 ? '' : 's'}${day ? ` - first ${day}` : ''}`
  }
  return sent ? 'Sent - not opened yet' : null
}
