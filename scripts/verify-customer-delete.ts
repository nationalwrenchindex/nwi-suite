// VERIFY customer delete / retire (Phase 12), LD customers and HD fleet accounts,
// against a DEPLOYED site (migration 202).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-customer-delete.ts
//
// THE RULE UNDER TEST: removing a customer never removes a vehicle, unit, service
// history or document. It deletes only a customer with NOTHING on file and retires
// every other one.
//   * a customer with nothing on file is deleted;
//   * a customer with vehicles cannot be deleted in any way that removes them - the
//     remove route retires instead, the old DELETE route answers 409; vehicles, their
//     service history and documents are all still there afterwards;
//   * the counts shown match reality, vehicles named separately from documents;
//   * retire hides the customer from the pickers (list, search, de-duplicating create)
//     and keeps every document, untouched; the Retired filter lists it;
//   * HD: a fleet account with units retires, units intact; a live Fleet Pro
//     subscription refuses even a retire;
//   * another account's customer -> 404, untouched (a throwaway account of this run).
// Fixtures copy REAL rows of the smoke account. Everything created is deleted in finally.

import { randomUUID } from 'crypto'
import { loadEnv, openSession } from './lib/smoke-session'
import { decideCustomerRemoval, describeCustomerCounts, customerButtonLabel, isFleetProLive } from '../src/lib/customer-removal'

loadEnv()

const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const MARK  = 'SMOKE'
const TS    = Date.now()

type Row = Record<string, unknown>
const results: boolean[] = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Cd customer delete  ${step}${detail ? '  -- ' + detail : ''}`)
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
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}

const made: Record<string, Set<string>> = {
  invoices: new Set(), work_orders: new Set(), service_history: new Set(), vehicles: new Set(), customers: new Set(),
  hd_invoices: new Set(), hd_units: new Set(), hd_fleet_accounts: new Set(),
}
const users = new Set<string>()
const track = (t: string, r: Row) => { made[t].add(String(r.id)); return r }

async function cleanup(): Promise<void> {
  const order = ['invoices', 'work_orders', 'service_history', 'vehicles', 'customers', 'hd_invoices', 'hd_units', 'hd_fleet_accounts']
  // Customers made by the de-duplicating create are found by marker.
  for (const r of await rest(`customers?select=id&user_id=eq.${OWNER}&last_name=like.*Cd${TS}*`)) made.customers.add(String(r.id))
  for (const t of order) for (const id of made[t]) await fetch(`${SUPA}/rest/v1/${t}?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const uid of users) {
    for (const t of ['hd_fleet_accounts', 'customers']) await fetch(`${SUPA}/rest/v1/${t}?user_id=eq.${uid}`, { method: 'DELETE', headers: SVC_H })
    await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { method: 'DELETE', headers: SVC_H })
  }
  let left = 0
  for (const t of order) { const ids = [...made[t]]; if (ids.length) left += (await rest(`${t}?select=id&id=in.(${ids.join(',')})`)).length }
  for (const uid of users) if ((await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { headers: SVC_H })).ok) left++
  record('every row this run created is deleted (and the throwaway account)', left === 0, `${left} left`)
}

const STRIP = ['id', 'created_at', 'updated_at', 'public_token', 'converted_invoice_id', 'source_quote_id', 'source_work_order_id',
  'job_id', 'parent_quote_id', 'garage_service_record_id', 'quote_id', 'work_order_id', 'customer_viewed_at']
async function copyReal(table: string, numberCol: string, overrides: Row): Promise<Row> {
  const real = await one(`${table}?select=*&user_id=eq.${OWNER}&${numberCol}=not.like.${MARK}*&order=created_at.desc&limit=1`)
  if (!real) throw new Error(`no real ${table} row on the smoke account to copy`)
  const row: Row = { ...real }
  for (const k of STRIP) delete row[k]
  if ('public_token' in real) row.public_token = randomUUID()
  return track(table, await insert(table, { ...row, ...overrides }))
}

