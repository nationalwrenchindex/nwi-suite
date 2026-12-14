import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDStarterAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { DRAFT_STATUS, draftColumns } from '@/lib/hd/work-order-draft'
import { checkDraftLinks } from '../links'

export const dynamic = 'force-dynamic'

async function gate() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const ok = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_work_orders'))
  if (!ok) return { error: NextResponse.json({ error: 'HD access required' }, { status: 403 }) }
  return { supabase, userId: user.id }
}

// PUT - the draft as the form now holds it. Only a row that is STILL a draft is written:
// once it has been saved as a work order, a late autosave changes nothing.
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const g = await gate()
  if ('error' in g) return g.error
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }

  const cols = draftColumns(body)
  if (!cols.customer_name) return NextResponse.json({ error: 'A draft needs a customer.' }, { status: 400 })
  const bad = await checkDraftLinks(g.supabase, g.userId, cols)
  if (bad) return NextResponse.json({ error: bad }, { status: 400 })

  const { data, error } = await g.supabase
    .from('hd_work_orders')
    .update(cols)
    .eq('id', id).eq('user_id', g.userId).eq('status', DRAFT_STATUS)
    .select('id, status')
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'That draft is no longer a draft (it was saved or discarded).', reason: 'not_draft' }, { status: 409 })
  return NextResponse.json({ draft: data })
}

// DELETE - discard a draft. Only a draft: a work order is never deleted through here.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const g = await gate()
  if ('error' in g) return g.error
  const { data, error } = await g.supabase
    .from('hd_work_orders')
    .delete()
    .eq('id', id).eq('user_id', g.userId).eq('status', DRAFT_STATUS)
    .select('id')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data?.length) return NextResponse.json({ error: 'Not a draft.' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
