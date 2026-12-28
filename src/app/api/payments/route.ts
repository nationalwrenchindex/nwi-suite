// GET  /api/payments?doc=work_order|invoice&kind=ld|hd&id=<uuid>   the document's payments
// POST /api/payments  { doc, kind, id, amount, paid_at, method, reference, note }
//
// Records money received against an open work order or an invoice (migration 203).
// The amount is stored EXACTLY as entered - no tax is computed on it (lib/payments).
// Never sends anything: a receipt is its own step (/api/payments/[id]/receipt), shown to
// the tech before it goes.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { paymentsSummary, parsePaymentInput, prefillAmount, diagnosticFeeSatisfied } from '@/lib/payments'
import { PAYMENT_COLUMNS, listPayments, loadPaymentDoc, parseDocKind, parseDocType } from '@/lib/payments-server'
import { localTodayISO } from '@/lib/date-only'

export const dynamic = 'force-dynamic'

async function session() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return { supabase, user }
}

export async function GET(req: NextRequest) {
  const { supabase, user } = await session()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const sp = req.nextUrl.searchParams
  const type = parseDocType(sp.get('doc')), kind = parseDocKind(sp.get('kind')), id = sp.get('id') ?? ''
  if (!type || !kind || !id) return NextResponse.json({ error: 'doc, kind and id are required' }, { status: 400 })
  const doc = await loadPaymentDoc(supabase, user.id, type, kind, id)
  if (!doc) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  try {
    const rows = await listPayments(supabase, user.id, type, kind, id)
    return NextResponse.json({
      payments: rows,
      summary: paymentsSummary(doc.total, rows),
      prefill_amount: prefillAmount(doc.diagnosticFee, rows),
      diagnostic_fee: doc.diagnosticFee,
      diagnostic_fee_paid: diagnosticFeeSatisfied(doc.diagnosticFee, rows),
      closed_reason: doc.closedReason,
      customer_email: doc.customerEmail,
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not read payments' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const { supabase, user } = await session()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const type = parseDocType(body.doc), kind = parseDocKind(body.kind), id = typeof body.id === 'string' ? body.id : ''
  if (!type || !kind || !id) return NextResponse.json({ error: 'doc, kind and id are required' }, { status: 400 })
  const doc = await loadPaymentDoc(supabase, user.id, type, kind, id)
  if (!doc) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (doc.closedReason) return NextResponse.json({ error: doc.closedReason }, { status: 409 })
  const input = parsePaymentInput(body, localTodayISO())
  if ('error' in input) return NextResponse.json({ error: input.error }, { status: 422 })

  const pair = type === 'invoice' ? { invoice_kind: kind, invoice_id: id } : { work_order_kind: kind, work_order_id: id }
  const { data, error } = await supabase.from('payments')
    .insert({ user_id: user.id, ...input, ...pair })
    .select(PAYMENT_COLUMNS).single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ payment: { ...data, amount: Number(data.amount) } }, { status: 201 })
}
