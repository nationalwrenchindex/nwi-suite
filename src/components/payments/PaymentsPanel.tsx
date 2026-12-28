'use client'

// Record and list money received against a work order or an invoice (migration 203).
// One component for LD and HD, work orders and invoices.
//
//   * The amount is pre-filled with the diagnostic fee when the document has one and
//     nothing is recorded yet - one tap for the common case. It is stored exactly as
//     typed: no tax is computed on it.
//   * No edit, no delete. A mistake is reversed: a new negative row. The panel says so.
//   * A receipt is never sent on a checkbox alone. "Email a receipt" (on by default) opens
//     the receipt as the customer will see it, and nothing goes until Send is pressed.
//
// The staff screen ALWAYS shows this panel (it is how a payment gets recorded). What the
// CUSTOMER sees - the Payments section on the invoice - prints only when rows exist.

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { PAYMENT_METHODS, type PaymentRow, type PaymentsSummary } from '@/lib/payments'
import { localTodayISO } from '@/lib/date-only'

interface Props {
  doc: 'work_order' | 'invoice'
  kind: 'ld' | 'hd'
  id: string
  /** Called after a payment or reversal is recorded, so the page can re-read its totals. */
  onChange?: () => void
}
interface Loaded {
  payments: PaymentRow[]
  summary: PaymentsSummary | null
  prefill_amount: string
  closed_reason: string | null
  customer_email: string | null
}
interface Receipt { paymentId: string; from: string; to: string; subject: string; lines: Array<[string, string]> }

