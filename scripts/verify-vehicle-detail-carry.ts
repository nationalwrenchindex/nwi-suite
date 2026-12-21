// VERIFY the decoded vehicle detail carries quote -> work order -> invoice (Phase 14),
// against a DEPLOYED site (migration 202).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-vehicle-detail-carry.ts
//
// Every hop Phase 9 found dropping it:
//   HD  the engine had no column: quote write, Q->WO (quote-approval), WO->Inv
//       (wo-to-invoice via convert-build), Q->Inv (quote-to-invoice).
//   LD  vehicle_engine was lost at Q->WO and Q->Inv, and the invoice read the vehicle
//       live; now every document records the vehicle (engine, trim, engine info) when
//       it is written and every conversion carries the SOURCE's record - so editing the
//       vehicle afterwards changes no document.
// Also: cylinder deactivation (AFM/DOD) is said on the screens. Fixtures copy REAL rows
// of the smoke account. Everything created is deleted in finally.

import { loadEnv, openSession } from './lib/smoke-session'
import { hasCylinderDeactivation, engineLine, ldVehicleCarry, hdEngineCarry, ldVehicleDetailLine } from '../src/lib/vehicle-detail'
import { invoiceBodyFromQuote } from '../src/lib/hd/quote-to-invoice'

loadEnv()

const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const TS    = Date.now()
const TAG   = `VD${TS}`
const AFM   = 'Cylinder Deactivation: Active Fuel Management (AFM)'

type Row = Record<string, unknown>
const results: boolean[] = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Vd vehicle detail  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
let cookie = ''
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
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}
const html = (path: string) => fetch(`${BASE}${path}`, { headers: { cookie } }).then(r => r.text())

const made: Record<string, Set<string>> = {
  invoices: new Set(), work_orders: new Set(), quotes: new Set(), vehicles: new Set(), customers: new Set(),
  hd_invoices: new Set(), hd_work_orders: new Set(), hd_quotes: new Set(),
}
const track = (t: string, r: Row | undefined | null) => { if (r?.id) made[t].add(String(r.id)); return r }

