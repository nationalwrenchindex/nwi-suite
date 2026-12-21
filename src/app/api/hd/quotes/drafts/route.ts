import { NextResponse, type NextRequest } from 'next/server'
import { gate, draftRow } from './shared'

export const dynamic = 'force-dynamic'

// POST /api/hd/quotes/drafts - save a NEW draft quote (lib/hd/quote-draft). No number,
// no status change, no Intel Hub records, no customer record: those come when the draft
// is saved as a quote (POST /api/hd/quotes with draft_id).
export async function POST(req: NextRequest) {
  const g = await gate()
  if ('error' in g) return g.error
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }
  const r = await draftRow(g.supabase, g.userId, body)
  if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 })

  const { data, error } = await g.supabase
    .from('hd_quotes')
    .insert({ ...r.cols, user_id: g.userId, status: 'draft', is_autosave: true, quote_number: null, public_token: null })
    .select('id, quote_number, is_autosave, created_at')
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ draft: data }, { status: 201 })
}
