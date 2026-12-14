// VERIFY the tax exemption end to end on LD, against a DEPLOYED site (migration 198).
//
//   npx tsx scripts/verify-tax-exemption-flow.ts
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-tax-exemption-flow.ts
//
// Reads whether 198 is applied (the column selects or it does not), then:
//   * always: an exemption with no certificate is refused (422); an ordinary quote
//     with no exemption still saves.
//   * without 198: setting an exemption is REFUSED naming 198 (409), never saved untaxed
//     with no record of why. The full chain is then a FAILURE that says 198 is not
//     applied - never a skip.
//   * with 198: a customer set exempt (parts + labor, certificate) -> a quote that
//     carries it untaxed -> work order -> invoice, each untaxed with both buckets
//     recorded exempt and the certificate carried; the customer's invoice prints it.
//     The customer is restored in finally.
// Every row it creates is deleted in finally. Exit 1 on any failure.

import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import { openBrowser } from './lib/headless'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const MARK  = 'SMOKE'
const CERT  = 'SMOKE-CERT-198'
type Row = Record<string, unknown>

const results: Array<{ step: string; ok: boolean; detail: string }> = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push({ step, ok, detail })
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Tx tax exemption  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
let cookie = ''
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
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
const created = { quotes: new Set<string>(), workOrders: new Set<string>(), invoices: new Set<string>(), jobs: new Set<string>() }
let restoreCustomer: { id: string; cols: Row } | null = null

async function cleanup(): Promise<void> {
  for (const id of created.workOrders) await fetch(`${SUPA}/rest/v1/work_orders?id=eq.${id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ converted_invoice_id: null }) })
  for (const id of created.invoices)   await fetch(`${SUPA}/rest/v1/invoices?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const id of created.workOrders) await fetch(`${SUPA}/rest/v1/work_orders?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const id of created.quotes)     await fetch(`${SUPA}/rest/v1/quotes?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const id of created.jobs)       await fetch(`${SUPA}/rest/v1/jobs?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  if (restoreCustomer) {
    await fetch(`${SUPA}/rest/v1/customers?id=eq.${restoreCustomer.id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify(restoreCustomer.cols) })
    const back = (await rest(`customers?select=tax_exempt_parts,tax_exempt_labor,tax_exempt_certificate&id=eq.${restoreCustomer.id}`))[0]
    record('the customer is restored to what it was', JSON.stringify(back) === JSON.stringify(restoreCustomer.cols), JSON.stringify(back))
  }
  const ids = (s: Set<string>) => [...s].join(',') || '00000000-0000-0000-0000-000000000000'
  const left = (await rest(`invoices?select=id&id=in.(${ids(created.invoices)})`)).length
    + (await rest(`work_orders?select=id&id=in.(${ids(created.workOrders)})`)).length
    + (await rest(`quotes?select=id&id=in.(${ids(created.quotes)})`)).length
    + (await rest(`jobs?select=id&id=in.(${ids(created.jobs)})`)).length
  record('every row this run created is deleted', left === 0, `${left} left`)
}

