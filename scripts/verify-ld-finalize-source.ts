// VERIFY: a line deleted from an LD work order does not come back at finalize, the
// typed work description carries, and the invoice's total is the work order's.
//
//   npx tsx scripts/verify-ld-finalize-source.ts                   (production)
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-ld-finalize-source.ts
//
// Dec 11, 2026 (WO-2026-0003 -> INV-2026-0003). Driven as the shop owner against a
// DEPLOYED site, through the same routes the screens call, in the order the shop used
// them: quote -> work order -> delete declined parts + type the work done -> save ->
// In Progress -> Complete -> Create Invoice -> Finalize.
//
// THE FIXTURE IS A REAL ROW. Lines are copied from a real LD quote on the smoke owner's
// account (the shape the product produces), with SMOKE descriptions, and with the part
// number taken off so finalize matches nothing in the catalog and moves no stock.
//
// It also drives 1b, the edit control on the in-progress invoice: the invoice goes back
// to its work order, finalize is refused while it is out, the work order is corrected,
// and Create Invoice rebuilds the SAME invoice (same id, same number) from it. After
// finalize, going back is refused.
//
// The client-side ordering (Save runs before Mark Complete / Create Invoice) is held
// by lib/save-before-acting, asserted purely below: no browser drives this script, and
// the routes cannot see a screen's unsaved state.
//
// Every row it creates is deleted in a finally block. Exit code 1 on any failure.

import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import { saveThen } from '../src/lib/save-before-acting'
import { fromLineItems, markupOnReopen } from '../src/components/shared/line-items'
import { documentMoney, documentExtras } from '../src/lib/document-money'
import { documentTaxSettings, taxSettingsFrom, TAX_SETTINGS_SELECT } from '../src/lib/tax'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const MARK  = 'SMOKE'
const F     = 'Fs LD finalize source'

type Row = Record<string, unknown>
const results: Array<{ step: string; ok: boolean; detail: string }> = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push({ step, ok, detail })
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${F}  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
let cookie = ''
const r2 = (n: number) => Math.round(n * 100) / 100
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function rest<T = Row>(q: string): Promise<T[]> {
  const res = await fetch(`${SUPA}/rest/v1/${q}`, { headers: SVC_H })
  const j = await res.json()
  if (!Array.isArray(j)) throw new Error(`REST ${q} -> ${JSON.stringify(j).slice(0, 200)}`)
  return j as T[]
}
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { cookie, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => ({})) as Row }
}
async function pageText(path: string): Promise<string | null> {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie }, redirect: 'follow' })
  if (!res.ok || /\/(login|signup)$/.test(new URL(res.url).pathname)) return null
  return visibleText(await res.text())
}

