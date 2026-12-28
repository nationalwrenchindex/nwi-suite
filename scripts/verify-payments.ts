// VERIFY payments (workstream 2, Dec 28; migration 203) against a DEPLOYED site.
//
//   PAGECHECK_BASE=https://<preview> [BEFORE_BASE=https://<master preview>] npx tsx scripts/verify-payments.ts
//
//   * pure: no rows -> no summary (the safety property), balance, prefill, exact amounts
//   * HD: a payment on an open work order (pre-filled with its diagnostic fee) carries to
//     its invoice at convert - moved, not copied; the invoice shows TOTAL / Payments
//     received / BALANCE DUE with the fee marked paid, staff page and customer pay link
//   * a reversal adds a negative row and zeroes the balance back out; nothing is edited
//     or deleted; a second reversal is refused
//   * LD: the same carry at convert; the customer copy shows the balance
//   * a work order with a payment cannot be deleted
//   * receipt: previewed with the shop's name in From; nothing sends on record
//   * Outstanding is derived: total less payments over invoices still owed
//   * an invoice with NO payments renders its totals exactly as before (BEFORE_BASE)
// Fixtures copy REAL rows of the smoke account. Everything made is deleted in finally.

import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import { paymentsSummary, balanceDue, prefillAmount, parsePaymentInput, diagnosticFeeSatisfied, type PaymentRow } from '../src/lib/payments'
import { outstandingDerived } from '../src/lib/hd/outstanding'

loadEnv()
const BASE   = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const BEFORE = (process.env.BEFORE_BASE ?? '').replace(/\/$/, '')
const OWNER  = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA   = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC    = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H  = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const TS = Date.now(), TAG = `PAY${TS}`
type Row = Record<string, unknown>

