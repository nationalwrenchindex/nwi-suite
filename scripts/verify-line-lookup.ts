// VERIFY the PART # line lookup (workstream 3, Dec 28; migration 203) against a DEPLOYED site.
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-line-lookup.ts
//
//   * pure: price order part_price -> part_markup -> shop_default; null when the defaults
//     did not load or there is no cost; the HD fill touches EMPTY fields only; LD rows
//     record part_id / unit_cost / markup_percent only where asked, a 0 base is null not 0,
//     and an untouched row is written back verbatim; $0.00 part rows are counted
//   * live: /api/parts/lookup on a fixture inventory row, through each price source,
//     typed with and without its dashes; an unknown number; a superseded one
//   * the inventory API reads and saves the part's markup
//   * an HD line saves its part_id; a non-uuid is stored as none
// Fixtures: an inventory row for a catalog part the smoke account does not stock, and an
// HD work order copied from a real one. Everything made is deleted in finally.

import { loadEnv, openSession } from './lib/smoke-session'
import { resolvePartPrice } from '../src/lib/parts/lookup-price'
import { fillFromLookup, type PartLookup, type LineFillable } from '../src/lib/parts/line-fill'
import { toLineItems, fromLineItems, zeroPricedParts, type EditItem } from '../src/components/shared/line-items'
import { customerLines } from '../src/lib/customer-copy'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const TAG = `LKP${Date.now()}`
type Row = Record<string, unknown>

const results: boolean[] = []
const record = (step: string, ok: boolean, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Ll line lookup  ${step}${detail ? '  -- ' + detail : ''}`)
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
const patch = (table: string, id: unknown, row: Row) => fetch(`${SUPA}/rest/v1/${table}?id=eq.${id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify(row) })
let cookie = ''
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}
const made = { inventory: [] as string[], hd_work_orders: [] as string[] }