const created = { quotes: new Set<string>(), workOrders: new Set<string>(), invoices: new Set<string>() }
async function cleanup(): Promise<void> {
  for (const id of created.workOrders) {
    await fetch(`${SUPA}/rest/v1/work_orders?id=eq.${id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ converted_invoice_id: null, converted_at: null }) })
    // Allocations the work order saves made (lib/inventory/ledger stock_allocation), if any.
    await fetch(`${SUPA}/rest/v1/stock_allocation?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H }).catch(() => {})
  }
  for (const id of created.invoices)   await fetch(`${SUPA}/rest/v1/invoices?id=eq.${id}`,    { method: 'DELETE', headers: SVC_H })
  for (const id of created.workOrders) await fetch(`${SUPA}/rest/v1/work_orders?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  for (const id of created.quotes)     await fetch(`${SUPA}/rest/v1/quotes?id=eq.${id}`,      { method: 'DELETE', headers: SVC_H })
  const left = [
    ...(await rest(`invoices?select=id&id=in.(${[...created.invoices].join(',') || '00000000-0000-0000-0000-000000000000'})`)),
    ...(await rest(`work_orders?select=id&id=in.(${[...created.workOrders].join(',') || '00000000-0000-0000-0000-000000000000'})`)),
    ...(await rest(`quotes?select=id&id=in.(${[...created.quotes].join(',') || '00000000-0000-0000-0000-000000000000'})`)),
  ]
  console.log(`\n  cleanup: ${created.invoices.size} invoice(s), ${created.workOrders.size} work order(s), ${created.quotes.size} quote(s); ${left.length} left behind`)
  if (left.length) record('every row this run created is deleted', false, `${left.length} still present`)
}

/** What the work order screen sends on Save: the same calculator, the same inputs. */
function formSaveBody(wo: Row, lines: Row[], profile: Row, jobDescription: string): Row {
  const stored  = markupOnReopen(wo.parts_markup_percent as number | null)
  const taxPct  = Number(wo.tax_percent ?? 0)
  const docEx   = documentExtras(wo)
  const money = documentMoney({
    items: fromLineItems(lines as unknown as Parameters<typeof fromLineItems>[0], stored.percent, undefined, { withLabor: true }),
    markupPct: stored.percent, laborRate: Number(wo.labor_rate ?? 0), laborHours: 0, taxPct,
    taxSettings: documentTaxSettings(wo.tax_breakdown, taxSettingsFrom(profile), taxPct),
    extrasSettings: docEx.settings,
    extras: { ...docEx.input, travelHours: Number(wo.travel_hours ?? 0), mileageMiles: Number(wo.mileage_miles ?? 0) },
    discount: null, serviceCall: null, stored: wo,
  })
  return {
    customer_id: wo.customer_id, vehicle_id: wo.vehicle_id, unit_label: wo.unit_label ?? '',
    job_description: jobDescription, po_number: wo.po_number ?? '', tech_notes: wo.tech_notes ?? '',
    ...money.columns,
  }
}

const descs = (v: unknown) => (Array.isArray(v) ? v as Row[] : []).map(l => String(l.description ?? ''))

async function run(): Promise<void> {
  // ── 0. the ordering rule, pure ──
  {
    const order: string[] = []
    const ran = await saveThen(async () => { order.push('save'); return true }, async () => { order.push('act'); return 'ok' })
    record('the action runs only after the save, and reads what it stored', ran === 'ok' && order.join(',') === 'save,act', order.join(','))
    const blocked: string[] = []
    const none = await saveThen(async () => { blocked.push('save'); return false }, async () => { blocked.push('act'); return 'ok' })
    record('a failed save stops the action (no status change, no invoice)', none === null && blocked.join(',') === 'save', blocked.join(','))
  }

  // ── 1. the fixture, from a real row ──
  const realQuotes = await rest(`quotes?select=line_items,parts_markup_percent,labor_rate,tax_percent,customer_id,vehicle_id&user_id=eq.${OWNER}&notes=not.like.${MARK}*&order=created_at.desc&limit=40`)
  const real = realQuotes.find(q => {
    const li = Array.isArray(q.line_items) ? q.line_items as Row[] : []
    return li.filter(l => l.type === 'parts').length >= 3 && li.some(l => l.type === 'labor') && q.customer_id
  })
  if (!record('a real LD quote with 3+ parts and labour exists to copy the line shape from', !!real, real ? '' : 'none on the smoke owner')) return
  const lines = (real!.line_items as Row[]).map((l, i) => {
    const { part_number: _pn, part_id: _pid, ...rest } = l
    void _pn; void _pid
    return { ...rest, description: `${MARK} Fs line ${i + 1} ${String(l.type)}` }
  })
  const profile = (await rest(`profiles?select=${TAX_SETTINGS_SELECT}&id=eq.${OWNER}`))[0] ?? {}

  const qc = await api('POST', '/api/quotes', {
    notes: `${MARK} Fs quote notes`,
    customer_id: real!.customer_id, vehicle_id: real!.vehicle_id ?? null,
    parts_markup_percent: real!.parts_markup_percent, labor_rate: real!.labor_rate, tax_percent: real!.tax_percent,
    line_items: lines,
    grand_total: r2(lines.reduce((s, l) => s + Number((l as Row).total ?? 0), 0)),
  })
  const qId = (qc.json.quote as Row | undefined)?.id as string | undefined
  if (qId) created.quotes.add(qId)
  if (!record('the quote saves', qc.status === 201 && !!qId, `-> ${qc.status} ${String(qc.json.error ?? '')}`)) return

  const toWo = await api('POST', `/api/quotes/${qId}/to-work-order`)
  const woId = toWo.json.work_order_id as string | undefined
  if (woId) created.workOrders.add(woId)
  if (!record('the quote becomes a work order', toWo.status === 201 && !!woId, `-> ${toWo.status} ${String(toWo.json.error ?? '')}`)) return

  // ── 2. delete two declined parts and type the work done, then Save ──
  const wo0 = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  const woLines = wo0.line_items as Row[]
  const partIdx = woLines.map((l, i) => l.type === 'parts' ? i : -1).filter(i => i >= 0)
  const dropped = new Set([partIdx[0], partIdx[1]])
  const kept    = woLines.filter((_, i) => !dropped.has(i))
  const goneDescs = woLines.filter((_, i) => dropped.has(i)).map(l => String(l.description))
  const TYPED = `${MARK} Fs replaced pads only, customer declined the rest`
  const saved = await api('PATCH', `/api/work-orders/${woId}`, formSaveBody(wo0, kept, profile, TYPED))
  if (!record('the work order saves with two parts deleted and the work typed', saved.status === 200, `-> ${saved.status} ${String(saved.json.error ?? '')}`)) return
  const wo1 = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  record('the stored work order no longer holds the deleted parts', !descs(wo1.line_items).some(d => goneDescs.includes(d)), descs(wo1.line_items).length + ' lines')

  for (const s of ['in_progress', 'complete']) {
    const st = await api('POST', `/api/work-orders/${woId}/status`, { status: s, notify: false })
    record(`Mark ${s}`, st.status === 200, `-> ${st.status} ${String(st.json.error ?? '')}`)
  }
  await sleep(800)

  // ── 3. Create Invoice, and what the finalize screen is built from ──
  const conv = await api('POST', `/api/work-orders/${woId}/convert`)
  const invId = ((conv.json.invoice as Row | undefined)?.id ?? conv.json.invoice_id) as string | undefined
  if (invId) created.invoices.add(invId)
  if (!record('Create Invoice builds an invoice', (conv.status === 201 || conv.status === 200) && !!invId, `-> ${conv.status} ${String(conv.json.error ?? '')}`)) return
  const woAfter = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  const inv1 = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  record('no deleted part reappears on the invoice', !descs(inv1.line_items).some(d => goneDescs.includes(d)), goneDescs.join(' | '))
  record('the invoice lines are exactly the work order lines',
    JSON.stringify(descs(inv1.line_items)) === JSON.stringify(descs(woAfter.line_items)),
    `invoice ${descs(inv1.line_items).length}, work order ${descs(woAfter.line_items).length}`)
  record('the typed work description carries onto the invoice', String(inv1.notes ?? '').includes(TYPED), JSON.stringify(inv1.notes))
  record('the invoice total is the work order total, not the quote total',
    Math.abs(Number(inv1.total) - Number(woAfter.grand_total)) < 0.005,
    `invoice ${inv1.total}, work order ${woAfter.grand_total}, quote ${(await rest(`quotes?select=grand_total&id=eq.${qId}`))[0]?.grand_total}`)
  const shown = await pageText(`/financials/invoices/${invId}`)
  record('the in-progress invoice page loads', shown != null, shown == null ? 'did not load' : '')
  if (shown != null) {
    record('the page shows no deleted part', !goneDescs.some(d => shown.includes(d)), '')
    record('the page offers "Edit work order" (1b)', shown.includes('Edit work order'), shown.includes('Edit work order') ? '' : 'not in the rendered page')
  }

  // ── 4. 1b: back to the work order, corrected, rebuilt in place ──
  const back = await api('POST', `/api/invoices/${invId}/return-to-work-order`)
  record('the unsent invoice goes back to its work order', back.status === 200, `-> ${back.status} ${String(back.json.error ?? '')}`)
  const woOut = (await rest(`work_orders?select=converted_invoice_id&id=eq.${woId}`))[0]
  record('the work order is editable again', woOut.converted_invoice_id === null, String(woOut.converted_invoice_id))
  const finOut = await api('POST', `/api/invoices/${invId}/finalize`)
  record('finalize is refused while the work order is out', finOut.status === 409, `-> ${finOut.status} ${String(finOut.json.error ?? '')}`)
  const progOut = await api('PATCH', `/api/invoices/${invId}/progress`, { job_notes: 'x' })
  record('saving the invoice is refused while the work order is out', progOut.status === 409, `-> ${progOut.status}`)
  const heldText = await pageText(`/financials/invoices/${invId}`)
  record('the invoice page says it is waiting on the work order', !!heldText?.includes('being edited'), heldText == null ? 'did not load' : heldText.includes('being edited') ? '' : 'banner not rendered')

  const wo2 = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  const lines2 = wo2.line_items as Row[]
  const thirdIdx = lines2.findIndex(l => l.type === 'parts')
  const gone2 = String(lines2[thirdIdx].description)
  const kept2 = lines2.filter((_, i) => i !== thirdIdx)
  const saved2 = await api('PATCH', `/api/work-orders/${woId}`, formSaveBody(wo2, kept2, profile, TYPED + ' (corrected)'))
  record('the returned work order saves a correction', saved2.status === 200, `-> ${saved2.status} ${String(saved2.json.error ?? '')}`)
  const conv2 = await api('POST', `/api/work-orders/${woId}/convert`)
  const inv2Id = ((conv2.json.invoice as Row | undefined)?.id ?? conv2.json.invoice_id) as string | undefined
  if (inv2Id && inv2Id !== invId) created.invoices.add(inv2Id)
  record('Create Invoice rebuilds the SAME invoice', inv2Id === invId, `-> ${conv2.status} ${inv2Id} vs ${invId} ${String(conv2.json.error ?? '')}`)
  const wo3  = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  const inv2 = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  record('it keeps its invoice number', inv2.invoice_number === inv1.invoice_number, `${inv1.invoice_number} -> ${inv2.invoice_number}`)
  record('the corrected deletion is gone from it too', !descs(inv2.line_items).some(d => d === gone2 || goneDescs.includes(d)), gone2)
  record('its total is the corrected work order total', Math.abs(Number(inv2.total) - Number(wo3.grand_total)) < 0.005, `invoice ${inv2.total}, work order ${wo3.grand_total}`)
  record('the corrected description carries', String(inv2.notes ?? '').includes('(corrected)'), JSON.stringify(inv2.notes))
  record('the work order is locked to it again', wo3.converted_invoice_id === invId, String(wo3.converted_invoice_id))

  // ── 5. finalize, and the finalized figures ──
  const fin = await api('POST', `/api/invoices/${invId}/finalize`)
  record('finalize succeeds', fin.status === 200 || fin.status === 201, `-> ${fin.status} ${String(fin.json.error ?? '')}`)
  const inv3 = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  record('the finalized invoice still has no deleted line',
    !descs(inv3.line_items).some(d => d === gone2 || goneDescs.includes(d)) && JSON.stringify(descs(inv3.line_items)) === JSON.stringify(descs(wo3.line_items)), '')
  record('the finalized total is the work order total', Math.abs(Number(inv3.total) - Number(wo3.grand_total)) < 0.005, `invoice ${inv3.total}, work order ${wo3.grand_total}`)
  const backAfter = await api('POST', `/api/invoices/${invId}/return-to-work-order`)
  record('a finalized invoice cannot go back to its work order', backAfter.status === 409, `-> ${backAfter.status} ${String(backAfter.json.error ?? '')}`)
}

;(async () => {
  console.log(`VERIFY LD finalize source  ${BASE}`)
  const s = await openSession(OWNER)
  cookie = s.cookie
  try { await run() } catch (e) {
    record('the flow ran to the end', false, e instanceof Error ? e.message : String(e))
  } finally { await cleanup() }
  const failed = results.filter(r => !r.ok)
  console.log(`\n  ${results.length - failed.length} passed, ${failed.length} failed`)
  process.exit(failed.length ? 1 : 0)
})()