const c = {
  card: { background: 'var(--hd-card, #111827)', border: '1px solid var(--hd-border, #374151)' },
  inner: { background: 'var(--hd-inner, #1f2937)', border: '1px solid var(--hd-border, #374151)' },
  muted: { color: 'var(--hd-text-muted, #9ca3af)' },
  faint: { color: 'var(--hd-text-faint, #6b7280)' },
  pos: { color: 'var(--hd-positive, #22c55e)' },
  neg: { color: 'var(--hd-negative, #ef4444)' },
}
const input = 'w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/30 outline-none'
const money = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export default function PaymentsPanel({ doc, kind, id, onChange }: Props) {
  const [data, setData] = useState<Loaded | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({ amount: '', paid_at: localTodayISO(), method: 'Cash', reference: '', note: '' })
  const [emailReceipt, setEmailReceipt] = useState(true)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const router = useRouter()
  // The page's own totals (Payments received / Balance due) are server-rendered.
  const changed = () => { onChange?.(); router.refresh() }

  const load = useCallback(async () => {
    const res = await fetch(`/api/payments?doc=${doc}&kind=${kind}&id=${id}`, { cache: 'no-store' })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { setErr(json.error ?? 'Could not read payments.'); return null }
    setData(json as Loaded); setErr(null)
    return json as Loaded
  }, [doc, kind, id])
  useEffect(() => { void load() }, [load])

  const startRecord = () => {
    setForm(f => ({ ...f, amount: data?.prefill_amount ?? '', paid_at: localTodayISO(), reference: '', note: '' }))
    setEmailReceipt(true); setOpen(true); setNotice(null); setErr(null)
  }

  async function openReceipt(paymentId: string, fallbackTo: string | null) {
    const res = await fetch(`/api/payments/${paymentId}/receipt`, { cache: 'no-store' })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) { setErr(j.error ?? 'Could not build the receipt.'); return }
    setReceipt({ paymentId, from: j.from, to: j.to ?? fallbackTo ?? '', subject: j.subject, lines: j.lines })
  }

  async function record() {
    setBusy(true); setErr(null)
    try {
      const res = await fetch('/api/payments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doc, kind, id, ...form }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error ?? 'The payment was not recorded.'); return }
      setOpen(false)
      setNotice(`Recorded ${money(Number(j.payment.amount))}.`)
      await load(); changed()
      if (emailReceipt) await openReceipt(String(j.payment.id), data?.customer_email ?? null)
    } finally { setBusy(false) }
  }

  async function reverse(p: PaymentRow) {
    if (!window.confirm(`Reverse the ${money(p.amount)} payment of ${p.paid_at}? A reversing entry is added; the original stays on record.`)) return
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/payments/${p.id}/reverse`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paid_at: localTodayISO() }) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error ?? 'Could not reverse it.'); return }
      setNotice(`Reversed ${money(p.amount)}.`)
      await load(); changed()
    } finally { setBusy(false) }
  }

  async function sendReceipt() {
    if (!receipt) return
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/payments/${receipt.paymentId}/receipt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: receipt.to }) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error ?? 'The receipt did not send.'); return }
      setReceipt(null); setNotice(`Receipt sent to ${j.to}.`)
      await load()
    } finally { setBusy(false) }
  }

  const s = data?.summary ?? null
  return (
    <section data-testid="payments-panel" className="rounded-xl p-4 space-y-3 print:hidden" style={c.card}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-white text-sm tracking-wider uppercase">Payments</h3>
        {data && !data.closed_reason && !open && (
          <button type="button" data-testid="payment-record-open" onClick={startRecord} disabled={busy}
            className="px-4 rounded-lg text-sm font-semibold text-white" style={{ background: '#16a34a', minHeight: 44 }}>
            Record payment
          </button>
        )}
      </div>
      {data?.closed_reason && <p className="text-xs" style={c.muted}>{data.closed_reason}</p>}
      {notice && <p className="text-sm" style={c.pos}>{notice}</p>}
      {err && <p className="text-sm" style={c.neg}>{err}</p>}

      {s ? (
        <div className="space-y-1">
          {s.lines.map(l => (
            <div key={l.id} data-testid="payment-row" className="flex flex-wrap items-center justify-between gap-2 text-sm py-1.5 border-t" style={{ borderColor: 'var(--hd-border, #374151)' }}>
              <span className="text-white">
                {l.paid_at} · {l.method ?? 'Not stated'}{l.reference ? ` · ${l.reference}` : ''}
                {l.isReversal && <span style={c.muted}> · reversal</span>}
                {l.reversed && <span style={c.muted}> · reversed</span>}
                {l.note && !l.isReversal && <span className="block text-xs" style={c.faint}>{l.note}</span>}
                {l.receipt_sent_at && <span className="block text-xs" style={c.faint}>Receipt sent {l.receipt_sent_at.slice(0, 10)}</span>}
              </span>
              <span className="flex items-center gap-3">
                <span className="font-mono font-semibold" style={l.amount < 0 ? c.neg : c.pos}>{money(l.amount)}</span>
                {!l.isReversal && !l.reversed && (
                  <>
                    {!l.receipt_sent_at && <button type="button" onClick={() => openReceipt(l.id, data?.customer_email ?? null)} className="text-xs underline" style={c.muted}>Receipt</button>}
                    <button type="button" data-testid="payment-reverse" onClick={() => reverse(l)} disabled={busy} className="text-xs underline" style={c.muted}>Reverse</button>
                  </>
                )}
              </span>
            </div>
          ))}
          <div className="flex justify-between text-sm pt-2 border-t" style={{ borderColor: 'var(--hd-border, #374151)' }}>
            <span style={c.muted}>Received</span><span className="font-mono text-white">{money(s.received)}</span>
          </div>
          {/* A work order's running total is not a bill yet, so it shows what was
              received; the balance belongs to the invoice the payments carry to. */}
          {doc === 'invoice' ? (
            <div className="flex justify-between text-sm font-bold">
              <span className="text-white">Balance due</span><span data-testid="payments-balance" className="font-mono text-white">{money(s.balance)}</span>
            </div>
          ) : (
            <p className="text-xs" style={c.faint}>Carried to the invoice when this work order is billed, and taken off its balance.</p>
          )}
        </div>
      ) : data && <p className="text-xs" style={c.faint}>Nothing recorded. A deposit or diagnostic fee taken before the job is billed goes here.</p>}

      {open && (
        <div data-testid="payment-form" className="rounded-lg p-3 space-y-3" style={c.inner}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block"><span className="block text-xs mb-1" style={c.faint}>Amount *</span>
              <input name="payment_amount" inputMode="decimal" value={form.amount} onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} placeholder="0.00" className={input} style={c.inner} />
              {data?.prefill_amount && form.amount === data.prefill_amount && <span className="block text-xs mt-1" style={c.faint}>The diagnostic fee. Recorded as is - tax settles on the final invoice.</span>}
            </label>
            <label className="block"><span className="block text-xs mb-1" style={c.faint}>Date</span>
              <input type="date" value={form.paid_at} onChange={e => setForm(f => ({ ...f, paid_at: e.target.value }))} className={input} style={c.inner} />
            </label>
            <label className="block"><span className="block text-xs mb-1" style={c.faint}>Method</span>
              <select value={form.method} onChange={e => setForm(f => ({ ...f, method: e.target.value }))} className={input} style={c.inner}>
                {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
            <label className="block"><span className="block text-xs mb-1" style={c.faint}>Reference</span>
              <input value={form.reference} onChange={e => setForm(f => ({ ...f, reference: e.target.value }))} placeholder="Check #, last 4, ..." className={input} style={c.inner} />
            </label>
          </div>
          <label className="block"><span className="block text-xs mb-1" style={c.faint}>Note</span>
            <input value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} placeholder="Optional" className={input} style={c.inner} />
          </label>
          <label className="flex items-center gap-2 text-sm text-white">
            <input type="checkbox" checked={emailReceipt} onChange={e => setEmailReceipt(e.target.checked)} />
            Email a receipt (you will see it before it sends)
          </label>
          <p className="text-xs" style={c.faint}>A recorded payment cannot be edited or deleted. If it is wrong, reverse it and record it again.</p>
          <div className="flex gap-2">
            <button type="button" data-testid="payment-save" onClick={record} disabled={busy || !form.amount}
              className="px-4 rounded-lg text-sm font-semibold text-white" style={{ background: '#16a34a', minHeight: 44, opacity: busy || !form.amount ? 0.5 : 1 }}>
              {busy ? 'Saving...' : 'Save payment'}
            </button>
            <button type="button" onClick={() => setOpen(false)} className="px-4 rounded-lg text-sm text-white" style={{ ...c.inner, minHeight: 44 }}>Cancel</button>
          </div>
        </div>
      )}

      {receipt && (
        <div data-testid="receipt-preview" className="rounded-lg p-3 space-y-2" style={{ ...c.inner, borderColor: '#16a34a' }}>
          <p className="text-xs uppercase tracking-wider font-semibold" style={c.muted}>Receipt - check it before it sends</p>
          <p className="text-xs" style={c.faint}>From: {receipt.from}</p>
          <p className="text-xs" style={c.faint}>Subject: {receipt.subject}</p>
          <div className="text-sm text-white space-y-0.5">
            {receipt.lines.map(([k, v]) => <div key={k}><span style={c.muted}>{k}: </span>{v}</div>)}
          </div>
          <label className="block"><span className="block text-xs mb-1" style={c.faint}>Send to</span>
            <input type="email" value={receipt.to} onChange={e => setReceipt(r => (r ? { ...r, to: e.target.value } : r))} placeholder="customer@example.com" className={input} style={c.inner} />
          </label>
          <div className="flex gap-2">
            <button type="button" data-testid="receipt-send" onClick={sendReceipt} disabled={busy || !receipt.to}
              className="px-4 rounded-lg text-sm font-semibold text-white" style={{ background: '#16a34a', minHeight: 44, opacity: busy || !receipt.to ? 0.5 : 1 }}>
              Send receipt
            </button>
            <button type="button" onClick={() => setReceipt(null)} className="px-4 rounded-lg text-sm text-white" style={{ ...c.inner, minHeight: 44 }}>Don&apos;t send</button>
          </div>
        </div>
      )}
    </section>
  )
}