async function run(): Promise<void> {
  let applied = true
  try { await rest('quotes?select=tax_exemption&limit=1') } catch { applied = false }
  console.log(`  note  quotes.tax_exemption is ${applied ? 'PRESENT - migration 198 IS applied' : 'ABSENT - migration 198 is not applied'}.`)

  // A real customer with a vehicle on the smoke owner, and a real line shape.
  const real = (await rest(`quotes?select=line_items,customer_id,vehicle_id,parts_markup_percent,labor_rate,tax_percent&user_id=eq.${OWNER}&notes=not.like.${MARK}*&customer_id=not.is.null&order=created_at.desc&limit=30`))
    .find(q => Array.isArray(q.line_items) && (q.line_items as Row[]).some(l => l.type === 'parts') && (q.line_items as Row[]).some(l => l.type === 'labor'))
  if (!record('a real LD quote with parts and labour exists to copy from', !!real)) return
  const lines: Row[] = (real!.line_items as Row[]).map((l, i) => { const { part_number: _p, ...rest } = l; void _p; return { ...rest, description: `${MARK} Tx line ${i + 1}` } })
  const quoteBody = (extra: Row = {}) => ({
    notes: `${MARK} Tx quote`, customer_id: real!.customer_id, vehicle_id: real!.vehicle_id ?? null,
    parts_markup_percent: real!.parts_markup_percent, labor_rate: real!.labor_rate, tax_percent: real!.tax_percent,
    line_items: lines, grand_total: lines.reduce((s, l) => s + Number(l.total ?? 0), 0), ...extra,
  })
  const make = async (extra: Row = {}) => {
    const r = await api('POST', '/api/quotes', quoteBody(extra))
    const id = (r.json.quote as Row | undefined)?.id as string | undefined
    if (id) created.quotes.add(id)
    return { status: r.status, id, error: String(r.json.error ?? '') }
  }

  const noCert = await make({ tax_exemption: { parts: true, labor: false, certificate: ' ' } })
  record('an exemption with no certificate is refused (422), nothing saved', noCert.status === 422 && !noCert.id, `-> ${noCert.status} ${noCert.error}`)
  const plain = await make()
  record('an ordinary quote with no exemption still saves', plain.status === 201 && !!plain.id, `-> ${plain.status} ${plain.error}`)

  if (!applied) {
    const refused = await make({ tax_exemption: { parts: true, labor: true, certificate: CERT, from: 'document' } })
    record('an exemption on a database without 198 is refused, naming 198', refused.status === 409 && !refused.id && refused.error.includes('198'), `-> ${refused.status} ${refused.error}`)
    const custPut = await api('PUT', `/api/customers/${real!.customer_id}`, { tax_exempt_parts: true, tax_exempt_labor: false, tax_exempt_certificate: CERT })
    record('making a customer exempt without 198 is refused, naming 198', custPut.status === 409 && String(custPut.json.error ?? '').includes('198'), `-> ${custPut.status} ${String(custPut.json.error ?? '')}`)
    record('customer exempt -> quote -> work order -> invoice untaxed with the certificate carried and printed', false,
      'migration 198 not applied - the tax_exemption / tax_exempt_* columns do not exist, so nothing can be stored or carried')
    return
  }

  // ── 198 applied: the whole chain ──
  const before = (await rest(`customers?select=tax_exempt_parts,tax_exempt_labor,tax_exempt_certificate&id=eq.${real!.customer_id}`))[0]
  restoreCustomer = { id: String(real!.customer_id), cols: before }
  const set = await api('PUT', `/api/customers/${real!.customer_id}`, { tax_exempt_parts: true, tax_exempt_labor: true, tax_exempt_certificate: CERT })
  if (!record('the customer is set exempt on parts and labor with a certificate', set.status === 200, `-> ${set.status} ${String(set.json.error ?? '')}`)) return
  const custNoCert = await api('PUT', `/api/customers/${real!.customer_id}`, { tax_exempt_parts: true, tax_exempt_certificate: '' })
  record('an exempt customer with no certificate is refused (422)', custNoCert.status === 422, `-> ${custNoCert.status}`)

  // What the quote form sends once the customer is picked: the customer's exemption,
  // and a breakdown priced untaxed (lib/tax-exemption on the shop's settings).
  const partsSum = lines.filter(l => l.type === 'parts').reduce((s, l) => s + Number(l.total ?? 0), 0)
  const laborSum = lines.filter(l => l.type === 'labor').reduce((s, l) => s + Number(l.total ?? 0), 0)
  const breakdown = { version: 1, parts: { base: partsSum, rate: 0, amount: 0, taxed: false }, labor: { base: laborSum, rate: 0, amount: 0, taxed: false } }
  const q = await make({ tax_exemption: { parts: true, labor: true, certificate: CERT, from: 'customer' }, tax_amount: 0, tax_breakdown: breakdown })
  if (!record('an exempt quote saves', q.status === 201 && !!q.id, `-> ${q.status} ${q.error}`)) return
  const qRow = (await rest(`quotes?select=tax_exemption,tax_amount&id=eq.${q.id}`))[0]
  record('the quote stores the exemption and its certificate', (qRow.tax_exemption as Row | null)?.certificate === CERT, JSON.stringify(qRow.tax_exemption))

  const toWo = await api('POST', `/api/quotes/${q.id}/to-work-order`)
  const woId = toWo.json.work_order_id as string | undefined
  if (woId) created.workOrders.add(woId)
  if (!record('the exempt quote becomes a work order', toWo.status === 201 && !!woId, `-> ${toWo.status}`)) return
  const wo = (await rest(`work_orders?select=tax_exemption,tax_amount&id=eq.${woId}`))[0]
  record('the work order carries the exemption and certificate', (wo.tax_exemption as Row | null)?.certificate === CERT, JSON.stringify(wo.tax_exemption))
  record('the work order is untaxed', Number(wo.tax_amount) === 0, String(wo.tax_amount))

  await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  await sleep(800)
  const conv = await api('POST', `/api/work-orders/${woId}/convert`)
  const invId = ((conv.json.invoice as Row | undefined)?.id ?? conv.json.invoice_id) as string | undefined
  if (invId) created.invoices.add(invId)
  if (!record('the work order converts to an invoice', !!invId, `-> ${conv.status} ${String(conv.json.error ?? '')}`)) return
  const inv = (await rest(`invoices?select=tax_exemption,tax_amount,tax_breakdown&id=eq.${invId}`))[0]
  const bd = inv.tax_breakdown as { parts?: Row; labor?: Row } | null
  record('the invoice is untaxed', Number(inv.tax_amount) === 0, String(inv.tax_amount))
  record('parts and labor are recorded as separate exempt buckets', bd?.parts?.taxed === false && bd?.labor?.taxed === false, JSON.stringify(bd))
  record('the invoice carries the certificate', (inv.tax_exemption as Row | null)?.certificate === CERT, JSON.stringify(inv.tax_exemption))

  const fin = await api('POST', `/api/invoices/${invId}/finalize`)
  const tok = (await rest(`invoices?select=public_token&id=eq.${invId}`))[0]?.public_token as string | null
  const page = tok ? await fetch(`${BASE}/invoice/${tok}`) : null
  const text = page?.ok ? visibleText(await page.text()) : null
  const printed = !!text?.includes(`certificate ${CERT}`)
  record('the customer invoice prints the exemption and certificate', printed,
    printed ? `"certificate ${CERT}" on /invoice/<token>` : !tok ? `finalize -> ${fin.status}, no token` : text == null ? 'customer copy did not load' : 'not in the rendered page')

  // ── A3: an invoice made straight from the Invoices tab ──
  // The route: what the form sends is stored.
  const direct = await api('POST', '/api/invoices', {
    invoice_number: `${MARK}-TX-${Date.now()}`, customer_id: real!.customer_id, line_items: lines,
    subtotal: partsSum + laborSum, tax_rate: 0, tax_amount: 0, tax_breakdown: breakdown, total: partsSum + laborSum,
    status: 'draft', notes: `${MARK} Tx direct invoice`,
    tax_exemption: { parts: true, labor: true, certificate: CERT, from: 'customer' },
  })
  const dId = (direct.json.invoice as Row | undefined)?.id as string | undefined
  if (dId) created.invoices.add(dId)
  const dRow = dId ? (await rest(`invoices?select=tax_exemption&id=eq.${dId}`))[0] : null
  record('an invoice made from the Invoices tab stores the exemption it was priced under',
    (direct.status === 201 || direct.status === 200) && (dRow?.tax_exemption as Row | null)?.certificate === CERT,
    `-> ${direct.status} ${String(direct.json.error ?? '')} ${JSON.stringify(dRow?.tax_exemption)}`)

  // The form: an appointment for the exempt customer opens the Invoices-tab form with
  // that customer picked, and the exemption box comes up filled from the customer.
  const job = (await (await fetch(`${SUPA}/rest/v1/jobs`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify({
    user_id: OWNER, customer_id: real!.customer_id, vehicle_id: real!.vehicle_id ?? null,
    job_date: new Date().toISOString().slice(0, 10), job_time: '09:30', service_type: 'Brake Service', services: ['Brake Service'],
    status: 'scheduled', notes: `${MARK} Tx appointment`,
  }) })).json() as Row[])[0]
  if (!record('an appointment for the exempt customer is created', !!job?.id)) return
  created.jobs.add(String(job.id))
  const browser = await openBrowser(BASE, cookie).catch(e => { record('a headless browser opens', false, String(e)); return null })
  if (!browser) return
  try {
    await browser.goto(`${BASE}/financials?tab=invoices&fromJob=${job.id}`)
    const filled = await browser.waitFor<boolean>(
      `[...document.querySelectorAll('[data-testid="invoice-tax-exemption"] input')].some(e => e.value === ${JSON.stringify(CERT)})`, 30000)
    const boxes = await browser.eval<boolean[]>(`[...document.querySelectorAll('[data-testid="invoice-tax-exemption"] input[type=checkbox]')].map(e => e.checked)`)
    record('the Invoices-tab form picks up the customer\'s exemption and certificate',
      !!filled && Array.isArray(boxes) && boxes.length >= 2 && boxes.every(Boolean),
      filled ? `certificate filled, boxes ${JSON.stringify(boxes)}` : 'the exemption box never showed the certificate')
  } finally { await browser.close() }
}

;(async () => {
  console.log(`VERIFY tax exemption  ${BASE}`)
  cookie = (await openSession(OWNER)).cookie
  try { await run() } catch (e) { record('the flow ran to the end', false, e instanceof Error ? e.message : String(e)) }
  finally { await cleanup() }
  const failed = results.filter(r => !r.ok)
  console.log(`\n  ${results.length - failed.length} passed, ${failed.length} failed`)
  process.exit(failed.length ? 1 : 0)
})()
