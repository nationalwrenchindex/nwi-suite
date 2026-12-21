import { NextResponse, type NextRequest } from 'next/server'
import { gate, draftRow } from '../shared'

export const dynamic = 'force-dynamic'

// PUT - the draft as the form now holds it. Only a row that is STILL a draft is written:
// once it has been saved as a quote, a late autosave changes nothing.
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const g = await gate()
  if ('error' in g) return g.error
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }
  const r = await draftRow(g.supabase, g.userId, body)
  if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 })

  const { data, error } = await g.supabase
    .from('hd_quotes')
    .update(r.cols)
    .eq('id', id).eq('user_id', g.userId).eq('is_autosave', true)
    .select('id, is_autosave')
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'That draft is no longer a draft (it was saved or discarded).', reason: 'not_draft' }, { status: 409 })
  return NextResponse.json({ draft: data })
}

// DELETE - discard a draft. Only a draft: a quote is never deleted through here.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const g = await gate()
  if ('error' in g) return g.error
  const { data, error } = await g.supabase
    .from('hd_quotes')
    .delete()
    .eq('id', id).eq('user_id', g.userId).eq('is_autosave', true)
    .select('id')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data?.length) return NextResponse.json({ error: 'Not a draft.' }, { status: 404 })
  return NextResponse.json({ ok: true })
}
