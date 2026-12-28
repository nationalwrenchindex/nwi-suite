// POST /api/payments/[id]/reverse  { note? }
//
// A payment is never edited or deleted (migration 203 allows neither). A mistake is
// corrected by a NEW row: the same amount negated, reverses_id set, on the same document.
// A payment can be reversed once (203's unique index); a reversal cannot be reversed.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { PAYMENT_COLUMNS } from '@/lib/payments-server'
import { localTodayISO } from '@/lib/date-only'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { id } = await params
  const body = await req.json().catch(() => ({})) as Record<string, unknown>

  const { data: orig } = await supabase.from('payments')
    .select('id, amount, method, reverses_id, work_order_kind, work_order_id, invoice_kind, invoice_id')
    .eq('id', id).eq('user_id', user.id).maybeSingle()
  if (!orig) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (orig.reverses_id) return NextResponse.json({ error: 'A reversal cannot itself be reversed. Record the payment again instead.' }, { status: 409 })

  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 300) : 'Reversal'
  const { data, error } = await supabase.from('payments').insert({
    user_id: user.id,
    amount: -Math.abs(Number(orig.amount)),
    paid_at: typeof body.paid_at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.paid_at) ? body.paid_at : localTodayISO(),
    method: orig.method, reference: null, note,
    reverses_id: orig.id,
    work_order_kind: orig.work_order_kind, work_order_id: orig.work_order_id,
    invoice_kind: orig.invoice_kind, invoice_id: orig.invoice_id,
  }).select(PAYMENT_COLUMNS).single()
  if (error) {
    if (error.code === '23505') return NextResponse.json({ error: 'This payment has already been reversed.' }, { status: 409 })
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  return NextResponse.json({ payment: { ...data, amount: Number(data.amount) } }, { status: 201 })
}
