import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

// POST /api/hd/fleet-units/[id]/transfer   { fleet_account_id: id | null }
//
// MOVE A UNIT TO ANOTHER CUSTOMER (Dec 19, 2026). Changes hd_units.fleet_account_id and
// NOTHING ELSE: not the unit's serial, number or category, and not one quote, work order
// or invoice - a document keeps the customer it was written for. null detaches the unit
// from every customer.
//
// SAME SHOP ONLY. The unit and the target account are each read under this user's
// user_id; either one missing - another shop's, or no such row - is a 404, the same
// answer for both, so the route never says whether a foreign id exists. A foreign key
// does not apply RLS, which is why the account is checked here and not left to the FK.
//
// The serial index (migration 161, hd_units_user_serial_unique) is on (user_id, serial):
// per SHOP, not per account, so a move between one shop's customers cannot collide.

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let raw: unknown
  try { raw = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }
  if (!raw || typeof raw !== 'object' || !('fleet_account_id' in raw)) {
    return NextResponse.json({ error: 'fleet_account_id is required (null detaches the unit).' }, { status: 400 })
  }
  const given = (raw as { fleet_account_id: unknown }).fleet_account_id
  if (given !== null && (typeof given !== 'string' || !given.trim())) {
    return NextResponse.json({ error: 'fleet_account_id must be an id or null.' }, { status: 400 })
  }
  const target = given === null ? null : (given as string).trim()

  const { data: unit, error: unitErr } = await supabase
    .from('hd_units').select('id, fleet_account_id').eq('id', id).eq('user_id', user.id).maybeSingle()
  if (unitErr) return NextResponse.json({ error: unitErr.message }, { status: 500 })
  if (!unit) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  if (target) {
    const { data: acct, error: acctErr } = await supabase
      .from('hd_fleet_accounts').select('id').eq('id', target).eq('user_id', user.id).maybeSingle()
    if (acctErr) return NextResponse.json({ error: acctErr.message }, { status: 500 })
    if (!acct) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const from = (unit.fleet_account_id as string | null) ?? null
  if (from === target) return NextResponse.json({ unit_id: id, fleet_account_id: target, from, changed: false })

  const { data: updated, error } = await supabase
    .from('hd_units')
    .update({ fleet_account_id: target })
    .eq('id', id)
    .eq('user_id', user.id)
    .select('id, fleet_account_id')
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!updated) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json({ unit_id: id, fleet_account_id: updated.fleet_account_id ?? null, from, changed: true })
}
