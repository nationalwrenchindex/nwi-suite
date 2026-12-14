// VERIFY the HD tax exemption end to end, against a DEPLOYED site (migration 198).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-hd-tax-exemption.ts
//
// A throwaway fleet account set exempt (parts + labor, certificate), then:
//   * the account read route returns it (the forms' default);
//   * a sent HD quote on that account, priced untaxed, records it;
//   * THE ALLOWLIST: the public approval page (/hd/quote/<token>, no login) PRINTS the
//     certificate, and its payload carries the buckets and certificate only - not the
//     internal "from" key. Proven on the rendered page, not by reading code;
//   * approving makes a work order that carries the exemption;
//   * a work order created on the account with no exemption sent takes the default;
//   * BUCKET MATH: narrowing the approved work order to parts only re-bases its carried
//     tax - labor taxed at the quote's recorded rate, parts still 0 - and the convert
//     payload carries that and the narrowed exemption;
//   * the invoice saved from that payload records it, and the customer's pay page and
//     the PDF print the certificate.
// Every row it creates is deleted in finally. Exit 1 on any failure.

import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import { taxSettingsFrom } from '../src/lib/tax'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const MARK  = 'SMOKE'
const CERT  = 'SMOKE-HD-CERT-198'
type Row = Record<string, unknown>