function pure(): void {
  record('pure: nothing on file -> delete', decideCustomerRemoval({ product: 'ld', retired: false }, {}).action === 'delete')
  const withVeh = decideCustomerRemoval({ product: 'ld', retired: false }, { vehicles: 2, invoices: 3, work_orders: 1 })
  record('pure: vehicles or documents -> retire, never delete', withVeh.action === 'retire'
    && decideCustomerRemoval({ product: 'ld', retired: false }, { vehicles: 1 }).action === 'retire'
    && decideCustomerRemoval({ product: 'hd', retired: false }, { hd_quotes: 1 }).action === 'retire')
  record('pure: counts are named separately, vehicles first ("2 vehicles, 3 invoices, 1 work order")',
    describeCustomerCounts('ld', { work_orders: 1, invoices: 3, vehicles: 2 }) === '2 vehicles, 3 invoices, 1 work order')
  record('pure: a retired customer with something on file is refused, an empty one deletes',
    decideCustomerRemoval({ product: 'ld', retired: true }, { vehicles: 1 }).action === 'refuse' && decideCustomerRemoval({ product: 'ld', retired: true }, {}).action === 'delete')
  record('pure: a live Fleet Pro subscription refuses, whatever is on file',
    decideCustomerRemoval({ product: 'hd', retired: false, fleetProLive: true }, {}).action === 'refuse'
    && isFleetProLive({ fleet_pro_enabled: true, fleet_pro_status: 'trialing' }) && !isFleetProLive({ fleet_pro_enabled: true, fleet_pro_status: 'canceled' })
    && !isFleetProLive({ fleet_pro_enabled: false, fleet_pro_status: 'active' }))
  record('pure: HD Fleet Pro records block a delete', decideCustomerRemoval({ product: 'hd', retired: false }, { fleet_pro_drivers: 1 }).action === 'retire')
  record('pure: the button follows the decision', customerButtonLabel(withVeh) === 'Retire customer' && customerButtonLabel({ action: 'delete', reason: '' }) === 'Delete customer')
}

async function ld(): Promise<void> {
  const mkCust = async (tag: string, extra: Row = {}) => track('customers', await insert('customers', { user_id: OWNER, first_name: MARK, last_name: `Cd${TS} ${tag}`, ...extra }))

  // 1) nothing on file -> delete
  const c0 = await mkCust('Empty')
  const g0 = await api('GET', `/api/customers/${c0.id}/remove`)
  record('LD: an empty customer reads "delete" with no counts', g0.status === 200 && g0.json.action === 'delete' && describeCustomerCounts('ld', g0.json.counts as Row as never) === '')
  const r0 = await api('POST', `/api/customers/${c0.id}/remove`)
  record('LD: ...and is deleted', r0.status === 200 && r0.json.action === 'delete' && !(await one(`customers?select=id&id=eq.${c0.id}`)), `-> ${r0.status}`)

  // 2) vehicles + service history + documents
  const email = `smoke-cd-${TS}@example.com`
  const c1 = await mkCust('Full', { email, phone: '555-010-' + String(TS).slice(-4) })
  const v1 = track('vehicles', await insert('vehicles', { customer_id: c1.id, year: 2015, make: 'SMOKECD', model: 'One' }))
  const v2 = track('vehicles', await insert('vehicles', { customer_id: c1.id, year: 2016, make: 'SMOKECD', model: 'Two' }))
  const sh = track('service_history', await insert('service_history', { vehicle_id: v1.id, service_date: new Date().toISOString().slice(0, 10), service_type: 'Oil Change', tech_notes: `${MARK} Cd` }))
  const inv = await copyReal('invoices', 'invoice_number', { customer_id: c1.id, vehicle_id: v1.id, invoice_number: `${MARK}-CD-INV-${TS}` })
  const wo  = await copyReal('work_orders', 'work_order_number', { customer_id: c1.id, vehicle_id: v2.id, work_order_number: `${MARK}-CD-WO-${TS}` })

  const g1 = await api('GET', `/api/customers/${c1.id}/remove`)
  const shown = describeCustomerCounts('ld', (g1.json.counts ?? {}) as Record<string, number>)
  record('LD: the counts shown match reality, vehicles named separately', shown === '2 vehicles, 1 invoice, 1 work order', shown)
  record('LD: a customer with vehicles is offered retire, not delete', g1.json.action === 'retire')

  const d1 = await api('DELETE', `/api/customers/${c1.id}`)
  record('LD: the old DELETE route refuses a customer with vehicles (409)', d1.status === 409, `-> ${d1.status}`)
  const after = async () => ({
    cust: await one(`customers?select=id,retired_at&id=eq.${c1.id}`),
    veh: (await rest(`vehicles?select=id&customer_id=eq.${c1.id}`)).length,
    sh: !!(await one(`service_history?select=id&id=eq.${sh.id}`)),
    inv: await one(`invoices?select=customer_id,total&id=eq.${inv.id}`),
    wo: await one(`work_orders?select=customer_id,grand_total&id=eq.${wo.id}`),
  })
  const a1 = await after()
  record('LD: ...and the customer, both vehicles, the service history and the documents are all still there',
    !!a1.cust && a1.veh === 2 && a1.sh && a1.inv?.customer_id === c1.id && a1.wo?.customer_id === c1.id)

  const r1 = await api('POST', `/api/customers/${c1.id}/remove`)
  const a2 = await after()
  record('LD: remove retires it - row kept, retired_at set', r1.status === 200 && r1.json.action === 'retire' && !!a2.cust?.retired_at, `-> ${r1.status} ${r1.json.action ?? r1.json.error}`)
  record('LD: retire leaves vehicles, service history and documents untouched (totals too)',
    a2.veh === 2 && a2.sh && a2.inv?.customer_id === c1.id && a2.wo?.customer_id === c1.id && a2.inv?.total === inv.total && a2.wo?.grand_total === wo.grand_total)

  const ids = (x: unknown) => ((x ?? []) as Row[]).map(c => c.id)
  const list = await api('GET', `/api/customers?search=${encodeURIComponent(`Cd${TS}`)}`)
  const ret  = await api('GET', `/api/customers?search=${encodeURIComponent(`Cd${TS}`)}&retired=1`)
  record('LD: the retired customer is gone from the customer picker search', list.status === 200 && !ids(list.json.customers).includes(c1.id))
  record('LD: ...and listed by the Retired filter', ids(ret.json.customers).includes(c1.id))
  const dup = await api('POST', '/api/customers', { first_name: MARK, last_name: `Cd${TS} Again`, email })
  const dupId = String((dup.json.customer as Row | undefined)?.id ?? '')
  record('LD: creating with the retired customer\'s email makes a new customer, never re-links the retired one',
    (dup.status === 201 || dup.status === 200) && !!dupId && dupId !== c1.id, `-> ${dup.status} ${dup.json.deduped ? 'deduped' : ''}`)
  if (dupId) made.customers.add(dupId)
  const again = await api('POST', `/api/customers/${c1.id}/remove`)
  record('LD: removing a retired customer with things on file is refused (409)', again.status === 409)
}

