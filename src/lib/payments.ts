// Payments: deposits, diagnostic fees and partial payments (migration 203). PURE - no
// database here; lib/payments-server.ts reads and writes.
//
// THE RULES, AND WHERE EACH ONE IS HELD
//   append-only                     203: no DELETE grant, no policy; UPDATE granted on the
//                                   re-point and receipt columns only. A mistake is a
//                                   REVERSAL: a new row, negative amount, reverses_id set.
//   one reversal per payment        203 unique index payments_one_reversal_each
//   recorded exactly as entered     parsePaymentInput: no tax is computed, added or taken
//                                   off. Brock (Dec 28): techs collect the bare fee up
//                                   front; tax settles at the end on the full amount.
//   balance derived, never stored   balanceDue() at read time. No trigger, no column.
//   carried at convert, not copied  payments-server repointToInvoice moves the row to the
//                                   invoice; a copy would count the money twice.
//
// THE SAFETY PROPERTY: a document with NO payment rows renders exactly as it does today.
// paymentsSummary() returns null for an empty list, and every render site prints nothing
// at all for null - no empty Payments section, no Balance Due line repeating the total.

export type DocKind = 'ld' | 'hd'
export type DocType = 'work_order' | 'invoice'

export interface PaymentRow {
  id: string
  amount: number
  paid_at: string
  method: string | null
  reference: string | null
  note: string | null
  receipt_sent_at: string | null
  reverses_id: string | null
  created_at: string
}

export const PAYMENT_METHODS = ['Cash', 'Check', 'Card', 'ACH / transfer', 'Zelle', 'Other'] as const

const cents = (n: number) => Math.round(n * 100) / 100

/** A payment's own row is "reversed" when another row names it in reverses_id. */
export function reversedIds(rows: PaymentRow[]): Set<string> {
  return new Set(rows.map(r => r.reverses_id).filter((x): x is string => !!x))
}

/** Net received: every row summed, reversals included (they are negative). */
export function netReceived(rows: PaymentRow[]): number {
  return cents(rows.reduce((s, r) => s + Number(r.amount), 0))
}

/** Payments still standing: not themselves reversals, and not reversed. */
export function livePayments(rows: PaymentRow[]): PaymentRow[] {
  const gone = reversedIds(rows)
  return rows.filter(r => !r.reverses_id && !gone.has(r.id))
}

export function balanceDue(total: number, rows: PaymentRow[]): number {
  return cents(Number(total) - netReceived(rows))
}

export interface PaymentsSummary {
  total: number
  received: number
  balance: number
  /** Every row, oldest first, each marked if it reverses or was reversed. */
  lines: Array<PaymentRow & { reversed: boolean; isReversal: boolean }>
}

/** Null when there are no payment rows at all - the render sites then print nothing. */
export function paymentsSummary(total: number, rows: PaymentRow[] | null | undefined): PaymentsSummary | null {
  if (!rows || rows.length === 0) return null
  const gone = reversedIds(rows)
  const lines = [...rows]
    .sort((a, b) => (a.paid_at === b.paid_at ? a.created_at.localeCompare(b.created_at) : a.paid_at.localeCompare(b.paid_at)))
    .map(r => ({ ...r, reversed: gone.has(r.id), isReversal: !!r.reverses_id }))
  return { total: cents(Number(total)), received: netReceived(rows), balance: balanceDue(total, rows), lines }
}

/**
 * The diagnostic fee line is marked satisfied when a standing payment of exactly that
 * amount exists. Payments carry no line link (203 has none), so the match is on the
 * figure the tech was offered in one tap. A different typed figure satisfies nothing
 * line-by-line; it still reduces the balance.
 */
export function diagnosticFeeSatisfied(fee: number | null | undefined, rows: PaymentRow[] | null | undefined): boolean {
  const f = cents(Number(fee ?? 0))
  if (!(f > 0) || !rows?.length) return false
  return livePayments(rows).some(r => cents(Number(r.amount)) === f)
}

/** The one-tap figure: the diagnostic fee, while nothing has been recorded. Else blank. */
export function prefillAmount(fee: number | null | undefined, rows: PaymentRow[] | null | undefined): string {
  const f = cents(Number(fee ?? 0))
  if (!(f > 0)) return ''
  if ((rows ?? []).length > 0) return ''
  return f.toFixed(2)
}

export interface PaymentInput { amount: number; paid_at: string; method: string | null; reference: string | null; note: string | null }

/** Validates a typed payment. The amount is kept to the cent EXACTLY as entered. */
export function parsePaymentInput(body: Record<string, unknown>, today: string): PaymentInput | { error: string } {
  const raw = typeof body.amount === 'number' ? String(body.amount) : String(body.amount ?? '').trim().replace(/^\$/, '').replace(/,/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return { error: 'Amount must be a figure above zero, to the cent.' }
  const amount = Number(raw)
  if (!(amount > 0)) return { error: 'Amount must be above zero. To take a payment back, reverse it.' }
  if (amount > 99999999.99) return { error: 'That amount is too large.' }
  const paidRaw = typeof body.paid_at === 'string' && body.paid_at.trim() ? body.paid_at.trim() : today
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidRaw)) return { error: 'Date must be YYYY-MM-DD.' }
  const t = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)
  return { amount, paid_at: paidRaw, method: t(body.method, 40), reference: t(body.reference, 80), note: t(body.note, 300) }
}

/** What the receipt says, shown to the tech before it sends and used as the email body. */
export interface ReceiptContent { subject: string; lines: Array<[string, string]>; text: string }

export function receiptContent(p: {
  businessName: string | null; customerName: string | null; amount: number; paidAt: string
  method: string | null; reference: string | null; forWhat: string
}): ReceiptContent {
  const shop = (p.businessName ?? '').trim() || 'Your service provider'
  const amt = `$${cents(p.amount).toFixed(2)}`
  const lines: Array<[string, string]> = [
    ['Amount', amt],
    ['Date', p.paidAt],
    ['Method', p.method ?? 'Not stated'],
    ...(p.reference ? [['Reference', p.reference] as [string, string]] : []),
    ['For', p.forWhat],
  ]
  const greet = p.customerName?.trim() ? `${p.customerName.trim()},` : 'Hello,'
  const text = [
    greet, '',
    `${shop} received your payment of ${amt}. Thank you.`, '',
    ...lines.map(([k, v]) => `${k}: ${v}`), '',
    'This is a receipt for money received. It is not a bill.',
  ].join('\n')
  return { subject: `Payment receipt - ${amt} - ${shop}`, lines, text }
}