function pure(): void {
  const P = (o: Partial<Parameters<typeof resolvePartPrice>[0]>) => resolvePartPrice({ sellPrice: null, markupPercent: null, lastCost: 10, shopDefaultMarkup: 30, ...o })
  record('pure: the part\'s own sell price comes first', JSON.stringify(P({ sellPrice: 17.5, markupPercent: 50 })) === '{"resolved_price":17.5,"price_source":"part_price"}')
  record('pure: then the part\'s own markup', JSON.stringify(P({ markupPercent: 50 })) === '{"resolved_price":15,"price_source":"part_markup"}')
  record('pure: then the shop default', JSON.stringify(P({})) === '{"resolved_price":13,"price_source":"shop_default"}')
  record('pure: defaults not loaded -> null, never a price at 0%', P({ shopDefaultMarkup: null }).resolved_price === null && P({ shopDefaultMarkup: null }).price_source === null)
  record('pure: no cost -> null (a blank cost times any markup is a free part)', P({ lastCost: null }).resolved_price === null && P({ lastCost: 0, markupPercent: 50 }).resolved_price === null)

  const L = (o: Partial<PartLookup>): PartLookup => ({ part_id: 'p1', part_number: '11-9959', description: 'Filter - oil', on_hand: 3, last_cost: 10, found: 'inventory', resolved_price: 15, price_source: 'part_markup', markup_percent: 50, superseded_from: null, ...o })
  const blank: LineFillable = { part_number: '11-9959', description: '', unit_cost: '', markup_percent: '30' }
  const f1 = fillFromLookup(blank, L({}), 30)
  record('fill: an empty line takes description, cost, the part\'s markup and the part_id; stock beside it',
    f1.description === 'Filter - oil' && f1.unit_cost === '10' && f1.markup_percent === '50' && f1.part_id === 'p1' && f1.stock_note === '3 on hand', JSON.stringify(f1))
  const f2 = fillFromLookup<LineFillable>({ part_number: '11-9959', description: 'My words', unit_cost: '8', markup_percent: '40' }, L({}), 30)
  record('fill: what the tech typed is never overwritten', f2.description === 'My words' && f2.unit_cost === '8' && f2.markup_percent === '40', JSON.stringify(f2))
  const f3 = fillFromLookup(blank, L({ price_source: 'part_price', resolved_price: 17.5, markup_percent: null }), 30)
  record('fill: a sell price lands exactly through the markup that makes it', f3.markup_percent === '75', f3.markup_percent)
  const f4 = fillFromLookup(blank, L({ price_source: 'part_price', resolved_price: 10000.01, last_cost: 10000, markup_percent: null }), 30)
  record('fill: a sell price no markup lands on exactly is left alone, not approximated', f4.markup_percent === '30', f4.markup_percent)
  const f5 = fillFromLookup(blank, L({ price_source: 'shop_default', markup_percent: null }), 30)
  record('fill: the shop default changes nothing - the line already carries it', f5.markup_percent === '30')
  record('fill: not stocked / not in catalog / superseded are said quietly',
    fillFromLookup(blank, L({ found: 'catalog', on_hand: null }), 30).stock_note === 'in catalog, not stocked'
    && fillFromLookup(blank, L({ part_id: null, found: 'none' }), 30).stock_note === 'not in catalog'
    && fillFromLookup(blank, L({ superseded_from: '11-9958' }), 30).stock_note === 'superseded by 11-9959; 3 on hand')

  // LD rows.
  const items: EditItem[] = [
    { _id: 'a', description: 'Pump', quantity: 2, unit_price: 100, part_number: '11-9959', part_id: 'p1' },
    { _id: 'b', description: 'Unpriced', quantity: 1, unit_price: 0, part_number: '' },
    { _id: 'c', description: 'Labor', quantity: 1.5, unit_price: 120, part_number: '', kind: 'labor' },
  ]
  const rec = toLineItems({ items, markupPct: 25, laborHours: 0, laborRate: 120, recordLineCost: true })
  record('LD: a part row records part_id, its cost (the pre-markup base) and the markup',
    rec[0].part_id === 'p1' && rec[0].unit_cost === 100 && rec[0].markup_percent === 25 && rec[0].unit_price === 125 && rec[0].total === 250, JSON.stringify(rec[0]))
  record('LD: a 0 base records unit_cost null, never 0; no part_id is null', rec[1].unit_cost === null && rec[1].part_id === null, JSON.stringify(rec[1]))
  record('LD: a labour row records none of them', !('unit_cost' in rec[2]) && !('markup_percent' in rec[2]) && !('part_id' in rec[2]))
  const plain = toLineItems({ items, markupPct: 25, laborHours: 0, laborRate: 120 })
  record('LD: without recordLineCost (the invoice editor, whose price is SELL) the keys are absent',
    plain.every(r => !('unit_cost' in r) && !('markup_percent' in r) && !('part_id' in r)))
  record('LD: what bills is unchanged by recording them', JSON.stringify(plain.map(r => [r.unit_price, r.total])) === JSON.stringify(rec.map(r => [r.unit_price, r.total])))
  const stored = [{ description: 'Old pump', quantity: 1, unit_price: 123.45, total: 123.45, type: 'parts' as const, part_number: '11-9959' }]
  const reopened = fromLineItems(stored, 20, undefined, { withLabor: true })
  const resaved = toLineItems({ items: reopened, markupPct: 20, laborHours: 0, laborRate: 0, recordLineCost: true })
  record('LD: an untouched old row is written back verbatim - no keys added, nothing re-priced', JSON.stringify(resaved) === JSON.stringify(stored), JSON.stringify(resaved))
  const cust = customerLines(rec, true) as unknown as Row[]
  record('LD customer copy strips unit_cost and markup_percent', cust.every(r => !('unit_cost' in r) && !('markup_percent' in r)))
  record('$0.00: an unpriced part counts, labour / included / customer-supplied do not',
    zeroPricedParts(items) === 1 && zeroPricedParts([{ ...items[1], included: true }, { ...items[1], customer_supplied: true }]) === 0)
}

