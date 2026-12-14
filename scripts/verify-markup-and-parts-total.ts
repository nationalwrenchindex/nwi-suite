// VERIFY two LD totals fixes (Dec 13).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-markup-and-parts-total.ts
//
// A5  The "Parts Markup (X%)" row states a percentage only when it is the markup the
//     parts carry (lib/document-totals partsMarkupLabel, and QuickWrench's mixedMarkup).
//     Pure cases - the shipped function, not a restatement.
// A6  The public quote's Parts row is the parts lines summed, not parts_subtotal x
//     (1 + markup). Against the deployed page, with a fixture copied from the real quote
//     that drifts (93bac76c: lines 279.33, formula 279.34). The copy is the smoke owner's,
//     marked, and deleted in finally; the real quote is never opened (opening a customer
//     page counts as the customer viewing it).

import { loadEnv } from './lib/smoke-session'
import { documentTotalsRows, partsMarkupLabel } from '../src/lib/document-totals'
import type { DocumentMoney } from '../src/lib/document-money'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const DRIFTING = '93bac76c-46ed-4ed1-b59f-dfb6aba57f73'
type Row = Record<string, unknown>

let failed = 0, passed = 0
function record(step: string, ok: boolean, detail = ''): void {
  if (ok) passed++; else failed++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${step}${detail ? '  -- ' + detail : ''}`)
}

function a5(): void {
  console.log('\nA5  the markup label')
  record('one markup on every line keeps its percentage', partsMarkupLabel(100, 30, '30%') === 'Parts Markup (30%)')
  record('a cent of rounding still counts as that markup', partsMarkupLabel(194.66, 84.68, '43.5%') === 'Parts Markup (43.5%)')
  record('a markup amount the percentage does not produce drops the percentage', partsMarkupLabel(100, 42, '30%') === 'Parts Markup')
  record('non-percentage text prints as given', partsMarkupLabel(100, 0, 'markup not recorded') === 'Parts Markup (markup not recorded)')
  const m = { partsBase: 100, markupAmt: 30, laborSubtotal: 0, subtotal: 130, taxBreakdown: null, taxAmount: 0, grandTotal: 130,
    serviceCall: { fee: 0, tax: 'labor' }, extras: { travel: { amount: 0 }, mileage: { amount: 0 }, shopSupplies: { amount: 0, capped: false } }, discount: null } as unknown as DocumentMoney
  const label = (mixed: boolean) => documentTotalsRows(m, { markupText: '30%', laborHours: 0, taxPct: 0, mixedMarkup: mixed }).find(r => r.kind === 'parts_markup')?.label
  record('QuickWrench parts with their own markups: no percentage', label(true) === 'Parts Markup', String(label(true)))
  record('and with none of their own: the percentage', label(false) === 'Parts Markup (30%)', String(label(false)))
}

async function a6(): Promise<void> {
  console.log('\nA6  the public quote parts total')
  const real = ((await (await fetch(`${SUPA}/rest/v1/quotes?id=eq.${DRIFTING}&select=line_items,parts_subtotal,parts_markup_percent,labor_subtotal,labor_hours,labor_rate,tax_percent,tax_amount,tax_breakdown,grand_total`, { headers: SVC_H })).json()) as Row[])[0]
  if (!real) { record('the drifting real quote is on file to copy', false); return }
  const isLabor = (l: Row) => l.type ? l.type === 'labor' : /^labou?r/i.test(String(l.description ?? '').trim())
  const lineSum = Math.round(((real.line_items as Row[]) ?? []).filter(l => !isLabor(l)).reduce((s, l) => s + Number(l.total ?? 0), 0) * 100) / 100
  const formula = Math.round(Number(real.parts_subtotal) * (1 + Number(real.parts_markup_percent ?? 0) / 100) * 100) / 100
  record('the copied quote drifts (lines and formula disagree)', lineSum !== formula, `lines ${lineSum.toFixed(2)}, formula ${formula.toFixed(2)}`)
  const token = `smoke-a6-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const ins = await fetch(`${SUPA}/rest/v1/quotes`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify({
    ...real, user_id: OWNER, quote_number: `SMOKE-A6-${Date.now()}`, status: 'sent', public_token: token,
    notes: 'SMOKE A6 parts total', service_lines: [], adjustments: [], tip_amount_cents: 0,
  }) })
  const made = ((await ins.json().catch(() => [])) as Row[])[0]
  if (!made?.id) { record('the fixture quote is created', false, `-> ${ins.status}`); return }
  try {
    const res = await fetch(`${BASE}/quote/${token}`)
    const html = res.ok ? await res.text() : ''
    const row = /data-testid="parts-total-row"[\s\S]*?<\/div>/.exec(html)?.[0] ?? ''
    const shown = /\$([\d,]+\.\d{2})/.exec(row.replace(/<!-- -->/g, ''))?.[1]
    record('the public quote prints the parts lines summed', shown === lineSum.toFixed(2),
      !res.ok ? `-> ${res.status}` : shown ? `shows $${shown}, lines $${lineSum.toFixed(2)}, formula $${formula.toFixed(2)}` : 'no parts row found')
  } finally {
    await fetch(`${SUPA}/rest/v1/quotes?id=eq.${made.id}`, { method: 'DELETE', headers: SVC_H })
    const left = (await (await fetch(`${SUPA}/rest/v1/quotes?id=eq.${made.id}&select=id`, { headers: SVC_H })).json()) as Row[]
    record('the fixture quote is deleted', left.length === 0)
  }
}

;(async () => {
  console.log(`VERIFY markup label + public parts total  ${BASE}`)
  try { a5(); await a6() } catch (e) { record('the check ran to the end', false, e instanceof Error ? e.message : String(e)) }
  console.log(`\n  ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
