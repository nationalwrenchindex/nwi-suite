import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDStarterAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { DRAFT_STATUS, draftColumns } from '@/lib/hd/work-order-draft'
import { checkDraftLinks } from './links'

export const dynamic = 'force-dynamic'

// POST /api/hd/work-orders/drafts - save a NEW draft work order (lib/hd/work-order-draft).
// A customer name is the one thing it needs. No number, no Intel Hub records, no shop
// defaults: those come when the draft is saved as a work order.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const ok = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_work_orders'))
  if (!ok) return NextResponse.json({ error: 'HD access required' }, { status: 403 })

  let body: Record<string, unknown>
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }

  const cols = draftColumns(body)
  if (!cols.customer_name) return NextResponse.json({ error: 'A draft is saved once a customer is entered.' }, { status: 400 })
  const bad = await checkDraftLinks(supabase, user.id, cols)
  if (bad) return NextResponse.json({ error: bad }, { status: 400 })

  const { data, error } = await supabase
    .from('hd_work_orders')
    .insert({ ...cols, user_id: user.id, status: DRAFT_STATUS, work_order_number: null })
    .select('id, status, work_order_number, created_at')
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ draft: data }, { status: 201 })
}
