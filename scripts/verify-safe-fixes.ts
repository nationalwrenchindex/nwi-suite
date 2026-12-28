// VERIFY workstream 1 (safe-fixes, Dec 28) against a DEPLOYED site (migration 203).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-safe-fixes.ts
//
//   1a Outstanding = unpaid + sent + overdue, matched against the database.
//   1b /api/parts/stock names the work orders behind every allocated quantity.
//   1c /hd/inventory redirects to the Parts inventory tab.
//   1d A Truck unit's form renders mileage / VIN / Next Service Due and SAVES them through
//      the real server action; a non-truck unit's form does not render them and its save
//      leaves those columns untouched; Serial Number is never moved.
//   1e Expense vendor, cents, edit (PATCH), notes round trip; a bare DATE prints its day.
//   1f Estimated hours accept tenths (rendered step).
// Fixtures copy a REAL hd_units row of the smoke account. Everything made is deleted in finally.

import { loadEnv, openSession } from './lib/smoke-session'
import { formatDateOnly, localTodayISO } from '../src/lib/date-only'
import { outstandingFromTotals } from '../src/lib/hd/outstanding'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const TS = Date.now()
type Row = Record<string, unknown>

const results: boolean[] = []
const record = (step: string, ok: boolean, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Sf safe fixes  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
async function rest(q: string, init?: RequestInit): Promise<Row[]> {
  const res = await fetch(`${SUPA}/rest/v1/${q}`, { ...init, headers: { ...SVC_H, Prefer: 'return=representation', ...(init?.headers ?? {}) } })
  const j = await res.json().catch(() => [])
  if (!res.ok) throw new Error(`REST ${q} -> ${res.status} ${JSON.stringify(j).slice(0, 200)}`)
  return (Array.isArray(j) ? j : [j]) as Row[]
}
let cookie = ''
const app = (path: string, init?: RequestInit) =>
  fetch(`${BASE}${path}`, { ...init, headers: { cookie, ...(init?.headers as Record<string, string> ?? {}) } })

const madeUnits: string[] = []
const madeExpenses: string[] = []
const madeAllocs: string[] = []

/** Submit the page's server-action form the way a browser without JS would. */
async function submitUnitForm(editId: string, fields: Record<string, string>): Promise<{ status: number; location: string | null; error?: string }> {
  const html = await (await app(`/hd/fleet-units?edit=${editId}`)).text()
  const actionInputs = [...html.matchAll(/<input[^>]*name="\$ACTION_[^"]+"[^>]*>/g)].map(m => m[0])
  if (!actionInputs.length) return { status: 0, location: null, error: 'no $ACTION_ input on the unit form' }
  const fd = new FormData()
  const unesc = (v: string) => v.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  for (const tag of actionInputs) {
    const name = /name="([^"]+)"/.exec(tag)![1]
    fd.append(name, unesc(/value="([^"]*)"/.exec(tag)?.[1] ?? ''))
  }
  for (const [k, v] of Object.entries(fields)) fd.append(k, v)
  const res = await app(`/hd/fleet-units?edit=${editId}`, { method: 'POST', body: fd, redirect: 'manual' })
  return { status: res.status, location: res.headers.get('location') ?? res.headers.get('x-action-redirect') }
}