async function live(): Promise<void> {
  const loc = await one(`stock_location?select=id,kind,name&user_id=eq.${OWNER}&is_default=eq.true&limit=1`)
  if (!loc) throw new Error('smoke account has no default stock location')
  const stocked = new Set((await rest(`inventory?select=part_id&user_id=eq.${OWNER}&limit=1000`)).map(r => String(r.part_id)))
  const cands = await rest(`parts?select=id,part_number,part_number_normalized,description&part_number=like.*-*&part_number_normalized=not.is.null&order=part_number&limit=300`)
  const part = cands.find(p => !stocked.has(String(p.id)) && !String(p.part_number).startsWith('37-'))
  if (!part) throw new Error('no catalog part the smoke account does not stock')
  const dupes = await rest(`parts?select=id&part_number_normalized=eq.${part.part_number_normalized}`)
  if (dupes.length !== 1) throw new Error(`fixture part ${part.part_number} is not unique by its normalized number`)
  const inv = await insert('inventory', { user_id: OWNER, part_id: part.id, location_id: loc.id, location_type: loc.kind, location_name: loc.name, on_hand: 0, last_cost: 10, markup_percent: 50, bin: TAG })
  made.inventory.push(String(inv.id))
  const pn = String(part.part_number)
  const look = async (n: string, kind = 'hd') => (await api('GET', `/api/parts/lookup?kind=${kind}&number=${encodeURIComponent(n)}`)).json
  const a = await look(pn)
  record(`lookup ${pn}: the part, this shop's stock and cost, priced from its own markup`,
    a.part_id === part.id && a.found === 'inventory' && a.on_hand === 0 && a.last_cost === 10 && a.resolved_price === 15 && a.price_source === 'part_markup', JSON.stringify(a).slice(0, 220))
  const b = await look(pn.replace(/-/g, ''))
  record('typed without its dashes it is the same part (the ledger\'s normalizer)', b.part_id === part.id, String(b.part_id))
  await patch('inventory', inv.id, { sell_price: 17.5 })
  const c = await look(pn)
  record('a sell price on the part wins', c.resolved_price === 17.5 && c.price_source === 'part_price', JSON.stringify([c.resolved_price, c.price_source]))
  await patch('inventory', inv.id, { sell_price: null, markup_percent: null })
  const prof = await one(`profiles?select=hd_parts_markup_percent,default_parts_markup_percent&id=eq.${OWNER}`)
  const hdDef = Number(prof?.hd_parts_markup_percent), ldDef = Number(prof?.default_parts_markup_percent)
  const d = await look(pn), e = await look(pn, 'ld')
  const at = (m: number) => Math.round(10 * (1 + m / 100) * 100) / 100
  record('neither set: the shop default - HD reads the HD markup, LD the LD one',
    d.price_source === 'shop_default' && d.resolved_price === at(hdDef) && e.price_source === 'shop_default' && e.resolved_price === at(ldDef), JSON.stringify([d.resolved_price, e.resolved_price, hdDef, ldDef]))
  const none = await look(`ZZ-${TAG}`)
  record('an unknown number: nothing, and no price', none.part_id === null && none.found === 'none' && none.resolved_price === null)
  const sup = (await rest(`part_supersession?select=old_number,new_number,old_number_normalized,new_number_normalized&limit=200`))
  let supOk: boolean | null = null, supDetail = 'no supersession whose old number is not itself a part'
  for (const s of sup) {
    if ((await rest(`parts?select=id&part_number_normalized=eq.${s.old_number_normalized}`)).length) continue
    const target = await one(`parts?select=id&part_number_normalized=eq.${s.new_number_normalized}`)
    if (!target) continue
    const r = await look(String(s.old_number))
    supOk = r.part_id === target.id && r.superseded_from === s.old_number
    supDetail = `${s.old_number} -> ${s.new_number}: ${JSON.stringify([r.part_id, r.superseded_from])}`
    break
  }
  record('a superseded number finds its replacement and says so', supOk === true, supDetail)

  // The inventory API: the part's markup is read and saved.
  const set = await api('POST', '/api/parts/stock', { action: 'settings', part_id: part.id, location_id: loc.id, markup_percent: '42.5' })
  const stock = (await api('GET', '/api/parts/stock')).json.stock as Row[] | undefined
  const mine = stock?.find(r => r.inventory_id === inv.id)
  record('inventory: the part\'s markup saves and comes back with its stock row', set.status === 200 && mine?.markup_percent === 42.5, `${set.status} ${mine?.markup_percent}`)
  const bad = await api('POST', '/api/parts/stock', { action: 'settings', part_id: part.id, location_id: loc.id, markup_percent: '-3' })
  record('inventory: a negative markup is refused', bad.status === 422, String(bad.status))

  // An HD line keeps its part_id.
  const realWo = await one(`hd_work_orders?select=*&user_id=eq.${OWNER}&status=neq.draft&work_order_number=not.like.SMOKE*&limit=1`)
  if (!realWo) throw new Error('no real HD work order to copy')
  const copy: Row = { ...realWo }
  for (const k of ['id', 'created_at', 'updated_at', 'converted_invoice_id', 'public_token', 'source_quote_id', 'quote_id']) delete copy[k]
  const wo = await insert('hd_work_orders', { ...copy, work_order_number: `SMOKE-${TAG}`, customer_name: `SMOKE ${TAG}`, customer_id: null, fleet_account_id: null, unit_id: null, status: 'in_progress' })
  made.hd_work_orders.push(String(wo.id))
  const put = await api('PUT', `/api/hd/work-orders/${wo.id}/line-items`, { line_items: [
    { type: 'part', description: 'SMOKE looked up', part_number: pn, quantity: 1, unit_cost: 10, markup_percent: 50, part_id: part.id },
    { type: 'part', description: 'SMOKE typed', part_number: 'ZZ-1', quantity: 1, unit_cost: 5, markup_percent: 50, part_id: 'not-a-uuid' },
  ] })
  const rows = await rest(`hd_work_order_line_items?select=description,part_id,unit_price,total&work_order_id=eq.${wo.id}&order=sort_order`)
  record('HD line: a looked-up part keeps its part_id; a bad one is stored as none; prices as before',
    put.status === 200 && rows.length === 2 && rows[0].part_id === part.id && rows[1].part_id === null && Number(rows[0].unit_price) === 15 && Number(rows[1].total) === 7.5,
    `${put.status} ${JSON.stringify(rows)}`)
}

async function cleanup(): Promise<void> {
  for (const id of made.hd_work_orders) {
    await fetch(`${SUPA}/rest/v1/stock_allocation?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
    await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
    await fetch(`${SUPA}/rest/v1/hd_work_order_jobs?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
    await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  }
  for (const id of made.inventory) await fetch(`${SUPA}/rest/v1/inventory?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  let left = 0
  if (made.inventory.length) left += (await rest(`inventory?select=id&id=in.(${made.inventory.join(',')})`)).length
  if (made.hd_work_orders.length) left += (await rest(`hd_work_orders?select=id&id=in.(${made.hd_work_orders.join(',')})`)).length
  record('every row this run created is deleted', left === 0, `${left} left`)
}

;(async () => {
  console.log(`VERIFY line lookup  ${BASE}`)
  pure()
  try {
    cookie = (await openSession(OWNER)).cookie
    try { await live() } catch (e) { record('live flow ran to the end', false, e instanceof Error ? e.message : String(e)) }
  } finally { await cleanup() }
  const pass = results.filter(Boolean).length
  console.log(`\nLl: ${pass} passed, ${results.length - pass} failed`)
  process.exit(results.length - pass ? 1 : 0)
})()
