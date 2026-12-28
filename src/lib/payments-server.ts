// Server side of payments (migration 203). Every read and write goes through the
// SIGNED-IN USER's client, so row level security and 203's column grants hold: a user
// can insert and read their own rows, re-point them and stamp a receipt - and nothing
// else. There is no edit and no delete here because the database allows neither.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { DocKind, DocType, PaymentRow } from './payments'

export const PAYMENT_COLUMNS = 'id, amount, paid_at, method, reference, note, receipt_sent_at, reverses_id, created_at'

const TABLE: Record<DocType, Record<DocKind, string>> = {
  work_order: { ld: 'work_orders', hd: 'hd_work_orders' },
  invoice:    { ld: 'invoices',    hd: 'hd_invoices' },
}

export interface PaymentDoc {
  type: DocType
  kind: DocKind
  id: string
  number: string | null
  total: number
  diagnosticFee: number
  customerName: string | null
  customerEmail: string | null
  /** An invoice that is void, or a work order already billed or cancelled, takes no new payment. */
  closedReason: string | null
}

export const parseDocType = (v: unknown): DocType | null => (v === 'work_order' || v === 'invoice' ? v : null)
export const parseDocKind = (v: unknown): DocKind | null => (v === 'ld' || v === 'hd' ? v : null)

/** The document, read as this user - null when it is not theirs. */
export async function loadPaymentDoc(sb: SupabaseClient, userId: string, type: DocType, kind: DocKind, id: string): Promise<PaymentDoc | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const table = TABLE[type][kind]
  const { data } = await sb.from(table).select('*').eq('id', id).eq('user_id', userId).maybeSingle()
  if (!data) return null
  const d = data as Record<string, unknown>
  const num = (v: unknown) => (v == null || v === '' ? 0 : Number(v))
  const total = type === 'invoice' ? num(d.total) : kind === 'ld' ? num(d.grand_total) : num(d.total_amount)
  let customerName = (d.customer_name as string | null) ?? null
  let customerEmail = (d.customer_email as string | null) ?? null
  if ((!customerName || !customerEmail) && typeof d.customer_id === 'string') {
    const { data: c } = await sb.from('customers').select('first_name, last_name, company_name, email').eq('id', d.customer_id).maybeSingle()
    if (c) {
      customerName ??= [c.first_name, c.last_name].filter(Boolean).join(' ') || (c.company_name as string | null) || null
      customerEmail ??= (c.email as string | null) ?? null
    }
  }
  const status = String(d.status ?? '').toLowerCase()
  const closedReason =
    type === 'invoice' ? (status === 'void' || status === 'voided' ? 'This invoice is void.' : null)
    : status === 'cancelled' ? 'This work order is cancelled.'
    : status === 'invoiced' || d.converted_invoice_id ? 'This work order has been billed - record the payment on its invoice.'
    : status === 'draft' || d.is_autosave === true ? 'Save the work order before recording a payment on it.'
    : null
  return {
    type, kind, id,
    number: (type === 'invoice' ? d.invoice_number : d.work_order_number) as string | null ?? null,
    total,
    diagnosticFee: kind === 'hd' ? num(d.diagnostic_fee) : 0,
    customerName, customerEmail, closedReason,
  }
}

const pairFilter = (type: DocType): readonly [string, string] => (type === 'invoice' ? ['invoice_kind', 'invoice_id'] : ['work_order_kind', 'work_order_id'])

export async function listPayments(sb: SupabaseClient, userId: string, type: DocType, kind: DocKind, id: string): Promise<PaymentRow[]> {
  const [kc, ic] = pairFilter(type)
  const { data, error } = await sb.from('payments').select(PAYMENT_COLUMNS)
    .eq('user_id', userId).eq(kc, kind).eq(ic, id)
    .order('paid_at', { ascending: true }).order('created_at', { ascending: true })
  if (error) throw new Error(error.message)
  return (data ?? []).map(r => ({ ...r, amount: Number(r.amount) })) as PaymentRow[]
}

/**
 * Payments for many invoices at once (Outstanding). Missing table -> empty map, so a
 * deploy that races its migration reads every balance as the total, exactly as today.
 */
export async function paymentsByInvoice(sb: SupabaseClient, userId: string, kind: DocKind): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('payments').select('invoice_id, amount')
      .eq('user_id', userId).eq('invoice_kind', kind).order('id').range(from, from + 999)
    if (error) return out
    for (const r of data ?? []) out.set(String(r.invoice_id), Math.round(((out.get(String(r.invoice_id)) ?? 0) + Number(r.amount)) * 100) / 100)
    if ((data ?? []).length < 1000) return out
  }
}

/**
 * At convert: every payment taken on the work order MOVES to the invoice - the same rows,
 * re-pointed, never copied, so the money counts once. Best-effort after the invoice is
 * written, like the other post-insert steps: a failure is logged and leaves the payments
 * on the work order, where they still show and nothing is lost or doubled.
 */
export async function repointToInvoice(sb: SupabaseClient, userId: string, kind: DocKind, workOrderId: string, invoiceId: string): Promise<number> {
  const { data, error } = await sb.from('payments')
    .update({ work_order_kind: null, work_order_id: null, invoice_kind: kind, invoice_id: invoiceId })
    .eq('user_id', userId).eq('work_order_kind', kind).eq('work_order_id', workOrderId)
    .select('id')
  if (error) {
    // 42P01: 203 not applied - there can be no payments to move.
    if (error.code !== '42P01') console.error(`[payments] re-point ${kind} WO ${workOrderId} -> invoice ${invoiceId} failed:`, error.message)
    return 0
  }
  return (data ?? []).length
}

/** True when the document has payment rows - a delete must not orphan money received. */
export async function hasPayments(sb: SupabaseClient, userId: string, type: DocType, kind: DocKind, id: string): Promise<boolean> {
  const [kc, ic] = pairFilter(type)
  const { count, error } = await sb.from('payments').select('id', { count: 'exact', head: true })
    .eq('user_id', userId).eq(kc, kind).eq(ic, id)
  if (error) return false
  return (count ?? 0) > 0
}