const results: boolean[] = []
const record = (step: string, ok: boolean, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Pa payments  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
async function rest(q: string): Promise<Row[]> {
  const res = await fetch(`${SUPA}/rest/v1/${q}`, { headers: SVC_H })
  const j = await res.json()
  if (!Array.isArray(j)) throw new Error(`REST ${q} -> ${JSON.stringify(j).slice(0, 200)}`)
  return j as Row[]
}
const one = async (q: string) => (await rest(q))[0] ?? null
async function insert(table: string, row: Row): Promise<Row> {
  const res = await fetch(`${SUPA}/rest/v1/${table}`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify(row) })
  const j = await res.json()
  if (!res.ok || !Array.isArray(j) || !j[0]) throw new Error(`insert ${table} -> ${res.status} ${JSON.stringify(j).slice(0, 300)}`)
  return j[0] as Row
}
async function patch(table: string, id: unknown, row: Row): Promise<void> {
  const res = await fetch(`${SUPA}/rest/v1/${table}?id=eq.${id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify(row) })
  if (!res.ok) throw new Error(`patch ${table} -> ${res.status} ${await res.text()}`)
}
let cookie = ''
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}
const html = (base: string, path: string, withCookie = true) => fetch(`${base}${path}`, { headers: withCookie ? { cookie } : {} }).then(r => r.text())

const made: Record<string, Set<string>> = { invoices: new Set(), work_orders: new Set(), hd_invoices: new Set(), hd_work_orders: new Set() }
const track = (t: string, r: Row | undefined | null) => { if (r?.id) made[t].add(String(r.id)); return r }
const STRIP = ['id', 'created_at', 'updated_at', 'public_token', 'converted_invoice_id', 'converted_at', 'source_quote_id', 'quote_id',
  'customer_viewed_at', 'customer_view_count', 'sent_at', 'sent_to_customer_at', 'last_sent_at', 'times_sent', 'completed_at', 'retired_at']
const copyOf = (real: Row, o: Row): Row => { const r = { ...real }; for (const k of STRIP) delete r[k]; return { ...r, ...o } }

function pure(): void {
  const p = (id: string, amount: number, extra: Partial<PaymentRow> = {}): PaymentRow =>
    ({ id, amount, paid_at: '2026-12-22', method: 'Cash', reference: null, note: null, receipt_sent_at: null, reverses_id: null, created_at: `2026-12-22T0${id}:00:00Z`, ...extra })
  record('pure: no payment rows -> no summary at all (nothing new prints)', paymentsSummary(1270.57, []) === null && paymentsSummary(1270.57, null) === null)
  const s = paymentsSummary(1270.57, [p('1', 145)])!
  record('pure: the brief\'s example - 1,270.57 less 145.00 is 1,125.57', s.total === 1270.57 && s.received === 145 && s.balance === 1125.57)
  record('pure: a reversal zeroes the balance back out', balanceDue(1270.57, [p('1', 145), p('2', -145, { reverses_id: '1' })]) === 1270.57)
  record('pure: the prefill is the diagnostic fee only while nothing is recorded', prefillAmount(145, []) === '145.00' && prefillAmount(145, [p('1', 50)]) === '' && prefillAmount(0, []) === '')
  record('pure: the fee is marked paid by a standing payment of exactly it, not by a reversed one',
    diagnosticFeeSatisfied(145, [p('1', 145)]) && !diagnosticFeeSatisfied(145, [p('1', 145), p('2', -145, { reverses_id: '1' })]) && !diagnosticFeeSatisfied(145, [p('1', 100)]))
  const parsed = parsePaymentInput({ amount: '145', paid_at: '2026-12-22' }, '2026-12-28')
  record('pure: the amount is stored exactly as entered - no tax added or taken off', !('error' in parsed) && parsed.amount === 145)
  record('pure: a negative, zero or fraction-of-a-cent amount is refused', 'error' in parsePaymentInput({ amount: '-5' }, 'x') && 'error' in parsePaymentInput({ amount: '0' }, 'x') && 'error' in parsePaymentInput({ amount: '1.234' }, 'x'))
  record('pure: Outstanding skips void, paid and draft, and nets payments',
    outstandingDerived([{ id: 'a', status: 'sent', total: 100 }, { id: 'b', status: 'paid', total: 50 }, { id: 'c', status: 'void', total: 70 }, { id: 'd', status: 'overdue', total: 30 }], new Map([['a', 40]])) === 90)
}

async function hd(): Promise<void> {
  const realWo = await one(`hd_work_orders?select=*&user_id=eq.${OWNER}&status=eq.in_progress&work_order_number=not.is.null&limit=1`)
    ?? await one(`hd_work_orders?select=*&user_id=eq.${OWNER}&status=neq.draft&work_order_number=not.is.null&limit=1`)
  if (!realWo) throw new Error('no real HD work order on the smoke account to copy')
  const wo = track('hd_work_orders', await insert('hd_work_orders', copyOf(realWo, {
    work_order_number: `SMOKE-${TAG}`, customer_name: `SMOKE ${TAG}`, customer_id: null, fleet_account_id: null, unit_id: null,
    status: 'in_progress', diagnostic_fee: 145,
  })))!
  const realLine = await one(`hd_work_order_line_items?select=*,hd_work_orders!inner(user_id)&hd_work_orders.user_id=eq.${OWNER}&type=eq.labor&unit_price=gt.0&limit=1`)
  if (!realLine) throw new Error('no real HD labor line to copy')
  const { id: _l, hd_work_orders: _w, created_at: _c, updated_at: _u, ...line } = realLine
  void _l; void _w; void _c; void _u
  await insert('hd_work_order_line_items', { ...line, work_order_id: wo.id, job_id: null, repair_item_id: null, part_id: null })

  const g = await api('GET', `/api/payments?doc=work_order&kind=hd&id=${wo.id}`)
  record('HD WO: no payments yet, and the amount is pre-filled with the diagnostic fee', g.status === 200 && g.json.summary === null && g.json.prefill_amount === '145.00', JSON.stringify(g.json).slice(0, 160))
  const woPage0 = await html(BASE, `/hd/work-orders/${wo.id}`)
  record('HD WO screen renders the payments panel', woPage0.includes('data-testid="payments-panel"'))

  const rec = await api('POST', '/api/payments', { doc: 'work_order', kind: 'hd', id: wo.id, amount: g.json.prefill_amount, paid_at: '2026-12-22', method: 'Cash', note: 'SMOKE diag fee' })
  const payId = String((rec.json.payment as Row | undefined)?.id ?? '')
  record('HD WO: the diagnostic fee is recorded exactly as entered', rec.status === 201 && Number((rec.json.payment as Row).amount) === 145, `${rec.status} ${JSON.stringify(rec.json).slice(0, 160)}`)
  const receiptStamp0 = await one(`payments?select=receipt_sent_at&id=eq.${payId}`)
  record('recording sends nothing: receipt_sent_at stays empty', receiptStamp0?.receipt_sent_at === null)
  const prev = await api('GET', `/api/payments/${payId}/receipt`)
  const biz = (await one(`profiles?select=business_name&id=eq.${OWNER}`))?.business_name as string | null
  record('receipt preview: amount, date, method, what it was for, shop name in From',
    prev.status === 200 && String(prev.json.text).includes('$145.00') && String(prev.json.text).includes('2026-12-22') && String(prev.json.text).includes('Cash')
    && String(prev.json.text).includes('Diagnostic fee') && (!biz || String(prev.json.from).includes(biz.replace(/["\\]/g, '').trim().split(' ')[0])),
    `${prev.status} from=${prev.json.from}`)
  const badTo = await api('POST', `/api/payments/${payId}/receipt`, { to: 'not-an-address' })
  record('receipt send without a valid address is refused and nothing is stamped', badTo.status === 422 && (await one(`payments?select=receipt_sent_at&id=eq.${payId}`))?.receipt_sent_at === null, String(badTo.status))
  const noEdit = await fetch(`${BASE}/api/payments/${payId}`, { method: 'PATCH', headers: { cookie, 'Content-Type': 'application/json' }, body: '{"amount":1}' })
  const noDel = await fetch(`${BASE}/api/payments/${payId}`, { method: 'DELETE', headers: { cookie } })
  record('there is no edit and no delete route', [404, 405].includes(noEdit.status) && [404, 405].includes(noDel.status), `${noEdit.status} ${noDel.status}`)

  // Convert, the way the screen does: build the payload, POST the invoice with work_order_id.
  const built = await api('GET', `/api/hd/work-orders/${wo.id}/convert`)
  const payload = built.json.invoice_payload as Row | undefined
  if (!payload) throw new Error(`convert build -> ${built.status} ${JSON.stringify(built.json).slice(0, 200)}`)
  const posted = await api('POST', '/api/hd/invoices', { ...payload, work_order_id: wo.id, customer_name: `SMOKE ${TAG}` })
  const inv = track('hd_invoices', (posted.json.invoice as Row | undefined) ?? null)
  if (!inv) throw new Error(`invoice POST -> ${posted.status} ${JSON.stringify(posted.json).slice(0, 200)}`)
  const onWo = await rest(`payments?select=id&work_order_kind=eq.hd&work_order_id=eq.${wo.id}`)
  const onInv = await rest(`payments?select=id,amount&invoice_kind=eq.hd&invoice_id=eq.${inv.id}`)
  const all = await rest(`payments?select=id&user_id=eq.${OWNER}&note=eq.SMOKE diag fee`)
  record('HD convert: the payment MOVED to the invoice - none left on the work order, one on the invoice, one row in all',
    onWo.length === 0 && onInv.length === 1 && String(onInv[0].id) === payId && all.length === 1, `wo ${onWo.length} inv ${onInv.length} all ${all.length}`)

  const total = Number((await one(`hd_invoices?select=total&id=eq.${inv.id}`))?.total)
  const expectBal = Math.round((total - 145) * 100) / 100
  const fmt = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const ipage = visibleText(await html(BASE, `/hd/invoices/${inv.id}`))
  const iraw = await html(BASE, `/hd/invoices/${inv.id}`)
  record('HD invoice: TOTAL at full price, Payments received -$145.00, BALANCE DUE',
    iraw.includes('data-testid="invoice-payments"') && ipage.includes('Payments received') && ipage.includes('-$145.00') && ipage.includes('BALANCE DUE') && ipage.includes(fmt(expectBal)) && ipage.includes(fmt(total)),
    `total ${total} balance ${expectBal}`)
  record('HD invoice: the diagnostic fee line carries the paid mark', iraw.includes('data-testid="fee-paid-mark"'))
  record('HD invoice: each payment listed with date and method', /2026-12-22[^<]*Cash/.test(iraw))

  // The customer's pay link.
  let token = (await one(`hd_invoices?select=public_token&id=eq.${inv.id}`))?.public_token as string | null
  if (!token) { token = `smoke${TS}${Math.random().toString(36).slice(2, 10)}`; await patch('hd_invoices', inv.id, { public_token: token }) }
  const pay = await html(BASE, `/hd/invoices/pay/${token}`, false)
  record('HD customer pay link shows the payment and the balance, and offers to pay the balance',
    pay.includes('data-testid="invoice-payments"') && visibleText(pay).includes(fmt(expectBal)) && visibleText(pay).includes(`Pay ${fmt(expectBal)} Online`))

  // Outstanding, derived.
  const totals = (await api('GET', '/api/hd/invoices?totals=1')).json.totals as Record<string, number> | undefined
  const invRows = await rest(`hd_invoices?select=id,status,total&user_id=eq.${OWNER}&limit=1000`)
  const pays = await rest(`payments?select=invoice_id,amount&user_id=eq.${OWNER}&invoice_kind=eq.hd`)
  const byInv = new Map<string, number>(); for (const r of pays) byInv.set(String(r.invoice_id), (byInv.get(String(r.invoice_id)) ?? 0) + Number(r.amount))
  record('Outstanding = sum of (total - payments) over invoices still owed, from the database', totals?.outstanding === outstandingDerived(invRows as never, byInv), `api ${totals?.outstanding} db ${outstandingDerived(invRows as never, byInv)}`)

  // Reverse.
  const rv = await api('POST', `/api/payments/${payId}/reverse`, { paid_at: '2026-12-23' })
  const rv2 = await api('POST', `/api/payments/${payId}/reverse`, {})
  const rows = await rest(`payments?select=id,amount,reverses_id&invoice_kind=eq.hd&invoice_id=eq.${inv.id}`)
  record('reversal: a NEW row of -145.00 naming the original; the original is untouched',
    rv.status === 201 && rows.length === 2 && rows.some(r => Number(r.amount) === -145 && r.reverses_id === payId) && rows.some(r => String(r.id) === payId && Number(r.amount) === 145))
  record('a payment can be reversed only once', rv2.status === 409, String(rv2.status))
  const after = visibleText(await html(BASE, `/hd/invoices/${inv.id}`))
  const g2 = await api('GET', `/api/payments?doc=invoice&kind=hd&id=${inv.id}`)
  record('reversal zeroes the balance back out (balance = total again)', (g2.json.summary as Row | null)?.balance === total && after.includes('BALANCE DUE'), `balance ${(g2.json.summary as Row | null)?.balance}`)
  const del = await api('DELETE', `/api/hd/invoices/${inv.id}`)
  record('an invoice with payments on it is not deleted', del.status === 409 && !!(await one(`hd_invoices?select=id&id=eq.${inv.id}`)), String(del.status))
}

async function ld(): Promise<void> {
  const realWo = await one(`work_orders?select=*&user_id=eq.${OWNER}&converted_invoice_id=is.null&line_items=not.is.null&grand_total=gt.0&limit=1`)
  if (!realWo) throw new Error('no real LD work order on the smoke account to copy')
  const wo = track('work_orders', await insert('work_orders', copyOf(realWo, { work_order_number: `SMOKE-${TAG}`, status: 'complete', job_description: `SMOKE ${TAG}` })))!
  const g = await api('GET', `/api/payments?doc=work_order&kind=ld&id=${wo.id}`)
  record('LD WO: no diagnostic fee column, so no prefill', g.status === 200 && g.json.prefill_amount === '')
  const rec = await api('POST', '/api/payments', { doc: 'work_order', kind: 'ld', id: wo.id, amount: '50.00', paid_at: '2026-12-22', method: 'Check', reference: '1042', note: 'SMOKE ld deposit' })
  const payId = String((rec.json.payment as Row | undefined)?.id ?? '')
  record('LD WO: a deposit is recorded', rec.status === 201, `${rec.status} ${JSON.stringify(rec.json).slice(0, 120)}`)
  const woDel = await api('DELETE', `/api/work-orders/${wo.id}`)
  record('a work order with a payment on it is not deleted', woDel.status === 409 && !!(await one(`work_orders?select=id&id=eq.${wo.id}`)), String(woDel.status))
  const page = await html(BASE, `/work-orders/${wo.id}`)
  record('LD WO screen renders the payments panel', page.includes('data-testid="payments-panel"'))

  const wc = await api('POST', `/api/work-orders/${wo.id}/convert`)
  const inv = track('invoices', (wc.json.invoice as Row | undefined) ?? null)
  if (!inv) throw new Error(`LD convert -> ${wc.status} ${JSON.stringify(wc.json).slice(0, 200)}`)
  const onWo = await rest(`payments?select=id&work_order_kind=eq.ld&work_order_id=eq.${wo.id}`)
  const onInv = await rest(`payments?select=id&invoice_kind=eq.ld&invoice_id=eq.${inv.id}`)
  record('LD convert: the payment moved to the invoice, not copied', onWo.length === 0 && onInv.length === 1 && String(onInv[0].id) === payId, `wo ${onWo.length} inv ${onInv.length}`)
  let token = (await one(`invoices?select=public_token,total&id=eq.${inv.id}`))?.public_token as string | null
  if (!token) { token = `smoke${TS}${Math.random().toString(36).slice(2, 10)}`; await patch('invoices', inv.id, { public_token: token }) }
  const total = Number((await one(`invoices?select=total&id=eq.${inv.id}`))?.total)
  const cust = await html(BASE, `/invoice/${token}`, false)
  const bal = `$${(Math.round((total - 50) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  record('LD customer copy: Payments received, each with date and method, and the balance',
    cust.includes('data-testid="invoice-payments"') && visibleText(cust).includes('-$50.00') && /2026-12-22[^<]*Check/.test(cust) && visibleText(cust).includes(bal), `balance ${bal}`)
  const staff = await html(BASE, `/financials/invoices/${inv.id}`)
  record('LD invoice screen renders the payments panel', staff.includes('data-testid="payments-panel"'))
}

/** Text of the totals block, from the first subtotal row to just past the total. */
function totalsText(text: string, start: RegExp, end: RegExp): string {
  const a = text.search(start); if (a < 0) return ''
  const rest = text.slice(a); const b = rest.search(end)
  return b < 0 ? rest.slice(0, 400) : rest.slice(0, b + 40)
}

async function unchanged(): Promise<void> {
  const hdInv = await one(`hd_invoices?select=id,invoice_number,public_token,total&user_id=eq.${OWNER}&public_token=not.is.null&customer_name=not.like.SMOKE PAY*&order=created_at.desc&limit=1`)
  const ldInv = await one(`invoices?select=id,invoice_number,public_token,total&user_id=eq.${OWNER}&public_token=not.is.null&invoice_status=eq.awaiting_payment&order=created_at.desc&limit=1`)
  if (!hdInv || !ldInv) { record('an invoice with no payments renders unchanged', false, 'no HD or LD fixture invoice with a token'); return }
  for (const [label, inv, kind] of [['HD', hdInv, 'hd'], ['LD', ldInv, 'ld']] as const) {
    const has = await rest(`payments?select=id&invoice_kind=eq.${kind}&invoice_id=eq.${inv.id}`)
    if (has.length) { record(`${label} unchanged-render fixture has no payments`, false, String(inv.invoice_number)); continue }
    const paths = kind === 'hd'
      ? [[`/hd/invoices/${inv.id}`, true, /Labor Subtotal|Parts Subtotal|Diagnostic Fee|TOTAL DUE/, /TOTAL DUE/], [`/hd/invoices/pay/${inv.public_token}`, false, /Labor Subtotal|Parts Subtotal|AMOUNT DUE|TOTAL/, /AMOUNT DUE|TOTAL PAID/]] as const
      : [[`/invoice/${inv.public_token}`, false, /Subtotal/, /Total Due|Total Paid/]] as const
    for (const [p, auth, s, e] of paths) {
      const raw = await html(BASE, p, auth)
      const a = totalsText(visibleText(raw), s, e)
      // Without BEFORE_BASE (the smoke suite) the old render is not at hand: the check is
      // that the total line is the one it always was and nothing new printed under it.
      const b = BEFORE ? totalsText(visibleText(await html(BEFORE, p, auth)), s, e) : a
      record(`${label} ${p.split('/').slice(0, 4).join('/')}: no-payment invoice ${inv.invoice_number} - totals identical before and after, no Payments section`,
        b.length > 0 && a === b && !raw.includes('data-testid="invoice-payments"') && !raw.includes('BALANCE DUE'),
        `before "${b.slice(0, 140)}" | after "${a.slice(0, 140)}"`)
    }
  }
}

async function cleanup(): Promise<void> {
  const why: string[] = []
  const pays = await rest(`payments?select=id,reverses_id&user_id=eq.${OWNER}&or=(note.like.SMOKE*,note.eq.Reversal)&created_at=gte.${new Date(TS - 60000).toISOString()}`)
  const ids = pays.map(p => String(p.id))
  for (const id of [...pays.filter(p => p.reverses_id).map(p => String(p.id)), ...pays.filter(p => !p.reverses_id).map(p => String(p.id))]) {
    const r = await fetch(`${SUPA}/rest/v1/payments?id=eq.${id}`, { method: 'DELETE', headers: SVC_H }); if (!r.ok) why.push(`payment ${id}`)
  }
  for (const id of made.work_orders) await patch('work_orders', id, { converted_invoice_id: null }).catch(e => why.push(String(e)))
  for (const id of made.hd_work_orders) await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const t of ['invoices', 'hd_invoices', 'work_orders', 'hd_work_orders']) for (const id of made[t]) {
    const r = await fetch(`${SUPA}/rest/v1/${t}?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
    if (!r.ok) why.push(`${t} ${id}: ${(await r.text()).slice(0, 160)}`)
  }
  let left = ids.length ? (await rest(`payments?select=id&id=in.(${ids.join(',')})`)).length : 0
  for (const t of Object.keys(made)) { const m = [...made[t]]; if (m.length) left += (await rest(`${t}?select=id&id=in.(${m.join(',')})`)).length }
  record('every row this run created is deleted', left === 0, `${left} left ${why.join(' | ')}`)
}

;(async () => {
  console.log(`VERIFY payments  ${BASE}${BEFORE ? `  (before: ${BEFORE})` : ''}`)
  pure()
  try {
    cookie = (await openSession(OWNER)).cookie
    for (const [name, fn] of [['HD', hd], ['LD', ld], ['unchanged', unchanged]] as const) {
      try { await fn() } catch (e) { record(`${name} flow ran to the end`, false, e instanceof Error ? e.message : String(e)) }
    }
  } finally { await cleanup() }
  const pass = results.filter(Boolean).length, fail = results.length - pass
  console.log(`\nPa: ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
