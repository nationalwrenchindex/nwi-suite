// VERIFY unit removal (Phase 11), both products, against a DEPLOYED site (migration 202).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-unit-removal.ts
//
// THE RULE UNDER TEST: removing a unit never deletes a work order, invoice or quote.
//
// Pure section (no network): decideUnitRemoval, the dialog wording, the snapshot fill.
// Live section, as the smoke account (4a8c046f), on rows this run creates:
//   * delete with zero documents          -> the unit row is gone;
//   * retire with documents               -> row present, flag set, documents intact and
//                                            still linked, totals unchanged;
//   * delete with documents, keepHistory false -> unit gone, every invoice / work order /
//     quote STILL PRESENT, totals unchanged, link cleared, the unit's description
//     written onto the document - and STILL RENDERING (LD: API + customer copy);
//   * a document's own unit text is never overwritten by the fill;
//   * LD hand-logged service history refuses a delete (409) and the row stays;
//   * a retired unit is absent from the pickers and present in the Retired view;
//   * PUT cannot un-retire a vehicle; a retired unit can be deleted afterwards;
//   * missing / non-boolean keepHistory -> 400; another account's unit -> 404 and untouched
//     (that account is a throwaway created here, never a real one).
// Document fixtures are COPIES OF REAL ROWS of the smoke account, not assumed shapes.
// Every row it creates is deleted in finally. Exit 1 on any failure.

import { randomUUID } from 'crypto'
import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import {
  decideUnitRemoval, describeCounts, removeButtonLabel, deleteWarning, showsKeepHistory,
  snapshotPatch, vehicleFromSnapshot, readKeepHistory, LD_SNAPSHOT, HD_SNAPSHOT, KEEP_HISTORY_HELP,
} from '../src/lib/unit-removal'
import { EQUIPMENT_TYPES } from '../src/lib/hd/equipment/forms'

loadEnv()

const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const MARK  = 'SMOKE'
const TS    = Date.now()

type Row = Record<string, unknown>
const results: Array<{ ok: boolean }> = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push({ ok })
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Ur unit removal  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}

let cookie = ''

async function rest(q: string): Promise<Row[]> {
  const res = await fetch(`${SUPA}/rest/v1/${q}`, { headers: SVC_H })
  const j = await res.json()
  if (!Array.isArray(j)) throw new Error(`REST ${q} -> ${JSON.stringify(j).slice(0, 200)}`)
  return j as Row[]
}
async function insert(table: string, row: Row): Promise<Row> {
  const res = await fetch(`${SUPA}/rest/v1/${table}`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify(row) })
  const j = await res.json()
  if (!res.ok || !Array.isArray(j) || !j[0]) throw new Error(`insert ${table} -> ${res.status} ${JSON.stringify(j).slice(0, 300)}`)
  return j[0] as Row
}
async function api(method: string, path: string, body?: unknown, raw = false): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { cookie, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : raw ? String(body) : JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}
async function page(path: string): Promise<{ status: number; html: string }> {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie } })
  return { status: res.status, html: await res.text() }
}
const one = async (q: string): Promise<Row | null> => (await rest(q))[0] ?? null

// ── what this run creates, removed in finally ────────────────────────────────
const made: Record<string, Set<string>> = {
  invoices: new Set(), work_orders: new Set(), quotes: new Set(), service_history: new Set(),
  vehicles: new Set(), customers: new Set(),
  hd_invoices: new Set(), hd_work_orders: new Set(), hd_quotes: new Set(), hd_units: new Set(), hd_fleet_accounts: new Set(),
}
const throwawayUsers = new Set<string>()
const track = (t: string, r: Row) => { made[t].add(String(r.id)); return r }