async function hd(): Promise<void> {
  const f0 = track('hd_fleet_accounts', await insert('hd_fleet_accounts', { user_id: OWNER, fleet_name: `${MARK} Cd Empty ${TS}` }))
  const r0 = await api('POST', `/api/hd/fleet-accounts/${f0.id}/remove`)
  record('HD: an empty fleet account is deleted', r0.status === 200 && r0.json.action === 'delete' && !(await one(`hd_fleet_accounts?select=id&id=eq.${f0.id}`)), `-> ${r0.status}`)

  const f1 = track('hd_fleet_accounts', await insert('hd_fleet_accounts', { user_id: OWNER, fleet_name: `${MARK} Cd Fleet ${TS}` }))
  const u1 = track('hd_units', await insert('hd_units', { user_id: OWNER, fleet_account_id: f1.id, unit_number: `${MARK}-CD-${TS}`, manufacturer: 'Carrier', model: 'X4', status: 'active', active: true }))
  const inv = await copyReal('hd_invoices', 'invoice_number', { fleet_account_id: f1.id, unit_id: u1.id, customer_id: null, work_order_number: null, invoice_number: `${MARK}-CD-HINV-${TS}` })
  const g1 = await api('GET', `/api/hd/fleet-accounts/${f1.id}/remove`)
  const shown = describeCustomerCounts('hd', (g1.json.counts ?? {}) as Record<string, number>)
  record('HD: counts match reality ("1 unit, 1 invoice")', shown === '1 unit, 1 invoice', shown)

  // A live Fleet Pro subscription refuses even a retire (this run's own account row).
  await fetch(`${SUPA}/rest/v1/hd_fleet_accounts?id=eq.${f1.id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ fleet_pro_enabled: true, fleet_pro_status: 'active' }) })
  const fp = await api('POST', `/api/hd/fleet-accounts/${f1.id}/remove`)
  record('HD: a live Fleet Pro subscription refuses removal (409), account untouched',
    fp.status === 409 && !(await one(`hd_fleet_accounts?select=retired_at&id=eq.${f1.id}`))?.retired_at, `-> ${fp.status}`)
  await fetch(`${SUPA}/rest/v1/hd_fleet_accounts?id=eq.${f1.id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ fleet_pro_enabled: false, fleet_pro_status: null }) })

  const r1 = await api('POST', `/api/hd/fleet-accounts/${f1.id}/remove`)
  const acct = await one(`hd_fleet_accounts?select=retired_at&id=eq.${f1.id}`)
  const unit = await one(`hd_units?select=fleet_account_id,active&id=eq.${u1.id}`)
  const invA = await one(`hd_invoices?select=fleet_account_id,total&id=eq.${inv.id}`)
  record('HD: remove retires it; the unit and the invoice are untouched',
    r1.json.action === 'retire' && !!acct?.retired_at && unit?.fleet_account_id === f1.id && unit?.active === true && invA?.fleet_account_id === f1.id && invA?.total === inv.total,
    `-> ${r1.status} ${r1.json.action ?? r1.json.error}`)
  const ids = (x: unknown) => ((x ?? []) as Row[]).map(c => c.id)
  const list = await api('GET', `/api/hd/fleet-accounts?search=${encodeURIComponent(`Cd Fleet ${TS}`)}`)
  const ret  = await api('GET', `/api/hd/fleet-accounts?search=${encodeURIComponent(`Cd Fleet ${TS}`)}&retired=1`)
  const listed = (list.json.accounts ?? list.json.fleet_accounts ?? list.json.rows) as unknown
  const retListed = (ret.json.accounts ?? ret.json.fleet_accounts ?? ret.json.rows) as unknown
  record('HD: the retired account is gone from the picker API and listed by ?retired=1',
    list.status === 200 && Array.isArray(listed) && !ids(listed).includes(f1.id) && ids(retListed).includes(f1.id), `keys ${Object.keys(list.json).join(',')}`)
  const wo = await fetch(`${BASE}/hd/work-orders?new=1`, { headers: { cookie } }).then(r => r.text())
  const hub = await fetch(`${BASE}/hd/intel?view=retired_customers`, { headers: { cookie } }).then(r => r.text())
  const hubAll = await fetch(`${BASE}/hd/intel`, { headers: { cookie } }).then(r => r.text())
  const name = `${MARK} Cd Fleet ${TS}`
  record('HD: the work-order form\'s customer picker leaves it out', !wo.includes(name))
  record('HD: Intel Hub hides it and its Retired Customers filter lists it', !hubAll.includes(name) && hub.includes(name) && hub.includes('retired-customers'))
}