async function cleanup(): Promise<void> {
  for (const r of await rest(`hd_quotes?select=id&user_id=eq.${OWNER}&customer_name=like.*${TAG}*`)) made.hd_quotes.add(String(r.id))
  for (const r of await rest(`hd_work_orders?select=id&user_id=eq.${OWNER}&customer_name=like.*${TAG}*`)) made.hd_work_orders.add(String(r.id))
  for (const r of await rest(`hd_invoices?select=id&user_id=eq.${OWNER}&customer_name=like.*${TAG}*`)) made.hd_invoices.add(String(r.id))
  const order = ['invoices', 'work_orders', 'quotes', 'vehicles', 'customers', 'hd_invoices', 'hd_work_orders', 'hd_quotes']
  const why: string[] = []
  // A converted quote points at its invoice: unlink first, or the invoice cannot go.
  for (const id of made.quotes) await patch('quotes', id, { converted_invoice_id: null }).catch(e => why.push(String(e)))
  for (const id of made.hd_work_orders) await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const t of order) for (const id of made[t]) {
    const r = await fetch(`${SUPA}/rest/v1/${t}?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
    if (!r.ok) why.push(`${t} ${id}: ${(await r.text()).slice(0, 160)}`)
  }
  let left = 0
  for (const t of order) { const ids = [...made[t]]; if (ids.length) left += (await rest(`${t}?select=id&id=in.(${ids.join(',')})`)).length }
  record('every row this run created is deleted', left === 0, `${left} left ${why.join(' | ')}`)
}

const STRIP = ['id', 'created_at', 'updated_at', 'public_token', 'converted_invoice_id', 'source_quote_id', 'source_work_order_id',
  'job_id', 'parent_quote_id', 'quote_id', 'work_order_id', 'customer_viewed_at', 'customer_view_count', 'terms_snapshot',
  'approved_at', 'declined_at', 'sent_at', 'sent_to_customer_at', 'last_sent_at', 'times_sent', 'converted_at', 'completed_at']
function copyOf(real: Row, overrides: Row): Row {
  const row: Row = { ...real }
  for (const k of STRIP) delete row[k]
  for (const k of Object.keys(row)) if (k === 'customer' || k === 'vehicle') delete row[k]
  return { ...row, ...overrides }
}

function pure(): void {
  record('pure: AFM/DOD and kin are read from the engine info',
    hasCylinderDeactivation(AFM) && hasCylinderDeactivation('Displacement on Demand') && hasCylinderDeactivation('MDS')
    && !hasCylinderDeactivation('DOHC, Turbo') && !hasCylinderDeactivation(null))
  record('pure: the engine line says so', engineLine('5.3L 8-cyl', AFM) === '5.3L 8-cyl - cylinder deactivation (AFM/DOD)' && engineLine('', '') === '')
  const carry = ldVehicleCarry({ vehicle_engine: 'QW 5.3L' }, { year: 2015, make: 'Chevrolet', model: 'Silverado', engine: 'row 5.3L', trim: 'LT', engine_info: AFM })
  record('pure: LD - the source document\'s value wins, the vehicle fills only the empty ones',
    carry.vehicle_engine === 'QW 5.3L' && carry.vehicle_trim === 'LT' && carry.vehicle_year === '2015' && carry.vehicle_engine_info === AFM)
  record('pure: HD - the engine and its info carry, blanks as null',
    JSON.stringify(hdEngineCarry({ truck_engine: ' 14.8L ', truck_engine_info: '' })) === JSON.stringify({ truck_engine: '14.8L', truck_engine_info: null }))
  record('pure: HD quote -> invoice carries the engine (quote-to-invoice)',
    invoiceBodyFromQuote({ truck_engine: '14.8L 6-cyl', truck_engine_info: AFM, line_items: [] }).truck_engine === '14.8L 6-cyl'
    && invoiceBodyFromQuote({ truck_engine: '14.8L 6-cyl', truck_engine_info: AFM, line_items: [] }).truck_engine_info === AFM)
  record('pure: LD detail line - trim, engine, AFM', ldVehicleDetailLine({ vehicle_trim: 'LT', vehicle_engine: '5.3L', vehicle_engine_info: AFM }) === 'LT - 5.3L - cylinder deactivation (AFM/DOD)')
}

const SNAP = 'vehicle_year,vehicle_make,vehicle_model,vehicle_vin,vehicle_engine,vehicle_trim,vehicle_engine_info'

async function ld(): Promise<void> {
  const cust = track('customers', await insert('customers', { user_id: OWNER, first_name: 'SMOKE', last_name: TAG }))!
  const veh = track('vehicles', await insert('vehicles', {
    customer_id: cust.id, year: 2015, make: 'Chevrolet', model: 'Silverado 1500', vin: '3GCUKREC0FG000000', engine: '5.3L 8-cyl', trim: 'LT', engine_info: AFM,
  }))!
  const veh2 = track('vehicles', await insert('vehicles', { customer_id: cust.id, year: 2019, make: 'Ford', model: 'F-150', engine: '3.5L 6-cyl', trim: 'XLT' }))!
  const real = await one(`quotes?select=*&user_id=eq.${OWNER}&quote_number=not.like.SMOKE*&line_items=not.is.null&grand_total=gt.0&order=created_at.desc&limit=1`)
  if (!real) throw new Error('no real LD quote on the smoke account to copy')
  const body: Row = { customer_id: cust.id, vehicle_id: veh.id, notes: `SMOKE ${TAG}`, line_items: real.line_items }
  for (const k of ['labor_hours', 'labor_rate', 'parts_subtotal', 'parts_markup_percent', 'labor_subtotal', 'tax_percent', 'tax_amount', 'grand_total']) body[k] = real[k]

  const q1r = await api('POST', '/api/quotes', body)
  const q1 = track('quotes', q1r.json.quote as Row)
  if (!record('LD: a quote is created against the vehicle', q1r.status < 300 && !!q1, `-> ${q1r.status} ${q1r.json.error ?? ''}`)) return
  const q2 = track('quotes', (await api('POST', '/api/quotes', body)).json.quote as Row)!
  const s1 = await one(`quotes?select=${SNAP}&id=eq.${q1!.id}`)
  record('LD quote write: the quote records the vehicle - engine, trim and engine info',
    s1?.vehicle_engine === '5.3L 8-cyl' && s1?.vehicle_trim === 'LT' && s1?.vehicle_engine_info === AFM && s1?.vehicle_year === '2015' && s1?.vehicle_make === 'Chevrolet')

  // The vehicle is edited after the quote: no document may follow it.
  await patch('vehicles', veh.id, { engine: 'EDITED LATER', trim: 'EDITED' })
  const s1b = await one(`quotes?select=${SNAP}&id=eq.${q1!.id}`)
  record('LD: editing the vehicle afterwards does not change the quote', s1b?.vehicle_engine === '5.3L 8-cyl' && s1b?.vehicle_trim === 'LT')

  // Q -> WO (Phase 9: lost at to-work-order/route.ts:85).
  const tw = await api('POST', `/api/quotes/${q1!.id}/to-work-order`)
  const wo = track('work_orders', (tw.json.work_order ?? tw.json.workOrder) as Row)
  const ws = wo ? await one(`work_orders?select=${SNAP},id&id=eq.${wo.id}`) : null
  record('LD Q->WO: the work order carries the QUOTE\'s engine, trim and engine info (not the edited vehicle)',
    !!ws && ws.vehicle_engine === '5.3L 8-cyl' && ws.vehicle_trim === 'LT' && ws.vehicle_engine_info === AFM, `-> ${tw.status} ${tw.json.error ?? ''} ${JSON.stringify(ws)?.slice(0, 120)}`)

  // Q -> Inv (Phase 9: lost at quotes/[id]/convert/route.ts:105).
  await patch('quotes', q2.id, { status: 'approved' })
  const qc = await api('POST', `/api/quotes/${q2.id}/convert`)
  const inv1 = track('invoices', qc.json.invoice as Row)
  const is1 = inv1 ? await one(`invoices?select=${SNAP}&id=eq.${inv1.id}`) : null
  record('LD Q->Inv: the invoice carries the QUOTE\'s engine, trim and engine info',
    !!is1 && is1.vehicle_engine === '5.3L 8-cyl' && is1.vehicle_trim === 'LT' && is1.vehicle_engine_info === AFM, `-> ${qc.status} ${qc.json.error ?? ''}`)

  // WO -> Inv.
  if (wo) {
    await patch('work_orders', wo.id, { status: 'complete', completed_at: new Date().toISOString() })
    const wc = await api('POST', `/api/work-orders/${wo.id}/convert`)
    const inv2 = track('invoices', wc.json.invoice as Row)
    const is2 = inv2 ? await one(`invoices?select=${SNAP}&id=eq.${inv2.id}`) : null
    record('LD WO->Inv: the invoice carries the WORK ORDER\'s record',
      !!is2 && is2.vehicle_engine === '5.3L 8-cyl' && is2.vehicle_trim === 'LT' && is2.vehicle_engine_info === AFM, `-> ${wc.status} ${wc.json.error ?? ''}`)
    if (inv2) {
      const page = await html(`/financials/invoices/${inv2.id}`)
      record('LD invoice screen: trim, engine and "cylinder deactivation (AFM/DOD)" are shown',
        page.includes('invoice-vehicle-detail') && page.includes('LT - 5.3L 8-cyl - cylinder deactivation (AFM/DOD)'))
    }
  }

  // Created directly: work order and invoice take the vehicle as it is NOW.
  const wn = await api('POST', '/api/work-orders', { customer_id: cust.id, vehicle_id: veh2.id, job_description: `SMOKE ${TAG}`, line_items: [] })
  const wo2 = track('work_orders', (wn.json.work_order ?? wn.json.workOrder) as Row)
  const ws2 = wo2 ? await one(`work_orders?select=${SNAP}&id=eq.${wo2.id}`) : null
  record('LD WO write: a new work order records its vehicle', ws2?.vehicle_engine === '3.5L 6-cyl' && ws2?.vehicle_trim === 'XLT' && ws2?.vehicle_make === 'Ford', `-> ${wn.status} ${wn.json.error ?? ''}`)
  const ivn = await api('POST', '/api/invoices', { invoice_number: `SMOKE-VD-${TS}`, customer_id: cust.id, vehicle_id: veh2.id, line_items: [], subtotal: 0, tax_amount: 0, total: 0, notes: `SMOKE ${TAG}` })
  const inv3 = track('invoices', ivn.json.invoice as Row)
  const is3 = inv3 ? await one(`invoices?select=${SNAP}&id=eq.${inv3.id}`) : null
  record('LD invoice write: a new invoice records its vehicle', is3?.vehicle_engine === '3.5L 6-cyl' && is3?.vehicle_trim === 'XLT', `-> ${ivn.status} ${ivn.json.error ?? ''}`)

  // Edit: a changed vehicle re-takes the record; the same vehicle never re-reads it.
  if (wo2) {
    await api('PATCH', `/api/work-orders/${wo2.id}`, { job_description: `SMOKE ${TAG} edited`, vehicle_id: veh2.id })
    await patch('vehicles', veh2.id, { engine: 'EDITED LATER' })
    await api('PATCH', `/api/work-orders/${wo2.id}`, { vehicle_id: veh2.id, job_description: `SMOKE ${TAG} again` })
    const same = await one(`work_orders?select=${SNAP}&id=eq.${wo2.id}`)
    const ch = await api('PATCH', `/api/work-orders/${wo2.id}`, { vehicle_id: veh.id })
    const changed = await one(`work_orders?select=${SNAP}&id=eq.${wo2.id}`)
    record('LD edit: saving with the same vehicle keeps the record; changing the vehicle re-takes it',
      same?.vehicle_engine === '3.5L 6-cyl' && ch.status < 300 && changed?.vehicle_make === 'Chevrolet' && changed?.vehicle_engine === 'EDITED LATER' && changed?.vehicle_trim === 'EDITED',
      `same ${same?.vehicle_engine} changed ${changed?.vehicle_make}/${changed?.vehicle_engine} -> ${ch.status}`)
  }
}

async function hd(): Promise<void> {
  const real = await one(`hd_quotes?select=*&user_id=eq.${OWNER}&is_autosave=eq.false&quote_number=not.like.SMOKE*&line_items=not.is.null&order=created_at.desc&limit=1`)
  if (!real) throw new Error('no real HD quote on the smoke account to copy')
  const q = track('hd_quotes', await insert('hd_quotes', copyOf(real, {
    quote_number: `SMOKE-VD-${TS}`, customer_name: `SMOKE ${TAG}`, customer_id: null, fleet_account_id: null, unit_id: null,
    customer_email: null, customer_phone: null, status: 'approved', is_autosave: false,
    truck_make: 'Freightliner', truck_model: 'Cascadia', truck_year: '2020', vin: '3AKJHHDR0LSLA0000',
    truck_engine: '14.8L 6-cyl Diesel DD15', truck_engine_info: AFM,
  })))!
  const page = await html(`/hd/quotes/${q.id}`)
  record('HD quote screen: the engine and the AFM/DOD flag are shown', page.includes('quote-engine') && page.includes('14.8L 6-cyl Diesel DD15 - cylinder deactivation (AFM/DOD)'))

  // Q -> WO (Phase 9: no column at quote-approval.ts:452).
  const tw = await api('POST', `/api/hd/quotes/${q.id}/work-order`, {})
  const wo = track('hd_work_orders', (tw.json.work_order ?? tw.json.workOrder) as Row)
  const woId = String(wo?.id ?? (await one(`hd_work_orders?select=id&quote_id=eq.${q.id}`))?.id ?? '')
  if (woId) made.hd_work_orders.add(woId)
  const wrow = woId ? await one(`hd_work_orders?select=truck_engine,truck_engine_info&id=eq.${woId}`) : null
  record('HD Q->WO: the work order carries the engine and its info',
    wrow?.truck_engine === '14.8L 6-cyl Diesel DD15' && wrow?.truck_engine_info === AFM, `-> ${tw.status} ${tw.json.error ?? ''}`)
  if (!woId) return
  // The work order's lines are their own rows: one REAL labor line of the smoke account,
  // copied (labor only, so no stock moves).
  const realLine = await one(`hd_work_order_line_items?select=*,hd_work_orders!inner(user_id)&hd_work_orders.user_id=eq.${OWNER}&type=eq.labor&unit_price=gt.0&limit=1`)
  if (!realLine) throw new Error('no real HD labor line on the smoke account to copy')
  const { id: _l, hd_work_orders: _w, created_at: _c, updated_at: _u, ...line } = realLine
  void _l; void _w; void _c; void _u
  await insert('hd_work_order_line_items', { ...line, work_order_id: woId, job_id: null, repair_item_id: null })
  const wpage = await html(`/hd/work-orders/${woId}`)
  record('HD work order screen: Engine row with the AFM/DOD flag', wpage.includes('14.8L 6-cyl Diesel DD15 - cylinder deactivation (AFM/DOD)'))

  // WO -> Inv (Phase 9: no column at wo-to-invoice.ts:381; convert-build UNIT_FROM_QUOTE).
  const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  const payload = (built.json.invoice_payload ?? {}) as Row
  record('HD WO->Inv: the invoice the work order builds carries the engine and its info',
    payload.truck_engine === '14.8L 6-cyl Diesel DD15' && payload.truck_engine_info === AFM, `-> ${built.status} ${built.json.error ?? ''}`)
  // An older work order without the engine: the invoice fills it from the quote.
  await patch('hd_work_orders', woId, { truck_engine: null, truck_engine_info: null })
  const built2 = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  const p2 = (built2.json.invoice_payload ?? {}) as Row
  record('HD WO->Inv: a work order that lacks it takes the quote\'s (convert-build)', p2.truck_engine === '14.8L 6-cyl Diesel DD15' && p2.truck_engine_info === AFM)

  const realInv = await one(`hd_invoices?select=*&user_id=eq.${OWNER}&invoice_number=not.like.SMOKE*&order=created_at.desc&limit=1`)
  if (realInv) {
    const inv = track('hd_invoices', await insert('hd_invoices', copyOf(realInv, {
      invoice_number: `SMOKE-VD-${TS}`, customer_name: `SMOKE ${TAG}`, customer_id: null, fleet_account_id: null, unit_id: null, work_order_number: null,
      truck_engine: payload.truck_engine ?? null, truck_engine_info: payload.truck_engine_info ?? null,
    })))!
    const ipage = await html(`/hd/invoices/${inv.id}`)
    record('HD invoice screen: the engine and the AFM/DOD flag are shown', ipage.includes('invoice-engine') && ipage.includes('cylinder deactivation (AFM/DOD)'))
  } else record('HD invoice screen: a real invoice to copy', false, 'none on the smoke account')
}

;(async () => {
  console.log(`VERIFY vehicle detail carry  ${BASE}`)
  pure()
  try {
    cookie = (await openSession(OWNER)).cookie
    for (const [name, fn] of [['LD', ld], ['HD', hd]] as const) {
      try { await fn() } catch (e) { record(`${name} flow ran to the end`, false, e instanceof Error ? e.message : String(e)) }
    }
  } finally { await cleanup() }
  const failed = results.filter(r => !r).length
  console.log(`\n  ${results.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
