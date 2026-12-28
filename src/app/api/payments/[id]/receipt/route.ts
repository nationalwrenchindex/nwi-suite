// GET  /api/payments/[id]/receipt          what the receipt will say, and to whom - shown
//                                          to the tech BEFORE anything sends
// POST /api/payments/[id]/receipt { to }   sends it, then stamps receipt_sent_at
//
// Never sent on a checkbox alone: the record form's "email a receipt" toggle only opens
// this preview, and the tech presses Send. receipt_sent_at is stamped only after the mail
// provider accepts it. The From header carries the shop's business name (lib/email-from).

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { receiptContent, diagnosticFeeSatisfied } from '@/lib/payments'
import { loadPaymentDoc, type PaymentDoc } from '@/lib/payments-server'
import { senderFrom } from '@/lib/email-from'
import { getContactSuppression } from '@/lib/customer-contact'

export const dynamic = 'force-dynamic'

const RECEIPT_FROM = process.env.INVOICE_FROM_EMAIL ?? 'invoices@nationalwrenchindex.com'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

async function build(id: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as const
  const { data: p } = await supabase.from('payments')
    .select('id, amount, paid_at, method, reference, note, receipt_sent_at, reverses_id, created_at, work_order_kind, work_order_id, invoice_kind, invoice_id')
    .eq('id', id).eq('user_id', user.id).maybeSingle()
  if (!p) return { error: NextResponse.json({ error: 'Not found' }, { status: 404 }) } as const
  if (p.reverses_id || Number(p.amount) <= 0) return { error: NextResponse.json({ error: 'A reversal has no receipt.' }, { status: 409 }) } as const
  const doc: PaymentDoc | null = p.invoice_id
    ? await loadPaymentDoc(supabase, user.id, 'invoice', p.invoice_kind, p.invoice_id)
    : await loadPaymentDoc(supabase, user.id, 'work_order', p.work_order_kind, p.work_order_id)
  if (!doc) return { error: NextResponse.json({ error: 'The document this payment is on was not found.' }, { status: 404 }) } as const
  const { data: profile } = await supabase.from('profiles').select('business_name').eq('id', user.id).maybeSingle()
  const businessName = (profile?.business_name as string | null) ?? null
  const docLabel = `${doc.type === 'invoice' ? 'invoice' : 'work order'}${doc.number ? ` ${doc.number}` : ''}`
  const isDiag = diagnosticFeeSatisfied(doc.diagnosticFee, [{ ...p, amount: Number(p.amount) }])
  const forWhat = isDiag ? `Diagnostic fee, ${docLabel}` : `Payment on ${docLabel}`
  const content = receiptContent({
    businessName, customerName: doc.customerName, amount: Number(p.amount), paidAt: String(p.paid_at),
    method: p.method, reference: p.reference, forWhat,
  })
  return { supabase, user, p, doc, businessName, content } as const
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const b = await build((await params).id)
  if ('error' in b) return b.error
  return NextResponse.json({
    from: senderFrom(b.businessName, RECEIPT_FROM),
    to: b.doc.customerEmail,
    subject: b.content.subject,
    lines: b.content.lines,
    text: b.content.text,
    receipt_sent_at: b.p.receipt_sent_at,
  })
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const b = await build((await params).id)
  if ('error' in b) return b.error
  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const to = typeof body.to === 'string' ? body.to.trim() : ''
  if (!EMAIL_RE.test(to)) return NextResponse.json({ error: 'Enter the customer\'s email address.' }, { status: 422 })

  const { data: docRow } = await b.supabase.from(b.doc.type === 'invoice' ? (b.doc.kind === 'hd' ? 'hd_invoices' : 'invoices') : (b.doc.kind === 'hd' ? 'hd_work_orders' : 'work_orders'))
    .select('customer_id').eq('id', b.doc.id).maybeSingle()
  const suppression = await getContactSuppression(b.supabase, (docRow?.customer_id as string | null) ?? null)
  if (suppression.no_email) return NextResponse.json({ error: 'This customer has asked not to receive email.' }, { status: 409 })

  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return NextResponse.json({ error: 'Email delivery is not configured on this deployment. The payment is recorded; no receipt was sent.' }, { status: 503 })
  try {
    const { Resend } = await import('resend')
    const { error } = await new Resend(apiKey).emails.send({
      from: senderFrom(b.businessName, RECEIPT_FROM),
      to, subject: b.content.subject, text: b.content.text,
    })
    if (error) return NextResponse.json({ error: error.message || 'The receipt could not be delivered.' }, { status: 502 })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'The receipt could not be delivered.' }, { status: 502 })
  }
  const sentAt = new Date().toISOString()
  const { error: stampErr } = await b.supabase.from('payments').update({ receipt_sent_at: sentAt }).eq('id', b.p.id).eq('user_id', b.user.id)
  if (stampErr) console.error('[payments receipt] sent but not stamped:', stampErr.message)
  return NextResponse.json({ ok: true, to, receipt_sent_at: sentAt })
}
