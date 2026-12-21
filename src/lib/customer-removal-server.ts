import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import {
  CUSTOMER_LINKS, customerCountLines, decideCustomerRemoval, isFleetProLive,
  type CustomerProduct, type CustomerCounts, type CustomerRemovalDecision, type CustomerCountLine,
} from '@/lib/customer-removal'

// The database half of customer removal; the rules and the why are in
// lib/customer-removal.ts. Counts use the service client for the reason given in
// lib/unit-removal-server.ts: a row RLS hid would read as zero and let a delete through.

export interface OwnedCustomer { product: CustomerProduct; id: string; retired: boolean; fleetProLive: boolean; row: Record<string, unknown> }

export async function loadOwnedCustomer(svc: SupabaseClient, product: CustomerProduct, id: string, userId: string): Promise<OwnedCustomer | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  if (product === 'ld') {
    const { data } = await svc.from('customers').select('id, first_name, last_name, company_name, retired_at').eq('id', id).eq('user_id', userId).maybeSingle()
    if (!data) return null
    return { product, id, retired: !!data.retired_at, fleetProLive: false, row: data as Record<string, unknown> }
  }
  const { data } = await svc.from('hd_fleet_accounts').select('id, fleet_name, retired_at, fleet_pro_enabled, fleet_pro_status').eq('id', id).eq('user_id', userId).maybeSingle()
  if (!data) return null
  const row = data as Record<string, unknown>
  return { product, id, retired: !!row.retired_at, fleetProLive: isFleetProLive(row), row }
}

export async function gatherCustomerCounts(svc: SupabaseClient, c: OwnedCustomer): Promise<CustomerCounts> {
  const out: CustomerCounts = {}
  await Promise.all(CUSTOMER_LINKS[c.product].map(async l => {
    const { count, error } = await svc.from(l.table).select('id', { count: 'exact', head: true }).eq(l.column, c.id)
    if (error) throw new Error(`Could not count ${l.plural}: ${error.message}`)
    out[l.table] = count ?? 0
  }))
  return out
}

export interface CustomerRemovalResult extends CustomerRemovalDecision {
  counts:  CustomerCounts
  lines:   CustomerCountLine[]
  retired: boolean
}

export async function customerRemovalSummary(svc: SupabaseClient, c: OwnedCustomer): Promise<CustomerRemovalResult> {
  const counts = await gatherCustomerCounts(svc, c)
  return { ...decideCustomerRemoval(c, counts), counts, lines: customerCountLines(c.product, counts), retired: c.retired }
}

/** Decide and carry it out. Deletes only a customer with nothing on file. */
export async function removeCustomer(svc: SupabaseClient, c: OwnedCustomer, userId: string): Promise<CustomerRemovalResult> {
  const summary = await customerRemovalSummary(svc, c)
  if (summary.action === 'refuse') return summary
  const table = c.product === 'ld' ? 'customers' : 'hd_fleet_accounts'
  if (summary.action === 'retire') {
    const { error } = await svc.from(table).update({ retired_at: new Date().toISOString(), retired_by: userId }).eq('id', c.id).eq('user_id', userId)
    if (error) throw new Error(`Could not retire the customer: ${error.message}`)
    return { ...summary, retired: true }
  }
  // Delete: nothing was on file a moment ago. The database backs this up (vehicles
  // RESTRICT, documents SET NULL - migration 202), so a vehicle added in between makes
  // the delete fail rather than take the vehicle with it.
  const { error } = await svc.from(table).delete().eq('id', c.id).eq('user_id', userId)
  if (error) throw new Error(`Could not delete the customer: ${error.message}. Nothing was removed.`)
  return summary
}

/** GET (counts + what would happen) and POST (do it), for both products. */
export async function handleCustomerRemove(req: NextRequest, product: CustomerProduct, id: string): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const svc = createServiceClient()
  const c = await loadOwnedCustomer(svc, product, id, user.id)
  if (!c) return NextResponse.json({ error: 'Customer not found' }, { status: 404 })
  try {
    if (req.method === 'GET') return NextResponse.json(await customerRemovalSummary(svc, c))
    const result = await removeCustomer(svc, c, user.id)
    if (result.action === 'refuse') return NextResponse.json({ ...result, error: result.reason }, { status: 409 })
    return NextResponse.json(result)
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Could not remove the customer'
    console.error(`[customer-remove ${product}]`, id, msg)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