const results: Array<{ step: string; ok: boolean; detail: string }> = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push({ step, ok, detail })
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Hx HD tax exemption  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
let cookie = ''
const r2 = (n: number) => Math.round(n * 100) / 100
async function rest(q: string): Promise<Row[]> {
  const res = await fetch(`${SUPA}/rest/v1/${q}`, { headers: SVC_H })
  const j = await res.json()
  if (!Array.isArray(j)) throw new Error(`REST ${q} -> ${JSON.stringify(j).slice(0, 200)}`)
  return j as Row[]
}
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}
const del = (t: string, id: string) => fetch(`${SUPA}/rest/v1/${t}?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
const created = { fleet: new Set<string>(), quotes: new Set<string>(), workOrders: new Set<string>(), invoices: new Set<string>(), customers: new Set<string>() }

async function adoptCustomer(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !id) return
  const c = (await rest(`customers?id=eq.${id}&select=first_name,company_name`))[0]
  if (c && (String(c.first_name ?? '').startsWith(MARK) || String(c.company_name ?? '').startsWith(MARK))) created.customers.add(id)
}

async function cleanup(): Promise<void> {
  for (const q of created.quotes) for (const w of await rest(`hd_work_orders?select=id&quote_id=eq.${q}`)) created.workOrders.add(String(w.id))
  for (const w of created.workOrders) for (const i of await rest(`hd_invoices?select=id&work_order_id=eq.${w}`)) created.invoices.add(String(i.id))
  for (const id of created.invoices)   await del('hd_invoices', id)
  for (const id of created.workOrders) await del('hd_work_orders', id)
  for (const id of created.quotes)     await del('hd_quotes', id)
  for (const f of created.fleet) for (const u of await rest(`hd_units?select=id&fleet_account_id=eq.${f}`)) await del('hd_units', String(u.id))
  for (const id of created.fleet)      await del('hd_fleet_accounts', id)
  for (const id of created.customers)  await del('customers', id)
  const ids = (s: Set<string>) => [...s].join(',') || '00000000-0000-0000-0000-000000000000'
  const left = (await rest(`hd_invoices?select=id&id=in.(${ids(created.invoices)})`)).length
    + (await rest(`hd_work_orders?select=id&id=in.(${ids(created.workOrders)})`)).length
    + (await rest(`hd_quotes?select=id&id=in.(${ids(created.quotes)})`)).length
    + (await rest(`hd_fleet_accounts?select=id&id=in.(${ids(created.fleet)})`)).length
  record('every row this run created is deleted', left === 0, `${left} left`)
}

async function run(): Promise<void> {
  let applied = true
  try { await rest('hd_quotes?select=tax_exemption&limit=1') } catch { applied = false }
  if (!record('migration 198 is applied (hd_quotes.tax_exemption selects)', applied)) return

  // A real HD quote's lines: the shape the quote form writes, not an assumed one.
  const real = (await rest(`hd_quotes?select=line_items,tax_rate,labor_rate,parts_markup_percent&user_id=eq.${OWNER}&customer_name=not.like.${MARK}*&order=created_at.desc&limit=60`))
    .find(q => Array.isArray(q.line_items) && (q.line_items as Row[]).some(l => l.type === 'parts' && Number(l.amount) > 0) && (q.line_items as Row[]).some(l => l.type === 'labor' && Number(l.amount) > 0))
  if (!record('a real HD quote with parts and labour exists to copy from', !!real)) return
  const lines = (real!.line_items as Row[]).filter(l => l.type === 'parts' || l.type === 'labor')
    .map((l, i): Row => ({ ...l, id: `hx-${i}`, part_number: '', description: `${MARK} Hx line ${i + 1}` }))
  const parts = r2(lines.filter(l => l.type === 'parts').reduce((s, l) => s + Number(l.amount ?? 0), 0))
  const labor = r2(lines.filter(l => l.type === 'labor').reduce((s, l) => s + Number(l.amount ?? 0), 0))
  const RATE = Number(real!.tax_rate) > 0 ? Number(real!.tax_rate) : 7.25
  // A bucket lifted out of an exemption is taxed on the SHOP's terms (the recorded split
  // holds rate 0 for an exempt bucket). The math check needs a shop that taxes labour.
  const shop = taxSettingsFrom((await rest(`profiles?id=eq.${OWNER}&select=*`))[0])
  if (!record('the smoke shop taxes labour, so lifting the labour exemption has a tax to prove',
    shop.tax_labor && shop.tax_rate_labor > 0, `tax_labor ${shop.tax_labor}, rate ${shop.tax_rate_labor}`)) return

  // The fleet account, exempt on both buckets.
  const acctRes = await fetch(`${SUPA}/rest/v1/hd_fleet_accounts`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, fleet_name: `${MARK} Hx exempt fleet`, contact_phone: '+15555550177',
      tax_exempt_parts: true, tax_exempt_labor: true, tax_exempt_certificate: CERT }),
  })
  const acct = ((await acctRes.json().catch(() => [])) as Row[])[0]
  if (!record('an exempt fleet account is created', acctRes.ok && !!acct?.id, `-> ${acctRes.status}`)) return
  const fleetId = String(acct.id)
  created.fleet.add(fleetId)

  const def = await api('GET', `/api/hd/account-exemption?fleet_account_id=${fleetId}`)
  const dx = (def.json.exemption ?? null) as Row | null
  record('the account read route returns the exemption (the forms\' default)',
    def.status === 200 && dx?.parts === true && dx?.labor === true && dx?.certificate === CERT, `-> ${def.status} ${JSON.stringify(dx)}`)

  // ── The quote, priced untaxed under the exemption ──
  // What hdDocumentTax writes for an exempt bucket: rate 0, untaxed.
  const breakdown = { version: 1, parts: { base: parts, rate: 0, amount: 0, taxed: false }, labor: { base: labor, rate: 0, amount: 0, taxed: false } }
  const made = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} Hx exempt`, company_name: `${MARK} Hx exempt fleet`, fleet_account_id: fleetId,
    customer_phone: '+15555550177', complaint: `${MARK} Hx complaint`, status: 'sent',
    labor_rate: real!.labor_rate, parts_markup_percent: real!.parts_markup_percent,
    tax_rate: RATE, tax_amount: 0, tax_breakdown: breakdown,
    subtotal_parts: parts, subtotal_labor: labor, total: r2(parts + labor), line_items: lines,
    tax_exemption: { parts: true, labor: true, certificate: CERT, from: 'customer' },
  })
  await adoptCustomer(made.json.customer_id)
  const quote = (made.json.quote ?? {}) as Row
  if (quote.id) created.quotes.add(String(quote.id))
  if (!record('an exempt HD quote saves on the account', made.status === 201 && !!quote.id, `-> ${made.status} ${String(made.json.error ?? '')}`)) return
  const qRow = (await rest(`hd_quotes?id=eq.${quote.id}&select=tax_exemption,tax_amount,fleet_account_id,public_token`))[0] ?? {}
  record('the quote records the exemption and no tax',
    (qRow.tax_exemption as Row | null)?.certificate === CERT && Number(qRow.tax_amount) === 0 && qRow.fleet_account_id === fleetId,
    `${JSON.stringify(qRow.tax_exemption)}, tax ${qRow.tax_amount}, fleet ${qRow.fleet_account_id === fleetId}`)

  // THE ALLOWLIST: no login, the rendered page.
  const token = String(qRow.public_token ?? '')
  const pub = token ? await fetch(`${BASE}/hd/quote/${token}`) : null
  const pubHtml = pub?.ok ? await pub.text() : ''
  const pubText = visibleText(pubHtml)
  record('the public approval page prints the exemption and certificate (allowlist)',
    pubText.includes(`Tax exempt (parts and labor) - certificate ${CERT}`),
    !token ? 'no public token' : !pub?.ok ? `-> ${pub?.status}` : pubText.includes(`Tax exempt (parts and labor) - certificate ${CERT}`) ? 'printed' : pubText.includes(CERT) ? 'certificate found, wording differs' : 'not on the page')
  record('its payload carries the buckets and certificate, not the internal "from" key',
    /\\?"tax_exemption\\?"\s*:/.test(pubHtml) && !/\\?"from\\?"\s*:\s*\\?"customer/.test(pubHtml),
    /\\?"from\\?"\s*:\s*\\?"customer/.test(pubHtml) ? '"from" shipped' : 'ok')

  // ── Approve -> work order carries it ──
  const ok = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) })
  const wo = (await rest(`hd_work_orders?quote_id=eq.${quote.id}&select=*`))[0]
  if (wo) created.workOrders.add(String(wo.id))
  if (!record('approving makes a work order', ok.ok && !!wo, `-> ${ok.status}`)) return
  record('the work order carries the exemption',
    (wo.tax_exemption as Row | null)?.certificate === CERT && (wo.tax_exemption as Row).parts === true && (wo.tax_exemption as Row).labor === true,
    JSON.stringify(wo.tax_exemption))

  // ── A work order made on the account with no exemption sent takes the default ──
  const wc = await api('POST', '/api/hd/work-orders', {
    scheduled_date: new Date().toISOString().slice(0, 10), customer_name: `${MARK} Hx direct`, fleet_account_id: fleetId,
  })
  const wcId = String((wc.json.work_order as Row | undefined)?.id ?? '')
  if (wcId) created.workOrders.add(wcId)
  const wcRow = wcId ? (await rest(`hd_work_orders?id=eq.${wcId}&select=tax_exemption`))[0] ?? {} : {}
  record('a new work order on the account defaults to its exemption',
    wc.status === 201 && (wcRow.tax_exemption as Row | null)?.certificate === CERT, `-> ${wc.status} ${JSON.stringify(wcRow.tax_exemption)}`)

  // ── BUCKET MATH: narrow to parts only; labor is re-taxed at the recorded rate ──
  const narrow = await api('PATCH', `/api/hd/work-orders/${wo.id}`, { tax_exemption: { parts: true, labor: false, certificate: CERT } })
  const after = (await rest(`hd_work_orders?id=eq.${wo.id}&select=tax_exemption,tax_breakdown,tax_amount,total_amount`))[0] ?? {}
  const bd = (after.tax_breakdown ?? {}) as Record<string, Row>
  const wantLabor = r2(labor * shop.tax_rate_labor / 100)
  record('narrowing to parts-only re-bases the work order: labor taxed, parts 0',
    narrow.status === 200 && Number(bd.labor?.amount) === wantLabor && bd.labor?.taxed === true && Number(bd.parts?.amount ?? 0) === 0 && Number(after.tax_amount) === wantLabor,
    `-> ${narrow.status} ${String(narrow.json.error ?? '')} labor ${bd.labor?.amount} (want ${wantLabor}), parts ${bd.parts?.amount}, tax ${after.tax_amount}`)

  const conv = await api('GET', `/api/hd/work-orders/${wo.id}/convert`)
  const pay = (conv.json.invoice_payload ?? {}) as Row
  const pbd = (pay.tax_breakdown ?? {}) as Record<string, Row>
  record('the convert payload carries the narrowed exemption and its tax',
    conv.status === 200 && (pay.tax_exemption as Row | null)?.labor === false && (pay.tax_exemption as Row | null)?.certificate === CERT
      && Number(pbd.labor?.amount) === wantLabor && Number(pbd.parts?.amount ?? 0) === 0,
    `-> ${conv.status} ${JSON.stringify(pay.tax_exemption)} labor ${pbd.labor?.amount} parts ${pbd.parts?.amount}`)

  const inv = await api('POST', '/api/hd/invoices', pay)
  await adoptCustomer(inv.json.customer_id)
  const invId = String((inv.json.invoice as Row | undefined)?.id ?? '')
  if (invId) created.invoices.add(invId)
  if (!record('the invoice saves from the payload', (inv.status === 201 || inv.status === 200) && !!invId, `-> ${inv.status} ${String(inv.json.error ?? '')}`)) return
  const iRow = (await rest(`hd_invoices?id=eq.${invId}&select=tax_exemption,tax_amount`))[0] ?? {}
  record('the invoice records the exemption and the labor-only tax',
    (iRow.tax_exemption as Row | null)?.certificate === CERT && Number(iRow.tax_amount) === Number(pay.tax_amount),
    `${JSON.stringify(iRow.tax_exemption)}, tax ${iRow.tax_amount}`)

  const tk = await api('POST', `/api/hd/invoices/${invId}/token`)
  const payTok = String(tk.json.token ?? '')
  const pp = payTok ? await fetch(`${BASE}/hd/invoices/pay/${payTok}`) : null
  const ppText = pp?.ok ? visibleText(await pp.text()) : ''
  record('the customer pay page prints the certificate', ppText.includes(`Tax exempt (parts) - certificate ${CERT}`),
    !payTok ? `token -> ${tk.status}` : !pp?.ok ? `-> ${pp?.status}` : ppText.includes(CERT) ? 'printed' : 'not on the page')
  const pdf = await fetch(`${BASE}/api/hd/invoices/${invId}/pdf`, { headers: { cookie } })
  const pdfText = pdf.ok ? visibleText(await pdf.text()) : ''
  record('the PDF prints the certificate', pdfText.includes(`Tax exempt (parts) - certificate ${CERT}`), !pdf.ok ? `-> ${pdf.status}` : pdfText.includes(CERT) ? 'printed' : 'not in the PDF')
}

;(async () => {
  console.log(`VERIFY HD tax exemption  ${BASE}`)
  cookie = (await openSession(OWNER)).cookie
  try { await run() } catch (e) { record('the flow ran to the end', false, e instanceof Error ? e.message : String(e)) }
  finally { await cleanup() }
  const failed = results.filter(r => !r.ok)
  console.log(`\n  ${results.length - failed.length} passed, ${failed.length} failed`)
  process.exit(failed.length ? 1 : 0)
})()