async function main() {
  cookie = (await openSession(OWNER)).cookie
  console.log(`BASE ${BASE}`)

  // ── 1a Outstanding ──
  const inv = await (await app('/api/hd/invoices?totals=1')).json() as { totals?: Record<string, number> }
  const dbRows = await rest(`hd_invoices?select=status,total&user_id=eq.${OWNER}&limit=1000`)
  const owedDb = Math.round(dbRows.filter(r => ['unpaid', 'sent', 'overdue'].includes(String(r.status))).reduce((s, r) => s + Number(r.total ?? 0), 0) * 100) / 100
  const sentDb = dbRows.filter(r => r.status === 'sent').reduce((s, r) => s + Number(r.total ?? 0), 0)
  record('1a outstanding = unpaid + sent + overdue, equal to the database', outstandingFromTotals(inv.totals) === owedDb, `api ${outstandingFromTotals(inv.totals)} db ${owedDb}`)
  record('1a sent invoices are inside Outstanding (fixture has some)', sentDb > 0 && (outstandingFromTotals(inv.totals) ?? 0) >= sentDb, `sent ${sentDb}`)
  record('1a no totals -> no figure, never $0', outstandingFromTotals(null) === null && outstandingFromTotals(undefined) === null)

  // ── 1b held_by ── an allocation of our own, so this cannot pass on an empty set
  const [invRow] = await rest(`inventory?select=part_id,location_id&user_id=eq.${OWNER}&limit=1`)
  const [woRow] = await rest(`hd_work_orders?select=id,work_order_number&user_id=eq.${OWNER}&work_order_number=not.is.null&status=neq.completed&limit=1`)
  if (!invRow || !woRow) throw new Error('smoke account has no inventory row or work order to allocate against')
  const [alloc] = await rest('stock_allocation', { method: 'POST', body: JSON.stringify({ user_id: OWNER, part_id: invRow.part_id, location_id: invRow.location_id, work_order_kind: 'hd', work_order_id: woRow.id, quantity: 3 }) })
  madeAllocs.push(String(alloc.id))
  const stock = await (await app('/api/parts/stock')).json() as { stock?: Array<Row & { held_by?: Array<{ quantity: number; number: string | null }> }> }
  const rows = stock.stock ?? []
  const allocated = rows.filter(r => Number(r.allocated) > 0)
  record('1b every stock row carries held_by', rows.length > 0 && rows.every(r => Array.isArray(r.held_by)), `${rows.length} rows`)
  record('1b held_by quantities add up to allocated on every allocated row',
    allocated.every(r => (r.held_by ?? []).reduce((s, h) => s + h.quantity, 0) === Number(r.allocated)),
    `${allocated.length} allocated rows`)
  const mine = rows.find(r => r.part_id === invRow.part_id && r.location_id === invRow.location_id)
  record('1b the fixture allocation shows its work order number', !!mine && (mine.held_by ?? []).some(h => h.number === woRow.work_order_number && h.quantity >= 3), JSON.stringify(mine?.held_by))
  record('1b held_by names a work order number', allocated.every(r => (r.held_by ?? []).every(h => typeof h.number === 'string' && h.number.length > 0)),
    allocated.map(r => (r.held_by ?? []).map(h => `${h.quantity} on ${h.number}`).join(', ')).join(' | ') || 'no allocated rows')

  // ── 1c redirect ──
  const red = await app('/hd/inventory', { redirect: 'manual' })
  const loc = red.headers.get('location') ?? ''
  record('1c /hd/inventory redirects to the Parts inventory tab', [307, 308, 303, 302].includes(red.status) && loc.includes('/hd/parts?tab=inventory'), `${red.status} ${loc}`)

  // ── 1d truck fields ──
  const cats = await rest(`hd_equipment_categories?select=id,name&user_id=eq.${OWNER}`)
  const truckCat = cats.find(c => c.name === 'Truck'), reeferCat = cats.find(c => c.name === 'Reefer Unit')
  const [real] = await rest(`hd_units?select=*&user_id=eq.${OWNER}&active=eq.true&limit=1`)
  if (!truckCat || !reeferCat || !real) throw new Error('smoke account has no Truck / Reefer Unit category or no unit to copy')
  const base = { ...real }
  for (const k of ['id', 'created_at', 'updated_at', 'retired_at', 'retired_by']) delete base[k]
  const serialTruck = `SMOKE-SF-T${TS}`, serialReefer = `SMOKE-SF-R${TS}`
  const [truck] = await rest('hd_units', { method: 'POST', body: JSON.stringify({ ...base, unit_number: `SMOKE-SF-T${TS}`, serial_number: serialTruck, category_id: truckCat.id, vin: null, next_service_due: null, current_odometer: null }) })
  madeUnits.push(String(truck.id))
  const [reefer] = await rest('hd_units', { method: 'POST', body: JSON.stringify({ ...base, unit_number: `SMOKE-SF-R${TS}`, serial_number: serialReefer, category_id: reeferCat.id, vin: 'SMOKEVINKEEP00001', next_service_due: '2027-01-15', current_odometer: 1234 }) })
  madeUnits.push(String(reefer.id))

  const truckHtml = await (await app(`/hd/fleet-units?edit=${truck.id}`)).text()
  record('1d truck unit form renders Mileage, VIN, Next Service Due',
    /data-testid="unit-truck-fields"[^>]*data-shown="true"/.test(truckHtml) && truckHtml.includes('name="current_odometer"') && truckHtml.includes('name="unit_vin"') && truckHtml.includes('name="next_service_due"'))
  record('1d truck unit form keeps Serial Number and the reefer fields (nothing removed)', truckHtml.includes('name="serial_number"') && truckHtml.includes('name="refrigerant_type"'))
  const reeferHtml = await (await app(`/hd/fleet-units?edit=${reefer.id}`)).text()
  record('1d reefer unit form does not render the truck fields', /data-testid="unit-truck-fields"[^>]*data-shown="false"/.test(reeferHtml) && !reeferHtml.includes('name="unit_vin"'))

  const common = (u: Row) => ({
    unit_id: String(u.id), unit_number: String(u.unit_number), manufacturer: String(u.manufacturer ?? 'Thermo King'),
    model: String(u.model ?? 'Unknown'), serial_number: String(u.serial_number), category_id: String(u.category_id),
    refrigerant_type: String(u.refrigerant_type ?? 'R-404A'),
  })
  const s1 = await submitUnitForm(String(truck.id), { ...common(truck), truck_fields: '1', current_odometer: '412000', unit_vin: '1fujgldr 9clbp8834', next_service_due: '2027-03-01' })
  record('1d truck save went through the real form action', !s1.error && s1.status >= 200 && s1.status < 400, s1.error ?? `${s1.status} ${s1.location}`)
  const [t2] = await rest(`hd_units?select=vin,current_odometer,current_odometer_at,next_service_due,serial_number&id=eq.${truck.id}`)
  record('1d truck save wrote mileage, VIN (spaces out, upper case) and Next Service Due',
    Number(t2.current_odometer) === 412000 && t2.vin === '1FUJGLDR9CLBP8834' && t2.next_service_due === '2027-03-01', JSON.stringify(t2))
  record('1d mileage reading dated when it changed', typeof t2.current_odometer_at === 'string' && String(t2.current_odometer_at).length === 10, String(t2.current_odometer_at))
  record('1d Serial Number untouched by the truck save', t2.serial_number === serialTruck)

  const s2 = await submitUnitForm(String(reefer.id), { ...common(reefer) })
  record('1d reefer save went through the real form action', !s2.error && s2.status >= 200 && s2.status < 400, s2.error ?? `${s2.status}`)
  const [r2] = await rest(`hd_units?select=vin,current_odometer,next_service_due,serial_number&id=eq.${reefer.id}`)
  record('1d a non-truck save leaves vin / mileage / next service untouched',
    r2.vin === 'SMOKEVINKEEP00001' && Number(r2.current_odometer) === 1234 && r2.next_service_due === '2027-01-15' && r2.serial_number === serialReefer, JSON.stringify(r2))

  // ── 1e expenses ──
  const post = await app('/api/hd/expenses', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'Parts', description: `SMOKE SF expense ${TS}`, vendor: 'SMOKE Vendor', amount: '12.34', expense_date: '2026-12-05', notes: 'SMOKE note' }) })
  const pj = await post.json() as { expense?: Row }
  if (pj.expense?.id) madeExpenses.push(String(pj.expense.id))
  record('1e expense saves vendor, cents, bare date and notes', post.status === 201 && pj.expense?.vendor === 'SMOKE Vendor' && Number(pj.expense?.amount) === 12.34 && pj.expense?.expense_date === '2026-12-05' && pj.expense?.notes === 'SMOKE note', JSON.stringify(pj).slice(0, 200))
  const patch = await app('/api/hd/expenses', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: pj.expense?.id, category: 'Tools', description: `SMOKE SF expense ${TS} edited`, vendor: 'SMOKE Vendor 2', amount: '56.78', expense_date: '2026-12-06', notes: '' }) })
  const pt = await patch.json() as { expense?: Row }
  record('1e a saved expense can be edited', patch.status === 200 && Number(pt.expense?.amount) === 56.78 && pt.expense?.vendor === 'SMOKE Vendor 2' && pt.expense?.category === 'Tools' && pt.expense?.notes === null, JSON.stringify(pt).slice(0, 200))
  const listed = (await (await app('/api/hd/expenses')).json() as { expenses: Row[] }).expenses.find(e => e.id === pj.expense?.id)
  record('1e the list read returns vendor and notes', !!listed && 'vendor' in listed && 'notes' in listed)
  const other = await app('/api/hd/expenses', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: '00000000-0000-0000-0000-000000000000', category: 'Tools', description: 'x', amount: '1', expense_date: '2026-12-06' }) })
  record('1e editing an expense that is not yours -> 404', other.status === 404, String(other.status))
  record('1e a bare date prints its own day (not the evening before)', formatDateOnly('2026-12-05') === 'Dec 5, 2026', formatDateOnly('2026-12-05'))
  record('1e local today is the local calendar day', localTodayISO(new Date(2026, 11, 28, 23, 30)) === '2026-12-28')

  // ── 1f tenths ──
  const woNew = await (await app('/hd/work-orders?new=1')).text()
  record('1f estimated hours accept tenths', /step="0\.1"/.test(woNew) && !/step="0\.5"/.test(woNew), [...woNew.matchAll(/step="[^"]*"/g)].map(m => m[0]).join(' ') || 'no step attributes')
}

main().catch(e => { record('crashed', false, e instanceof Error ? e.message : String(e)) }).finally(async () => {
  for (const id of madeAllocs) await rest(`stock_allocation?id=eq.${id}&user_id=eq.${OWNER}`, { method: 'DELETE' }).catch(e => console.log('cleanup alloc', id, e.message))
  for (const id of madeExpenses) await rest(`hd_expenses?id=eq.${id}&user_id=eq.${OWNER}`, { method: 'DELETE' }).catch(() => {})
  for (const id of madeUnits) await rest(`hd_units?id=eq.${id}&user_id=eq.${OWNER}`, { method: 'DELETE' }).catch(e => console.log('cleanup unit', id, e.message))
  const leftU = await rest(`hd_units?select=id&user_id=eq.${OWNER}&unit_number=like.SMOKE-SF-*`)
  const leftE = await rest(`hd_expenses?select=id&user_id=eq.${OWNER}&description=like.SMOKE SF expense*`)
  const pass = results.filter(Boolean).length, fail = results.length - pass
  console.log(`\nSf: ${pass} passed, ${fail} failed; left behind ${leftU.length} units, ${leftE.length} expenses`)
  process.exit(fail || leftU.length || leftE.length ? 1 : 0)
})