async function crossAccount(): Promise<void> {
  const res = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email: `smoke-reefer-cd-${TS}@example.com`, password: `Smk-${TS}-x9!`, email_confirm: true, user_metadata: { full_name: `${MARK} cd`, business_name: `${MARK} Cd Shop` } }),
  })
  const u = await res.json().catch(() => ({})) as { id?: string }
  if (!record('cross-account: a throwaway account is created', res.ok && !!u.id, `-> ${res.status}`)) return
  users.add(u.id!)
  const c = await insert('customers', { user_id: u.id, first_name: MARK, last_name: `Cd other ${TS}` })
  const f = await insert('hd_fleet_accounts', { user_id: u.id, fleet_name: `${MARK} Cd other ${TS}` })
  const a = await api('POST', `/api/customers/${c.id}/remove`)
  const b = await api('GET', `/api/customers/${c.id}/remove`)
  const d = await api('DELETE', `/api/customers/${c.id}`)
  const e = await api('POST', `/api/hd/fleet-accounts/${f.id}/remove`)
  record('cross-account: another account\'s customer and fleet account are 404 everywhere', [a, b, d, e].every(x => x.status === 404), [a, b, d, e].map(x => x.status).join('/'))
  record('cross-account: and both are untouched',
    !!(await one(`customers?select=id,retired_at&id=eq.${c.id}&retired_at=is.null`)) && !!(await one(`hd_fleet_accounts?select=id&id=eq.${f.id}&retired_at=is.null`)))
}

;(async () => {
  console.log(`VERIFY customer delete  ${BASE}`)
  pure()
  try {
    cookie = (await openSession(OWNER)).cookie
    for (const [name, fn] of [['LD', ld], ['HD', hd], ['cross-account', crossAccount]] as const) {
      try { await fn() } catch (e) { record(`${name} flow ran to the end`, false, e instanceof Error ? e.message : String(e)) }
    }
  } finally { await cleanup() }
  const failed = results.filter(r => !r).length
  console.log(`\n  ${results.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