async function cleanup(): Promise<void> {
  const order = ['invoices', 'work_orders', 'quotes', 'service_history', 'vehicles', 'customers',
    'hd_invoices', 'hd_work_orders', 'hd_quotes', 'hd_units', 'hd_fleet_accounts']
  for (const t of order) for (const id of made[t]) await fetch(`${SUPA}/rest/v1/${t}?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const uid of throwawayUsers) {
    for (const t of ['hd_units', 'hd_fleet_accounts', 'customers']) await fetch(`${SUPA}/rest/v1/${t}?user_id=eq.${uid}`, { method: 'DELETE', headers: SVC_H })
    await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { method: 'DELETE', headers: SVC_H })
  }
  let left = 0
  for (const t of order) {
    const ids = [...made[t]]
    if (ids.length) left += (await rest(`${t}?select=id&id=in.(${ids.join(',')})`)).length
  }
  for (const uid of throwawayUsers) {
    const r = await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { headers: SVC_H })
    if (r.ok) left++
  }
  record('every row this run created is deleted (and the throwaway account)', left === 0, `${left} left`)
}

// ── a document copied from a REAL row of the smoke account ───────────────────
const STRIP = ['id', 'created_at', 'updated_at', 'public_token', 'converted_invoice_id', 'source_quote_id', 'source_work_order_id',
  'job_id', 'parent_quote_id', 'garage_service_record_id', 'quote_id', 'work_order_id', 'customer_viewed_at']
async function copyReal(table: string, numberCol: string, overrides: Row): Promise<Row> {
  const real = await one(`${table}?select=*&user_id=eq.${OWNER}&${numberCol}=not.like.${MARK}*&order=created_at.desc&limit=1`)
  if (!real) throw new Error(`no real ${table} row on the smoke account to copy`)
  const row: Row = { ...real }
  for (const k of STRIP) delete row[k]
  if ('public_token' in real) row.public_token = randomUUID()
  if ('is_autosave' in real) row.is_autosave = false
  return track(table, await insert(table, { ...row, ...overrides }))
}

// ═════════════════════════════════════════════════════════════════════════════
function pure(): void {
  const LD0 = {}, LDdocs = { work_orders: 4, invoices: 2, quotes: 1 }, LDhist = { invoices: 1, service_history: 3 }
  record('pure: counts read "4 work orders, 2 invoices, 1 quote"', describeCounts('ld', LDdocs) === '4 work orders, 2 invoices, 1 quote', describeCounts('ld', LDdocs))
  record('pure: zero counts delete, whatever the box says',
    decideUnitRemoval({ product: 'ld', retired: false }, LD0, { keepHistory: true }).action === 'delete'
    && decideUnitRemoval({ product: 'hd', retired: false }, LD0, { keepHistory: false }).action === 'delete')
  record('pure: documents + keep history -> retire', decideUnitRemoval({ product: 'ld', retired: false }, LDdocs, { keepHistory: true }).action === 'retire')
  record('pure: documents, box unchecked -> delete (documents survive it)', decideUnitRemoval({ product: 'ld', retired: false }, LDdocs, { keepHistory: false }).action === 'delete')
  const h = decideUnitRemoval({ product: 'ld', retired: false }, LDhist, { keepHistory: false })
  record('pure: owned service history refuses a delete and names it', h.action === 'refuse' && h.reason.includes('3 service records'), h.reason)
  record('pure: HD EPA log and Fleet Pro entries are history', decideUnitRemoval({ product: 'hd', retired: false }, { hd_epa_log: 1 }, { keepHistory: false }).action === 'refuse'
    && decideUnitRemoval({ product: 'hd', retired: false }, { fleet_pro_fuel_log: 2 }, { keepHistory: false }).action === 'refuse')
  record('pure: retiring a retired unit is refused', decideUnitRemoval({ product: 'hd', retired: true }, { hd_invoices: 1 }, { keepHistory: true }).action === 'refuse')
  record('pure: a retired unit with documents can still be deleted', decideUnitRemoval({ product: 'hd', retired: true }, { hd_invoices: 1 }, { keepHistory: false }).action === 'delete')
  record('pure: checkbox only when something links, button follows it',
    !showsKeepHistory('ld', LD0) && showsKeepHistory('ld', LDdocs)
    && removeButtonLabel('ld', LDdocs, true) === 'Retire unit' && removeButtonLabel('ld', LDdocs, false) === 'Delete unit'
    && removeButtonLabel('ld', LD0, true) === 'Delete unit')
  record('pure: warning only when unchecked with documents',
    deleteWarning('ld', LDdocs, true) === null && deleteWarning('ld', LD0, false) === null
    && (deleteWarning('ld', LDdocs, false) ?? '').includes('will no longer link back'))
  record('pure: the helper text is the brief\'s', KEEP_HISTORY_HELP === 'Unit is hidden from job pickers but its past work stays on file.')
  record('pure: keepHistory must be a boolean - missing, null, "true", 1 are rejected',
    readKeepHistory({ keepHistory: true }) === true && readKeepHistory({ keepHistory: false }) === false
    && [undefined, null, {}, { keepHistory: 'true' }, { keepHistory: 1 }, { keepHistory: null }].every(b => readKeepHistory(b) === null))
  const fill = snapshotPatch(LD_SNAPSHOT, { year: 2014, make: 'Ford', model: 'F-150', vin: 'V1', engine: '' }, { vehicle_make: 'Chevy', vehicle_model: null })
  record('pure: the fill writes only EMPTY snapshot columns', fill.vehicle_year === '2014' && fill.vehicle_model === 'F-150' && fill.vehicle_vin === 'V1'
    && !('vehicle_make' in fill) && !('vehicle_engine' in fill), JSON.stringify(fill))
  const hfill = snapshotPatch(HD_SNAPSHOT.hd_aerial_inspections, { unit_number: 'U1', manufacturer: 'Altec', model: 'AT40', serial_number: 'S' }, {})
  record('pure: HD aerial inspections take manufacturer as unit_make', hfill.unit_make === 'Altec' && hfill.unit_number === 'U1')
  const rendered = vehicleFromSnapshot({ vehicle: null, vehicle_year: '2014', vehicle_make: 'Ford', vehicle_model: 'F-150' }) as Row
  record('pure: a document with no vehicle renders from its snapshot', (rendered.vehicle as Row)?.make === 'Ford' && (rendered.vehicle as Row)?.year === 2014)
  const live = { vehicle: { make: 'Live' }, vehicle_make: 'Snap' }
  record('pure: a live vehicle wins over the snapshot', vehicleFromSnapshot(live) === live)
}

// ═════════════════════════════════════════════════════════════════════════════
async function ld(): Promise<void> {
  const cust = track('customers', await insert('customers', { user_id: OWNER, first_name: MARK, last_name: `UnitRemoval ${TS}` }))
  const mkVeh = async (tag: string) => track('vehicles', await insert('vehicles', {
    customer_id: cust.id, year: 2014, make: `SMOKEMAKE${tag}`, model: `UR-${tag}-${TS}`, vin: `SMOKEVIN${tag}${TS}`.slice(0, 17), engine: '5.0L V8',
  }))
  const docs = async (veh: Row, tag: string) => {
    const base = { customer_id: cust.id, vehicle_id: veh.id, vehicle_year: null, vehicle_make: null, vehicle_model: null, vehicle_vin: null, vehicle_engine: null, vehicle_trim: null, vehicle_engine_info: null }
    const wo  = await copyReal('work_orders', 'work_order_number', { ...base, work_order_number: `${MARK}-UR-WO-${tag}-${TS}` })
    const inv = await copyReal('invoices', 'invoice_number', { ...base, invoice_number: `${MARK}-UR-INV-${tag}-${TS}` })
    const q   = await copyReal('quotes', 'quote_number', { ...base, quote_number: `${MARK}-UR-Q-${tag}-${TS}` })
    return { wo, inv, q }
  }

  // 1) zero documents -> delete
  const v0 = await mkVeh('Z')
  const d0 = await api('GET', `/api/vehicles/${v0.id}`)
  record('LD: the detail endpoint returns the counts (zero)', d0.status === 200 && !!d0.json.removal && describeCounts('ld', (d0.json.removal as Row).counts as Row as never) === '', `-> ${d0.status}`)
  const r0 = await api('POST', `/api/vehicles/${v0.id}/remove`, { keepHistory: true })
  record('LD: a vehicle with nothing on file is deleted', r0.status === 200 && r0.json.action === 'delete' && !(await one(`vehicles?select=id&id=eq.${v0.id}`)),
    `-> ${r0.status} ${r0.json.action ?? r0.json.error}`)

  // 2) missing / bad keepHistory -> 400, nothing changes
  const vR = await mkVeh('R')
  const { wo: woR, inv: invR, q: qR } = await docs(vR, 'R')
  const bad1 = await api('POST', `/api/vehicles/${vR.id}/remove`, {})
  const bad2 = await api('POST', `/api/vehicles/${vR.id}/remove`, { keepHistory: 'false' })
  const bad3 = await api('POST', `/api/vehicles/${vR.id}/remove`, 'not json', true)
  record('LD: keepHistory missing, a string, or no body -> 400', bad1.status === 400 && bad2.status === 400 && bad3.status === 400, `${bad1.status}/${bad2.status}/${bad3.status}`)

  // 3) retire with documents
  const dR = await api('GET', `/api/vehicles/${vR.id}`)
  const cR = ((dR.json.removal as Row | undefined)?.counts ?? {}) as Record<string, number>
  record('LD: the counts match reality (1 work order, 1 invoice, 1 quote)', describeCounts('ld', cR) === '1 work order, 1 invoice, 1 quote', describeCounts('ld', cR))
  const before = { wo: woR.grand_total, inv: invR.total, q: qR.grand_total }
  const rR = await api('POST', `/api/vehicles/${vR.id}/remove`, { keepHistory: true })
  const vRow = await one(`vehicles?select=id,retired_at,retired_by&id=eq.${vR.id}`)
  record('LD: retire keeps the row and sets retired_at / retired_by', rR.status === 200 && rR.json.action === 'retire' && !!vRow?.retired_at && vRow?.retired_by === OWNER,
    `-> ${rR.status} ${rR.json.action ?? rR.json.error}`)
  const [woR2, invR2, qR2] = await Promise.all([
    one(`work_orders?select=vehicle_id,grand_total&id=eq.${woR.id}`), one(`invoices?select=vehicle_id,total&id=eq.${invR.id}`), one(`quotes?select=vehicle_id,grand_total&id=eq.${qR.id}`)])
  record('LD: after retire every document is there, still linked, totals unchanged',
    woR2?.vehicle_id === vR.id && invR2?.vehicle_id === vR.id && qR2?.vehicle_id === vR.id
    && woR2?.grand_total === before.wo && invR2?.total === before.inv && qR2?.grand_total === before.q)

  // pickers
  const pick = await api('GET', `/api/vehicles?customer_id=${cust.id}&limit=50`)
  const prof = await api('GET', `/api/customers/${cust.id}`)
  const hub  = await api('GET', `/api/customers/${cust.id}?include_retired=1`)
  const ids  = (x: unknown) => ((x ?? []) as Row[]).map(v => v.id)
  record('LD: a retired vehicle is absent from the vehicle picker', pick.status === 200 && !ids(pick.json.vehicles).includes(vR.id))
  record('LD: ... and from the customer read every job form uses', prof.status === 200 && !ids((prof.json.customer as Row)?.vehicles).includes(vR.id))
  record('LD: ... and present in the Intel Hub (Retired view) read', ids((hub.json.customer as Row)?.vehicles).includes(vR.id))

  // un-retire through PUT is not possible
  await api('PUT', `/api/vehicles/${vR.id}`, { retired_at: null, retired_by: null, notes: `${MARK} put` })
  const stillRetired = await one(`vehicles?select=retired_at,notes&id=eq.${vR.id}`)
  record('LD: PUT cannot un-retire a vehicle', !!stillRetired?.retired_at && stillRetired?.notes === `${MARK} put`, JSON.stringify(stillRetired))

  // retiring again is refused; deleting the retired one works and documents survive
  const again = await api('POST', `/api/vehicles/${vR.id}/remove`, { keepHistory: true })
  record('LD: retiring a retired vehicle is refused (409)', again.status === 409)
  const delR = await api('POST', `/api/vehicles/${vR.id}/remove`, { keepHistory: false })
  record('LD: a retired vehicle can be removed again with keepHistory false', delR.status === 200 && delR.json.action === 'delete' && delR.json.documents_intact === true,
    `-> ${delR.status} ${delR.json.action ?? delR.json.error}`)
  made.vehicles.delete(String(vR.id))

  // 4) delete with documents (live vehicle)
  const vD = await mkVeh('D')
  const { wo: woD, inv: invD, q: qD } = await docs(vD, 'D')
  const totalsD = { wo: woD.grand_total, inv: invD.total, q: qD.grand_total }
  const rD = await api('POST', `/api/vehicles/${vD.id}/remove`, { keepHistory: false })
  record('LD: delete with documents and keepHistory false is a delete', rD.status === 200 && rD.json.action === 'delete' && rD.json.documents_intact === true,
    `-> ${rD.status} ${rD.json.action ?? rD.json.error}`)
  made.vehicles.delete(String(vD.id))
  record('LD: the vehicle row is gone', !(await one(`vehicles?select=id&id=eq.${vD.id}`)))
  const cols = 'id,vehicle_id,vehicle_year,vehicle_make,vehicle_model,vehicle_vin,vehicle_engine'
  const [woD2, invD2, qD2] = await Promise.all([
    one(`work_orders?select=${cols},grand_total&id=eq.${woD.id}`), one(`invoices?select=${cols},total&id=eq.${invD.id}`), one(`quotes?select=${cols},grand_total&id=eq.${qD.id}`)])
  record('LD: every invoice, work order and quote is STILL PRESENT', !!woD2 && !!invD2 && !!qD2)
  record('LD: their totals are unchanged', woD2?.grand_total === totalsD.wo && invD2?.total === totalsD.inv && qD2?.grand_total === totalsD.q,
    `${woD2?.grand_total}/${invD2?.total}/${qD2?.grand_total}`)
  record('LD: their link is cleared and the vehicle is written onto each',
    [woD2, invD2, qD2].every(d => d?.vehicle_id === null && d?.vehicle_make === `SMOKEMAKED` && d?.vehicle_year === '2014' && d?.vehicle_engine === '5.0L V8'),
    JSON.stringify(invD2))
  const invApi = await api('GET', `/api/invoices/${invD.id}`)
  const woApi  = await api('GET', `/api/work-orders/${woD.id}`)
  const qApi   = await api('GET', `/api/quotes/${qD.id}`)
  const mk = (x: unknown) => ((x as Row | undefined)?.vehicle as Row | undefined)?.make
  record('LD: the invoice, work order and quote screens still render the vehicle',
    mk(invApi.json.invoice) === 'SMOKEMAKED' && mk(woApi.json.work_order) === 'SMOKEMAKED' && mk(qApi.json.quote) === 'SMOKEMAKED',
    `${mk(invApi.json.invoice)}/${mk(woApi.json.work_order)}/${mk(qApi.json.quote)}`)
  const custCopy = await fetch(`${BASE}/invoice/${invD2 ? (await one(`invoices?select=public_token&id=eq.${invD.id}`))?.public_token : ''}`)
  const copyText = custCopy.ok ? visibleText(await custCopy.text()) : ''
  record('LD: the customer\'s invoice copy still prints the vehicle', copyText.includes('SMOKEMAKED'), !custCopy.ok ? `-> ${custCopy.status}` : copyText.includes('SMOKEMAKED') ? 'printed' : 'not on the page')

  // 5) hand-logged service history refuses a delete
  const vH = await mkVeh('H')
  track('service_history', await insert('service_history', { vehicle_id: vH.id, service_date: new Date().toISOString().slice(0, 10), service_type: 'Oil Change', tech_notes: `${MARK} UR` }))
  const rH = await api('POST', `/api/vehicles/${vH.id}/remove`, { keepHistory: false })
  record('LD: a vehicle with logged service history refuses a delete (409) and stays',
    rH.status === 409 && rH.json.action === 'refuse' && !!(await one(`vehicles?select=id&id=eq.${vH.id}`)), `-> ${rH.status} ${rH.json.reason ?? rH.json.error}`)
}

// ═════════════════════════════════════════════════════════════════════════════
async function hd(): Promise<void> {
  const fleet = track('hd_fleet_accounts', await insert('hd_fleet_accounts', { user_id: OWNER, fleet_name: `${MARK} UR Fleet ${TS}` }))
  const mkUnit = async (tag: string) => track('hd_units', await insert('hd_units', {
    user_id: OWNER, fleet_account_id: fleet.id, unit_number: `${MARK}-UR-${tag}-${TS}`, manufacturer: 'Thermo King', model: 'SB-210',
    serial_number: `SMKUR${tag}${TS}`, year: 2019, status: 'active', active: true,
  }))
  const docs = async (u: Row, tag: string) => {
    const base = { fleet_account_id: fleet.id, unit_id: u.id, customer_id: null }
    // The work order is created with NO unit text, to prove the fill; the invoice keeps
    // its own, to prove the fill never overwrites.
    const wo  = await copyReal('hd_work_orders', 'work_order_number', { ...base, work_order_number: `${MARK}-UR-WO-${tag}-${TS}`, unit_number: null, unit_manufacturer: null, unit_model: null, unit_serial: null, unit_year: null })
    const inv = await copyReal('hd_invoices', 'invoice_number', { ...base, invoice_number: `${MARK}-UR-INV-${tag}-${TS}`, work_order_number: null, unit_number: `${MARK}-OWN-${tag}` })
    const q   = await copyReal('hd_quotes', 'quote_number', { ...base, quote_number: `${MARK}-UR-Q-${tag}-${TS}` })
    return { wo, inv, q }
  }

  // 1) zero documents -> delete
  const u0 = await mkUnit('Z')
  const r0 = await api('POST', `/api/hd/fleet-units/${u0.id}/remove`, { keepHistory: false })
  record('HD: a unit with nothing on file is deleted', r0.status === 200 && r0.json.action === 'delete' && !(await one(`hd_units?select=id&id=eq.${u0.id}`)),
    `-> ${r0.status} ${r0.json.action ?? r0.json.error}`)
  made.hd_units.delete(String(u0.id))

  const bad = await api('POST', `/api/hd/fleet-units/${u0.id}/remove`, {})
  record('HD: keepHistory missing -> 400', bad.status === 400, `-> ${bad.status}`)

  // 2) retire with documents
  const uR = await mkUnit('R')
  const uA = await mkUnit('A') // control: stays in service, must stay on every picker
  const { wo: woR, inv: invR, q: qR } = await docs(uR, 'R')
  const det = await api('GET', `/api/hd/fleet-units/${uR.id}`)
  const cR = ((det.json.removal as Row | undefined)?.counts ?? {}) as Record<string, number>
  record('HD: the detail endpoint returns counts that match reality', det.status === 200 && describeCounts('hd', cR) === '1 work order, 1 invoice, 1 quote', describeCounts('hd', cR))
  const rR = await api('POST', `/api/hd/fleet-units/${uR.id}/remove`, { keepHistory: true })
  const uRow = await one(`hd_units?select=id,active&id=eq.${uR.id}`)
  record('HD: retire keeps the row and sets active = false', rR.status === 200 && rR.json.action === 'retire' && uRow?.active === false, `-> ${rR.status} ${rR.json.action ?? rR.json.error}`)
  const [woR2, invR2, qR2] = await Promise.all([
    one(`hd_work_orders?select=unit_id,total_amount&id=eq.${woR.id}`), one(`hd_invoices?select=unit_id,total&id=eq.${invR.id}`), one(`hd_quotes?select=unit_id,total&id=eq.${qR.id}`)])
  record('HD: after retire every document is there, still linked, totals unchanged',
    woR2?.unit_id === uR.id && invR2?.unit_id === uR.id && qR2?.unit_id === uR.id
    && woR2?.total_amount === woR.total_amount && invR2?.total === invR.total && qR2?.total === qR.total)

  // pickers - the API every client picker reads, and the server-rendered ones. The
  // page checks use a SEPARATE retired unit linked only to a quote: a work order on a
  // retired unit rightly still shows its unit in the work-order list, so a unit with a
  // work order cannot prove a picker left it out.
  const uP = await mkUnit('P')
  await copyReal('hd_quotes', 'quote_number', { fleet_account_id: fleet.id, unit_id: uP.id, customer_id: null, quote_number: `${MARK}-UR-Q-P-${TS}` })
  const rP = await api('POST', `/api/hd/fleet-units/${uP.id}/remove`, { keepHistory: true })
  record('HD: a second unit (one quote) is retired for the picker checks', rP.status === 200 && rP.json.action === 'retire', `-> ${rP.status} ${rP.json.action ?? rP.json.error}`)
  const ids = (x: unknown) => ((x ?? []) as Row[]).map(v => v.id)
  const list = await api('GET', `/api/hd/fleet-units?fleet_account_id=${fleet.id}&limit=50`)
  const srch = await api('GET', `/api/hd/fleet-units?search=${encodeURIComponent(`${MARK}-UR-`)}&sort=recent&limit=50`)
  record('HD: the unit picker API leaves the retired unit out and keeps the live one',
    list.status === 200 && !ids(list.json.units).includes(uR.id) && ids(list.json.units).includes(uA.id)
    && !ids(srch.json.units).includes(uR.id) && ids(srch.json.units).includes(uA.id))
  const retiredList = await api('GET', `/api/hd/fleet-units?fleet_account_id=${fleet.id}&retired=1`)
  record('HD: ?retired=1 lists only the retired unit', ids(retiredList.json.units).includes(uR.id) && !ids(retiredList.json.units).includes(uA.id))
  for (const p of ['/hd/work-orders?new=1', '/hd/dot-inspections/new', '/hd/aerial-inspections/new?type=pre_use', `/hd/equipment-inspections/new?type=${EQUIPMENT_TYPES[0]}`, `/hd/fleet-accounts/${fleet.id}`, '/hd/units/inspections', `/hd/fleet-units?fleet_account_id=${fleet.id}`]) {
    const pg = await page(p)
    record(`HD: ${p} renders without the retired unit`, pg.status === 200 && !pg.html.includes(String(uP.unit_number)) && pg.html.includes(String(uA.unit_number)),
      `-> ${pg.status}, retired ${pg.html.includes(String(uP.unit_number)) ? 'SHOWN' : 'absent'}, live ${pg.html.includes(String(uA.unit_number)) ? 'shown' : 'ABSENT'}`)
  }
  const fuRet = await page(`/hd/fleet-units?fleet_account_id=${fleet.id}&retired=1`)
  record('HD: Fleet Units with the Retired filter shows it', fuRet.html.includes(String(uP.unit_number)) && !fuRet.html.includes(String(uA.unit_number)))
  const hubAll = await page('/hd/intel?view=units')
  const hubRet = await page('/hd/intel?view=retired')
  record('HD: Intel Hub hides it by default and shows it in the Retired view',
    !hubAll.html.includes(String(uR.unit_number)) && hubRet.html.includes(String(uR.unit_number)) && hubRet.html.includes('data-testid="retired-units"'))
  const panel = await page(`/hd/intel?unit=${uR.id}`)
  record('HD: the retired unit\'s panel still opens, marked RETIRED, with Delete',
    panel.status === 200 && panel.html.includes('unit-retired-badge') && panel.html.includes('remove-unit-open'))

  // 3) delete with documents (the retired one: removed again, keepHistory false)
  const rD = await api('POST', `/api/hd/fleet-units/${uR.id}/remove`, { keepHistory: false })
  record('HD: delete with documents and keepHistory false is a delete', rD.status === 200 && rD.json.action === 'delete' && rD.json.documents_intact === true,
    `-> ${rD.status} ${rD.json.action ?? rD.json.error}`)
  made.hd_units.delete(String(uR.id))
  record('HD: the unit row is gone', !(await one(`hd_units?select=id&id=eq.${uR.id}`)))
  const [woD, invD, qD] = await Promise.all([
    one(`hd_work_orders?select=unit_id,unit_number,unit_manufacturer,unit_serial,total_amount&id=eq.${woR.id}`),
    one(`hd_invoices?select=unit_id,unit_number,unit_manufacturer,total&id=eq.${invR.id}`),
    one(`hd_quotes?select=unit_id,unit_number,total&id=eq.${qR.id}`)])
  record('HD: every invoice, work order and quote is STILL PRESENT, totals unchanged',
    !!woD && !!invD && !!qD && woD.total_amount === woR.total_amount && invD.total === invR.total && qD.total === qR.total)
  record('HD: links cleared; the unit is written onto the work order that had none',
    woD?.unit_id === null && invD?.unit_id === null && qD?.unit_id === null
    && woD?.unit_number === uR.unit_number && woD?.unit_manufacturer === 'Thermo King' && woD?.unit_serial === uR.serial_number, JSON.stringify(woD))
  record('HD: a document\'s own unit text is never overwritten', invD?.unit_number === `${MARK}-OWN-R`, String(invD?.unit_number))
  const woPage = await page(`/hd/work-orders/${woR.id}`)
  record('HD: the work order still renders the unit', woPage.status === 200 && woPage.html.includes(String(uR.unit_number)), `-> ${woPage.status}`)
}

// ═════════════════════════════════════════════════════════════════════════════
async function crossAccount(): Promise<void> {
  // A throwaway account of this run's own - never a real one.
  const email = `smoke-reefer-${TS}@example.com`
  const res = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email, password: `Smk-${TS}-x9!`, email_confirm: true, user_metadata: { full_name: `${MARK} unit removal`, business_name: `${MARK} UR Shop` } }),
  })
  const u = await res.json().catch(() => ({})) as { id?: string }
  if (!record('cross-account: a throwaway account is created', res.ok && !!u.id, `-> ${res.status}`)) return
  throwawayUsers.add(u.id!)
  const unit = await insert('hd_units', { user_id: u.id, unit_number: `${MARK}-UR-X-${TS}`, manufacturer: 'Carrier', model: 'X4', status: 'active', active: true })
  const cust = await insert('customers', { user_id: u.id, first_name: MARK, last_name: `UR other ${TS}` })
  const veh  = await insert('vehicles', { customer_id: cust.id, make: 'SMOKEOTHER', model: 'X' })
  made.vehicles.add(String(veh.id))

  const a = await api('POST', `/api/hd/fleet-units/${unit.id}/remove`, { keepHistory: false })
  const b = await api('GET', `/api/hd/fleet-units/${unit.id}`)
  const c = await api('POST', `/api/vehicles/${veh.id}/remove`, { keepHistory: false })
  record('cross-account: another account\'s unit and vehicle are 404 (remove and detail)', a.status === 404 && b.status === 404 && c.status === 404, `${a.status}/${b.status}/${c.status}`)
  const stillU = await one(`hd_units?select=active&id=eq.${unit.id}`)
  const stillV = await one(`vehicles?select=retired_at&id=eq.${veh.id}`)
  record('cross-account: and both are untouched', stillU?.active === true && !!stillV && stillV.retired_at === null)
  const rnd = await api('POST', `/api/hd/fleet-units/${randomUUID()}/remove`, { keepHistory: true })
  record('a unit that does not exist is 404', rnd.status === 404)
}

;(async () => {
  console.log(`VERIFY unit removal  ${BASE}`)
  pure()
  try {
    const applied = await rest('vehicles?select=retired_at&limit=1').then(() => true, () => false)
    if (record('migration 202 is applied (vehicles.retired_at selects)', applied)) {
      cookie = (await openSession(OWNER)).cookie
      for (const [name, fn] of [['LD', ld], ['HD', hd], ['cross-account', crossAccount]] as const) {
        try { await fn() } catch (e) { record(`${name} flow ran to the end`, false, e instanceof Error ? e.message : String(e)) }
      }
    }
  } finally { await cleanup() }
  const failed = results.filter(r => !r.ok).length
  console.log(`\n  ${results.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
