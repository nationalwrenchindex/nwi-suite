// npm run smoke
//
// Walks the critical flows as a REAL LOGGED-IN USER against the DEPLOYED site and reads
// the rendered HTML. A control counts as present only if it is actually in the page.
//
//   npm run smoke
//   PAGECHECK_BASE=https://nwi-suite-git-branch.vercel.app npm run smoke
//
// WHY THIS EXISTS, written down so nobody deletes it as redundant. There are ~800
// assertions in scripts/, and almost all of them test the calculator or the database -
// the two things that are usually right. Nothing checked that a SCREEN still works, so
// every change had a free shot at breaking a button and the only detector was the shop
// owner clicking around in front of a paying subscriber. The reopen button was the third
// in a week.
//
// RULES IT HOLDS ITSELF TO:
//   * a route that will not load is a FAILURE, never a skip
//   * a step that cannot run is a FAILURE, and the table says what was missing
//   * controls are asserted against rendered HTML, not against source
//   * every row it creates is deleted in a finally block, so a run leaves no trail
//   * nothing is loosened to get green. If a flow cannot be driven at all, it fails and
//     says why.

import fs from 'fs'
import { LEGAL_VERSION } from '../src/lib/legal'
import { invoiceBodyFromQuote } from '../src/lib/hd/quote-to-invoice'
import { visibleDrafts } from '../src/lib/hd/work-order-draft'
import { parsePaste } from '../src/lib/hd/paste-import'
import { billedHoursFromLibrary, billedHighFromLibrary, cardBilledPrefill } from '../src/lib/hd/labor-library'
import { formatUnitHours } from '../src/lib/hd/unit-hours'
import { customerHandoff, EMPTY_QW_CUSTOMER } from '../src/lib/hd/qw-handoff'
import { buildInvoiceEmail, buildQuoteEmail, buildInvoiceSms } from '../src/lib/hd/sms-templates'
import { complianceLines } from '../src/lib/hd/compliance-footer'
import { buildLaborLines, laborCategories } from '../src/lib/hd/labor-line-build'
import { buildInvoicePayload } from '../src/lib/hd/wo-to-invoice'
import { documentDisclaimers } from '../src/lib/invoice-document'
import { editableLines } from '../src/lib/hd/invoice-edit-lines'
import { stripLeadingZeros, parseFee } from '../src/components/hd/FeeInput'
import { fmtShopDate, shopTimeZone } from '../src/lib/shop-time'
import { fromLineItems, markupOnReopen, type EditItem } from '../src/components/shared/line-items'
import { documentDefaultsFrom } from '../src/lib/document-defaults'
import { documentTotalsRows } from '../src/lib/document-totals'
import { serviceCallOf } from '../src/lib/service-call'
import { documentMoney, documentExtras } from '../src/lib/document-money'
import { openInvoiceEdit, invoiceSaveBody, invoiceDoesNotAddUp } from '../src/lib/hd/invoice-edit-save'
import { documentTaxSettings, parseBreakdown, breakdownTaxTotal, taxSettingsFrom } from '../src/lib/tax'
import { EXTRAS_OFF, partsBaseFromLines, computeExtras, extrasColumns } from '../src/lib/billable-extras'
import { applyDiscount, laborFromLines, normalizeDiscount, parseDiscount, discountPrintLabel } from '../src/lib/document-discount'
import { hdApplyDiscount } from '../src/lib/hd/hd-discount'
import { termsSnapshotFrom, parseTermsSnapshot } from '../src/lib/document-terms'
import { createClient as createSupabase } from '@supabase/supabase-js'
import { REEFER_STANDALONE_MODULES } from '../src/lib/reefer-standalone'
import { loadRollupInput } from '../src/lib/hd/equipment-rollup-load'
import { jobsFor, rollupByCategory, rollupByUnit } from '../src/lib/hd/equipment-rollup'
import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import { extrasTotalsState, feeInputsAfterReload, flushPending, registerPending, type PendingCard } from '../src/lib/hd/wo-pending'
import { doubleDiagnosticProblem, isDiagnosticChargeLine } from '../src/lib/hd/diagnostic-charge'
import { hdExtrasSettingsFrom, hdServiceCallFrom, serviceCallColumns } from '../src/lib/hd/hd-extras'
import { hdLaborRateFrom } from '../src/lib/hd/labor-rate'
import { sellPrice, lineAmount } from '../src/lib/hd/parts-pricing'
import { hdDocumentTax, hdTaxableBase } from '../src/lib/hd/document-tax'
import { modelMatches } from '../src/lib/parts/search'
import { unitModelMatches } from '../src/lib/parts/narrow'
import { FULLBAY_COLUMNS, parseCSV, preflightColumns } from '../src/lib/hd/import-columns'
import { deliverHDDocument } from '../src/lib/hd/deliver-document'
import { parseLaborEstimate, estimateLabel, parseDiagnosisLabor } from '../src/lib/labor-estimate'
import { parseAnalysis, safetyBlocksFor } from '../src/lib/hd/qw-analysis'
import { normaliseGuide } from '../src/lib/tech-guide'
import { typedJobLine, typedJobSnapshot } from '../src/lib/hd/typed-job'
import { customerExemption } from '../src/lib/tax-exemption'
import { draftFromExemption, exemptionFromDraft } from '../src/components/shared/TaxExemptionField'
import { counterStockLines, wrongCountLabel, shownAvailable } from '../src/lib/parts/stock-display'

loadEnv()

const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }

// Everything this run creates carries this marker, so cleanup can find it even if the
// process dies and a later run has to sweep up.
const MARK = 'SMOKE'

// ── the table ───────────────────────────────────────────────────────────────
interface Row { flow: string; step: string; ok: boolean; detail: string }
const rows: Row[] = []
let cookie = ''
let accessToken = ''

function record(flow: string, step: string, ok: boolean, detail = ''): boolean {
  rows.push({ flow, step, ok, detail })
  const tag = ok ? 'pass' : 'FAIL'
  console.log(`  ${tag}  ${flow}  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}

const usd = (n: unknown) => Number(n ?? 0).toFixed(2)
const r2  = (n: number) => Math.round(n * 100) / 100
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ── transport ───────────────────────────────────────────────────────────────
async function rest<T = Record<string, unknown>>(query: string): Promise<T[]> {
  const res = await fetch(`${SUPA}/rest/v1/${query}`, { headers: SVC_H })
  const json = await res.json()
  if (!Array.isArray(json)) throw new Error(`REST ${query} -> ${JSON.stringify(json).slice(0, 160)}`)
  return json as T[]
}

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { cookie, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json: json as Record<string, unknown> }
}

/** Fetch a page. Returns null when it did not load or bounced to a login screen. */
async function page(path: string): Promise<{ html: string; text: string } | null> {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie }, redirect: 'follow' })
  const finalPath = new URL(res.url).pathname
  if (!res.ok) return null
  if (/^\/((hd|reefer)\/)?(login|signup)$/.test(finalPath)) return null
  const html = await res.text()
  return { html, text: visibleText(html) }
}

/** Every control must be in the rendered text. Returns the ones that are not. */
function missingControls(text: string, controls: string[]): string[] {
  return controls.filter(c => !text.includes(c))
}

// ── cleanup ─────────────────────────────────────────────────────────────────
const created = {
  workOrders: new Set<string>(), invoices: new Set<string>(), quotes: new Set<string>(),
  // HD approval flow. Separate buckets because they are different tables, and the
  // work order must be deleted BEFORE the quote it points at.
  hdQuotes: new Set<string>(), hdWorkOrders: new Set<string>(),
  hdInvoices: new Set<string>(),
  // HD's own Intel Hub: fleet accounts and the units hanging off them. The units go
  // FIRST, before the account they point at.
  fleetAccounts: new Set<string>(), fleetUnits: new Set<string>(),
  // LD customers this run creates on purpose. Note the suite does NOT sweep
  // customers by marker: logHDCustomer creates one for every HD document, and a
  // blanket delete would reach rows other flows rely on.
  customers: new Set<string>(),
  // Flow Qw: QuickWrench's raw save log (quickwrench_quotes), one row per save.
  qwLogs: new Set<string>(),
  // HD labor library entries (hd_repair_items).
  libraryItems: new Set<string>(),
  // Equipment categories this run adds (migration 161). Deleted AFTER the units, which
  // are set null by the FK anyway.
  equipmentCategories: new Set<string>(),
  // Flow Rf's throwaway Reefer Standalone accounts (auth user + everything it made).
  // Removed LAST, after every document above, so no foreign key still points at them.
  reeferUsers: new Set<string>(),
  // Flow Fm: the throwaway fleet manager logins (auth users with a fleet_manager grant,
  // no rows of their own), and the PM / DOT sheets it attaches to its jobs. Sheets go
  // BEFORE the work orders and units they point at.
  fleetManagerUsers: new Set<string>(),
  inspections: [] as Array<[string, string]>,
  // Flow Lj: labor_adjustments rows (migration 200). Only ever made if SMOKE_OWNER_ID is
  // a non-demo account, or if the demo CHECK failed to refuse one.
  laborAdjustments: new Set<string>(),
}

async function del(table: string, id: string): Promise<void> {
  await fetch(`${SUPA}/rest/v1/${table}?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
}

async function cleanup(): Promise<void> {
  console.log('\nCleaning up...')
  // Sweep anything from an earlier crashed run too, so a trail cannot accumulate.
  try {
    const strays = await rest<{ id: string }>(`work_orders?select=id&job_description=like.${MARK}*`)
    for (const s of strays) created.workOrders.add(s.id)
  } catch { /* a failed sweep must not mask the real result */ }

  // Invoices first: work_orders.converted_invoice_id points at them.
  for (const id of created.workOrders) {
    await fetch(`${SUPA}/rest/v1/work_orders?id=eq.${id}`, {
      method: 'PATCH', headers: SVC_H,
      body: JSON.stringify({ converted_invoice_id: null, converted_at: null }),
    })
  }
  // A converted quote points at its invoice (flow Dc converts quotes).
  for (const id of created.quotes) {
    await fetch(`${SUPA}/rest/v1/quotes?id=eq.${id}`, {
      method: 'PATCH', headers: SVC_H,
      body: JSON.stringify({ converted_invoice_id: null }),
    })
  }
  for (const id of created.invoices)   await del('invoices', id)
  for (const id of created.workOrders) await del('work_orders', id)
  for (const id of created.quotes)     await del('quotes', id)
  for (const id of created.qwLogs)     await del('quickwrench_quotes', id)

  // Flow Tm restores the owner's terms in its own finally. A run killed mid-flow
  // leaves the marker text instead - cleared here, and only fields holding it.
  try {
    const p = (await rest<Record<string, string | null>>(
      `profiles?select=warranty_terms,customer_supplied_parts_clause,pay_link_url&id=eq.${OWNER}`))[0]
    const fix: Record<string, null> = {}
    if (p?.warranty_terms?.startsWith(MARK)) fix.warranty_terms = null
    if (p?.customer_supplied_parts_clause?.startsWith(MARK)) fix.customer_supplied_parts_clause = null
    if (p?.pay_link_url === 'https://pay.example.com/smoke-shop') fix.pay_link_url = null
    if (Object.keys(fix).length) {
      await fetch(`${SUPA}/rest/v1/profiles?id=eq.${OWNER}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify(fix) })
    }
  } catch { /* a failed sweep must not mask the real result */ }

  // HD approval flow. Sweep strays from a crashed run first, by the marker name.
  try {
    const strays = await rest<{ id: string }>(`hd_quotes?select=id&customer_name=like.${MARK}*`)
    for (const s of strays) created.hdQuotes.add(s.id)
    for (const q of created.hdQuotes) {
      const wos = await rest<{ id: string }>(`hd_work_orders?select=id&quote_id=eq.${q}`)
      for (const w of wos) created.hdWorkOrders.add(w.id)
    }
    // ANY invoice raised against a work order this run created, not just the ids the
    // flows happened to keep. Flow O deliberately tries to bill the same work order
    // twice; while migration 154's unique index is unapplied that second insert
    // SUCCEEDS, and its id was never recorded - so a duplicate invoice was left in
    // production on every run, pointing at a work order that then got deleted.
    for (const w of created.hdWorkOrders) {
      const invs = await rest<{ id: string }>(`hd_invoices?select=id&work_order_id=eq.${w}`)
      for (const i of invs) created.hdInvoices.add(i.id)
    }
    const strayInvoices = await rest<{ id: string }>(`hd_invoices?select=id&customer_name=like.${MARK}*`)
    for (const i of strayInvoices) created.hdInvoices.add(i.id)
  } catch { /* a failed sweep must not mask the real result */ }

  // Flow Fm's PM and DOT sheets, and any a crashed run left (by its SMOKE customer name).
  try {
    for (const t of ['hd_pm_checklists', 'hd_dot_inspections']) {
      for (const r of await rest<{ id: string }>(`${t}?select=id&user_id=eq.${OWNER}&customer_name=like.${MARK}*`)) created.inspections.push([t, r.id])
    }
  } catch { /* a failed sweep must not mask the real result */ }
  for (const [t, id] of created.inspections) await del(t, id)

  // ORDER MATTERS. Line items reference the work order; the work order references the
  // quote. Deleting the quote first would hit the foreign key - or, worse, succeed via
  // ON DELETE SET NULL and orphan a work order nobody is looking for.
  for (const id of created.hdWorkOrders) {
    await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?work_order_id=eq.${id}`, {
      method: 'DELETE', headers: SVC_H,
    })
  }
  // Invoices BEFORE work orders: hd_invoices.work_order_id points at them, and the
  // migration-154 unique index means a stray would block the next run's insert.
  for (const id of created.hdInvoices)   await del('hd_invoices', id)
  for (const id of created.hdWorkOrders) await del('hd_work_orders', id)
  for (const id of created.hdQuotes)     await del('hd_quotes', id)

  // Labor library entries, swept by marker too.
  try {
    const strays = await rest<{ id: string }>(`hd_repair_items?select=id&user_id=eq.${OWNER}&description=like.${MARK}*`)
    for (const s of strays) created.libraryItems.add(s.id)
  } catch { /* a failed sweep must not mask the real result */ }
  for (const id of created.libraryItems) await del('hd_repair_items', id)

  // Units a crashed run left behind, by the smoke serial prefix. Since migration 161 a
  // stray ACTIVE unit holding a fixed smoke serial would make the next run's insert of
  // that serial fail on the unique index - so they are swept, owner-scoped.
  try {
    const strays = await rest<{ id: string }>(`hd_units?select=id&user_id=eq.${OWNER}&serial_number=like.ZZSERIAL*`)
    for (const s of strays) created.fleetUnits.add(s.id)
    // Since Nov 23 a saved HD document turns its typed customer into a fleet account and its
    // typed unit into a unit on it (lib/hd/document-links). Every HD document smoke saves
    // names a SMOKE customer, so those accounts - and the units on them - are swept here.
    // Read Nov 23: no real fleet account on this owner is named SMOKE*.
    const smokeFleets = await rest<{ id: string }>(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}&fleet_name=like.${MARK}*`)
    for (const a of smokeFleets) {
      created.fleetAccounts.add(a.id)
      for (const u of await rest<{ id: string }>(`hd_units?select=id&user_id=eq.${OWNER}&fleet_account_id=eq.${a.id}`)) created.fleetUnits.add(u.id)
    }
    const cats = await rest<{ id: string }>(`hd_equipment_categories?select=id&user_id=eq.${OWNER}&name=like.${MARK}*`)
    for (const c of cats) created.equipmentCategories.add(c.id)
  } catch { /* a failed sweep must not mask the real result */ }

  // HD Intel Hub. Units before accounts: hd_units.fleet_account_id points at them.
  for (const id of created.fleetUnits)    await del('hd_units', id)
  for (const id of created.fleetAccounts) await del('hd_fleet_accounts', id)
  for (const id of created.equipmentCategories) await del('hd_equipment_categories', id)
  for (const id of created.laborAdjustments) await del('labor_adjustments', id)
  // Customers last: an HD document may still have been pointing at one.
  for (const id of created.customers)     await del('customers', id)

  // Flow Rf: the throwaway reefer account(s), and any a crashed run left (by the
  // smoke-reefer- email the flow gives them - nothing else uses it). Every row below
  // belongs to an account this suite created and nobody else can sign in to.
  try {
    const usersRes = await fetch(`${SUPA}/auth/v1/admin/users?per_page=200`, { headers: SVC_H })
    const usersJson = await usersRes.json()
    const users = (Array.isArray(usersJson) ? usersJson : usersJson.users ?? []) as Array<{ id: string; email?: string }>
    for (const u of users) if (/^smoke-reefer-\d+@example\.com$/.test(u.email ?? '')) created.reeferUsers.add(u.id)
  } catch { /* a failed sweep must not mask the real result */ }
  const OWNED = ['hd_document_counters', 'stock_allocation', 'stock_movement', 'inventory', 'stock_location', 'hd_invoices', 'hd_work_orders', 'hd_quotes', 'hd_repair_items', 'reefer_unit_details', 'hd_units',
    'hd_fleet_accounts', 'hd_equipment_categories', 'customers', 'subscriptions']
  for (const uid of created.reeferUsers) {
    for (const w of await rest<{ id: string }>(`hd_work_orders?select=id&user_id=eq.${uid}`).catch(() => [])) {
      await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?work_order_id=eq.${w.id}`, { method: 'DELETE', headers: SVC_H })
    }
    for (const t of OWNED) {
      await fetch(`${SUPA}/rest/v1/${t}?user_id=eq.${uid}`, { method: 'DELETE', headers: SVC_H })
    }
    const gone = await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { method: 'DELETE', headers: SVC_H })
    // Proved, not assumed: nothing of the account is left in any table it touched.
    const left: string[] = []
    for (const t of [...OWNED, 'profiles']) {
      const col = t === 'profiles' ? 'id' : 'user_id'
      const res = await fetch(`${SUPA}/rest/v1/${t}?select=${col}&${col}=eq.${uid}`, { headers: { ...SVC_H, Prefer: 'count=exact' } })
      const n = Number((res.headers.get('content-range') ?? '/0').split('/')[1] ?? 0)
      if (res.ok && n > 0) left.push(`${t} ${n}`)
    }
    record('Rf reefer standalone', 'cleanup: the throwaway account and every row it made are gone',
      gone.ok && left.length === 0, gone.ok ? left.join(', ') : `auth delete -> ${gone.status}`)
  }

  // Flow Fm: the fleet manager logins, and any a crashed run left (by the smoke-fleetmgr-
  // email the flow gives them - nothing else uses it). They own no rows; the auth delete
  // takes the signup trigger's profile with it, and that is checked.
  try {
    for (let pg = 1; pg < 20; pg++) {
      const usersJson = await (await fetch(`${SUPA}/auth/v1/admin/users?per_page=1000&page=${pg}`, { headers: SVC_H })).json()
      const users = (Array.isArray(usersJson) ? usersJson : usersJson.users ?? []) as Array<{ id: string; email?: string }>
      for (const u of users) if (/^smoke-fleetmgr-[a-z0-9]+-[ab]@example\.com$/.test(u.email ?? '')) created.fleetManagerUsers.add(u.id)
      if (users.length < 1000) break
    }
  } catch { /* a failed sweep must not mask the real result */ }
  for (const uid of created.fleetManagerUsers) {
    const gone = await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { method: 'DELETE', headers: SVC_H })
    const prof = await rest<{ id: string }>(`profiles?select=id&id=eq.${uid}`).catch(() => [{ id: '?' }])
    record('Fm fleet manager', 'cleanup: the fleet manager login and its profile are gone', gone.ok && prof.length === 0, gone.ok ? `${prof.length} profile(s) left` : `auth delete -> ${gone.status}`)
  }

  console.log(`  removed ${created.invoices.size} invoice(s), ${created.workOrders.size} work order(s), ${created.quotes.size} quote(s)`)
  console.log(`  removed ${created.hdInvoices.size} HD invoice(s), ${created.hdWorkOrders.size} HD work order(s), ${created.hdQuotes.size} HD quote(s)`)
  console.log(`  removed ${created.fleetAccounts.size} fleet account(s), ${created.fleetUnits.size} fleet unit(s), ${created.customers.size} customer(s)`)
}

// ── the shop's own numbers, so nothing is fabricated ────────────────────────
interface Shop {
  labor_rate: number; markup: number
  taxParts: number; taxLabor: number; taxOnParts: boolean; taxOnLabor: boolean
  suppliesPct: number | null; suppliesCap: number | null; billsSupplies: boolean
}
let shop: Shop

async function loadShop(): Promise<void> {
  const p = (await rest(`profiles?select=*&id=eq.${OWNER}`))[0]
  if (!p) throw new Error('no profile for the smoke owner')
  const legacy = Number(p.default_tax_percent ?? 0)
  shop = {
    labor_rate:    Number(p.default_labor_rate ?? 0),
    markup:        Number(p.default_parts_markup_percent ?? 0),
    taxOnParts:    p.tax_parts === undefined || p.tax_parts === null ? true : !!p.tax_parts,
    taxOnLabor:    p.tax_labor === undefined || p.tax_labor === null ? true : !!p.tax_labor,
    taxParts:      p.tax_rate_parts == null ? legacy : Number(p.tax_rate_parts),
    taxLabor:      p.tax_rate_labor == null ? legacy : Number(p.tax_rate_labor),
    billsSupplies: !!p.bill_shop_supplies,
    suppliesPct:   p.shop_supplies_percent == null ? null : Number(p.shop_supplies_percent),
    suppliesCap:   p.shop_supplies_cap == null ? null : Number(p.shop_supplies_cap),
  }
  console.log(`  shop: labor ${shop.labor_rate}, markup ${shop.markup}%, tax ${shop.taxParts}/${shop.taxLabor}, supplies ${shop.billsSupplies ? shop.suppliesPct + '% cap ' + shop.suppliesCap : 'off'}`)
}

/** The supplies fee this shop would charge on a given post-markup parts total. */
function expectedSupplies(parts: number): number {
  if (!shop.billsSupplies || shop.suppliesPct == null) return 0
  const raw = r2(parts * (shop.suppliesPct / 100))
  return shop.suppliesCap != null && raw > shop.suppliesCap ? r2(shop.suppliesCap) : raw
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Qw - the QuickWrench door, end to end, and the quote/work order parity
// ═══════════════════════════════════════════════════════════════════════════
//
// Nov 5, 2026: a QuickWrench save stored "Jesus Unknown", attached a vehicle that
// belonged to another customer (so the work order's unit picker was empty), and priced
// the quote with no shop supplies, no drive time, no mileage and no service call fee,
// while the New Quote form priced the same job with all four. And the quote printed one
// combined tax line where the work order made from it printed two buckets.
//
// Driven through the real routes as the shop, against the shop's own settings: a
// one-word customer saved the way QuickWrench saves to Intel Hub, a QuickWrench save
// with drive time and miles, the quote -> work order -> invoice chain, and both
// documents' totals rows compared line for line. Every row it makes is deleted.
async function flowQw(): Promise<void> {
  const F = 'Qw quickwrench door'
  const p = (await rest(`profiles?select=*&id=eq.${OWNER}`))[0] ?? {}
  const d = documentDefaultsFrom(p as Record<string, unknown>)
  const stamp = String(Date.now()).slice(-7)
  const phone = `555${stamp}`
  const firstName = `${MARK}Jesus${stamp}`

  // 1. The customer, as QuickWrench's "Save to Intel Hub" sends it: one name, no surname.
  const c = await api('POST', '/api/customers', { first_name: firstName, last_name: '', phone })
  const custId = (c.json.customer as { id?: string } | undefined)?.id
  if (!record(F, 'a one-word customer saves', (c.status === 201 || c.status === 200) && !!custId, `-> ${c.status} ${JSON.stringify(c.json).slice(0, 120)}`)) return
  created.customers.add(custId!)
  const cust = (await rest(`customers?select=first_name,last_name&id=eq.${custId}`))[0]
  record(F, 'no surname is invented', !!cust && cust.first_name === firstName && cust.last_name === '',
    cust ? `stored "${cust.first_name}" / "${cust.last_name}"` : 'not found')

  // 2. The QuickWrench save: a VIN-decoded vehicle, one job, drive time and miles.
  const vin = `SMK${stamp}0000000`.slice(0, 17)
  const partPrice = r2(65 * (1 + d.markupPct / 100))
  const save = await api('POST', '/api/quickwrench/quote', {
    vehicle: { vin, year: '2015', make: 'GMC', model: 'Yukon XL', engine: '5.3L V8', trim: 'SLT' },
    job: { category: 'brakes', categoryLabel: 'Brakes', name: 'Front Brake Pad Replacement', hours: 1.2 },
    jobs: [{ id: 'brakes:front', category: 'brakes', subtype: 'Front Brake Pad Replacement', labor_hours: 1.2,
      labor_rate: d.laborRate, parts: [{ name: `${MARK} ceramic pad set`, qty: 1, unit_cost: 65, unit_price: partPrice }], notes: '' }],
    extra_labor: [], parts: [],
    labor_rate: d.laborRate, markup_percent: d.markupPct, tax_percent: d.taxPct,
    travel_hours: 1, mileage_miles: 10,
    customer_id: custId, customer_name: firstName, customer_phone: phone,
    send_sms: false, save_quote: true,
  })
  const qId = save.json.quoteId as string | undefined
  const logId = (save.json.quote as { id?: string } | undefined)?.id
  if (logId) created.qwLogs.add(logId)
  if (!record(F, 'the QuickWrench save creates a quote', save.status === 200 && !!qId, `-> ${save.status} ${JSON.stringify(save.json).slice(0, 160)}`)) return
  created.quotes.add(qId!)
  const q = (await rest(`quotes?select=*&id=eq.${qId}`))[0] as Record<string, unknown>

  // The vehicle is a real record, the customer's own, attached to the quote.
  const veh = q.vehicle_id ? (await rest(`vehicles?select=*&id=eq.${q.vehicle_id}`))[0] : null
  record(F, 'the quote is attached to the customer', q.customer_id === custId, String(q.customer_id))
  record(F, 'a real vehicle record from the decoded VIN, the customer\'s own',
    !!veh && veh.customer_id === custId && veh.vin === vin && veh.year === 2015 && veh.make === 'GMC' && veh.model === 'Yukon XL',
    veh ? `${veh.year} ${veh.make} ${veh.model} ${veh.vin}, customer ${veh.customer_id === custId ? 'this one' : String(veh.customer_id)}` : 'no vehicle_id on the quote')
  const picker = await api('GET', `/api/vehicles?customer_id=${custId}&limit=50`)
  const listed = ((picker.json.vehicles as Array<{ id: string }> | undefined) ?? []).map(v => v.id)
  record(F, 'the unit picker lists it', picker.status === 200 && listed.includes(String(q.vehicle_id)), `${listed.length} vehicle(s)`)

  // The billing settings the New Quote form reads - every one of them on this quote.
  const partsTotal = partPrice
  const travelRate = d.extras.travelRatePerHour ?? d.laborRate
  const callFee = d.serviceCallAvailable && d.serviceCall.bill ? (d.serviceCall.fee ?? 0) : 0
  record(F, 'shop supplies per Settings', r2(Number(q.shop_supplies_fee ?? 0)) === expectedSupplies(partsTotal),
    `${usd(q.shop_supplies_fee)} (expected ${usd(expectedSupplies(partsTotal))})`)
  record(F, 'drive time per the billing method', r2(Number(q.travel_amount ?? 0)) === (d.extras.billTravel ? r2(travelRate) : 0),
    `${usd(q.travel_amount)} for 1 hour (bills travel: ${d.extras.billTravel})`)
  record(F, 'mileage per the billing method', r2(Number(q.mileage_amount ?? 0)) === (d.extras.billMileage ? r2(10 * (d.extras.mileageRatePerMile ?? 0)) : 0),
    `${usd(q.mileage_amount)} for 10 miles (bills mileage: ${d.extras.billMileage})`)
  record(F, 'the service call fee and its tax setting', r2(Number(q.service_call_fee ?? 0)) === r2(callFee) &&
    (callFee === 0 || q.service_call_tax === d.serviceCall.tax),
    `${usd(q.service_call_fee)} ${q.service_call_tax ?? ''} (Settings: ${callFee ? `${usd(callFee)} ${d.serviceCall.tax}` : 'none'})`)
  const bd = parseBreakdown(q.tax_breakdown)
  record(F, 'tax split into a parts and a labor bucket', !!bd?.parts && !!bd?.labor,
    bd ? `parts ${usd(bd.parts?.amount)} on ${usd(bd.parts?.base)}, labor ${usd(bd.labor?.amount)} on ${usd(bd.labor?.base)}` : 'no breakdown')
  record(F, 'tax_percent is the shop rate, not back-derived', Number(q.tax_percent) === d.taxPct, `${q.tax_percent} vs ${d.taxPct}`)
  const sum = r2(partsTotal + r2(1.2 * d.laborRate) + Number(q.shop_supplies_fee ?? 0) + Number(q.travel_amount ?? 0)
    + Number(q.mileage_amount ?? 0) + Number(q.service_call_fee ?? 0) + Number(q.tax_amount ?? 0))
  record(F, 'every charge is inside the total', r2(Number(q.grand_total)) === sum, `${usd(q.grand_total)} vs rows ${usd(sum)}`)

  // 3. Quote -> work order: the unit comes with it.
  const toWo = await api('POST', `/api/quotes/${qId}/to-work-order`)
  const woId = toWo.json.work_order_id as string | undefined
  if (!record(F, 'converts to a work order', (toWo.status === 201 || toWo.status === 200) && !!woId, `-> ${toWo.status}`)) return
  created.workOrders.add(woId!)
  const wo = (await rest(`work_orders?select=*&id=eq.${woId}`))[0] as Record<string, unknown>
  record(F, 'the work order has the unit', wo.vehicle_id === q.vehicle_id && wo.customer_id === custId, String(wo.vehicle_id))

  // 4. PARITY. The rows each screen prints, from each stored document, through the one
  //    calculator and the one row builder - and the work order's as actually rendered.
  const rowsOf = (doc: Record<string, unknown>) => {
    const m = markupOnReopen(doc.parts_markup_percent as number | null)
    const ex = documentExtras(doc)
    const money = documentMoney({
      items: fromLineItems(doc.line_items as never, m.percent, undefined, { withLabor: true }),
      markupPct: m.percent, laborRate: Number(doc.labor_rate ?? 0), taxPct: Number(doc.tax_percent ?? 0),
      taxSettings: documentTaxSettings(doc.tax_breakdown, null, Number(doc.tax_percent ?? 0)),
      extrasSettings: ex.settings, extras: ex.input, discount: parseDiscount(doc.discount),
      serviceCall: serviceCallOf(doc), stored: doc,
    })
    return documentTotalsRows(money, { markupText: `${m.percent}%`, laborHours: Number(doc.labor_hours ?? 0), taxPct: Number(doc.tax_percent ?? 0) })
      .map(r => `${r.label}${r.detail ? ` (${r.detail})` : ''}|${r.amount === null ? '-' : usd(r.amount)}`)
  }
  const qRows = rowsOf(q), wRows = rowsOf(wo)
  const width = Math.max(...qRows.map(r => r.length), 10)
  console.log(`\n      QUOTE ${String(q.quote_number).padEnd(width - 6)}  |  WORK ORDER ${wo.work_order_number}`)
  for (let i = 0; i < Math.max(qRows.length, wRows.length); i++) {
    console.log(`      ${(qRows[i] ?? '').replace('|', '  ').padEnd(width + 2)}  |  ${(wRows[i] ?? '').replace('|', '  ')}`)
  }
  console.log('')
  record(F, 'quote and work order print identical rows, line for line',
    qRows.length > 0 && JSON.stringify(qRows) === JSON.stringify(wRows), `${qRows.length} rows each`)
  const woPage = await page(`/work-orders/${woId}`)
  const at = woPage ? woPage.html.indexOf('data-testid="document-totals"') : -1
  const block = at >= 0 ? woPage!.html.slice(at, at + 8000) : ''
  const shown = visibleText(block)
  const amounts = wRows.map(r => r.split('|')[1]).filter(a => a !== '-')
  record(F, 'the work order page renders those rows', !!woPage && amounts.every(a => shown.includes(a)) && /Tax on parts|not taxable/.test(shown),
    woPage ? shown.slice(0, 140) : 'did not load')

  // 5. Work order -> invoice: the unit is still on it.
  await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  await sleep(1200)
  const conv = await api('POST', `/api/work-orders/${woId}/convert`)
  const invId = (conv.json.invoice as { id?: string } | undefined)?.id ?? (conv.json.invoice_id as string | undefined)
  if (!record(F, 'converts to an invoice', conv.status === 201 && !!invId, `-> ${conv.status} ${JSON.stringify(conv.json).slice(0, 150)}`)) return
  created.invoices.add(invId!)
  const inv = (await rest(`invoices?select=vehicle_id,customer_id,total&id=eq.${invId}`))[0]
  record(F, 'the invoice still has the unit', !!inv && inv.vehicle_id === q.vehicle_id && inv.customer_id === custId, inv ? String(inv.vehicle_id) : 'not found')
  record(F, 'the invoice totals what was quoted', !!inv && r2(Number(inv.total)) === r2(Number(q.grand_total)), inv ? `${usd(inv.total)} vs ${usd(q.grand_total)}` : '')
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Sd - "Send" SENDS, and nothing reads "sent" that was not delivered
// ═══════════════════════════════════════════════════════════════════════════
//
// Nov 8, 2026: the HD quote form's "Send Quote" and the new-invoice "Save & Send Invoice"
// saved the row as 'sent' and delivered NOTHING. Both forms now save the document unsent
// and hand it to lib/hd/deliver-document, which calls the real send routes. This drives
// that same function, against the real routes as the shop:
//   * a quote and an invoice sent to Resend's test inbox (delivered@resend.dev) are
//     delivered, and only THEN read sent with a send recorded;
//   * a quote whose address the mail service refuses is NOT marked sent, and the
//     failure comes back in words a person can read.
// The button itself is client code and the suite drives no browser - said here, not hidden.
//
// And the AI labor range (lib/labor-estimate): "2.5 - 4.0 hours" starts at 3.3 (tenths), not
// the 2.5 it used to take, and a QuickWrench save stores the line marked ESTIMATED with
// the range it came from.

// ── Ur: a reading box never fills itself (HD quote + new invoice, Nov 9) ──────
//
// The HD quote form put the QuickWrench unit profile's last hours (12,345, saved Jul 1)
// into Unit Hours with nothing saying it was old. Now the quote and the new invoice use
// the work order's box (ReadingBox): empty unless this document recorded a reading, the
// state in words, the unit's last reading offered beneath it, never put in it.
function readingBox(html: string, testId: string): { state: string | null; value: string | null } {
  const box = html.match(new RegExp(`<div[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? ''
  const state = box.match(/data-reading-state="([a-z]+)"/)?.[1] ?? null
  const input = html.match(new RegExp(`<input[^>]*data-testid="${testId}-input"[^>]*>`))?.[0] ?? ''
  const value = input ? (input.match(/\svalue="([^"]*)"/)?.[1] ?? '') : null
  return { state, value }
}

async function flowUr(): Promise<void> {
  const F = 'Ur reading box'
  const qn = await page('/hd/quotes/new')
  const qb = qn ? readingBox(qn.html, 'quote-unit-hours') : { state: null, value: null }
  record(F, 'a new HD quote: Unit Hours is the shared box, empty, NOT RECORDED',
    !!qn && qb.state === 'none' && qb.value === '' && qn.text.includes('NOT RECORDED ON THIS JOB - the quote will show no hours.'),
    qn ? `state ${qb.state}, value "${qb.value}"` : 'did not load')

  const inv = await page('/hd/invoices/new')
  const ib = inv ? readingBox(inv.html, 'invoice-unit-hours') : { state: null, value: null }
  record(F, 'a new HD invoice: the same box, empty, NOT RECORDED',
    !!inv && ib.state === 'none' && ib.value === '' && inv.text.includes('NOT RECORDED ON THIS JOB - the invoice will show no hours.'),
    inv ? `state ${ib.state}, value "${ib.value}"` : 'did not load')

  // A quote that DID record hours reopens showing them as recorded - the box is not
  // simply always empty.
  const q = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} reading`, unit_manufacturer: 'Thermo King', unit_model: 'SB-230', unit_serial: '1234567890',
    complaint: `${MARK} - reading box`, status: 'draft', line_items: [], unit_hours: 20352.5,
    labor_rate: 100, subtotal_labor: 0, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 0,
  })
  await adoptSmokeCustomer(q.json.customer_id)
  const qid = String((q.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (qid) created.hdQuotes.add(qid)
  if (!record(F, 'a draft HD quote with unit hours saves', q.status === 201 && !!qid, `-> ${q.status} ${String(q.json.error ?? '')}`)) return
  const ed = await page(`/hd/quotes/${qid}/edit`)
  const eb = ed ? readingBox(ed.html, 'quote-unit-hours') : { state: null, value: null }
  const want = `RECORDED ON THIS JOB: ${formatUnitHours(20352.5)} h - prints on the quote.`
  record(F, 'reopened, the quote shows its own reading as RECORDED ON THIS JOB',
    !!ed && eb.state === 'recorded' && Number(eb.value) === 20352.5 && ed.text.includes(want),
    ed ? `state ${eb.state}, value "${eb.value}"` : 'did not load')
}

// ── Lp: a labor card pre-fills Hours (billed) - range midpoint, single as is ──
//
// Brock, Nov 8: a card with a field RANGE pre-fills the midpoint - to the TENTH of an hour since Dec 2026, the quarter hour before
// (the same rangeMidpoint the AI ranges use), a single field value pre-fills as is, and
// a card with only shop time pre-fills NOTHING (shop time is reference; "Bill shop time"
// is the button). Checked on fixed shapes and on every real card the owner can pick.
async function flowLp(): Promise<void> {
  const F = 'Lp labor pre-fill'
  const cases: Array<[number | null, number | null, string]> = [
    [2, 3, '2.5'], [2.5, 3.25, '2.9'], [2, null, '2'], [2, 2, '2'], [1.75, null, '1.75'], [0, null, ''], [null, 3, ''],
  ]
  const wrong = cases.filter(([lo, hi, want]) => cardBilledPrefill(lo, hi).value !== want)
  record(F, 'range -> midpoint to the tenth of an hour; single -> itself; no field time -> blank',
    wrong.length === 0, wrong.length ? wrong.map(([l, h, w]) => `(${l}, ${h}) -> "${cardBilledPrefill(l, h).value}" want "${w}"`).join('; ') : `${cases.length} shapes`)

  // Real rows, through the route the picker reads - the fields it hands the form.
  const lib = await api('GET', '/api/hd/repair-items?limit=100')
  const items = (lib.json.items ?? []) as Array<Record<string, unknown>>
  if (!record(F, 'the labor library route returns the cards the picker shows', lib.status === 200 && items.length > 0,
    `-> ${lib.status}, ${items.length} card(s)`)) return
  const shape = (i: Record<string, unknown>): 'range' | 'single' | 'shop' => {
    const lo = billedHoursFromLibrary(i.mobile_hours as number | null)
    return !lo ? 'shop' : billedHighFromLibrary(i.mobile_hours as number | null, i.mobile_hours_high as number | null) ? 'range' : 'single'
  }
  const bad: string[] = []
  const n = { range: 0, single: 0, shop: 0 }
  for (const i of items) {
    const k = shape(i); n[k]++
    const lo = Number(i.mobile_hours), hi = Number(i.mobile_hours_high)
    const v = cardBilledPrefill(i.mobile_hours as number | null, i.mobile_hours_high as number | null).value
    const ok = k === 'shop' ? v === ''
      : k === 'single' ? Number(v) === lo
      : Number(v) >= lo && Number(v) <= hi && Number(v) === Math.round(((lo + hi) / 2 + Number.EPSILON) * 10) / 10
    if (!ok) bad.push(`${String(i.description)} (${i.mobile_hours}-${i.mobile_hours_high}) -> "${v}"`)
  }
  record(F, 'every real card pre-fills by its shape, never from shop time', bad.length === 0,
    bad.length ? bad.slice(0, 4).join('; ') : `${n.range} range, ${n.single} single, ${n.shop} shop-only`)
  record(F, 'the route carries the field range high end (else a range could never reach the form)',
    items.every(i => 'mobile_hours_high' in i), '')
}

// ── Mj: a work order's tax at convert covers EVERY line on EVERY job (Nov 13) ──
//
// WO-2026-1576 carried its quote's tax (labor base $1,696.50 = lines $1,551.50 + drive
// $145; parts base $1,969.47 = $1,912.11 + supplies $57.36). A $145 labor line and a
// second job's $76.30 of parts were added on the work order. The converter shifted the
// carried tax for the supplies refigure only, so it billed $4,236.35, not $4,253.50.
// The fixture is that work order's real rows, read Nov 13 2026 (fields the converter
// reads, nothing invented). Pure: buildInvoicePayload is exactly what the convert route
// returns for these rows.
function flowMj(): void {
  const F = 'Mj multi-job tax'
  const J1 = 'job-1', J2 = 'job-2'
  const jobs = [
    { id: J1, work_order_id: 'wo', job_number: 1, description: null, status: 'open' },
    { id: J2, work_order_id: 'wo', job_number: 2, description: 'R&R Belts', status: 'open' },
  ] as never[]
  const L = (type: string, description: string, quantity: number, unit_cost: number | null, unit_price: number, total: number, sort_order: number, job_id = J1) =>
    ({ id: `l${sort_order}`, type, description, part_number: type === 'part' ? `P${sort_order}` : null, quantity, unit_cost, unit_price, markup_percent: null, total, sort_order, job_id })
  const quoted = [
    L('labor', 'Replace engine mounts', 4.2, null, 145, 609, 0),
    L('part', 'Vibration Mount', 2, 46.13, 59.97, 119.94, 1),
    L('part', 'Vibration Mount Snubber', 2, 17.48, 22.72, 45.44, 2),
    L('part', 'Vibration Mount - Sentry', 2, 54.24, 70.51, 141.02, 3),
    L('labor', 'R&R Compressor shaft seal', 6.5, null, 145, 942.5, 4),
    L('part', 'Compressor shaft seal', 1, 335.25, 670.5, 670.5, 5),
    L('part', 'Gasket', 1, 9.75, 21.94, 21.94, 6),
    L('part', 'Discharge valve gasket', 3, 3.25, 6.18, 18.54, 8),
    L('part', 'Head gasket', 1, 4.5, 20.25, 20.25, 9),
    L('part', 'Valve Plate O-Ring', 4, 1.75, 2.28, 9.12, 10),
    L('part', 'Head Bolt O-Ring', 24, 1.99, 2.59, 62.16, 11),
    L('part', 'Compressor Oil', 1, 89.98, 224.95, 224.95, 12),
    L('part', 'Dehydrator filter', 1, 37.5, 71.25, 71.25, 13),
    L('part', 'Freon R404A', 13, 30, 39, 507, 14),
  ]
  const added = [
    L('labor', 'R&R Compressor Head Gaskets', 1, null, 145, 145, 7),
    L('part', 'Upper Belt', 1, 19, 32.3, 32.3, 15, J2),
    L('part', 'Lower Belt', 1, 22, 44, 44, 16, J2),
  ]
  const carried = {
    labor: { base: 1696.5, rate: 7.75, taxed: true, amount: 131.48 },
    parts: { base: 1969.47, rate: 7.75, taxed: true, amount: 152.63 }, version: 1,
  }
  const wo = {
    id: 'wo', work_order_number: 'WO-2026-1576', labor_rate: 145, tax_percent: 7.75, tax_amount: 284.11, tax_breakdown: carried,
    travel_hours: 1, travel_rate: 145, travel_amount: 145, mileage_miles: 25, mileage_rate: 2.5, mileage_amount: 62.5,
    shop_supplies_percent_applied: 3, shop_supplies_cap_applied: 100, shop_supplies_fee: 57.36,
    diagnostic_fee: 0, road_call_fee: 0, service_call_fee: null, service_call_tax: null, discount: null,
  }
  const fb = { laborRate: 145, taxSettings: { tax_parts: true, tax_labor: true, tax_rate_parts: 7.75, tax_rate_labor: 7.75 } }
  type P = { tax_amount: number; tax_breakdown: typeof carried; total: number; shop_supplies_fee: number }
  const conv = (w: Record<string, unknown>, rows: typeof quoted, j: never[] = jobs) => buildInvoicePayload(w, rows, fb, j).payload as unknown as P
  const fig = (p: P) => `tax ${usd(p.tax_amount)} (parts ${usd(p.tax_breakdown?.parts?.amount)}, labor ${usd(p.tax_breakdown?.labor?.amount)}), total ${usd(p.total)}`

  const two = conv(wo, [...quoted, ...added])
  record(F, 'WO-2026-1576 as billed (2 jobs, lines added after approval): parts tax $158.72, labor tax $142.72, total $4,253.50',
    two.tax_breakdown?.parts?.amount === 158.72 && two.tax_breakdown?.labor?.amount === 142.72 && two.tax_amount === 301.44 && two.total === 4253.5, fig(two))
  record(F, 'parts tax base = all parts on all jobs + shop supplies ($1,988.41 + $59.65)',
    two.tax_breakdown?.parts?.base === 2048.06 && two.shop_supplies_fee === 59.65, `base ${usd(two.tax_breakdown?.parts?.base)}, supplies ${usd(two.shop_supplies_fee)}`)
  record(F, 'labor tax base = all labor on all jobs + drive time ($1,696.50 + $145.00), mileage never in it',
    two.tax_breakdown?.labor?.base === 1841.5, `base ${usd(two.tax_breakdown?.labor?.base)}`)

  const oneJob = conv(wo, [...quoted, ...added].map(l => ({ ...l, job_id: J1 })))
  const noJobs = conv(wo, [...quoted, ...added].map(l => ({ ...l, job_id: null as unknown as string })), [])
  record(F, 'the same lines on ONE job, and with no jobs at all, tax and total exactly as on two jobs',
    fig(oneJob) === fig(two) && fig(noJobs) === fig(two), `one job ${fig(oneJob)}; no jobs ${fig(noJobs)}`)

  const fresh = { ...wo, tax_percent: null, tax_amount: null, tax_breakdown: null }
  const fTwo = conv(fresh, [...quoted, ...added]), fOne = conv(fresh, [...quoted, ...added].map(l => ({ ...l, job_id: J1 })))
  record(F, 'a work order with no carried tax: two jobs tax exactly as one, at one rounding per bucket ($301.44)',
    fig(fTwo) === fig(fOne) && fTwo.tax_amount === 301.44 && fTwo.total === 4253.5, `two ${fig(fTwo)}; one ${fig(fOne)}`)

  const unchanged = conv(wo, quoted)
  record(F, 'lines unchanged since approval: the carried tax exactly as recorded ($284.11, same split)',
    unchanged.tax_amount === 284.11 && JSON.stringify(unchanged.tax_breakdown) === JSON.stringify(carried), fig(unchanged))

  const moreMiles = conv({ ...wo, mileage_miles: 100, mileage_amount: 250 }, [...quoted, ...added])
  record(F, 'mileage is never taxed: 25 mi -> 100 mi moves the total by $187.50 and the tax by nothing',
    moreMiles.tax_amount === two.tax_amount && r2(moreMiles.total - two.total) === 187.5, fig(moreMiles))
}

// ── Lm: ONE ADD LABOR LINE modal, and the labor card a line came from (187, Nov 12) ──
//
// The quote had the rich modal (library + guide search, card midpoint, refrigeration
// line, save to library); the work order added a blank row and both invoice forms had
// a bare box. Now one component (components/hd/LaborLineModal) on all four, with its
// arithmetic in lib/hd/labor-line-build - tested here directly, because the modal is
// client-only and never in the rendered HTML. And a work order line records the card it
// came from (hd_work_order_line_items.repair_item_id, migration 187), checked: only the
// shop's own card or a catalog card is stored.
async function flowLm(): Promise<void> {
  const F = 'Lm labor modal + card link'

  // 1. The arithmetic, as each document gets it.
  const base = { description: `${MARK} R&R alternator`, bookMin: '', bookMax: '', mobileMin: '2', mobileMax: '3',
    range: true, recharge: false, refrig: null, rate: 100, cardId: null, allowRange: true }
  const quote = buildLaborLines(base)
  record(F, 'on a quote a range stays a range (2 to 3 hrs, $200 to $300) - unchanged',
    'lines' in quote && quote.lines[0].mobile_hours === 2 && quote.lines[0].mobile_hours_max === 3 && quote.lines[0].amount === 200 && quote.lines[0].amount_max === 300,
    'lines' in quote ? `${quote.lines[0].mobile_hours}-${quote.lines[0].mobile_hours_max} ${quote.lines[0].amount}-${quote.lines[0].amount_max}` : quote.error)
  const onWo = buildLaborLines({ ...base, allowRange: false })
  record(F, 'on a work order or invoice a range never reaches the line: one number (2 hrs, $200)',
    'lines' in onWo && onWo.lines[0].mobile_hours === 2 && onWo.lines[0].mobile_hours_max === 2 && onWo.lines[0].amount_max === 200,
    'lines' in onWo ? `${onWo.lines[0].mobile_hours}-${onWo.lines[0].mobile_hours_max}` : onWo.error)
  const rechargeQ = buildLaborLines({ ...base, range: false, recharge: true })
  const rechargeW = buildLaborLines({ ...base, range: false, recharge: true, allowRange: false })
  record(F, 'the 1.5-2.5 hr recovery add-on applies on a quote only',
    'lines' in rechargeQ && rechargeQ.lines[0].mobile_hours === 3.5 && rechargeQ.lines[0].mobile_hours_max === 4.5 && rechargeQ.lines[0].recharge_added &&
    'lines' in rechargeW && rechargeW.lines[0].mobile_hours === 2 && !rechargeW.lines[0].recharge_added,
    'lines' in rechargeQ && 'lines' in rechargeW ? `quote ${rechargeQ.lines[0].mobile_hours}-${rechargeQ.lines[0].mobile_hours_max}, wo ${rechargeW.lines[0].mobile_hours}` : '')
  const card = buildLaborLines({ ...base, allowRange: false, cardId: '00000000-0000-4000-8000-000000000001', refrig: { hours: 1.5, service: 'B' } })
  record(F, "a card's refrigeration service is its own line, and only the base line carries the card id",
    'lines' in card && card.lines.length === 2 && card.lines[0].repair_item_id === '00000000-0000-4000-8000-000000000001' &&
    card.lines[1].repair_item_id === undefined && card.lines[1].amount === 150 && /Refrigeration Service B/.test(card.lines[1].description),
    'lines' in card ? `${card.lines.length} lines` : card.error)
  const noRate = buildLaborLines({ ...base, allowRange: false, rate: null })
  record(F, 'no labor rate: the line is added with no amount, never a made-up rate',
    'lines' in noRate && noRate.lines[0].amount === 0 && noRate.lines[0].mobile_hours === 2, 'lines' in noRate ? String(noRate.lines[0].amount) : noRate.error)
  const blank = buildLaborLines({ ...base, mobileMin: '' })
  record(F, 'an empty hours box is refused, not billed as 0', 'error' in blank, 'error' in blank ? blank.error : 'accepted')
  record(F, "the library filter follows the unit, as the quote's always did",
    JSON.stringify(laborCategories('Thermo King')) === JSON.stringify(['refrigeration', 'electrical', 'mechanical', 'sensors']) &&
    JSON.stringify(laborCategories('', 'Freightliner')) === JSON.stringify(['engine', 'fuel', 'electrical', 'brakes', 'suspension', 'cooling']) &&
    laborCategories('', '', '') === null, '')

  // 2. The card link, through the real routes.
  const probe = await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?select=repair_item_id&limit=1`, { headers: SVC_H })
  const has187 = probe.ok
  const own = (await rest<Record<string, unknown>>(`hd_repair_items?user_id=eq.${OWNER}&active=eq.true&select=id,description&limit=1`))[0]
    ?? (await rest<Record<string, unknown>>(`hd_repair_items?is_master=eq.true&active=eq.true&select=id,description&limit=1`))[0]
  const foreign = (await rest<Record<string, unknown>>(`hd_repair_items?is_master=eq.false&user_id=neq.${OWNER}&select=id&limit=1`))[0]
  if (!record(F, 'a labor card the owner may use, and one of another shop, to link', !!own && !!foreign,
    `${own ? 'usable' : 'no usable card'}, ${foreign ? 'foreign' : 'no foreign card'}`)) return
  const cardId = String(own!.id), foreignId = String(foreign!.id), cardName = String(own!.description)

  const rate = 100
  const qLine = { id: crypto.randomUUID(), type: 'labor', description: cardName, book_hours: 0, book_hours_max: 0,
    mobile_hours: 2, mobile_hours_max: 2, requires_refrigeration: false, recharge_added: false,
    part_number: '', quantity: 0, unit_cost: 0, amount: 200, amount_max: 200, repair_item_id: cardId }
  const q = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} Lm labor card`, customer_phone: '+15555550179', status: 'sent',
    labor_rate: rate, line_items: [qLine], subtotal_labor: 200, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 200,
  })
  await adoptSmokeCustomer(q.json.customer_id)
  const qid = String((q.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (qid) created.hdQuotes.add(qid)
  const qRow = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${qid}&select=line_items,public_token`))[0] ?? {}
  const savedLine = (Array.isArray(qRow.line_items) ? qRow.line_items[0] : {}) as Record<string, unknown>
  if (!record(F, 'a quote line picked from a card keeps the card id when saved', q.status === 201 && savedLine.repair_item_id === cardId,
    `-> ${q.status} ${String(savedLine.repair_item_id ?? 'no id')} ${String(q.json.error ?? '')}`)) return

  const appr = await fetch(`${BASE}/api/hd/quotes/public/${String(qRow.public_token)}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) })
  const wo = (await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${qid}&select=id`))[0]
  if (wo) created.hdWorkOrders.add(String(wo.id))
  if (!record(F, 'the customer approves it and the work order exists', appr.ok && !!wo, `-> ${appr.status}`)) return
  const woId = String(wo!.id)
  const sel = has187 ? 'type,description,quantity,unit_price,total,repair_item_id' : 'type,description,quantity,unit_price,total'
  const fromQuote = await rest<Record<string, unknown>>(`hd_work_order_line_items?work_order_id=eq.${woId}&select=${sel}&order=sort_order`)
  record(F, has187 ? 'approval carries the card to the work order line (187 applied)' : 'approval still makes the work order line without 187 (no card recorded)',
    fromQuote.length === 1 && Number(fromQuote[0].quantity) === 2 && Number(fromQuote[0].total) === 200 && (!has187 || fromQuote[0].repair_item_id === cardId),
    `${fromQuote.length} line(s) ${has187 ? String(fromQuote[0]?.repair_item_id ?? 'no card') : ''}`)

  // The work order's own save: its card kept, another shop's card and a part's dropped.
  const put = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [
    { type: 'labor', description: cardName, quantity: 2, unit_price: rate, repair_item_id: cardId },
    { type: 'labor', description: `${MARK} Lm foreign card`, quantity: 1, unit_price: rate, repair_item_id: foreignId },
    { type: 'labor', description: `${MARK} Lm not an id`, quantity: 1, unit_price: rate, repair_item_id: 'nope' },
    { type: 'part', description: `${MARK} Lm part`, part_number: `${MARK}-LM-1`, quantity: 1, unit_cost: 10, markup_percent: 30, repair_item_id: cardId },
  ] })
  const back = await rest<Record<string, unknown>>(`hd_work_order_line_items?work_order_id=eq.${woId}&select=${sel}&order=sort_order`)
  const ids = back.map(l => (l.repair_item_id ?? null) as string | null)
  record(F, has187
      ? "the work order save keeps its own card, and stores another shop's card, a non-id and a part's as no card"
      : 'the work order save still saves every line without 187 (the cards are simply not recorded)',
    put.status === 200 && back.length === 4 && (!has187 || (ids[0] === cardId && ids[1] === null && ids[2] === null && ids[3] === null)),
    `-> ${put.status} ${back.length} line(s) ${has187 ? JSON.stringify(ids.map(i => (i === cardId ? 'own' : i))) : ''} ${String(put.json.error ?? '')}`)
  const got = await api('GET', `/api/hd/work-orders/${woId}/line-items`)
  const gotIds = ((got.json.line_items ?? []) as Array<Record<string, unknown>>).map(l => l.repair_item_id ?? null)
  record(F, 'the card reads back to the work order screen', got.status === 200 && (!has187 || gotIds[0] === cardId),
    `-> ${got.status} ${has187 ? String(gotIds[0] ?? 'none') : 'n/a before 187'}`)

  // And on to the invoice: the converter's labor line keeps the card.
  const conv = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  const invLines = (((conv.json.invoice_payload ?? {}) as Record<string, unknown>).line_items ?? []) as Array<Record<string, unknown>>
  const linked = invLines.filter(l => l.repair_item_id != null)
  record(F, has187 ? 'converting to an invoice carries the card on its labor line, and only there' : 'the converter adds no card key without 187',
    conv.status === 200 && invLines.length === 4 && (has187 ? linked.length === 1 && linked[0].repair_item_id === cardId && linked[0].type === 'labor' : linked.length === 0),
    `-> ${conv.status} ${invLines.length} line(s), ${linked.length} with a card ${String(conv.json.error ?? '')}`)
}

// ── Nm: HD invoice and quote numbers come from a counter, never a count (186, Nov 12) ──
//
// Numbers were "rows in the account + 1": a delete made the next save reuse a number
// already printed (INV-2026-0029 twice), and two saves at once took the same one.
// Migration 186 numbers both in a BEFORE INSERT trigger from hd_document_counters and
// adds unique keys. Run on a throwaway reefer account so no real account spends numbers.
async function flowNm(): Promise<void> {
  const F = 'Nm document numbering'
  const email = `smoke-reefer-${Date.now()}@example.com`
  const made = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email, password: `Smk-${Date.now()}-x9!`, email_confirm: true,
      user_metadata: { full_name: `${MARK} numbering`, business_name: `${MARK} Numbering Shop` } }),
  })
  const u = await made.json().catch(() => ({})) as { id?: string }
  if (!record(F, 'a throwaway account is created', made.ok && !!u.id, `-> ${made.status}`)) return
  const uid = u.id!
  created.reeferUsers.add(uid)
  const sub = await fetch(`${SUPA}/rest/v1/subscriptions`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ user_id: uid, tier: 'reefer_standalone', status: 'active', is_comped: false,
      vertical: 'heavy_duty', modules: [...REEFER_STANDALONE_MODULES], cancel_at_period_end: false }),
  })
  if (!record(F, 'it gets a subscription that can save quotes and invoices', sub.ok, `-> ${sub.status}`)) return

  const year = new Date().getFullYear()
  const seq = (n: unknown, prefix: string) => {
    const m = new RegExp(`^${prefix}-(\\d{4})-(\\d{4,})$`).exec(String(n ?? ''))
    return m ? Number(m[2]) : NaN
  }
  const ownerCookie = cookie
  try {
    const session = await openSession(uid)
    cookie = session.cookie
    const quoteBody = (i: number) => ({ customer_name: `${MARK} numbering ${i}`, customer_phone: '+15555550178', status: 'draft', line_items: [], total: 0 })

    // 1. Two quotes saved at the same moment get two numbers, 0001 and 0002.
    const [q1, q2] = await Promise.all([api('POST', '/api/hd/quotes', quoteBody(1)), api('POST', '/api/hd/quotes', quoteBody(2))])
    const r1 = (q1.json.quote ?? {}) as Record<string, unknown>, r2 = (q2.json.quote ?? {}) as Record<string, unknown>
    for (const r of [r1, r2]) if (r.id) created.hdQuotes.add(String(r.id))
    const pair = [seq(r1.quote_number, 'Q'), seq(r2.quote_number, 'Q')].sort((a, b) => a - b)
    record(F, 'two quotes saved at the same moment get two different numbers (0001 and 0002 on a new account)',
      q1.status === 201 && q2.status === 201 && pair[0] === 1 && pair[1] === 2 && String(r1.quote_number).startsWith(`Q-${year}-`),
      `-> ${q1.status}/${q2.status} ${String(r1.quote_number ?? '')}, ${String(r2.quote_number ?? '')} ${String(q1.json.error ?? q2.json.error ?? '')}`)

    // 2. Deleting the newest does not hand its number out again.
    const newest = seq(r1.quote_number, 'Q') > seq(r2.quote_number, 'Q') ? r1 : r2
    if (newest.id) await del('hd_quotes', String(newest.id))
    const q3 = await api('POST', '/api/hd/quotes', quoteBody(3))
    const q3row = (q3.json.quote ?? {}) as Record<string, unknown>
    if (q3row.id) created.hdQuotes.add(String(q3row.id))
    record(F, 'after the newest quote is deleted, the next quote is 0003 - the deleted number is never reused',
      q3.status === 201 && seq(q3row.quote_number, 'Q') === 3, `-> ${q3.status} ${String(q3row.quote_number ?? '')}`)

    // 3. Invoices the same: two at once, two numbers.
    // 'unpaid', as the app saves one: hd_invoices has no 'draft' status (its CHECK refuses it).
    const invBody = (i: number) => ({ customer_name: `${MARK} numbering inv ${i}`, customer_phone: '+15555550178', status: 'unpaid', line_items: [], total: 0 })
    const [i1, i2] = await Promise.all([api('POST', '/api/hd/invoices', invBody(1)), api('POST', '/api/hd/invoices', invBody(2))])
    const in1 = (i1.json.invoice ?? {}) as Record<string, unknown>, in2 = (i2.json.invoice ?? {}) as Record<string, unknown>
    for (const r of [in1, in2]) if (r.id) created.hdInvoices.add(String(r.id))
    const ip = [seq(in1.invoice_number, 'INV'), seq(in2.invoice_number, 'INV')].sort((a, b) => a - b)
    record(F, 'two invoices saved at the same moment get two different numbers (0001 and 0002)',
      i1.status === 201 && i2.status === 201 && ip[0] === 1 && ip[1] === 2,
      `-> ${i1.status}/${i2.status} ${String(in1.invoice_number ?? '')}, ${String(in2.invoice_number ?? '')} ${String(i1.json.error ?? i2.json.error ?? '')}`)

    // 4. A save that sends an already-used number in the auto form (what the old
    //    count+1 code does) is renumbered by the trigger, not duplicated.
    const taken = String(q3row.quote_number ?? '')
    const raw = await fetch(`${SUPA}/rest/v1/hd_quotes`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
      body: JSON.stringify({ user_id: uid, customer_name: `${MARK} numbering raw`, quote_number: taken }) })
    const rawRow = ((await raw.json().catch(() => [])) as Array<Record<string, unknown>>)[0] ?? {}
    if (rawRow.id) created.hdQuotes.add(String(rawRow.id))
    record(F, 'a save that sends a number already in use gets the next number instead (the trigger numbers it)',
      raw.status === 201 && !!taken && rawRow.quote_number !== taken && seq(rawRow.quote_number, 'Q') === 4,
      `-> ${raw.status} sent ${taken}, saved ${String(rawRow.quote_number ?? '')}`)

    // 5. A number outside the auto form is kept as written, and the unique key
    //    refuses it the second time.
    const manual = `${MARK}-NM-${Date.now()}`
    const put = () => fetch(`${SUPA}/rest/v1/hd_quotes`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
      body: JSON.stringify({ user_id: uid, customer_name: `${MARK} numbering manual`, quote_number: manual }) })
    const m1 = await put()
    const m1Row = ((await m1.json().catch(() => [])) as Array<Record<string, unknown>>)[0] ?? {}
    if (m1Row.id) created.hdQuotes.add(String(m1Row.id))
    const m2 = await put()
    const m2Body = await m2.json().catch(() => ({})) as Record<string, unknown> | Array<Record<string, unknown>>
    if (Array.isArray(m2Body) && m2Body[0]?.id) created.hdQuotes.add(String(m2Body[0].id))
    record(F, 'a number not in the auto form is kept as written, and the unique key refuses a second copy',
      m1.status === 201 && m1Row.quote_number === manual && m2.status === 409 && !Array.isArray(m2Body) && m2Body.code === '23505',
      `-> ${m1.status} ${String(m1Row.quote_number ?? '')}, second -> ${m2.status} ${Array.isArray(m2Body) ? 'saved' : String(m2Body.code ?? '')}`)

    // 6. The counter itself is closed to the browser keys: anon, and a signed-in
    //    (authenticated) user. A refusal is 401/403; a 200 would be a leak even if empty.
    const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
    const asAnon = await fetch(`${SUPA}/rest/v1/hd_document_counters?select=last_number`, {
      headers: { apikey: ANON, Authorization: `Bearer ${ANON}` } })
    record(F, 'the counter table cannot be read with the anon key', asAnon.status === 401 || asAnon.status === 403,
      `-> ${asAnon.status}`)
    const asUser = await fetch(`${SUPA}/rest/v1/hd_document_counters?select=last_number`, {
      headers: { apikey: ANON, Authorization: `Bearer ${session.accessToken}` } })
    record(F, "the counter table cannot be read with a signed-in user's key", asUser.status === 401 || asUser.status === 403,
      `-> ${asUser.status}`)
  } finally {
    cookie = ownerCookie
  }
}

// ── Cf: no compliance claim by default, the whole business name in email (Nov 11) ──
//
// The HD invoice footer claimed "EPA Section 608 certified refrigeration work - All work
// performed by certified technicians" for every subscriber, and the PDF and pay page
// claimed "performed by an EPA Section 608 certified technician" when no number was
// set. Now a line prints only from what the shop typed (lib/hd/compliance-footer).
// Separately, the invoice and quote EMAILS cut the business name at the SMS budget's
// 40 characters: "Refrigerated Transportation Service and".
async function flowCf(): Promise<void> {
  const F = 'Cf compliance + email name'
  const prof = (await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=business_name,phone,hd_epa_cert_number`))[0] ?? {}
  const biz = String(prof.business_name ?? '').trim()

  // 1. The email keeps the whole name - on the owner's real name, which is over 40.
  if (record(F, "the owner's real business name is longer than the SMS cap (the case that broke)", biz.length > 40, `${biz.length} chars: ${biz}`)) {
    const ie = buildInvoiceEmail({ businessName: biz, businessPhone: String(prof.phone ?? ''), invoiceNumber: 'INV-2026-0029', total: 486.81, url: 'https://x/pay/t' })
    record(F, 'the invoice email prints the whole name in the subject, the body and the footer',
      ie.subject.includes(`from ${biz} `) && ie.text.includes(`Your invoice from ${biz} is ready.`) && ie.text.includes(`Call ${biz} at`),
      ie.subject)
    const qe = buildQuoteEmail({ businessName: biz, businessPhone: String(prof.phone ?? ''), quoteNumber: 'Q-2026-0001', total: 100, url: 'https://x/q/t' })
    record(F, 'the quote email prints the whole name in the subject, the body and the footer',
      qe.subject.includes(`from ${biz} `) && qe.text.includes(`Your quote from ${biz} is ready`) && qe.text.includes(`Call ${biz} at`),
      qe.subject)
    const sms = buildInvoiceSms({ businessName: biz, businessPhone: String(prof.phone ?? ''), invoiceNumber: 'INV-2026-0029', total: 486.81, url: 'https://x/pay/t' })
    record(F, 'the SMS still trims a long name to its segment budget', !sms.includes(biz) && sms.length <= 320, `${sms.length} chars`)
    const smsName = sms.split(': Invoice ')[0]
    record(F, 'the trimmed SMS name never ends on a joining word (and, of, &, the)',
      smsName.length > 0 && biz.startsWith(smsName) && !/\s(and|of|&|the|for|in|at|on|to|or|by|with)$/i.test(smsName), smsName)
    record(F, 'invoice email and SMS say "View invoice", never "View and pay" (the pay page takes no payment)',
      ie.text.includes('View invoice: ') && sms.includes('View invoice: ') && !/view and pay/i.test(`${ie.subject}\n${ie.text}\n${sms}`),
      ie.text.includes('View invoice: ') ? 'View invoice' : 'still View and pay')
  }

  // 2. The documents: a real refrigeration invoice of the owner's, with a pay link.
  const invs = await rest<Record<string, unknown>>(`hd_invoices?user_id=eq.${OWNER}&public_token=not.is.null&select=*&order=created_at.desc&limit=20`)
  const inv = invs.find(i => documentDisclaimers(i).epa608)
  if (!record(F, 'the owner has a refrigeration invoice with a pay link to check', !!inv, `${invs.length} tokened invoice(s)`)) return
  // The note column (migration 185) - probed, so the check follows the database.
  const probe = await fetch(`${SUPA}/rest/v1/profiles?id=eq.${OWNER}&select=hd_tech_cert_note`, { headers: SVC_H })
  const noteAvailable = probe.ok
  const note = noteAvailable ? String(((await probe.json()) as Array<Record<string, unknown>>)[0]?.hd_tech_cert_note ?? '').trim() : ''
  const want = complianceLines({ refrigerationWork: true, epaCertNumber: prof.hd_epa_cert_number as string | null, techCertNote: note })
  const claims = (t: string) => /certified technician|certified refrigeration work|by certified/i.test(t)
  const hasWanted = (t: string) => want.every(l => t.includes(l))

  const screen = await page(`/hd/invoices/${String(inv!.id)}`)
  record(F, 'the invoice screen keeps "National Wrench Index HD Suite" and claims nothing the shop did not enter',
    !!screen && screen.text.includes('National Wrench Index HD Suite') && !claims(screen.text) && hasWanted(screen.text) &&
    (want.length > 0 || !screen.html.includes('data-testid="hd-compliance-line"')),
    !screen ? 'did not load' : claims(screen.text) ? 'still claims certification' : `${want.length} entered line(s)`)
  const pdf = await page(`/api/hd/invoices/${String(inv!.id)}/pdf`)
  record(F, 'the invoice PDF claims nothing the shop did not enter', !!pdf && !claims(pdf.text) && hasWanted(pdf.text),
    !pdf ? 'did not load' : claims(pdf.text) ? 'still claims certification' : `${want.length} entered line(s)`)
  const pay = await page(`/hd/invoices/pay/${String(inv!.public_token)}`)
  record(F, "the customer's pay page claims nothing the shop did not enter",
    !!pay && pay.text.includes(String(inv!.invoice_number)) && !claims(pay.text) && hasWanted(pay.text),
    !pay ? 'did not load' : claims(pay.text) ? 'still claims certification' : `${want.length} entered line(s)`)

  // 3. The settings field follows migration 185: offered only where it can be saved.
  const settings = await page('/hd/settings')
  const field = !!settings && settings.html.includes('data-testid="hd-tech-cert-note"')
  record(F, `HD Settings ${noteAvailable ? 'offers' : 'does not offer'} the technician certification note (185 ${noteAvailable ? 'applied' : 'not applied'})`,
    !!settings && field === noteAvailable, settings ? (field ? 'field shown' : 'field absent') : 'did not load')
  if (!noteAvailable) {
    const refused = await api('POST', '/api/hd/settings', { hd_tech_cert_note: `${MARK} note` })
    record(F, 'saving the note before 185 is refused out loud, not dropped', refused.status === 503 && /185/.test(String(refused.json.error ?? '')),
      `-> ${refused.status} ${String(refused.json.error ?? '')}`)
    return
  }
  try {
    const saved = await api('POST', '/api/hd/settings', { hd_tech_cert_note: `${MARK} all techs EPA 608 Universal` })
    const pay2 = await page(`/hd/invoices/pay/${String(inv!.public_token)}`)
    record(F, 'a typed note prints on the pay page exactly as typed', saved.status === 200 && !!pay2 && pay2.text.includes(`${MARK} all techs EPA 608 Universal`),
      `-> ${saved.status}`)
  } finally {
    await api('POST', '/api/hd/settings', { hd_tech_cert_note: note || null })
    const back = (await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=hd_tech_cert_note`))[0] ?? {}
    record(F, 'the note is put back as it was', String(back.hd_tech_cert_note ?? '') === note, String(back.hd_tech_cert_note ?? '(blank)'))
  }
}

// ── Qc: HD QuickWrench carries the customer and unit (Nov 9) ─────────────────
//
// HD QuickWrench had nowhere for a customer or a unit, so every push to a quote landed
// with the customer empty. Now a shared block above the tabs links an Intel Hub customer
// or fleet account, picks a unit from HD Intel Hub, and lib/hd/qw-handoff carries ONLY
// what was filled. The unit picker reads GET /api/hd/fleet-units?search=&sort=recent.
// The Engine Hours box is never filled from the unit profile; the profile route keeps
// its stored reading (and date) when a save sends none.
async function flowQc(): Promise<void> {
  const F = 'Qc QuickWrench customer'

  // 1. The hand-off rule: only filled keys, both halves optional.
  const none = customerHandoff(EMPTY_QW_CUSTOMER, null, '   ')
  const blank = customerHandoff({ ...EMPTY_QW_CUSTOMER, name: '  ', phone: ' ' }, null, '')
  const full = customerHandoff({ name: 'LTL Pros INC', contactName: 'Manuel', phone: '951-255-7667', email: 'm@x.com',
    address: '1 Main St, Fontana, CA 92337', customerId: null, fleetAccountId: 'fa-1' }, { id: 'u-1' }, '53132')
  const cust = customerHandoff({ ...EMPTY_QW_CUSTOMER, name: 'Jesus', customerId: 'c-1' }, null, '')
  record(F, 'an empty block sends no customer or unit keys at all', Object.keys(none).length === 0 && Object.keys(blank).length === 0,
    JSON.stringify({ ...none, ...blank }))
  record(F, 'a linked fleet account and unit send their ids, name, contact details and unit number',
    full.customer_name === 'LTL Pros INC' && full.company_name === 'LTL Pros INC' && full.fleet_account_id === 'fa-1' &&
    full.unit_id === 'u-1' && full.unit_number === '53132' && full.customer_phone === '951-255-7667' && !('customer_id' in full),
    JSON.stringify(full))
  record(F, 'a picked customers record links by customer_id, never as a fleet account or company',
    cust.customer_id === 'c-1' && !('fleet_account_id' in cust) && !('company_name' in cust), JSON.stringify(cust))

  // 2. The units route, on a real unit of the owner's.
  // Units IN SERVICE: since Phase 11 a retired unit (active = false) is off this route,
  // which every picker reads (lib/unit-removal). The owner has one (53126, merged by 161).
  const units = await rest<Record<string, unknown>>(`hd_units?user_id=eq.${OWNER}&active=not.is.false&select=id,unit_number,serial_number,bm_number,updated_at,created_at&order=updated_at.desc.nullslast,created_at.desc&limit=200`)
  // Search fixtures are the owner's REAL units - never a unit an earlier flow made this
  // run (they sit in created.fleetUnits until cleanup). Count and order use every row.
  const realUnits = units.filter(u => !created.fleetUnits.has(String(u.id)))
  const real = realUnits.find(u => String(u.unit_number ?? '').trim() && String(u.serial_number ?? '').trim())
  if (!record(F, 'the owner has a unit with a number and serial to search for', !!real, `${realUnits.length} real of ${units.length} unit(s)`)) return
  const plain = await api('GET', '/api/hd/fleet-units?limit=200')
  const plainUnits = (plain.json.units ?? []) as Array<Record<string, unknown>>
  // The order the database itself gives for unit_number, id - what the route did before.
  const dbOrder = (await rest<{ id: string }>(`hd_units?user_id=eq.${OWNER}&active=not.is.false&select=id&order=unit_number,id&limit=200`)).map(u => u.id)
  record(F, 'with no new params the route answers as before: every unit in service, by unit number',
    plain.status === 200 && plainUnits.length === Math.min(units.length, 200) && Number(plain.json.count) === units.length &&
    plainUnits.every((u, i) => String(u.id) === dbOrder[i]), `-> ${plain.status}, ${plainUnits.length} of ${String(plain.json.count)}`)
  const byNum = await api('GET', `/api/hd/fleet-units?search=${encodeURIComponent(String(real!.unit_number))}`)
  const byNumIds = ((byNum.json.units ?? []) as Array<Record<string, unknown>>).map(u => String(u.id))
  record(F, 'search by unit number finds the unit', byNum.status === 200 && byNumIds.includes(String(real!.id)),
    `"${String(real!.unit_number)}" -> ${byNumIds.length} hit(s)`)
  const bySerial = await api('GET', `/api/hd/fleet-units?search=${encodeURIComponent(String(real!.serial_number))}`)
  const bySerialRows = (bySerial.json.units ?? []) as Array<Record<string, unknown>>
  record(F, 'search by serial finds it, and every hit really contains the text',
    bySerial.status === 200 && bySerialRows.some(u => String(u.id) === String(real!.id)) &&
    bySerialRows.every(u => [u.unit_number, u.serial_number, u.bm_number].some(v => String(v ?? '').toLowerCase().includes(String(real!.serial_number).toLowerCase()))),
    `${bySerialRows.length} hit(s)`)
  const withBm = realUnits.find(u => String(u.bm_number ?? '').trim())
  if (withBm) {
    const byBm = await api('GET', `/api/hd/fleet-units?search=${encodeURIComponent(String(withBm.bm_number))}`)
    record(F, 'search by BM number finds it', ((byBm.json.units ?? []) as Array<Record<string, unknown>>).some(u => String(u.id) === String(withBm.id)),
      String(withBm.bm_number))
  }
  const wild = await api('GET', '/api/hd/fleet-units?search=' + encodeURIComponent('%'))
  const literalPct = units.filter(u => [u.unit_number, u.serial_number, u.bm_number].some(v => String(v ?? '').includes('%'))).length
  record(F, 'a % in the search is literal, not a wildcard', wild.status === 200 && Number(wild.json.count) === literalPct,
    `-> ${wild.status}, ${String(wild.json.count)} hit(s), ${literalPct} expected`)
  const rec = await api('GET', '/api/hd/fleet-units?sort=recent&limit=6')
  const recIds = ((rec.json.units ?? []) as Array<Record<string, unknown>>).map(u => String(u.id))
  record(F, 'sort=recent lists the most recently updated unit first', rec.status === 200 && recIds[0] === String(units[0]?.id),
    `first ${recIds[0] ?? 'none'}, want ${String(units[0]?.id)}`)

  // 3. The screen: the block, the unit fields leading with number + serial, Engine Hours empty.
  const qw = await page('/hd/quickwrench')
  const eh = qw?.html.match(/<input[^>]*data-testid="qw-engine-hours"[^>]*>/)?.[0] ?? ''
  record(F, 'HD QuickWrench renders the customer block, unit number and serial, and an EMPTY Engine Hours box',
    !!qw && qw.html.includes('data-testid="qw-customer-block"') && qw.html.includes('data-testid="qw-unit-number"') &&
    qw.html.includes('data-testid="qw-unit-serial"') && !!eh && !/\svalue="[^"]+"/.test(eh) && qw.text.includes('Recent Units from Intel Hub'),
    qw ? (eh ? 'rendered' : 'no Engine Hours box') : 'did not load')

  // 4. The unit profile keeps its reading when a save sends none.
  const serial = `${MARK}-QC-${Date.now()}`
  try {
    const first = await api('POST', '/api/hd/unit-profile', { manufacturer: 'TK', serial_number: serial, engine_hours: 4321 })
    const before = (await rest(`hd_unit_profiles?user_id=eq.${OWNER}&serial_number=eq.${encodeURIComponent(serial)}&select=engine_hours,updated_at`))[0] ?? {}
    if (!record(F, 'a unit profile with hours saves', first.status < 300 && Number(before.engine_hours) === 4321, `-> ${first.status}`)) return
    const second = await api('POST', '/api/hd/unit-profile', { manufacturer: 'TK', serial_number: serial, notes: `${MARK} no reading` })
    const after = (await rest(`hd_unit_profiles?user_id=eq.${OWNER}&serial_number=eq.${encodeURIComponent(serial)}&select=engine_hours,updated_at,notes`))[0] ?? {}
    record(F, 'a later save with no hours keeps the reading AND its date', second.status < 300 &&
      Number(after.engine_hours) === 4321 && after.updated_at === before.updated_at && String(after.notes ?? '').includes('no reading'),
      `hours ${after.engine_hours}, date ${after.updated_at === before.updated_at ? 'unchanged' : 'moved'}`)
  } finally {
    await fetch(`${SUPA}/rest/v1/hd_unit_profiles?user_id=eq.${OWNER}&serial_number=eq.${encodeURIComponent(serial)}`, { method: 'DELETE', headers: SVC_H })
    const left = await rest(`hd_unit_profiles?serial_number=eq.${encodeURIComponent(serial)}&select=id`)
    record(F, 'the test unit profile is deleted', left.length === 0, `${left.length} left`)
  }
}

async function flowSd(): Promise<void> {
  const F = 'Sd send sends'
  const fetcher = ((url: string, init?: RequestInit) =>
    fetch(`${BASE}${url}`, { ...init, headers: { ...(init?.headers as Record<string, string> ?? {}), cookie } })) as typeof fetch
  const quoteBody = (name: string, email: string) => ({
    customer_name: name, customer_email: email,
    unit_manufacturer: 'Carrier Transicold', unit_model: 'Supra 660',
    complaint: `${MARK} - send check`, status: 'draft', line_items: [],
    labor_rate: 100, subtotal_labor: 0, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 0,
  })

  // 1. Delivered: the quote is sent, and only after the delivery is it recorded as sent.
  const ok = await api('POST', '/api/hd/quotes', quoteBody(`${MARK} send ok`, 'delivered@resend.dev'))
  await adoptSmokeCustomer(ok.json.customer_id)
  const okId = String((ok.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (okId) created.hdQuotes.add(okId)
  if (!record(F, 'a draft HD quote saves', ok.status === 201 && !!okId, `-> ${ok.status} ${String(ok.json.error ?? '')}`)) return
  const before = (await rest(`hd_quotes?id=eq.${okId}&select=status,last_sent_at`))[0] ?? {}
  record(F, 'saving is not sending: the new quote reads draft, nothing recorded', before.status === 'draft' && !before.last_sent_at,
    `${before.status}, last_sent_at ${before.last_sent_at ?? 'null'}`)
  const sent = await deliverHDDocument('quote', okId, { email: 'delivered@resend.dev' }, fetcher)
  const after = (await rest(`hd_quotes?id=eq.${okId}&select=status,last_sent_at,sent_count,sent_to_email`))[0] ?? {}
  record(F, 'Send Quote delivers the email (the mail service accepted it)', sent.delivered.includes('email') && sent.errors.length === 0,
    sent.errors.join('; ') || sent.delivered.join(','))
  record(F, 'and only then is the quote sent, with the send recorded', after.status === 'sent' && !!after.last_sent_at &&
    Number(after.sent_count) === 1 && after.sent_to_email === 'delivered@resend.dev',
    `${after.status}, count ${after.sent_count}, to ${after.sent_to_email}`)

  // 2. Refused: the quote stays a draft and the reason is readable.
  const bad = await api('POST', '/api/hd/quotes', quoteBody(`${MARK} send bad`, 'not-an-email'))
  await adoptSmokeCustomer(bad.json.customer_id)
  const badId = String((bad.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (badId) created.hdQuotes.add(badId)
  if (record(F, 'a draft HD quote with a bad address saves', bad.status === 201 && !!badId, `-> ${bad.status}`)) {
    const failed = await deliverHDDocument('quote', badId, { email: 'not-an-email' }, fetcher)
    const still = (await rest(`hd_quotes?id=eq.${badId}&select=status,last_sent_at,sent_count`))[0] ?? {}
    record(F, 'a send the mail service refuses is NOT marked sent', failed.delivered.length === 0 && still.status === 'draft' &&
      !still.last_sent_at && !Number(still.sent_count), `${still.status}, count ${still.sent_count ?? 0}`)
    record(F, 'and the failure comes back in words', failed.errors.length === 1 && /Email to not-an-email failed: \S/.test(failed.errors[0]),
      failed.errors.join('; '))
  }
  const none = await deliverHDDocument('quote', okId, {}, fetcher)
  record(F, 'with no email or number nothing is attempted, and it says so', none.delivered.length === 0 && /no email address or phone/i.test(none.errors[0] ?? ''),
    none.errors.join('; '))

  // 3. Save & Send Invoice: saved unpaid, delivered, then sent.
  const inv = await api('POST', '/api/hd/invoices', {
    customer_name: `${MARK} send invoice`, customer_email: 'delivered@resend.dev', status: 'unpaid', line_items: [],
    labor_rate: 100, subtotal_labor: 0, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 0,
  })
  await adoptSmokeCustomer(inv.json.customer_id)
  const invId = String((inv.json.invoice as Record<string, unknown> | undefined)?.id ?? '')
  if (invId) created.hdInvoices.add(invId)
  if (record(F, 'an unpaid HD invoice saves', inv.status === 201 && !!invId, `-> ${inv.status} ${String(inv.json.error ?? '')}`)) {
    const iSent = await deliverHDDocument('invoice', invId, { email: 'delivered@resend.dev' }, fetcher)
    const i = (await rest(`hd_invoices?id=eq.${invId}&select=status,last_sent_at,sent_count`))[0] ?? {}
    record(F, 'Send Invoice delivers, and only then reads sent', iSent.delivered.includes('email') && i.status === 'sent' && Number(i.sent_count) === 1,
      `${iSent.errors.join('; ') || 'delivered'}; ${i.status}, count ${i.sent_count}`)
  }

  // 4. The AI labor range.
  const F2 = 'Sd labor estimate'
  const e = parseLaborEstimate('2.5 - 4.0 hours mobile labor')
  record(F2, '"2.5 - 4.0 hours" starts at the midpoint 3.3 (3.25 in tenths), not the low end 2.5', e?.suggested === 3.3 && e.low === 2.5 && e.high === 4,
    JSON.stringify(e))
  record(F2, 'and is labelled with the range it came from', !!e && estimateLabel(e) === 'estimated 2.5-4.0 hours', e ? estimateLabel(e) : 'null')
  const forms: Array<[string, number | null]> = [['2.5 to 4.0 hours', 3.3], ['1.0–1.5 hrs', 1.3], ['3 hours', 3], ['1.5-2.0 hours (book 1.2)', 1.8], ['see a shop', null]]
  const got = forms.map(([t]) => parseLaborEstimate(t)?.suggested ?? null)
  record(F2, 'to/dash/en-dash ranges, a single figure, and no figure at all', got.every((g, k) => g === forms[k][1]), JSON.stringify(got))

  const p = (await rest(`profiles?select=*&id=eq.${OWNER}`))[0] ?? {}
  const d = documentDefaultsFrom(p as Record<string, unknown>)
  const save = await api('POST', '/api/quickwrench/quote', {
    vehicle: { year: '2015', make: 'GMC', model: 'Yukon XL', engine: '5.3L V8', trim: 'SLT' },
    job: { category: 'diagnostics', categoryLabel: 'Diagnostics', name: `${MARK} P0420 estimate`, hours: e?.suggested ?? 0 },
    jobs: [{ id: 'diag:p0420', category: 'diagnostics', subtype: `${MARK} P0420 estimate`, labor_hours: e?.suggested ?? 0,
      labor_rate: d.laborRate, parts: [], notes: '', labor_estimate: e }],
    extra_labor: [], parts: [],
    labor_rate: d.laborRate, markup_percent: d.markupPct, tax_percent: d.taxPct,
    travel_hours: 0, mileage_miles: 0, send_sms: false, save_quote: true,
  })
  const qId = save.json.quoteId as string | undefined
  const logId = (save.json.quote as { id?: string } | undefined)?.id
  if (logId) created.qwLogs.add(logId)
  if (qId) created.quotes.add(qId)
  if (!record(F2, 'a QuickWrench quote with the estimated job saves', save.status === 200 && !!qId, `-> ${save.status} ${JSON.stringify(save.json).slice(0, 140)}`)) return
  const q = (await rest(`quotes?select=line_items,labor_subtotal&id=eq.${qId}`))[0] as Record<string, unknown>
  // No customer on this save, so the route makes no vehicle (quickwrench/quote: no customer, no vehicle).
  // Stored LD lines carry no 'kind': a labor line is the one whose description starts 'Labor'.
  const labor = ((q?.line_items ?? []) as Array<Record<string, unknown>>).find(l => String(l.description ?? '').startsWith('Labor'))
  const est = labor?.labor_estimate as Record<string, unknown> | undefined
  record(F2, 'the labor line bills 3.3 h, not 2.5 h', Number(labor?.quantity) === 3.3 && r2(Number(q?.labor_subtotal)) === r2(3.3 * d.laborRate),
    `${labor?.quantity} h, labor ${usd(q?.labor_subtotal)} at ${usd(d.laborRate)}/h`)
  record(F2, 'and is stored marked ESTIMATED with its range', !!est && est.source === 'ai' && Number(est.low) === 2.5 && Number(est.high) === 4 && Number(est.suggested) === 3.3,
    JSON.stringify(est ?? null))
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Hw - the HD work order keeps drive time and mileage; one job, two doors
// ═══════════════════════════════════════════════════════════════════════════
//
// Nov 6, 2026, Brock on HD: WO-2026-1571 had 1.0 h of drive time and 50 miles typed and
// saved, and INV-2026-0027 billed neither - $366.13 where $647.36 was owed - while the
// same charges on a quote reached INV-2026-0028 intact. The work order is three cards
// with three saves and "+ Create Invoice" converted only what was stored; Save Lines
// also reloaded the fees panel and wiped what was typed in it, and the panel printed an
// "Invoice total" priced on lines that were not saved yet.
//
// PROVES, through the real routes as the shop, against its own HD settings:
//   * the same job billed quote -> invoice and work order -> invoice: all four documents'
//     money agrees to the cent, drive time and mileage included
//   * the panel's two rules (lib/hd/wo-pending): a reload keeps typed fees; no total
//     prints while lines are unsaved; Create Invoice saves pending cards lines-first.
//     Pure functions, because the suite drives no browser - said here, not hidden.
//   * unit hours and the odometer carry quote -> work order -> invoice (needs 183)
//   * a description search on a document with a unit returns only parts that fit it
//   * then the same on a throwaway Reefer Standalone account, through /reefer.
// Every row it makes is deleted in cleanup().

const HW_JOB = { partCost: 6, qty: 1, laborHours: 2, travelHours: 1, miles: 50, hours: 20351, odometer: 123000 }

/** One document's money, as the rows a tech reads. */
function hwMoney(doc: Record<string, unknown>): Array<[string, number]> {
  const tb = parseBreakdown(doc.tax_breakdown)
  return [
    ['Labor', r2(Number(doc.subtotal_labor ?? 0))],
    ['Parts', r2(Number(doc.subtotal_parts ?? 0))],
    ['Service call fee', r2(Number(doc.service_call_fee ?? 0))],
    ['Drive time', r2(Number(doc.travel_amount ?? 0))],
    ['Mileage', r2(Number(doc.mileage_amount ?? 0))],
    ['Shop supplies', r2(Number(doc.shop_supplies_fee ?? 0))],
    ['Tax on parts', r2(Number(tb?.parts?.amount ?? 0))],
    ['Tax on labor', r2(Number(tb?.labor?.amount ?? 0))],
    ['Total', r2(Number(doc.total ?? doc.total_amount ?? 0))],
  ]
}

function hwTable(title: string, docs: Array<[string, Record<string, unknown>]>): void {
  console.log(`\n  ${title}`)
  console.log('  ' + ''.padEnd(18) + docs.map(([n]) => n.padStart(20)).join(''))
  const all = docs.map(([, d]) => hwMoney(d))
  for (let i = 0; i < all[0].length; i++) {
    console.log('  ' + all[0][i][0].padEnd(18) + all.map(m => usd(m[i][1]).padStart(20)).join(''))
  }
}

/** The job priced the way the HD quote form prices it, on a profile's HD settings. */
function hwQuoteBody(profile: Record<string, unknown>, name: string): { body: Record<string, unknown>; total: number } {
  const rate = hdLaborRateFrom(profile) ?? 0
  const markup = Number(profile.hd_parts_markup_percent ?? 30)
  const sell = sellPrice(HW_JOB.partCost, markup)
  const parts = lineAmount(HW_JOB.qty, HW_JOB.partCost, markup)
  const labor = r2(HW_JOB.laborHours * rate)
  const sc = hdServiceCallFrom(profile)
  const fee = sc.bill && sc.fee != null ? sc.fee : 0
  const ex = computeExtras(parts, { travelHours: HW_JOB.travelHours, mileageMiles: HW_JOB.miles }, hdExtrasSettingsFrom(profile), rate)
  const taxSettings = taxSettingsFrom(profile)
  const tax = hdDocumentTax(hdTaxableBase({
    partsLines: parts, laborLines: labor, taxedFees: sc.tax === 'none' ? 0 : fee,
    travel: ex.travel.amount, supplies: ex.shopSupplies.amount,
  }), taxSettings)
  const subtotal = r2(labor + parts + fee + ex.total)
  const total = r2(subtotal + tax.taxAmount)
  return {
    total,
    body: {
      customer_name: name, customer_phone: '+15555550177', status: 'sent',
      unit_manufacturer: 'Thermo King', unit_model: 's-600', unit_serial: 'ZZ-HW-TEST', unit_number: 'ZZHW1',
      truck_make: 'Freightliner', truck_model: 'Cascadia', truck_year: '2020', vin: '1FUJGLDR0CLBP8834',
      labor_rate: rate, parts_markup_percent: markup,
      line_items: [
        { id: 'zz-hw-0', type: 'labor', description: `${MARK} hw labor`, book_hours: HW_JOB.laborHours, book_hours_max: HW_JOB.laborHours,
          mobile_hours: HW_JOB.laborHours, mobile_hours_max: HW_JOB.laborHours, requires_refrigeration: false, recharge_added: false,
          part_number: '', quantity: 0, unit_cost: 0, amount: labor, amount_max: labor },
        { id: 'zz-hw-1', type: 'parts', description: `${MARK} hw belt`, book_hours: 0, book_hours_max: 0, mobile_hours: 0, mobile_hours_max: 0,
          requires_refrigeration: false, recharge_added: false, part_number: '', quantity: HW_JOB.qty,
          unit_cost: sell, unit_cost_base: HW_JOB.partCost, markup_percent: markup, amount: parts, amount_max: parts },
      ],
      subtotal_labor: labor, subtotal_parts: parts, diagnostic_fee: 0, road_call_fee: 0,
      ...serviceCallColumns(fee, sc.tax),
      ...extrasColumns(ex),
      tax_rate: taxSettings.tax_rate_parts, tax_breakdown: tax.breakdown, tax_amount: tax.taxAmount, total,
      unit_hours: HW_JOB.hours, vehicle_odometer: HW_JOB.odometer,
    },
  }
}

/** Both doors for one account. `surface` is '/hd' or '/reefer'. Returns false when a step could not run. */
async function hwDoors(F: string, profile: Record<string, unknown>, surface: '/hd' | '/reefer'): Promise<void> {
  // ── DOOR 1: quote -> invoice ("Bill Directly") ──
  const { body, total: expected } = hwQuoteBody(profile, `${MARK} hw quote`)
  let made = await api('POST', '/api/hd/quotes', body)
  const readingsOnQuote = made.status === 201
  if (!readingsOnQuote) {
    record(F, 'a quote saves with unit hours and the odometer', false,
      `-> ${made.status} ${String(made.json.error ?? '')} (migration 183 adds hd_quotes.unit_hours and vehicle_odometer)`)
    const { unit_hours: _h, vehicle_odometer: _o, ...without } = body
    void _h; void _o
    made = await api('POST', '/api/hd/quotes', without)
  } else {
    record(F, 'a quote saves with unit hours and the odometer', true)
  }
  await adoptSmokeCustomer(made.json.customer_id)
  const quoteId = String((made.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (quoteId) created.hdQuotes.add(quoteId)
  if (!record(F, 'the quote is saved', made.status === 201 && !!quoteId, `-> ${made.status} ${String(made.json.error ?? '')}`)) return
  const q = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=*`))[0] ?? {}
  record(F, 'the quote total is the job priced on these settings', usd(q.total) === usd(expected) && Number(q.travel_hours) === HW_JOB.travelHours && Number(q.mileage_miles) === HW_JOB.miles,
    `${usd(q.total)} (priced ${usd(expected)}), ${q.travel_hours} h, ${q.mileage_miles} mi`)

  const direct = await api('POST', '/api/hd/invoices', invoiceBodyFromQuote(q))
  await adoptSmokeCustomer(direct.json.customer_id)
  const qInvId = String((direct.json.invoice as Record<string, unknown> | undefined)?.id ?? '')
  if (qInvId) created.hdInvoices.add(qInvId)
  if (!record(F, 'the quote bills directly to an invoice', (direct.status === 201 || direct.status === 200) && !!qInvId, `-> ${direct.status} ${String(direct.json.error ?? '')}`)) return
  const qInv = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${qInvId}&select=*`))[0] ?? {}
  const ip = await page(`${surface}/invoices/${qInvId}`)
  record(F, `the invoice from the quote cites the quote number (${surface})`, !!ip && ip.text.includes(`Quote: ${q.quote_number}`), ip ? String(q.quote_number) : 'did not load')

  // ── readings: quote -> work order -> invoice ──
  const token = String(q.public_token ?? '')
  const ok = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) })
  const qWo = (await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${quoteId}&select=*`))[0]
  if (qWo) created.hdWorkOrders.add(String(qWo.id))
  if (record(F, 'the customer approves the quote into a work order', ok.ok && !!qWo, `-> ${ok.status}`)) {
    const conv = await api('GET', `/api/hd/work-orders/${qWo!.id}/convert`)
    const pay = (conv.json.invoice_payload ?? {}) as Record<string, unknown>
    record(F, 'unit hours carry quote -> work order -> invoice',
      readingsOnQuote && Number(qWo!.unit_hours) === HW_JOB.hours && Number(pay.unit_hours) === HW_JOB.hours && Number(qInv.unit_hours) === HW_JOB.hours,
      `quote ${q.unit_hours ?? 'none'}, work order ${qWo!.unit_hours ?? 'none'}, its invoice ${pay.unit_hours ?? 'none'}, direct invoice ${qInv.unit_hours ?? 'none'}`)
    record(F, 'the odometer carries quote -> work order -> invoice',
      readingsOnQuote && Number(qWo!.vehicle_odometer) === HW_JOB.odometer && Number(pay.vehicle_odometer) === HW_JOB.odometer && Number(qInv.vehicle_odometer) === HW_JOB.odometer,
      `quote ${q.vehicle_odometer ?? 'none'}, work order ${qWo!.vehicle_odometer ?? 'none'}, its invoice ${pay.vehicle_odometer ?? 'none'}, direct invoice ${qInv.vehicle_odometer ?? 'none'}`)
    record(F, 'both readings print on the customer invoice', !!ip && ip.text.includes('Hours: 20,351') && ip.text.includes('Odometer: 123,000 mi'),
      ip ? `hours ${ip.text.includes('Hours: 20,351')}, odometer ${ip.text.includes('Odometer: 123,000 mi')}` : '')
  }

  // ── DOOR 2: work order -> invoice ──
  const wc = await api('POST', '/api/hd/work-orders', {
    scheduled_date: new Date().toISOString().slice(0, 10), customer_name: `${MARK} hw work order`,
    unit_manufacturer: 'Thermo King', unit_model: 's-600', unit_serial: 'ZZ-HW-TEST', unit_number: 'ZZHW1',
  })
  const woId = String((wc.json.work_order as Record<string, unknown> | undefined)?.id ?? '')
  if (woId) created.hdWorkOrders.add(woId)
  if (!record(F, 'an HD work order is created', wc.status === 201 && !!woId, `-> ${wc.status} ${String(wc.json.error ?? '')}`)) return

  // A5: a QuickWrench "Create Work Order" push books with the readings it took.
  const qwWo = await api('POST', '/api/hd/work-orders', {
    scheduled_date: new Date().toISOString().slice(0, 10), customer_name: `${MARK} hw qw push`,
    unit_manufacturer: 'Thermo King', unit_model: 's-600', unit_hours: '20351', vehicle_odometer: '123,000',
  })
  const qwWoId = String((qwWo.json.work_order as Record<string, unknown> | undefined)?.id ?? '')
  if (qwWoId) created.hdWorkOrders.add(qwWoId)
  const qwRow = qwWoId ? (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${qwWoId}&select=unit_hours,vehicle_odometer`))[0] ?? {} : {}
  record(F, 'a work order booked with readings (the QuickWrench push) records both',
    qwWo.status === 201 && Number(qwRow.unit_hours) === HW_JOB.hours && Number(qwRow.vehicle_odometer) === HW_JOB.odometer,
    `-> ${qwWo.status} ${String(qwWo.json.error ?? '')}, stored ${qwRow.unit_hours ?? 'none'} h / ${qwRow.vehicle_odometer ?? 'none'} mi`)
  const markup = Number(profile.hd_parts_markup_percent ?? 30)
  const rate = hdLaborRateFrom(profile) ?? 0
  // No part number: a stocked number would be reserved by the line save (see walk-hd-extras).
  const lines = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [
    { type: 'labor', description: `${MARK} hw labor`, quantity: HW_JOB.laborHours, unit_price: rate },
    { type: 'part', description: `${MARK} hw belt`, quantity: HW_JOB.qty, unit_cost: HW_JOB.partCost, markup_percent: markup },
  ] })
  record(F, 'its labor and part lines save', lines.status === 200, `-> ${lines.status}`)
  const sc = hdServiceCallFrom(profile)
  const fee = sc.bill && sc.fee != null ? sc.fee : null
  const put = await api('PUT', `/api/hd/work-orders/${woId}/extras`, { travel_hours: HW_JOB.travelHours, mileage_miles: HW_JOB.miles, service_call_fee: fee })
  const stored = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=*`))[0] ?? {}
  record(F, 'drive time and mileage save on the work order', put.status === 200 && Number(stored.travel_hours) === HW_JOB.travelHours && Number(stored.mileage_miles) === HW_JOB.miles,
    `-> ${put.status}, stored ${stored.travel_hours} h / ${stored.mileage_miles} mi ${String(put.json.error ?? '')}`)
  const hrs = await api('PATCH', `/api/hd/work-orders/${woId}`, { unit_hours: String(HW_JOB.hours) })
  record(F, 'unit hours save on the work order', hrs.status === 200, `-> ${hrs.status} ${String(hrs.json.error ?? '')}`)
  const odo = await api('PATCH', `/api/hd/work-orders/${woId}`, { vehicle_odometer: '123,000' })
  record(F, 'the odometer saves on the work order', odo.status === 200, `-> ${odo.status} ${String(odo.json.error ?? '')}`)

  // The work order's own money: what its totals block prints (the converter's preview).
  const panel = await api('GET', `/api/hd/work-orders/${woId}/extras`)
  const woMoney = (panel.json.invoice ?? {}) as Record<string, unknown>

  // A NO-OP SAVE MOVES NOTHING (workOrderExtrasUnchanged). The panel's own state sent
  // back unchanged, as Save Lines / Create Invoice flush it: every money column on the
  // work order and the invoice total it previews must be exactly as before.
  const NOOP_COLS = ['travel_hours', 'travel_rate', 'travel_amount', 'mileage_miles', 'mileage_rate', 'mileage_amount',
    'shop_supplies_percent_applied', 'shop_supplies_cap_applied', 'shop_supplies_fee', 'service_call_fee', 'service_call_tax',
    'tax_amount', 'tax_breakdown', 'total_amount', 'discount', 'labor_rate', 'tax_percent']
  const moneyOf = (row: Record<string, unknown>) => JSON.stringify(NOOP_COLS.map(k => [k, row[k] ?? null]))
  const st = (panel.json.state ?? {}) as Record<string, unknown>
  const noopBody = { travel_hours: st.travelHours, mileage_miles: st.mileageMiles, service_call_fee: st.serviceCallFee ?? null }
  const noop = await api('PUT', `/api/hd/work-orders/${woId}/extras`, noopBody)
  const afterNoop = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=*`))[0] ?? {}
  const panel2 = await api('GET', `/api/hd/work-orders/${woId}/extras`)
  const total2 = (panel2.json.invoice as Record<string, unknown> | undefined)?.total
  record(F, 'a no-op save of drive time, mileage and fees leaves the work order and its total unchanged',
    noop.status === 200 && moneyOf(afterNoop) === moneyOf(stored) && Number(total2) === Number(woMoney.total) && woMoney.total != null,
    `-> ${noop.status} ${String(noop.json.error ?? '')}, total ${usd(woMoney.total)} -> ${usd(total2)}` +
    (moneyOf(afterNoop) === moneyOf(stored) ? '' : `, moved: ${NOOP_COLS.filter(k => JSON.stringify(afterNoop[k] ?? null) !== JSON.stringify(stored[k] ?? null)).join(', ')}`))

  // The same on a work order that recorded NO drive time or mileage rate - the shape of
  // every work order opened before Nov 3 (rates are recorded at creation since). Made by
  // the product (the QuickWrench push above), its rates then cleared to that shape. A
  // save that changes nothing must not record today's rate onto it. (Decisive only while
  // the shop bills drive time or mileage - the detail says which.)
  const ex = hdExtrasSettingsFrom(profile)
  if (qwWoId) {
    await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${qwWoId}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ travel_rate: null, mileage_rate: null }) })
    const bare = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${qwWoId}&select=*`))[0] ?? {}
    const bp = await api('GET', `/api/hd/work-orders/${qwWoId}/extras`)
    const bs = (bp.json.state ?? {}) as Record<string, unknown>
    const bn = await api('PUT', `/api/hd/work-orders/${qwWoId}/extras`, { travel_hours: bs.travelHours, mileage_miles: bs.mileageMiles, service_call_fee: bs.serviceCallFee ?? null })
    const bareAfter = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${qwWoId}&select=*`))[0] ?? {}
    const bp2 = await api('GET', `/api/hd/work-orders/${qwWoId}/extras`)
    const bt1 = (bp.json.invoice as Record<string, unknown> | undefined)?.total
    const bt2 = (bp2.json.invoice as Record<string, unknown> | undefined)?.total
    record(F, 'a no-op save on a work order with no recorded rate records none and moves nothing',
      bare.travel_rate == null && bare.mileage_rate == null && bn.status === 200 &&
      bareAfter.travel_rate == null && bareAfter.mileage_rate == null && moneyOf(bareAfter) === moneyOf(bare) &&
      bt1 != null && Number(bt2) === Number(bt1),
      `-> ${bn.status} ${String(bn.json.error ?? '')}, rates ${bareAfter.travel_rate ?? 'none'}/${bareAfter.mileage_rate ?? 'none'}, ` +
      `total ${usd(bt1)} -> ${usd(bt2)} (shop bills travel ${ex.billTravel}, mileage ${ex.billMileage})`)
  } else {
    record(F, 'a no-op save on a work order with no recorded rate records none and moves nothing', false, 'the QuickWrench-push work order was not created')
  }
  const wp = await page(`${surface}/work-orders/${woId}`)
  record(F, `the work order screen renders the fees panel, the readings and the parts lookup (${surface})`,
    !!wp && wp.text.includes('DRIVE TIME, MILEAGE & FEES') && wp.text.includes('Unit Hours') && wp.text.includes('Odometer') && wp.html.includes('data-testid="wo-find-part"'),
    wp ? missingControls(wp.text, ['DRIVE TIME, MILEAGE & FEES', 'Unit Hours', 'Odometer']).join(', ') : 'did not load')
  // A3: a reading on the job and a unit's last known reading must never look alike.
  record(F, `the readings card says each reading is RECORDED ON THIS JOB (${surface})`,
    !!wp && wp.text.includes('RECORDED ON THIS JOB: 20,351 h') && wp.text.includes('RECORDED ON THIS JOB: 123,000 mi'),
    wp ? `hours ${wp.text.includes('RECORDED ON THIS JOB: 20,351 h')}, odometer ${wp.text.includes('RECORDED ON THIS JOB: 123,000 mi')}` : 'did not load')
  // A shop with no logo renders no <img> at all, so its name already prints once; with a
  // logo, the img must carry no alt text (the name printed beside it is the name).
  const hasLogo = !!wp && /<img[^>]*class="h-12/.test(wp.html)
  record(F, 'the work order header prints the shop name once (logo alt is empty)',
    !!wp && !/<img[^>]*alt="[^"]+"[^>]*class="h-12/.test(wp.html),
    wp ? (hasLogo ? 'logo present' : 'no logo on this account') : 'did not load')

  const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  const inv = await api('POST', '/api/hd/invoices', built.json.invoice_payload)
  await adoptSmokeCustomer(inv.json.customer_id)
  const wInvId = String((inv.json.invoice as Record<string, unknown> | undefined)?.id ?? '')
  if (wInvId) created.hdInvoices.add(wInvId)
  if (!record(F, 'the work order converts to an invoice', (inv.status === 201 || inv.status === 200) && !!wInvId, `-> ${built.status}/${inv.status} ${String(inv.json.error ?? built.json.error ?? '')}`)) return

  // THE INVOICE READS ITS WORK ORDER'S QUICKWRENCH SNAPSHOTS (shop only). Saved through
  // the product's own route onto this work order; the row goes with the work order in
  // cleanup (196: ON DELETE CASCADE). The shop's invoice page must render it; the PDF the
  // customer is sent must not carry it.
  const SNAP_MODEL = `${MARK} snap model`
  const snap = await api('POST', '/api/hd/diagnostic-snapshots', {
    tool: 'reefer', work_order_id: woId, manufacturer: 'Thermo King', model: SNAP_MODEL,
    analysis: `ALARM MEANING:\n${MARK} snapshot analysis\n\nCOMMON FIX:\n${MARK} replace the sensor.\n\nSAFETY WARNINGS:\n${MARK} safety: turn off the unit and apply lockout.`,
  })
  const invPage = await page(`${surface}/invoices/${wInvId}`)
  const invPdf = await page(`/api/hd/invoices/${wInvId}/pdf`)
  record(F, `the invoice shows its work order's saved QuickWrench result, shop only (${surface})`,
    (snap.status === 200 || snap.status === 201) && !!invPage && invPage.html.includes('data-testid="diagnostic-reference"') && invPage.html.includes(SNAP_MODEL)
      && !!invPdf && !invPdf.html.includes(SNAP_MODEL) && !invPdf.html.includes(`${MARK} snapshot analysis`),
    `save -> ${snap.status} ${String(snap.json.error ?? '')}; page ${invPage ? (invPage.html.includes(SNAP_MODEL) ? 'shows it' : 'does NOT show it') : 'did not load'}; ` +
    `PDF ${invPdf ? (invPdf.html.includes(SNAP_MODEL) ? 'CARRIES IT' : 'clean') : 'did not load'}`)

  // THE SAFETY BANNER (shop only): the saved result's safety section heads the work
  // order screen, classified UNIT MUST BE OFF; never on the invoice page or the PDF.
  const SAFETY_TEXT = `${MARK} safety: turn off the unit`
  const woWithSnap = await page(`${surface}/work-orders/${woId}`)
  const banner = woWithSnap?.html.match(/data-testid="wo-safety-banner"[\s\S]*?<\/section>/)?.[0] ?? ''
  record(F, `the work order shows the saved result's safety warning in its shop-only banner (${surface})`,
    !!banner && banner.includes(SAFETY_TEXT) && /UNIT MUST BE OFF/.test(banner)
      && !!woWithSnap && /class="print:hidden[^"]*"[^>]*data-testid="wo-safety-banner"/.test(woWithSnap.html)
      && !!invPage && !invPage.html.includes('wo-safety-banner') && !!invPdf && !invPdf.html.includes(SAFETY_TEXT),
    woWithSnap
      ? (banner
          ? `banner ${banner.includes(SAFETY_TEXT) ? 'has' : 'LACKS'} the warning; invoice ${invPage?.html.includes('wo-safety-banner') ? 'HAS A BANNER' : 'clean'}; PDF ${invPdf?.html.includes(SAFETY_TEXT) ? 'CARRIES IT' : 'clean'}`
          : 'no banner rendered')
      : 'work order did not load')

  const wInv = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${wInvId}&select=*`))[0] ?? {}
  record(F, 'drive time and mileage reach the invoice', Number(wInv.travel_hours) === HW_JOB.travelHours && Number(wInv.mileage_miles) === HW_JOB.miles &&
    r2(Number(wInv.travel_amount)) === r2(Number(q.travel_amount)) && r2(Number(wInv.mileage_amount)) === r2(Number(q.mileage_amount)),
    `${wInv.travel_hours} h ${usd(wInv.travel_amount)}, ${wInv.mileage_miles} mi ${usd(wInv.mileage_amount)}`)

  record(F, "the work order's readings reach its invoice", Number(wInv.unit_hours) === HW_JOB.hours && Number(wInv.vehicle_odometer) === HW_JOB.odometer,
    `hours ${wInv.unit_hours ?? 'none'}, odometer ${wInv.vehicle_odometer ?? 'none'}`)

  // A4: the invoice editor carries both readings, and its save parses them.
  const ie = await page(`${surface}/invoices/${wInvId}/edit`)
  record(F, `the invoice editor has the hours and odometer fields, filled with the invoice's own (${surface})`,
    !!ie && /data-testid="inv-edit-unit-hours"/.test(ie.html) && /value="20351"/.test(ie.html) && /data-testid="inv-edit-odometer"/.test(ie.html) && /value="123000"/.test(ie.html),
    ie ? `hours field ${/inv-edit-unit-hours/.test(ie.html)}, odometer field ${/inv-edit-odometer/.test(ie.html)}` : 'did not load')
  const ed = await api('PUT', `/api/hd/invoices/${wInvId}`, { vehicle_odometer: '123,456', unit_hours: '20352.5' })
  const edRow = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${wInvId}&select=unit_hours,vehicle_odometer`))[0] ?? {}
  record(F, 'an invoice edit saves typed readings parsed ("123,456" is 123456 miles)',
    ed.status === 200 && Number(edRow.vehicle_odometer) === 123456 && Number(edRow.unit_hours) === 20352.5,
    `-> ${ed.status} ${String(ed.json.error ?? '')}, stored ${edRow.unit_hours} h / ${edRow.vehicle_odometer} mi`)
  const bad = await api('PUT', `/api/hd/invoices/${wInvId}`, { vehicle_odometer: 'about 120k' })
  record(F, 'and refuses one it cannot read, rather than storing it raw or blank', bad.status === 400, `-> ${bad.status}`)

  // ── the four documents ──
  const docs: Array<[string, Record<string, unknown>]> = [['Quote', q], ['Invoice (quote)', qInv], ['Work order', woMoney], ['Invoice (WO)', wInv]]
  hwTable(`${F}: ${q.quote_number} -> ${qInv.invoice_number}  |  ${stored.work_order_number} -> ${wInv.invoice_number}`, docs)
  const m = docs.map(([, d]) => JSON.stringify(hwMoney(d)))
  record(F, 'all four documents agree on every money line', m.every(x => x === m[0]),
    docs.map(([n, d]) => `${n} ${usd(d.total ?? d.total_amount)}`).join(', '))
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Od - the LD odometer: saved on the quote, carried, printed (migration 184)
// ═══════════════════════════════════════════════════════════════════════════
//
// LD documents record the vehicle's odometer at THAT service in one column,
// mileage_at_service (invoices since 098; quotes and work orders since 184). Driven as
// the shop: a quote saved with "123,000 mi" stores 123000; it carries quote -> work
// order -> invoice and quote -> invoice; each customer copy prints "Odometer: 123,000
// mi"; 0 is a reading and prints; no reading prints nothing; an unreadable value is a
// 400. Without 184 a reading must be REFUSED naming 184 (never dropped), and the rest
// of the flow is a FAILURE that says the migration is not applied - never a skip.
// Every row it makes is registered in `created` and deleted by cleanup().
async function flowOd(): Promise<void> {
  const F = 'Od LD odometer'
  const partsSell = r2(PART_BASE * (1 + shop.markup / 100))
  const labor     = r2(LABOR_HRS * shop.labor_rate)
  const quoteBody = (tag: string, extra: Record<string, unknown> = {}) => ({
    notes: `${MARK} Od - ${tag}`,
    parts_markup_percent: shop.markup, labor_hours: LABOR_HRS, labor_rate: shop.labor_rate,
    tax_percent: shop.taxParts, parts_subtotal: PART_BASE, labor_subtotal: labor,
    line_items: [
      { type: 'parts', description: `${MARK} part`, part_number: 'SMOKE-OD', quantity: 1, unit_price: partsSell, total: partsSell },
      { type: 'labor', description: 'Labor', quantity: LABOR_HRS, unit_price: shop.labor_rate, total: labor },
    ],
    grand_total: r2(partsSell + labor),
    ...extra,
  })
  const createQuote = async (tag: string, extra: Record<string, unknown> = {}) => {
    const c = await api('POST', '/api/quotes', quoteBody(tag, extra))
    const id = (c.json.quote as { id?: string } | undefined)?.id
    if (id) created.quotes.add(id)
    return { status: c.status, id, error: String(c.json.error ?? '') }
  }
  const customerText = async (path: string): Promise<string | null> => {
    const res = await fetch(`${BASE}${path}`) // NO COOKIE: the customer's view
    return res.ok ? visibleText(await res.text()) : null
  }
  const quoteCopy = async (qId: string): Promise<string | null> => {
    const sent = await api('POST', `/api/quotes/${qId}/send`, { method: 'link' })
    const token = String(sent.json.quote_url ?? '').split('/quote/')[1]
    return token ? customerText(`/quote/${token}`) : null
  }

  // Is 184 on this database? Read, not assumed: the column either selects or it does not.
  let applied = true
  try { await rest('quotes?select=mileage_at_service&limit=1') } catch { applied = false }
  console.log(`  note  quotes.mileage_at_service is ${applied ? 'PRESENT - migration 184 IS applied' : 'ABSENT - migration 184 is not applied'}.`)

  // ── True on any database ──
  const bad = await createQuote('unreadable', { mileage_at_service: 'about 120k' })
  record(F, 'an unreadable odometer is refused with 400, nothing saved', bad.status === 400 && !bad.id, `-> ${bad.status} ${bad.error}`)

  const none = await createQuote('no reading')
  if (record(F, 'a quote with no reading saves', none.status === 201 && !!none.id, `-> ${none.status} ${none.error}`)) {
    const text = await quoteCopy(none.id!)
    record(F, 'and its customer copy prints no odometer at all', text != null && !text.includes('Odometer'),
      text == null ? 'customer copy did not load' : text.includes('Odometer') ? 'prints an Odometer line' : 'none')
  }

  if (!applied) {
    const refused = await createQuote('refused', { mileage_at_service: '123,000 mi' })
    record(F, 'a reading on a database without 184 is refused, naming 184', refused.status === 409 && !refused.id && refused.error.includes('184'),
      `-> ${refused.status} ${refused.error}`)
    record(F, 'the odometer saves on a quote, carries to a work order and an invoice, and prints', false,
      'migration 184 not applied - quotes/work_orders.mileage_at_service do not exist, so the reading cannot be saved or carried')
    return
  }

  // ── 184 applied: the whole chain ──
  const q1 = await createQuote('carry', { mileage_at_service: '123,000 mi' })
  if (!record(F, 'a quote saves with "123,000 mi"', q1.status === 201 && !!q1.id, `-> ${q1.status} ${q1.error}`)) return
  const q1Row = (await rest(`quotes?select=mileage_at_service&id=eq.${q1.id}`))[0]
  record(F, 'the quote stores 123000', q1Row?.mileage_at_service === 123000, String(q1Row?.mileage_at_service))
  const q1Text = await quoteCopy(q1.id!)
  record(F, 'the customer quote prints "Odometer: 123,000 mi"', !!q1Text?.includes('Odometer: 123,000 mi'),
    q1Text == null ? 'customer copy did not load' : 'not in the rendered page')

  const toWo = await api('POST', `/api/quotes/${q1.id}/to-work-order`)
  const woId = toWo.json.work_order_id as string | undefined
  if (woId) created.workOrders.add(woId)
  if (!record(F, 'the quote becomes a work order', toWo.status === 201 && !!woId, `-> ${toWo.status} ${String(toWo.json.error ?? '')}`)) return
  const wo = (await rest(`work_orders?select=mileage_at_service&id=eq.${woId}`))[0]
  record(F, 'the work order carries 123000', wo?.mileage_at_service === 123000, String(wo?.mileage_at_service))
  // The LD work order's customer view is reached by its token, which only a segment send
  // issues (and that texts the customer). This run's own row gets a token directly.
  const woToken = `zzod${crypto.randomUUID().replace(/-/g, '')}`
  await fetch(`${SUPA}/rest/v1/work_orders?id=eq.${woId}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ public_token: woToken }) })
  const woText = await customerText(`/work-order/${woToken}`)
  record(F, 'the customer work order prints "Odometer: 123,000 mi"', !!woText?.includes('Odometer: 123,000 mi'),
    woText == null ? 'customer copy did not load' : 'not in the rendered page')

  await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  await sleep(1200)
  const conv = await api('POST', `/api/work-orders/${woId}/convert`)
  const invId = (conv.json.invoice as { id?: string } | undefined)?.id
  if (invId) created.invoices.add(invId)
  if (!record(F, 'the work order converts to an invoice', conv.status === 201 && !!invId, `-> ${conv.status} ${String(conv.json.error ?? '')}`)) return
  const inv = (await rest(`invoices?select=mileage_at_service&id=eq.${invId}`))[0]
  record(F, 'the invoice carries 123000', inv?.mileage_at_service === 123000, String(inv?.mileage_at_service))
  const fin = await api('POST', `/api/invoices/${invId}/finalize`)
  await sleep(1200)
  const invTok = (await rest(`invoices?select=public_token&id=eq.${invId}`))[0]?.public_token as string | null
  const invText = invTok ? await customerText(`/invoice/${invTok}`) : null
  record(F, 'the customer invoice prints "Odometer: 123,000 mi"', !!invText?.includes('Odometer: 123,000 mi'),
    !invTok ? `finalize -> ${fin.status}, no public token` : invText == null ? 'customer copy did not load' : 'not in the rendered page')

  // Quote -> invoice directly, with a reading of 0: a real reading, and it prints.
  const q2 = await createQuote('zero', { mileage_at_service: '0' })
  if (!record(F, 'a quote saves with a reading of 0', q2.status === 201 && !!q2.id, `-> ${q2.status} ${q2.error}`)) return
  const q2Text = await quoteCopy(q2.id!)
  record(F, 'a reading of 0 prints "Odometer: 0 mi"', !!q2Text?.includes('Odometer: 0 mi'),
    q2Text == null ? 'customer copy did not load' : 'not in the rendered page')
  await api('POST', `/api/quotes/${q2.id}/respond`, { action: 'approve' })
  const qConv = await api('POST', `/api/quotes/${q2.id}/convert`)
  const inv2Id = (qConv.json.invoice as { id?: string } | undefined)?.id
  if (inv2Id) created.invoices.add(inv2Id)
  if (!record(F, 'the approved quote converts straight to an invoice', qConv.status === 201 && !!inv2Id, `-> ${qConv.status} ${String(qConv.json.error ?? '')}`)) return
  const inv2 = (await rest(`invoices?select=mileage_at_service&id=eq.${inv2Id}`))[0]
  record(F, 'quote -> invoice carries the 0', inv2?.mileage_at_service === 0, String(inv2?.mileage_at_service))

  // The invoice editor writes the same column.
  const ed = await api('PATCH', `/api/invoices/${inv2Id}/progress`, { mileage_at_service: '45,210' })
  const inv2b = (await rest(`invoices?select=mileage_at_service&id=eq.${inv2Id}`))[0]
  record(F, 'the invoice editor saves the odometer to mileage_at_service', ed.status === 200 && inv2b?.mileage_at_service === 45210,
    `-> ${ed.status} ${String(ed.json.error ?? '')}, stored ${inv2b?.mileage_at_service}`)
}

async function flowHw(): Promise<void> {
  const F = 'Hw HD doors'

  // ── the panel's rules, pure (no browser drives this suite) ──
  const typed = { hours: '1', miles: '50', fee: '45' }, savedBox = { hours: '', miles: '', fee: '45' }
  const after = feeInputsAfterReload(typed, savedBox, { hours: '', miles: '', fee: '45' }, true)
  record(F, 'Save Lines: the reload keeps typed drive time and mileage', after.hours === '1' && after.miles === '50' && after.kept, JSON.stringify(after))
  const fresh = feeInputsAfterReload(savedBox, savedBox, { hours: '2', miles: '10', fee: '45' }, true)
  record(F, 'and shows the server value in a box nobody typed in', fresh.hours === '2' && fresh.miles === '10' && !fresh.kept, JSON.stringify(fresh))
  record(F, 'no "Invoice total" prints while the lines are unsaved',
    extrasTotalsState({ linesDirty: true, feesDirty: false, pricedFor: 'x', showing: 'x' }) === 'lines-unsaved' &&
    extrasTotalsState({ linesDirty: false, feesDirty: true, pricedFor: 'old', showing: 'new' }) === 'updating' &&
    extrasTotalsState({ linesDirty: false, feesDirty: true, pricedFor: 'new', showing: 'new' }) === 'priced', '')
  const order: string[] = []
  // Registered out of order, one card clean: every dirty card saves, in the order that
  // cannot lose data, and the clean one is not saved.
  const pend = (card: PendingCard, dirty: boolean) =>
    registerPending('zz-hw', card, { dirty: () => dirty, flush: async () => { order.push(card); return null } })
  const unreg = [pend('odometer', true), pend('discount', true), pend('extras', true), pend('hours', true), pend('lines', true)]
  const flushed = await flushPending('zz-hw')
  record(F, 'Create Invoice saves every unsaved card first: lines, fees, discount, hours, odometer',
    flushed === null && order.join(',') === 'lines,extras,discount,hours,odometer', order.join(','))
  unreg.forEach(u => u())
  const clean: string[] = []
  const u1 = [
    registerPending('zz-hw1', 'hours', { dirty: () => false, flush: async () => { clean.push('hours'); return null } }),
    registerPending('zz-hw1', 'discount', { dirty: () => true, flush: async () => { clean.push('discount'); return null } }),
  ]
  record(F, 'and saves nothing that is already saved', (await flushPending('zz-hw1')) === null && clean.join(',') === 'discount', clean.join(','))
  u1.forEach(u => u())
  const stop: string[] = []
  const u2 = [
    registerPending('zz-hw2', 'lines', { dirty: () => true, flush: async () => { stop.push('lines'); return 'boom' } }),
    registerPending('zz-hw2', 'extras', { dirty: () => true, flush: async () => { stop.push('extras'); return null } }),
  ]
  record(F, 'and converts nothing when a save fails', (await flushPending('zz-hw2')) === 'boom' && stop.join(',') === 'lines', stop.join(','))
  u2.forEach(u => u())

  // ── one diagnostic charge per quote (C, Nov 6) ──
  const qwLine = { type: 'labor', description: 'Diagnostic Fee' }
  const guidedLine = { type: 'labor', description: 'Diagnostic fee - Code 25 alternator check' }
  const repair = { type: 'labor', description: 'HD Diagnostic & Repair - Thermo King S-600 Code 25' }
  record(F, 'a "Diagnostic Fee" labor line is a diagnostic charge; "Diagnostic & Repair" is not',
    isDiagnosticChargeLine(qwLine) && isDiagnosticChargeLine(guidedLine) && !isDiagnosticChargeLine(repair) && !isDiagnosticChargeLine({ type: 'parts', description: 'Diagnostic fee' }), '')
  record(F, 'a quote with the $145 fee ticked AND a diagnostic labor line will not save',
    doubleDiagnosticProblem({ includeFee: true, fee: 145, lines: [repair, qwLine], bothConfirmed: false }) !== null, '')
  record(F, 'and saves once the tech deliberately ticks "Bill both", or either charge goes',
    doubleDiagnosticProblem({ includeFee: true, fee: 145, lines: [repair, qwLine], bothConfirmed: true }) === null &&
    doubleDiagnosticProblem({ includeFee: false, fee: 145, lines: [repair, qwLine], bothConfirmed: false }) === null &&
    doubleDiagnosticProblem({ includeFee: true, fee: 145, lines: [repair], bothConfirmed: false }) === null, '')

  // ── the parts lookup on a document's unit ──
  const belt = await api('GET', '/api/parts/search?manufacturer=Thermo%20King&model=s-600&q=belt')
  const res = (belt.json.results ?? []) as Array<Record<string, unknown>>
  // "S-600" and "Precedent S-600" are one unit (Brock, Nov 16), so the check uses the counter's
  // own rule. Corrected Nov 23: it compared names literally and called the chart's "Precedent
  // S-600" rows off the unit - wrong about the app, not loosened. S-600M, S-610 still fail it.
  const offUnit = res.filter(r => !((r.fitment as Array<Record<string, unknown>>) ?? []).some(f => unitModelMatches(f.unit_model as string | null, 's-600')))
  record(F, '"belt" on an S-600 document returns only parts that fit an S-600', belt.status === 200 && res.length > 0 && offUnit.length === 0,
    `${res.length} parts, ${offUnit.length} off the unit: ${offUnit.slice(0, 3).map(r => r.part_number).join(', ')}`)
  record(F, 'and 78-1876 (Belt Generator to Alternator - Precedent S-600) is among them', res.some(r => r.part_number === '78-1876'), '')
  record(F, 'every result carries its trust tier', res.length > 0 && res.every(r => r.trust && typeof (r.trust as Record<string, unknown>).verified === 'boolean'),
    [...new Set(res.map(r => String((r.trust as Record<string, unknown> | null)?.tier ?? 'none')))].join(', '))
  const exact = await api('GET', '/api/parts/search?manufacturer=Thermo%20King&model=SB-III&q=78-1876')
  const ex = ((exact.json.results ?? []) as Array<Record<string, unknown>>).find(r => r.part_number === '78-1876')
  record(F, 'an exact part number is never filtered by the unit, and says it does not fit', !!ex && ex.matched_by === 'number' && ex.fits_unit === false,
    ex ? `matched_by ${ex.matched_by}, fits_unit ${ex.fits_unit}` : 'not returned')
  const head = await api('GET', `/api/parts/search?manufacturer=Thermo%20King&model=s-600&heading=${encodeURIComponent('Belts & Drives')}`)
  const hr = (head.json.results ?? []) as Array<Record<string, unknown>>
  record(F, "browsing the unit by a counter heading returns only that heading", head.status === 200 && hr.length > 0 && hr.every(r => r.category === 'Belts & Drives'),
    `${hr.length} parts`)

  // ── the HD quote form in both themes: the paper scope reaches the shared inputs ──
  const qf = await page('/hd/quotes/new')
  // A Vercel deployment appends ?dpl=<deployment id> to every stylesheet link, so a link
  // ending exactly in .css" matched only on a local server and found 0 on every Preview.
  // Wrong about the deployed app, not loosened: the check still needs both rules below.
  const css = qf ? [...qf.html.matchAll(/href="([^"]+\.css(?:\?[^"]*)?)"/g)].map(x => x[1].replace(/&amp;/g, '&')) : []
  let cssText = ''
  for (const c of css) cssText += await (await fetch(c.startsWith('http') ? c : `${BASE}${c}`)).text()
  record(F, 'the HD quote form is a paper surface and the stylesheet scopes its inputs',
    !!qf && qf.html.includes('class="paper-surface"') && cssText.includes('.paper-surface .nwi-input') && cssText.includes('.paper-surface input:-webkit-autofill'),
    qf ? `${css.length} stylesheet(s)` : 'did not load')
  record(F, 'the quote form has Unit Hours and Odometer fields', !!qf && qf.text.includes('Unit Hours') && qf.text.includes('Odometer (miles)'), '')

  // ── both doors, the owner on /hd ──
  const ownerProfile = (await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=*`))[0] ?? {}
  await hwDoors(F, ownerProfile, '/hd')

  // ── both doors again, a Reefer Standalone account on /reefer ──
  const FR = 'Hw reefer doors'
  const email = `smoke-reefer-${Date.now()}@example.com`
  const mk = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email, password: `Smk-${Date.now()}-x9!`, email_confirm: true,
      user_metadata: { full_name: `${MARK} reefer doors`, business_name: `${MARK} Reefer Doors` } }),
  })
  const u = await mk.json().catch(() => ({})) as { id?: string }
  if (!record(FR, 'a throwaway reefer account is created', mk.ok && !!u.id, `-> ${mk.status}`)) return
  created.reeferUsers.add(u.id!)
  const sub = await fetch(`${SUPA}/rest/v1/subscriptions`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ user_id: u.id, tier: 'reefer_standalone', status: 'active', is_comped: false,
      vertical: 'heavy_duty', modules: [...REEFER_STANDALONE_MODULES], cancel_at_period_end: false }),
  })
  // The same billing settings as the owner's, so the same job must price the same.
  const copy: Record<string, unknown> = {}
  for (const k of Object.keys(ownerProfile)) if (/^hd_(labor_rate|parts_markup_percent|bill_|travel_rate|mileage_rate|shop_supplies|service_call)|^tax_|^default_tax_percent$/.test(k)) copy[k] = ownerProfile[k]
  const prof = await fetch(`${SUPA}/rest/v1/profiles?id=eq.${u.id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify(copy) })
  if (!record(FR, 'it gets a reefer_standalone subscription and the same HD billing settings', sub.ok && prof.ok, `-> ${sub.status}/${prof.status} (${Object.keys(copy).length} settings)`)) return
  const ownerCookie = cookie
  try {
    cookie = (await openSession(u.id!)).cookie
    const rq = await page('/reefer/quotes/new')
    record(FR, '/reefer/quotes/new is the same paper form with the readings fields',
      !!rq && rq.html.includes('class="paper-surface"') && rq.text.includes('Unit Hours') && rq.text.includes('Odometer (miles)'), rq ? '' : 'did not load')
    const rb = rq ? readingBox(rq.html, 'quote-unit-hours') : { state: null, value: null }
    record(FR, 'and its Unit Hours is the shared box, empty, NOT RECORDED', !!rq && rb.state === 'none' && rb.value === '',
      rq ? `state ${rb.state}, value "${rb.value}"` : 'did not load')
    const reeferProfile = (await rest<Record<string, unknown>>(`profiles?id=eq.${u.id}&select=*`))[0] ?? {}
    await hwDoors(FR, reeferProfile, '/reefer')
  } finally {
    cookie = ownerCookie
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW A - work order, single-job pricing
// ═══════════════════════════════════════════════════════════════════════════
const PART_BASE = 200
const LABOR_HRS = 2

async function flowA(): Promise<string | null> {
  const F = 'A single-job WO'
  const partsSell = r2(PART_BASE * (1 + shop.markup / 100))
  const labor     = r2(LABOR_HRS * shop.labor_rate)

  const c = await api('POST', '/api/work-orders', {
    job_description: `${MARK} A - single job pricing`,
    pricing_mode: 'single',
    parts_markup_percent: shop.markup,
    labor_hours: LABOR_HRS,
    labor_rate: shop.labor_rate,
    tax_percent: shop.taxParts,
    parts_subtotal: PART_BASE,
    labor_subtotal: labor,
    line_items: [
      { type: 'parts', description: `${MARK} part`, part_number: 'SMOKE-1', quantity: 1, unit_price: partsSell, total: partsSell },
      { type: 'labor', description: 'Labor', quantity: LABOR_HRS, unit_price: shop.labor_rate, total: labor },
    ],
  })
  const woId = (c.json.work_order as { id?: string } | undefined)?.id
  if (!record(F, 'create', c.status === 201 && !!woId, c.status === 201 ? '' : `POST -> ${c.status} ${JSON.stringify(c.json).slice(0, 110)}`)) return null
  created.workOrders.add(woId!)

  // Save a change, then reload from the database: did it persist?
  const edited = `${MARK} A - edited ${Date.now()}`
  const p = await api('PATCH', `/api/work-orders/${woId}`, { job_description: edited })
  record(F, 'save', p.status === 200, p.status === 200 ? '' : `PATCH -> ${p.status}`)

  await sleep(1200)
  const back = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  const lines = Array.isArray(back?.line_items) ? back.line_items as Array<Record<string, unknown>> : []
  const partLine  = lines.find(l => l.type === 'parts')
  const laborLine = lines.find(l => l.type === 'labor')
  record(F, 'reload: description persisted', back?.job_description === edited,
    back?.job_description === edited ? '' : `stored ${JSON.stringify(back?.job_description)}`)
  record(F, 'reload: part persisted', Number(partLine?.total) === partsSell,
    Number(partLine?.total) === partsSell ? `${usd(partsSell)}` : `expected ${usd(partsSell)}, stored ${usd(partLine?.total)}`)
  record(F, 'reload: labor persisted', Number(laborLine?.total) === labor,
    Number(laborLine?.total) === labor ? `${usd(labor)}` : `expected ${usd(labor)}, stored ${usd(laborLine?.total)}`)

  // The server-side sync must have priced the extras on this shop's own settings.
  const fee = expectedSupplies(partsSell)
  record(F, 'supplies computed server-side', Number(back?.shop_supplies_fee ?? 0) === fee,
    `expected ${usd(fee)}, stored ${usd(back?.shop_supplies_fee)}`)

  const open = await page(`/work-orders/${woId}`)
  if (!record(F, 'page loads', !!open, open ? '' : 'did not load or bounced to login')) return woId!
  // The line editor offers labour and part lines separately since the multi-line pass
  // (Oct 22): "Add Labor Line" and "Add Part Line" replaced the single "Add Line Item".
  const missOpen = missingControls(open!.text, ['Add Labor Line', 'Add Part Line', 'Save Changes'])
  record(F, 'controls while open', missOpen.length === 0,
    missOpen.length ? `missing: ${missOpen.join(', ')}` : 'Add Labor Line, Add Part Line, Save Changes')
  // Create Invoice is gated on status === 'complete' (WorkOrderForm line 528). Absent
  // here is CORRECT - billing a job still on the lift is the misclick that guard exists
  // to stop - so the gate is tested from both sides rather than assumed.
  record(F, 'Create Invoice correctly absent while open', !open!.text.includes('Create Invoice'),
    open!.text.includes('Create Invoice') ? 'offered on an OPEN work order' : 'absent, as the status gate intends')

  const st = await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  record(F, 'mark complete', st.status === 200, st.status === 200 ? '' : `-> ${st.status}`)
  await sleep(1200)
  const done = await page(`/work-orders/${woId}`)
  if (!record(F, 'page loads when complete', !!done, done ? '' : 'did not load')) return woId!
  record(F, 'Create Invoice appears once complete', done!.text.includes('Create Invoice'),
    done!.text.includes('Create Invoice') ? '' : 'still missing after status=complete')

  return woId!
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW B - work order, segment pricing
// ═══════════════════════════════════════════════════════════════════════════
async function flowB(): Promise<string | null> {
  const F = 'B segment WO'
  const c = await api('POST', '/api/work-orders', {
    job_description: `${MARK} B - segment pricing`,
    pricing_mode: 'segments',
    parts_markup_percent: shop.markup,
    labor_rate: shop.labor_rate,
    tax_percent: shop.taxParts,
  })
  const woId = (c.json.work_order as { id?: string } | undefined)?.id
  if (!record(F, 'create', c.status === 201 && !!woId, c.status === 201 ? '' : `POST -> ${c.status} ${JSON.stringify(c.json).slice(0, 110)}`)) return null
  created.workOrders.add(woId!)

  const seg = async (sequence: number, complaint: string, partTotal: number, laborHours: number) => {
    const laborTotal = r2(laborHours * shop.labor_rate)
    return api('POST', `/api/work-orders/${woId}/segments`, {
      sequence, complaint,
      line_items: [
        { type: 'part',  description: `${MARK} seg ${sequence} part`, part_number: `SMOKE-S${sequence}`, quantity: 1, unit_cost: r2(partTotal / (1 + shop.markup / 100)), unit_price: partTotal, markup_percent: shop.markup, total: partTotal, sort_order: 0 },
        { type: 'labor', description: 'Labor', quantity: laborHours, unit_cost: null, unit_price: shop.labor_rate, markup_percent: null, total: laborTotal, sort_order: 1 },
      ],
      labor_hours: laborHours, labor_rate: shop.labor_rate,
      parts_subtotal: partTotal, labor_subtotal: laborTotal,
      tax_percent: shop.taxParts,
    })
  }

  const s1 = await seg(1, `${MARK} complaint one`, 100, 1)
  const s2 = await seg(2, `${MARK} complaint two`, 50, 1)
  const s1Id = (s1.json.segment as { id?: string } | undefined)?.id
  const s2Id = (s2.json.segment as { id?: string } | undefined)?.id
  if (!record(F, 'add two segments', !!s1Id && !!s2Id,
    (!!s1Id && !!s2Id) ? '' : `POST segments -> ${s1.status}/${s2.status} ${JSON.stringify(s1.json).slice(0, 110)}`)) return woId!

  const auth = await api('POST', `/api/work-orders/${woId}/segments/${s1Id}/status`, { status: 'authorized' })
  record(F, 'authorize one', auth.status === 200, auth.status === 200 ? '' : `-> ${auth.status}`)

  await sleep(800)
  const segs = await rest(`work_order_segments?select=sequence,status,grand_total&ld_work_order_id=eq.${woId}&order=sequence`)
  const authorized = segs.filter(s => s.status === 'authorized')
  const pending    = segs.filter(s => s.status === 'pending')
  record(F, 'rollup: one authorized, one pending', authorized.length === 1 && pending.length === 1,
    `authorized ${authorized.length}, pending ${pending.length}`)
  const authTotal = r2(authorized.reduce((n, s) => n + Number(s.grand_total ?? 0), 0))
  record(F, 'rollup: authorized total is the authorized segment only', authTotal > 0 && authTotal === r2(Number(authorized[0]?.grand_total ?? 0)),
    `authorized total ${usd(authTotal)}`)

  const pg = await page(`/work-orders/${woId}`)
  if (!record(F, 'page loads', !!pg, pg ? '' : 'did not load or bounced to login')) return woId!
  const miss = missingControls(pg!.text, ['Authorize', 'Decline', 'Add Segment'])
  record(F, 'segment controls', miss.length === 0,
    miss.length ? `missing: ${miss.join(', ')}` : 'Authorize, Decline, Add Segment')

  // Same status gate as flow A, checked here too because a segment-priced work order
  // reaches it by a different path.
  const st = await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  record(F, 'mark complete', st.status === 200, st.status === 200 ? '' : `-> ${st.status}`)
  await sleep(1200)
  const done = await page(`/work-orders/${woId}`)
  if (!record(F, 'page loads when complete', !!done, done ? '' : 'did not load')) return woId!
  record(F, 'Create Invoice appears once complete', done!.text.includes('Create Invoice'),
    done!.text.includes('Create Invoice') ? '' : 'still missing after status=complete')

  return woId!
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW C - convert to invoice
// ═══════════════════════════════════════════════════════════════════════════
async function flowC(woId: string): Promise<string | null> {
  const F = 'C convert'

  // Already complete from flow A's gate check; re-asserted because the converter
  // refuses anything else and this flow must not depend on another one having run.
  const st = await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  record(F, 'work order complete', st.status === 200 || st.status === 409,
    (st.status === 200 || st.status === 409) ? '' : `-> ${st.status}`)
  await sleep(1200)

  const conv = await api('POST', `/api/work-orders/${woId}/convert`)
  const invId = (conv.json.invoice as { id?: string } | undefined)?.id ?? (conv.json.invoice_id as string | undefined)
  if (!record(F, 'convert succeeds', conv.status === 201 && !!invId,
    conv.status === 201 ? '' : `-> ${conv.status} ${JSON.stringify(conv.json).slice(0, 150)}`)) return null
  created.invoices.add(invId!)

  const inv = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  record(F, 'invoice exists', !!inv, inv ? String(inv.invoice_number) : 'not found')

  const wo = (await rest(`work_orders?select=line_items&id=eq.${woId}`))[0]
  const woLines  = Array.isArray(wo?.line_items) ? (wo.line_items as unknown[]).length : 0
  const invLines = Array.isArray(inv?.line_items) ? (inv.line_items as unknown[]).length : 0
  record(F, 'lines carried', invLines > 0 && invLines === woLines, `work order ${woLines} -> invoice ${invLines}`)

  // Totals must agree with each other, and the extras must be INSIDE the subtotal.
  const lineSum = r2((inv.line_items as Array<Record<string, unknown>>).reduce((n, l) => n + Number(l.total ?? 0), 0))
  const fee     = Number(inv.shop_supplies_fee ?? 0)
  const travel  = Number(inv.travel_amount ?? 0)
  const mileage = Number(inv.mileage_amount ?? 0)
  const extras  = r2(fee + travel + mileage)
  record(F, 'extras itemized inside the subtotal', r2(lineSum + extras) === Number(inv.subtotal),
    `lines ${usd(lineSum)} + extras ${usd(extras)} = ${usd(r2(lineSum + extras))}, subtotal ${usd(inv.subtotal)}`)
  record(F, 'subtotal + tax = total', r2(Number(inv.subtotal) + Number(inv.tax_amount)) === Number(inv.total),
    `${usd(inv.subtotal)} + ${usd(inv.tax_amount)} = ${usd(inv.total)}`)

  const pg = await page(`/financials/invoices/${invId}`)
  if (!record(F, 'invoice page loads', !!pg, pg ? '' : 'did not load')) return invId!
  // Every money box on the page must show the stored total.
  const shown = pg!.text.includes(usd(inv.total)) ||
    pg!.text.includes(Number(inv.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
  record(F, 'page shows the stored total', shown, `stored ${usd(inv.total)}`)

  return invId!
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW D - invoice in progress
// ═══════════════════════════════════════════════════════════════════════════
async function flowD(invId: string): Promise<void> {
  const F = 'D in progress'
  const inv = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  record(F, 'status is in_progress', inv.invoice_status === 'in_progress', String(inv.invoice_status))

  const pg = await page(`/financials/invoices/${invId}`)
  if (!record(F, 'page loads', !!pg, pg ? '' : 'did not load')) return
  const miss = missingControls(pg!.text, ['Add Part', 'Add Labor', 'Save Progress', 'Finalize Invoice'])
  record(F, 'controls', miss.length === 0, miss.length ? `missing: ${miss.join(', ')}` : 'Add Part, Add Labor, Save Progress, Finalize Invoice')

  // BOTH total boxes to the penny. The Authorized block reads the stored row; the
  // Running Total recomputes. Two different figures on one screen is the bug class this
  // exists to catch, so the stored total must appear and the lower figure must not.
  const stored = usd(inv.total)
  const lineSum = r2((inv.line_items as Array<Record<string, unknown>>).reduce((n, l) => n + Number(l.total ?? 0), 0))
  const withoutExtras = usd(r2(lineSum + Number(inv.tax_amount ?? 0)))
  const hasStored = pg!.text.includes(stored)
  const hasWrong  = stored !== withoutExtras && pg!.text.includes(withoutExtras)
  record(F, 'both total boxes agree', hasStored && !hasWrong,
    hasStored
      ? (hasWrong ? `page also shows ${withoutExtras}, which excludes the extras` : `both show ${stored}`)
      : `page does not show the stored ${stored}`)
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW E - finalize
// ═══════════════════════════════════════════════════════════════════════════
async function flowE(invId: string): Promise<void> {
  const F = 'E finalize'
  const before = (await rest(`invoices?select=total&id=eq.${invId}`))[0]

  const fin = await api('POST', `/api/invoices/${invId}/finalize`)
  if (!record(F, 'finalize succeeds', fin.status === 200 || fin.status === 201,
    (fin.status === 200 || fin.status === 201) ? '' : `-> ${fin.status} ${JSON.stringify(fin.json).slice(0, 140)}`)) return

  await sleep(1200)
  const after = (await rest(`invoices?select=invoice_status,total,public_token&id=eq.${invId}`))[0]
  record(F, 'status changes to awaiting_payment', after.invoice_status === 'awaiting_payment', String(after.invoice_status))
  record(F, 'total did not move', Number(after.total) === Number(before.total), `${usd(before.total)} -> ${usd(after.total)}`)
  record(F, 'public token issued', !!after.public_token, after.public_token ? 'yes' : 'missing')

  const pg = await page(`/financials/invoices/${invId}`)
  if (!record(F, 'page loads', !!pg, pg ? '' : 'did not load')) return
  const miss = missingControls(pg!.text, ['Reopen Invoice', 'Mark as Paid'])
  const hasSend = pg!.text.includes('Send Invoice') || pg!.text.includes('Resend Invoice')
  record(F, 'controls', miss.length === 0 && hasSend,
    [...miss, hasSend ? '' : 'Send Invoice'].filter(Boolean).length
      ? `missing: ${[...miss, hasSend ? '' : 'Send Invoice'].filter(Boolean).join(', ')}`
      : 'Reopen Invoice, Send Invoice, Mark as Paid')
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW F - reopen
// ═══════════════════════════════════════════════════════════════════════════
async function flowF(invId: string): Promise<void> {
  const F = 'F reopen'
  const re = await api('POST', `/api/invoices/${invId}/reopen`)
  if (!record(F, 'reopen succeeds', re.status === 200,
    re.status === 200 ? '' : `-> ${re.status} ${JSON.stringify(re.json).slice(0, 140)}`)) return

  await sleep(1200)
  const after = (await rest(`invoices?select=invoice_status,finalized_at,public_token&id=eq.${invId}`))[0]
  record(F, 'back to in_progress', after.invoice_status === 'in_progress', String(after.invoice_status))
  record(F, 'finalized_at cleared', after.finalized_at === null, String(after.finalized_at))
  record(F, 'customer link preserved', !!after.public_token, after.public_token ? 'kept' : 'LOST')

  const pg = await page(`/financials/invoices/${invId}`)
  if (!record(F, 'page loads', !!pg, pg ? '' : 'did not load')) return
  const miss = missingControls(pg!.text, ['Save Progress', 'Finalize Invoice'])
  record(F, 'editable again', miss.length === 0, miss.length ? `missing: ${miss.join(', ')}` : 'Save Progress, Finalize Invoice')
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW G - customer copy
// ═══════════════════════════════════════════════════════════════════════════
async function flowG(invId: string): Promise<void> {
  const F = 'G customer copy'
  // Needs a token, which finalize issues. Re-finalize so the flow is self-contained.
  const fin = await api('POST', `/api/invoices/${invId}/finalize`)
  record(F, 'finalize for a token', fin.status === 200 || fin.status === 201, `-> ${fin.status}`)
  await sleep(1200)

  const inv = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  const token = inv.public_token as string | null
  if (!record(F, 'has a public token', !!token, token ? '' : 'none')) return

  // NO COOKIE: this is the customer's view.
  const res = await fetch(`${BASE}/invoice/${token}`)
  if (!record(F, 'loads without a session', res.ok, `-> ${res.status}`)) return
  const text = visibleText(await res.text())

  record(F, 'shows the stored grand total', text.includes(usd(inv.total)), `stored ${usd(inv.total)}`)

  const lines = inv.line_items as Array<Record<string, unknown>>
  const missingLines = lines.filter(l => !text.includes(usd(l.total)))
  record(F, 'every itemized line present', missingLines.length === 0,
    missingLines.length ? `missing ${missingLines.length} of ${lines.length} line amounts` : `${lines.length} lines`)

  const fee = Number(inv.shop_supplies_fee ?? 0)
  if (fee > 0) {
    record(F, 'supplies itemized', text.includes('Shop Supplies') && text.includes(usd(fee)), `fee ${usd(fee)}`)
  } else {
    record(F, 'no supplies line when there is no fee', !text.includes('Shop Supplies'), 'fee is 0.00')
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW H - quote and its customer copy
// ═══════════════════════════════════════════════════════════════════════════
async function flowH(): Promise<void> {
  const F = 'H quote'
  const partsSell = r2(PART_BASE * (1 + shop.markup / 100))
  const labor     = r2(LABOR_HRS * shop.labor_rate)

  const c = await api('POST', '/api/quotes', {
    notes: `${MARK} H - quote`,
    parts_markup_percent: shop.markup,
    labor_hours: LABOR_HRS,
    labor_rate: shop.labor_rate,
    tax_percent: shop.taxParts,
    parts_subtotal: PART_BASE,
    labor_subtotal: labor,
    line_items: [
      { type: 'parts', description: `${MARK} part`, part_number: 'SMOKE-Q', quantity: 1, unit_price: partsSell, total: partsSell },
      { type: 'labor', description: 'Labor', quantity: LABOR_HRS, unit_price: shop.labor_rate, total: labor },
    ],
    grand_total: r2(partsSell + labor),
  })
  const qId = (c.json.quote as { id?: string } | undefined)?.id
  if (!record(F, 'create', (c.status === 201 || c.status === 200) && !!qId,
    `-> ${c.status} ${qId ? '' : JSON.stringify(c.json).slice(0, 130)}`)) return
  created.quotes.add(qId!)

  const q = (await rest(`quotes?select=*&id=eq.${qId}`))[0]
  let token = q.public_token as string | null
  if (!token) {
    const sent = await api('POST', `/api/quotes/${qId}/send`, { channel: 'link' })
    record(F, 'token issued', sent.status === 200 || sent.status === 201, `-> ${sent.status}`)
    await sleep(1000)
    token = ((await rest(`quotes?select=public_token&id=eq.${qId}`))[0]?.public_token ?? null) as string | null
  }
  if (!record(F, 'has a public token', !!token, token ? '' : 'none - cannot open the customer copy')) return

  const res = await fetch(`${BASE}/quote/${token}`)
  if (!record(F, 'customer copy loads', res.ok, `-> ${res.status}`)) return
  const text = visibleText(await res.text())

  const fresh = (await rest(`quotes?select=grand_total&id=eq.${qId}`))[0]
  record(F, 'total matches the stored row', text.includes(usd(fresh.grand_total)), `stored ${usd(fresh.grand_total)}`)
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW I - mark as paid
// ═══════════════════════════════════════════════════════════════════════════
async function flowI(invId: string): Promise<void> {
  const F = 'I mark paid'
  const before = (await rest(`invoices?select=invoice_status,total&id=eq.${invId}`))[0]
  record(F, 'starts finalized', before.invoice_status === 'awaiting_payment', String(before.invoice_status))

  const paid = await api('PUT', `/api/invoices/${invId}`, { status: 'paid', payment_method: 'cash' })
  if (!record(F, 'mark as paid succeeds', paid.status === 200,
    paid.status === 200 ? '' : `-> ${paid.status} ${JSON.stringify(paid.json).slice(0, 140)}`)) return

  await sleep(1200)
  const after = (await rest(`invoices?select=invoice_status,total,paid_at&id=eq.${invId}`))[0]
  record(F, 'status changes to paid', after.invoice_status === 'paid', String(after.invoice_status))
  record(F, 'total did not move', Number(after.total) === Number(before.total), `${usd(before.total)} -> ${usd(after.total)}`)
  record(F, 'paid_at stamped', !!after.paid_at, after.paid_at ? 'yes' : 'missing')

  // And a paid invoice must NOT offer reopen - the API refuses it, so the button must go.
  const pg = await page(`/financials/invoices/${invId}`)
  if (!record(F, 'page loads', !!pg, pg ? '' : 'did not load')) return
  record(F, 'no Reopen on a paid invoice', !pg!.text.includes('Reopen Invoice'),
    pg!.text.includes('Reopen Invoice') ? 'Reopen is offered but the API refuses it' : 'correctly absent')
}

// ═══════════════════════════════════════════════════════════════════════════
// HD - what is drivable
// ═══════════════════════════════════════════════════════════════════════════
async function flowHD(): Promise<void> {
  const F = 'HD'
  for (const [label, path] of [['invoice form', '/hd/invoices/new'], ['quote form', '/hd/quotes/new']] as const) {
    const pg = await page(path)
    if (!record(F, `${label} loads`, !!pg, pg ? '' : `${path} did not load`)) continue
    const miss = missingControls(pg!.text, ['Travel hours', 'Miles'])
    record(F, `${label} extras inputs`, miss.length === 0, miss.length ? `missing: ${miss.join(', ')}` : 'Travel hours, Miles')

    // ONE TAX BLOCK, NOT TWO.
    //
    // Both forms printed every tax figure twice - once as "Parts Tax %  $0.30" and
    // again as "Tax on parts (7.75%)  $0.30" - because the two-rate editor was added
    // alongside the taxDisplayRows summary instead of replacing it. "Parts Tax %" was
    // also a percent label above a column of dollars.
    //
    // Asserted against the RENDERED page, both ways round: the kept wording has to be
    // there and the retired wording has to be gone. Checking only for the absence
    // would also pass on a form that printed no tax at all.
    // "Tax on parts" OR "not taxable", because a shop that taxes nothing is a
    // legitimate configuration and the row states itself either way. Matching only
    // the taxed wording would make this fail on a correct form belonging to a shop
    // with tax switched off - the check would be measuring the shop, not the code.
    // Matched on 'not taxable' rather than the full phrase so an em dash cannot
    // decide whether the suite is green.
    const hasKept    = pg!.text.includes('Tax on parts') || pg!.text.includes('not taxable')
    const hasRetired = pg!.text.includes('Parts Tax %') || pg!.text.includes('Labor Tax %')
    record(F, `${label} prints the tax block once`,
      hasKept && !hasRetired,
      hasRetired ? 'the retired "Parts Tax %" block is still rendering'
        : hasKept ? 'one block, worded as the customer copy words it'
        : 'no tax row rendered - this target predates the one-block change')
  }

  // The OWNER's newest: unscoped, this picked another account's invoice (INV-2026-5004 on
  // c4eb7a5e, Dec 10), which the owner's session correctly cannot open.
  const hdInv = (await rest(`hd_invoices?select=id,invoice_number,total&user_id=eq.${OWNER}&order=invoice_number.desc&limit=1`))[0]
  if (!record(F, 'an HD invoice exists to open', !!hdInv, hdInv ? String(hdInv.invoice_number) : 'none')) return
  for (const [label, path] of [['detail', `/hd/invoices/${hdInv.id}`], ['edit', `/hd/invoices/${hdInv.id}/edit`]] as const) {
    const pg = await page(path)
    if (!record(F, `invoice ${label} loads`, !!pg, pg ? '' : `${path} did not load`)) continue
    // The page prints money with thousands separators (lib/format money()), so a total
    // of 1000 or more reads "1,823.56". Matched both ways, as the LD invoice check does;
    // this was wrong about the app until the first HD invoice over $1,000 (Oct 21).
    const shownHd = pg!.text.includes(usd(hdInv.total)) ||
      pg!.text.includes(Number(hdInv.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
    record(F, `invoice ${label} shows the stored total`, shownHd, `stored ${usd(hdInv.total)}`)
  }

  // NOT AN ASSERTION. HD has no work-order-to-invoice converter, so flow C has no HD
  // equivalent to drive. Asserting the route exists made the suite permanently red over
  // a design decision, which is exactly the kind of noise that gets a suite ignored.
  // Printed so the gap stays visible without pretending it is a regression.
  const hasConvert = fs.existsSync('src/app/api/hd/work-orders/[id]/convert/route.ts')
  console.log(`  note  HD work-order-to-invoice converter: ${hasConvert ? 'present' : 'does not exist - flow C is LD only'}`)
}

// ═══════════════════════════════════════════════════════════════════════════
// ===========================================================================
// J  Terms acceptance gate
//
// The signup checkbox CANNOT be asserted from rendered HTML: both signup forms sit
// behind a Suspense boundary with fallback={null} (they read useSearchParams), so the
// initial HTML of /signup is the page shell and nothing else. Claiming to have seen the
// box in the HTML would be a lie, so this flow asserts what is actually observable -
// the server's refusals - and checks the box's presence in source separately, labelled
// as a source check.
async function flowJ(): Promise<void> {
  const J = 'J terms gate'

  const get = await api('GET', '/api/legal/accept')
  if (record(J, 'acceptance endpoint answers', get.status === 200, `-> ${get.status}`)) {
    record(J, 'serves the published version', get.json.version === LEGAL_VERSION, String(get.json.version))
    const acc = (get.json.acceptance ?? {}) as Record<string, unknown>
    // NOT a pass/fail: whether migration 147 is applied is the user's call, not a defect.
    console.log(`  note  migration 147: ${acc.unavailable ? 'NOT APPLIED - acceptance cannot be recorded yet' : 'applied'}`)
  }

  // An unchecked box must be refused by the server, not only by a disabled button.
  const no = await api('POST', '/api/legal/accept', { accepted: false })
  record(J, 'refuses accepted:false', no.status === 422, `-> ${no.status}`)

  const empty = await api('POST', '/api/legal/accept', {})
  record(J, 'refuses an empty body', empty.status === 422, `-> ${empty.status}`)

  // Recording the current version against a page that showed an older one would
  // manufacture evidence. Refused, and nothing is written.
  const stale = await api('POST', '/api/legal/accept', { accepted: true, version: '1999-01-01' })
  record(J, 'refuses a stale version', stale.status === 409, `-> ${stale.status}`)

  // SOURCE CHECK, not a page check - see the note above.
  for (const [label, file] of [
    ['LD signup',  'src/app/(auth)/signup/SignupClient.tsx'],
    ['HD signup',  'src/app/hd/signup/page.tsx'],
    ['onboarding', 'src/app/onboarding/page.tsx'],
  ] as const) {
    const src = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    const hasBox   = src.includes('AcceptTermsCheckbox')
    const hasGuard = src.includes('acceptedTerms')
    record(J, `${label} has the acceptance box (source)`, hasBox && hasGuard,
      hasBox && hasGuard ? 'box + guard' : `box ${hasBox}, guard ${hasGuard}`)
  }
}

// ===========================================================================
// K  Parts search
//
// The five acceptance cases, over HTTP against the deployed site.
//
// PRODUCTION IS A MANUAL PROMOTE. A 404 on /api/parts/search means the build has not
// been promoted yet, which is not a defect - so this flow reports UNPROMOTED and runs
// nothing, rather than printing five failures that say nothing about the code. That is
// the one documented exception to "a route that will not load is a FAILURE": the rule
// exists to stop a broken route being skipped, and an unpromoted route is a different
// fact. It is printed loudly so it can never read as green.
//
// scripts/verify-parts-search.ts proves the same five cases against the live database
// using the shipped rules, and does NOT depend on a promote.
async function flowK(): Promise<void> {
  const F = 'K parts search'

  const probe = await api('GET', '/api/parts/search?model=Supra%20660')
  if (probe.status === 404) {
    console.log('  note  /api/parts/search is NOT PROMOTED yet - flow K did not run.')
    console.log('        Run: npx tsx scripts/verify-parts-search.ts  (same cases, against the database)')
    return
  }
  if (!record(F, 'search endpoint answers', probe.status === 200, `-> ${probe.status}`)) return

  // 1. Supra 660: exactly 3 filters, no Thermo King.
  const s660 = await api('GET', '/api/parts/search?manufacturer=Carrier%20Transicold&model=Supra%20660&part_type=filter')
  const results = (s660.json.results ?? []) as Array<Record<string, unknown>>
  const numbers = results.map(r => String(r.part_number)).sort()
  // Brock's chart: 30-60143-01 oil, 30-60049-20 air, 30-01090-05 fuel. The chart also lists
  // 30-01121-00, as the OLD number 30-60143-01 replaces - never a fourth answer (Part 4).
  record(F, 'Supra 660 returns exactly 3 filters', results.length === 3 && numbers.join() === '30-01090-05,30-60049-20,30-60143-01',
    `${results.length}: ${numbers.join(', ')}`)
  record(F, 'and the old number 30-01121-00 is not one of them', !numbers.includes('30-01121-00'), numbers.join(', '))
  record(F, 'and not one Thermo King part',
    !results.some(r => /thermo/i.test(String(r.manufacturer))),
    results.length ? [...new Set(results.map(r => String(r.manufacturer)))].join(', ') : 'nothing returned')

  // 2. No model-filtered search returns a catch-all.
  const everyFit = results.flatMap(r => (r.fitment ?? []) as Array<Record<string, unknown>>)
  const catchAll = everyFit.filter(f => {
    const m = String(f.unit_model ?? '')
    return !m || /^(all|any)/i.test(m.replace(/[^a-z]/gi, '')) || /series|family/i.test(m)
  })
  record(F, 'no catch-all row in a model-filtered search', catchAll.length === 0, `${catchAll.length} found`)
  record(F, 'the response says catch-alls were excluded',
    (s660.json.query as Record<string, unknown>)?.catch_all_excluded === true,
    String((s660.json.query as Record<string, unknown>)?.catch_all_excluded))

  // 3. A superseded number surfaces its replacement.
  const sup = await api('GET', '/api/parts/search?q=30-01121-00')
  const superseded = sup.json.superseded as Record<string, unknown> | null
  record(F, 'searching 30-01121-00 reports the supersession',
    !!superseded && String(superseded.to) === '30-60143-01',
    superseded ? `${superseded.from} -> ${superseded.to}` : 'no supersession reported')
  const supResults = (sup.json.results ?? []) as Array<Record<string, unknown>>
  record(F, 'and returns the replacement part',
    supResults.some(r => String(r.part_number) === '30-60143-01' && r.current === true),
    supResults.map(r => `${r.part_number}${r.current === false ? ' (old)' : ''}`).join(', ') || 'nothing')
  const oldHit = supResults.find(r => String(r.part_number) === '30-01121-00')
  record(F, '30-01121-00 is still found by number, marked not current, replaced by 30-60143-01',
    !!oldHit && oldHit.current === false &&
      ((oldHit.replaced_by ?? []) as Array<Record<string, unknown>>).some(x => x.to === '30-60143-01'),
    oldHit ? `current=${oldHit.current}, replaced_by ${JSON.stringify(oldHit.replaced_by)}` : 'not returned')

  // 4. Both spellings of a number find the same part.
  const dashed = await api('GET', '/api/parts/search?q=78-1341')
  const plain  = await api('GET', '/api/parts/search?q=781341')
  const ids = (r: Record<string, unknown>) => ((r.results ?? []) as Array<Record<string, unknown>>).map(x => String(x.id)).sort().join(',')
  record(F, '78-1341 and 781341 find the same part',
    ids(dashed.json) === ids(plain.json) && ((dashed.json.results ?? []) as unknown[]).length > 0,
    `${((dashed.json.results ?? []) as unknown[]).length} and ${((plain.json.results ?? []) as unknown[]).length}`)

  // 5. A serial narrows a split.
  // Brock's chart: 30-01077-01 before GAG90483303, 30-00430-00 from it. Four unconfirmed
  // filters with no bounds also name the Ultra; the chart beats them (suppressed, not lost).
  const both = await api('GET', '/api/parts/search?manufacturer=Carrier%20Transicold&model=Ultra&part_type=Filter%20-%20air')
  const bothR = (both.json.results ?? []) as Array<Record<string, unknown>>
  const bothNums = bothR.map(r => String(r.part_number)).sort()
  record(F, 'an Ultra air filter search returns both serial sides', bothR.length === 2 && bothNums.join() === '30-00430-00,30-01077-01',
    `${bothR.length}: ${bothNums.join(', ')}`)
  const held = ((both.json.suppressed ?? []) as Array<Record<string, unknown>>).map(s => String(s.part_number)).sort()
  record(F, 'the four unconfirmed Ultra filters are held back and listed, not lost',
    held.join() === '30-00426-20,30-00426-27,30-00430-23,30-00471-20', held.join(', ') || 'none listed')
  const narrowed = await api('GET', '/api/parts/search?manufacturer=Carrier%20Transicold&model=Ultra&part_type=Filter%20-%20air&serial=GAG90000000')
  const narrowedR = (narrowed.json.results ?? []) as Array<Record<string, unknown>>
  record(F, 'an early serial narrows it to one', narrowedR.length === 1 && String(narrowedR[0].part_number) === '30-01077-01',
    `${narrowedR.length}: ${narrowedR.map(r => String(r.part_number)).join(', ')}`)
  const shown = await api('GET', '/api/parts/search?manufacturer=Carrier%20Transicold&model=Ultra&part_type=Filter%20-%20air&show_unconfirmed=1')
  const shownR = (shown.json.results ?? []) as Array<Record<string, unknown>>
  const shownHeld = shownR.filter(r => r.suppressed === true).map(r => String(r.part_number)).sort()
  record(F, '"show unconfirmed matches" reveals exactly what was held back, marked so',
    shownHeld.join() === held.join() && held.length > 0 && shownR.filter(r => r.suppressed !== true).length === 2,
    `${shownHeld.join(', ')} marked; ${shownR.filter(r => r.suppressed !== true).length} confirmed`)

  // And the screens render.
  for (const [label, path] of [['parts catalog', '/parts/catalog'], ['find by unit', '/parts/find']] as const) {
    const pg = await page(path)
    if (!record(F, `${label} page loads`, !!pg, pg ? '' : `${path} did not load`)) continue
    const miss = missingControls(pg!.text, ['Search'])
    record(F, `${label} has its search control`, miss.length === 0, miss.length ? `missing: ${miss.join(', ')}` : 'Search')
  }

  // The hint that was a workaround for the bug must be gone from QuickWrench.
  const qw = await page('/hd/quickwrench')
  if (qw) {
    record(F, 'the "try a shorter model" hint is gone',
      !qw.text.includes('Try a shorter model'),
      qw.text.includes('Try a shorter model') ? 'still on the page' : 'removed')
  }
}

// ===========================================================================
// N  HD quote approval -> work order
//
// Kurt's chain: build a quote, send it, the customer approves it from a link with no
// login, and it becomes an HD work order with nothing retyped.
//
// Needs migration 153. Until it is applied the quote saves with no public_token, and
// this flow says so and stops rather than printing six failures about a column.
async function flowN(): Promise<void> {
  const F = 'N hd approval'

  // A rate that is deliberately NOT the shop's current setting, so case 6 can tell the
  // difference between "the work order carried the quote's terms" and "the work order
  // re-read Settings and happened to agree".
  const QUOTE_RATE = 193.5
  const QUOTE_TAX = 7.25

  const quoteBody = {
    customer_name: `${MARK} hd approval`,
    customer_phone: '+15555550199',
    unit_manufacturer: 'Carrier Transicold',
    unit_model: 'Supra 660',
    unit_serial: 'ZZ-APPROVAL-TEST',
    complaint: `${MARK} - no cooling`,
    diagnosis: `${MARK} - failed oil filter`,
    status: 'sent',
    labor_rate: QUOTE_RATE,
    labor_hours: 2,
    tax_rate: QUOTE_TAX,
    tax_amount: 10,
    subtotal_labor: 387,
    subtotal_parts: 52,
    total: 449,
    parts_markup_percent: 30,
    travel_hours: 1, travel_rate: 95, travel_amount: 95,
    mileage_miles: 20, mileage_rate: 2, mileage_amount: 40,
    shop_supplies_percent_applied: 8, shop_supplies_fee: 4.16,
    line_items: [
      { id: 'zz-1', type: 'labor', description: `${MARK} labor`, mobile_hours: 2, amount: 387 },
      // THE SHAPE THE QUOTE FORM WRITES, corrected. This said
      // `type: 'part', unit_cost: 40, unit_price: 52` - singular type, and the cost
      // in unit_cost. The form writes `type: 'parts'` with the SELL in unit_cost and
      // the cost in unit_cost_base (addPartsItem, src/app/hd/quotes/new/page.tsx), so
      // this fixture described a document the product cannot produce. That is how a
      // doubled markup got past a flow that converts a part line on every run.
      { id: 'zz-2', type: 'parts', description: `${MARK} filter`, part_number: '30-60143-01',
        quantity: 1, unit_cost: 52, unit_cost_base: 40, markup_percent: 30, amount: 52 },
    ],
  }

  const made = await api('POST', '/api/hd/quotes', quoteBody)
  await adoptSmokeCustomer(made.json.customer_id)
  if (made.status === 404) {
    console.log('  note  /api/hd/quotes answered 404 - HD quote routes are NOT PROMOTED yet; flow N did not run.')
    return
  }
  if (!record(F, 'an HD quote can be created as sent', made.status === 201, `-> ${made.status}`)) return

  const quote = (made.json.quote ?? {}) as Record<string, unknown>
  const quoteId = String(quote.id ?? '')
  created.hdQuotes.add(quoteId)

  // CASE 1: the quote gets a public token.
  const token = quote.public_token as string | null
  if (!record(F, 'a sent quote gets a public token', !!token && String(token).length >= 16,
    token ? `${String(token).slice(0, 8)}...` : 'NO TOKEN - see the note below')) {
    // THIS WAS DIAGNOSED WRONG THE FIRST TIME. It said "migration 153 not applied",
    // which sends the reader to the database - and 153 was already applied. The token
    // is issued by CODE in the POST route, which lives on an unpromoted branch, so a
    // missing token means THE DEPLOY IS BEHIND, not the migration.
    //
    // Both causes are now checked and named separately, because they need different
    // actions in different places.
    let columnExists = true
    try { await rest('hd_quotes?select=public_token&limit=1') } catch { columnExists = false }

    if (!columnExists) {
      console.log('  note  hd_quotes.public_token is ABSENT - apply migration 153.')
    } else {
      console.log('  note  hd_quotes.public_token EXISTS, so migration 153 IS applied.')
      console.log('        The token-issuing code is not deployed to this target. Promote it, or')
      console.log('        point smoke at the preview: PAGECHECK_BASE=<url> npm run smoke')
    }
    return
  }

  // CASE 1b: the page renders with NO login. A bare fetch, no cookie.
  const pub = await fetch(`${BASE}/hd/quote/${token}`, { redirect: 'follow' })
  const pubHtml = pub.ok ? await pub.text() : ''
  const pubText = visibleText(pubHtml)
  const finalPath = new URL(pub.url).pathname
  record(F, 'the approval page renders without a login',
    pub.ok && finalPath.startsWith('/hd/quote/'),
    pub.ok ? `-> 200 at ${finalPath}` : `-> ${pub.status} at ${finalPath}`)
  record(F, 'and it shows the quote number and total',
    pubText.includes(String(quote.quote_number)) && pubText.includes('449.00'),
    `${quote.quote_number}, 449.00`)

  // THE PAGE PAYLOAD, not the rendered text: the props serialized into the client
  // component ship in the HTML whether or not anything renders them (customerHdQuote,
  // lib/customer-copy). A key present with a null value still ships its name, so each
  // is looked for as a serialized object key. This quote carries travel_rate,
  // mileage_rate, labor_hours and cost/markup on its part line, so every one of these
  // was in the payload before the allowlist.
  const NOT_SHIPPED = ['user_id', 'notes', 'customer_phone', 'customer_email', 'public_token', 'labor_hours',
    'travel_rate', 'mileage_rate', 'customer_response_note', 'customer_po_number', 'book_hours_max', 'mobile_hours_max',
    'amount_max', 'repair_item_id', 'unit_cost', 'unit_cost_base', 'markup_percent', 'parts_markup_percent']
  const shipped = NOT_SHIPPED.filter(k => new RegExp(`\\\\?"${k}\\\\?"\\s*:`).test(pubHtml))
  record(F, "the approval page's payload carries none of the shop's id, contact, rates, notes or cost keys",
    pub.ok && shipped.length === 0 && !pubHtml.includes(OWNER) && pubHtml.includes('quote_number'),
    shipped.length || pubHtml.includes(OWNER)
      ? `shipped: ${[...shipped, ...(pubHtml.includes(OWNER) ? ['the owner id'] : [])].join(', ')}`
      : pubHtml.includes('quote_number') ? 'none shipped' : 'no quote payload found in the page at all')

  // CASE 2: approving writes status, approved_at, method and PO.
  const PO = 'ZZ-PO-7788'
  const approve = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', po_number: PO, note: `${MARK} note` }),
  })
  const approveJson = await approve.json().catch(() => ({})) as Record<string, unknown>
  record(F, 'approving succeeds with no session', approve.ok, `-> ${approve.status}`)

  const stamped = (await rest<Record<string, unknown>>(
    `hd_quotes?id=eq.${quoteId}&select=status,approved_at,approval_method,customer_po_number,customer_response_note`))[0]
  record(F, 'status is approved', stamped?.status === 'approved', String(stamped?.status))
  record(F, 'approved_at is stamped', !!stamped?.approved_at, String(stamped?.approved_at))
  record(F, 'approval_method is customer_link',
    stamped?.approval_method === 'customer_link', String(stamped?.approval_method))
  record(F, 'the customer PO is recorded', stamped?.customer_po_number === PO, String(stamped?.customer_po_number))

  // CASE 3: exactly one work order, with the lines intact.
  const wos = await rest<Record<string, unknown>>(
    `hd_work_orders?quote_id=eq.${quoteId}&select=id,work_order_number,labor_rate,tax_percent,authorized_at,authorization_method,customer_po_number,parts_markup_percent,travel_amount,shop_supplies_fee`)
  wos.forEach(w => created.hdWorkOrders.add(String(w.id)))
  record(F, 'approval created exactly ONE work order', wos.length === 1,
    `${wos.length}${wos.length ? ': ' + wos.map(w => w.work_order_number).join(', ') : ''}`)
  if (wos.length !== 1) return
  const wo = wos[0]

  const lines = await rest<Record<string, unknown>>(
    `hd_work_order_line_items?work_order_id=eq.${wo.id}&select=type,description,part_number,quantity,unit_price,total&order=sort_order`)
  record(F, 'both quote lines landed in hd_work_order_line_items', lines.length === 2,
    `${lines.length}: ${lines.map(l => l.type).join(', ')}`)
  const partLine = lines.find(l => l.type === 'part')
  record(F, 'the PART line carried its number', partLine?.part_number === '30-60143-01',
    String(partLine?.part_number))
  const laborLine = lines.find(l => l.type === 'labor')
  record(F, 'the LABOR line carried hours in quantity', Number(laborLine?.quantity) === 2,
    `quantity ${laborLine?.quantity}`)

  // CASE 6: the work order carries the QUOTE's recorded terms, not the shop's current
  // settings. QUOTE_RATE is deliberately not a value any Settings page would hold.
  record(F, "the work order carries the QUOTE's labor rate, not the setting",
    Number(wo.labor_rate) === QUOTE_RATE, `${wo.labor_rate} (quote had ${QUOTE_RATE})`)
  record(F, "and the QUOTE's tax rate", Number(wo.tax_percent) === QUOTE_TAX,
    `${wo.tax_percent} (quote had ${QUOTE_TAX})`)
  record(F, 'and the markup, travel and supplies',
    Number(wo.parts_markup_percent) === 30 && Number(wo.travel_amount) === 95 && Number(wo.shop_supplies_fee) === 4.16,
    `markup ${wo.parts_markup_percent}, travel ${wo.travel_amount}, supplies ${wo.shop_supplies_fee}`)

  // CASE 5: the approval IS the authorization, stamped onto the work order.
  record(F, 'the authorization is stamped on the work order',
    !!wo.authorized_at && wo.authorization_method === 'customer_link' && wo.customer_po_number === PO,
    `${wo.authorized_at} / ${wo.authorization_method} / ${wo.customer_po_number}`)
  record(F, 'and authorized_at equals the quote approval time',
    String(wo.authorized_at) === String(stamped?.approved_at),
    `${wo.authorized_at} vs ${stamped?.approved_at}`)

  // CASE 4: opening the link twice still yields ONE work order. This is the index.
  const second = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve', po_number: 'ZZ-PO-SECOND' }),
  })
  record(F, 'a second approval does not error', second.ok, `-> ${second.status}`)
  const after = await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${quoteId}&select=id,work_order_number`)
  record(F, 'STILL exactly one work order after clicking twice', after.length === 1,
    `${after.length}: ${after.map(w => w.work_order_number).join(', ')}`)
  const linesAfter = await rest(`hd_work_order_line_items?work_order_id=eq.${wo.id}&select=id`)
  record(F, 'and the lines were not duplicated', linesAfter.length === 2, `${linesAfter.length}`)

  // CASE 7: declining writes declined_at and creates NO work order.
  const dMade = await api('POST', '/api/hd/quotes', { ...quoteBody, customer_name: `${MARK} hd decline` })
  await adoptSmokeCustomer(dMade.json.customer_id)
  if (dMade.status !== 201) { record(F, 'a second quote for the decline case', false, `-> ${dMade.status}`); return }
  const dQuote = (dMade.json.quote ?? {}) as Record<string, unknown>
  const dId = String(dQuote.id ?? '')
  created.hdQuotes.add(dId)
  const dToken = dQuote.public_token as string | null
  if (!dToken) { record(F, 'the decline-case quote got a token', false, 'no token'); return }

  const decline = await fetch(`${BASE}/api/hd/quotes/public/${dToken}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'decline', note: `${MARK} too expensive` }),
  })
  record(F, 'declining succeeds', decline.ok, `-> ${decline.status}`)
  const dRow = (await rest<Record<string, unknown>>(
    `hd_quotes?id=eq.${dId}&select=status,declined_at,approved_at,customer_response_note`))[0]
  record(F, 'status is declined', dRow?.status === 'declined', String(dRow?.status))
  record(F, 'declined_at is stamped', !!dRow?.declined_at, String(dRow?.declined_at))
  record(F, 'approved_at stays null', !dRow?.approved_at, String(dRow?.approved_at))
  const dWos = await rest(`hd_work_orders?quote_id=eq.${dId}&select=id`)
  record(F, 'declining created NO work order', dWos.length === 0, `${dWos.length} work orders`)
}

// ===========================================================================
// O  HD work order -> invoice
//
// The hop that used to lose every part line. The old path was a query string carrying
// labor_hours and labor_rate, from which the invoice form rebuilt ONE labor line;
// hd_work_order_line_items was never read.
//
// Needs migrations 153 (the work order terms columns) and 154 (the one-invoice guard).
async function flowO(): Promise<void> {
  const F = 'O hd wo->invoice'

  // Terms no Settings page holds, so "the invoice carried the work order's terms"
  // cannot be confused with "it re-read Settings and happened to agree".
  const WO_RATE = 167.25
  const WO_TAX = 6.125

  const woBody = {
    customer_name: `${MARK} wo-to-invoice`,
    customer_phone: '+15555550177',
    unit_manufacturer: 'Thermo King',
    unit_model: 'SB-230',
    service_type: `${MARK} convert test`,
    service_requests: `${MARK} - unit will not hold setpoint`,
    comments: `${MARK} - low charge, leaking schrader`,
    // POST /api/hd/work-orders REQUIRES scheduled_date and hardcodes status 'open'.
    scheduled_date: new Date().toISOString().slice(0, 10),
    scheduled_time: '09:00',
  }

  // THE TERMS ARE SEEDED DIRECTLY, and that is not a shortcut hiding a missing test -
  // there is NO product route that puts labor_rate or tax_percent on an HD work order.
  // The only path that does is quote approval (flow N), and this flow has to run even
  // when migration 153 is unapplied and flow N cannot. What is under test here is the
  // CONVERTER, so the work order's terms are arranged state, not the thing being
  // proven.
  const TERMS = {
    status: 'completed',
    labor_rate: WO_RATE,
    labor_hours: 3,
    parts_markup_percent: 35,
    tax_percent: WO_TAX,
    tax_amount: 21.4,
    travel_hours: 1, travel_rate: 110, travel_amount: 110,
    mileage_miles: 15, mileage_rate: 2, mileage_amount: 30,
    shop_supplies_percent_applied: 8, shop_supplies_fee: 9.2,
  }

  const made = await api('POST', '/api/hd/work-orders', woBody)
  if (made.status === 404) {
    console.log('  note  /api/hd/work-orders answered 404 - not promoted; flow O did not run.')
    return
  }
  if (!record(F, 'an HD work order can be created', made.status === 201 || made.status === 200,
    `-> ${made.status}`)) return

  // ANOTHER SHOP'S UNIT OR FLEET ACCOUNT CANNOT BE ATTACHED. The create route inserted
  // unit_id and fleet_account_id as sent; an FK applies no RLS. A random uuid stands in
  // for another account's id. Both must be refused and create nothing.
  const FOREIGN = '00000000-0000-4000-8000-000000000000'
  const badUnit  = await api('POST', '/api/hd/work-orders', { ...woBody, unit_id: FOREIGN })
  const badFleet = await api('POST', '/api/hd/work-orders', { ...woBody, fleet_account_id: FOREIGN })
  for (const r of [badUnit, badFleet]) {
    const stray = (r.json.work_order ?? {}) as Record<string, unknown>
    if (stray.id) created.hdWorkOrders.add(String(stray.id))
  }
  record(F, 'creating a work order refuses a unit or fleet that is not the shop\'s',
    badUnit.status === 400 && badFleet.status === 400, `unit -> ${badUnit.status}, fleet -> ${badFleet.status}`)

  const wo = (made.json.work_order ?? made.json) as Record<string, unknown>
  const woId = String(wo.id ?? '')
  if (!woId) { record(F, 'the work order has an id', false, JSON.stringify(made.json).slice(0, 120)); return }
  created.hdWorkOrders.add(woId)

  // Seed the terms. tax_percent needs migration 153, so a failure here is reported as
  // the migration being absent rather than as a converter fault.
  const seeded = await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${woId}`, {
    method: 'PATCH', headers: SVC_H, body: JSON.stringify(TERMS),
  })
  if (!seeded.ok) {
    const why = (await seeded.text()).slice(0, 120)
    console.log(`  note  could not seed the work order terms (${seeded.status}) - migration 153 is probably not applied; flow O stopped.`)
    console.log(`        ${why}`)
    return
  }
  record(F, 'the work order carries terms to convert from', true, `rate ${WO_RATE}, tax ${WO_TAX}`)

  // THE LINES. One labor, two parts - the part lines are the ones that used to vanish.
  const lines = [
    { type: 'labor', description: `${MARK} diagnose and recharge`, quantity: 3, unit_price: WO_RATE, total: 501.75 },
    { type: 'part', description: `${MARK} schrader valve`, part_number: 'ZZ-SCHRADER',
      quantity: 2, unit_cost: 4, unit_price: 5.4, markup_percent: 35, total: 10.8 },
    { type: 'part', description: `${MARK} R404a`, part_number: 'ZZ-R404A',
      quantity: 10, unit_cost: 12, unit_price: 16.2, markup_percent: 35, total: 162 },
  ]
  const put = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: lines })
  record(F, 'three line items save on the work order', put.status === 200,
    `-> ${put.status}, ${((put.json.line_items ?? []) as unknown[]).length} lines`)

  const savedLines = await rest(`hd_work_order_line_items?work_order_id=eq.${woId}&select=id,type`)
  if (!record(F, 'two PART lines are on the work order',
    savedLines.filter(l => (l as Record<string, unknown>).type === 'part').length === 2,
    `${savedLines.length} total`)) return

  // ── the converter ────────────────────────────────────────────────────────
  const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  if (built.status === 404) {
    console.log('  note  the HD converter is NOT PROMOTED yet; flow O stopped here.')
    return
  }
  if (!record(F, 'the converter assembles a payload', built.status === 200, `-> ${built.status}`)) return

  const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
  const src = (built.json.source ?? {}) as Record<string, unknown>
  record(F, 'it reports the work order has lines', src.has_lines === true, `${src.line_count} lines`)
  record(F, 'it counted BOTH part lines', Number(src.part_lines) === 2, `${src.part_lines}`)

  const payloadLines = (payload.line_items ?? []) as Array<Record<string, unknown>>
  record(F, 'ALL THREE lines are in the payload - the parts no longer vanish',
    payloadLines.length === 3, `${payloadLines.length}`)
  record(F, "part lines are typed 'parts', not 'part'",
    payloadLines.filter(l => l.type === 'parts').length === 2,
    payloadLines.map(l => String(l.type)).join(', '))
  const r404 = payloadLines.find(l => l.part_number === 'ZZ-R404A')
  record(F, 'the customer price is the MARKED-UP price, not the cost',
    Number(r404?.unit_cost) === 16.2 && Number(r404?.unit_cost_base) === 12,
    `unit_cost ${r404?.unit_cost}, base ${r404?.unit_cost_base}`)
  const laborLine = payloadLines.find(l => l.type === 'labor')
  record(F, 'labor hours moved to mobile_hours with quantity 0',
    Number(laborLine?.mobile_hours) === 3 && Number(laborLine?.quantity) === 0,
    `mobile_hours ${laborLine?.mobile_hours}, quantity ${laborLine?.quantity}`)
  record(F, "the payload carries the WORK ORDER's rate and tax, not a setting",
    Number(payload.labor_rate) === WO_RATE && Number(payload.tax_rate) === WO_TAX,
    `rate ${payload.labor_rate}, tax ${payload.tax_rate}`)

  // ── the insert ───────────────────────────────────────────────────────────
  const inv = await api('POST', '/api/hd/invoices', payload)
  await adoptSmokeCustomer(inv.json.customer_id)
  if (!record(F, 'the invoice is created', inv.status === 201, `-> ${inv.status}`)) return
  const invoice = (inv.json.invoice ?? {}) as Record<string, unknown>
  const invId = String(invoice.id ?? '')
  created.hdInvoices.add(invId)

  const invRow = (await rest<Record<string, unknown>>(
    `hd_invoices?id=eq.${invId}&select=invoice_number,line_items,labor_rate,tax_rate,subtotal_labor,subtotal_parts,parts_cost,work_order_id`))[0]

  // THE PO IS ASKED FOR SEPARATELY, and that is not squeamishness.
  // hd_invoices.customer_po_number arrives with migration 157, and selecting a column
  // that does not exist fails the WHOLE request - which, when it was part of the select
  // above, threw and took the rest of the suite with it. Flows P and Q never ran.
  // A missing migration must cost one row in the table, not the run.
  let poColumn = true
  try { await rest('hd_invoices?select=customer_po_number&limit=1') } catch { poColumn = false }
  record(F, 'hd_invoices can store the customer PO', poColumn,
    poColumn ? 'customer_po_number present' : 'ABSENT - apply migration 157')
  const invLines = (invRow?.line_items ?? []) as Array<Record<string, unknown>>
  record(F, 'the stored invoice has all three lines', invLines.length === 3, `${invLines.length}`)
  record(F, 'parts subtotal is 172.80, not 0', Number(invRow?.subtotal_parts) === 172.8,
    String(invRow?.subtotal_parts))
  record(F, 'labor subtotal is 501.75', Number(invRow?.subtotal_labor) === 501.75,
    String(invRow?.subtotal_labor))
  record(F, 'parts_cost sums the BASE cost, not the sell price',
    Number(invRow?.parts_cost) === 128, `${invRow?.parts_cost} (2x4 + 10x12 = 128)`)
  record(F, 'the invoice is linked to the work order', invRow?.work_order_id === woId,
    String(invRow?.work_order_id))

  // The work order should now be invoiced.
  const after = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=status`))[0]
  record(F, 'the work order flipped to invoiced', after?.status === 'invoiced', String(after?.status))

  // ── the convert-once guard (migration 154) ───────────────────────────────
  const second = await api('POST', '/api/hd/invoices', payload)
  await adoptSmokeCustomer(second.json.customer_id)
  // Track it before asserting. If the guard is missing this call CREATED a real
  // invoice, and an untracked one is a duplicate left in production - which is how
  // WO-2026-1538 got billed twice in the first place.
  const dupId = String(((second.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
  if (dupId) created.hdInvoices.add(dupId)
  record(F, 'a SECOND invoice for the same work order is REFUSED',
    second.status === 409,
    second.status === 201
      // Named, because the guard is the INDEX and not an if-statement. A 201 here does
      // not mean the route lost its check; it means the index is not in the database.
      ? '-> 201: hd_invoices_one_per_work_order is ABSENT - apply migration 154'
      : `-> ${second.status}`)
  record(F, 'and the refusal names the invoice that already exists',
    typeof second.json.error === 'string' && String(second.json.error).includes('already billed'),
    String(second.json.error ?? '').slice(0, 70) || 'no refusal to name - see the row above')
  const count = await rest(`hd_invoices?work_order_id=eq.${woId}&select=id`)
  record(F, 'STILL exactly one invoice for that work order', count.length === 1, `${count.length}`)

  // And the converter itself refuses to re-assemble.
  const rebuilt = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  record(F, 'the converter also reports it as already invoiced',
    rebuilt.status === 409 && rebuilt.json.already_invoiced === true, `-> ${rebuilt.status}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// P  HD QUOTE SEND
// ─────────────────────────────────────────────────────────────────────────────
//
// The approval page existed and nothing could reach it. This drives the door:
// the preview mints a link WITHOUT claiming a send, the real send records one, and
// the link a customer would tap actually renders.
//
// The preview assertion is the one that matters most. The LD routes bumped
// times_sent for merely opening a Copy Link tab, which is how quotes nobody
// received came to read "sent 3x", and the fix is only real if "asked for a link"
// and "sent it" stay different states.
async function flowP(): Promise<void> {
  const F = 'P hd quote send'

  const made = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} hd send`,
    customer_phone: '+15555550155',
    unit_manufacturer: 'Thermo King',
    unit_model: 'Precedent S-600',
    complaint: `${MARK} - send path`,
    status: 'draft',
    labor_rate: 142,
    subtotal_labor: 284,
    subtotal_parts: 0,
    total: 284,
    line_items: [
      { id: 'zz-p1', type: 'labor', description: `${MARK} labor`, mobile_hours: 2, amount: 284 },
    ],
  })
  await adoptSmokeCustomer(made.json.customer_id)
  if (made.status === 404) {
    console.log('  note  /api/hd/quotes answered 404 - HD quote routes are NOT PROMOTED; flow P did not run.')
    return
  }
  if (!record(F, 'a draft HD quote can be created', made.status === 201, `-> ${made.status}`)) return

  const quote = (made.json.quote ?? {}) as Record<string, unknown>
  const quoteId = String(quote.id ?? '')
  created.hdQuotes.add(quoteId)

  // A DRAFT must start with no token. If it already had one the preview assertion
  // below would pass without the preview having done anything.
  record(F, 'a draft starts with no public link', !quote.public_token,
    quote.public_token ? 'already had one' : 'none, as expected')

  // ── the preview: a link, and no claim that anything was sent ─────────────
  const prev = await api('POST', `/api/hd/quotes/${quoteId}/send`, { method: 'link', preview: true })
  if (prev.status === 404) {
    console.log('  note  the HD quote send route is NOT PROMOTED yet; flow P stopped here.')
    record(F, 'the send route answers', false, '404 - not deployed to this target')
    return
  }
  const prevUrl = String(prev.json.url ?? '')
  if (!record(F, 'the preview returns an approval link',
    prev.status === 200 && prevUrl.includes('/hd/quote/'), prevUrl || `-> ${prev.status}`)) return

  const afterPreview = (await rest<Record<string, unknown>>(
    `hd_quotes?id=eq.${quoteId}&select=status,public_token`))[0]
  const token = String(afterPreview?.public_token ?? '')
  record(F, 'the preview PERSISTED the token, so the link is not dead',
    token.length >= 16 && prevUrl.endsWith(token), token ? `${token.slice(0, 8)}...` : 'NOT SAVED')
  record(F, 'and the preview did NOT mark the quote sent',
    afterPreview?.status === 'draft', String(afterPreview?.status))

  // Migration 155 holds the send history. Checked on its own so a missing column is
  // reported as the migration it is, not as a broken send.
  let historyColumns = true
  try { await rest('hd_quotes?select=sent_count,sent_at,last_sent_at&limit=1') } catch { historyColumns = false }
  record(F, 'hd_quotes has its send-history columns', historyColumns,
    historyColumns ? 'sent_at, last_sent_at, sent_count' : 'ABSENT - apply migration 155')

  if (historyColumns) {
    const counted = (await rest<Record<string, unknown>>(
      `hd_quotes?id=eq.${quoteId}&select=sent_count,sent_at`))[0]
    record(F, 'the preview did not move the counter',
      Number(counted?.sent_count ?? 0) === 0 && !counted?.sent_at,
      `sent_count ${counted?.sent_count}, sent_at ${counted?.sent_at}`)
  }

  // ── the real send ────────────────────────────────────────────────────────
  // 'link' deliberately: the tech asked for the link to hand over, which IS a
  // delivery, and it needs no Twilio or Resend credentials to be a true test.
  const sent = await api('POST', `/api/hd/quotes/${quoteId}/send`, { method: 'link' })
  if (!record(F, 'sending the link succeeds', sent.status === 200 && sent.json.sent === true,
    `-> ${sent.status}, sent ${String(sent.json.sent)}`)) return

  const afterSend = (await rest<Record<string, unknown>>(
    `hd_quotes?id=eq.${quoteId}&select=status,public_token`))[0]
  record(F, 'the quote is now sent', afterSend?.status === 'sent', String(afterSend?.status))
  record(F, 'and the token did NOT rotate', afterSend?.public_token === token,
    afterSend?.public_token === token ? 'same link' : 'ROTATED - a link already texted would be dead')

  if (historyColumns) {
    const hist = (await rest<Record<string, unknown>>(
      `hd_quotes?id=eq.${quoteId}&select=sent_count,sent_at,last_sent_at`))[0]
    record(F, 'the send recorded itself once',
      Number(hist?.sent_count) === 1 && !!hist?.sent_at && !!hist?.last_sent_at,
      `sent_count ${hist?.sent_count}, sent_at ${hist?.sent_at ? 'set' : 'null'}`)
  }

  // ── the link a customer would tap ────────────────────────────────────────
  const pub = await fetch(`${BASE}/hd/quote/${token}`, { redirect: 'follow' })
  const finalPath = new URL(pub.url).pathname
  record(F, 'the approval page renders from the sent link',
    pub.ok && finalPath.startsWith('/hd/quote/'),
    pub.ok ? `-> 200 at ${finalPath}` : `-> ${pub.status} at ${finalPath}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Q  HD QUOTE -> WORK ORDER, FROM THE SHOP SIDE
// ─────────────────────────────────────────────────────────────────────────────
//
// The customer's own route is flow N. This is the one the tech uses when the
// customer said yes on the phone, and the thing under test is that it REFUSES to
// open a job nobody authorized, then records the verbal approval truthfully when
// told to.
async function flowQ(): Promise<void> {
  const F = 'Q hd quote->wo'

  // Terms no Settings page holds, so "the work order carried the quote's terms"
  // cannot be confused with "it re-read Settings and happened to agree".
  //
  // TWO DECIMALS ON THE TAX, deliberately. The first version of this used 5.375 and
  // the check failed reading back 5.38 - hd_work_orders.tax_percent stores two
  // decimal places, so the column cannot hold a third. That was the TEST being wrong
  // about the app, not the app being wrong: nothing in the product offers a tax rate
  // with three decimals. Corrected rather than loosened - the value is still one no
  // Settings page holds, so it still proves the terms travelled.
  const RATE = 151.75
  const TAX = 6.37

  const made = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} verbal approval`,
    customer_phone: '+15555550166',
    unit_manufacturer: 'Carrier Transicold',
    unit_model: 'Vector 8600',
    complaint: `${MARK} - verbal path`,
    status: 'draft',
    labor_rate: RATE,
    labor_hours: 2,
    tax_rate: TAX,
    tax_amount: 12.5,
    subtotal_labor: 303.5,
    subtotal_parts: 80,
    total: 396,
    parts_markup_percent: 30,
    travel_hours: 1, travel_rate: 105, travel_amount: 105,
    line_items: [
      { id: 'zz-q1', type: 'labor', description: `${MARK} labor`, mobile_hours: 2, amount: 303.5 },
      { id: 'zz-q2', type: 'part', description: `${MARK} belt`, part_number: 'ZZ-BELT',
        quantity: 1, unit_cost: 61.54, unit_price: 80, amount: 80 },
    ],
  })
  await adoptSmokeCustomer(made.json.customer_id)
  if (made.status === 404) {
    console.log('  note  /api/hd/quotes answered 404 - not promoted; flow Q did not run.')
    return
  }
  if (!record(F, 'a draft HD quote can be created', made.status === 201, `-> ${made.status}`)) return

  const quote = (made.json.quote ?? {}) as Record<string, unknown>
  const quoteId = String(quote.id ?? '')
  created.hdQuotes.add(quoteId)

  // ── it must REFUSE an unapproved quote ──────────────────────────────────
  const refused = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, {})
  if (refused.status === 404) {
    console.log('  note  the HD quote->work order route is NOT PROMOTED yet; flow Q stopped here.')
    record(F, 'the convert route answers', false, '404 - not deployed to this target')
    return
  }
  record(F, 'converting an UNAPPROVED quote is refused',
    refused.status === 422 && refused.json.reason === 'not_approved',
    `-> ${refused.status}, reason ${String(refused.json.reason)}`)

  const none = await rest(`hd_work_orders?quote_id=eq.${quoteId}&select=id`)
  none.forEach(w => created.hdWorkOrders.add(String((w as Record<string, unknown>).id)))
  record(F, 'and it created NO work order', none.length === 0, `${none.length}`)

  // ── the verbal approval, then the conversion ─────────────────────────────
  const PO = 'ZZ-PO-VERBAL-41'
  const conv = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, {
    record_verbal_approval: true, po_number: PO, note: `${MARK} dispatcher authorized by phone`,
  })
  const woNumber = String((conv.json.work_order as Record<string, unknown> | undefined)?.number ?? '')
  if (!record(F, 'a recorded verbal approval converts it',
    conv.status === 200 && !!woNumber, `-> ${conv.status} ${woNumber}`)) return

  const stamped = (await rest<Record<string, unknown>>(
    `hd_quotes?id=eq.${quoteId}&select=status,approved_at,approval_method,customer_po_number`))[0]
  record(F, 'the quote is approved', stamped?.status === 'approved', String(stamped?.status))
  record(F, "the method is recorded as 'verbal', not as a customer tap",
    stamped?.approval_method === 'verbal', String(stamped?.approval_method))
  record(F, 'approved_at is stamped', !!stamped?.approved_at, String(stamped?.approved_at))
  record(F, 'the PO given on the phone is recorded',
    stamped?.customer_po_number === PO, String(stamped?.customer_po_number))

  const wos = await rest<Record<string, unknown>>(
    `hd_work_orders?quote_id=eq.${quoteId}&select=id,work_order_number,labor_rate,tax_percent,authorized_at,authorization_method,customer_po_number,travel_amount`)
  wos.forEach(w => created.hdWorkOrders.add(String(w.id)))
  if (!record(F, 'exactly ONE work order exists for the quote', wos.length === 1,
    `${wos.length}${wos.length ? ': ' + wos.map(w => w.work_order_number).join(', ') : ''}`)) return
  const wo = wos[0]

  record(F, "the work order carries the QUOTE's rate and tax, not a setting",
    Number(wo.labor_rate) === RATE && Number(wo.tax_percent) === TAX,
    `rate ${wo.labor_rate}, tax ${wo.tax_percent}`)
  record(F, 'the travel the customer agreed to travelled with it',
    Number(wo.travel_amount) === 105, String(wo.travel_amount))
  record(F, 'the authorization record is the verbal one, with the PO',
    !!wo.authorized_at && wo.authorization_method === 'verbal' && wo.customer_po_number === PO,
    `${wo.authorization_method} / ${wo.customer_po_number}`)

  const lines = await rest(`hd_work_order_line_items?work_order_id=eq.${wo.id}&select=id,type`)
  record(F, 'both quote lines landed on the work order',
    lines.length === 2 &&
    lines.filter(l => (l as Record<string, unknown>).type === 'part').length === 1,
    `${lines.length} lines`)

  // ── convert once, enforced by the index and not by an if-statement ───────
  const again = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, {})
  const againNumber = String((again.json.work_order as Record<string, unknown> | undefined)?.number ?? '')
  record(F, 'converting a second time returns the SAME work order',
    again.status === 200 && againNumber === woNumber, `${againNumber} vs ${woNumber}`)
  const still = await rest(`hd_work_orders?quote_id=eq.${quoteId}&select=id`)
  record(F, 'and there is STILL exactly one', still.length === 1, `${still.length}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// R  THE MARKUP IS APPLIED ONCE
// ─────────────────────────────────────────────────────────────────────────────
//
// A part quoted at cost 3.00 with 30% markup, sell 3.90, arrived on the work order
// as cost 3.90 / markup 30 / sell 5.07 - the markup applied twice, because the two
// tables name the same thing differently:
//
//   hd_quotes line_items        unit_cost = the SELL price, unit_cost_base = cost
//   hd_work_order_line_items    unit_cost = cost,           unit_price     = sell
//
// The converter read unit_cost as a cost and wrote it to unit_cost, so the sell
// price went into the cost column and the work order marked it up again. $5.07 is
// what the invoice would have billed for a part approved at $3.90.
//
// THE FIXTURE IS THE SHAPE THE QUOTE FORM ACTUALLY WRITES - type 'parts', the sell
// in unit_cost, the cost in unit_cost_base - copied from addPartsItem in
// src/app/hd/quotes/new/page.tsx. Flow N's older part fixture used type 'part' with
// unit_cost as a cost, which is not a shape the product produces; a test built on
// an invented shape cannot catch a bug about the real one.
async function flowR(): Promise<void> {
  const F = 'R markup once'

  // The numbers from the report, unchanged, because they are the ones that showed
  // the bug: 3.00 at 30% is 3.90, and 3.90 at 30% is 5.07.
  const COST = 3.00
  const MARKUP = 30
  const SELL = 3.90
  const DOUBLED = 5.07

  const made = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} markup once`,
    customer_phone: '+15555550144',
    unit_manufacturer: 'Thermo King',
    unit_model: 'Precedent C-600',
    unit_serial: 'ZZ-MARKUP-TEST',
    complaint: `${MARK} - markup applied twice`,
    status: 'draft',
    labor_rate: 135,
    subtotal_labor: 0,
    subtotal_parts: SELL,
    parts_markup_percent: MARKUP,
    tax_rate: 0,
    tax_amount: 0,
    total: SELL,
    line_items: [{
      id: 'zz-r1',
      type: 'parts',
      description: `${MARK} o-ring`,
      part_number: 'ZZ-ORING-3',
      quantity: 1,
      unit_cost: SELL,        // the quote form puts the SELL here
      unit_cost_base: COST,   // ...and the cost here
      markup_percent: MARKUP,
      amount: SELL,
      amount_max: SELL,
    }],
  })
  await adoptSmokeCustomer(made.json.customer_id)
  if (made.status === 404) {
    console.log('  note  /api/hd/quotes answered 404 - not promoted; flow R did not run.')
    return
  }
  if (!record(F, 'a quote with a 3.00 part at 30% can be created', made.status === 201, `-> ${made.status}`)) return

  const quote = (made.json.quote ?? {}) as Record<string, unknown>
  const quoteId = String(quote.id ?? '')
  created.hdQuotes.add(quoteId)
  record(F, 'the quote records the sell price it quoted',
    Number(quote.subtotal_parts) === SELL, `subtotal_parts ${quote.subtotal_parts}`)

  const conv = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, {
    record_verbal_approval: true, note: `${MARK} markup check`,
  })
  if (conv.status === 404) {
    console.log('  note  the HD quote->work order route is NOT PROMOTED yet; flow R stopped here.')
    record(F, 'the convert route answers', false, '404 - not deployed to this target')
    return
  }
  const woId = String((conv.json.work_order as Record<string, unknown> | undefined)?.id ?? '')
  if (!record(F, 'it converts to a work order', conv.status === 200 && !!woId, `-> ${conv.status}`)) return
  created.hdWorkOrders.add(woId)

  const lines = await rest<Record<string, unknown>>(
    `hd_work_order_line_items?work_order_id=eq.${woId}&select=type,part_number,quantity,unit_cost,unit_price,markup_percent,total`)
  const part = lines.find(l => String(l.type) === 'part')
  if (!record(F, 'the part landed on the work order', !!part, `${lines.length} line(s)`)) return

  // THE FOUR THAT MATTER.
  record(F, 'the work order cost is the COST, not the sell price',
    Number(part!.unit_cost) === COST,
    `unit_cost ${part!.unit_cost}${Number(part!.unit_cost) === SELL ? ' - THE SELL PRICE IS IN THE COST COLUMN' : ''}`)
  record(F, 'the sell price is the one the customer approved',
    Number(part!.unit_price) === SELL, `unit_price ${part!.unit_price}`)
  record(F, 'the markup travelled once',
    Number(part!.markup_percent) === MARKUP, `markup ${part!.markup_percent}`)
  record(F, `the line total is ${SELL.toFixed(2)} and NOT ${DOUBLED.toFixed(2)}`,
    Number(part!.total) === SELL,
    `total ${part!.total}${Number(part!.total) === DOUBLED ? ' - the markup was applied twice' : ''}`)

  // And the sum has to equal what the customer agreed to, to the cent.
  const partsTotal = lines
    .filter(l => String(l.type) === 'part')
    .reduce((sum, l) => sum + Number(l.total ?? 0), 0)
  record(F, "the work order's parts total equals the QUOTE's parts subtotal exactly",
    Math.abs(partsTotal - Number(quote.subtotal_parts)) < 0.005,
    `${partsTotal.toFixed(2)} vs quote ${Number(quote.subtotal_parts).toFixed(2)}`)

  // The margin figure the job sheet shows is computed off unit_cost, so it was
  // wrong by exactly the same mistake: 5.07 - 3.90 = 1.17 instead of 0.90.
  const margin = Number(part!.unit_price) * Number(part!.quantity) - Number(part!.unit_cost) * Number(part!.quantity)
  record(F, 'the margin the job sheet would show is sell minus cost',
    Math.abs(margin - (SELL - COST)) < 0.005,
    `${margin.toFixed(2)} (expected ${(SELL - COST).toFixed(2)})`)

  // The unit identity travels. The report asked for this confirmed; the quote
  // records the machine as free text and the work order keeps those same columns.
  const wo = (await rest<Record<string, unknown>>(
    `hd_work_orders?id=eq.${woId}&select=unit_manufacturer,unit_model,unit_serial`))[0]
  record(F, 'the unit model and serial carry from the quote',
    wo?.unit_manufacturer === 'Thermo King' && wo?.unit_model === 'Precedent C-600' && wo?.unit_serial === 'ZZ-MARKUP-TEST',
    `${wo?.unit_manufacturer} / ${wo?.unit_model} / ${wo?.unit_serial}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// S  THE HD QUOTE PICKER SEES HD'S OWN INTEL HUB
// ─────────────────────────────────────────────────────────────────────────────
//
// There are two Intel Hubs and the HD quote form only asked one of them:
//
//   /intel      (LD nav)  customers + vehicles
//   /hd/intel   (HD nav)  hd_fleet_accounts + hd_units
//
// The picker is labelled "Link Intel Hub Customer" and called GET /api/customers,
// the LD table, so a fleet account entered in HD's own Intel Hub could not be
// selected on an HD quote at all. Live proof at the time: "brock fleeman test" with
// unit test001 / Thermo King / s-600 existed as an hd_fleet_account and was
// unreachable from the quote form.
//
// Drives the two endpoints the picker now calls, including the unit it carries.
async function flowS(): Promise<void> {
  const F = 'S hd intel picker'

  // THE ROWS ARE ARRANGED DIRECTLY, and that is not a shortcut hiding a missing
  // test. There is NO API route that creates a fleet account or a unit: both are
  // server actions inside the page files (src/app/hd/fleet-accounts/page.tsx and
  // fleet-units/page.tsx), which a suite driving HTTP cannot post a form to. What is
  // under test here is the PICKER'S READ PATH - the two search endpoints the quote
  // form now calls - so the account and its unit are arranged state, with the same
  // columns those server actions write. Same reasoning as flow O's seeded terms.
  const name = `${MARK} fleet picker`
  const madeAccount = await fetch(`${SUPA}/rest/v1/hd_fleet_accounts`, {
    method: 'POST',
    headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({
      user_id:       OWNER,
      fleet_name:    name,
      contact_name:  `${MARK} dispatcher`,
      contact_phone: '+15555550133',
      address:       '123 Sesame St, Winston-Salem, NC 27103',
    }),
  })
  if (!record(F, 'a fleet account exists to find', madeAccount.ok, `-> ${madeAccount.status}`)) {
    console.log(`        ${(await madeAccount.text()).slice(0, 140)}`)
    return
  }
  const accountId = String(((await madeAccount.json()) as Record<string, unknown>[])[0]?.id ?? '')
  if (!record(F, 'the fleet account has an id', !!accountId, accountId || 'none')) return
  created.fleetAccounts.add(accountId)

  // A unit on it, which is what the picker is supposed to carry onto the quote.
  const madeUnit = await fetch(`${SUPA}/rest/v1/hd_units`, {
    method: 'POST',
    headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({
      user_id:          OWNER,
      fleet_account_id: accountId,
      unit_number:      'ZZ-UNIT-1',
      manufacturer:     'Thermo King',
      model:            'S-600',
      serial_number:    'ZZSERIAL0001',
      status:           'active',
    }),
  })
  const unitId = madeUnit.ok
    ? String(((await madeUnit.json()) as Record<string, unknown>[])[0]?.id ?? '')
    : ''
  if (unitId) created.fleetUnits.add(unitId)
  record(F, 'a unit exists on that account', madeUnit.ok && !!unitId, `-> ${madeUnit.status}`)

  // ── THE SEARCH THE PICKER RUNS ───────────────────────────────────────────
  const found = await api('GET', `/api/hd/fleet-accounts?search=${encodeURIComponent('fleet picker')}&limit=8`)
  if (found.status === 404) {
    console.log('  note  the fleet-accounts search is NOT PROMOTED yet; flow S stopped here.')
    record(F, 'the fleet account search answers', false, '404 - not deployed to this target')
    return
  }
  const accounts = (found.json.fleet_accounts ?? []) as Array<Record<string, unknown>>
  if (!record(F, 'searching by fleet name finds it',
    found.status === 200 && accounts.some(a => String(a.fleet_name) === name),
    found.status === 200
      ? `${accounts.length} hit(s)${accounts.some(a => String(a.fleet_name) === name) ? '' : ' - NOT including it; the search param may be ignored'}`
      : `-> ${found.status}`)) return

  // Its contact details have to come back, or the picker has nothing to fill with.
  const hit = accounts.find(a => String(a.fleet_name) === name)!
  record(F, 'the hit carries the contact and address to fill from',
    String(hit.contact_phone ?? '') === '+15555550133' && String(hit.address ?? '').includes('Sesame'),
    `${hit.contact_phone} / ${String(hit.address ?? '').slice(0, 30)}`)

  // ── THE UNIT IT CARRIES ──────────────────────────────────────────────────
  const units = await api('GET', `/api/hd/fleet-units?fleet_account_id=${accountId}&limit=50`)
  const unitRows = (units.json.units ?? []) as Array<Record<string, unknown>>
  record(F, "the account's units load for the quote form",
    units.status === 200 && unitRows.length === 1,
    `${unitRows.length} unit(s)`)
  if (unitRows.length === 1) {
    const u = unitRows[0]
    record(F, 'the unit carries manufacturer, model and serial',
      u.manufacturer === 'Thermo King' && u.model === 'S-600' && u.serial_number === 'ZZSERIAL0001',
      `${u.manufacturer} / ${u.model} / ${u.serial_number}`)
  }

  // ── AND THE LD SIDE STILL SEARCHES BY COMPANY ────────────────────────────
  //
  // The same picker queries /api/customers too, and company_name was missing from
  // that search - so a customer known only by the name on the truck could not be
  // found. Driven through a real customer because this is the field HD documents
  // populate via logHDCustomer.
  const company = `${MARK} Hauling Co`
  const cust = await api('POST', '/api/customers', {
    first_name: `${MARK}`,
    last_name:  'picker-company',
    company_name: company,
    phone: '+15555550134',
  })
  const custId = String(((cust.json.customer ?? {}) as Record<string, unknown>).id ?? '')
  if (custId) created.customers.add(custId)
  if (record(F, 'a customer with a company name can be created',
    (cust.status === 201 || cust.status === 200) && !!custId, `-> ${cust.status}`)) {
    const byCompany = await api('GET', `/api/customers?search=${encodeURIComponent('Hauling')}&limit=8`)
    const rows = (byCompany.json.customers ?? []) as Array<Record<string, unknown>>
    record(F, 'searching the COMPANY name finds the customer',
      rows.some(r => String(r.id) === custId),
      rows.some(r => String(r.id) === custId)
        ? `${rows.length} hit(s)`
        : 'not found - company_name is not in the search')
    record(F, 'and the hit returns company_name to display',
      rows.some(r => String(r.id) === custId && String(r.company_name ?? '') === company),
      String(rows.find(r => String(r.id) === custId)?.company_name ?? '(absent)'))
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// T  THE FLEET LINK, UNIT NUMBER AND PAYMENT TERMS CARRY quote -> wo -> invoice
// ─────────────────────────────────────────────────────────────────────────────
//
// Picking a fleet account filled the quote's fields and threw the link away, the
// quote had no box for the fleet's unit number, the work order's Inspections block
// said "No unit" under a Unit that named one, and a Net 30 quote became a "Due on
// receipt" invoice because the convert payload carried no terms and hd_invoices'
// column DEFAULT stepped in. Migration 158.
//
// THE QUOTE BODY IS THE SHAPE THE FORM SENDS (handleSave in
// src/app/hd/quotes/new/page.tsx), and the labor line is copied key for key from a
// real row, Q-2026-0008 - not an assumed shape.
//
// The fleet account and unit are arranged directly for the reason flow S gives:
// there is no API route that creates either.
/**
 * Saving an HD quote runs logHDCustomer, which creates (or matches, by phone) a
 * `customers` row - a row this run made and must delete. Taken into the cleanup ONLY
 * when it carries the marker, so a match against a real customer is never deleted.
 */
async function adoptSmokeCustomer(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !id) return
  const c = (await rest<Record<string, unknown>>(
    `customers?id=eq.${id}&select=first_name,company_name`))[0]
  if (c && (String(c.first_name ?? '').startsWith(MARK) || String(c.company_name ?? '').startsWith(MARK))) {
    created.customers.add(id)
  }
}

async function flowT(): Promise<void> {
  const F = 'T carry links'

  const fleetName = `${MARK} carry fleet`
  const acct = await fetch(`${SUPA}/rest/v1/hd_fleet_accounts`, {
    method: 'POST',
    headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, fleet_name: fleetName, contact_phone: '+15555550188', address: '9 Yard Rd' }),
  })
  const accountId = acct.ok ? String(((await acct.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (accountId) created.fleetAccounts.add(accountId)
  if (!record(F, 'a fleet account is arranged', !!accountId, `-> ${acct.status}`)) return

  const UNIT_NO = 'ZZ-UNIT-T7'
  const SERIAL  = 'ZZSERIALT007'
  const unit = await fetch(`${SUPA}/rest/v1/hd_units`, {
    method: 'POST',
    headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({
      user_id: OWNER, fleet_account_id: accountId, unit_number: UNIT_NO,
      // year 2017 on the RECORD, 2018 on the quote below: the work order must show the
      // quote's (WO-2026-1563 printed the record's year over the document's).
      manufacturer: 'Thermo King', model: 'S-600', year: 2017, serial_number: SERIAL, status: 'active',
    }),
  })
  const unitId = unit.ok ? String(((await unit.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (unitId) created.fleetUnits.add(unitId)
  if (!record(F, 'a unit is arranged on it', !!unitId, `-> ${unit.status}`)) return

  // The quote form renders the new box. Rendered HTML, not source.
  const form = await page('/hd/quotes/new')
  record(F, 'the quote form renders a Unit Number field',
    !!form && form.text.includes('Unit Number'), !form ? 'page did not load' : form.text.includes('Unit Number') ? 'label renders' : 'label absent')

  // Real labor line, Q-2026-0008, at 1.0 h x $135.
  const laborLine = {
    id: 'zz-t1', type: 'labor', amount: 135, quantity: 0, unit_cost: 0, amount_max: 135,
    book_hours: 0, description: `${MARK} carry labor`, part_number: '', mobile_hours: 1,
    book_hours_max: 0, recharge_added: false, mobile_hours_max: 1, requires_refrigeration: false,
  }
  const quoteBody = (name: string, extra: Record<string, unknown>) => ({
    company_name: name, customer_name: name, customer_phone: '+15555550188', customer_email: null,
    customer_id: null, address_line1: '9 Yard Rd', address_line2: null, city: null, state: null, zip: null,
    has_corp_address: false, payment_terms: 'net30',
    unit_manufacturer: 'Thermo King', unit_model: 'S-600', unit_year: null,
    complaint: `${MARK} carry`, diagnosis: `${MARK} carry`,
    line_items: [laborLine], labor_rate: 135, subtotal_labor: 135, subtotal_parts: 0,
    diagnostic_fee: 0, road_call_fee: 0, tax_rate: 0, tax_amount: 0, total: 135,
    notes: null, valid_until: null, customer_po_number: null, status: 'draft',
    ...extra,
  })

  // ── LINKED: a fleet account and its unit were picked ─────────────────────
  // The CUSTOMER name differs from the fleet name on purpose: if they matched, "the
  // page shows the fleet name" would pass off the customer line with Fleet still "—".
  const made = await api('POST', '/api/hd/quotes', quoteBody(`${MARK} carry customer`, {
    fleet_account_id: accountId, unit_id: unitId, unit_number: UNIT_NO, unit_serial: SERIAL,
    unit_year: '2018',
  }))
  const quoteId = String(((made.json.quote ?? {}) as Record<string, unknown>).id ?? '')
  if (quoteId) created.hdQuotes.add(quoteId)
  await adoptSmokeCustomer(made.json.customer_id)
  if (!record(F, 'a linked quote saves', made.status === 201 && !!quoteId, `-> ${made.status} ${String(made.json.error ?? '')}`)) return

  const q = (await rest<Record<string, unknown>>(
    `hd_quotes?id=eq.${quoteId}&select=fleet_account_id,unit_id,unit_number,payment_terms`))[0] ?? {}
  record(F, 'the quote STORES the fleet link and unit (158)',
    q.fleet_account_id === accountId && q.unit_id === unitId,
    `fleet ${q.fleet_account_id ?? 'null'}, unit ${q.unit_id ?? 'null'}`)
  record(F, 'the quote stores the unit number', q.unit_number === UNIT_NO, String(q.unit_number))

  const conv = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, {
    record_verbal_approval: true, note: `${MARK} carry`,
  })
  const wos = await rest<Record<string, unknown>>(
    `hd_work_orders?quote_id=eq.${quoteId}&select=id,fleet_account_id,unit_id,unit_number,payment_terms`)
  wos.forEach(w => created.hdWorkOrders.add(String(w.id)))
  if (!record(F, 'the quote converts to one work order', conv.status === 200 && wos.length === 1,
    `-> ${conv.status}, ${wos.length} wo`)) return
  const wo = wos[0]
  record(F, 'the work order carries the fleet link', wo.fleet_account_id === accountId, String(wo.fleet_account_id))
  record(F, 'the work order carries the unit link', wo.unit_id === unitId, String(wo.unit_id))
  record(F, 'the work order carries the unit number', wo.unit_number === UNIT_NO, String(wo.unit_number))
  record(F, 'the work order carries the payment terms', wo.payment_terms === 'net30', String(wo.payment_terms))

  const woPage = await page(`/hd/work-orders/${wo.id}`)
  if (record(F, 'the linked work order renders', !!woPage, woPage ? 'loaded' : 'did not load')) {
    record(F, 'Fleet shows the fleet name, not a dash', woPage!.text.includes(fleetName), woPage!.text.includes(fleetName) ? fleetName : 'fleet name absent')
    record(F, 'the unit number shows beside the unit', woPage!.text.includes(UNIT_NO), woPage!.text.includes(UNIT_NO) ? UNIT_NO : 'unit number absent')
    record(F, "the unit year is the QUOTE's (2018), not the unit record's (2017)",
      woPage!.text.includes('(2018)') && !woPage!.text.includes('(2017)'),
      woPage!.text.includes('(2017)') ? 'the record year 2017 renders' : woPage!.text.includes('(2018)') ? '2018' : 'no year renders')
    record(F, 'no "No unit on this work order" under a linked unit',
      !woPage!.text.includes('No unit on this work order'),
      woPage!.text.includes('No unit on this work order') ? 'the note still renders' : 'absent')
  }

  // ── TO THE INVOICE, the way WorkOrderDetail does it ──────────────────────
  const built = await api('GET', `/api/hd/work-orders/${wo.id}/convert`)
  const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
  if (record(F, 'the work order builds an invoice payload', built.status === 200 && !!payload.customer_name,
    `-> ${built.status} ${String(built.json.error ?? '')}`)) {
    const inv = await api('POST', '/api/hd/invoices', payload)
    await adoptSmokeCustomer(inv.json.customer_id)
    const invId = String(((inv.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
    if (invId) created.hdInvoices.add(invId)
    if (record(F, 'the invoice is created', !!invId, `-> ${inv.status} ${String(inv.json.error ?? '')}`)) {
      const i = (await rest<Record<string, unknown>>(
        `hd_invoices?id=eq.${invId}&select=fleet_account_id,unit_id,unit_number,payment_terms,unit_year`))[0] ?? {}
      record(F, 'the invoice terms are the QUOTE\'s, not "Due on receipt"', i.payment_terms === 'net30', String(i.payment_terms))
      record(F, 'the invoice carries the fleet link', i.fleet_account_id === accountId, String(i.fleet_account_id))
      record(F, 'the invoice carries the unit number', i.unit_number === UNIT_NO, String(i.unit_number))
      record(F, "the invoice carries the quote's unit year", i.unit_year === '2018', String(i.unit_year))
      const invPage = await page(`/hd/invoices/${invId}`)
      record(F, 'the invoice page reads Net 30',
        !!invPage && invPage.text.includes('Net 30') && !invPage.text.includes('Due on receipt'),
        !invPage ? 'did not load' : invPage.text.includes('Net 30') && !invPage.text.includes('Due on receipt') ? 'Net 30' : 'terms text wrong')
    }
  }

  // ── UNLINKED: the unit typed as text, serial matching no shop unit ───────
  const typed = await api('POST', '/api/hd/quotes', quoteBody(`${MARK} carry typed`, {
    unit_serial: 'ZZ-NOMATCH-T7', unit_number: 'ZZ-TYPED-7',
  }))
  const typedId = String(((typed.json.quote ?? {}) as Record<string, unknown>).id ?? '')
  if (typedId) created.hdQuotes.add(typedId)
  await adoptSmokeCustomer(typed.json.customer_id)
  if (!record(F, 'a typed-unit quote saves', typed.status === 201 && !!typedId, `-> ${typed.status}`)) return
  await api('POST', `/api/hd/quotes/${typedId}/work-order`, { record_verbal_approval: true, note: `${MARK} typed` })
  const tWos = await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${typedId}&select=id,unit_id,fleet_account_id`)
  tWos.forEach(w => created.hdWorkOrders.add(String(w.id)))
  if (!record(F, 'the typed quote converts', tWos.length === 1, `${tWos.length} wo`)) return
  // Corrected Nov 23, 2026 - the old assertion (unit and fleet both null) was wrong about the
  // app once a saved document puts its typed customer and unit into Intel Hub
  // (lib/hd/document-links). What must still hold is the point of the check: nothing is
  // GUESSED. The serial matches no unit, so the typed quote is not put on this flow's
  // existing unit ZZ-UNIT-T7 - it gets its OWN unit, ZZ-TYPED-7, on its own new customer.
  const tUnit = tWos[0].unit_id
    ? (await rest<{ unit_number: string; fleet_account_id: string | null }>(`hd_units?id=eq.${String(tWos[0].unit_id)}&select=unit_number,fleet_account_id`))[0]
    : null
  const tFleet = tWos[0].fleet_account_id
    ? (await rest<{ fleet_name: string }>(`hd_fleet_accounts?id=eq.${String(tWos[0].fleet_account_id)}&select=fleet_name`))[0]
    : null
  record(F, 'a serial matching no unit is never guessed onto one: the typed unit becomes its own, on its own customer',
    tWos[0].unit_id !== unitId && tUnit?.unit_number === 'ZZ-TYPED-7' && tUnit?.fleet_account_id === tWos[0].fleet_account_id &&
    tWos[0].fleet_account_id !== accountId && tFleet?.fleet_name === `${MARK} carry typed`,
    `unit ${tUnit?.unit_number ?? 'none'} on ${tFleet?.fleet_name ?? 'no account'}`)
  const tPage = await page(`/hd/work-orders/${tWos[0].id}`)
  if (record(F, 'the typed work order renders', !!tPage, tPage ? 'loaded' : 'did not load')) {
    // Corrected with the one above: the typed unit is now a linked record, so the page
    // names it as linked - neither "No unit" nor "not linked to a fleet unit record".
    record(F, 'the typed unit shows as a linked unit - no "No unit", no "not linked" note',
      !tPage!.text.includes('No unit on this work order') && !tPage!.text.includes('is not linked to a fleet unit record') && tPage!.text.includes('ZZ-TYPED-7'),
      tPage!.text.includes('No unit on this work order') ? '"No unit" still renders under a named unit'
        : tPage!.text.includes('is not linked to a fleet unit record') ? 'still says not linked' : tPage!.text.includes('ZZ-TYPED-7') ? 'linked' : 'unit number absent')
  }
}

// ── Us: a serial alone never links a unit (Nov 23, 2026) ───────────────────
// Serial 6001241923 documents reading "s-600" were linked to a C-600M on the serial
// alone. Now the serial must match AND the model agree (lib/hd/unit-match), and a refused
// link is reported to the user. Asserted against the deployed routes, on a throwaway unit.
async function flowUnitSerialModel(): Promise<void> {
  const F = 'Us serial + model link'
  const NOTICE = 'A unit with this serial already exists but its model does not match. Pick the unit yourself or add a new one.'
  const SERIAL = `ZZSERIALUS${Date.now().toString(36).toUpperCase()}`
  const unit = await fetch(`${SUPA}/rest/v1/hd_units`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, unit_number: `${MARK}-US`, manufacturer: 'Thermo King', model: 'S-600', serial_number: SERIAL, status: 'active' }),
  })
  const unitId = unit.ok ? String(((await unit.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (unitId) created.fleetUnits.add(unitId)
  if (!record(F, 'a unit (S-600) with a known serial is arranged', !!unitId, `-> ${unit.status}`)) return

  const line = { id: 'zz-us1', type: 'labor', amount: 100, quantity: 0, unit_cost: 0, amount_max: 100, book_hours: 0,
    description: `${MARK} serial link`, part_number: '', mobile_hours: 1, book_hours_max: 0, recharge_added: false,
    mobile_hours_max: 1, requires_refrigeration: false }
  const convert = async (model: string) => {
    const q = await api('POST', '/api/hd/quotes', {
      customer_name: `${MARK} serial link`, customer_phone: '+15555550188', status: 'draft', payment_terms: 'net30',
      unit_manufacturer: 'Thermo King', unit_model: model, unit_serial: SERIAL,
      line_items: [line], labor_rate: 100, subtotal_labor: 100, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 100,
    })
    const quoteId = String(((q.json.quote ?? {}) as Record<string, unknown>).id ?? '')
    if (quoteId) created.hdQuotes.add(quoteId)
    await adoptSmokeCustomer(q.json.customer_id)
    const c = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, { record_verbal_approval: true, note: `${MARK} serial link` })
    const wos = await rest<{ id: string; unit_id: string | null }>(`hd_work_orders?quote_id=eq.${quoteId}&select=id,unit_id`)
    wos.forEach(w => created.hdWorkOrders.add(w.id))
    return { quoteOk: q.status === 201 && !!quoteId, status: c.status, notice: (c.json.work_order as Record<string, unknown> | undefined)?.unit_notice ?? null, wo: wos[0] ?? null }
  }

  // Serial matches, model disagrees (the 6001241923 case): no unit, and the tech is told.
  const bad = await convert('C-600M')
  record(F, 'serial matches but the model disagrees: the work order gets NO unit',
    bad.quoteOk && bad.status === 200 && !!bad.wo && bad.wo.unit_id === null, `-> ${bad.status}, unit ${bad.wo?.unit_id}`)
  record(F, 'and the convert answer carries the notice, word for word', bad.notice === NOTICE, String(bad.notice))

  // Serial matches, model agrees ("Precedent S-600" is an S-600): that unit, no notice.
  const good = await convert('Precedent S-600')
  record(F, 'serial matches and the model agrees: the work order links that unit',
    good.status === 200 && good.wo?.unit_id === unitId && good.notice === null, `-> ${good.status}, unit ${good.wo?.unit_id}, notice ${good.notice}`)

  // The invoice route, from the unlinked work order: still no unit, and it says so.
  if (bad.wo) {
    const built = await api('GET', `/api/hd/work-orders/${bad.wo.id}/convert`)
    const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
    const inv = await api('POST', '/api/hd/invoices', payload)
    await adoptSmokeCustomer(inv.json.customer_id)
    const invRow = (inv.json.invoice ?? {}) as Record<string, unknown>
    if (invRow.id) created.hdInvoices.add(String(invRow.id))
    record(F, 'an invoice whose serial matches but whose model disagrees gets NO unit, and says so',
      inv.status === 201 && invRow.unit_id == null && inv.json.unit_link_notice === NOTICE,
      `-> ${inv.status}, unit ${String(invRow.unit_id)}, notice ${String(inv.json.unit_link_notice)}`)
    // The same invoice typed with the right model links the unit by serial + model.
    const typed = { ...payload, work_order_id: null, unit_model: 'S-600', customer_name: `${MARK} serial link typed` }
    const inv2 = await api('POST', '/api/hd/invoices', typed)
    await adoptSmokeCustomer(inv2.json.customer_id)
    const inv2Row = (inv2.json.invoice ?? {}) as Record<string, unknown>
    if (inv2Row.id) created.hdInvoices.add(String(inv2Row.id))
    record(F, 'an invoice whose serial AND model agree links that unit, with no notice',
      inv2.status === 201 && inv2Row.unit_id === unitId && (inv2.json.unit_link_notice ?? null) === null,
      `-> ${inv2.status}, unit ${String(inv2Row.unit_id)}, notice ${String(inv2.json.unit_link_notice)}`)
  } else {
    record(F, 'an invoice whose serial matches but whose model disagrees gets NO unit, and says so', false, 'no work order to build it from')
  }
}

// ── Ia: a typed customer and unit land in Intel Hub (Nov 23, 2026) ─────────
// Q-2026-0276 -> WO-2026-1584 -> INV-2026-0183 ("test xyz", unit "test 002") created
// neither a fleet account nor a unit. Now saving the document does (lib/hd/document-links):
// found first, created only when nothing matches, never twice.
// ── Fm: the fleet manager dashboard - his own login, his own fleet, his own paper ──
//
// REVISED Nov 23 (Brock): the fleet manager IS the customer. He sees exactly what was
// printed on the invoice he received - and nothing that never was: the shop's parts
// cost, markup, internal notes, any other fleet's data.
//
// Two SMOKE fleets on the owner (A and B), each with units, finished jobs, contact
// details, an open job, and PM / DOT sheets copied from the shape of a real sheet.
// Fleet A's invoiced job carries recognisable PRINTED money (labor 2h x 137.11 =
// 274.22, part 2 x 84.38 = 168.76, diagnostic fee 41.09, travel 120.25, mileage 62.00,
// shop supplies 8.44, discount -25.00, tax 13.29, total 663.05) and recognisable
// MARGIN (supplier cost 61.37 a part, parts_cost 122.74, markup 37.5, an internal
// note). Its other job was never invoiced and carries work order money (731.47 /
// 4321.09) that no paper ever showed him. Fleet B's invoice totals 555.37. A manager
// is invited onto each through the deployed invite route, then the flow reads as each:
//   * he sees his own fleet's units and latest reading - and not the other's. NO PM due,
//     PM alert or anything predictive (Nov 24: that is Fleet Pro): fleet A's unit A1 is
//     set up OVERDUE on purpose, and no page or response may say so
//   * every figure is the one the invoice RECORDED, never the shop's current settings:
//     fleet A's rate (137.11) differs from the owner's hd_labor_rate, and an invoice in
//     INV-2026-0023's shape (recorded 133.33/hr over a line priced at 147.77/hr) prints
//     its hours and amount with NO rate - every printed rate x hours = its line total
//   * the history is newest first with the work order and invoice numbers, the hours
//     AT each visit, comments, work done, parts and the attached sheets; no open job
//   * his invoice's figures ARE there (total, tax, labor, the part price he paid, fees)
//   * parts_cost, markup and internal_notes are absent BY NAME and BY VALUE from every
//     response and page; so is the never-invoiced job's money and fleet B's invoice
//   * his OWN session token reads nothing from hd_* through PostgREST (no back door)
//   * the other fleet's unit and sheet answer 404 / 403
//   * removing the grant ends access on the next request
// Every row, both logins and their profiles are deleted in cleanup().
async function flowFleetManager(): Promise<void> {
  const F = 'Fm fleet manager'
  const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  const run = Date.now().toString(36)
  // Never on any paper he received: the shop's cost and markup, a never-invoiced job's figures.
  const MARGIN = { cost: 61.37, partsCost: 122.74, markup: 37.5, value: 9191.19 }
  const MARGIN_RE = /61\.37|122\.74|\b37\.5\b|9,?191\.19/
  const WO_MONEY = { rate: 731.47, total: 4321.09 }
  const WO_MONEY_RE = /731\.47|4,?321\.09/
  const B_TOTAL_RE = /555\.37/
  // On his invoice, printed: these MUST show.
  const P = { rate: 137.11, labor: 274.22, sell: 84.38, parts: 168.76, fee: 41.09, travel: 120.25, mileage: 62, supplies: 8.44, disc: 25, tax: 13.29, total: 663.05 }
  const CONTACT = { phone: '+15555550142', email: `smoke-contact-${run}@example.com`, addr: `${MARK} 1 Contact Way` }
  const CONTACT_RE = new RegExp(`5555550142|smoke-contact-${run}|1 Contact Way`)
  const ins = async (t: string, row: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    const res = await fetch(`${SUPA}/rest/v1/${t}`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify(row) })
    const j = await res.json().catch(() => null)
    if (!res.ok || !Array.isArray(j)) { console.log(`    insert ${t} -> ${res.status} ${JSON.stringify(j).slice(0, 200)}`); return null }
    return j[0] as Record<string, unknown>
  }

  // ── the two fleets ──
  const fleetA = await ins('hd_fleet_accounts', { user_id: OWNER, fleet_name: `${MARK} fm A ${run}`, contact_name: `${MARK} Contact A`, contact_phone: CONTACT.phone, contact_email: CONTACT.email, address: CONTACT.addr })
  const fleetB = await ins('hd_fleet_accounts', { user_id: OWNER, fleet_name: `${MARK} fm B ${run}`, contact_name: `${MARK} Contact B`, contact_phone: CONTACT.phone, contact_email: CONTACT.email, address: CONTACT.addr })
  for (const f of [fleetA, fleetB]) if (f) created.fleetAccounts.add(String(f.id))
  const A = String(fleetA?.id ?? ''), B = String(fleetB?.id ?? '')
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10)
  const unit = async (fleet: string, no: string, extra: Record<string, unknown>) => {
    const u = await ins('hd_units', { user_id: OWNER, fleet_account_id: fleet, unit_number: no, manufacturer: 'Thermo King', model: 'S-600',
      serial_number: `ZZSERIALFM${run}${no.slice(-2)}`.toUpperCase(), year: 2019, status: 'active', estimated_value: MARGIN.value, ...extra })
    if (u) created.fleetUnits.add(String(u.id))
    return u
  }
  const a1 = A ? await unit(A, `ZZ-FM-${run}-A1`, { total_hours: 9800, next_pm_due_hours: 9850, last_pm_date: '2025-06-01', last_pm_type: 'a_service' }) : null
  const a2 = A ? await unit(A, `ZZ-FM-${run}-A2`, { total_hours: 9000, next_pm_due_hours: 20000, last_pm_date: tenDaysAgo }) : null
  const b1 = B ? await unit(B, `ZZ-FM-${run}-B1`, { total_hours: 5000 }) : null
  if (!record(F, 'two SMOKE fleets with units are set up', !!(a1 && a2 && b1))) return
  const A1 = String(a1!.id), A2 = String(a2!.id), B1 = String(b1!.id)

  // ── finished jobs carrying money, an open job, sheets ──
  const wo = async (fleet: string, u: string, n: string, extra: Record<string, unknown>) => {
    const w = await ins('hd_work_orders', { user_id: OWNER, fleet_account_id: fleet, unit_id: u, work_order_number: `${MARK}-FM-${run}-${n}`, customer_name: `${MARK} fm customer`,
      customer_phone: CONTACT.phone, address_line1: CONTACT.addr, labor_rate: WO_MONEY.rate, total_amount: WO_MONEY.total,
      parts_markup_percent: MARGIN.markup, internal_notes: `${MARK} internal note`, ...extra })
    if (w) created.hdWorkOrders.add(String(w.id))
    return w
  }
  const woOld = await wo(A, A1, 'OLD', { status: 'completed', completed_at: '2025-06-01T15:00:00Z', unit_hours: 7000, service_requests: `${MARK} A-service PM`, comments: `${MARK} did the PM` })
  const woNew = await wo(A, A1, 'NEW', { status: 'invoiced', completed_at: '2026-10-02T15:00:00Z', unit_hours: 9800, vehicle_odometer: 123000, service_requests: `${MARK} not cooling`, comments: `${MARK} belt glazed` })
  const woOpen = await wo(A, A1, 'OPEN', { status: 'open', service_requests: `${MARK} OPEN JOB not history`, unit_hours: 9811 })
  const woB = await wo(B, B1, 'B', { status: 'completed', completed_at: '2026-09-01T15:00:00Z', unit_hours: 5000, service_requests: `${MARK} FLEET B JOB`, comments: `${MARK} fleet B comments` })
  const line = await ins('hd_work_order_line_items', { work_order_id: woOld?.id, type: 'part', part_number: '11-9959', description: `${MARK} oil filter`, quantity: 3,
    unit_cost: MARGIN.cost, unit_price: WO_MONEY.rate, markup_percent: MARGIN.markup, total: WO_MONEY.total, sort_order: 1 })
  await ins('hd_work_order_line_items', { work_order_id: woOld?.id, type: 'labor', description: `${MARK} PM labor`, quantity: 2, unit_cost: WO_MONEY.rate, unit_price: WO_MONEY.rate, total: WO_MONEY.total, sort_order: 0 })
  // The invoice in the shape lib/hd/wo-to-invoice writes: on an INVOICE line unit_cost is
  // the price the customer pays and unit_cost_base the shop's cost; labor carries its
  // hours in mobile_hours with quantity and unit_cost pinned to 0.
  const WO_NUMBER = `${MARK}-FM-${run}-NEW`, INV_NUMBER = `${MARK}-FM-${run}`
  const inv = woNew ? await ins('hd_invoices', { user_id: OWNER, fleet_account_id: A, unit_id: A1, work_order_id: woNew.id, invoice_number: INV_NUMBER, work_order_number: WO_NUMBER, status: 'sent',
    customer_name: `${MARK} fm customer`, customer_email: CONTACT.email, customer_phone: CONTACT.phone, address_line1: CONTACT.addr,
    labor_rate: P.rate, subtotal_labor: P.labor, subtotal_parts: P.parts, diagnostic_fee: P.fee,
    travel_hours: 1.25, travel_rate: 96.2, travel_amount: P.travel, mileage_miles: 31, mileage_rate: 2, mileage_amount: P.mileage, shop_supplies_fee: P.supplies, shop_supplies_percent_applied: 5,
    discount: { version: 1, type: 'flat', value: P.disc, scope: 'document', amount: P.disc, labor_amount: 0, parts_amount: 0, subtotal_before: 674.76, tax_before: 0 },
    tax_breakdown: { version: 1, parts: { base: 177.2, rate: 7.5, amount: P.tax, taxed: true }, labor: { base: 394.47, rate: 0, amount: 0, taxed: false } },
    tax_amount: P.tax, tax_rate: 7.5, total: P.total, parts_cost: MARGIN.partsCost, parts_sell: P.parts, parts_markup_percent: MARGIN.markup,
    internal_notes: `${MARK} internal note`, unit_hours: 9800, vehicle_odometer: 123000, complaint: `${MARK} not cooling`, diagnosis: `${MARK} replaced the belt`,
    line_items: [
      { id: 'zz-fm-1', type: 'parts', part_number: '78-1968', description: `${MARK} belt`, quantity: 2, unit_cost: P.sell, unit_cost_base: MARGIN.cost, markup_percent: MARGIN.markup, amount: P.parts, mobile_hours: 0 },
      { id: 'zz-fm-2', type: 'labor', description: `${MARK} belt labor`, quantity: 0, unit_cost: 0, mobile_hours: 2, amount: P.labor },
    ] }) : null
  if (inv) created.hdInvoices.add(String(inv.id))
  const invB = woB ? await ins('hd_invoices', { user_id: OWNER, fleet_account_id: B, unit_id: B1, work_order_id: woB.id, invoice_number: `${MARK}-FM-${run}-B`, status: 'sent',
    customer_name: `${MARK} fm customer B`, labor_rate: 111.11, subtotal_labor: 555.37, total: 555.37, diagnosis: `${MARK} FLEET B WORK`,
    line_items: [{ id: 'zz-fm-b1', type: 'labor', description: `${MARK} fleet B labor`, quantity: 0, unit_cost: 0, mobile_hours: 5, amount: 555.37 }] }) : null
  if (invB) created.hdInvoices.add(String(invB.id))
  // INV-2026-0023's shape, on unit A2: the invoice RECORDED 133.33/hr, the line was priced
  // at 147.77/hr (6h = 886.62). Neither rate may print beside that line.
  const R = { recorded: 133.33, priced: 147.77, hours: 6, amount: 886.62 }
  const woR = await wo(A, A2, 'RATE', { status: 'invoiced', completed_at: '2026-11-01T15:00:00Z', unit_hours: 9000, service_requests: `${MARK} rate mismatch job` })
  const RATE_INV = `${MARK}-FM-${run}-R`
  const invR = woR ? await ins('hd_invoices', { user_id: OWNER, fleet_account_id: A, unit_id: A2, work_order_id: woR.id, invoice_number: RATE_INV, work_order_number: `${MARK}-FM-${run}-RATE`,
    status: 'sent', customer_name: `${MARK} fm customer`, labor_rate: R.recorded, subtotal_labor: R.amount, total: R.amount,
    line_items: [{ id: 'zz-fm-r1', type: 'labor', description: `${MARK} rate mismatch labor`, quantity: 0, unit_cost: 0, mobile_hours: R.hours, amount: R.amount }] }) : null
  if (invR) created.hdInvoices.add(String(invR.id))
  // The shop's CURRENT setting - which the fleet view must never print.
  const settingsRate = ((await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=hd_labor_rate`))[0] ?? {}).hd_labor_rate
  // The sheets: the shape of a real one (CLAUDE.md, fixtures from a real row), re-pointed.
  const realPm = (await rest<Record<string, unknown>>(`hd_pm_checklists?select=*&completed_at=not.is.null&customer_name=not.like.${MARK}*&order=created_at.desc&limit=1`))[0]
  const realDot = (await rest<Record<string, unknown>>(`hd_dot_inspections?select=*&customer_name=not.like.${MARK}*&order=created_at.desc&limit=1`))[0]
  const sheet = async (t: string, real: Record<string, unknown> | undefined, over: Record<string, unknown>) => {
    if (!real) return null
    const { id: _i, created_at: _c, locked_at: _l, inspection_id: _x, ...shape } = real
    void _i; void _c; void _l; void _x
    const r = await ins(t, { ...shape, user_id: OWNER, customer_name: `${MARK} fm sheet`, work_order_id: null, invoice_id: null, locked: false, signature_base64: undefined, ...over })
    if (r) created.inspections.push([t, String(r.id)])
    return r
  }
  const pmA = await sheet('hd_pm_checklists', realPm, { unit_id: A1, work_order_id: woOld?.id, completed_at: '2025-06-01T16:00:00Z', unit_number: a1!.unit_number })
  const dotA = await sheet('hd_dot_inspections', realDot, { unit_id: A1, fleet_account_id: A, invoice_id: inv?.id, inspection_date: '2026-10-02', overall_result: 'pass', unit_number: a1!.unit_number })
  const dotB = await sheet('hd_dot_inspections', realDot, { unit_id: B1, fleet_account_id: B, inspection_date: '2026-09-01', overall_result: 'pass', unit_number: b1!.unit_number })
  if (!record(F, 'finished jobs with money, an open job, a fleet B job, and PM + DOT sheets copied from real sheets are stored',
    !!(woOld && woNew && woOpen && woB && woR && line && inv && invB && invR && pmA && dotA && dotB),
    `${realPm ? '' : 'no real PM sheet to copy; '}${realDot ? '' : 'no real DOT sheet to copy'}`)) return

  // ── the owner invites a manager onto each fleet ──
  const invite = async (fleet: string, who: 'a' | 'b') => {
    const email = `smoke-fleetmgr-${run}-${who}@example.com`
    const r = await api('POST', `/api/hd/fleet-accounts/${fleet}/managers`, { email })
    const m = (r.json.manager ?? {}) as Record<string, unknown>
    if (m.user_id) created.fleetManagerUsers.add(String(m.user_id))
    return { r, email, uid: String(m.user_id ?? '') }
  }
  const mA = await invite(A, 'a'), mB = await invite(B, 'b')
  if (!record(F, 'the shop invites a fleet manager onto a fleet account (deployed route)', mA.r.status === 201 && !!mA.uid && mB.r.status === 201 && !!mB.uid,
    `-> ${mA.r.status}/${mB.r.status} ${String(mA.r.json.error ?? mB.r.json.error ?? '')}`)) return
  record(F, 'and no email is sent to a reserved test address', mA.r.json.email_sent === false, `email_sent ${String(mA.r.json.email_sent)}`)
  const authA = await (await fetch(`${SUPA}/auth/v1/admin/users/${mA.uid}`, { headers: SVC_H })).json() as { app_metadata?: Record<string, unknown>; user_metadata?: Record<string, unknown> }
  const grant = authA.app_metadata?.fleet_manager as Record<string, unknown> | undefined
  record(F, 'the grant is on his login in app_metadata (not user-editable), for that fleet and this shop',
    grant?.fleet_account_id === A && grant?.shop_user_id === OWNER && !(authA.user_metadata ?? {}).fleet_manager, JSON.stringify(grant ?? null))
  const list = await api('GET', `/api/hd/fleet-accounts/${A}/managers`)
  record(F, "the fleet account lists its manager, and only its own", ((list.json.managers ?? []) as Array<Record<string, unknown>>).map(m => m.email).join() === mA.email,
    JSON.stringify(list.json.managers ?? list.json.error))
  const ownerPage = await page(`/hd/fleet-accounts/${A}`)
  record(F, 'the fleet account page shows the Fleet Manager Access panel', !!ownerPage && ownerPage.html.includes('data-testid="fleet-manager-access"'), ownerPage ? '' : 'did not load')
  const again = await invite(A, 'a')
  record(F, 'inviting him again changes nothing (one login, one grant)', again.r.status === 201 && again.uid === mA.uid, `-> ${again.r.status}`)
  const cross = await api('POST', `/api/hd/fleet-accounts/${B}/managers`, { email: mA.email })
  record(F, "a manager of fleet A cannot be re-pointed at fleet B by an invite", cross.status === 409, `-> ${cross.status} ${String(cross.json.error ?? '')}`)

  // ── as fleet manager A ──
  const PASSWORD = `Fm-${run}-Yard9!`
  const ownerCookie = cookie
  try {
    const sA = await openSession(mA.uid)
    // He sets his own password, then signs in with his email and that password.
    const setPw = await fetch(`${SUPA}/auth/v1/user`, { method: 'PUT', headers: { apikey: ANON, Authorization: `Bearer ${sA.accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
    const login = await fetch(`${SUPA}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: mA.email, password: PASSWORD }) })
    const lj = await login.json().catch(() => ({})) as { access_token?: string; user?: { id?: string }; msg?: string; error_description?: string }
    record(F, 'he sets his own password and signs in with his email and that password', setPw.ok && login.ok && lj.user?.id === mA.uid,
      `set -> ${setPw.status}, sign in -> ${login.status} ${lj.msg ?? lj.error_description ?? ''}`)
    const token = lj.access_token ?? sA.accessToken
    cookie = sA.cookie

    const fmPage = async (path: string) => {
      const res = await fetch(`${BASE}${path}`, { headers: { cookie }, redirect: 'follow' })
      const html = res.ok ? await res.text() : ''
      return { status: res.status, path: new URL(res.url).pathname, html, text: visibleText(html) }
    }
    const units = await api('GET', '/api/fleet-manager/units')
    const ul = (units.json.units ?? []) as Array<Record<string, unknown>>
    const ids = ul.map(u => String(u.id)).sort()
    record(F, 'a fleet manager sees his own units', units.status === 200 && ids.join() === [A1, A2].sort().join(), `-> ${units.status}, ${ul.length} unit(s)`)
    record(F, "and NOTHING of fleet B: not its unit in the list", !ids.includes(B1) && !JSON.stringify(units.json).includes('FLEET B'), '')
    const ua1 = ul.find(u => u.id === A1) ?? {}, ua2 = ul.find(u => u.id === A2) ?? {}
    record(F, 'the list carries unit number, make, model, serial, year and the latest hours',
      ua1.unit_number === a1!.unit_number && ua1.manufacturer === 'Thermo King' && ua1.model === 'S-600' && ua1.serial_number === a1!.serial_number && ua1.year === 2019 && ua1.latest_hours === 9800,
      JSON.stringify(ua1).slice(0, 200))
    void ua2

    const hist = await api('GET', `/api/fleet-manager/units/${A1}`)
    const visits = (hist.json.visits ?? []) as Array<Record<string, unknown>>
    record(F, "one unit's history comes back newest first, the open job left out",
      hist.status === 200 && visits.length >= 2 && String(visits[0].service_date) === '2026-10-02' && visits.some(v => v.service_date === '2025-06-01') &&
      !JSON.stringify(visits).includes('OPEN JOB') && visits.every((v, i) => i === 0 || String(visits[i - 1].service_date ?? '') >= String(v.service_date ?? '')),
      `-> ${hist.status}, ${visits.map(v => v.service_date).join(', ')}`)
    const vNew = visits.find(v => v.service_date === '2026-10-02') ?? {}, vOld = visits.find(v => v.service_date === '2025-06-01') ?? {}
    record(F, 'each visit carries the hours (and miles) recorded AT that visit', vNew.hours_at_visit === 9800 && vNew.miles_at_visit === 123000 && vOld.hours_at_visit === 7000,
      `${vNew.hours_at_visit}/${vNew.miles_at_visit}, ${vOld.hours_at_visit}`)
    record(F, 'what was done: the request, the work order comments and the work done',
      vNew.requested === `${MARK} not cooling` && vNew.comments === `${MARK} belt glazed` && vNew.final_comments === `${MARK} replaced the belt`, '')
    const pNew = (vNew.parts ?? []) as Array<Record<string, unknown>>, pOld = (vOld.parts ?? []) as Array<Record<string, unknown>>
    record(F, 'parts used on the record: part number, description and quantity - and nothing else on a part',
      pNew.length === 1 && pNew[0].part_number === '78-1968' && pNew[0].quantity === 2 && pOld.length === 1 && pOld[0].part_number === '11-9959' && pOld[0].quantity === 3 &&
      [...pNew, ...pOld].every(p => Object.keys(p).sort().join() === 'description,part_number,quantity'), JSON.stringify([...pNew, ...pOld]))
    const sNew = (vNew.sheets ?? []) as Array<Record<string, unknown>>, sOld = (vOld.sheets ?? []) as Array<Record<string, unknown>>
    record(F, 'the PM sheet and the DOT sheet attached to the jobs are on them', sOld.some(s => s.kind === 'pm' && s.id === pmA!.id) && sNew.some(s => s.kind === 'dot' && s.id === dotA!.id),
      `old ${JSON.stringify(sOld)}, new ${JSON.stringify(sNew)}`)

    // ── his invoice, exactly as printed for him: the figures ARE there ──
    record(F, 'the work order number and invoice number are on the visit', vNew.work_order_number === WO_NUMBER && vNew.invoice_number === INV_NUMBER,
      `${String(vNew.work_order_number)} / ${String(vNew.invoice_number)}`)
    const pi = (vNew.invoice ?? null) as Record<string, unknown> | null
    const g0 = ((pi?.groups ?? []) as Array<Record<string, unknown>>)[0] ?? {}
    const lab = ((g0.labor ?? []) as Array<Record<string, unknown>>)[0] ?? {}, prt = ((g0.parts ?? []) as Array<Record<string, unknown>>)[0] ?? {}
    const summ = (pi?.summary ?? []) as Array<{ label: string; amount: number }>
    const row = (re: RegExp, amt: number) => summ.some(r => re.test(r.label) && Math.abs(r.amount - amt) < 0.005)
    record(F, 'present: the invoice total', pi?.total === P.total, String(pi?.total))
    record(F, 'present: the tax, per category as printed', row(/^Tax on parts/, P.tax), JSON.stringify(summ))
    record(F, 'present: the labor line - hours x the rate, and its amount, and the labor subtotal', lab.hours === 2 && lab.rate === P.rate && lab.amount === P.labor && row(/^Labor Subtotal$/, P.labor), JSON.stringify(lab))
    record(F, 'present: the part line at the price HE was charged (not the shop\'s cost)', prt.part_number === '78-1968' && prt.quantity === 2 && prt.unit_price === P.sell && prt.amount === P.parts, JSON.stringify(prt))
    record(F, 'present: every fee - diagnostic, drive time, mileage, shop supplies - and the discount',
      row(/^Diagnostic Fee$/, P.fee) && row(/^Travel Time/, P.travel) && row(/^Mileage/, P.mileage) && row(/^Shop Supplies/, P.supplies) && row(/./, -P.disc), JSON.stringify(summ))
    record(F, 'a job never invoiced shows no money: no paper ever priced it for him', vOld.invoice === null, JSON.stringify(vOld.invoice ?? null).slice(0, 120))

    // ── the forbidden fields, BY NAME, in every response ──
    const histR = await api('GET', `/api/fleet-manager/units/${A2}`)
    const bodies = [JSON.stringify(units.json), JSON.stringify(hist.json), JSON.stringify(histR.json)]
    const keysIn = (v: unknown, out = new Set<string>()): Set<string> => {
      if (Array.isArray(v)) v.forEach(x => keysIn(x, out))
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysIn(x, out) }
      return out
    }
    const keys = keysIn([units.json, hist.json, histR.json])
    const FORBIDDEN: Array<[string, string[]]> = [
      ["the shop's parts cost (what it paid its supplier)", ['parts_cost', 'unit_cost', 'unit_cost_base', 'cost', 'total_cost']],
      ['markup, or anything derived from it', ['markup', 'markup_percent', 'parts_markup_percent', 'margin', 'parts_sell']],
      ['internal notes', ['internal_notes']],
      ["the unit's dollar value", ['estimated_value']],
      ['customer contact details', ['customer_name', 'customer_phone', 'customer_email', 'contact_name', 'contact_phone', 'contact_email', 'address', 'address_line1', 'city', 'state', 'zip']],
    ]
    for (const [what, names] of FORBIDDEN) {
      const hit = names.filter(n => keys.has(n))
      record(F, `forbidden, absent by name: ${what} (${names.join(', ')})`, hit.length === 0, hit.join(', '))
    }
    const patternHits = [...keys].filter(k => /cost|markup|margin|internal/i.test(k))
    record(F, 'forbidden, absent by name: no key anywhere containing cost, markup, margin or internal', patternHits.length === 0, patternHits.join(', '))
    record(F, "forbidden, absent by value: the shop's cost (61.37 a part, 122.74 parts cost), the markup (37.5) and the unit's value",
      !bodies.some(b => MARGIN_RE.test(b)), bodies.map(b => b.match(MARGIN_RE)?.[0]).filter(Boolean).join(', '))
    record(F, 'forbidden, absent by value: the internal note, and every contact detail', !bodies.some(b => CONTACT_RE.test(b) || b.includes('internal note')), '')
    record(F, "forbidden, absent by value: the never-invoiced job's work order money (731.47 / 4321.09)", !bodies.some(b => WO_MONEY_RE.test(b)), '')
    const pmKeys = [...keys].filter(k => /pm_due|next_pm|last_pm|due_soon|overdue|hoursUntil|nextDueDate|recommend|suggest|upcoming|predict|estimate/i.test(k))
    record(F, 'no PM due, PM alert or predictive field in any response (pm_due, next_pm_due_hours, last_pm_*, recommendations)', pmKeys.length === 0, pmKeys.join(', '))

    // ── every figure is the RECORDED one, never the current setting ──
    const vR = ((histR.json.visits ?? []) as Array<Record<string, unknown>>)[0] ?? {}
    const labR = ((((vR.invoice as Record<string, unknown> | null)?.groups ?? []) as Array<Record<string, unknown>>)[0]?.labor as Array<Record<string, unknown>> | undefined)?.[0] ?? {}
    const sNum = settingsRate == null ? null : Number(settingsRate)
    record(F, "set-up: the owner's current hd_labor_rate differs from the rate fleet A's invoice recorded", sNum !== P.rate, `settings ${String(settingsRate)}, recorded ${P.rate}`)
    record(F, 'the labor line carries the RECORDED rate (137.11), not the current setting, and 2h x rate = the line total',
      lab.rate === P.rate && lab.rate !== sNum && Math.round(Number(lab.hours) * Number(lab.rate) * 100) === Math.round(Number(lab.amount) * 100), `${JSON.stringify(lab)} settings ${String(settingsRate)}`)
    record(F, "INV-2026-0023's shape: a recorded rate that does not multiply to its line carries NO rate - not the recorded, not the setting, not one worked back",
      labR.hours === R.hours && labR.amount === R.amount && labR.rate === null, JSON.stringify(labR))
    const otherKeys = [...keys].filter(k => ['user_id', 'customer_id', 'fleet_account_id', 'public_token'].includes(k))
    record(F, "forbidden: any other customer's data - no owner or customer identities, and fleet B's job and invoice are in nothing",
      otherKeys.length === 0 && !bodies.some(b => b.includes('FLEET B') || b.includes('fleet B comments') || b.includes(B1) || B_TOTAL_RE.test(b)), otherKeys.join(', '))

    // ── the rendered pages ──
    const home = await fmPage('/fleet-manager')
    record(F, 'the dashboard renders his units on the phone layout: a folder per unit',
      home.status === 200 && home.path === '/fleet-manager' && home.html.includes(`data-unit-id="${A1}"`) && home.html.includes(`data-unit-id="${A2}"`) &&
      !home.html.includes(B1) && home.text.includes('9,800 hrs'), `-> ${home.status} at ${home.path}`)
    const up = await fmPage(`/fleet-manager/units/${A1}`)
    const visitCount = (up.html.match(/data-testid="fm-visit"/g) ?? []).length
    record(F, "the unit page renders the history: dates, hours at each visit, parts with Qty, sheet links",
      up.status === 200 && visitCount === visits.length && up.text.includes('9,800 hrs') && up.text.includes('7,000 hrs') && up.text.includes('Qty 3') &&
      up.html.includes(`/api/hd/pm-checklist/${pmA!.id}/pdf`) && up.html.includes(`/api/hd/dot-inspections/${dotA!.id}/pdf`), `-> ${up.status}, ${visitCount} visit(s)`)
    record(F, 'the unit page prints his invoice: numbers, total, tax, labor, the part price he paid, fees, discount',
      up.html.includes('data-testid="fm-invoice"') && up.text.includes(WO_NUMBER) && up.text.includes(INV_NUMBER) &&
      ['$663.05', '$13.29', '$137.11', '$274.22', '$84.38', '$168.76', '$41.09', '$120.25', '$62.00', '$8.44', '-$25.00'].every(m => up.text.includes(m)),
      up.html.includes('data-testid="fm-invoice"')
        ? ['$663.05', '$13.29', '$137.11', '$274.22', '$84.38', '$168.76', '$41.09', '$120.25', '$62.00', '$8.44', '-$25.00'].filter(m => !up.text.includes(m)).map(m => `missing ${m}`).join(' ')
        : 'no fm-invoice block')
    const upR = await fmPage(`/fleet-manager/units/${A2}`)
    // Every labor line as rendered: hours, the printed rate (if any), the amount.
    const laborCells = [...up.html.matchAll(/data-testid="fm-labor-hours"[^>]*>([^<]*)</g), ...upR.html.matchAll(/data-testid="fm-labor-hours"[^>]*>([^<]*)</g)].map(m => m[0])
    const rateRows = laborCells.map(c => {
      const attr = (n: string) => c.match(new RegExp(`data-${n}="([^"]*)"`))?.[1] ?? ''
      const shown = c.match(/>([^<]*)<$/)?.[1] ?? ''
      const printed = shown.match(/\$([\d,]+\.\d\d)\/hr/)?.[1]?.replace(/,/g, '') ?? null
      return { hours: Number(attr('hours')), amount: Number(attr('amount')), printed: printed == null ? null : Number(printed), shown }
    })
    record(F, 'the unit page prints the RECORDED rate: "2h x $137.11/hr" over $274.22, and every printed rate x hours = its line total',
      up.text.includes('2h x $137.11/hr') && rateRows.length >= 2 && rateRows.every(r => r.printed == null || Math.round(r.hours * r.printed * 100) === Math.round(r.amount * 100)) &&
      (sNum == null || !rateRows.some(r => r.printed === sNum)), JSON.stringify(rateRows))
    record(F, "INV-2026-0023's shape renders \"6h\" and $886.62 with no rate - neither $133.33 nor $147.77 on the page",
      upR.status === 200 && upR.text.includes(RATE_INV) && upR.text.includes('$886.62') && rateRows.some(r => r.shown === '6h') && !upR.text.includes('133.33') && !upR.text.includes('147.77'),
      `-> ${upR.status}; ${JSON.stringify(rateRows.filter(r => r.hours === 6))}`)
    const PREDICTIVE_RE = /PM (OVERDUE|DUE|OK)|due soon|overdue|past due|due in \d|by date|next PM|last PM|upcoming|recommend|suggested|predict|estimat/i
    record(F, 'NO PM due, PM alert or predictive text anywhere on his pages (unit A1 is set up overdue)',
      ![home.text, up.text, upR.text].some(t => PREDICTIVE_RE.test(t)) && ![home.html, up.html, upR.html].some(h => h.includes('fm-pm-badge')),
      [home.text, up.text, upR.text].map(t => t.match(PREDICTIVE_RE)?.[0]).filter(Boolean).join(' | '))
    record(F, "no page shows the shop's cost, markup, unit value, the never-invoiced job's money or fleet B's invoice",
      ![home.text, up.text, upR.text].some(t => MARGIN_RE.test(t) || WO_MONEY_RE.test(t) || B_TOTAL_RE.test(t)),
      [home.text, up.text, upR.text].map(t => (t.match(MARGIN_RE) ?? t.match(WO_MONEY_RE) ?? t.match(B_TOTAL_RE))?.[0]).filter(Boolean).join(' | '))
    record(F, 'the unit list itself carries no money (it lists units, not invoices)', !home.text.includes('$'), home.text.match(/.{0,30}\$.{0,20}/)?.[0] ?? '')
    record(F, 'no page shows a contact detail or the internal note', ![home.html, up.html, upR.html].some(h => CONTACT_RE.test(h) || h.includes('internal note')), '')

    // ── the sheets open for him, the other fleet's do not ──
    const pdf = await fetch(`${BASE}/api/hd/pm-checklist/${pmA!.id}/pdf`, { headers: { cookie } })
    const dotOwn = await fetch(`${BASE}/api/hd/dot-inspections/${dotA!.id}/pdf`, { headers: { cookie } })
    const dotOther = await fetch(`${BASE}/api/hd/dot-inspections/${dotB!.id}/pdf`, { headers: { cookie } })
    record(F, 'his PM sheet and DOT sheet open', pdf.status === 200 && dotOwn.status === 200, `PM -> ${pdf.status}, DOT -> ${dotOwn.status}`)
    const dotHtml = dotOwn.ok ? await dotOwn.text() : ''
    record(F, 'the DOT sheet prints no money figure', dotOwn.ok && !MARGIN_RE.test(dotHtml) && !WO_MONEY_RE.test(dotHtml) && !/663\.05|137\.11/.test(dotHtml), '')

    // ── isolation: fleet B from fleet A ──
    const otherUnit = await api('GET', `/api/fleet-manager/units/${B1}`)
    const otherPage = await fmPage(`/fleet-manager/units/${B1}`)
    record(F, "a fleet manager on fleet A gets NOTHING from fleet B: its unit 404s, its page 404s, its DOT sheet 403s",
      otherUnit.status === 404 && otherPage.status === 404 && dotOther.status === 403, `api ${otherUnit.status}, page ${otherPage.status}, sheet ${dotOther.status}`)

    // ── no back door: his own token straight at PostgREST ──
    const direct: string[] = []
    for (const t of ['hd_work_orders', 'hd_invoices', 'hd_units', 'hd_fleet_accounts', 'hd_work_order_line_items', 'hd_quotes', 'hd_pm_checklists', 'hd_dot_inspections', 'fleet_pro_members']) {
      const res = await fetch(`${SUPA}/rest/v1/${t}?select=*&limit=5`, { headers: { apikey: ANON, Authorization: `Bearer ${token}` } })
      const j = await res.json().catch(() => null)
      if (!Array.isArray(j) || j.length > 0) direct.push(`${t} ${Array.isArray(j) ? j.length : res.status}`)
    }
    record(F, 'his own login reads NOTHING from hd_* through PostgREST (the 105 policies never match him)', direct.length === 0, direct.join(', '))
    const hdApi = await api('GET', '/api/hd/work-orders')
    record(F, "and the shop's own HD routes refuse him", hdApi.status === 401 || hdApi.status === 403, `-> ${hdApi.status}`)

    // ── and fleet B's manager gets nothing of fleet A ──
    cookie = (await openSession(mB.uid)).cookie
    const bUnits = await api('GET', '/api/fleet-manager/units')
    const bIds = ((bUnits.json.units ?? []) as Array<Record<string, unknown>>).map(u => String(u.id))
    const bOnA = await api('GET', `/api/fleet-manager/units/${A1}`)
    const bHist = await api('GET', `/api/fleet-manager/units/${B1}`)
    const bBody = JSON.stringify(bHist.json)
    record(F, "fleet B's manager sees only fleet B, and fleet A's unit 404s", bUnits.status === 200 && bIds.join() === B1 && bOnA.status === 404 && !JSON.stringify(bUnits.json).includes('not cooling'),
      `${bIds.length} unit(s), A1 -> ${bOnA.status}`)
    record(F, "fleet B's manager sees fleet B's own invoice, and none of fleet A's figures",
      bHist.status === 200 && B_TOTAL_RE.test(bBody) && !/663\.05|137\.11|84\.38/.test(bBody) && !bBody.includes(`"${INV_NUMBER}"`),
      `-> ${bHist.status}; B total ${B_TOTAL_RE.test(bBody)}, A figure ${bBody.match(/663\.05|137\.11|84\.38/)?.[0] ?? 'none'}, A invoice ${bBody.includes(`"${INV_NUMBER}"`)}`)

    // ── removing the grant ends it ──
    cookie = ownerCookie
    const rm = await api('DELETE', `/api/hd/fleet-accounts/${A}/managers?user_id=${mA.uid}`)
    cookie = sA.cookie
    const after = await api('GET', '/api/fleet-manager/units')
    const afterPage = await fmPage('/fleet-manager')
    record(F, 'the shop removes his access, and his next request is refused', rm.status === 200 && after.status === 403 && afterPage.path === '/fleet-manager/no-access',
      `remove -> ${rm.status}, units -> ${after.status}, page at ${afterPage.path}`)
  } finally {
    cookie = ownerCookie
  }
  const signedOut = await fetch(`${BASE}/fleet-manager`, { redirect: 'manual' })
  record(F, 'signed out, /fleet-manager sends you to the fleet manager login', [302, 307, 308].includes(signedOut.status) && (signedOut.headers.get('location') ?? '').includes('/fleet-manager/login'),
    `-> ${signedOut.status} ${signedOut.headers.get('location') ?? ''}`)
  const loginPage = await fetch(`${BASE}/fleet-manager/login`)
  const lh = loginPage.ok ? await loginPage.text() : ''
  record(F, 'the fleet manager login page renders an email and password form', loginPage.ok && lh.includes('type="email"') && lh.includes('type="password"'), `-> ${loginPage.status}`)
}

async function flowIntelAutoAdd(): Promise<void> {
  const F = 'Ia intel auto-add'
  const run = Date.now().toString(36).toUpperCase()
  const CUST = `${MARK} autoadd ${run}`
  const UNIT_NO = `${MARK}-AA-${run}`
  const SERIAL = `ZZSERIALAA${run}`
  const line = { id: 'zz-ia1', type: 'labor', amount: 100, quantity: 0, unit_cost: 0, amount_max: 100, book_hours: 0,
    description: `${MARK} autoadd`, part_number: '', mobile_hours: 1, book_hours_max: 0, recharge_added: false,
    mobile_hours_max: 1, requires_refrigeration: false }
  const quote = (extra: Record<string, unknown>) => ({
    customer_name: CUST, customer_phone: '+15555550199', status: 'draft', payment_terms: 'net30',
    line_items: [line], labor_rate: 100, subtotal_labor: 100, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 100,
    ...extra,
  })
  const keep = async (r: { json: Record<string, unknown> }) => {
    const q = (r.json.quote ?? {}) as Record<string, unknown>
    if (q.id) created.hdQuotes.add(String(q.id))
    await adoptSmokeCustomer(r.json.customer_id)
    return q
  }
  const fleetsNamed = () => rest<{ id: string }>(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}&fleet_name=eq.${encodeURIComponent(CUST)}`)
  const unitsNumbered = (no: string) => rest<{ id: string; fleet_account_id: string | null; manufacturer: string; model: string; year: number | null; serial_number: string | null }>(
    `hd_units?select=id,fleet_account_id,manufacturer,model,year,serial_number&user_id=eq.${OWNER}&unit_number=eq.${encodeURIComponent(no)}`)
  const unitFields = { unit_number: UNIT_NO, unit_manufacturer: 'Thermo King', unit_model: 'S-600', unit_year: '2018', unit_serial: SERIAL }

  // 1. A new quote, a new customer, a new unit: both are created, and linked.
  const r1 = await api('POST', '/api/hd/quotes', quote(unitFields))
  const q1 = await keep(r1)
  const fleets1 = await fleetsNamed()
  const units1 = await unitsNumbered(UNIT_NO)
  if (!record(F, 'a new quote with a new customer creates that customer in Intel Hub', r1.status === 201 && fleets1.length === 1 && q1.fleet_account_id === fleets1[0]?.id,
    `-> ${r1.status}, ${fleets1.length} account(s), quote on ${String(q1.fleet_account_id)}`)) return
  record(F, 'and creates the unit on THAT customer, from what was typed (no "Unknown")',
    units1.length === 1 && q1.unit_id === units1[0].id && units1[0].fleet_account_id === fleets1[0].id &&
    units1[0].manufacturer === 'Thermo King' && units1[0].model === 'S-600' && units1[0].year === 2018 && units1[0].serial_number === SERIAL,
    JSON.stringify(units1[0] ?? null))

  // 2. The same quote saved again: nothing new.
  const r2 = await api('PUT', `/api/hd/quotes/${String(q1.id)}`, quote({ ...unitFields, fleet_account_id: '', unit_id: '' }))
  const q2 = (r2.json.quote ?? {}) as Record<string, unknown>
  const fleets2 = await fleetsNamed(); const units2 = await unitsNumbered(UNIT_NO)
  record(F, 'saving the same quote again creates no second customer and no second unit',
    r2.status === 200 && fleets2.length === 1 && units2.length === 1 && q2.unit_id === units1[0].id && q2.fleet_account_id === fleets1[0].id,
    `-> ${r2.status}, ${fleets2.length} account(s), ${units2.length} unit(s)`)

  // 3. Another quote naming that unit: linked, not created. The unit number alone finds it.
  const r3 = await api('POST', '/api/hd/quotes', quote({ unit_number: ` ${UNIT_NO.toLowerCase()} `, unit_manufacturer: 'Thermo King', unit_model: 'S-600' }))
  const q3 = await keep(r3)
  const units3 = await unitsNumbered(UNIT_NO)
  record(F, 'a quote naming a unit that already exists links it instead of creating one (number trimmed, any case)',
    r3.status === 201 && q3.unit_id === units1[0].id && units3.length === 1 && (await fleetsNamed()).length === 1,
    `unit ${String(q3.unit_id)}, ${units3.length} unit(s)`)

  // 4. A unit number with no manufacturer or model: nothing is created, and it is said.
  const BARE = `${MARK}-AB-${run}`
  const r4 = await api('POST', '/api/hd/quotes', quote({ unit_number: BARE, unit_manufacturer: '', unit_model: '' }))
  const q4 = await keep(r4)
  const units4 = await unitsNumbered(BARE)
  record(F, 'a quote with a unit number but no manufacturer or model creates no unit',
    r4.status === 201 && units4.length === 0 && !q4.unit_id, `${units4.length} unit(s), quote unit ${String(q4.unit_id)}`)
  record(F, 'and the save says why', /needs a unit number, a manufacturer and a model/.test(String(r4.json.unit_link_notice ?? '')), String(r4.json.unit_link_notice))

  // 5. Re-invoicing: quote -> work order -> invoice, then invoices typed for the same unit
  //    twice more. Every one lands on the one unit; nothing is created again.
  const conv = await api('POST', `/api/hd/quotes/${String(q1.id)}/work-order`, { record_verbal_approval: true, note: `${MARK} autoadd` })
  const woId = String(((conv.json.work_order ?? {}) as Record<string, unknown>).id ?? '')
  if (woId) created.hdWorkOrders.add(woId)
  const wo = (await rest<{ unit_id: string | null; fleet_account_id: string | null }>(`hd_work_orders?id=eq.${woId}&select=unit_id,fleet_account_id`))[0]
  record(F, 'the work order built from it carries the unit and the customer', !!wo && wo.unit_id === units1[0].id && wo.fleet_account_id === fleets1[0].id,
    `unit ${String(wo?.unit_id)}, fleet ${String(wo?.fleet_account_id)}`)
  const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
  const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
  const invIds: string[] = []
  for (const body of [payload, { ...payload, work_order_id: null, unit_id: null, fleet_account_id: null }, { ...payload, work_order_id: null, unit_id: null, fleet_account_id: null }]) {
    const inv = await api('POST', '/api/hd/invoices', body)
    await adoptSmokeCustomer(inv.json.customer_id)
    const row = (inv.json.invoice ?? {}) as Record<string, unknown>
    if (row.id) { created.hdInvoices.add(String(row.id)); invIds.push(String(row.id)) }
  }
  const invs = invIds.length ? await rest<{ unit_id: string | null; fleet_account_id: string | null }>(`hd_invoices?id=in.(${invIds.join(',')})&select=unit_id,fleet_account_id`) : []
  record(F, 're-invoicing three times: every invoice on the one unit and customer, and still ONE unit, ONE customer',
    invs.length === 3 && invs.every(i => i.unit_id === units1[0].id && i.fleet_account_id === fleets1[0].id) &&
    (await unitsNumbered(UNIT_NO)).length === 1 && (await fleetsNamed()).length === 1,
    `${invs.length} invoice(s): ${invs.map(i => i.unit_id === units1[0].id ? 'unit ok' : `unit ${i.unit_id}`).join(', ')}`)

  // 6. A work order typed on the calendar's route for the same customer and unit: linked, not created.
  const w = await api('POST', '/api/hd/work-orders', { customer_name: CUST, scheduled_date: '2026-12-01', unit_number: UNIT_NO, unit_manufacturer: 'Thermo King', unit_model: 'S-600' })
  const wId = String(((w.json.work_order ?? {}) as Record<string, unknown>).id ?? '')
  if (wId) created.hdWorkOrders.add(wId)
  const w1 = (await rest<{ unit_id: string | null; fleet_account_id: string | null }>(`hd_work_orders?id=eq.${wId}&select=unit_id,fleet_account_id`))[0]
  record(F, 'a typed work order for the same customer and unit links both, creating neither',
    w.status === 201 && w1?.unit_id === units1[0].id && w1?.fleet_account_id === fleets1[0].id && (await unitsNumbered(UNIT_NO)).length === 1 && (await fleetsNamed()).length === 1,
    `-> ${w.status}, unit ${String(w1?.unit_id)}`)
}

// ── U: both flat fees survive quote -> work order -> invoice, to the cent ───
//
// Q-2026-0010 ($260.11) became INV-2026-0020 ($225.11): the $35.00 road call fee was
// dropped at the work order while the quote's tax, which had taxed it, was copied. So
// the bill taxed a fee it did not charge. This drives a quote carrying BOTH fees and
// travel through the chain the tech uses, and through Bill Directly, and asserts the
// invoice total equals the quote total exactly with each fee printed as its own line.
//
// The lines are Q-2026-0010's own line_items, read from the live row - not an assumed
// shape - with the descriptions marked. Tax is per bucket as the quote form stores it:
//   labor bucket 202.50 + 35.00 road + 125.00 diag + 135.00 travel = 497.50 x 7.75% = 38.56
//   parts bucket 3.90 x 7.75% = 0.30
//   total 202.50 + 3.90 + 35.00 + 125.00 + 135.00 + 38.86 = 540.26
async function flowU(): Promise<void> {
  const F = 'U fees carry'
  const NAME = `${MARK} fees customer`
  // Fix 5 rides on this chain: the assigned tech travels quote -> wo -> invoice.
  const TECH = `${MARK} Tech U`

  const form = await page('/hd/quotes/new')
  record(F, 'the quote form renders an Assigned Tech field',
    !!form && form.text.includes('Assigned Tech'), !form ? 'page did not load' : form.text.includes('Assigned Tech') ? 'renders' : 'label absent')
  const TOTAL = 540.26

  const lines = [
    {
      id: 'zz-u1', type: 'labor', amount: 202.5, quantity: 0, unit_cost: 0, amount_max: 202.5,
      book_hours: 1.5, description: `${MARK} fees labor`, part_number: '', mobile_hours: 1.5,
      book_hours_max: 1.5, recharge_added: false, mobile_hours_max: 1.5, requires_refrigeration: false,
    },
    {
      id: 'zz-u2', type: 'parts', amount: 3.9, quantity: 1, unit_cost: 3.9, amount_max: 3.9,
      book_hours: 0, description: `${MARK} fees part`, part_number: 'ZZ-U-09', mobile_hours: 0,
      book_hours_max: 0, markup_percent: 30, recharge_added: false, unit_cost_base: 3,
      mobile_hours_max: 0, requires_refrigeration: false,
    },
  ]
  const taxBreakdown = {
    labor: { base: 497.5, rate: 7.75, taxed: true, amount: 38.56 },
    parts: { base: 3.9,   rate: 7.75, taxed: true, amount: 0.3 },
    version: 1,
  }

  const made = await api('POST', '/api/hd/quotes', {
    company_name: NAME, customer_name: NAME, customer_phone: '+15555550189', customer_email: null,
    customer_id: null, address_line1: '9 Yard Rd', address_line2: null, city: null, state: null, zip: null,
    has_corp_address: false, payment_terms: 'net30',
    unit_manufacturer: 'Thermo King', unit_model: 'S-600', unit_year: null, unit_serial: 'ZZ-NOMATCH-U',
    complaint: `${MARK} fees`, diagnosis: `${MARK} fees`,
    line_items: lines, labor_rate: 135, subtotal_labor: 202.5, subtotal_parts: 3.9,
    diagnostic_fee: 125, road_call_fee: 35,
    travel_hours: 1, travel_rate: 135, travel_amount: 135,
    mileage_miles: 0, mileage_rate: null, mileage_amount: 0,
    shop_supplies_percent_applied: null, shop_supplies_cap_applied: null, shop_supplies_fee: 0,
    tax_rate: 7.75, tax_amount: 38.86, tax_breakdown: taxBreakdown, total: TOTAL,
    notes: null, valid_until: null, customer_po_number: null, status: 'draft',
    tech_name: TECH,
  })
  const quoteId = String(((made.json.quote ?? {}) as Record<string, unknown>).id ?? '')
  if (quoteId) created.hdQuotes.add(quoteId)
  await adoptSmokeCustomer(made.json.customer_id)
  if (!record(F, 'a quote with both fees and travel saves', made.status === 201 && !!quoteId,
    `-> ${made.status} ${String(made.json.error ?? '')}`)) return

  const quote = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=*`))[0] ?? {}
  if (!record(F, 'the quote stores the total and both fees',
    usd(quote.total) === usd(TOTAL) && usd(quote.road_call_fee) === '35.00' && usd(quote.diagnostic_fee) === '125.00',
    `total ${usd(quote.total)}, road ${usd(quote.road_call_fee)}, diag ${usd(quote.diagnostic_fee)}`)) return

  // ── through the work order, as WorkOrderDetail does it ───────────────────
  const conv = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, {
    record_verbal_approval: true, note: `${MARK} fees`,
  })
  const wos = await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${quoteId}&select=*`)
  wos.forEach(w => created.hdWorkOrders.add(String(w.id)))
  if (!record(F, 'the quote converts to one work order', conv.status === 200 && wos.length === 1,
    `-> ${conv.status}, ${wos.length} wo`)) return
  const wo = wos[0]

  // Migration 159 gives the work order its own fee columns. Before it is applied the
  // columns are absent from the row and the convert route reads the fees off the quote;
  // after, the work order must hold the quote's figures.
  // Migration 160 gives hd_quotes its tech_name column; before it, the quote saves
  // without it and there is nothing to carry. After, the name must reach the work order.
  const techOnQuote = 'tech_name' in quote
  if (techOnQuote) {
    record(F, 'the assigned tech carries quote -> work order (160)',
      quote.tech_name === TECH && wo.tech_name === TECH, `quote ${quote.tech_name ?? 'null'}, wo ${wo.tech_name ?? 'null'}`)
  } else {
    console.log('  note  U  migration 160 not applied - hd_quotes has no tech_name yet')
  }

  if ('road_call_fee' in wo) {
    record(F, 'the work order records both fees (159)',
      usd(wo.road_call_fee) === '35.00' && usd(wo.diagnostic_fee) === '125.00',
      `road ${usd(wo.road_call_fee)}, diag ${usd(wo.diagnostic_fee)}`)
  } else {
    // Not a row: a pass here could not fail. The invoice assertions below are what
    // prove the fees arrive in this window.
    console.log('  note  U  migration 159 not applied - the invoice reads the fees off the quote')
  }

  const built = await api('GET', `/api/hd/work-orders/${wo.id}/convert`)
  const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
  if (!record(F, 'the work order builds an invoice payload', built.status === 200 && !!payload.customer_name,
    `-> ${built.status} ${String(built.json.error ?? '')}`)) return
  record(F, 'the payload carries both fees',
    usd(payload.road_call_fee) === '35.00' && usd(payload.diagnostic_fee) === '125.00',
    `road ${usd(payload.road_call_fee)}, diag ${usd(payload.diagnostic_fee)}`)
  record(F, 'the payload total equals the quote total', usd(payload.total) === usd(TOTAL),
    `payload ${usd(payload.total)} vs quote ${usd(TOTAL)}`)

  const inv = await api('POST', '/api/hd/invoices', payload)
  await adoptSmokeCustomer(inv.json.customer_id)
  const invId = String(((inv.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
  if (invId) created.hdInvoices.add(invId)
  if (record(F, 'the invoice is created', !!invId, `-> ${inv.status} ${String(inv.json.error ?? '')}`)) {
    const i = (await rest<Record<string, unknown>>(
      `hd_invoices?id=eq.${invId}&select=*`))[0] ?? {}
    if (techOnQuote && 'tech_name' in i) {
      record(F, 'the assigned tech reaches the invoice (160)', i.tech_name === TECH, String(i.tech_name))
    }
    record(F, 'the invoice total equals the quote total to the cent', usd(i.total) === usd(TOTAL),
      `invoice ${usd(i.total)} vs quote ${usd(TOTAL)}`)
    record(F, 'the invoice stores both fees',
      usd(i.road_call_fee) === '35.00' && usd(i.diagnostic_fee) === '125.00',
      `road ${usd(i.road_call_fee)}, diag ${usd(i.diagnostic_fee)}`)
    const invPage = await page(`/hd/invoices/${invId}`)
    if (record(F, 'the invoice page renders', !!invPage, invPage ? 'loaded' : 'did not load')) {
      const missing = missingControls(invPage!.text, ['Road Call Fee', 'Diagnostic Fee', '$540.26'])
      record(F, 'the invoice shows each fee as its own line, and the quote total',
        missing.length === 0, missing.length ? `absent: ${missing.join(', ')}` : 'both fee lines and $540.26 render')
    }

    // THE INVOICE DATE IS THE SHOP'S DATE. INV-2026-0020 was created at 03:00:45 UTC
    // on Oct 18 - 11 pm Oct 17 in this NC shop - and printed "October 18". This smoke
    // invoice is given that exact created_at and the RENDERED page is read, so the
    // server's UTC clock cannot pass for the shop's.
    const owner = (await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=state`))[0] ?? {}
    const expected = fmtShopDate('2026-10-18T03:00:45.91718+00:00', shopTimeZone(owner.state as string | null))
    const backdate = await fetch(`${SUPA}/rest/v1/hd_invoices?id=eq.${invId}`, {
      method: 'PATCH', headers: SVC_H, body: JSON.stringify({ created_at: '2026-10-18T03:00:45.91718+00:00' }),
    })
    const datedPage = backdate.ok ? await page(`/hd/invoices/${invId}`) : null
    record(F, `the invoice date is the shop's (${String(owner.state ?? 'no state')}), not UTC's`,
      // 03:00 UTC is still Oct 17 in every US zone, so the shop's date is Oct 17.
      !!datedPage && expected === 'October 17, 2026' && datedPage.text.includes(`Date: ${expected}`),
      !backdate.ok ? `could not back-date -> ${backdate.status}` : !datedPage ? 'page did not load'
        : datedPage.text.includes(`Date: ${expected}`) ? `Date: ${expected}` : `"Date: ${expected}" absent`)

    // THE EDIT FORM KEEPS THE COST BASIS. It rebuilt each line from the fields it
    // edits, so one save dropped unit_cost_base and markup_percent and the PUT then
    // derived parts_cost from nothing. Round-tripped through the form's own mapping and
    // the real PUT, on this invoice's real part line (cost 3.00, 30%).
    const stored = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${invId}&select=line_items`))[0] ?? {}
    const lines = editableLines(stored.line_items)
    const part = lines.find(l => l.type === 'parts')
    record(F, 'the invoice edit form keeps the part cost and markup',
      part?.unit_cost_base === 3 && part?.markup_percent === 30,
      `cost ${part?.unit_cost_base ?? 'dropped'}, markup ${part?.markup_percent ?? 'dropped'}`)
    const put = await api('PUT', `/api/hd/invoices/${invId}`, { line_items: lines })
    const after = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${invId}&select=parts_cost,line_items`))[0] ?? {}
    const afterPart = (Array.isArray(after.line_items) ? after.line_items as Record<string, unknown>[] : []).find(l => l.type === 'parts')
    record(F, 'saving the edit keeps the cost basis and parts_cost',
      put.status === 200 && Number(afterPart?.unit_cost_base) === 3 && usd(after.parts_cost) === '3.00',
      `-> ${put.status}, line cost ${afterPart?.unit_cost_base ?? 'dropped'}, parts_cost ${usd(after.parts_cost)}`)
  }

  // ── BILL DIRECTLY, the body both quote screens now send ──────────────────
  const direct = await api('POST', '/api/hd/invoices', invoiceBodyFromQuote(quote))
  const dId = String(((direct.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
  if (dId) created.hdInvoices.add(dId)
  if (record(F, 'Bill Directly creates an invoice', !!dId, `-> ${direct.status} ${String(direct.json.error ?? '')}`)) {
    const d = (await rest<Record<string, unknown>>(
      `hd_invoices?id=eq.${dId}&select=total,road_call_fee,diagnostic_fee,travel_amount,tax_breakdown`))[0] ?? {}
    const tb = (d.tax_breakdown ?? {}) as Record<string, Record<string, unknown>>
    record(F, 'Bill Directly carries the fees, the travel and the tax breakdown',
      usd(d.total) === usd(TOTAL) && usd(d.road_call_fee) === '35.00' && usd(d.diagnostic_fee) === '125.00'
        && usd(d.travel_amount) === '135.00' && usd(tb.labor?.amount) === '38.56',
      `total ${usd(d.total)}, road ${usd(d.road_call_fee)}, diag ${usd(d.diagnostic_fee)}, travel ${usd(d.travel_amount)}, labor tax ${usd(tb.labor?.amount)}`)
    const dPage = await page(`/hd/invoices/${dId}`)
    if (record(F, 'the direct invoice page renders', !!dPage, dPage ? 'loaded' : 'did not load')) {
      const missing = missingControls(dPage!.text, ['Road Call Fee', 'Diagnostic Fee', 'Travel Time', '$540.26'])
      record(F, 'the direct invoice displays every charge inside its total',
        missing.length === 0, missing.length ? `absent: ${missing.join(', ')}` : 'fees, travel and $540.26 render')
    }
  }
}

// ── V: the labor library never hands over 0 billed hours ─────────────────
//
// "test labor" (book 1.5, mobile 0) pre-filled Hours (billed) with 0, and the footer
// read 0 hrs x $135.00/hr = $0.00. A new entry with 0 billable hours is refused.
//
// Oct 24: the pre-fill is FIELD time only, else blank - it no longer falls back to
// shop (book) time, which underbilled a field job. And the POST always INSERTS: it
// used to fold a save into the tech's existing card of the same name and take the new
// hours, which overwrote hand-written cards. Use is counted by id at .../[id]/used.
async function flowV(): Promise<void> {
  const F = 'V labor library'

  // The pre-fill rule: [mobile, shop, want]. The first case is the live "test labor"
  // row's own shape, and the shop figure is there to prove it is ignored.
  const cases: Array<[number | null, number | null, string]> = [
    [0, 1.5, ''], [null, 1.5, ''], [2.6, 1.5, '2.6'], [null, null, ''], [0, 0, ''],
  ]
  const wrong = cases.filter(([m, , want]) => billedHoursFromLibrary(m) !== want)

  // Fix 6 rides here too: the fee inputs. "035.00" stayed on screen after 35 was typed
  // over a 0. The field's own text handling, on the exact keystrokes that produced it.
  const feeCases: Array<[string, string, number]> = [
    ['035', '35', 35], ['035.00', '35.00', 35], ['0.50', '0.50', 0.5], ['35.', '35.', 35], ['0', '0', 0],
  ]
  const feeWrong = feeCases.filter(([raw, text, n]) => stripLeadingZeros(raw) !== text || parseFee(stripLeadingZeros(raw)) !== n)
  // Fix 7: a DATE-only value is never shifted into a zone, and a state name resolves.
  record('W shop date', 'a due date is printed as its own calendar day',
    fmtShopDate('2026-11-16', 'America/Los_Angeles') === 'November 16, 2026'
      && shopTimeZone('North Carolina') === shopTimeZone('NC'),
    `${fmtShopDate('2026-11-16', 'America/Los_Angeles')}, NC -> ${shopTimeZone('NC')}`)
  record('W fee inputs', 'typed fees lose leading zeros, keep decimals',
    feeWrong.length === 0,
    feeWrong.length ? feeWrong.map(([r]) => `"${r}" -> "${stripLeadingZeros(r)}"`).join('; ') : '035 -> 35, 035.00 -> 35.00, 0.50 kept, 35. kept')
  record(F, 'pre-fill: field time, else blank - never shop time, never 0',
    wrong.length === 0,
    wrong.length ? wrong.map(([m, b, w]) => `(${m}, ${b}) -> "${billedHoursFromLibrary(m)}" want "${w}"`).join('; ') : 'all five shapes')

  const zero = await api('POST', '/api/hd/repair-items', { description: `${MARK} lib zero`, shop_hours: 1.5, mobile_hours: 0, source: 'manual' })
  const zeroRows = await rest<{ id: string }>(`hd_repair_items?select=id&user_id=eq.${OWNER}&description=eq.${encodeURIComponent(`${MARK} lib zero`)}`)
  zeroRows.forEach(r => created.libraryItems.add(r.id))
  record(F, 'a NEW entry with 0 billable hours is refused',
    zero.status === 400 && zeroRows.length === 0, `-> ${zero.status}, ${zeroRows.length} row(s)`)

  const desc = `${MARK} lib fix`
  const first = await api('POST', '/api/hd/repair-items', { description: desc, shop_hours: 1.5, mobile_hours: 1, source: 'manual' })
  const firstId = String(((first.json.item ?? {}) as Record<string, unknown>).id ?? '')
  if (firstId) created.libraryItems.add(firstId)
  if (!record(F, 'a new entry with real hours saves', first.status === 201 && !!firstId, `-> ${first.status}`)) return

  const firstRow = async () => (await rest<Record<string, unknown>>(
    `hd_repair_items?id=eq.${firstId}&select=mobile_hours,shop_hours,use_count,last_used_at,description,labor_code`))[0] ?? {}
  const sameName = async () => (await rest<{ id: string }>(
    `hd_repair_items?select=id&user_id=eq.${OWNER}&description=eq.${encodeURIComponent(desc)}`))
  const firstBefore = await firstRow()

  // CORRECTED Oct 24 (the rule changed, the check is not loosened). It was "re-saving
  // the description takes the new hours": 200, the first row's mobile 2.25, uses 2.
  // Now a save of an existing name is a NEW card and the first is not touched.
  const again = await api('POST', '/api/hd/repair-items', { description: desc, shop_hours: 1.5, mobile_hours: 2.25, source: 'manual' })
  const againId = String(((again.json.item ?? {}) as Record<string, unknown>).id ?? '')
  if (againId) created.libraryItems.add(againId)
  const firstAfter = await firstRow()
  record(F, 'saving a name that already exists makes a second card; the first is untouched',
    again.status === 201 && !!againId && againId !== firstId && (await sameName()).length === 2
      && JSON.stringify(firstAfter) === JSON.stringify(firstBefore) && Number(firstAfter.mobile_hours) === 1,
    `-> ${again.status}, new id ${againId ? 'yes' : 'none'}, first row mobile ${firstAfter.mobile_hours}, uses ${firstAfter.use_count}`)

  // CORRECTED Oct 24. It was "a 0-hour re-save cannot wipe good hours": 200, mobile
  // still 2.25. Now nothing merges, so a 0-hour save of an existing name is refused
  // like any other new entry and changes nothing.
  const blank = await api('POST', '/api/hd/repair-items', { description: desc, mobile_hours: 0, source: 'manual' })
  record(F, 'a 0-hour save of an existing name is refused and changes nothing',
    blank.status === 400 && (await sameName()).length === 2 && JSON.stringify(await firstRow()) === JSON.stringify(firstBefore),
    `-> ${blank.status}`)

  // Blank book (shop) time is stored NULL, not 0 (the quote modal used to send 0).
  const noBook = await api('POST', '/api/hd/repair-items', { description: `${MARK} lib no book`, mobile_hours: 1.25, shop_hours: null, source: 'manual' })
  const noBookId = String(((noBook.json.item ?? {}) as Record<string, unknown>).id ?? '')
  if (noBookId) created.libraryItems.add(noBookId)
  const nb = noBookId ? (await rest<Record<string, unknown>>(`hd_repair_items?id=eq.${noBookId}&select=shop_hours,labor_code`))[0] : undefined
  record(F, 'a blank book figure is stored NULL, not 0',
    noBook.status === 201 && !!nb && nb.shop_hours === null, `-> ${noBook.status}, shop_hours ${nb ? JSON.stringify(nb.shop_hours) : 'no row'}`)
  record(F, 'a modal save with no equipment type gets a GN code from the database',
    !!nb && /^GN-[0-9]{4,}$/.test(String(nb.labor_code)), `code ${nb?.labor_code}`)

  // Use is counted by id, never the hours.
  const used = await api('POST', `/api/hd/repair-items/${firstId}/used`)
  const u = await firstRow()
  record(F, 'a picked card is counted by id: use_count + 1, hours untouched',
    used.status === 200 && Number(u.use_count) === Number(firstBefore.use_count) + 1
      && String(u.last_used_at) > String(firstBefore.last_used_at)
      && u.mobile_hours === firstBefore.mobile_hours && u.shop_hours === firstBefore.shop_hours && u.description === firstBefore.description,
    `-> ${used.status}, uses ${firstBefore.use_count} -> ${u.use_count}`)
  const master = (await rest<Record<string, unknown>>('hd_repair_items?select=id,use_count,last_used_at&is_master=eq.true&order=id&limit=1'))[0]
  const theirs = (await rest<Record<string, unknown>>(`hd_repair_items?select=id,use_count,last_used_at&user_id=neq.${OWNER}&is_master=eq.false&order=id&limit=1`))[0]
  if (master && theirs) {
    const m = await api('POST', `/api/hd/repair-items/${master.id}/used`)
    const t = await api('POST', `/api/hd/repair-items/${theirs.id}/used`)
    const m2 = (await rest<Record<string, unknown>>(`hd_repair_items?select=id,use_count,last_used_at&id=eq.${master.id}`))[0]
    const t2 = (await rest<Record<string, unknown>>(`hd_repair_items?select=id,use_count,last_used_at&id=eq.${theirs.id}`))[0]
    record(F, "the use count is own rows only: a catalog row and another shop's row are 404, unchanged",
      m.status === 404 && t.status === 404 && JSON.stringify(m2) === JSON.stringify(master) && JSON.stringify(t2) === JSON.stringify(theirs),
      `-> ${m.status}, ${t.status}`)
  } else {
    record(F, "the use count is own rows only: a catalog row and another shop's row are 404, unchanged", false, 'no such rows to test with')
  }
}

// ── Lc: labor cards - the hand-authoring screen (migration 166) ────────────
//
// Its own route INSERTS and never merges by description; either hour pair may be empty;
// an edit is by id and touches only that row; a delete is soft (active = false). Every
// result is read back out of the database with the service key and compared - not the
// route's answer. Then the quote modal's existing "Save to my labor library" path, and
// the 166 policies driven as the signed-in user.
async function flowLaborCards(): Promise<void> {
  const F = 'Lc labor cards'
  const COLS = 'id,user_id,labor_code,oem_labor_code,description,mobile_hours,mobile_hours_high,shop_hours,shop_hours_high,detail,suggested_related,equipment_type,equipment_category_id,scope,origin,is_master,active,source,updated_at'
  const readRow = async (id: string) => (await rest<Record<string, unknown>>(`hd_repair_items?id=eq.${id}&select=${COLS}`))[0]
  const num = (v: unknown) => (v == null ? null : Number(v))
  const activeCount = async () => (await rest<{ id: string }>(`hd_repair_items?select=id&user_id=eq.${OWNER}&active=eq.true`)).length

  const before = await activeCount()
  const written = (n: number) => `${n} operation${n !== 1 ? 's' : ''} written`
  const pg = await page('/hd/labor-cards')
  if (!record(F, 'the labor cards page renders', !!pg, pg ? 'loaded' : 'did not load')) return
  const missing = missingControls(pg!.text, ['LABOR CARDS', 'Field time', 'Shop time', 'Detail', 'Suggested related operation',
    'Equipment type', 'My category', 'Save and next', 'Recently edited', written(before)])
  record(F, 'every field, the sort and the count render', missing.length === 0 && pg!.html.includes('data-testid="labor-card-form"'),
    missing.length ? `absent: ${missing.join(', ')}` : `count reads ${before}, the database's active rows`)
  const nav = await page('/hd/dashboard')
  record(F, 'reachable from the HD navigation', !!nav && nav.html.includes('href="/hd/labor-cards"'), nav ? '' : '/hd/dashboard did not load')

  const myCat = (await rest<{ id: string }>(`hd_equipment_categories?select=id&user_id=eq.${OWNER}&is_active=eq.true&limit=1`))[0]?.id ?? null
  const theirCat = (await rest<{ id: string }>(`hd_equipment_categories?select=id&user_id=neq.${OWNER}&limit=1`))[0]?.id ?? null

  // Two DIFFERENT jobs with the SAME name - the case the repair-items POST would fold.
  const NAME = `${MARK} lc Replace engine mounts`
  const a = await api('POST', '/api/hd/labor-cards', {
    description: NAME, mobile_low: '1.5', mobile_high: '2.5', shop_low: '', shop_high: '',
    detail: 'SB-310, in the lot', suggested_related: 'Add refrigeration recovery & recharge',
    equipment_type: 'reefer', equipment_category_id: myCat ?? '',
  })
  const aId = String(((a.json.card ?? {}) as Record<string, unknown>).id ?? '')
  if (aId) created.libraryItems.add(aId)
  const b = await api('POST', '/api/hd/labor-cards', {
    description: NAME.toUpperCase(), mobile_low: '', shop_low: '3', shop_high: '',
    detail: 'Precedent, in a bay', equipment_type: 'trailer',
  })
  const bId = String(((b.json.card ?? {}) as Record<string, unknown>).id ?? '')
  if (bId) created.libraryItems.add(bId)
  if (!record(F, 'two cards with the same name both insert', a.status === 201 && b.status === 201 && !!aId && !!bId && aId !== bId,
    `-> ${a.status} ${a.json.error ?? ''}, ${b.status} ${b.json.error ?? ''}`)) return

  const ra = await readRow(aId)
  const rb = await readRow(bId)
  record(F, 'card 1 reads back field-only, every field as typed',
    !!ra && ra.user_id === OWNER && ra.description === NAME && num(ra.mobile_hours) === 1.5 && num(ra.mobile_hours_high) === 2.5
      && ra.shop_hours == null && ra.shop_hours_high == null && ra.detail === 'SB-310, in the lot'
      && ra.suggested_related === 'Add refrigeration recovery & recharge' && ra.equipment_type === 'reefer'
      && ra.equipment_category_id === myCat && ra.scope === 'private' && ra.origin === 'shop'
      && ra.is_master === false && ra.active === true,
    JSON.stringify(ra))
  record(F, 'card 2 reads back shop-only, a separate row',
    !!rb && rb.mobile_hours == null && num(rb.shop_hours) === 3 && rb.shop_hours_high == null && rb.equipment_type === 'trailer'
      && rb.detail === 'Precedent, in a bay',
    JSON.stringify(rb))
  record(F, 'a card with no hours at all is refused, nothing written',
    (await api('POST', '/api/hd/labor-cards', { description: `${MARK} lc none`, equipment_type: 'reefer' })).status === 400
      && (await rest(`hd_repair_items?select=id&description=eq.${encodeURIComponent(`${MARK} lc none`)}`)).length === 0)
  record(F, 'a high below the low is refused',
    (await api('POST', '/api/hd/labor-cards', { description: `${MARK} lc bad`, mobile_low: '3', mobile_high: '2', equipment_type: 'reefer' })).status === 400)
  const untyped = await api('POST', '/api/hd/labor-cards', { description: `${MARK} lc untyped`, mobile_low: '1' })
  record(F, 'a card with no equipment type is refused, nothing written (167: the type sets the code)',
    untyped.status === 400 && (await rest(`hd_repair_items?select=id&description=eq.${encodeURIComponent(`${MARK} lc untyped`)}`)).length === 0,
    `-> ${untyped.status} ${untyped.json.error ?? ''}`)

  // Labor codes (167): the database gives each card one, from its equipment type.
  const codeA = String(ra?.labor_code ?? '')
  const codeB = String(rb?.labor_code ?? '')
  record(F, 'each card gets a code from its type: reefer RF-, trailer TR-, never the same',
    /^RF-[0-9]{4,}$/.test(codeA) && /^TR-[0-9]{4,}$/.test(codeB) && codeA !== codeB, `${codeA}, ${codeB}`)
  const sent = await api('POST', '/api/hd/labor-cards', {
    description: `${MARK} lc sends a code`, mobile_low: '1', equipment_type: 'reefer', labor_code: 'RF-0001',
    oem_labor_code: '  SMOKE-OEM 40-112  ',
  })
  const sentId = String(((sent.json.card ?? {}) as Record<string, unknown>).id ?? '')
  if (sentId) created.libraryItems.add(sentId)
  const rs = sentId ? await readRow(sentId) : undefined
  record(F, 'a code sent by the caller is ignored; the OEM code is kept, trimmed',
    sent.status === 201 && !!rs && rs.labor_code !== 'RF-0001' && /^RF-[0-9]{4,}$/.test(String(rs.labor_code))
      && rs.oem_labor_code === 'SMOKE-OEM 40-112',
    `-> ${sent.status} ${sent.json.error ?? ''}, code ${rs?.labor_code}, oem ${JSON.stringify(rs?.oem_labor_code)}`)

  const listed = await page('/hd/labor-cards')
  record(F, 'all three render, and the count moved by exactly 3',
    !!listed && listed.html.includes(`data-card-id="${aId}"`) && listed.html.includes(`data-card-id="${bId}"`)
      && listed.html.includes(`data-card-id="${sentId}"`) && listed.text.includes(written(before + 3)),
    listed ? `want "${written(before + 3)}"` : 'did not load')
  record(F, 'each row shows its code, and the OEM code shows on this screen',
    !!listed && listed.text.includes(codeA) && listed.text.includes(codeB) && listed.text.includes(String(rs?.labor_code ?? '-'))
      && listed.text.includes('OEM SMOKE-OEM 40-112'),
    listed ? `${codeA}, ${codeB}, ${rs?.labor_code}` : 'did not load')

  // Edit card 1 by id. Card 2, same name, must not move.
  const bBefore = await readRow(bId)
  const e = await api('PATCH', `/api/hd/labor-cards/${aId}`, {
    description: NAME, mobile_low: '2', mobile_high: '', shop_low: '1.25', shop_high: '1.75',
    detail: 'SB-310, edited', suggested_related: '', equipment_type: 'reefer', equipment_category_id: '',
  })
  const ea = await readRow(aId)
  record(F, 'an edit reads back exactly as sent',
    e.status === 200 && num(ea.mobile_hours) === 2 && ea.mobile_hours_high == null && num(ea.shop_hours) === 1.25
      && num(ea.shop_hours_high) === 1.75 && ea.detail === 'SB-310, edited' && ea.suggested_related == null
      && ea.equipment_category_id == null && String(ea.updated_at) > String(ra.updated_at) && ea.labor_code === codeA,
    `-> ${e.status}, ${JSON.stringify(ea)}`)
  // A code never changes - not on a new type, not when the caller sends one.
  const retype = await api('PATCH', `/api/hd/labor-cards/${aId}`, {
    description: NAME, mobile_low: '2', shop_low: '1.25', shop_high: '1.75', detail: 'SB-310, edited',
    equipment_type: 'truck', labor_code: 'TC-0001',
  })
  const rt = await readRow(aId)
  record(F, 'a new equipment type keeps the old code, and a sent code is ignored',
    retype.status === 200 && rt.equipment_type === 'truck' && rt.labor_code === codeA,
    `-> ${retype.status} ${retype.json.error ?? ''}, type ${rt.equipment_type}, code ${rt.labor_code}`)
  record(F, 'the edit touched no other row, not even the one with the same name',
    JSON.stringify(await readRow(bId)) === JSON.stringify(bBefore))

  if (theirCat) {
    const t = await api('PATCH', `/api/hd/labor-cards/${bId}`, { description: NAME, shop_low: '3', equipment_type: 'trailer', equipment_category_id: theirCat })
    record(F, "another shop's category is refused", t.status === 400 && (await readRow(bId)).equipment_category_id == null, `-> ${t.status}`)
  } else {
    record(F, "another shop's category is refused", false, 'no other account has a category to test with')
  }
  const kurtRow = (await rest<{ id: string }>(`hd_repair_items?select=id&user_id=neq.${OWNER}&is_master=eq.false&limit=1`))[0]?.id
  const master  = (await rest<{ id: string }>('hd_repair_items?select=id&is_master=eq.true&limit=1'))[0]?.id
  if (kurtRow && master) {
    const k = await api('PATCH', `/api/hd/labor-cards/${kurtRow}`, { description: 'x', mobile_low: '1', equipment_type: 'other' })
    const m = await api('DELETE', `/api/hd/labor-cards/${master}`)
    record(F, "another shop's card and an NWI catalog row are 404 here",
      k.status === 404 && m.status === 404 && (await readRow(master)).active === true, `-> ${k.status}, ${m.status}`)
  } else {
    record(F, "another shop's card and an NWI catalog row are 404 here", false, 'no such rows to test with')
  }

  // Soft delete card 2.
  const d = await api('DELETE', `/api/hd/labor-cards/${bId}`)
  const db = await readRow(bId)
  const after = await api('GET', '/api/hd/labor-cards')
  const ids = ((after.json.cards ?? []) as Array<{ id: string }>).map(c => c.id)
  record(F, 'a delete is soft: the row stays, active false, gone from the list',
    d.status === 200 && !!db && db.active === false && !ids.includes(bId) && ids.includes(aId),
    `-> ${d.status}, active ${db?.active}, listed ${ids.includes(bId)}`)
  const gone = await page('/hd/labor-cards')
  record(F, 'the deleted card no longer renders', !!gone && !gone.html.includes(`data-card-id="${bId}"`) && gone.text.includes(written(before + 2)))
  record(F, 'a soft-deleted card keeps its code', db?.labor_code === codeB, `code ${db?.labor_code}`)

  // The picker's search runs on the server: description or code, matched as typed, and
  // a trimmed answer says it was trimmed. oem_labor_code never leaves the screen.
  const s1 = await api('GET', `/api/hd/repair-items?q=${encodeURIComponent(`${MARK} lc`)}&limit=1`)
  const s1Items = (s1.json.items ?? []) as Array<Record<string, unknown>>
  record(F, 'a trimmed search says so: total and truncated',
    s1.status === 200 && s1Items.length === 1 && Number(s1.json.total) >= 2 && s1.json.truncated === true,
    `-> ${s1.status}, ${s1Items.length} shown of ${s1.json.total}, truncated ${s1.json.truncated}`)
  const s2 = await api('GET', `/api/hd/repair-items?q=${encodeURIComponent(codeA)}&limit=8`)
  const s2Items = (s2.json.items ?? []) as Array<Record<string, unknown>>
  record(F, 'search finds a card by its labor code, and the answer carries the code',
    s2.status === 200 && s2Items.some(i => i.id === aId && i.labor_code === codeA) && s2.json.truncated === false,
    `-> ${s2.status}, ${s2Items.length} item(s)`)
  const s3 = await api('GET', `/api/hd/repair-items?q=${encodeURIComponent(`${MARK} lc%mounts`)}&limit=8`)
  record(F, 'a typed % is a percent sign, not a wildcard',
    s3.status === 200 && ((s3.json.items ?? []) as unknown[]).length === 0 && Number(s3.json.total) === 0,
    `-> ${s3.status}, ${s3.json.total} match(es)`)
  const s4 = await api('GET', `/api/hd/repair-items?q=${encodeURIComponent(NAME.toLowerCase())}&limit=8`)
  const ex = (s4.json.exact ?? null) as Record<string, unknown> | null
  record(F, 'the same-name hint finds the shop\'s own card by exact name, ignoring case',
    s4.status === 200 && !!ex && ex.id === aId && ex.labor_code === codeA, `exact ${JSON.stringify(ex)}`)
  const everything = await api('GET', '/api/hd/repair-items')
  const all = (everything.json.items ?? []) as Array<Record<string, unknown>>
  record(F, 'the OEM code is never in the picker\'s answer',
    everything.status === 200 && all.length > 0 && all.every(i => !('oem_labor_code' in i))
      && !JSON.stringify(everything.json).includes('SMOKE-OEM'),
    `${all.length} rows`)
  const svcOnly = (await rest<{ id: string }>('hd_repair_items?select=id&active=eq.true&or=(user_id.eq.' + OWNER + ',is_master.eq.true)')).length
  record(F, 'with no limit, the picker gets every row it can see - no silent cap',
    all.length === svcOnly && everything.json.truncated === false, `${all.length} returned, ${svcOnly} in the database`)

  // HD QuickWrench's Suggested Repairs send the tab as equipment_type: that kind's cards
  // plus untyped ones, never another kind's. Decisive only while the catalog holds reefer
  // cards (it is mostly reefer) - the detail says how many the unfiltered list had.
  const reeferInAll = all.filter(i => i.equipment_type === 'reefer').length
  const truckRes = await api('GET', '/api/hd/repair-items?equipment_type=truck')
  const truckItems = (truckRes.json.items ?? []) as Array<Record<string, unknown>>
  const truckOrNone = all.filter(i => i.equipment_type === 'truck' || i.equipment_type == null).length
  record(F, 'a truck diagnosis is offered truck and untyped cards only - no reefer card',
    truckRes.status === 200 && reeferInAll > 0 && truckItems.every(i => i.equipment_type === 'truck' || i.equipment_type == null)
      && truckItems.length === truckOrNone,
    `-> ${truckRes.status}, ${truckItems.length} returned (${truckOrNone} truck/untyped in all), ` +
    `${truckItems.filter(i => i.equipment_type === 'reefer').length} reefer; the unfiltered list has ${reeferInAll} reefer`)
  const reeferRes = await api('GET', '/api/hd/repair-items?equipment_type=reefer')
  const reeferItems = (reeferRes.json.items ?? []) as Array<Record<string, unknown>>
  record(F, 'a reefer diagnosis is still offered every reefer card, and untyped ones',
    reeferRes.status === 200 && reeferItems.length === all.filter(i => i.equipment_type === 'reefer' || i.equipment_type == null).length
      && reeferItems.every(i => i.equipment_type === 'reefer' || i.equipment_type == null) && reeferInAll > 0,
    `-> ${reeferRes.status}, ${reeferItems.length} returned`)

  // The database refuses an OEM code on a global row (167), checked on this smoke row.
  const glob = await fetch(`${SUPA}/rest/v1/hd_repair_items?id=eq.${sentId}`, {
    method: 'PATCH', headers: SVC_H, body: JSON.stringify({ scope: 'global' }),
  })
  record(F, 'the database refuses an OEM code on a global row',
    glob.status === 400 && (await readRow(sentId)).scope === 'private', `-> ${glob.status}`)

  // The quote modal's checkbox: the same body QuoteForm.saveLaborToLibrary sends.
  const QM = `${MARK} lc quote modal`
  const q = await api('POST', '/api/hd/repair-items', { description: QM, shop_hours: 1, mobile_hours: 1.5, requires_refrigeration: false, source: 'manual' })
  const qId = String(((q.json.item ?? {}) as Record<string, unknown>).id ?? '')
  if (qId) created.libraryItems.add(qId)
  const rq = qId ? await readRow(qId) : undefined
  const pick = await api('GET', '/api/hd/repair-items')
  record(F, '"Save to my labor library" still writes a readable row',
    q.status === 201 && !!rq && num(rq.mobile_hours) === 1.5 && num(rq.shop_hours) === 1 && rq.scope === 'private'
      && rq.origin === 'shop' && rq.source === 'manual'
      && ((pick.json.items ?? []) as Array<{ id: string }>).some(i => i.id === qId),
    `-> ${q.status} ${q.json.error ?? ''}, ${JSON.stringify(rq)}`)

  // The 166 policies, as the signed-in user with the anon key - no route in between.
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!record(F, 'the anon key is configured', !!anon && !!accessToken)) return
  const asOwner = createSupabase(SUPA, anon!, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const seen = await asOwner.from('hd_repair_items').select('user_id, is_master').limit(1000)
  const rowsSeen = seen.data ?? []
  record(F, 'RLS: reads only its own rows and the NWI catalog',
    !seen.error && rowsSeen.length > 0 && rowsSeen.every(r => r.user_id === OWNER || (r.user_id == null && r.is_master === true))
      && rowsSeen.some(r => r.is_master === true),
    `${rowsSeen.length} rows, ${rowsSeen.filter(r => r.is_master).length} catalog`)
  const tries: Array<[string, Record<string, unknown>]> = [
    ['is_master true', { is_master: true }], ['scope global', { scope: 'global' }],
    ['origin nwi', { origin: 'nwi' }], ['another user', { user_id: '00000000-0000-0000-0000-000000000001' }],
    ...(theirCat ? [["another shop's category", { equipment_category_id: theirCat }] as [string, Record<string, unknown>]] : []),
  ]
  const leaked: string[] = []
  for (const [label, extra] of tries) {
    const ins = await asOwner.from('hd_repair_items')
      .insert({ user_id: OWNER, description: `${MARK} lc rls ${label}`, mobile_hours: 1, ...extra }).select('id')
    for (const r of ins.data ?? []) { created.libraryItems.add(r.id as string); leaked.push(`insert ${label}`) }
    const up = await asOwner.from('hd_repair_items').update(extra).eq('id', aId).select('id')
    if ((up.data ?? []).length) leaked.push(`update ${label}`)
  }
  const stillPrivate = await readRow(aId)
  record(F, 'RLS: a shop cannot make a row catalog, global, NWI, someone else\'s, or point it at another shop\'s category',
    leaked.length === 0 && stillPrivate.scope === 'private' && stillPrivate.is_master === false && stillPrivate.user_id === OWNER,
    leaked.length ? `ALLOWED: ${leaked.join(', ')}` : `${tries.length} inserts and ${tries.length} updates refused`)
  const masterEdit = master ? await asOwner.from('hd_repair_items').update({ description: 'x' }).eq('id', master).select('id') : null
  record(F, 'RLS: the NWI catalog cannot be edited by a shop', !!masterEdit && (masterEdit.data ?? []).length === 0)

  // 167, with no route in between: the code cannot be changed or chosen, and a shop
  // can no longer hard-delete a row (its code would be gone with it).
  const recode = await asOwner.from('hd_repair_items').update({ labor_code: 'RF-0001' }).eq('id', aId).select('id')
  record(F, 'RLS + trigger: a shop cannot change a code',
    !!recode.error && (await readRow(aId)).labor_code === codeA,
    recode.error ? `refused: ${recode.error.message}` : `ALLOWED (${(recode.data ?? []).length} row)`)
  const chosen = await asOwner.from('hd_repair_items')
    .insert({ user_id: OWNER, description: `${MARK} lc rls chosen code`, mobile_hours: 1, labor_code: 'RF-0001' })
    .select('id, labor_code')
  for (const r of chosen.data ?? []) created.libraryItems.add(r.id as string)
  const chosenRow = (chosen.data ?? [])[0] as Record<string, unknown> | undefined
  record(F, 'trigger: a code chosen on insert is replaced by the next one',
    !chosen.error && !!chosenRow && chosenRow.labor_code !== 'RF-0001' && /^GN-[0-9]{4,}$/.test(String(chosenRow.labor_code)),
    chosen.error ? `insert refused: ${chosen.error.message}` : `got ${chosenRow?.labor_code}`)
  const hard = await asOwner.from('hd_repair_items').delete().eq('id', aId).select('id')
  record(F, 'RLS: a shop cannot hard-delete a row',
    (hard.data ?? []).length === 0 && !!(await readRow(aId)), hard.error ? `refused: ${hard.error.message}` : `${(hard.data ?? []).length} row(s) deleted`)
}

// ── X: quotes and work orders can be corrected after they are made ─────────
//
// Kurt built five work orders, made mistakes, and deleted and rebuilt all five because
// nothing could be edited. A draft or sent quote now edits in the new-quote form (PUT,
// allow-listed, the customer's link never rotated); an approved one stays locked; a
// work order's header edits through its allow-listed PATCH, never money, and locks
// once invoiced.
async function flowX(): Promise<void> {
  const F = 'X edit paths'
  const NAME  = `${MARK} edit customer`
  const NAME2 = `${MARK} edit customer fixed`
  // Q-2026-0008's real labor line shape, 1.0 h x $135.
  const line = {
    id: 'zz-x1', type: 'labor', amount: 135, quantity: 0, unit_cost: 0, amount_max: 135,
    book_hours: 0, description: `${MARK} edit labor`, part_number: '', mobile_hours: 1,
    book_hours_max: 0, recharge_added: false, mobile_hours_max: 1, requires_refrigeration: false,
  }
  const made = await api('POST', '/api/hd/quotes', {
    company_name: NAME, customer_name: NAME, customer_phone: '+15555550190', customer_email: null,
    customer_id: null, address_line1: '9 Yard Rd', address_line2: null, city: null, state: null, zip: null,
    has_corp_address: false, payment_terms: 'net30',
    unit_manufacturer: 'Thermo King', unit_model: 'S-600', unit_year: null, unit_serial: 'ZZ-NOMATCH-X',
    complaint: `${MARK} edit`, diagnosis: `${MARK} edit`,
    line_items: [line], labor_rate: 135, subtotal_labor: 135, subtotal_parts: 0,
    diagnostic_fee: 0, road_call_fee: 0, tax_rate: 0, tax_amount: 0, total: 135,
    notes: null, valid_until: null, customer_po_number: null, status: 'draft',
  })
  const quoteId = String(((made.json.quote ?? {}) as Record<string, unknown>).id ?? '')
  if (quoteId) created.hdQuotes.add(quoteId)
  await adoptSmokeCustomer(made.json.customer_id)
  if (!record(F, 'a draft quote saves', made.status === 201 && !!quoteId, `-> ${made.status}`)) return

  const detail = await page(`/hd/quotes/${quoteId}`)
  record(F, 'a draft quote offers Edit',
    !!detail && detail.html.includes(`/hd/quotes/${quoteId}/edit`), !detail ? 'did not load' : detail.html.includes('/edit') ? 'Edit link renders' : 'no Edit link')
  const editPage = await page(`/hd/quotes/${quoteId}/edit`)
  record(F, 'the edit screen is the quote form, seeded from the quote',
    !!editPage && editPage.text.includes('EDIT QUOTE') && editPage.html.includes(NAME) && editPage.text.includes('Line Items'),
    !editPage ? 'did not load' : !editPage.text.includes('EDIT QUOTE') ? 'not the edit form' : !editPage.html.includes(NAME) ? 'customer not seeded' : 'seeded')

  // Edit the draft: customer name and the money, as the form sends them.
  const twoHours = { ...line, amount: 270, amount_max: 270, mobile_hours: 2, mobile_hours_max: 2 }
  const ed = await api('PUT', `/api/hd/quotes/${quoteId}`, {
    company_name: NAME2, customer_name: NAME2, line_items: [twoHours], subtotal_labor: 270, total: 270,
    status: 'draft', quote_number: 'ZZ-HIJACK', user_id: '00000000-0000-0000-0000-000000000000',
  })
  const q1 = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=customer_name,total,status,quote_number,user_id`))[0] ?? {}
  record(F, 'editing a draft saves the changes', ed.status === 200 && q1.customer_name === NAME2 && usd(q1.total) === '270.00' && q1.status === 'draft',
    `-> ${ed.status}, ${q1.customer_name}, ${usd(q1.total)}, ${q1.status}`)
  record(F, 'the edit cannot write fields outside the allow-list',
    q1.quote_number !== 'ZZ-HIJACK' && q1.user_id === OWNER, `number ${q1.quote_number}, owner kept: ${q1.user_id === OWNER}`)

  // Send it, then edit the SENT quote: the customer's link must not change.
  const sent = await api('PUT', `/api/hd/quotes/${quoteId}`, { status: 'sent' })
  const q2 = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=status,public_token`))[0] ?? {}
  const token = String(q2.public_token ?? '')
  if (!record(F, 'marking it sent issues a customer link', sent.status === 200 && q2.status === 'sent' && !!token,
    `-> ${sent.status}, ${q2.status}, token ${token ? 'issued' : 'none'}`)) return
  const ed2 = await api('PUT', `/api/hd/quotes/${quoteId}`, {
    customer_name: NAME2, diagnosis: `${MARK} edited after send`, status: 'draft', public_token: 'zz-rotated',
  })
  const q3 = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=status,public_token,diagnosis`))[0] ?? {}
  record(F, 'editing a SENT quote keeps the same customer link',
    ed2.status === 200 && q3.public_token === token && q3.status === 'sent' && String(q3.diagnosis ?? '').includes('edited after send'),
    `-> ${ed2.status}, token ${q3.public_token === token ? 'unchanged' : 'CHANGED'}, ${q3.status}`)
  const pub = await page(`/hd/quote/${token}`)
  record(F, 'the customer link still opens, showing the edit',
    !!pub && pub.text.includes('edited after send'), !pub ? 'link did not load' : pub.text.includes('edited after send') ? 'shows the change' : 'old content')

  // Approve it: from here it is LOCKED.
  const conv = await api('POST', `/api/hd/quotes/${quoteId}/work-order`, { record_verbal_approval: true, note: `${MARK} edit` })
  const wos = await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${quoteId}&select=id,labor_rate,total_amount`)
  wos.forEach(w => created.hdWorkOrders.add(String(w.id)))
  if (!record(F, 'the quote is approved into a work order', conv.status === 200 && wos.length === 1, `-> ${conv.status}`)) return
  const locked = await api('PUT', `/api/hd/quotes/${quoteId}`, { customer_name: `${MARK} too late`, total: 1 })
  const q4 = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=customer_name,total,status`))[0] ?? {}
  record(F, 'an APPROVED quote refuses edits',
    locked.status === 409 && q4.customer_name === NAME2 && usd(q4.total) === '270.00',
    `-> ${locked.status}, ${q4.status}, total ${usd(q4.total)}`)
  const lockedDetail = await page(`/hd/quotes/${quoteId}`)
  const lockedEdit = await page(`/hd/quotes/${quoteId}/edit`)
  record(F, 'the approved quote says it is locked, and why',
    !!lockedDetail && lockedDetail.text.includes('Locked') && !lockedDetail.html.includes(`/hd/quotes/${quoteId}/edit`)
      && !!lockedEdit && lockedEdit.text.includes('is locked') && lockedEdit.text.includes('agreed to these numbers'),
    !lockedDetail || !lockedEdit ? 'a page did not load' : lockedEdit.text.includes('is locked') ? 'locked, with the reason' : 'no lock notice')

  // ── THE WORK ORDER HEADER ────────────────────────────────────────────────
  const woId = String(wos[0].id)
  const before = wos[0]
  const woDetail = await page(`/hd/work-orders/${woId}`)
  record(F, 'an open work order offers Edit Details',
    !!woDetail && woDetail.text.includes('Edit Details'), !woDetail ? 'did not load' : woDetail.text.includes('Edit Details') ? 'renders' : 'absent')
  const woEdit = await page(`/hd/work-orders/${woId}/edit`)
  record(F, 'the work order edit screen renders the header fields',
    !!woEdit && missingControls(woEdit.text, ['CUSTOMER', 'UNIT', 'Complaint', 'Diagnosis', 'Scheduled', 'Save Changes']).length === 0,
    !woEdit ? 'did not load' : missingControls(woEdit.text, ['CUSTOMER', 'UNIT', 'Complaint', 'Diagnosis', 'Scheduled', 'Save Changes']).join(', ') || 'all render')

  const patch = await api('PATCH', `/api/hd/work-orders/${woId}`, {
    customer_name: `${MARK} wo fixed`, unit_number: 'ZZ-X-UNIT', unit_year: '2019',
    service_requests: `${MARK} fixed complaint`, comments: `${MARK} fixed diagnosis`,
    scheduled_at: '2026-10-20T14:00:00.000Z',
    // Money that must NOT move through this route.
    labor_rate: 999, total_amount: 1, tax_amount: 1,
  })
  const w = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=*`))[0] ?? {}
  record(F, 'the header edit saves customer, unit, complaint, diagnosis and schedule',
    patch.status === 200 && w.customer_name === `${MARK} wo fixed` && w.unit_number === 'ZZ-X-UNIT'
      && w.service_requests === `${MARK} fixed complaint` && w.comments === `${MARK} fixed diagnosis`
      && new Date(String(w.scheduled_at)).toISOString() === '2026-10-20T14:00:00.000Z',
    `-> ${patch.status} ${String(patch.json.error ?? '')}`)
  if ('unit_year' in w) {
    record(F, 'the header edit saves the unit year (159)', w.unit_year === '2019', String(w.unit_year))
  } else {
    const notSaved = (patch.json.not_saved ?? []) as string[]
    record(F, 'before 159 the unit year is reported as not saved, not dropped silently',
      notSaved.includes('unit_year'), `not_saved: ${notSaved.join(', ') || 'nothing'}`)
  }
  record(F, 'money does not move through the header edit',
    String(w.labor_rate) === String(before.labor_rate) && String(w.total_amount) === String(before.total_amount),
    `labor_rate ${w.labor_rate}, total ${w.total_amount}`)
  const woAfter = await page(`/hd/work-orders/${woId}`)
  record(F, 'the work order shows the corrected complaint',
    !!woAfter && woAfter.text.includes('fixed complaint') && woAfter.text.includes('ZZ-X-UNIT'),
    !woAfter ? 'did not load' : woAfter.text.includes('fixed complaint') ? 'renders' : 'old text')

  // THE UNIT LINK through the PATCH: one of this shop's units links; an id from
  // anywhere else is refused rather than trusted to the foreign key.
  const unitRes = await fetch(`${SUPA}/rest/v1/hd_units`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, unit_number: 'ZZ-X-LINK', manufacturer: 'Thermo King', model: 'S-600', serial_number: 'ZZSERIALX01', status: 'active' }),
  })
  const linkUnitId = unitRes.ok ? String(((await unitRes.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (linkUnitId) created.fleetUnits.add(linkUnitId)
  if (record(F, 'a unit is arranged to link', !!linkUnitId, `-> ${unitRes.status}`)) {
    const linked = await api('PATCH', `/api/hd/work-orders/${woId}`, { unit_id: linkUnitId })
    const wl = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=unit_id`))[0] ?? {}
    record(F, 'the PATCH links the work order to one of the shop\'s units',
      linked.status === 200 && wl.unit_id === linkUnitId, `-> ${linked.status}, unit ${wl.unit_id ?? 'null'}`)
    // A unit id that is not this shop's - a random uuid stands in for another account's.
    const foreign = await api('PATCH', `/api/hd/work-orders/${woId}`, { unit_id: '00000000-0000-4000-8000-000000000000' })
    const wf = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=unit_id`))[0] ?? {}
    record(F, 'the PATCH refuses a unit that is not the shop\'s',
      foreign.status === 400 && wf.unit_id === linkUnitId, `-> ${foreign.status}, unit still ${wf.unit_id === linkUnitId ? 'ours' : wf.unit_id}`)
  }

  // Invoiced: locked on the server, and the button is gone.
  await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${woId}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ status: 'invoiced' }) })
  const late = await api('PATCH', `/api/hd/work-orders/${woId}`, { customer_name: `${MARK} too late` })
  const lateDetail = await page(`/hd/work-orders/${woId}`)
  record(F, 'an invoiced work order refuses header edits and hides Edit Details',
    late.status === 409 && !!lateDetail && !lateDetail.text.includes('Edit Details'),
    `-> ${late.status}, button ${lateDetail?.text.includes('Edit Details') ? 'still shown' : 'hidden'}`)
}

// ── Y: the equipment rollup reads one account, against the LIVE database ──
//
// The pure tests (scripts/verify-equipment-rollup.ts) prove the arithmetic ignores
// another shop's rows. This proves the READ does: the loader runs on a client signed in
// as the smoke owner - RLS in force, exactly as a page would - and is asked for ANOTHER
// account's id. It must come back empty. Asked for its own id, it must not.
async function flowY(): Promise<void> {
  const F = 'Y equipment RLS'
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!record(F, 'the anon key is configured', !!anon && !!accessToken, anon ? 'present' : 'NEXT_PUBLIC_SUPABASE_ANON_KEY missing')) return
  const asOwner = createSupabase(SUPA, anon!, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  // Any OTHER account that has HD rows - read with the service key only to pick one.
  const other = (await rest<{ user_id: string }>(`hd_units?select=user_id&user_id=neq.${OWNER}&limit=1`))[0]?.user_id
  if (!record(F, 'another account with HD units exists to test against', !!other, other ? 'found' : 'none - cannot test isolation')) return

  const year = { from: `${new Date().getFullYear()}-01-01`, to: `${new Date().getFullYear()}-12-31` }
  try {
    const theirs = await loadRollupInput(asOwner, other!, year, 'America/New_York')
    const leaked = theirs.units.length + theirs.invoices.length + theirs.workOrders.length + theirs.categories.length + theirs.fleets.length
    record(F, 'asking for another account\'s rows returns none of them', leaked === 0,
      `${theirs.units.length} units, ${theirs.invoices.length} invoices, ${theirs.workOrders.length} work orders, ${theirs.categories.length} categories`)

    const mine = await loadRollupInput(asOwner, OWNER, year, 'America/New_York')
    record(F, 'its own rows are readable (the control)', mine.units.length > 0 && mine.workOrders.length > 0,
      `${mine.units.length} units, ${mine.workOrders.length} work orders`)
    record(F, 'every row read belongs to the signed-in account',
      [...mine.units, ...mine.invoices, ...mine.workOrders, ...mine.categories, ...mine.fleets].every(r => r.user_id === OWNER))
    const jobs = jobsFor(mine)
    const byCat = rollupByCategory(mine, jobs)
    const byUnit = rollupByUnit(mine, jobs)
    const catSum = byCat.reduce((s, c) => s + c.invoiced, 0)
    const jobSum = jobs.reduce((s, j) => s + j.invoiced, 0)
    record(F, 'the category table accounts for every job - nothing dropped',
      byCat.reduce((s, c) => s + c.jobs, 0) === jobs.length && Math.abs(catSum - jobSum) < 0.005,
      `${jobs.length} jobs, ${byCat.length} category rows, ${byUnit.length} unit rows, invoiced ${usd(catSum)}`)
  } catch (e) {
    record(F, 'the loader runs as the signed-in user', false, e instanceof Error ? e.message : String(e))
  }
}

// ── W: LD document lines - several lines, detail, $0.00, unchanged, no-op ─────
//
// docs/NWI-ESTIMATE-DOCUMENT-SPEC.md section 7 items 1-2, on the customer's copy.
// The quote is built the way the editor builds it - EditItems through the shared
// line model, money through lib/document-money - not a hand-typed row shape, so the
// fixture is one the product can actually produce. Asserted against RENDERED HTML.
async function flowW(): Promise<void> {
  const F = 'W doc lines'
  const DETAIL = 'Disarm the SRS system, remove the steering wheel,\ntransfer the sensor and reassemble the column.'
  const items: EditItem[] = [
    { _id: 'w1', kind: 'labor', description: `${MARK} Labor: Clock Spring Replacement`, part_number: '',
      quantity: 1.5, unit_price: shop.labor_rate, detail: DETAIL },
    { _id: 'w2', description: `${MARK} Clock spring`, part_number: 'SMOKE-CS', quantity: 1, unit_price: 80 },
    { _id: 'w3', kind: 'labor', description: `${MARK} Diagnostic scan`, part_number: '',
      quantity: 0.5, unit_price: shop.labor_rate, included: true },
    { _id: 'w4', description: `${MARK} Steering column bolt kit`, part_number: '', quantity: 1, unit_price: 12, customer_supplied: true },
    { _id: 'w5', description: `${MARK} Shop rag`, part_number: '', quantity: 1, unit_price: 0 },
  ]
  const money = documentMoney({
    items, markupPct: shop.markup, laborRate: shop.labor_rate, taxPct: shop.taxParts,
    taxSettings: { tax_parts: shop.taxOnParts, tax_labor: shop.taxOnLabor, tax_rate_parts: shop.taxParts, tax_rate_labor: shop.taxLabor },
    extrasSettings: EXTRAS_OFF, extras: { travelHours: 0, mileageMiles: 0 },
  })
  const c = await api('POST', '/api/quotes', { notes: `${MARK} W - document lines`, ...money.columns })
  const qId = (c.json.quote as { id?: string } | undefined)?.id
  if (!record(F, 'a quote with several lines saves', (c.status === 201 || c.status === 200) && !!qId,
    `-> ${c.status} ${qId ? '' : JSON.stringify(c.json).slice(0, 130)}`)) return
  created.quotes.add(qId!)

  const stored = (await rest(`quotes?select=*&id=eq.${qId}`))[0]
  const li = (stored.line_items ?? []) as Array<Record<string, unknown>>
  record(F, 'all five lines stored, in the order arranged',
    li.length === 5 && li.map(l => l.description).join('|') === items.map(i => i.description).join('|'),
    `${li.length} lines`)
  record(F, 'labour lines are typed and summed into labor_hours (1.5 + 0.5)',
    li.filter(l => l.type === 'labor').length === 2 && Number(stored.labor_hours) === 2, `labor_hours ${stored.labor_hours}`)
  record(F, 'detail, included and customer-supplied are stored on their lines',
    li[0].detail === DETAIL && li[2].is_included === true && li[3].customer_supplied === true &&
    Number(li[2].total) === 0 && Number(li[3].total) === 0)

  // A link without SENDING it: preview mints the token and leaves the quote a draft.
  const prev = await api('POST', `/api/quotes/${qId}/send`, { method: 'link', preview: true })
  const url  = String(prev.json.quote_url ?? '')
  const token = url.split('/quote/')[1]
  if (!record(F, 'a customer link exists (preview - not sent)', !!token, `-> ${prev.status}`)) return

  const res = await fetch(`${BASE}/quote/${token}`)
  if (!record(F, 'the customer copy loads', res.ok, `-> ${res.status}`)) return
  const html = await res.text()
  const text = visibleText(html)
  record(F, 'the customer copy shows every line', items.every(i => text.includes(i.description)),
    items.filter(i => !text.includes(i.description)).map(i => i.description).join(', ') || '5 of 5')
  // The detail prints in its own indented element, under its line, with its line break.
  const detailEl = html.match(/data-testid="line-detail"[^>]*>([\s\S]*?)<\/span>/)
  record(F, 'the line detail prints under its line, smaller and indented',
    !!detailEl && visibleText(detailEl[1]).includes('Disarm the SRS system') && /pl-3/.test(html.slice(html.indexOf('data-testid="line-detail"') - 200, html.indexOf('data-testid="line-detail"') + 200)),
    detailEl ? 'line-detail element present' : 'no line-detail element')
  const detailAt = html.indexOf('Disarm the SRS system')
  const lineAt   = html.indexOf(items[0].description)
  record(F, 'the detail follows its own line, not another', lineAt >= 0 && detailAt > lineAt && detailAt - lineAt < 1500,
    `line @${lineAt}, detail @${detailAt}`)
  // Each $0.00 line prints $0.00 in its own row - never blank, never a dash.
  const rowOf = (desc: string) => {
    const at = html.indexOf(desc)
    const start = html.lastIndexOf('<tr', at)
    const end = html.indexOf('</tr>', at)
    return at < 0 || start < 0 || end < 0 ? '' : visibleText(html.slice(start, end))
  }
  const zeroRows = [items[2], items[3], items[4]].map(i => ({ d: i.description, row: rowOf(i.description) }))
  record(F, 'every $0.00 line renders $0.00 cleanly - no blank, no dash',
    zeroRows.every(z => z.row.includes('$0.00') && !/[—–]\s*$/.test(z.row.trim())),
    zeroRows.map(z => `${z.d.replace(`${MARK} `, '')}: "${z.row.replace(/\s+/g, ' ').trim().slice(-40)}"`).join(' | '))
  record(F, 'the included line says "included"; the customer part says so',
    /included/i.test(zeroRows[0].row) && /customer supplied/i.test(zeroRows[1].row))
  record(F, 'the customer copy shows the stored total', text.includes(usd(stored.grand_total)) ||
    text.includes(Number(stored.grand_total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })),
    `stored ${usd(stored.grand_total)}`)

  // ── A no-op save: open it the way the editor does and save without a change ──
  const markup = markupOnReopen(stored.parts_markup_percent as number | null)
  const reopened = fromLineItems(stored.line_items as never, markup.percent, undefined, { withLabor: true })
  const ext = documentExtras(stored)
  const again = documentMoney({
    items: reopened, markupPct: markup.percent, laborRate: Number(stored.labor_rate ?? 0),
    taxPct: Number(stored.tax_percent ?? 0),
    taxSettings: documentTaxSettings(stored.tax_breakdown, null, Number(stored.tax_percent ?? 0)),
    extrasSettings: ext.settings, extras: ext.input, stored,
  })
  const put = await api('PUT', `/api/quotes/${qId}`, { ...again.columns, notes: stored.notes, customer_name: '', customer_phone: '' })
  const after = (await rest(`quotes?select=*&id=eq.${qId}`))[0]
  const moved = ['grand_total', 'tax_amount', 'labor_subtotal', 'parts_subtotal', 'labor_hours']
    .filter(k => Number(after[k]) !== Number(stored[k]))
  record(F, 'a no-op save changes no total and no line',
    put.status === 200 && moved.length === 0 && JSON.stringify(after.line_items) === JSON.stringify(stored.line_items),
    put.status !== 200 ? `PUT -> ${put.status} ${JSON.stringify(put.json).slice(0, 120)}`
      : moved.length ? moved.map(k => `${k} ${stored[k]} -> ${after[k]}`).join('; ') : `grand ${usd(after.grand_total)} unchanged`)

  // ── An existing document prints as it did ──
  // A real, already-sent quote and invoice of the owner's (not the suite's), read only.
  // Nothing they store carries the new fields, so none of the new markup may appear,
  // and the total they print is still the stored total.
  const oldQ = (await rest(`quotes?select=public_token,grand_total,notes&user_id=eq.${OWNER}&status=eq.sent&public_token=not.is.null&order=created_at.asc&limit=5`))
    .find(q => !String(q.notes ?? '').includes(MARK))
  if (record(F, 'an existing sent quote to compare', !!oldQ, oldQ ? '' : 'none on the owner account')) {
    const r = await fetch(`${BASE}/quote/${oldQ!.public_token}`)
    const h = await r.text()
    record(F, 'an existing quote prints unchanged - no detail, flag or terms markup, same total',
      r.ok && !h.includes('data-testid="line-detail"') && !h.includes('data-testid="line-flag"') &&
      !h.includes('data-testid="terms-block"') && !h.includes('data-testid="discount-row"') &&
      (visibleText(h).includes(usd(oldQ!.grand_total)) || visibleText(h).includes(Number(oldQ!.grand_total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))),
      `-> ${r.status}, stored ${usd(oldQ!.grand_total)}`)
  }
  const oldI = (await rest(`invoices?select=public_token,total,notes&user_id=eq.${OWNER}&public_token=not.is.null&order=created_at.asc&limit=5`))
    .find(i => !String(i.notes ?? '').includes(MARK))
  if (record(F, 'an existing invoice to compare', !!oldI, oldI ? '' : 'none on the owner account')) {
    const r = await fetch(`${BASE}/invoice/${oldI!.public_token}`)
    const h = await r.text()
    record(F, 'an existing invoice prints unchanged - no detail, terms, pay-link or discount markup',
      r.ok && !h.includes('data-testid="line-detail"') && !h.includes('data-testid="terms-block"') &&
        !h.includes('data-testid="pay-link"') && !h.includes('data-testid="discount-row"'),
      `-> ${r.status}`)
  }
}

// ── Tm: the terms block, end to end (migration 164, spec 2.8) ────────────────
//
// Settings saves the three fields; a quote records the shop's terms at its first SEND
// and an invoice at FINALIZE; the customer's copy prints what the document recorded;
// and changing Settings afterwards does not rewrite a document the customer already
// has. The owner's real terms are read first and written back in a finally - and the
// cleanup sweeps a marker left by a crashed run.
async function flowTerms(): Promise<void> {
  const F = 'Tm terms'
  const COLS = 'warranty_terms,customer_supplied_parts_clause,pay_link_url,default_payment_terms,default_payment_instructions'
  const original = (await rest(`profiles?select=${COLS}&id=eq.${OWNER}`))[0]
  if (!record(F, 'the 164 columns exist on the owner profile', !!original && 'warranty_terms' in original,
    original ? '' : 'profiles read failed - is migration 164 applied?')) return

  const WARRANTY_1 = `${MARK} 90 days / 4,000 miles on workmanship.`
  const CLAUSE     = `${MARK} Customer parts are installed without warranty; re-diagnosis is billable.`
  const PAY_LINK   = 'https://pay.example.com/smoke-shop'
  const WARRANTY_2 = `${MARK} CHANGED AFTER SEND - must not appear on a sent document.`
  try {
    // ── Settings ──
    const bad = await api('PUT', '/api/user/profile', { pay_link_url: 'http://pay.example.com/plain' })
    const evil = await api('PUT', '/api/user/profile', { pay_link_url: 'javascript:alert(1)' })
    record(F, 'a non-https or script pay link is refused with a readable message',
      bad.status === 400 && evil.status === 400 && /https/.test(String(bad.json.error ?? '')),
      `http -> ${bad.status}, javascript: -> ${evil.status}`)
    const save = await api('PUT', '/api/user/profile', {
      warranty_terms: `  ${WARRANTY_1}  `, customer_supplied_parts_clause: CLAUSE, pay_link_url: PAY_LINK,
    })
    const saved = (await rest(`profiles?select=${COLS}&id=eq.${OWNER}`))[0]
    if (!record(F, 'Settings saves warranty, clause and pay link (trimmed)',
      save.status === 200 && saved.warranty_terms === WARRANTY_1 && saved.customer_supplied_parts_clause === CLAUSE &&
        saved.pay_link_url === PAY_LINK,
      save.status !== 200 ? `-> ${save.status} ${JSON.stringify(save.json).slice(0, 140)}` : '')) return
    const settings = await page('/settings')
    record(F, 'the Settings page renders the three fields with the saved values',
      !!settings && missingControls(settings.text, ['Pay link (optional)', 'Warranty terms', 'Customer-supplied parts']).length === 0 &&
        settings.html.includes(WARRANTY_1) && settings.html.includes(PAY_LINK) && !settings.text.includes('need migration 164'),
      !settings ? 'did not load'
        : missingControls(settings.text, ['Pay link (optional)', 'Warranty terms', 'Customer-supplied parts']).join(', ') ||
          (settings.html.includes(WARRANTY_1) ? 'renders' : 'saved warranty not in the field'))

    // ── A quote records the terms at its first send ──
    const items: EditItem[] = [
      { _id: 't1', description: `${MARK} Terms check part`, part_number: '', quantity: 1, unit_price: 40 },
    ]
    const money = documentMoney({
      items, markupPct: shop.markup, laborRate: shop.labor_rate, taxPct: shop.taxParts,
      taxSettings: { tax_parts: shop.taxOnParts, tax_labor: shop.taxOnLabor, tax_rate_parts: shop.taxParts, tax_rate_labor: shop.taxLabor },
      extrasSettings: EXTRAS_OFF, extras: { travelHours: 0, mileageMiles: 0 },
    })
    const c = await api('POST', '/api/quotes', { notes: `${MARK} Tm - terms`, ...money.columns })
    const qId = (c.json.quote as { id?: string } | undefined)?.id
    if (!record(F, 'a quote saves', !!qId, `-> ${c.status}`)) return
    created.quotes.add(qId!)

    // A preview link is not a send: nothing may be recorded yet.
    await api('POST', `/api/quotes/${qId}/send`, { method: 'link', preview: true })
    const draft = (await rest(`quotes?select=terms_snapshot,status&id=eq.${qId}`))[0]
    record(F, 'a preview link records no terms (not sent)', draft.terms_snapshot === null, `status ${draft.status}`)

    // 'link' is a real send with no SMS or email: the tech hands the link over.
    const sent = await api('POST', `/api/quotes/${qId}/send`, { method: 'link' })
    const token = String(sent.json.quote_url ?? '').split('/quote/')[1]
    const q = (await rest(`quotes?select=terms_snapshot,status&id=eq.${qId}`))[0]
    const qs = q.terms_snapshot as Record<string, unknown> | null
    record(F, 'the send records the shop\'s terms on the quote',
      sent.status === 200 && q.status === 'sent' && !!qs && qs.version === 1 && qs.warranty === WARRANTY_1 &&
        qs.customer_supplied_clause === CLAUSE && qs.pay_link === PAY_LINK &&
        qs.payment_terms === (saved.default_payment_terms ?? null) &&
        qs.payment_instructions === ((String(saved.default_payment_instructions ?? '').trim()) || null),
      `-> ${sent.status}, status ${q.status}, snapshot ${qs ? JSON.stringify(qs).slice(0, 120) : 'null'}`)
    if (!record(F, 'the sent quote has a customer link', !!token, `-> ${sent.status}`)) return

    const readQuote = async () => {
      const r = await fetch(`${BASE}/quote/${token}`)
      const h = await r.text()
      const m = h.match(/<div data-testid="terms-block"[\s\S]*?<\/div>\s*<\/div>/)
      return { ok: r.ok, status: r.status, block: m ? visibleText(m[0]) : '', blockHtml: m?.[0] ?? '' }
    }
    const qp = await readQuote()
    const qWant = ['Terms', 'Warranty', WARRANTY_1, 'Customer-supplied parts', CLAUSE, 'How to pay', 'Pay online']
    if (saved.default_payment_terms) qWant.push('Payment terms')
    record(F, 'the customer\'s quote prints the Terms block with every recorded row',
      qp.ok && qWant.every(w => qp.block.includes(w)),
      !qp.ok ? `-> ${qp.status}` : qp.block ? `missing: ${qWant.filter(w => !qp.block.includes(w)).join(', ') || 'none'}` : 'no terms-block')
    record(F, 'the quote\'s pay link is the recorded https link, opened safely',
      qp.blockHtml.includes(`href="${PAY_LINK}"`) && /rel="noopener noreferrer nofollow"/.test(qp.blockHtml))

    // ── Settings change after the send ──
    const change = await api('PUT', '/api/user/profile', { warranty_terms: WARRANTY_2 })
    await api('POST', `/api/quotes/${qId}/send`, { method: 'link' })
    const qAfter = (await rest(`quotes?select=terms_snapshot&id=eq.${qId}`))[0]
    const qp2 = await readQuote()
    record(F, 'changing Settings and resending keeps the terms the quote recorded',
      change.status === 200 && (qAfter.terms_snapshot as Record<string, unknown>)?.warranty === WARRANTY_1 &&
        (qAfter.terms_snapshot as Record<string, unknown>)?.captured_at === qs?.captured_at &&
        qp2.block.includes(WARRANTY_1) && !qp2.block.includes(WARRANTY_2),
      `stored warranty "${String((qAfter.terms_snapshot as Record<string, unknown>)?.warranty ?? '').slice(0, 40)}"`)

    // ── An invoice records the terms at finalize ──
    const lineTotal = 40
    const inv = await api('POST', '/api/invoices', {
      invoice_number: `${MARK}-TERMS-${Date.now()}`, notes: `${MARK} Tm - terms`,
      line_items: [{ description: `${MARK} Terms check part`, quantity: 1, unit_price: lineTotal, total: lineTotal }],
      subtotal: lineTotal, tax_rate: 0, tax_amount: 0, total: lineTotal, invoice_status: 'in_progress',
    })
    const invId = (inv.json.invoice as { id?: string } | undefined)?.id
    if (!record(F, 'an in-progress invoice saves', !!invId, `-> ${inv.status} ${invId ? '' : JSON.stringify(inv.json).slice(0, 120)}`)) return
    created.invoices.add(invId!)
    const before = (await rest(`invoices?select=terms_snapshot&id=eq.${invId}`))[0]
    record(F, 'an in-progress invoice records no terms yet', before.terms_snapshot === null)

    const fin = await api('POST', `/api/invoices/${invId}/finalize`)
    const fi = (await rest(`invoices?select=terms_snapshot,public_token,invoice_status&id=eq.${invId}`))[0]
    const isnap = fi.terms_snapshot as Record<string, unknown> | null
    record(F, 'finalize records the shop\'s terms as they stand now',
      (fin.status === 200 || fin.status === 201) && !!isnap && isnap.warranty === WARRANTY_2 &&
        isnap.customer_supplied_clause === CLAUSE && isnap.pay_link === PAY_LINK,
      `-> ${fin.status}, ${isnap ? `warranty "${String(isnap.warranty).slice(0, 40)}"` : 'no snapshot'}`)

    const readInvoice = async () => {
      const r = await fetch(`${BASE}/invoice/${fi.public_token}`)
      const h = await r.text()
      const m = h.match(/<div data-testid="terms-block"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/)
      const pay = h.match(/<a[^>]*data-testid="pay-link"[^>]*>/)
      return { ok: r.ok, status: r.status, block: m ? visibleText(m[0]) : '', pay: pay?.[0] ?? '' }
    }
    const ip = await readInvoice()
    record(F, 'the customer\'s invoice prints warranty and clause in the Terms block',
      ip.ok && [WARRANTY_2, CLAUSE, 'Warranty', 'Customer-supplied parts'].every(w => ip.block.includes(w)),
      !ip.ok ? `-> ${ip.status}` : ip.block ? ip.block.slice(0, 120) : 'no terms-block')
    record(F, 'the invoice\'s Terms block does not repeat payment terms or How to pay',
      !!ip.block && !ip.block.includes('Payment terms') && !ip.block.includes('How to pay'))
    record(F, 'the invoice prints the recorded pay link under How to Pay',
      ip.pay.includes(`href="${PAY_LINK}"`) && ip.pay.includes('noopener'), ip.pay ? ip.pay.slice(0, 120) : 'no pay-link')

    // Reopen, change Settings, finalize again: the invoice keeps what it recorded.
    await api('POST', `/api/invoices/${invId}/reopen`)
    await api('PUT', '/api/user/profile', { warranty_terms: WARRANTY_1, pay_link_url: '' })
    const fin2 = await api('POST', `/api/invoices/${invId}/finalize`)
    const fi2 = (await rest(`invoices?select=terms_snapshot&id=eq.${invId}`))[0]
    const ip2 = await readInvoice()
    record(F, 'refinalizing after a Settings change keeps the recorded terms and link',
      (fin2.status === 200 || fin2.status === 201) &&
        (fi2.terms_snapshot as Record<string, unknown>)?.warranty === WARRANTY_2 &&
        ip2.block.includes(WARRANTY_2) && !ip2.block.includes(WARRANTY_1) && ip2.pay.includes(PAY_LINK),
      `-> ${fin2.status}, stored warranty "${String((fi2.terms_snapshot as Record<string, unknown>)?.warranty ?? '').slice(0, 40)}"`)
  } finally {
    // The owner's own terms, exactly as they were - service role, so even values the
    // route would now refuse go back untouched.
    const r = await fetch(`${SUPA}/rest/v1/profiles?id=eq.${OWNER}`, {
      method: 'PATCH', headers: SVC_H,
      body: JSON.stringify({
        warranty_terms: original.warranty_terms ?? null,
        customer_supplied_parts_clause: original.customer_supplied_parts_clause ?? null,
        pay_link_url: original.pay_link_url ?? null,
      }),
    })
    const back = (await rest(`profiles?select=${COLS}&id=eq.${OWNER}`))[0]
    record(F, 'the owner\'s terms are restored to what they were',
      r.ok && back.warranty_terms === original.warranty_terms &&
        back.customer_supplied_parts_clause === original.customer_supplied_parts_clause && back.pay_link_url === original.pay_link_url,
      `-> ${r.status}`)
  }
}

// ── Dc: the discount, end to end (migration 165) ────────────────────────────
//
// The brief's worked example on a real quote: labour 870.00, parts 822.39, 7.75% on
// each, $100 off the whole document -> 1715.80. Saved, printed for the customer,
// saved again with nothing changed, carried to an invoice, changed on the invoice
// while it is in progress, finalized and printed. Then the subscriber's case: an
// invoice already in progress with NO discount takes one without being recreated.
// And a quote -> work order -> invoice carry. Every row is the suite's and is deleted.
//
// Before 165 is applied the discount cannot be stored, so those steps FAIL and say
// so; what can be proven without it (a discount is refused readably, nothing old
// prints a discount row) is still checked.
async function flowDiscount(): Promise<void> {
  const F = 'Dc discount'
  const TAX = { tax_parts: true, tax_labor: true, tax_rate_parts: 7.75, tax_rate_labor: 7.75 }
  const REASON = `${MARK} fleet customer`
  const items: EditItem[] = [
    { _id: 'd1', kind: 'labor', description: `${MARK} Labor: brake job`, part_number: '', quantity: 8.7, unit_price: 100 },
    { _id: 'd2', description: `${MARK} Brake parts`, part_number: 'SMOKE-BRK', quantity: 1, unit_price: 822.39 },
  ]
  const priced = (d: unknown) => documentMoney({
    items, markupPct: 0, laborRate: 100, taxPct: 7.75, taxSettings: TAX,
    extrasSettings: EXTRAS_OFF, extras: { travelHours: 0, mileageMiles: 0 }, discount: normalizeDiscount(d),
  })
  const money = priced({ type: 'flat', value: 100, scope: 'document', reason: REASON })
  record(F, 'the worked example prices to 1715.80 (labor 818.59, parts 773.80, tax 63.44 + 59.97)',
    money.grandTotal === 1715.8 && money.taxBreakdown?.labor?.amount === 63.44 && money.taxBreakdown?.parts?.amount === 59.97,
    `${money.grandTotal}`)

  // ── Is 165 applied? ──
  const probe = await fetch(`${SUPA}/rest/v1/quotes?select=discount&limit=1`, { headers: SVC_H })
  const has165 = probe.ok
  if (!has165) {
    const c = await api('POST', '/api/quotes', { notes: `${MARK} Dc - before 165`, ...money.columns })
    const qId = (c.json.quote as { id?: string } | undefined)?.id
    if (qId) created.quotes.add(qId)
    record(F, 'before 165: a quote WITH a discount is refused readably, never saved without it',
      c.status === 409 && /migration 165/i.test(String(c.json.error ?? '')) && !qId,
      `-> ${c.status} ${String(c.json.error ?? '').slice(0, 90)}`)
    const plain = await api('POST', '/api/quotes', { notes: `${MARK} Dc - before 165, none`, ...priced(null).columns })
    const pId = (plain.json.quote as { id?: string } | undefined)?.id
    if (pId) created.quotes.add(pId)
    record(F, 'before 165: a quote with NO discount still saves', plain.status === 201 && !!pId, `-> ${plain.status}`)
    record(F, 'migration 165 applied - the discount can be stored', false,
      'quotes.discount does not exist yet: apply supabase/migrations/165_document_discount.sql, then rerun')
    return
  }

  // ── The quote ──
  const c = await api('POST', '/api/quotes', { notes: `${MARK} Dc - discount`, ...money.columns })
  const qId = (c.json.quote as { id?: string } | undefined)?.id
  if (!record(F, 'a quote with a discount saves', c.status === 201 && !!qId, `-> ${c.status} ${qId ? '' : JSON.stringify(c.json).slice(0, 120)}`)) return
  created.quotes.add(qId!)
  const q = (await rest(`quotes?select=*&id=eq.${qId}`))[0]
  const qd = q.discount as Record<string, unknown> | null
  record(F, 'stored: 1715.80, tax 123.41, $100 split 51.41 labor / 48.59 parts, with the reason',
    Number(q.grand_total) === 1715.8 && Number(q.tax_amount) === 123.41 && qd?.amount === 100 &&
      qd?.labor_amount === 51.41 && qd?.parts_amount === 48.59 && qd?.reason === REASON,
    `grand ${q.grand_total}, tax ${q.tax_amount}, discount ${JSON.stringify(qd)?.slice(0, 80)}`)

  // A record that contradicts itself is refused, never stored as a negative total.
  const bad = await api('PUT', `/api/quotes/${qId}`, {
    ...money.columns, notes: q.notes, customer_name: '', customer_phone: '',
    discount: { ...(qd ?? {}), amount: 5000, labor_amount: 2500, parts_amount: 2500 }, grand_total: -3000,
  })
  const afterBad = (await rest(`quotes?select=grand_total,discount&id=eq.${qId}`))[0]
  record(F, 'a discount larger than the subtotal is refused with a readable message',
    (bad.status === 422) && /negative|larger than/i.test(String(bad.json.error ?? '')) && Number(afterBad.grand_total) === 1715.8,
    `-> ${bad.status} ${String(bad.json.error ?? '').slice(0, 80)}`)

  // No-op save: reopen exactly as the editor does and save without a change.
  const reopened = fromLineItems(q.line_items as never, 0, undefined, { withLabor: true })
  const again = documentMoney({
    items: reopened, markupPct: 0, laborRate: Number(q.labor_rate ?? 0), taxPct: Number(q.tax_percent ?? 0),
    taxSettings: documentTaxSettings(q.tax_breakdown, null, Number(q.tax_percent ?? 0)),
    extrasSettings: documentExtras(q).settings, extras: documentExtras(q).input,
    discount: parseDiscount(q.discount), stored: q,
  })
  const put = await api('PUT', `/api/quotes/${qId}`, { ...again.columns, notes: q.notes, customer_name: '', customer_phone: '' })
  const q2 = (await rest(`quotes?select=*&id=eq.${qId}`))[0]
  const movedQ = ['grand_total', 'tax_amount', 'labor_subtotal', 'parts_subtotal'].filter(k => Number(q2[k]) !== Number(q[k]))
  record(F, 'a no-op save of the discounted quote moves nothing',
    put.status === 200 && movedQ.length === 0 && JSON.stringify(q2.discount) === JSON.stringify(q.discount),
    put.status !== 200 ? `PUT -> ${put.status}` : movedQ.join(', ') || 'unchanged')

  // ── The customer's quote ──
  const sent = await api('POST', `/api/quotes/${qId}/send`, { method: 'link' })
  const token = String(sent.json.quote_url ?? '').split('/quote/')[1]
  const qPage = token ? await fetch(`${BASE}/quote/${token}`) : null
  const qHtml = qPage ? await qPage.text() : ''
  const qText = visibleText(qHtml)
  const usdc = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const qRow = qHtml.match(/data-testid="discount-row"[\s\S]*?<\/div>/)?.[0] ?? ''
  record(F, 'the customer quote prints Subtotal, the discount with its reason, then the total',
    !!qPage?.ok && qText.includes(usdc(1692.39)) && visibleText(qRow).includes('Discount') && !visibleText(qRow).includes('($100.00)') &&
      visibleText(qRow).includes(REASON) && visibleText(qRow).includes('-$100.00') && qText.includes(usdc(1715.8)) &&
      qText.indexOf(usdc(1692.39)) < qText.indexOf('-$100.00') && qText.indexOf('-$100.00') < qText.lastIndexOf(usdc(1715.8)),
    !qPage ? 'no link' : qRow ? visibleText(qRow).slice(0, 90) : 'no discount-row')

  // ── Carried to an invoice ──
  await api('POST', `/api/quotes/${qId}/respond`, { action: 'approve' })
  const conv = await api('POST', `/api/quotes/${qId}/convert`)
  const invId = (conv.json.invoice as { id?: string } | undefined)?.id
  if (!record(F, 'the approved quote converts to an invoice', conv.status === 201 && !!invId,
    `-> ${conv.status} ${invId ? '' : JSON.stringify(conv.json).slice(0, 120)}`)) return
  created.invoices.add(invId!)
  const inv = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
  record(F, 'the discount carries quote -> invoice unchanged',
    JSON.stringify(inv.discount) === JSON.stringify(q.discount) && Number(inv.total) === 1715.8 &&
      Number(inv.discount_amount) === 100 && Number(inv.subtotal) === 1692.39 && Number(inv.tax_amount) === 123.41,
    `total ${inv.total}, subtotal ${inv.subtotal}, discount_amount ${inv.discount_amount}`)

  // The in-progress screen renders the discount control, already open with it.
  const ip = await page(`/financials/invoices/${invId}`)
  record(F, 'the in-progress invoice renders the discount editor with the carried discount',
    !!ip && ip.html.includes('data-testid="discount-editor"') && ip.html.includes(REASON),
    !ip ? 'did not load' : !ip.html.includes('discount-editor') ? 'no discount editor'
      : !ip.html.includes(REASON) ? 'reason missing' : 'editor open with the reason')

  // Changed while in progress, computed the way the screen computes it: the baseline is
  // the split BEFORE the discount, the discount applied once.
  const inProgress = (row: Record<string, unknown>, d: unknown) => {
    const stored = parseDiscount(row.discount)
    const baseline = stored ? stored.pre_tax_breakdown : parseBreakdown(row.tax_breakdown)
    return applyDiscount({
      discount: normalizeDiscount(d), laborLines: laborFromLines(row.line_items),
      partsLines: partsBaseFromLines(row.line_items), subtotal: Number(row.subtotal),
      breakdown: baseline, taxAmount: breakdownTaxTotal(baseline), taxPct: Number(row.tax_rate ?? 0) * 100,
    })
  }
  const ten = inProgress(inv, { type: 'percent', value: 10, scope: 'document', reason: REASON })
  if (record(F, 'the in-progress figures for 10% compute', ten.ok, ten.ok ? '' : ten.error) && ten.ok) {
    const pr = await api('PATCH', `/api/invoices/${invId}/progress`, {
      subtotal: Number(inv.subtotal), tax_amount: ten.taxAmount, tax_breakdown: ten.breakdown, total: ten.grandTotal, discount: ten.discount,
    })
    const inv2 = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
    record(F, 'an in-progress invoice takes a changed discount and recomputes (10% -> 1641.19)',
      pr.status === 200 && Number(inv2.total) === 1641.19 && Number(inv2.discount_amount) === 169.24 &&
        Number(inv2.tax_amount) === 118.04 && Number(inv2.subtotal) === 1692.39,
      `-> ${pr.status}, total ${inv2.total}, discount ${inv2.discount_amount}, tax ${inv2.tax_amount}`)
    // No-op: the same screen opened again and saved with nothing changed.
    const same = inProgress(inv2, parseDiscount(inv2.discount))
    if (same.ok) {
      await api('PATCH', `/api/invoices/${invId}/progress`, {
        subtotal: Number(inv2.subtotal), tax_amount: same.taxAmount, tax_breakdown: same.breakdown, total: same.grandTotal, discount: same.discount,
      })
    }
    const inv3 = (await rest(`invoices?select=*&id=eq.${invId}`))[0]
    const movedI = ['total', 'tax_amount', 'subtotal', 'discount_amount'].filter(k => Number(inv3[k]) !== Number(inv2[k]))
    record(F, 'a no-op save of the in-progress invoice moves nothing (the discount is not taken twice)',
      same.ok && movedI.length === 0 && JSON.stringify(inv3.tax_breakdown) === JSON.stringify(inv2.tax_breakdown),
      movedI.length ? movedI.map(k => `${k} ${inv2[k]} -> ${inv3[k]}`).join('; ') : `total ${inv3.total}`)
  }

  // ── Finalized and printed ──
  const fin = await api('POST', `/api/invoices/${invId}/finalize`)
  const finRow = (await rest(`invoices?select=public_token,total,invoice_status&id=eq.${invId}`))[0]
  const iPage = finRow.public_token ? await fetch(`${BASE}/invoice/${finRow.public_token}`) : null
  const iHtml = iPage ? await iPage.text() : ''
  const iText = visibleText(iHtml)
  const iRow = iHtml.match(/data-testid="discount-row"[\s\S]*?<\/div>/)?.[0] ?? ''
  record(F, 'the customer invoice prints Subtotal, the discount with its reason, then the total',
    (fin.status === 200 || fin.status === 201) && !!iPage?.ok && iText.includes(usdc(1692.39)) &&
      visibleText(iRow).includes('Discount (10%)') && visibleText(iRow).includes(REASON) &&
      visibleText(iRow).includes('-$169.24') && iText.includes(usdc(1641.19)),
    !iPage ? `finalize -> ${fin.status}, no token` : iRow ? visibleText(iRow).slice(0, 90) : 'no discount-row')
  const finPage = await page(`/financials/invoices/${invId}`)
  record(F, 'the shop\'s finalized view shows the discount row',
    !!finPage && finPage.html.includes('data-testid="discount-row"') && finPage.text.includes('-$169.24'),
    !finPage ? 'did not load' : finPage.html.includes('data-testid="discount-row"') ? '-$169.24 row' : 'discount row missing')

  // ── The subscriber's case: in progress, NO discount, takes one without recreating ──
  const plain = priced(null)
  const c2 = await api('POST', '/api/quotes', { notes: `${MARK} Dc - plain`, ...plain.columns })
  const q2Id = (c2.json.quote as { id?: string } | undefined)?.id
  if (q2Id) {
    created.quotes.add(q2Id)
    await api('POST', `/api/quotes/${q2Id}/send`, { method: 'link' })
    await api('POST', `/api/quotes/${q2Id}/respond`, { action: 'approve' })
    const conv2 = await api('POST', `/api/quotes/${q2Id}/convert`)
    const inv2Id = (conv2.json.invoice as { id?: string } | undefined)?.id
    if (inv2Id) {
      created.invoices.add(inv2Id)
      const before = (await rest(`invoices?select=*&id=eq.${inv2Id}`))[0]
      const ipPlain = await page(`/financials/invoices/${inv2Id}`)
      record(F, 'an in-progress invoice with no discount offers "+ Add discount" and prints no discount row',
        !!ipPlain && ipPlain.html.includes('data-testid="add-discount"') && !ipPlain.html.includes('data-testid="discount-row"'),
        !ipPlain ? 'did not load' : '')
      const labor = inProgress(before, { type: 'flat', value: 100, scope: 'labor', reason: REASON })
      if (labor.ok) {
        const pr = await api('PATCH', `/api/invoices/${inv2Id}/progress`, {
          subtotal: Number(before.subtotal), tax_amount: labor.taxAmount, tax_breakdown: labor.breakdown, total: labor.grandTotal, discount: labor.discount,
        })
        const after = (await rest(`invoices?select=*&id=eq.${inv2Id}`))[0]
        record(F, 'the same invoice - not recreated - takes $100 off labor: 1715.81, parts tax untouched',
          pr.status === 200 && after.id === before.id && Number(after.total) === 1715.81 &&
            (after.tax_breakdown as { parts?: { amount: number } })?.parts?.amount === 63.74 &&
            (after.tax_breakdown as { labor?: { amount: number } })?.labor?.amount === 59.68,
          `-> ${pr.status}, total ${after.total}`)
      } else record(F, 'the same invoice takes $100 off labor', false, labor.error)
    } else record(F, 'a plain quote converts for the in-progress case', false, `-> ${conv2.status}`)
  } else record(F, 'a plain quote saves for the in-progress case', false, `-> ${c2.status}`)

  // ── Quote -> work order -> invoice ──
  // Priced the way THIS shop prices a new quote - its own shop-supplies setting on -
  // because the work order's server re-total applies the shop's supplies to anything
  // that recorded none. A quote with supplies off is a shape this shop's editor does
  // not produce (CLAUDE.md: fixtures from a real shape), and it measured that re-total,
  // not the carry. The worked example's exact figures are proven above and in
  // verify-document-discount; this leg proves the carry: same total on every document.
  const shopExtras = {
    ...EXTRAS_OFF,
    billShopSupplies: shop.billsSupplies, shopSuppliesPercent: shop.suppliesPct, shopSuppliesCap: shop.suppliesCap,
  }
  const viaWo = documentMoney({
    items, markupPct: 0, laborRate: 100, taxPct: 7.75, taxSettings: TAX,
    extrasSettings: shopExtras, extras: { travelHours: 0, mileageMiles: 0 },
    discount: normalizeDiscount({ type: 'flat', value: 100, scope: 'parts', reason: REASON }),
  })
  const c3 = await api('POST', '/api/quotes', { notes: `${MARK} Dc - via work order`, ...viaWo.columns })
  const q3Id = (c3.json.quote as { id?: string } | undefined)?.id
  if (!q3Id) { record(F, 'a quote for the work-order carry saves', false, `-> ${c3.status}`); return }
  created.quotes.add(q3Id)
  const toWo = await api('POST', `/api/quotes/${q3Id}/to-work-order`)
  const woId = (toWo.json.work_order as { id?: string } | undefined)?.id ?? (toWo.json.work_order_id as string | undefined)
  if (!record(F, 'the quote opens a work order', toWo.status === 201 && !!woId, `-> ${toWo.status} ${JSON.stringify(toWo.json).slice(0, 100)}`)) return
  created.workOrders.add(woId!)
  const wo = (await rest(`work_orders?select=*&id=eq.${woId}`))[0]
  const q3 = (await rest(`quotes?select=discount,grand_total,tax_breakdown&id=eq.${q3Id}`))[0]
  const quoted = Number(q3.grand_total)
  const quotedPartsTax = (q3.tax_breakdown as { parts?: { amount: number } })?.parts?.amount
  record(F, 'the work order carries the discount and the quoted total ($100 off parts)',
    JSON.stringify(wo.discount) === JSON.stringify(q3.discount) && Number(wo.grand_total) === quoted &&
      (q3.discount as { parts_amount?: number })?.parts_amount === 100,
    `quote ${usd(quoted)}, work order ${usd(wo.grand_total)}`)
  // A save of the work order - the server re-totals on every write - keeps it.
  await api('PATCH', `/api/work-orders/${woId}`, { job_description: `${MARK} Dc - saved` })
  const woSaved = (await rest(`work_orders?select=grand_total,discount,tax_amount&id=eq.${woId}`))[0]
  record(F, 'a work-order save keeps the discount in its total (server re-total)',
    Number(woSaved.grand_total) === quoted && (woSaved.discount as { amount?: number })?.amount === 100,
    `quote ${usd(quoted)}, saved ${usd(woSaved.grand_total)}, tax ${woSaved.tax_amount}`)
  await api('POST', `/api/work-orders/${woId}/status`, { status: 'complete', notify: false })
  const woConv = await api('POST', `/api/work-orders/${woId}/convert`)
  const woInvId = (woConv.json.invoice as { id?: string } | undefined)?.id
  if (woInvId) created.invoices.add(woInvId)
  const woInv = woInvId ? (await rest(`invoices?select=*&id=eq.${woInvId}`))[0] : null
  record(F, 'and carries work order -> invoice: the quoted total, $100 off parts, the quoted parts tax',
    !!woInv && Number(woInv.total) === quoted && Number(woInv.discount_amount) === 100 &&
      (woInv.tax_breakdown as { parts?: { amount: number } })?.parts?.amount === quotedPartsTax,
    woInv ? `quote ${usd(quoted)}, invoice ${usd(woInv.total)}, discount ${woInv.discount_amount}`
      : `convert -> ${woConv.status} ${JSON.stringify(woConv.json).slice(0, 120)}`)
}

// ── Ie: saving an existing HD invoice (Phase A money fixes) ─────────────────
//
// The editor prices through lib/hd/invoice-edit-save, and this drives that same code
// against a SAVED row, then the real PUT, then reads the row back. The rendered edit
// page is asserted for what the tech sees (the assumed rate, the does-not-add-up
// prompt). scripts/replay-hd-invoice-save.ts runs the unchanged save over every stored
// invoice; this proves the edited paths.
//
// THE FIXTURE IS A REAL ROW. The money of the newest owner invoice that adds up and
// has parts and a stored tax split is copied (inserted directly over REST, so no stock
// ledger runs and no customer is linked), then put into the state each check needs:
// no recorded labor rate (A4), blank terms (A3), no recorded supplies while the shop
// bills them (A1).
async function flowIe(): Promise<void> {
  const F = 'Ie HD invoice edit'
  const candidates = await rest<Record<string, unknown>>(
    `hd_invoices?user_id=eq.${OWNER}&tax_breakdown=not.is.null&subtotal_parts=gt.0&customer_name=not.like.${MARK}*&select=*&order=created_at.desc&limit=20`)
  const real = candidates.find(r => !invoiceDoesNotAddUp(r) && r.shop_supplies_percent_applied == null)
  if (!record(F, 'a real saved invoice to copy the shape of', !!real,
    real ? `${real.invoice_number} (${usd(real.total)})` : 'no owner invoice with parts, a tax split and no supplies adds up')) return

  const prof = (await rest<Record<string, unknown>>(
    `profiles?id=eq.${OWNER}&select=hd_labor_rate,default_labor_rate,bill_shop_supplies,shop_supplies_percent`))[0] ?? {}
  const shopRate = prof.hd_labor_rate != null ? Number(prof.hd_labor_rate) : prof.default_labor_rate != null ? Number(prof.default_labor_rate) : null
  const copy: Record<string, unknown> = {
    user_id: OWNER, status: 'unpaid',
    invoice_number: `${MARK}-IE-${Date.now()}`, customer_name: `${MARK} Ie edit save`,
    line_items: real!.line_items, subtotal_labor: real!.subtotal_labor, subtotal_parts: real!.subtotal_parts,
    diagnostic_fee: real!.diagnostic_fee, road_call_fee: real!.road_call_fee,
    tax_rate: real!.tax_rate, tax_amount: real!.tax_amount, tax_breakdown: real!.tax_breakdown, total: real!.total,
    // The states under test.
    labor_rate: null, payment_terms: null, internal_notes: null,
    travel_hours: 0, travel_rate: null, mileage_miles: 0, mileage_rate: null,
    shop_supplies_percent_applied: null, shop_supplies_cap_applied: null, shop_supplies_fee: 0,
  }
  const ins = await fetch(`${SUPA}/rest/v1/hd_invoices`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify(copy),
  })
  const insJson = await ins.json().catch(() => null)
  const id = Array.isArray(insJson) ? String(insJson[0]?.id ?? '') : ''
  if (id) created.hdInvoices.add(id)
  if (!record(F, 'the copy is stored', !!id, id ? '' : `-> ${ins.status} ${JSON.stringify(insJson).slice(0, 160)}`)) return
  const readRow = async () => (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${id}&select=*`))[0] ?? {}

  // ── A4: no recorded labor rate - the shop's, shown as assumed, noted on save ──
  let row = await readRow()
  const pg = await page(`/hd/invoices/${id}/edit`)
  if (record(F, 'the edit page renders', !!pg, pg ? '' : 'did not load')) {
    const want = shopRate != null ? `Assumed rate: $${shopRate.toFixed(2)}/hr from your settings` : 'No labor rate on this invoice and none in your settings'
    record(F, 'a missing labor rate shows as assumed, not invented (A4)', pg!.text.includes(want), want)
    record(F, 'an invoice that adds up shows no correction prompt', !pg!.text.includes('does not add up'))
  }
  const opened = openInvoiceEdit(row, shopRate)
  const body = invoiceSaveBody(row, opened, opened.state)
  record(F, 'an unchanged save writes only the assumed rate and its note (A3, A4)',
    JSON.stringify(Object.keys(body).sort()) === JSON.stringify(shopRate != null ? ['internal_notes', 'labor_rate'] : []),
    JSON.stringify(body).slice(0, 200))
  const put = await api('PUT', `/api/hd/invoices/${id}`, body)
  const after = await readRow()
  record(F, 'the save is accepted', put.status === 200, `-> ${put.status} ${String(put.json.error ?? '')}`)
  record(F, 'blank terms stay blank - no net30 (A3)', after.payment_terms == null, String(after.payment_terms))
  if (shopRate != null) {
    record(F, "the shop's rate is recorded with a note saying so (A4)",
      Number(after.labor_rate) === shopRate && String(after.internal_notes ?? '').includes('taken from shop settings - the invoice had none recorded'),
      `labor_rate ${after.labor_rate}; notes ${JSON.stringify(after.internal_notes)}`)
  }
  record(F, 'the total and tax did not move', usd(after.total) === usd(row.total) && usd(after.tax_amount) === usd(row.tax_amount),
    `total ${usd(row.total)} -> ${usd(after.total)}, tax ${usd(row.tax_amount)} -> ${usd(after.tax_amount)}`)

  // ── An unchanged save of the saved row writes nothing ──
  row = after
  const again = openInvoiceEdit(row, shopRate)
  const none = invoiceSaveBody(row, again, again.state)
  record(F, 'reopened and saved unchanged, nothing is written', Object.keys(none).length === 0, JSON.stringify(none))

  // ── A1 + A5: add a $100.00 part. No recorded supplies stays none; tax is carried ──
  const bd = parseBreakdown(row.tax_breakdown)!
  const partRate = bd.parts?.rate ?? Number(row.tax_rate)
  const partsTaxed = bd.parts ? bd.parts.taxed : true
  const oldPartsBase = bd.parts?.base ?? 0
  const partsTaxDelta = partsTaxed ? r2(r2((oldPartsBase + 100) * partRate / 100) - r2(oldPartsBase * partRate / 100)) : 0
  const edited = { ...again.state, lines: [...again.state.lines, {
    id: crypto.randomUUID(), type: 'parts' as const, description: `${MARK} part`, mobile_hours: 0,
    part_number: '', quantity: 1, unit_cost: 100, amount: 100,
  }] }
  const put2 = await api('PUT', `/api/hd/invoices/${id}`, invoiceSaveBody(row, again, edited))
  const a2 = await readRow()
  record(F, 'the edited save is accepted', put2.status === 200, `-> ${put2.status} ${String(put2.json.error ?? '')}`)
  const billsSupplies = prof.bill_shop_supplies === true && Number(prof.shop_supplies_percent ?? 0) > 0
  record(F, `no recorded supplies stays none${billsSupplies ? ` though the shop bills ${prof.shop_supplies_percent}%` : ' (shop bills none today - check is weaker)'} (A1)`,
    Number(a2.shop_supplies_fee ?? 0) === 0 && a2.shop_supplies_percent_applied == null,
    `fee ${a2.shop_supplies_fee}, pct ${a2.shop_supplies_percent_applied}`)
  record(F, 'the tax moves by exactly the tax on the new part',
    usd(a2.tax_amount) === usd(r2(Number(row.tax_amount) + partsTaxDelta)),
    `${usd(row.tax_amount)} + ${usd(partsTaxDelta)} -> ${usd(a2.tax_amount)}`)
  record(F, 'the total moves by the part and its tax',
    usd(a2.total) === usd(r2(Number(row.total) + 100 + partsTaxDelta)),
    `${usd(row.total)} + 100.00 + ${usd(partsTaxDelta)} -> ${usd(a2.total)}`)
  const bd2 = parseBreakdown(a2.tax_breakdown)
  const split = bd2 ? r2((bd2.parts?.amount ?? 0) + (bd2.labor?.amount ?? 0) + (bd2.services?.amount ?? 0)) : NaN
  record(F, 'the stored tax split sums to the tax, to the cent (A5)', usd(split) === usd(a2.tax_amount),
    `split ${usd(split)} vs tax ${usd(a2.tax_amount)}`)

  // ── A11 shape: a diagnostic fee outside the total (INV-2026-0002's pattern) ──
  const fee = 125
  await fetch(`${SUPA}/rest/v1/hd_invoices?id=eq.${id}`, {
    method: 'PATCH', headers: SVC_H, body: JSON.stringify({ diagnostic_fee: r2(Number(a2.diagnostic_fee ?? 0) + fee) }),
  })
  const broken = await readRow()
  const lb = parseBreakdown(broken.tax_breakdown)?.labor
  const laborTaxDelta = lb && lb.taxed ? r2(r2((lb.base + fee) * lb.rate / 100) - r2(lb.base * lb.rate / 100)) : 0
  const own = r2(Number(broken.total) + fee + laborTaxDelta)
  const prompt = `This invoice does not add up. Its stored total is $${usd(broken.total)} and its own lines and fees come to $${usd(own)}. Bring it to $${usd(own)}?`
  record(F, 'a stored total outside its own lines is refused, never saved silently', !!invoiceDoesNotAddUp(broken),
    JSON.stringify(invoiceDoesNotAddUp(broken)))
  const bpg = await page(`/hd/invoices/${id}/edit`)
  record(F, 'the edit page offers the one correction, worded with both figures',
    !!bpg && bpg.text.includes(prompt), prompt)
  // The correction is ASKED FOR, not sent as figures: since Nov 14 the PUT drops every
  // total in a body and computes the correction itself (lib/hd/invoice-edit-server).
  // `own` above is still this flow's own arithmetic, so the server's figure is checked
  // against an independent one.
  const fix = await api('PUT', `/api/hd/invoices/${id}`, { correct_total: true })
  const fixed = await readRow()
  record(F, 'taking the correction brings it to its own figure and notes it',
    fix.status === 200 && usd(fixed.total) === usd(own) && String(fixed.internal_notes ?? '').includes('corrected on purpose')
      && !invoiceDoesNotAddUp(fixed),
    `-> ${fix.status}, total ${usd(fixed.total)} (want ${usd(own)}), notes ${JSON.stringify(fixed.internal_notes).slice(0, 120)}`)

  // ── A2: a saved quote that recorded no supplies % does not pick up today's ──
  // The quote editor's pricing is inline in QuoteForm, so this runs the reader it now
  // uses (documentExtras) on a real saved quote, with its supplies set to "none".
  const q = (await rest<Record<string, unknown>>(
    `hd_quotes?user_id=eq.${OWNER}&customer_name=not.like.${MARK}*&select=*&order=created_at.desc&limit=1`))[0]
  if (record(F, 'a real saved quote to read', !!q, q ? String(q.quote_number) : 'none')) {
    const noneRecorded = { ...q, shop_supplies_percent_applied: null, shop_supplies_cap_applied: null }
    const doc = documentExtras(noneRecorded)
    const ex = computeExtras(200, { ...doc.input }, doc.settings, Number(q.labor_rate ?? 0))
    record(F, `a quote with no recorded supplies prices none on $200.00 of parts${billsSupplies ? '' : ' (shop bills none today)'} (A2)`,
      ex.shopSupplies.amount === 0, `supplies ${usd(ex.shopSupplies.amount)}`)
  }
}

// ── Ri: refresh an invoice in place, and the PUT's status gate (Nov 14) ─────
//
// PART 1. The convert route refused (409) once a work order had an invoice, so the only
// correction was delete-and-reconvert: WO-2026-1576 spent INV-2026-0055, 0056 and 0057
// and took its parts off the shelf three times. POST /api/hd/invoices/[id]/refresh now
// re-bills the SAME row - number and pay link kept - and moves stock by the difference.
//
// PART 2. The invoice PUT took a raw body at any status, totals included. Now paid,
// partial and void refuse; a sent-but-unpaid edit is recorded; totals are the server's.
//
// Run in a THROWAWAY account (the smoke-reefer- pattern, removed with every row it made,
// ledger included), because the stock checks need REAL catalog parts - 22-1101 and
// 33-2805, two of WO-2026-1576's own - and the owner's ledger is append-only.
async function flowRi(): Promise<void> {
  const F = 'Ri invoice refresh + edit gate'
  const PARTS = ['22-1101', '33-2805']
  const real = await rest<{ id: string; part_number: string }>(`parts?select=id,part_number&part_number=in.(${PARTS.join(',')})`)
  const partId = (pn: string) => real.find(p => p.part_number === pn)?.id ?? ''
  if (!record(F, 'two real catalog parts to bill (22-1101, 33-2805)', PARTS.every(p => partId(p)), real.map(p => p.part_number).join(', '))) return

  const email = `smoke-reefer-${Date.now()}@example.com`
  const made = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email, password: `Smk-${Date.now()}-x9!`, email_confirm: true,
      user_metadata: { full_name: `${MARK} refresh`, business_name: `${MARK} Refresh Shop` } }),
  })
  const u = await made.json().catch(() => ({})) as { id?: string }
  if (!record(F, 'a throwaway account is created', made.ok && !!u.id, `-> ${made.status}`)) return
  const uid = u.id!
  created.reeferUsers.add(uid)
  const sub = await fetch(`${SUPA}/rest/v1/subscriptions`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ user_id: uid, tier: 'reefer_standalone', status: 'active', is_comped: false,
      vertical: 'heavy_duty', modules: [...REEFER_STANDALONE_MODULES], cancel_at_period_end: false }),
  })
  if (!record(F, 'it gets a subscription that can bill', sub.ok, `-> ${sub.status}`)) return

  let has188 = true
  try { await rest('hd_invoices?select=changed_after_send_at&limit=1') } catch { has188 = false }

  const net = async (invId: string) => {
    const mv = await rest<{ part_id: string; delta: number; reason: string }>(`stock_movement?select=part_id,delta,reason&source_type=eq.hd_invoice&source_id=eq.${invId}`)
    const by = (pn: string) => -mv.filter(m => m.part_id === partId(pn)).reduce((t, m) => t + Number(m.delta), 0)
    return { mv, by }
  }
  const readInv = async (invId: string) => (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${invId}&select=*`))[0] ?? {}
  const sentAt = new Date(Date.now() - 3600_000).toISOString()
  const arrangeSent = (invId: string) => fetch(`${SUPA}/rest/v1/hd_invoices?id=eq.${invId}`, {
    // ARRANGED STATE, not a shortcut: a real send would text and email a customer. What
    // is under test is what an edit does to an invoice that HAS been sent.
    method: 'PATCH', headers: SVC_H, body: JSON.stringify({ status: 'sent', sent_at: sentAt, last_sent_at: sentAt, sent_count: 1 }),
  })
  const labor = { type: 'labor', description: `${MARK} recharge`, quantity: 2, unit_price: 100, total: 200 }
  const part = (pn: string, qty: number) => ({ type: 'part', description: `${MARK} ${pn}`, part_number: pn,
    quantity: qty, unit_cost: 10, unit_price: 13, markup_percent: 30, total: r2(qty * 13) })

  const ownerCookie = cookie
  try {
    cookie = (await openSession(uid)).cookie

    // ── PART 1: bill, reopen, correct, refresh ──────────────────────────────
    const wo = await api('POST', '/api/hd/work-orders', {
      customer_name: `${MARK} refresh`, customer_phone: '+15555550179',
      service_type: `${MARK} refresh`, scheduled_date: new Date().toISOString().slice(0, 10), scheduled_time: '09:00',
    })
    const woId = String(((wo.json.work_order ?? wo.json) as Record<string, unknown>).id ?? '')
    if (!record(F, 'a work order is created', !!woId, `-> ${wo.status}`)) return
    created.hdWorkOrders.add(woId)
    const put1 = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor, part('22-1101', 1), part('33-2805', 3)] })
    if (!record(F, 'labor, 22-1101 x1 and 33-2805 x3 saved on it', put1.status === 200, `-> ${put1.status} ${String(put1.json.error ?? '')}`)) return
    const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
    if (!record(F, 'the converter builds the invoice', built.status === 200, `-> ${built.status} ${String(built.json.error ?? '')}`)) return
    const inv = await api('POST', '/api/hd/invoices', built.json.invoice_payload)
    const invId = String(((inv.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
    if (!record(F, 'the invoice is created', inv.status === 201 && !!invId, `-> ${inv.status}`)) return
    created.hdInvoices.add(invId)
    const s0 = await net(invId)
    record(F, 'billing takes 22-1101 x1 and 33-2805 x3 off the shelf', s0.by('22-1101') === 1 && s0.by('33-2805') === 3,
      `22-1101 ${s0.by('22-1101')}, 33-2805 ${s0.by('33-2805')}`)

    const tok = await api('POST', `/api/hd/invoices/${invId}/token`)
    const before = await readInv(invId)
    record(F, 'it has a pay link token', tok.status === 200 && !!before.public_token, `-> ${tok.status}`)
    await arrangeSent(invId)

    const locked = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor] })
    record(F, "an invoiced work order's lines are refused by the server, not only the screen", locked.status === 409,
      `-> ${locked.status} ${String(locked.json.error ?? '').slice(0, 60)}`)

    const reopen = await api('PATCH', `/api/hd/work-orders/${woId}/status`, { status: 'completed' })
    record(F, 'the work order reopens', reopen.status === 200, `-> ${reopen.status}`)
    const put2 = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor, part('22-1101', 2)] })
    record(F, 'reopened, its lines are corrected: 22-1101 x2, 33-2805 removed', put2.status === 200, `-> ${put2.status} ${String(put2.json.error ?? '')}`)

    const again = await api('GET', `/api/hd/work-orders/${woId}/convert`)
    record(F, 'convert still refuses a second invoice, and offers the refresh', again.status === 409 && again.json.refreshable === true,
      `-> ${again.status} refreshable ${String(again.json.refreshable)}`)
    const ref = await api('POST', `/api/hd/invoices/${invId}/refresh`)
    record(F, 'the refresh is accepted', ref.status === 200, `-> ${ref.status} ${String(ref.json.error ?? '')}`)

    const after = await readInv(invId)
    const count = await rest(`hd_invoices?work_order_id=eq.${woId}&select=id`)
    record(F, 'still ONE invoice, with the same number and the same pay link',
      count.length === 1 && after.invoice_number === before.invoice_number && !!after.public_token && after.public_token === before.public_token,
      `${count.length} invoice(s), ${String(before.invoice_number)} -> ${String(after.invoice_number)}, token ${after.public_token === before.public_token ? 'kept' : 'CHANGED'}`)
    const lines = (after.line_items ?? []) as Array<Record<string, unknown>>
    record(F, 'it bills the corrected lines, priced on the server: parts 26.00, labor 200.00, total adds up',
      lines.length === 2 && usd(after.subtotal_parts) === '26.00' && usd(after.subtotal_labor) === '200.00'
        && usd(after.total) === usd(r2(226 + Number(after.tax_amount ?? 0))),
      `${lines.length} lines, parts ${usd(after.subtotal_parts)}, labor ${usd(after.subtotal_labor)}, tax ${usd(after.tax_amount)}, total ${usd(before.total)} -> ${usd(after.total)}`)
    const s1 = await net(invId)
    record(F, 'stock moved by the DIFFERENCE: 22-1101 now 2 taken, 33-2805 all 3 back',
      s1.by('22-1101') === 2 && s1.by('33-2805') === 0,
      `22-1101 ${s1.by('22-1101')}, 33-2805 ${s1.by('33-2805')}; ${s1.mv.map(m => `${m.delta} ${m.reason}`).join(', ')}`)
    record(F, "no second 'used' deduction was written for a part already billed",
      s1.mv.filter(m => m.part_id === partId('22-1101') && m.reason === 'used').length === 1)
    const onHand = await rest<{ part_id: string; on_hand: number }>(`inventory?select=part_id,on_hand&user_id=eq.${uid}`)
    const oh = (pn: string) => onHand.filter(r => r.part_id === partId(pn)).reduce((t, r) => t + Number(r.on_hand), 0)
    record(F, 'on hand follows: 22-1101 at -2, 33-2805 back to 0', oh('22-1101') === -2 && oh('33-2805') === 0,
      `22-1101 ${oh('22-1101')}, 33-2805 ${oh('33-2805')}`)
    const woAfter = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=status`))[0]
    record(F, 'the work order is invoiced again', woAfter?.status === 'invoiced', String(woAfter?.status))

    record(F, 'refreshing a SENT invoice notes that the customer holds the earlier copy',
      String(after.internal_notes ?? '').includes('Changed after it was sent') && String(after.internal_notes ?? '').includes('Refreshed from'),
      String(after.internal_notes ?? '').split('\n').pop()?.slice(0, 110))
    const pg = await page(`/reefer/invoices/${invId}`)
    if (has188) {
      record(F, 'and stamps it (188 applied), and the invoice screen says the customer holds an older copy',
        !!after.changed_after_send_at && !!pg && pg.text.includes('Changed after it was sent') && pg.text.includes('holding an older copy'),
        `stamp ${String(after.changed_after_send_at ?? 'none')}, page ${pg ? (pg.text.includes('holding an older copy') ? 'shows it' : 'banner absent') : 'did not load'}`)
    } else {
      record(F, 'without 188 the invoice screen renders and the note carries the record (apply 188 for the banner)',
        !!pg && !pg.text.includes('holding an older copy'), pg ? '' : 'did not load')
    }

    const ref2 = await api('POST', `/api/hd/invoices/${invId}/refresh`)
    const s2 = await net(invId)
    record(F, 'a second refresh with nothing changed writes nothing and moves no stock',
      ref2.status === 200 && Array.isArray(ref2.json.changed) && (ref2.json.changed as unknown[]).length === 0 && s2.mv.length === s1.mv.length,
      `-> ${ref2.status} changed ${JSON.stringify(ref2.json.changed)}, movements ${s1.mv.length} -> ${s2.mv.length}`)

    // ── PAID refuses everything ─────────────────────────────────────────────
    const paid = await api('PUT', `/api/hd/invoices/${invId}`, { status: 'paid' })
    record(F, 'the invoice is marked paid', paid.status === 200, `-> ${paid.status} ${String(paid.json.error ?? '')}`)
    const paidRow = await readInv(invId)
    const refPaid = await api('POST', `/api/hd/invoices/${invId}/refresh`)
    const editPaid = await api('PUT', `/api/hd/invoices/${invId}`, { line_items: [], total: 1 })
    const totalOnly = await api('PUT', `/api/hd/invoices/${invId}`, { total: 1 })
    const paidAfter = await readInv(invId)
    record(F, 'a PAID invoice refuses a refresh, an edit, and a bare total (all 409), and nothing moved',
      refPaid.status === 409 && editPaid.status === 409 && totalOnly.status === 409 && usd(paidAfter.total) === usd(paidRow.total)
        && JSON.stringify(paidAfter.line_items) === JSON.stringify(paidRow.line_items),
      `refresh ${refPaid.status}, edit ${editPaid.status}, total ${totalOnly.status}; total ${usd(paidRow.total)} -> ${usd(paidAfter.total)}`)
    const ep = await page(`/reefer/invoices/${invId}/edit`)
    record(F, "the paid invoice's edit page says it cannot be edited instead of offering a form",
      !!ep && ep.text.includes('is paid, so it cannot be edited'), ep ? ep.text.replace(/^.*?Back to the invoice/, '').slice(0, 120) : 'did not load')

    // ── PART 2 on invoices billed directly (no work order) ──────────────────
    const direct = async (tag: string) => {
      const r = await api('POST', '/api/hd/invoices', {
        customer_name: `${MARK} gate ${tag}`, customer_phone: '+15555550179', status: 'unpaid', labor_rate: 100, tax_rate: 0,
        line_items: [
          { id: 'l1', type: 'labor', description: `${MARK} labor`, mobile_hours: 1, part_number: '', quantity: 0, unit_cost: 0, amount: 100 },
          { id: 'p1', type: 'parts', description: `${MARK} part`, mobile_hours: 0, part_number: '', quantity: 1, unit_cost: 50, amount: 50 },
        ],
        subtotal_labor: 100, subtotal_parts: 50, tax_amount: 0, total: 150,
      })
      const id = String(((r.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
      if (id) created.hdInvoices.add(id)
      return id
    }
    const dId = await direct('open')
    if (!record(F, 'an unpaid invoice billed directly (lines 150.00)', !!dId)) return
    const bare = await api('PUT', `/api/hd/invoices/${dId}`, { total: 1, tax_amount: 0, subtotal_parts: 0 })
    const dBare = await readInv(dId)
    record(F, 'a PUT carrying only totals changes no money - the browser\'s total is never taken',
      bare.status === 200 && usd(dBare.total) === '150.00' && usd(dBare.subtotal_parts) === '50.00', `-> ${bare.status} total ${usd(dBare.total)}`)
    const opened = openInvoiceEdit(dBare, null)
    const edited = { ...opened.state, lines: [...opened.state.lines, {
      id: 'p2', type: 'parts' as const, description: `${MARK} second part`, mobile_hours: 0, part_number: '', quantity: 2, unit_cost: 10, amount: 999,
    }] }
    const forged = { ...invoiceSaveBody(dBare, opened, { ...edited, lines: edited.lines.map(l => (l.id === 'p2' ? { ...l, amount: 20 } : l)) }), line_items: edited.lines, total: 5, subtotal_parts: 1 }
    const fput = await api('PUT', `/api/hd/invoices/${dId}`, forged)
    const dEdit = await readInv(dId)
    const p2 = ((dEdit.line_items ?? []) as Array<Record<string, unknown>>).find(l => l.id === 'p2')
    record(F, 'an edit is priced on the server from its lines: part 2 x 10.00 = 20.00 (sent 999), total 170.00 (sent 5)',
      fput.status === 200 && Number(p2?.amount) === 20 && usd(dEdit.subtotal_parts) === '70.00' && usd(dEdit.total) === '170.00',
      `-> ${fput.status} line ${String(p2?.amount)}, parts ${usd(dEdit.subtotal_parts)}, total ${usd(dEdit.total)} ${String(fput.json.error ?? '')}`)
    record(F, 'an edit to an invoice never sent records no "changed after sending"',
      !String(dEdit.internal_notes ?? '').includes('Changed after it was sent') && dEdit.changed_after_send_at == null)

    await arrangeSent(dId)
    const sput = await api('PUT', `/api/hd/invoices/${dId}`, { customer_phone: '+15555550180' })
    const dSent = await readInv(dId)
    record(F, 'a SENT but unpaid invoice may still be edited, and records that it changed after sending',
      sput.status === 200 && dSent.customer_phone === '+15555550180' && String(dSent.internal_notes ?? '').includes('Changed after it was sent')
        && (!has188 || !!dSent.changed_after_send_at),
      `-> ${sput.status} ${has188 ? `stamp ${String(dSent.changed_after_send_at ?? 'none')}` : '(188 not applied: note only)'}; ${String(dSent.internal_notes ?? '').split('\n').pop()?.slice(0, 90)}`)

    const vId = await direct('void')
    await fetch(`${SUPA}/rest/v1/hd_invoices?id=eq.${vId}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ status: 'void' }) })
    const vEdit = await api('PUT', `/api/hd/invoices/${vId}`, { customer_phone: '+15555550181' })
    const vUnvoid = await api('PUT', `/api/hd/invoices/${vId}`, { status: 'unpaid' })
    const vRow = await readInv(vId)
    record(F, 'a VOID invoice refuses an edit and a status change (409), and nothing moved',
      vEdit.status === 409 && vUnvoid.status === 409 && vRow.status === 'void' && vRow.customer_phone === '+15555550179',
      `edit ${vEdit.status}, unvoid ${vUnvoid.status}, status ${String(vRow.status)}`)

    const ptId = await direct('partial')
    await fetch(`${SUPA}/rest/v1/hd_invoices?id=eq.${ptId}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ status: 'partial' }) })
    const ptEdit = await api('PUT', `/api/hd/invoices/${ptId}`, { line_items: [] })
    const ptPaid = await api('PUT', `/api/hd/invoices/${ptId}`, { status: 'paid' })
    const ptRow = await readInv(ptId)
    record(F, 'a PARTIALLY PAID invoice refuses an edit, but can be marked paid in full',
      ptEdit.status === 409 && ptPaid.status === 200 && ptRow.status === 'paid' && ((ptRow.line_items ?? []) as unknown[]).length === 2,
      `edit ${ptEdit.status}, mark paid ${ptPaid.status}, status ${String(ptRow.status)}`)
  } finally {
    cookie = ownerCookie
  }
}

// ── Rd: invoice delete guard, return parts to stock, negative stock, WO tax ────
//
// Nov 15. In a THROWAWAY smoke-reefer- account (nothing received, so every deduction
// takes stock negative - which is the warning under test), billing REAL catalog parts
// 22-1101 and 33-2805. Everything it makes goes with the account in cleanup.
//   - DELETE: refused on sent, paid, partial and void; a never-sent draft deletes and
//     its stock comes back - after two refreshes, to exactly zero net.
//   - RETURN (migration 189): by part, capped at what the ledger holds NOW (after a
//     refresh), twice cannot exceed it, and the bill does not move.
//   - NEGATIVE: the deduction warns, names the part and the count, and completes.
//   - ITEM 20: a work order carrying its tax moves it when its lines change.
async function flowRd(): Promise<void> {
  const F = 'Rd invoice delete + return to stock'
  const PARTS = ['22-1101', '33-2805']
  const real = await rest<{ id: string; part_number: string }>(`parts?select=id,part_number&part_number=in.(${PARTS.join(',')})`)
  const partId = (pn: string) => real.find(p => p.part_number === pn)?.id ?? ''
  if (!record(F, 'two real catalog parts to bill (22-1101, 33-2805)', PARTS.every(p => partId(p)), real.map(p => p.part_number).join(', '))) return

  const email = `smoke-reefer-${Date.now()}@example.com`
  const made = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email, password: `Smk-${Date.now()}-x9!`, email_confirm: true,
      user_metadata: { full_name: `${MARK} return`, business_name: `${MARK} Return Shop` } }),
  })
  const u = await made.json().catch(() => ({})) as { id?: string }
  if (!record(F, 'a throwaway account is created', made.ok && !!u.id, `-> ${made.status}`)) return
  const uid = u.id!
  created.reeferUsers.add(uid)
  const sub = await fetch(`${SUPA}/rest/v1/subscriptions`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ user_id: uid, tier: 'reefer_standalone', status: 'active', is_comped: false,
      vertical: 'heavy_duty', modules: [...REEFER_STANDALONE_MODULES], cancel_at_period_end: false }),
  })
  if (!record(F, 'it gets a subscription that can bill', sub.ok, `-> ${sub.status}`)) return

  const ledger = async (invId: string) => {
    const mv = await rest<{ part_id: string; delta: number; reason: string; note: string | null }>(
      `stock_movement?select=part_id,delta,reason,note&source_type=eq.hd_invoice&source_id=eq.${invId}&order=created_at`)
    const by = (pn: string) => -mv.filter(m => m.part_id === partId(pn)).reduce((t, m) => t + Number(m.delta), 0)
    return { mv, by }
  }
  const onHand = async (pn: string) => (await rest<{ on_hand: number }>(`inventory?select=on_hand&user_id=eq.${uid}&part_id=eq.${partId(pn)}`))
    .reduce((t, r) => t + Number(r.on_hand), 0)
  const readInv = async (invId: string) => (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${invId}&select=*`))[0]
  const arrange = (invId: string, patch: Record<string, unknown>) => fetch(`${SUPA}/rest/v1/hd_invoices?id=eq.${invId}`, {
    // ARRANGED STATE: a real send texts a customer, a real payment moves money. What is
    // under test is what delete and return do to an invoice already in that state.
    method: 'PATCH', headers: SVC_H, body: JSON.stringify(patch),
  })
  const sentAt = new Date(Date.now() - 3600_000).toISOString()
  const SENT = { status: 'sent', sent_at: sentAt, last_sent_at: sentAt, sent_count: 1 }
  const labor = { type: 'labor', description: `${MARK} recharge`, quantity: 2, unit_price: 100, total: 200 }
  const part = (pn: string, qty: number) => ({ type: 'part', description: `${MARK} ${pn}`, part_number: pn,
    quantity: qty, unit_cost: 10, unit_price: 13, markup_percent: 30, total: r2(qty * 13) })

  const ownerCookie = cookie
  try {
    cookie = (await openSession(uid)).cookie

    const billWorkOrder = async (tag: string, lines: unknown[]) => {
      const wo = await api('POST', '/api/hd/work-orders', {
        customer_name: `${MARK} return ${tag}`, customer_phone: '+15555550179',
        service_type: `${MARK} return`, scheduled_date: new Date().toISOString().slice(0, 10), scheduled_time: '09:00',
      })
      const woId = String(((wo.json.work_order ?? wo.json) as Record<string, unknown>).id ?? '')
      if (!woId) return null
      created.hdWorkOrders.add(woId)
      const put = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: lines })
      if (put.status !== 200) return null
      const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
      if (built.status !== 200) return null
      const inv = await api('POST', '/api/hd/invoices', built.json.invoice_payload)
      const invId = String(((inv.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
      if (!invId) return null
      created.hdInvoices.add(invId)
      return { woId, invId, inv }
    }
    const correct = async (woId: string, invId: string, lines: unknown[]) => {
      const reopen = await api('PATCH', `/api/hd/work-orders/${woId}/status`, { status: 'completed' })
      const put = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: lines })
      const ref = await api('POST', `/api/hd/invoices/${invId}/refresh`)
      return reopen.status === 200 && put.status === 200 && ref.status === 200 ? null : `reopen ${reopen.status}, lines ${put.status}, refresh ${ref.status} ${String(ref.json.error ?? '')}`
    }

    // ── 1. NEGATIVE STOCK: the deduction warns and completes ───────────────────
    const a = await billWorkOrder('draft', [labor, part('22-1101', 1), part('33-2805', 3)])
    if (!record(F, 'a work order is billed: 22-1101 x1, 33-2805 x3 (nothing was ever received)', !!a)) return
    const neg = (((a!.inv.json.stock ?? {}) as Record<string, unknown>).negative ?? []) as Array<{ partNumber: string; onHand: number }>
    record(F, 'a deduction taking parts below zero completes, and warns with the part and the count',
      a!.inv.status === 201 && neg.some(n => n.partNumber === '33-2805' && n.onHand === -3) && neg.some(n => n.partNumber === '22-1101' && n.onHand === -1),
      `-> ${a!.inv.status} ${neg.map(n => `${n.partNumber} ${n.onHand}`).join(', ') || 'no warning'}`)
    const apg = await page(`/reefer/invoices/${a!.invId}`)
    record(F, 'the invoice screen shows the below-zero warning naming the part and the count',
      !!apg && apg.html.includes('data-negative-stock="true"') && apg.text.includes('33-2805 is now at -3 on hand'),
      apg ? (apg.html.includes('data-negative-stock') ? '' : 'warning absent') : 'did not load')
    record(F, 'a never-sent draft shows Delete, and no Return parts to stock',
      !!apg && apg.html.includes('data-delete-invoice="true"') && !apg.html.includes('data-return-parts'),
      apg ? '' : 'did not load')
    const draftReturn = await api('POST', `/api/hd/invoices/${a!.invId}/return`, { returns: [{ part_id: partId('33-2805'), quantity: 1 }], note: `${MARK} refused` })
    record(F, 'return to stock is refused on an unsent draft (Refresh is the tool there)',
      draftReturn.status === 409 && /Refresh/.test(String(draftReturn.json.error ?? '')), `-> ${draftReturn.status} ${String(draftReturn.json.error ?? '').slice(0, 70)}`)

    // ── 2. REFRESH TWICE, THEN DELETE: exactly zero net ─────────────────────
    const r1 = await correct(a!.woId, a!.invId, [labor, part('22-1101', 2)])
    const r2x = r1 ? r1 : await correct(a!.woId, a!.invId, [labor, part('22-1101', 3), part('33-2805', 1)])
    if (!record(F, 'the draft is refreshed twice (22-1101 x2, 33-2805 off; then 22-1101 x3, 33-2805 x1)', !r1 && !r2x, r1 ?? r2x ?? '')) return
    const preDel = await ledger(a!.invId)
    record(F, 'after two refreshes the ledger holds 22-1101 3 and 33-2805 1 for it', preDel.by('22-1101') === 3 && preDel.by('33-2805') === 1,
      `22-1101 ${preDel.by('22-1101')}, 33-2805 ${preDel.by('33-2805')}; ${preDel.mv.length} movements`)
    const del = await api('DELETE', `/api/hd/invoices/${a!.invId}`)
    const postDel = await ledger(a!.invId)
    const goneRow = await readInv(a!.invId)
    record(F, 'the never-sent draft deletes', del.status === 200 && !goneRow, `-> ${del.status} ${String(del.json.error ?? '')}`)
    record(F, 'REFRESH THEN DELETE: the ledger for it ends at exactly zero net, per part',
      postDel.by('22-1101') === 0 && postDel.by('33-2805') === 0 && postDel.mv.length > preDel.mv.length,
      `22-1101 ${postDel.by('22-1101')}, 33-2805 ${postDel.by('33-2805')}; ${preDel.mv.length} -> ${postDel.mv.length} movements`)
    record(F, 'nothing was edited or deleted: every earlier movement is still there, in order, plus the reversal',
      preDel.mv.every((m, i) => postDel.mv[i] && postDel.mv[i].delta === m.delta && postDel.mv[i].reason === m.reason)
        && postDel.mv.filter(m => m.reason === 'used').length === preDel.mv.filter(m => m.reason === 'used').length)
    const oh1 = await onHand('22-1101'), oh2 = await onHand('33-2805')
    record(F, 'the stock comes back: on hand 0 for both (the account never had any)', oh1 === 0 && oh2 === 0, `22-1101 ${oh1}, 33-2805 ${oh2}`)
    const woA = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${a!.woId}&select=status`))[0]
    record(F, 'its work order is open again (completed), not stuck invoiced with no invoice', woA?.status === 'completed', String(woA?.status))

    // ── 3. DELETE REFUSED on sent, paid, partial and void ────────────────────
    const direct = async (tag: string) => {
      const r = await api('POST', '/api/hd/invoices', {
        customer_name: `${MARK} del ${tag}`, customer_phone: '+15555550179', status: 'unpaid', labor_rate: 100, tax_rate: 0,
        line_items: [{ id: 'l1', type: 'labor', description: `${MARK} labor`, mobile_hours: 1, part_number: '', quantity: 0, unit_cost: 0, amount: 100 }],
        subtotal_labor: 100, subtotal_parts: 0, tax_amount: 0, total: 100,
      })
      const id = String(((r.json.invoice ?? {}) as Record<string, unknown>).id ?? '')
      if (id) created.hdInvoices.add(id)
      return id
    }
    const refused: string[] = []
    for (const [tag, patch] of [
      ['sent', SENT], ['paid', { status: 'paid', paid_at: sentAt }], ['partial', { status: 'partial', paid_at: sentAt }], ['void', { status: 'void' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const id = await direct(tag)
      if (!id) { refused.push(`${tag}: not created`); continue }
      await arrange(id, patch)
      const d = await api('DELETE', `/api/hd/invoices/${id}`)
      const still = await readInv(id)
      const msg = String(d.json.error ?? '')
      if (!(d.status === 409 && !!still && /Refresh/.test(msg) && /Return parts to stock/.test(msg))) refused.push(`${tag}: -> ${d.status} ${still ? 'kept' : 'DELETED'} ${msg.slice(0, 50)}`)
    }
    record(F, 'delete is refused on sent, paid, partial and void (409, kept), and the message names Refresh and Return parts to stock',
      refused.length === 0, refused.join('; '))

    // ── 4. REFRESH THEN RETURN ────────────────────────────────────────────────
    const b = await billWorkOrder('return', [labor, part('22-1101', 2), part('33-2805', 3)])
    if (!record(F, 'a second job is billed: 22-1101 x2, 33-2805 x3', !!b)) return
    const rb = await correct(b!.woId, b!.invId, [labor, part('22-1101', 2), part('33-2805', 2)])
    record(F, 'refreshed to 33-2805 x2 before it goes out (the ledger now holds 2, not the original 3)', !rb && (await ledger(b!.invId)).by('33-2805') === 2, rb ?? '')
    await arrange(b!.invId, SENT)
    const tok = await api('POST', `/api/hd/invoices/${b!.invId}/token`)
    const frozen = await readInv(b!.invId)
    const view = await api('GET', `/api/hd/invoices/${b!.invId}/return`)
    const p2805 = ((view.json.parts ?? []) as Array<Record<string, unknown>>).find(p => p.part_number === '33-2805')
    record(F, 'sent, it offers the return, by part, with the lines each part is on',
      view.status === 200 && view.json.can_return === true && Number(p2805?.taken) === 2 && Array.isArray(p2805?.lines) && (p2805!.lines as unknown[]).length === 1,
      `-> ${view.status} can_return ${String(view.json.can_return)}, 33-2805 taken ${String(p2805?.taken)} on ${((p2805?.lines ?? []) as unknown[]).length} line(s)`)

    const ret = (qty: number, note = `${MARK} job 2 refused`) => api('POST', `/api/hd/invoices/${b!.invId}/return`, { returns: [{ part_id: partId('33-2805'), quantity: qty }], note })
    // The cap is checked before anything is written, so this refusal holds with or
    // without 189; the first return that WRITES is what needs it.
    const orig = await ret(3)
    record(F, 'REFRESH THEN RETURN: asking for the ORIGINAL 3 is refused - the ledger holds 2 now',
      orig.status === 409 && /only 2 off the shelf/.test(String(orig.json.error ?? '')), `-> ${orig.status} ${String(orig.json.error ?? '').slice(0, 80)}`)
    const one = await ret(1)
    if (/migration 189/.test(String(one.json.error ?? ''))) {
      // A step that cannot run is a FAILURE, and says what is missing.
      const l0 = await ledger(b!.invId)
      record(F, 'RETURN needs migration 189, which is not applied - the return, its cap, the money freeze, the screen and the refresh backstop cannot run', false,
        `-> ${one.status} ${String(one.json.error ?? '')} (ledger untouched: 33-2805 ${l0.by('33-2805')}); apply 189 and run again`)
    } else {
      const l1 = await ledger(b!.invId)
      record(F, 'one of the two comes back: a new customer_returned +1 row with the note, and the ledger holds 1',
        one.status === 201 && l1.by('33-2805') === 1 && l1.mv.some(m => m.reason === 'customer_returned' && m.delta === 1 && String(m.note ?? '').includes(`${MARK} job 2 refused`)),
        `-> ${one.status} ${String(one.json.error ?? '')}; ledger 33-2805 ${l1.by('33-2805')}`)
      const twice = await ret(2)
      record(F, 'a second return on the same part cannot exceed what is left (2 of 1 refused)',
        twice.status === 409 && /only 1 off the shelf/.test(String(twice.json.error ?? '')) && (await ledger(b!.invId)).by('33-2805') === 1,
        `-> ${twice.status} ${String(twice.json.error ?? '').slice(0, 80)}`)
      const last = await ret(1)
      const none = await ret(1)
      record(F, 'the last one comes back, and then nothing is left to return',
        last.status === 201 && none.status === 409 && (await ledger(b!.invId)).by('33-2805') === 0,
        `last -> ${last.status}, then -> ${none.status} ${String(none.json.error ?? '').slice(0, 60)}`)
      record(F, 'a return needs a note saying which job', (await ret(1, '')).status === 422)
      const usedRows = (await ledger(b!.invId)).mv.filter(m => m.reason === 'used' && m.part_id === partId('33-2805'))
      record(F, "the original 'used' deduction is untouched", usedRows.length === 1 && Number(usedRows[0].delta) === -3, usedRows.map(m => m.delta).join(','))
      const oh = await onHand('33-2805')
      record(F, 'on hand follows the ledger: 33-2805 back to 0', oh === 0, String(oh))

      const thawed = await readInv(b!.invId)
      const keys = ['total', 'tax_amount', 'tax_breakdown', 'subtotal_parts', 'subtotal_labor', 'invoice_number', 'public_token', 'status', 'line_items', 'updated_at', 'internal_notes']
      const moved = keys.filter(k => JSON.stringify(thawed?.[k] ?? null) !== JSON.stringify(frozen?.[k] ?? null))
      record(F, 'a return does not change the invoice: total, tax, lines, number, pay link, status (the row is not written at all)',
        !!thawed && tok.status === 200 && !!frozen?.public_token && moved.length === 0,
        moved.length ? `MOVED: ${moved.join(', ')}` : `total ${usd(thawed?.total)}, ${String(thawed?.invoice_number)}, ${String(thawed?.status)}`)
      const rpg = await page(`/reefer/invoices/${b!.invId}`)
      record(F, 'the invoice screen shows the parts returned, how many and when',
        !!rpg && rpg.html.includes('data-returned-to-stock="true"') && rpg.text.includes('1 x 33-2805') && rpg.text.includes('Parts returned to stock'),
        rpg ? (rpg.html.includes('data-returned-to-stock') ? '' : 'section absent') : 'did not load')
      record(F, 'a sent invoice shows Return parts to stock, and no Delete',
        !!rpg && rpg.html.includes('data-return-parts="true"') && !rpg.html.includes('data-delete-invoice'))
      const refBack = await api('POST', `/api/hd/invoices/${b!.invId}/refresh`)
      record(F, 'refresh refuses an invoice carrying a customer return (it would take the parts again)',
        refBack.status === 409 && refBack.json.reason === 'customer_returned' && (await ledger(b!.invId)).by('33-2805') === 0,
        `-> ${refBack.status} ${String(refBack.json.reason ?? '')}`)
    }

    // ── 5. ITEM 20: the work order's own tax follows its lines ──────────────
    // Arranged: the shop taxes parts 10% and labor 5%, and the work order carries the
    // tax its approved quote would have - the converter's own figure for these lines.
    await fetch(`${SUPA}/rest/v1/profiles?id=eq.${uid}`, { method: 'PATCH', headers: SVC_H,
      body: JSON.stringify({ tax_parts: true, tax_labor: true, tax_rate_parts: 10, tax_rate_labor: 5 }) })
    const wo = await api('POST', '/api/hd/work-orders', {
      customer_name: `${MARK} return tax`, customer_phone: '+15555550179',
      service_type: `${MARK} return`, scheduled_date: new Date().toISOString().slice(0, 10), scheduled_time: '09:00',
    })
    const woId = String(((wo.json.work_order ?? wo.json) as Record<string, unknown>).id ?? '')
    if (woId) created.hdWorkOrders.add(woId)
    const t0 = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor, part('22-1101', 1)] })
    const c0 = await api('GET', `/api/hd/work-orders/${woId}/convert`)
    const p0 = (c0.json.invoice_payload ?? {}) as Record<string, unknown>
    await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${woId}`, { method: 'PATCH', headers: SVC_H,
      body: JSON.stringify({ tax_amount: p0.tax_amount, tax_breakdown: p0.tax_breakdown, total_amount: p0.total }) })
    if (!record(F, 'a work order carrying its tax (labor 200 @5%, parts 13 @10%)', !!woId && t0.status === 200 && c0.status === 200 && usd(p0.tax_amount) === '11.30',
      `tax ${usd(p0.tax_amount)}, total ${usd(p0.total)}`)) return
    const t1 = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor, part('22-1101', 1), part('33-2805', 2)] })
    const w1 = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=tax_amount,total_amount,tax_breakdown`))[0] ?? {}
    record(F, "adding a line moves the work order's own tax and quoted total (parts +26.00, tax +2.60)",
      t1.status === 200 && usd(w1.tax_amount) === '13.90' && usd(w1.total_amount) === usd(r2(Number(p0.total) + 26 + 2.6)),
      `tax ${usd(p0.tax_amount)} -> ${usd(w1.tax_amount)}, total ${usd(p0.total)} -> ${usd(w1.total_amount)}`)
    const c1 = await api('GET', `/api/hd/work-orders/${woId}/convert`)
    const ex1 = await api('GET', `/api/hd/work-orders/${woId}/extras`)
    record(F, 'the work order, its totals panel and the invoice it would bill agree',
      usd(((c1.json.invoice_payload ?? {}) as Record<string, unknown>).tax_amount) === usd(w1.tax_amount)
        && usd(((ex1.json.invoice ?? {}) as Record<string, unknown>).tax_amount) === usd(w1.tax_amount),
      `convert ${usd(((c1.json.invoice_payload ?? {}) as Record<string, unknown>).tax_amount)}, panel ${usd(((ex1.json.invoice ?? {}) as Record<string, unknown>).tax_amount)}, stored ${usd(w1.tax_amount)}`)
    const t2 = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor, part('22-1101', 1), part('33-2805', 2)] })
    const w2 = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=tax_amount,total_amount`))[0] ?? {}
    record(F, 'saving the same lines again moves nothing', t2.status === 200 && t2.json.work_order_tax == null && usd(w2.tax_amount) === usd(w1.tax_amount) && usd(w2.total_amount) === usd(w1.total_amount),
      `tax ${usd(w2.tax_amount)}, total ${usd(w2.total_amount)}`)
    const t3 = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [labor, part('22-1101', 1)] })
    const w3 = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${woId}&select=tax_amount,total_amount`))[0] ?? {}
    record(F, 'taking the line off puts the tax and total back to the cent', t3.status === 200 && usd(w3.tax_amount) === usd(p0.tax_amount) && usd(w3.total_amount) === usd(p0.total),
      `tax ${usd(w3.tax_amount)}, total ${usd(w3.total_amount)}`)
  } finally {
    cookie = ownerCookie
  }
}

// ── Hq: the HD discount and terms, quote -> work order -> invoice ───────────
//
// Migration 168 end to end through the routes and screens a shop uses. The quote is
// built from a REAL saved quote's shape - its money, tax split and extras - with the
// line text and part numbers replaced by SMOKE values, so converting it cannot touch
// real stock. The arithmetic is unit-tested on real rows in verify-hd-discount.ts.
async function flowHq(): Promise<void> {
  const F = 'Hq HD discount + terms'
  const real = (await rest<Record<string, unknown>>(
    `hd_quotes?user_id=eq.${OWNER}&status=eq.approved&tax_breakdown=not.is.null&customer_name=not.like.${MARK}*&select=*&order=created_at.desc&limit=20`))
    .find(q => Array.isArray(q.line_items) && (q.line_items as unknown[]).length > 0 &&
      (q.line_items as Array<Record<string, unknown>>).some(l => l.type === 'labor'))
  if (!record(F, 'a real approved quote to copy the shape of', !!real, real ? String(real.quote_number) : 'none with labor lines and a tax split')) return

  const lines: Array<Record<string, unknown>> = (real!.line_items as Array<Record<string, unknown>>).map((l, i) => ({
    ...l, id: `zz-hq-${i}`, description: `${MARK} hq line ${i}`, part_number: l.type === 'parts' ? `${MARK}-HQ-${i}` : '',
  }))
  const lab = r2(lines.filter(l => l.type === 'labor').reduce((s, l) => s + Number(l.amount ?? 0), 0))
  const par = r2(lines.filter(l => l.type === 'parts').reduce((s, l) => s + Number(l.amount ?? 0), 0))
  const sub = r2(lab + par + Number(real!.diagnostic_fee ?? 0) + Number(real!.road_call_fee ?? 0) +
    Number(real!.travel_amount ?? 0) + Number(real!.mileage_amount ?? 0) + Number(real!.shop_supplies_fee ?? 0))
  const REASON = `${MARK} fleet`
  const d = hdApplyDiscount({ discount: normalizeDiscount({ type: 'flat', value: 25, scope: 'document', reason: REASON }),
    laborLines: lab, partsLines: par, subtotal: sub, breakdown: parseBreakdown(real!.tax_breakdown),
    taxAmount: Number(real!.tax_amount ?? 0), taxRatePct: null })
  if (!record(F, 'the discount prices on the real figures', d.ok, d.ok ? `${usd(sub)} - 25.00, total ${usd(d.grandTotal)}` : d.error)) return
  if (!d.ok || !d.discount) return
  const label = discountPrintLabel(d.discount)

  const pick = (k: string) => real![k] ?? null
  const body: Record<string, unknown> = {
    customer_name: `${MARK} hq discount`, customer_phone: '+15555550166', status: 'sent',
    unit_manufacturer: pick('unit_manufacturer'), unit_model: pick('unit_model'), unit_serial: 'ZZ-HQ-TEST',
    payment_terms: pick('payment_terms'), labor_rate: pick('labor_rate'), labor_hours: pick('labor_hours'),
    parts_markup_percent: pick('parts_markup_percent'), line_items: lines, subtotal_labor: lab, subtotal_parts: par,
    diagnostic_fee: pick('diagnostic_fee'), road_call_fee: pick('road_call_fee'),
    travel_hours: pick('travel_hours'), travel_rate: pick('travel_rate'), travel_amount: pick('travel_amount'),
    mileage_miles: pick('mileage_miles'), mileage_rate: pick('mileage_rate'), mileage_amount: pick('mileage_amount'),
    shop_supplies_percent_applied: pick('shop_supplies_percent_applied'), shop_supplies_cap_applied: pick('shop_supplies_cap_applied'),
    shop_supplies_fee: pick('shop_supplies_fee'),
    tax_rate: pick('tax_rate'), tax_amount: d.taxAmount, tax_breakdown: d.breakdown, total: d.grandTotal, discount: d.discount,
    // A client cannot set the recorded terms. The route drops this.
    terms_snapshot: { version: 1, captured_at: 'x', warranty: `${MARK} forged` },
  }
  const made = await api('POST', '/api/hd/quotes', body)
  await adoptSmokeCustomer(made.json.customer_id)
  const quote = (made.json.quote ?? {}) as Record<string, unknown>
  const quoteId = String(quote.id ?? '')
  if (quoteId) created.hdQuotes.add(quoteId)
  if (!record(F, 'a discounted quote saves as sent', made.status === 201 && !!quoteId, `-> ${made.status} ${String(made.json.error ?? '')}`)) return

  const qRow = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=*`))[0] ?? {}
  const qd = parseDiscount(qRow.discount)
  record(F, 'the quote stores the discount and the discounted total',
    !!qd && qd.amount === 25 && usd(qRow.total) === usd(d.grandTotal) && usd(qRow.tax_amount) === usd(d.taxAmount),
    `discount ${qd?.amount}, total ${usd(qRow.total)}, tax ${usd(qRow.tax_amount)}`)
  const prof = (await rest<Record<string, unknown>>(
    `profiles?id=eq.${OWNER}&select=warranty_terms,customer_supplied_parts_clause,default_payment_terms,default_payment_instructions,pay_link_url`))[0] ?? {}
  const want = termsSnapshotFrom(prof)
  const got = parseTermsSnapshot(qRow.terms_snapshot)
  const sameTerms = (a: ReturnType<typeof parseTermsSnapshot>, b: ReturnType<typeof parseTermsSnapshot>) =>
    !!a && !!b && JSON.stringify({ ...a, captured_at: '' }) === JSON.stringify({ ...b, captured_at: '' })
  record(F, "sent, it records the shop's terms - not the forged ones the body carried",
    sameTerms(got, want) && got?.warranty !== `${MARK} forged`, JSON.stringify(got).slice(0, 160))

  const bad = await api('PUT', `/api/hd/quotes/${quoteId}`, { discount: { ...d.discount, labor_amount: d.discount.labor_amount + 5 } })
  record(F, 'a discount whose parts do not add up is refused', bad.status === 400, `-> ${bad.status} ${String(bad.json.error ?? '')}`)

  const qpg = await page(`/hd/quotes/${quoteId}`)
  record(F, 'the quote screen prints the discount row with its reason, between subtotal and tax',
    !!qpg && qpg.text.includes(label) && qpg.text.includes('-$25.00') && qpg.text.indexOf('Subtotal') < qpg.text.indexOf(label),
    label)
  const qed = await page(`/hd/quotes/${quoteId}/edit`)
  record(F, 'the quote editor renders the discount control and Net 3',
    !!qed && qed.html.includes('data-testid="discount-editor"') && qed.text.includes('Net 3 (due in 3 days)'),
    qed ? '' : 'did not load')

  // Approval -> work order: the discount and the terms travel.
  const token = String(qRow.public_token ?? '')
  const ok = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) })
  record(F, 'the customer approves it', ok.ok, `-> ${ok.status}`)
  const wo = (await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${quoteId}&select=*`))[0]
  if (wo) created.hdWorkOrders.add(String(wo.id))
  if (!record(F, 'the work order exists', !!wo)) return
  record(F, 'the work order carries the discount and the terms',
    JSON.stringify(parseDiscount(wo.discount)) === JSON.stringify(qd) && sameTerms(parseTermsSnapshot(wo.terms_snapshot), got),
    `discount ${parseDiscount(wo.discount)?.amount}`)
  const wpg = await page(`/hd/work-orders/${wo.id}`)
  record(F, 'the work order screen shows the discount card', !!wpg && wpg.text.includes('DISCOUNT') && wpg.text.includes(`${label} comes to -$25.00`),
    wpg ? '' : 'did not load')

  // Changed on the work order, then put back: the quoted total moves and returns.
  const w10 = await api('PUT', `/api/hd/work-orders/${wo.id}/discount`, { discount: { type: 'percent', value: 10, scope: 'document', reason: REASON } })
  const wAfter = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${wo.id}&select=total_amount,tax_amount,discount`))[0] ?? {}
  record(F, 'a work order discount change is priced and saved', w10.status === 200 && parseDiscount(wAfter.discount)?.type === 'percent' &&
    usd(wAfter.total_amount) !== usd(wo.total_amount), `-> ${w10.status}, quoted total ${usd(wo.total_amount)} -> ${usd(wAfter.total_amount)} ${String(w10.json.error ?? '')}`)
  const wBack = await api('PUT', `/api/hd/work-orders/${wo.id}/discount`, { discount: { type: 'flat', value: 25, scope: 'document', reason: REASON } })
  const wRow = (await rest<Record<string, unknown>>(`hd_work_orders?id=eq.${wo.id}&select=total_amount,tax_amount,tax_breakdown`))[0] ?? {}
  record(F, 'put back, the quoted total and tax return to the cent', wBack.status === 200 &&
    usd(wRow.total_amount) === usd(wo.total_amount) && usd(wRow.tax_amount) === usd(wo.tax_amount) &&
    JSON.stringify(parseBreakdown(wRow.tax_breakdown)) === JSON.stringify(parseBreakdown(wo.tax_breakdown)),
    `${usd(wRow.total_amount)} / ${usd(wRow.tax_amount)}`)

  // Convert and bill.
  const built = await api('GET', `/api/hd/work-orders/${wo.id}/convert`)
  const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
  record(F, 'the converter bills the discounted quote total exactly', built.status === 200 && usd(payload.total) === usd(qRow.total) &&
    usd(payload.tax_amount) === usd(qRow.tax_amount) && parseDiscount(payload.discount)?.amount === 25,
    `-> ${built.status} total ${usd(payload.total)} (quote ${usd(qRow.total)}) ${String(built.json.error ?? '')}`)
  const inv = await api('POST', '/api/hd/invoices', payload)
  await adoptSmokeCustomer(inv.json.customer_id)
  const invRow = (inv.json.invoice ?? {}) as Record<string, unknown>
  const invId = String(invRow.id ?? '')
  if (invId) created.hdInvoices.add(invId)
  if (!record(F, 'the invoice is created', (inv.status === 201 || inv.status === 200) && !!invId, `-> ${inv.status} ${String(inv.json.error ?? '')}`)) return
  const stored = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${invId}&select=*`))[0] ?? {}
  record(F, "the invoice stores the discount, the quote total and the quote's terms",
    parseDiscount(stored.discount)?.amount === 25 && usd(stored.total) === usd(qRow.total) &&
    sameTerms(parseTermsSnapshot(stored.terms_snapshot), got) && !invoiceDoesNotAddUp(stored),
    `total ${usd(stored.total)}`)
  const ipg = await page(`/hd/invoices/${invId}`)
  record(F, 'the invoice screen prints the discount row with its reason', !!ipg && ipg.text.includes(label) && ipg.text.includes('-$25.00'))
  const ied = await page(`/hd/invoices/${invId}/edit`)
  record(F, 'the invoice editor opens on the discount, with no correction prompt',
    !!ied && ied.html.includes('data-testid="discount-editor"') && !ied.text.includes('does not add up'))
  const o = openInvoiceEdit(stored, null)
  record(F, 'reopened and saved unchanged, the invoice writes nothing (no double discount)',
    Object.keys(invoiceSaveBody(stored, o, o.state)).length === 0)
  const locked = await api('PUT', `/api/hd/work-orders/${wo.id}/discount`, { discount: null })
  record(F, 'once invoiced, the work order discount is locked', locked.status === 409, `-> ${locked.status}`)

  // The settings screen exposes the five terms fields and Net 3.
  const spg = await page('/hd/settings')
  const fields = ['default_payment_terms', 'default_payment_instructions', 'pay_link_url', 'warranty_terms', 'customer_supplied_parts_clause']
  const missing = spg ? fields.filter(f => !spg.html.includes(`name="${f}"`)) : fields
  record(F, 'HD settings shows the five terms fields', !!spg && missing.length === 0, missing.length ? `missing ${missing.join(', ')}` : '')
  record(F, 'and offers Net 3', !!spg && spg.text.includes('Net 3'))
}

// ── Pe: the three customer documents - discount, terms, tax labels, contrast ──
//
// The PDF (/api/hd/invoices/[id]/pdf), the customer's quote (/hd/quote/[token]) and
// the pay page (/hd/invoices/pay/[token]), read as HTML. Fixtures are SMOKE copies of
// its own SMOKE quote and invoice (money, tax split and extras as the product writes
// them), with a discount
// priced by the shared engine and a recorded terms snapshot.
//
// CONTRAST. Text that IS in the HTML can still be unreadable - the quote form's Tax %
// rendered white on white and passed every check. So every text colour these pages set
// is checked: a hardcoded hex must reach 4.5:1 on white - no hardcoded LIGHT text
// colour. Pure white is allowed (it appears only on a dark fill), and theme tokens are
// left to the in-browser audit, which knows the background they land on. That
// measurement of every
// HD screen in both themes is scripts/audit-contrast.ts (needs a browser; not smoke).
const lumHex = (hex: string) => {
  const h = hex.replace('#', ''); const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h
  const ch = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}
const onWhite = (hex: string) => 1.05 / (lumHex(hex) + 0.05)
/** Every text colour a page sets: inline style="color:..." and stylesheet `color:` (not background/border). */
function textColours(html: string): string[] {
  const out: string[] = []
  for (const m of html.matchAll(/(?<![-\w])color:\s*(#[0-9a-fA-F]{3,6}\b|white\b|rgba?\([^)]*\)|var\([^)]*\))/g)) out.push(m[1])
  return out
}
function hardcodedLight(html: string): string[] {
  const bad = new Set<string>()
  for (const c of textColours(html)) {
    if (c.startsWith('var(')) continue
    const hex = c === 'white' ? '#ffffff' : c.startsWith('#') ? c : null
    if (!hex) { if (/rgba?\(\s*2[0-9]{2}/.test(c)) bad.add(c); continue }   // a light rgb()
    if (!/^#(fff|ffffff)$/i.test(hex) && onWhite(hex) < 4.5) bad.add(hex)
  }
  return [...bad]
}
async function flowPe(): Promise<void> {
  const F = 'Pe HD print surfaces'
  // ITS OWN SOURCE DOCUMENTS, NEVER THE SHOP'S. This used to copy the newest approved
  // real quote and invoice on the owner account, so whatever the owner saved last
  // decided whether Pe could run - a test quote with no lines (Q-2026-0276) failed it.
  // Now a SMOKE quote with known labor and parts lines, priced the way the quote form
  // prices it (hwQuoteBody), is saved through POST /api/hd/quotes and billed through
  // POST /api/hd/invoices, so both rows are shapes the product itself writes. No unit
  // fields: nothing is added to Intel Hub but the SMOKE customer, which cleanup sweeps.
  const ownerProfile = (await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=*`))[0] ?? {}
  const { body: srcBody } = hwQuoteBody(ownerProfile, `${MARK} Pe source`)
  for (const k of ['unit_manufacturer', 'unit_model', 'unit_serial', 'unit_number', 'truck_make', 'truck_model', 'truck_year', 'vin', 'unit_hours', 'vehicle_odometer']) delete srcBody[k]
  const madeQ = await api('POST', '/api/hd/quotes', srcBody)
  await adoptSmokeCustomer(madeQ.json.customer_id)
  const srcQId = String((madeQ.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (srcQId) created.hdQuotes.add(srcQId)
  const realQ = srcQId ? (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${srcQId}&select=*`))[0] : undefined
  const madeI = realQ ? await api('POST', '/api/hd/invoices', invoiceBodyFromQuote(realQ)) : null
  if (madeI) await adoptSmokeCustomer(madeI.json.customer_id)
  const srcIId = String((madeI?.json.invoice as Record<string, unknown> | undefined)?.id ?? '')
  if (srcIId) created.hdInvoices.add(srcIId)
  const realI = srcIId ? (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${srcIId}&select=*`))[0] : undefined
  const lineTypes = (d?: Record<string, unknown>) => (Array.isArray(d?.line_items) ? d!.line_items as Array<Record<string, unknown>> : []).map(l => String(l.type))
  if (!record(F, 'its own SMOKE quote and invoice, each with a labor and a parts line and a recorded tax split',
    !!realQ && !!realI && !!realQ.tax_breakdown && !!realI.tax_breakdown && !invoiceDoesNotAddUp(realI) &&
    ['labor', 'parts'].every(t => lineTypes(realQ).includes(t) && lineTypes(realI).includes(t)),
    `quote -> ${madeQ.status} ${String(madeQ.json.error ?? '')} [${lineTypes(realQ).join(',')}] / invoice -> ${madeI?.status ?? 'not tried'} ${String(madeI?.json.error ?? '')} [${lineTypes(realI).join(',')}]`)) return

  const REASON = `${MARK} fleet`
  const TERMS = {
    version: 1, captured_at: new Date().toISOString(),
    warranty: `${MARK} 90 days on workmanship.`, customer_supplied_clause: `${MARK} customer parts carry no warranty.`,
    payment_terms: 'net_7', payment_instructions: `${MARK} checks payable to the shop.`, pay_link: 'https://pay.example.com/smoke',
  }
  const discounted = (doc: Record<string, unknown>) => {
    const lines = Array.isArray(doc.line_items) ? doc.line_items as Array<Record<string, unknown>> : []
    const lab = r2(lines.filter(l => l.type === 'labor').reduce((s, l) => s + Number(l.amount ?? 0), 0))
    const par = r2(lines.filter(l => l.type === 'parts').reduce((s, l) => s + Number(l.amount ?? 0), 0))
    const sub = r2(lab + par + Number(doc.diagnostic_fee ?? 0) + Number(doc.road_call_fee ?? 0) +
      Number(doc.travel_amount ?? 0) + Number(doc.mileage_amount ?? 0) + Number(doc.shop_supplies_fee ?? 0))
    return hdApplyDiscount({ discount: normalizeDiscount({ type: 'flat', value: 25, scope: 'document', reason: REASON }),
      laborLines: lab, partsLines: par, subtotal: sub, breakdown: parseBreakdown(doc.tax_breakdown),
      taxAmount: Number(doc.tax_amount ?? 0), taxRatePct: null })
  }
  const tok = () => Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
  const DROP = ['id', 'created_at', 'updated_at', 'customer_id', 'fleet_account_id', 'unit_id', 'work_order_id', 'quote_id', 'public_token']
  const strip = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => !DROP.includes(k)))
  const insert = async (table: string, row: Record<string, unknown>, bucket: Set<string>) => {
    const res = await fetch(`${SUPA}/rest/v1/${table}`, { method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' }, body: JSON.stringify(row) })
    const j = await res.json().catch(() => null)
    const id = Array.isArray(j) ? String(j[0]?.id ?? '') : ''
    if (id) bucket.add(id)
    return id ? j[0] as Record<string, unknown> : null
  }

  const dq = discounted(realQ!), di = discounted(realI!)
  if (!record(F, 'the discount prices on both documents', dq.ok && di.ok, dq.ok && di.ok ? '' : `${dq.ok ? '' : dq.error} ${di.ok ? '' : di.error}`)) return
  if (!dq.ok || !di.ok) return
  const money = (d: typeof dq & { ok: true }) => ({ discount: d.discount, tax_amount: d.taxAmount, tax_breakdown: d.breakdown, total: d.grandTotal })
  const q = await insert('hd_quotes', { ...strip(realQ!), ...money(dq), quote_number: `${MARK}-PE-${Date.now()}`,
    customer_name: `${MARK} Pe quote`, status: 'sent', public_token: tok(), approved_at: null, approval_method: null,
    payment_terms: 'net30', terms_snapshot: TERMS }, created.hdQuotes)
  const inv = await insert('hd_invoices', { ...strip(realI!), ...money(di), invoice_number: `${MARK}-PE-${Date.now()}`,
    customer_name: `${MARK} Pe invoice`, status: 'sent', public_token: tok(), payment_terms: null, terms_snapshot: TERMS }, created.hdInvoices)
  // No discount, no terms anywhere: prints exactly as an old invoice did, with no Terms line.
  const bare = await insert('hd_invoices', { ...strip(realI!), invoice_number: `${MARK}-PE0-${Date.now()}`,
    customer_name: `${MARK} Pe bare`, status: 'sent', public_token: tok(), payment_terms: null, terms_snapshot: null, discount: null }, created.hdInvoices)
  if (!record(F, 'the fixtures are stored', !!q && !!inv && !!bare)) return

  const label = discountPrintLabel(dq.discount!)
  const surfaces: Array<{ name: string; url: string; auth: boolean; themed: boolean; doc: Record<string, unknown>; ownTerms: string }> = [
    { name: 'PDF', url: `/api/hd/invoices/${inv!.id}/pdf`, auth: true, themed: false, doc: inv!, ownTerms: 'Net 7' },
    { name: 'pay page', url: `/hd/invoices/pay/${inv!.public_token}`, auth: false, themed: false, doc: inv!, ownTerms: 'Net 7' },
    { name: 'customer quote', url: `/hd/quote/${q!.public_token}`, auth: false, themed: true, doc: q!, ownTerms: 'Net 30' },
  ]
  for (const s of surfaces) {
    const res = await fetch(`${BASE}${s.url}`, { headers: s.auth ? { cookie } : {}, redirect: 'follow' })
    const html = res.ok ? await res.text() : ''
    const text = visibleText(html)
    if (!record(F, `${s.name}: renders`, res.ok && !!html, `-> ${res.status}`)) continue
    const d = parseDiscount(s.doc.discount)!
    const rowHtml = html.match(/data-testid="discount-row"[\s\S]*?<\/div>/)?.[0] ?? ''
    record(F, `${s.name}: the discount row, with its reason`, visibleText(rowHtml).includes(label), visibleText(rowHtml).slice(0, 80) || 'no discount-row')
    record(F, `${s.name}: the minus sign and the amount are ONE text node`,
      new RegExp(`>-\\$${usd(d.amount).replace('.', '\\.')}<`).test(rowHtml), rowHtml.replace(/\s+/g, ' ').slice(-90))
    const iSub = text.indexOf('Subtotal'), iDisc = text.indexOf(label)
    const firstTax = html.search(/data-testid="tax-row"/), discAt = html.indexOf('data-testid="discount-row"')
    record(F, `${s.name}: subtotal, then the discount, then the tax`, iSub >= 0 && iSub < iDisc && discAt >= 0 && discAt < firstTax,
      `subtotal ${iSub}, discount ${iDisc}, tax row ${firstTax}`)
    // The tax label states the rate this document recorded.
    const bd = parseBreakdown(s.doc.tax_breakdown)
    const rates = bd ? (['parts', 'labor', 'services'] as const).map(k => bd[k]).filter(b => b && b.taxed && b.amount > 0).map(b => b!.rate) : [Number(s.doc.tax_rate)]
    const taxLabels = [...html.matchAll(/data-testid="tax-row"[\s\S]*?<\/div>/g)].map(m => visibleText(m[0]))
    record(F, `${s.name}: every tax label carries its recorded rate`,
      rates.length > 0 && rates.every(r => taxLabels.some(l => l.includes(`${String(r)}%`))), `rates ${rates.join(', ')}; labels ${JSON.stringify(taxLabels).slice(0, 120)}`)
    // The terms block: warranty, the clause, how to pay - recorded, at the bottom.
    const block = visibleText(html.match(/data-testid="terms-block"[\s\S]*$/)?.[0] ?? '')
    record(F, `${s.name}: the terms block prints what was recorded`,
      block.includes(TERMS.warranty) && block.includes(TERMS.customer_supplied_clause) && block.includes(TERMS.payment_instructions) && block.includes(TERMS.pay_link),
      block.slice(0, 100) || 'no terms-block')
    const pt = visibleText(html.match(/data-testid="payment-terms"[^>]*>[\s\S]*?<\/p>/)?.[0] ?? '')
    record(F, `${s.name}: payment terms are the document's own (${s.ownTerms}), else its recorded ones`, pt.includes(s.ownTerms), pt || 'no payment-terms line')
    const light = hardcodedLight(html)
    record(F, `${s.name}: no text uses a hardcoded light colour`, light.length === 0, light.join(', '))
  }
  // The bare invoice: no discount row, no terms block, and no invented "Terms:" line.
  for (const [name, url, auth] of [['PDF', `/api/hd/invoices/${bare!.id}/pdf`, true], ['pay page', `/hd/invoices/pay/${bare!.public_token}`, false]] as const) {
    const res = await fetch(`${BASE}${url}`, { headers: auth ? { cookie } : {}, redirect: 'follow' })
    const html = res.ok ? await res.text() : ''
    record(F, `${name}, nothing recorded: no discount row, no terms block, no payment terms line`,
      res.ok && !html.includes('data-testid="discount-row"') && !html.includes('data-testid="terms-block"') && !html.includes('data-testid="payment-terms"'),
      res.ok ? '' : `-> ${res.status}`)
  }
}

// ── Z: equipment categories, By Equipment and the audit exports ─────────────
//
// docs/KURT-EQUIPMENT-TRACKING-SPEC.md, end to end through the routes a shop uses. The
// rollup arithmetic is unit-tested in scripts/verify-equipment-rollup.ts; this proves
// the SCREENS and the API produce it from real rows: a unit with several invoiced jobs,
// an open work order that is not a job, paid vs unpaid, Uncategorized, a category move,
// and the LD-only gate.
//
// NOTE: the first call into categories seeds the owner's defaults (migration 161's
// hd_ensure_equipment_categories) - the same thing the shop's first visit does.
async function flowZ(): Promise<void> {
  const F = 'Z equipment'
  const year = new Date().getFullYear()
  const RANGE = `from=${year}-01-01&to=${year}-12-31`

  // ── categories ──
  const list = await api('GET', '/api/hd/equipment-categories')
  const cats = (list.json.categories ?? []) as Array<Record<string, unknown>>
  if (!record(F, 'categories load (seeded on first access)', list.status === 200 && cats.length > 0,
    `-> ${list.status}, ${cats.length} categories`)) return
  record(F, 'every category returned is the owner\'s', cats.every(c => c.user_id === OWNER))
  const CAT = `${MARK} Crane`
  const add = await api('POST', '/api/hd/equipment-categories', { name: CAT })
  const added = ((add.json.categories ?? []) as Array<Record<string, unknown>>).find(c => c.name === CAT)
  if (added?.id) created.equipmentCategories.add(String(added.id))
  record(F, 'a shop can add its own category', add.status === 201 && !!added, `-> ${add.status}`)
  const dupe = await api('POST', '/api/hd/equipment-categories', { name: CAT.toLowerCase() })
  record(F, 'the same name in another case is refused readably',
    dupe.status === 409 && /already exists/i.test(String(dupe.json.error ?? '')), `-> ${dupe.status} ${String(dupe.json.error ?? '')}`)
  const blank = await api('POST', '/api/hd/equipment-categories', { name: '   ' })
  record(F, 'a blank category name is refused', blank.status === 400, `-> ${blank.status}`)

  // ── the units screens ──
  const units = await page('/hd/fleet-units')
  record(F, 'the units list renders the category controls',
    !!units && missingControls(units.text, ['Manage categories', 'Category']).length === 0
      && units.html.includes('name="unit_category"') && units.html.includes('Select all loaded units'),
    !units ? 'did not load' : missingControls(units.text, ['Manage categories', 'Category']).join(', ') || 'renders')
  const unitForm = await page('/hd/fleet-units?new=1')
  record(F, 'the unit form picks a category, not truck/trailer',
    !!unitForm && unitForm.html.includes('name="category_id"') && !unitForm.html.includes('name="unit_type"'),
    !unitForm ? 'did not load' : unitForm.html.includes('name="unit_type"') ? 'the old unit_type select still renders' : 'category select')
  // A new unit must say what it is: the select is required and nothing is preselected.
  const catSelect = unitForm?.html.match(/<select[^>]*name="category_id"[^>]*>([\s\S]*?)<\/select>/)
  record(F, 'a new unit must choose a category - required, no default',
    !!catSelect && /\srequired(=""|\s|>)/.test(catSelect[0].slice(0, catSelect[0].indexOf('>') + 1))
      // The empty placeholder is the selected-and-disabled entry, so the browser refuses
      // to submit until a real category is picked; no real category may be preselected.
      && /<option value="" disabled=""( selected="")?>Choose a category<\/option>/.test(catSelect[1]) && !catSelect[1].includes('>Uncategorized<')
      && !/<option value="[^"]+"[^>]*selected/.test(catSelect[1]),
    !catSelect ? 'category select not found' : catSelect[0].slice(0, 120))

  // ── the CSV importer reads the type from the file, and leaves it blank otherwise ──
  const uncIn = async () => (((await api('GET', '/api/hd/financials/equipment?' + RANGE)).json.categories ?? []) as Array<Record<string, any>>)
    .find(c => c.key === '__uncategorized__')?.unitsInClass ?? 0
  const uncBefore = await uncIn()
  const imp = await api('POST', '/api/hd/import/units', { rows: [
    { unit_number: 'ZZ-TYPE-1', manufacturer: 'Thermo King', model: 'S-600', serial_number: 'ZZSERIALTY01', unit_type: 'truck' },
    { unit_number: 'ZZ-TYPE-2', manufacturer: 'Thermo King', model: 'S-600', serial_number: 'ZZSERIALTY02', unit_type: 'Hovercraft' },
    { unit_number: 'ZZ-TYPE-3', manufacturer: 'Thermo King', model: 'S-600', serial_number: 'ZZSERIALTY03' },
  ] })
  const impTypes = imp.json.types as Record<string, any> | undefined
  record(F, 'the CSV import reports which types matched and which landed Uncategorized',
    imp.status === 200 && imp.json.imported === 3 && impTypes?.categorized === 1 && impTypes?.uncategorized === 2
      && impTypes?.noTypeInFile === 1 && impTypes?.unmatchedTypes?.[0]?.type === 'Hovercraft',
    `-> ${imp.status} ${JSON.stringify(impTypes ?? imp.json.error ?? '')}`)
  const typed = await rest<{ serial_number: string; category_id: string | null; unit_type: string | null }>(
    `hd_units?select=serial_number,category_id,unit_type&user_id=eq.${OWNER}&serial_number=in.(ZZSERIALTY01,ZZSERIALTY02,ZZSERIALTY03)`)
  const bySerial = new Map(typed.map(u => [u.serial_number, u]))
  const truckCat = cats.find(c => String(c.name).toLowerCase() === 'truck')
  const t1 = bySerial.get('ZZSERIALTY01'), t2 = bySerial.get('ZZSERIALTY02'), t3 = bySerial.get('ZZSERIALTY03')
  record(F, 'a type naming a category sets it (and unit_type mirrors it)',
    !!truckCat && t1?.category_id === truckCat.id && t1?.unit_type === 'truck', JSON.stringify(t1))
  record(F, "a type naming no category is left blank - not Trailer",
    !!t2 && t2.category_id === null && t2.unit_type === null, JSON.stringify(t2))
  record(F, "no type in the file is left blank - not Trailer",
    !!t3 && t3.category_id === null && t3.unit_type === null, JSON.stringify(t3))
  const uncAfter = await uncIn()
  record(F, 'the blank units show in the report under Uncategorized', uncAfter === uncBefore + 2, `units in class ${uncBefore} -> ${uncAfter}`)

  const manage = await page('/hd/fleet-units/categories')
  record(F, 'the category management screen renders',
    !!manage && missingControls(manage.text, ['EQUIPMENT CATEGORIES', 'Add category', 'Uncategorized']).length === 0,
    !manage ? 'did not load' : missingControls(manage.text, ['EQUIPMENT CATEGORIES', 'Add category', 'Uncategorized']).join(', ') || 'renders')

  // ── a unit with several invoiced jobs, an open work order, paid vs unpaid ──
  const uRes = await fetch(`${SUPA}/rest/v1/hd_units`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, unit_number: 'ZZ-EQ-1', manufacturer: 'Thermo King', model: 'S-600', serial_number: 'ZZSERIALEQ01', status: 'active' }),
  })
  const unitId = uRes.ok ? String(((await uRes.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (unitId) created.fleetUnits.add(unitId)
  if (!record(F, 'an uncategorized unit is arranged', !!unitId, `-> ${uRes.status}`)) return

  // Invoice rows in the shape the app stores (INV-2026-0020's labor line).
  const labor = { id: 'zz-eq-l', type: 'labor', amount: 202.5, quantity: 0, unit_cost: 0, description: `${MARK} eq labor`, part_number: '', mobile_hours: 1.5 }
  const eqRun = Date.now()
  const mkInv = async (n: string, total: number, status: string, lines: unknown[]) => {
    const r = await fetch(`${SUPA}/rest/v1/hd_invoices`, {
      method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
      // Per-run suffix: the unique key (186) would refuse a fixed number if a past
      // run ever left its row behind.
      body: JSON.stringify({ user_id: OWNER, invoice_number: `ZZ-EQ-${n}-${eqRun}`, customer_name: `${MARK} eq customer`,
        unit_id: unitId, status, total, subtotal_labor: lines.length ? 202.5 : 0, subtotal_parts: 0, tax_amount: 0, line_items: lines }),
    })
    const id = r.ok ? String(((await r.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
    if (id) created.hdInvoices.add(id)
    return id
  }
  const paidId   = await mkInv('PAID', 202.5, 'paid', [labor])
  const unpaidId = await mkInv('UNPAID', 50, 'unpaid', [])
  const woRes = await fetch(`${SUPA}/rest/v1/hd_work_orders`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, work_order_number: 'ZZ-EQ-OPEN', status: 'open', unit_id: unitId,
      customer_name: `${MARK} eq customer`, total_amount: 999, service_type: 'Diagnostic' }),
  })
  const openWo = woRes.ok ? String(((await woRes.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (openWo) created.hdWorkOrders.add(openWo)
  if (!record(F, 'two invoices and an open work order are arranged on it', !!paidId && !!unpaidId && !!openWo,
    `paid ${!!paidId}, unpaid ${!!unpaidId}, wo ${!!openWo}`)) return

  const eq = await api('GET', `/api/hd/financials/equipment?${RANGE}`)
  const urow = ((eq.json.units ?? []) as Array<Record<string, any>>).find(u => u.unitId === unitId)
  if (record(F, 'By Equipment returns the unit', eq.status === 200 && !!urow, `-> ${eq.status} ${String(eq.json.error ?? '')}`)) {
    record(F, 'a unit with several invoiced jobs rolls up (2 jobs, 252.50)', urow!.jobs === 2 && usd(urow!.invoiced) === '252.50',
      `jobs ${urow!.jobs}, invoiced ${usd(urow!.invoiced)}`)
    record(F, 'an open work order is not a job', urow!.jobsFromWorkOrders === 0, `${urow!.jobsFromWorkOrders} work-order jobs`)
    record(F, 'invoiced and collected differ on an unpaid invoice', usd(urow!.collected?.value) === '202.50' && urow!.collected?.missing === 0,
      `collected ${usd(urow!.collected?.value)}, unknown on ${urow!.collected?.missing}`)
    record(F, 'hours come from the labor line, and a job without them is counted as unrecorded',
      urow!.laborHours?.value === 1.5 && urow!.laborHours?.missing === 1, JSON.stringify(urow!.laborHours))
    record(F, 'an uncategorized unit reports under Uncategorized', urow!.categoryName === 'Uncategorized', String(urow!.categoryName))
    const unc = ((eq.json.categories ?? []) as Array<Record<string, any>>).find(c => c.key === '__uncategorized__')
    record(F, 'the Uncategorized row carries it', !!unc && unc.jobs >= 2, JSON.stringify({ jobs: unc?.jobs }))
  }

  // Move it into the shop's own category: the trigger mirrors the name into unit_type.
  if (added?.id) {
    const set = await api('POST', '/api/hd/fleet-units/category', { unit_ids: [unitId], category_id: added.id })
    const u = (await rest<Record<string, unknown>>(`hd_units?id=eq.${unitId}&select=category_id,unit_type`))[0] ?? {}
    record(F, 'setting a category saves, and unit_type mirrors its name',
      set.status === 200 && u.category_id === added.id && u.unit_type === CAT.toLowerCase(), `-> ${set.status}, unit_type ${u.unit_type}`)
    const eq2 = await api('GET', `/api/hd/financials/equipment?${RANGE}`)
    const crow = ((eq2.json.categories ?? []) as Array<Record<string, any>>).find(c => c.key === added.id)
    record(F, 'the unit\'s jobs move to that category', crow?.jobs === 2 && usd(crow?.invoiced) === '252.50', JSON.stringify({ jobs: crow?.jobs, invoiced: crow?.invoiced }))
    const foreign = await api('POST', '/api/hd/fleet-units/category', { unit_ids: ['00000000-0000-4000-8000-000000000000'], category_id: added.id })
    record(F, 'a unit that is not the shop\'s is refused', foreign.status === 404, `-> ${foreign.status}`)
  }

  const bad = await api('GET', '/api/hd/financials/equipment?from=2026-06-01&to=2026-05-01')
  record(F, 'By Equipment refuses a backwards range', bad.status === 400, `-> ${bad.status}`)
  const fin = await page('/hd/financials')
  record(F, 'HD Financials offers the By Equipment tab', !!fin && fin.text.includes('By Equipment'), !fin ? 'did not load' : 'tab text')

  // ── the audit exports ──
  const audit = await page(`/hd/reports/audit?${RANGE}`)
  record(F, 'the audit page renders all four downloads and the labels form',
    !!audit && ['audit-schedule-pdf', 'audit-schedule-csv', 'audit-packet-pdf', 'audit-packet-csv', 'audit-labels'].every(t => audit.html.includes(`data-testid="${t}"`)),
    !audit ? 'did not load' : 'testids')
  for (const [kind, fmt] of [['audit-schedule', 'pdf'], ['audit-schedule', 'csv'], ['audit-packet', 'pdf'], ['audit-packet', 'csv']] as const) {
    const res = await fetch(`${BASE}/api/hd/reports/${kind}?${RANGE}&format=${fmt}`, { headers: { cookie } })
    const buf = Buffer.from(await res.arrayBuffer())
    const ok = fmt === 'pdf'
      ? res.status === 200 && buf.subarray(0, 5).toString() === '%PDF-'
      : res.status === 200 && /text\/csv/.test(res.headers.get('content-type') ?? '')
    let detail = `-> ${res.status} ${res.headers.get('content-type')}`
    let extra = true
    if (ok && kind === 'audit-schedule' && fmt === 'csv') {
      const text = buf.toString('utf8').replace(/^\uFEFF/, '')
      extra = text.split(/\r?\n/)[0].startsWith('section') && text.includes(`ZZ-EQ-1`)
      detail += extra ? ', unit in appendix' : ', the smoke unit is missing from the appendix'
    }
    if (ok && kind === 'audit-packet' && fmt === 'csv') {
      const text = buf.toString('utf8').replace(/^\uFEFF/, '')
      extra = text.split(/\r?\n/)[0].includes('approved_by_recorded')
      detail += extra ? ', approver column present' : ', approved_by_recorded missing'
    }
    record(F, `${kind} ${fmt.toUpperCase()} downloads`, ok && extra, detail)
  }
  const anon = await fetch(`${BASE}/api/hd/reports/audit-schedule?${RANGE}&format=csv`)
  record(F, 'the exports refuse a signed-out caller', anon.status === 401, `-> ${anon.status}`)
  const badRange = await fetch(`${BASE}/api/hd/reports/audit-packet?from=2023-01-01&to=2026-12-31&format=pdf`, { headers: { cookie } })
  record(F, 'the exports refuse a range over 3 years', badRange.status === 400, `-> ${badRange.status}`)

  // ── report labels (migration 162): save, read back, reach the export, restore ──
  // The owner's real overrides are read first with the service key and written back
  // exactly - null included - in a finally, so a run never leaves its wording behind.
  const before = await rest<{ hd_report_labels: unknown }>(`profiles?id=eq.${OWNER}&select=hd_report_labels`)
  if (!record(F, 'the labels column exists (migration 162)', before.length === 1 && 'hd_report_labels' in before[0],
    before.length ? 'present' : 'profile row not found')) return
  const original = before[0].hd_report_labels ?? null
  try {
    const g0 = await api('GET', '/api/hd/reports/labels')
    record(F, 'the labels API says saving is available', g0.status === 200 && g0.json.available === true,
      `-> ${g0.status}, available ${String(g0.json.available)}`)
    const CLASS = `${MARK} Vehicle type`
    const CATNAME = `${MARK} Aerial lift`
    const body = { text: { classColumn: CLASS }, categories: added?.id ? { [String(added.id)]: CATNAME } : {} }
    const save = await api('PATCH', '/api/hd/reports/labels', body)
    const savedText = ((save.json.labels as Record<string, any> | undefined)?.text ?? {}) as Record<string, string>
    record(F, 'labels save', save.status === 200 && savedText.classColumn === CLASS,
      `-> ${save.status} ${String(save.json.error ?? '')}`)
    const stored = (await rest<{ hd_report_labels: any }>(`profiles?id=eq.${OWNER}&select=hd_report_labels`))[0]?.hd_report_labels
    record(F, 'the saved labels are in profiles.hd_report_labels',
      stored?.text?.classColumn === CLASS && (!added?.id || stored?.categories?.[String(added.id)] === CATNAME), JSON.stringify(stored))
    const g1 = await api('GET', '/api/hd/reports/labels')
    const g1Text = ((g1.json.labels as Record<string, any> | undefined)?.text ?? {}) as Record<string, string>
    record(F, 'the labels read back after saving', g1.status === 200 && g1Text.classColumn === CLASS && g1Text.jobs === 'Jobs',
      `classColumn ${g1Text.classColumn}, jobs ${g1Text.jobs}`)
    const csvRes = await fetch(`${BASE}/api/hd/reports/audit-schedule?${RANGE}&format=csv`, { headers: { cookie } })
    const csv = (await csvRes.text()).replace(/^\uFEFF/, '')
    const header = csv.split(/\r?\n/)[0]
    record(F, 'the schedule CSV prints the saved column label', csvRes.status === 200 && header.includes(CLASS) && !header.includes('Equipment class'),
      `header: ${header.slice(0, 80)}`)
    record(F, 'the schedule CSV prints the saved category name', !added?.id ? false : csv.includes(CATNAME),
      !added?.id ? 'the smoke category was not created' : csv.includes(CATNAME) ? 'present' : 'missing')
    const pdfRes = await fetch(`${BASE}/api/hd/reports/audit-schedule?${RANGE}&format=pdf`, { headers: { cookie } })
    const pdf = Buffer.from(await pdfRes.arrayBuffer())
    record(F, 'the schedule PDF still renders with saved labels', pdfRes.status === 200 && pdf.subarray(0, 5).toString() === '%PDF-', `-> ${pdfRes.status}`)
    const unknown = await api('PATCH', '/api/hd/reports/labels', { text: { notALabel: 'x' } })
    record(F, 'an unknown label key is refused', unknown.status === 400, `-> ${unknown.status}`)
    const foreignCat = await api('PATCH', '/api/hd/reports/labels', { categories: { '00000000-0000-4000-8000-000000000000': 'x' } })
    record(F, "a category that is not the shop's is refused", foreignCat.status === 400, `-> ${foreignCat.status}`)
    const tooLong = await api('PATCH', '/api/hd/reports/labels', { text: { jobs: 'x'.repeat(61) } })
    record(F, 'an over-long label is refused', tooLong.status === 400, `-> ${tooLong.status}`)
    const reset = await api('PATCH', '/api/hd/reports/labels', { text: {}, categories: {} })
    const afterReset = (await rest<{ hd_report_labels: unknown }>(`profiles?id=eq.${OWNER}&select=hd_report_labels`))[0]?.hd_report_labels
    record(F, 'clearing every label stores null (back to defaults)', reset.status === 200 && afterReset === null, JSON.stringify(afterReset))
  } finally {
    const res = await fetch(`${SUPA}/rest/v1/profiles?id=eq.${OWNER}`, {
      method: 'PATCH', headers: SVC_H, body: JSON.stringify({ hd_report_labels: original }),
    })
    record(F, "the owner's original labels are restored", res.ok, `-> ${res.status}`)
  }

  // ── GATE D: an LD-only subscriber ──
  // A dedicated LD-only TEST account is required: the suite does not sign in as a real
  // customer. Until one is configured this step cannot run, and so it FAILS, saying why.
  const ldId = process.env.SMOKE_LD_ONLY_ID
  if (!ldId) {
    record(F, 'an LD-only subscriber gets no By Equipment data and no HD Financials', false,
      'SMOKE_LD_ONLY_ID is not set - point it at an LD-only TEST account (not a customer)')
  } else {
    const ld = await openSession(ldId)
    const r = await fetch(`${BASE}/api/hd/financials/equipment?${RANGE}`, { headers: { cookie: ld.cookie } })
    const pg = await fetch(`${BASE}/hd/financials`, { headers: { cookie: ld.cookie }, redirect: 'follow' })
    const landed = new URL(pg.url).pathname
    record(F, 'an LD-only subscriber gets no By Equipment data and no HD Financials',
      r.status === 403 && landed !== '/hd/financials', `api -> ${r.status}, /hd/financials -> ${landed}`)
  }
}

// ── Rf: Reefer Standalone, end to end as a REAL reefer_standalone account ──────
//
// A throwaway account is made for the run (auth user + its profile, from the signup
// trigger) and given a reefer_standalone subscriptions row - the row the webhook writes.
// Everything is then driven as that account, through the deployed routes and screens:
//   - the /reefer surface renders with its own nav and none of HD's truck, trailer,
//     inspection, import or Foreman screens; /hd refuses it
//   - the APIs it must not reach answer 403, the ones it must reach answer
//   - labor cards are reefer-only (RF- codes), on the same hd_repair_items table
//   - quote -> work order -> invoice, from a REAL saved HD quote's shape, with every
//     total read back from the database at each step and compared to the cent
// The account, its subscription and every row it made are deleted in cleanup.
// If the subscriptions insert is refused, a live CHECK constraint on tier is still
// in place - that is reported as the failure, in its own words.
async function flowReefer(): Promise<void> {
  const F = 'Rf reefer standalone'
  const email = `smoke-reefer-${Date.now()}@example.com`
  const made = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email, password: `Smk-${Date.now()}-x9!`, email_confirm: true,
      user_metadata: { full_name: `${MARK} reefer tech`, business_name: `${MARK} Reefer Shop` } }),
  })
  const u = await made.json().catch(() => ({})) as { id?: string; msg?: string; message?: string }
  if (!record(F, 'a throwaway reefer account is created', made.ok && !!u.id, made.ok ? '' : `-> ${made.status} ${u.msg ?? u.message ?? ''}`)) return
  const uid = u.id!
  created.reeferUsers.add(uid)

  const prof = (await rest<Record<string, unknown>>(`profiles?id=eq.${uid}&select=id`))[0]
  if (!record(F, 'its profile exists (signup trigger)', !!prof)) return

  const subIns = await fetch(`${SUPA}/rest/v1/subscriptions`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: uid, tier: 'reefer_standalone', status: 'active', is_comped: false,
      vertical: 'heavy_duty', modules: [...REEFER_STANDALONE_MODULES], cancel_at_period_end: false }),
  })
  const subTxt = await subIns.text()
  if (!record(F, 'a reefer_standalone subscriptions row can be written (no tier CHECK refuses it)', subIns.ok,
    subIns.ok ? '' : `-> ${subIns.status} ${subTxt.slice(0, 200)}`)) return

  const ownerCookie = cookie
  try {
    const s = await openSession(uid)
    cookie = s.cookie
    record(F, 'signed in as the reefer account', true, s.email)

    // ── The surface ──
    const dash = await page('/reefer/dashboard')
    record(F, '/reefer/dashboard renders for it', !!dash, dash ? '' : 'bounced or errored')
    const navWant = ['NWI REEFER', 'Reefer Diagnostics', 'Reefer Units', 'Labor Cards', 'Intel Hub', 'Financials', 'Calendar', 'Quotes', 'Work Orders', 'Invoices']
    const navGone = ['DOT Inspections', 'Equipment Inspections', 'Inspection Status', 'Foreman', 'Import Data', 'OEM Resources', 'NWI HD SUITE']
    record(F, 'its nav carries the reefer screens', !!dash && missingControls(dash.text, navWant).length === 0,
      dash ? missingControls(dash.text, navWant).join(', ') : '')
    record(F, 'and none of the HD-only ones', !!dash && navGone.every(x => !dash.text.includes(x)),
      dash ? navGone.filter(x => dash.text.includes(x)).join(', ') : '')
    const hdLinks = dash ? [...dash.html.matchAll(/href="(\/hd\/[^"]*)"/g)].map(m => m[1]) : []
    record(F, 'the reefer dashboard links to /reefer, never /hd', !!dash && hdLinks.length === 0, hdLinks.join(', '))

    const landing = async (path: string, extraCookie = '') => {
      const res = await fetch(`${BASE}${path}`, { headers: { cookie: extraCookie ? `${cookie}; ${extraCookie}` : cookie }, redirect: 'follow' })
      return new URL(res.url).pathname
    }
    for (const p of ['/reefer/dot-inspections', '/reefer/aerial-inspections/new', '/reefer/equipment-inspections', '/reefer/import',
                     '/reefer/fleet-units/categories', '/reefer/resources', '/reefer/reports/audit', '/reefer/foreman']) {
      const to = await landing(p)
      record(F, `${p} is not a reefer screen - sent to the dashboard`, to === '/reefer/dashboard', `-> ${to}`)
    }
    // First hop only: the HD layout sends a non-HD account to /hd/signup, and the middleware
    // sends a signed-in visitor on /hd/signup back to /hd/dashboard - an existing loop for
    // ANY signed-in non-HD account (LD too), reported in the plan, not changed here.
    const hdRes = await fetch(`${BASE}/hd/quotes`, { headers: { cookie }, redirect: 'manual' })
    const hdLoc = hdRes.headers.get('location') ?? ''
    record(F, '/hd refuses it (the HD layout gate sends it to /hd/signup)', hdRes.status >= 300 && hdRes.status < 400 && hdLoc.includes('/hd/signup'),`-> ${hdRes.status} ${hdLoc}`)
    const linkTo = await landing('/hd/quotes', 'nwi_surface=reefer')
    record(F, 'an /hd link followed on the reefer surface comes back to /reefer', linkTo === '/reefer/quotes', `-> ${linkTo}`)
    const dotTo = await landing('/hd/dot-inspections', 'nwi_surface=reefer')
    record(F, 'an /hd link to a non-reefer screen goes to the reefer dashboard', dotTo === '/reefer/dashboard', `-> ${dotTo}`)

    const qw = await page('/reefer/quickwrench')
    record(F, 'Reefer Diagnostics: Reefer, Procedures and Parts tabs only',
      !!qw && qw.text.includes('REEFER DIAGNOSTICS') && qw.text.includes('Reefer Unit') && qw.text.includes('Parts Ref') &&
      !['Truck Engine', 'Trailer Systems', 'Trailer ABS', 'Electrical Systems'].some(t => qw.text.includes(t)),
      qw ? '' : 'did not load')

    const units = await page('/reefer/fleet-units?new=1')
    record(F, 'Reefer Units: setpoint and tractor fields, no category manager, no boom/aerial',
      !!units && ['REEFER UNITS', 'ADD REEFER UNIT', 'Setpoint', 'Truck Make', 'Truck Model', 'Truck Year', 'VIN', 'BM Number', 'Serial Number'].every(x => units.text.includes(x)) &&
      !units.text.includes('Manage categories') && !/Boom|Aerial|Digger Derrick|Genset/.test(units.text),
      units ? missingControls(units.text, ['REEFER UNITS', 'ADD REEFER UNIT', 'Setpoint', 'VIN']).join(', ') : 'did not load')

    const pms = await page('/reefer/pm-schedules')
    record(F, 'PM Schedules: TK and Carrier only, no truck or trailer intervals',
      !!pms && pms.text.includes('Thermo King') && !pms.text.includes('TRUCK & TRAILER PM INTERVALS') && !pms.text.includes('Kingpin'),
      pms ? '' : 'did not load')
    const set = await page('/reefer/settings')
    record(F, 'Settings: no data import', !!set && !set.text.includes('DATA IMPORT'), set ? '' : 'did not load')

    // ── APIs ──
    const refused: [string, string, unknown][] = [
      ['POST', '/api/hd/truck-diagnostic', { truckBrand: 'Cummins', spn: '1', fmi: '1' }],
      ['GET',  '/api/hd/trailer-reference', undefined],
      ['POST', '/api/hd/trailer-abs-diagnostic', { code: '1-1' }],
      ['POST', '/api/hd/quickwrench', { mode: 'electrical', question: 'test' }],
      ['POST', '/api/hd/quickwrench', { mode: 'truck' }],
      ['POST', '/api/hd/dot-inspections', {}],
      ['POST', '/api/hd/aerial-inspections', {}],
      ['POST', '/api/hd/equipment-inspections', {}],
      ['POST', '/api/hd/import', {}],
      ['POST', '/api/hd/equipment-categories', { name: `${MARK} cat` }],
      ['POST', '/api/hd/parts-manager', { manufacturer: 'Cummins', model: 'X15' }],
      ['POST', '/api/reefer/checkout', {}],
    ]
    for (const [m, p, b] of refused) {
      const r = await api(m, p, b)
      const want = p === '/api/reefer/checkout' ? 409 : 403
      record(F, `${m} ${p}${b && typeof b === 'object' && 'mode' in (b as object) ? ` (${(b as { mode: string }).mode})` : ''} is refused`,
        r.status === want, `-> ${r.status} ${String(r.json.error ?? '')}`)
    }
    const ac = await api('GET', '/api/hd/alarm-codes?manufacturer=TK&alarm_code=10')
    record(F, 'GET /api/hd/alarm-codes answers (the verified alarm-code lookup)', ac.status === 200, `-> ${ac.status} ${String(ac.json.error ?? '')}`)
    const pr = await api('GET', '/api/hd/parts-reference')
    record(F, 'GET /api/hd/parts-reference answers', pr.status === 200 && Array.isArray(pr.json.parts) && (pr.json.parts as unknown[]).length > 0,
      `-> ${pr.status}, ${Array.isArray(pr.json.parts) ? (pr.json.parts as unknown[]).length : 0} parts`)

    // ── Labor cards: the same table, reefer only ──
    const truckCard = await api('POST', '/api/hd/labor-cards', { description: `${MARK} rf truck card`, mobile_hours: 1, equipment_type: 'truck' })
    record(F, 'a truck labor card is refused', truckCard.status === 400, `-> ${truckCard.status} ${String(truckCard.json.error ?? '')}`)
    const rfCard = await api('POST', '/api/hd/labor-cards', { description: `${MARK} rf reefer card`, mobile_hours: 1.5, equipment_type: 'reefer' })
    const card = (rfCard.json.card ?? {}) as Record<string, unknown>
    if (card.id) created.libraryItems.add(String(card.id))
    record(F, 'a reefer labor card saves, with an RF- code, in hd_repair_items', rfCard.status === 201 && /^RF-\d{4,}$/.test(String(card.labor_code ?? '')),
      `-> ${rfCard.status} ${String(card.labor_code ?? rfCard.json.error ?? '')}`)
    const stored = card.id ? (await rest<Record<string, unknown>>(`hd_repair_items?id=eq.${card.id}&select=user_id,equipment_type,is_master`))[0] : null
    record(F, 'read back: the shop\'s own reefer row', !!stored && stored.user_id === uid && stored.equipment_type === 'reefer' && stored.is_master === false,
      JSON.stringify(stored))
    const lcp = await page('/reefer/labor-cards')
    record(F, 'the labor cards screen has no equipment-type picker',
      !!lcp && lcp.text.includes(`${MARK} rf reefer card`) && !lcp.text.includes('Equipment type (required') && !lcp.text.includes('All equipment types'),
      lcp ? '' : 'did not load')
    const lib = await api('GET', '/api/hd/repair-items')
    const libItems = (lib.json.items ?? []) as Array<Record<string, unknown>>
    record(F, 'the labor library it picks from is reefer only, NWI catalog included',
      lib.status === 200 && libItems.length > 0 && libItems.every(i => i.equipment_type === 'reefer') && libItems.some(i => i.is_master === true),
      `-> ${lib.status}, ${libItems.length} items`)

    // ── Money: quote -> work order -> invoice, from a real saved quote's shape ──
    const real = (await rest<Record<string, unknown>>(
      `hd_quotes?user_id=eq.${OWNER}&status=eq.approved&tax_breakdown=not.is.null&customer_name=not.like.${MARK}*&select=*&order=created_at.desc&limit=20`))
      .find(q => Array.isArray(q.line_items) && (q.line_items as unknown[]).length > 0 &&
        (q.line_items as Array<Record<string, unknown>>).some(l => l.type === 'labor'))
    if (!record(F, 'a real approved HD quote to copy the money shape of', !!real, real ? String(real.quote_number) : 'none')) return
    const lines = (real!.line_items as Array<Record<string, unknown>>).map((l, i) => ({
      ...l, id: `zz-rf-${i}`, description: `${MARK} rf line ${i}`, part_number: l.type === 'parts' ? `${MARK}-RF-${i}` : '',
    }))
    const pick = (k: string) => real![k] ?? null
    const body: Record<string, unknown> = {
      customer_name: `${MARK} reefer customer`, customer_phone: '+15555550177', status: 'sent',
      unit_manufacturer: 'Thermo King', unit_model: 'Precedent S-600', unit_serial: 'ZZ-RF-TEST',
      truck_make: 'Freightliner', truck_model: 'Cascadia', truck_year: '2021', vin: '1FUJGLDR0ZZRF0001',
      payment_terms: pick('payment_terms'), labor_rate: pick('labor_rate'), labor_hours: pick('labor_hours'),
      parts_markup_percent: pick('parts_markup_percent'), line_items: lines,
      subtotal_labor: pick('subtotal_labor'), subtotal_parts: pick('subtotal_parts'),
      diagnostic_fee: pick('diagnostic_fee'), road_call_fee: pick('road_call_fee'),
      travel_hours: pick('travel_hours'), travel_rate: pick('travel_rate'), travel_amount: pick('travel_amount'),
      mileage_miles: pick('mileage_miles'), mileage_rate: pick('mileage_rate'), mileage_amount: pick('mileage_amount'),
      shop_supplies_percent_applied: pick('shop_supplies_percent_applied'), shop_supplies_cap_applied: pick('shop_supplies_cap_applied'),
      shop_supplies_fee: pick('shop_supplies_fee'),
      // The service call fee (178) is part of the money shape: without it a real quote
      // that bills one copies its total but not the fee inside it (Nov 11, Q-2026-0016).
      ...('service_call_fee' in real! ? { service_call_fee: pick('service_call_fee'), service_call_tax: pick('service_call_tax') } : {}),
      tax_rate: pick('tax_rate'), tax_amount: pick('tax_amount'), tax_breakdown: pick('tax_breakdown'), total: pick('total'),
    }
    const q = await api('POST', '/api/hd/quotes', body)
    await adoptSmokeCustomer(q.json.customer_id)
    const quote = (q.json.quote ?? {}) as Record<string, unknown>
    const quoteId = String(quote.id ?? '')
    if (quoteId) created.hdQuotes.add(quoteId)
    if (!record(F, 'the reefer account saves a quote', q.status === 201 && !!quoteId, `-> ${q.status} ${String(q.json.error ?? '')}`)) return
    const qRow = (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=*`))[0] ?? {}
    const moneyKeys = ['subtotal_labor', 'subtotal_parts', 'diagnostic_fee', 'road_call_fee', 'travel_amount', 'mileage_amount', 'shop_supplies_fee', 'service_call_fee', 'tax_amount', 'total']
    const qDiff = moneyKeys.filter(k => usd(qRow[k]) !== usd(real![k]))
    record(F, 'read back: the quote is the reefer account\'s, every money field to the cent',
      qRow.user_id === uid && qDiff.length === 0 && JSON.stringify(parseBreakdown(qRow.tax_breakdown)) === JSON.stringify(parseBreakdown(real!.tax_breakdown)),
      qDiff.length ? `differs: ${qDiff.map(k => `${k} ${usd(qRow[k])} vs ${usd(real![k])}`).join(', ')}` : `total ${usd(qRow.total)}`)
    record(F, 'the tractor fields are kept beside the unit fields', qRow.truck_make === 'Freightliner' && qRow.vin === '1FUJGLDR0ZZRF0001',
      `${String(qRow.truck_make)} ${String(qRow.vin)}`)
    const money = (n: unknown) => '$' + Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    const qpg = await page(`/reefer/quotes/${quoteId}`)
    record(F, '/reefer/quotes/<id> shows the total', !!qpg && qpg.text.includes(money(qRow.total)), qpg ? money(qRow.total) : 'did not load')

    const token = String(qRow.public_token ?? '')
    const appr = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) })
    record(F, 'the customer approves it', appr.ok, `-> ${appr.status}`)
    const wo = (await rest<Record<string, unknown>>(`hd_work_orders?quote_id=eq.${quoteId}&select=*`))[0]
    if (wo) created.hdWorkOrders.add(String(wo.id))
    if (!record(F, 'the work order exists, on the reefer account', !!wo && wo.user_id === uid)) return
    record(F, 'read back: the work order carries the quote total and tax to the cent',
      usd(wo.total_amount) === usd(qRow.total) && usd(wo.tax_amount) === usd(qRow.tax_amount),
      `${usd(wo.total_amount)} / ${usd(wo.tax_amount)} (quote ${usd(qRow.total)} / ${usd(qRow.tax_amount)})`)
    const wpg = await page(`/reefer/work-orders/${wo.id}`)
    record(F, '/reefer/work-orders/<id> renders, Reefer PM offered, no DOT/aerial/equipment inspection',
      !!wpg && wpg.text.includes('Start Reefer PM Inspection') &&
      !['Start DOT Inspection', 'Start Aerial Inspection', 'Start Equipment Inspection'].some(x => wpg.text.includes(x)),
      wpg ? '' : 'did not load')

    const built = await api('GET', `/api/hd/work-orders/${wo.id}/convert`)
    const payload = (built.json.invoice_payload ?? {}) as Record<string, unknown>
    record(F, 'the converter bills the quote total exactly', built.status === 200 && usd(payload.total) === usd(qRow.total) && usd(payload.tax_amount) === usd(qRow.tax_amount),
      `-> ${built.status} total ${usd(payload.total)} (quote ${usd(qRow.total)}) ${String(built.json.error ?? '')}`)
    const inv = await api('POST', '/api/hd/invoices', payload)
    await adoptSmokeCustomer(inv.json.customer_id)
    const invRow = (inv.json.invoice ?? {}) as Record<string, unknown>
    const invId = String(invRow.id ?? '')
    if (invId) created.hdInvoices.add(invId)
    if (!record(F, 'the invoice is created', (inv.status === 201 || inv.status === 200) && !!invId, `-> ${inv.status} ${String(inv.json.error ?? '')}`)) return
    const st = (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${invId}&select=*`))[0] ?? {}
    record(F, 'read back: the invoice is the reefer account\'s, quote total and tax to the cent, and it adds up',
      st.user_id === uid && usd(st.total) === usd(qRow.total) && usd(st.tax_amount) === usd(qRow.tax_amount) && !invoiceDoesNotAddUp(st),
      `total ${usd(st.total)} tax ${usd(st.tax_amount)}`)
    const ipg = await page(`/reefer/invoices/${invId}`)
    record(F, '/reefer/invoices/<id> shows the total', !!ipg && ipg.text.includes(money(st.total)), ipg ? money(st.total) : 'did not load')
    const fin = await page('/reefer/financials')
    record(F, '/reefer/financials renders for it', !!fin, fin ? '' : 'did not load')
    const eq = await api('GET', '/api/hd/financials/equipment')
    const cats = (eq.json.categories ?? []) as Array<Record<string, unknown>>
    record(F, 'By Equipment lists no boom, aerial, truck or trailer category',
      eq.status === 200 && !cats.some(c => /boom|aerial|digger|truck|trailer|apu|genset/i.test(String(c.name ?? ''))),
      `-> ${eq.status}: ${cats.map(c => String(c.name)).join(', ')}`)
    for (const p of ['/reefer/scheduler', '/reefer/intel', '/reefer/reefer', '/reefer/epa-log', '/reefer/parts', '/reefer/fleet-accounts', '/reefer/invoicing']) {
      const pg = await page(p)
      record(F, `${p} renders for it`, !!pg, pg ? '' : 'bounced or errored')
    }

    // The parts counter and inventory are the SAME screen as HD's, scoped to reefer parts.
    const rp = await page('/reefer/parts')
    record(F, '/reefer/parts is the parts counter, with Counter and Inventory tabs',
      !!rp && ['PARTS COUNTER', 'Counter', 'Inventory', 'Find parts', 'Thermo King', 'Carrier Transicold'].every(x => rp.text.includes(x)),
      rp ? missingControls(rp.text, ['PARTS COUNTER', 'Counter', 'Inventory', 'Find parts']).join(', ') : 'did not load')
    const ri = await page('/reefer/parts?tab=inventory')
    record(F, '/reefer/parts?tab=inventory is the parts inventory',
      !!ri && ri.text.includes('PARTS INVENTORY') && ri.text.includes('Receive stock'), ri ? '' : 'did not load')
    const rc = await api('GET', `/api/parts/counter?scope=all&maker=${encodeURIComponent('Carrier Transicold')}&model=${encodeURIComponent('Supra 660')}`)
    record(F, 'the counter answers a reefer account, held to the reefer scope',
      rc.status === 200 && rc.json.scope === 'reefer' && Number(rc.json.count) > 0, `-> ${rc.status} scope ${rc.json.scope} count ${rc.json.count}`)
    const rs = await api('GET', '/api/parts/stock')
    record(F, 'its inventory reads (empty for a new account)',
      rs.status === 200 && Array.isArray(rs.json.stock) && (rs.json.stock as unknown[]).length === 0, `-> ${rs.status}`)
  } finally {
    cookie = ownerCookie
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Pc - the parts counter and inventory (HD). Read-only: it receives nothing.
// The end-to-end money walk (receive -> work order -> invoice) is
// scripts/walk-parts-stock.ts, which prints every figure.
// ═══════════════════════════════════════════════════════════════════════════
// ── Ip: the import pre-flight check (Nov 23, 2026) ──────────────────────────────────────
// A customer imported 1,740 Fullbay rows on Oct 20 with only the customer column
// recognized, and it "succeeded". The wizard now checks the headings against the importer's
// own table first. The screen is client state, so the check itself is asserted on the real
// function and the real component in scripts/verify-import-preflight.ts; THIS flow proves
// the deployed Fullbay route, now reading that shared table, still imports a good file the
// same way - and that a file with no Make/Model/VIN still imports, blank where it says.
async function flowImportPreflight(): Promise<void> {
  const F = 'Ip import pre-flight'
  const run = Date.now().toString(36).toUpperCase()
  const PFX = `SMOKE-PF-${run}`
  const FLEET = `SMOKE PF ${run}`
  const sweep = async (prefix: string, fleetPrefix: string) => {
    // Work orders, then units, then fleet accounts: the work orders point at both.
    for (const w of await rest<{ id: string }>(`hd_work_orders?select=id&user_id=eq.${OWNER}&work_order_number=like.${encodeURIComponent(prefix)}*`)) await del('hd_work_orders', w.id)
    for (const u of await rest<{ id: string }>(`hd_units?select=id&user_id=eq.${OWNER}&unit_number=like.${encodeURIComponent(prefix)}*`)) await del('hd_units', u.id)
    for (const a of await rest<{ id: string }>(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}&fleet_name=like.${encodeURIComponent(fleetPrefix)}*`)) await del('hd_fleet_accounts', a.id)
  }
  // An earlier crashed run's rows go first, so a trail cannot accumulate.
  await sweep('SMOKE-PF-', 'SMOKE PF ')
  const rowsOf = (csvText: string) => {
    const p = parseCSV(csvText)
    return p.rows.map(r => Object.fromEntries(p.headers.map((h, i) => [h, r[i] ?? ''])))
  }
  try {
    const pg = await page('/hd/import')
    record(F, 'the import page loads', !!pg && /IMPORT DATA/i.test(pg.text), pg ? '' : 'did not load')

    // The same three files as scripts/verify-import-preflight.ts, with this run's markers.
    const head = 'Work Order Number,Customer Name,Unit Number,Service Date,Completed Date,Status,Technician,Service Description,Internal Notes,Total,Labor Total,Parts Total,Tax,Amount Paid,Balance Due'
    const fileA = `${head},Make,Model,VIN,Year,Engine Hours,Unit Type\r\n` +
      `${PFX}-A1,${FLEET} A,${PFX}-UA,10/01/2026,10/02/2026,Completed,Dana,Replaced belt,none,410.50,250.00,140.50,20.00,410.50,0,Thermo King,S-600,${PFX}VIN,2019,12000,Trailer\r\n` +
      `${PFX}-A2,${FLEET} A,${PFX}-UA,10/15/2026,10/15/2026,Invoiced,Dana,Oil and filter,,180.00,100.00,70.00,10.00,0,180.00,Thermo King,S-600,${PFX}VIN,2019,12100,Trailer\r\n`
    const fileB = `Customer\r\n${FLEET} B\r\n`
    const fileC = `${head},Year,Engine Hours,Unit Type\r\n${PFX}-C1,${FLEET} C,${PFX}-UC,11/01/2026,11/01/2026,Completed,Lee,Defrost check,,95.00,95.00,0,0,95.00,0,2021,8000,Trailer\r\n`

    const pa = preflightColumns(parseCSV(fileA).headers, FULLBAY_COLUMNS)
    const pb = preflightColumns(parseCSV(fileB).headers, FULLBAY_COLUMNS)
    const pc = preflightColumns(parseCSV(fileC).headers, FULLBAY_COLUMNS)
    record(F, '(a) every column: the check passes it with nothing missing', !pa.blocked && pa.missing.length === 0, `${pa.recognized.length} recognized`)
    record(F, '(b) Customer only: the check blocks it - work order number, unit number, service date missing',
      pb.blocked && pb.missingRequired.map(f => f.label).join(', ') === 'Work order number, Unit number, Service date', pb.missingRequired.map(f => f.label).join(', '))
    record(F, '(c) no VIN/Make/Model: the check passes it with a warning for exactly those three',
      !pc.blocked && pc.missingOptional.map(f => f.label).join(', ') === 'Make, Model, VIN / serial', pc.missingOptional.map(f => f.label).join(', '))

    // (a) through the deployed route.
    const ia = await api('POST', '/api/hd/import/fullbay', { rows: rowsOf(fileA) })
    record(F, '(a) the deployed route imports both work orders and creates the one unit',
      ia.status === 200 && ia.json.work_orders_imported === 2 && ia.json.units_created === 1 && ia.json.fleet_accounts_created === 1,
      `-> ${ia.status} ${JSON.stringify(ia.json).slice(0, 160)}`)
    const woA = await rest<{ work_order_number: string; unit_id: string | null; fleet_account_id: string | null; status: string; total_amount: number | null; tech_name: string | null; started_at: string | null }>(
      `hd_work_orders?select=work_order_number,unit_id,fleet_account_id,status,total_amount,tech_name,started_at&user_id=eq.${OWNER}&work_order_number=like.${encodeURIComponent(PFX)}-A*&order=work_order_number`)
    const unitA = await rest<{ id: string; manufacturer: string; model: string; serial_number: string | null; fleet_account_id: string | null }>(
      `hd_units?select=id,manufacturer,model,serial_number,fleet_account_id&user_id=eq.${OWNER}&unit_number=eq.${encodeURIComponent(PFX)}-UA`)
    record(F, '(a) both work orders attach to that unit and its fleet',
      woA.length === 2 && unitA.length === 1 && woA.every(w => w.unit_id === unitA[0].id && w.fleet_account_id === unitA[0].fleet_account_id && !!w.fleet_account_id),
      `${woA.length} work orders, ${unitA.length} unit`)
    record(F, '(a) every column landed: number, status, total, technician, date, make, model, VIN',
      woA[0]?.status === 'completed' && woA[1]?.status === 'invoiced' && Number(woA[0]?.total_amount) === 410.5 && woA[0]?.tech_name === 'Dana' &&
      String(woA[0]?.started_at).startsWith('2026-10-01') && unitA[0]?.manufacturer === 'Thermo King' && unitA[0]?.model === 'S-600' && unitA[0]?.serial_number === `${PFX}VIN`,
      JSON.stringify({ wo: woA[0], unit: unitA[0] }).slice(0, 220))

    // (c) through the deployed route: imports, unit details blank exactly as the warning said.
    const ic = await api('POST', '/api/hd/import/fullbay', { rows: rowsOf(fileC) })
    const unitC = await rest<{ id: string; manufacturer: string; model: string; serial_number: string | null }>(
      `hd_units?select=id,manufacturer,model,serial_number&user_id=eq.${OWNER}&unit_number=eq.${encodeURIComponent(PFX)}-UC`)
    const woC = await rest<{ unit_id: string | null }>(`hd_work_orders?select=unit_id&user_id=eq.${OWNER}&work_order_number=eq.${encodeURIComponent(PFX)}-C1`)
    record(F, '(c) the deployed route imports it, attached to its unit',
      ic.status === 200 && ic.json.work_orders_imported === 1 && woC.length === 1 && unitC.length === 1 && woC[0].unit_id === unitC[0].id,
      `-> ${ic.status} ${JSON.stringify(ic.json).slice(0, 120)}`)
    record(F, '(c) and Make, Model and VIN are blank on the unit, as the warning said (route default "Unknown", no serial)',
      unitC[0]?.manufacturer === 'Unknown' && unitC[0]?.model === 'Unknown' && unitC[0]?.serial_number === null, JSON.stringify(unitC[0] ?? null))
  } finally {
    await sweep(PFX, FLEET)
    const left = (await rest(`hd_work_orders?select=id&user_id=eq.${OWNER}&work_order_number=like.${encodeURIComponent(PFX)}*`)).length +
      (await rest(`hd_units?select=id&user_id=eq.${OWNER}&unit_number=like.${encodeURIComponent(PFX)}*`)).length +
      (await rest(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}&fleet_name=like.${encodeURIComponent(FLEET)}*`)).length
    record(F, 'cleanup: every work order, unit and fleet account this flow made is gone', left === 0, `${left} left`)
  }
}

async function flowPartsCounter(): Promise<void> {
  const F = 'Pc parts counter'
  const pg = await page('/hd/parts')
  record(F, '/hd/parts is the counter: maker, unit, part type, search',
    !!pg && ['PARTS COUNTER', 'Thermo King', 'Carrier Transicold', 'Unit model', 'BM number', 'Serial', 'Find parts'].every(x => pg.text.includes(x)),
    pg ? missingControls(pg.text, ['PARTS COUNTER', 'Thermo King', 'Unit model', 'BM number', 'Find parts']).join(', ') : 'did not load')
  record(F, 'the sidebar names it what it is: Parts Counter', !!pg && pg.text.includes('Parts Counter'), pg ? '' : 'did not load')
  const inv = await page('/hd/parts?tab=inventory')
  record(F, '/hd/parts?tab=inventory is the inventory, with Receive stock',
    !!inv && inv.text.includes('PARTS INVENTORY') && inv.text.includes('Receive stock') && inv.text.includes('Add a location'), inv ? '' : 'did not load')
  const old = await page('/hd/parts?tab=lookup')
  record(F, 'the old Parts Lookup is still reachable until it is folded in', !!old && old.text.includes('PARTS LOOKUP'), old ? '' : 'did not load')

  const opts = await api('GET', '/api/parts/counter/options')
  const carrierModels = ((opts.json.models ?? {}) as Record<string, string[]>)['Carrier Transicold'] ?? []
  record(F, 'options: the model list comes from fitment (Supra 660 is offered)', opts.status === 200 && carrierModels.includes('Supra 660'),
    `-> ${opts.status}, ${carrierModels.length} Carrier models`)

  // Brock's chart, verified: a Supra 660 takes 30-60143-01 oil, 30-60049-20 air, 30-01090-05 fuel.
  const q = (s: string) => api('GET', `/api/parts/counter?${s}`)
  const u = await q(`maker=${encodeURIComponent('Carrier Transicold')}&model=${encodeURIComponent('Supra 660')}&part_type=${encodeURIComponent('Filter - oil (engine)')}`)
  const res = (u.json.results ?? []) as Array<Record<string, unknown>>
  // The badge was "verified" (the pre-175 brock-carrier-chart row) until Brock's belt and
  // filter chart loaded the same claim as tier `confirmed` (Nov 16). The check was wrong
  // about the app, not loosened: Brock, Nov 22 - keep "confirmed", fit the check to it.
  record(F, 'Supra 660 + oil filter returns 30-60143-01, confirmed, shown plainly',
    res.some(r => r.part_number === '30-60143-01' && r.display === 'plain' && r.badge === 'confirmed'),
    res.map(r => `${r.part_number} [${r.badge}]`).join(', ') || `-> ${u.status}`)
  record(F, 'and 30-60143-01 is the only oil filter offered (the old 30-01121-00 is not)',
    res.filter(r => r.current !== false).map(r => r.part_number).join() === '30-60143-01'
      && (res.find(r => r.part_number === '30-60143-01')?.was as string[] | undefined)?.includes('30-01121-00') === true,
    res.map(r => `${r.part_number}${r.current === false ? ' (old)' : ''} was ${(r.was as string[] | undefined)?.join(',') ?? ''}`).join('; '))
  record(F, 'a Carrier unit never returns a Thermo King part', res.length > 0 && res.every(r => /carrier/i.test(String(r.manufacturer))))
  record(F, 'the answer carries no price and no source',
    u.status === 200 && !/last_cost|sell_price|unit_cost|vendor|"source"/.test(JSON.stringify(u.json)))
  const o = await q('q=30-01121-00')
  const oRes = (o.json.results ?? []) as Array<Record<string, unknown>>
  const first = oRes[0]
  record(F, 'the superseded number 30-01121-00 answers with 30-60143-01, was 30-01121-00',
    first?.part_number === '30-60143-01' && first?.current === true && (first?.was as string[] | undefined)?.includes('30-01121-00') === true,
    `${first?.part_number} was ${(first?.was as string[] | undefined)?.join(',')}`)
  const oOld = oRes.find(r => r.part_number === '30-01121-00')
  record(F, '30-01121-00 is findable by number but not offered as current',
    !!oOld && oOld.current === false && ((oOld.replaced_by ?? []) as Array<Record<string, unknown>>).some(x => x.to === '30-60143-01')
      && Number(o.json.count) === oRes.filter(r => r.current === true && r.suppressed !== true).length,
    oOld ? `current=${oOld.current}, replaced by ${((oOld.replaced_by ?? []) as Array<Record<string, unknown>>).map(x => x.to).join(', ')}` : 'not returned')
  const s660all = await q(`maker=${encodeURIComponent('Carrier Transicold')}&model=${encodeURIComponent('Supra 660')}`)
  const s660cur = ((s660all.json.results ?? []) as Array<Record<string, unknown>>).filter(r => r.current !== false)
  record(F, 'a Supra 660 search never offers 30-01121-00 as a current answer',
    s660cur.length > 0 && !s660cur.some(r => r.part_number === '30-01121-00'), `${s660cur.length} current answers`)

  // ── Brock's chart narrowing (Part 4, Nov 22, 2026) ──────────────────────────
  const tk = encodeURIComponent('Thermo King')
  // The belt's job on the unit is the chart's own column, loaded by migration 191 into
  // part_fitment.role. Until 191 is applied these cannot pass, and they say why.
  const roles = (r: { json: Record<string, unknown> }) => r.json.roles_recorded === true
  const sbr = await q(`maker=${tk}&model=SB-200&q=${encodeURIComponent('drive belt')}`)
  const sbCur = ((sbr.json.results ?? []) as Array<Record<string, unknown>>).filter(r => r.current !== false && r.suppressed !== true)
  record(F, 'an SB-200 drive belt returns 78-0629 and only that',
    sbr.status === 200 && sbCur.map(r => r.part_number).join() === '78-0629',
    !roles(sbr) ? 'migration 191 is not applied: the chart\'s "Drive belt" is not in part_fitment.role' : sbCur.map(r => String(r.part_number)).join(', ') || `-> ${sbr.status}`)
  const gen = (model: string, cfg: string | null) =>
    q(`maker=${tk}&model=${encodeURIComponent(model)}&q=${encodeURIComponent('generator belt')}${cfg ? `&configuration=${encodeURIComponent(cfg)}` : ''}`)
  const g1 = await gen('Precedent C-600', 'with smart power')
  const g1Cur = ((g1.json.results ?? []) as Array<Record<string, unknown>>).filter(r => r.current !== false && r.suppressed !== true).map(r => String(r.part_number))
  record(F, 'a Precedent C-600 generator belt with smart power returns 78-1858 and not 78-1859',
    g1.status === 200 && g1Cur.join() === '78-1858',
    !roles(g1) ? 'migration 191 is not applied: the chart\'s "Generator belt" is not in part_fitment.role' : g1Cur.join(', ') || `-> ${g1.status}`)
  const g2 = await gen('Precedent C-600', null)
  const g2Cur = ((g2.json.results ?? []) as Array<Record<string, unknown>>).filter(r => r.current !== false && r.suppressed !== true).map(r => String(r.part_number)).sort()
  const g2Choice = ((g2.json.configuration_choices ?? []) as Array<Record<string, unknown>>)
    .map(c => ((c.options ?? []) as Array<Record<string, unknown>>).map(o => `${o.configuration}=${(o.part_numbers as string[]).join('+')}`).join(' / '))
  record(F, 'with no configuration given, both come back and the counter asks which',
    g2Cur.join() === '78-1858,78-1859' && g2Choice.includes('with alternator=78-1859 / with smart power=78-1858'),
    `${g2Cur.join(', ')}; asks: ${g2Choice.join(' | ') || 'nothing'}`)
  const g3 = await gen('C-600', 'with smart power')
  const g3Cur = ((g3.json.results ?? []) as Array<Record<string, unknown>>).filter(r => r.current !== false && r.suppressed !== true).map(r => String(r.part_number))
  record(F, 'bare "C-600" is the same unit as "Precedent C-600"', g3.status === 200 && g3Cur.join() === g1Cur.join() && g1Cur.length > 0,
    `${g3Cur.join(', ')} vs ${g1Cur.join(', ')}`)

  // No truck-only part in a trailer unit's results. The Ultra is a trailer unit; an
  // unconfirmed row puts 30-00302-00 (charted truck-only) on it, so this can fail.
  const truckOnlyOnUltra = await rest<{ part_id: string }>(
    `part_fitment?select=part_id,parts!inner(part_number)&unit_model=eq.Ultra&parts.part_number=eq.30-00302-00`)
  const ul = await q(`maker=${encodeURIComponent('Carrier Transicold')}&model=Ultra`)
  const ulRes = ((ul.json.results ?? []) as Array<Record<string, unknown>>).filter(r => r.suppressed !== true)
  const ids = ulRes.map(r => String(r.id))
  const mounts = ids.length ? await rest<{ part_id: string; mount_type: string | null }>(
    `part_fitment?select=part_id,mount_type&mount_type=not.is.null&part_id=in.(${ids.join(',')})`) : []
  const byPart = new Map<string, Set<string>>()
  for (const m of mounts) byPart.set(m.part_id, (byPart.get(m.part_id) ?? new Set()).add(String(m.mount_type)))
  const truckOnly = ulRes.filter(r => { const s = byPart.get(String(r.id)); return !!s && s.size > 0 && !s.has('trailer') })
  record(F, 'no truck-only part appears in a trailer unit\'s results (Ultra)',
    ul.status === 200 && ulRes.length > 0 && truckOnlyOnUltra.length > 0 && truckOnly.length === 0
      && (ul.json.narrowed as Record<string, unknown> | null)?.unit_mount === 'trailer',
    truckOnly.length ? `truck-only: ${truckOnly.map(r => r.part_number).join(', ')}`
      : `${ulRes.length} parts, none truck-only; unit mount ${(ul.json.narrowed as Record<string, unknown> | null)?.unit_mount}; ${truckOnlyOnUltra.length} truck-only row(s) on the Ultra in the data`)
  const n = await q('q=306014301')
  record(F, 'a number typed without dashes finds the part',
    ((n.json.results ?? []) as Array<Record<string, unknown>>).some(r => r.part_number === '30-60143-01'))
  // Brock's rule: a leading 37- is the vendor's, not the number. 37-11-9959 IS 11-9959.
  for (const typed of ['37-11-9959', '37119959', '119959']) {
    const v = await q(`q=${encodeURIComponent(typed)}`)
    const vr = (v.json.results ?? []) as Array<Record<string, unknown>>
    record(F, `the counter finds 11-9959 when ${typed} is typed`, vr.some(r => r.part_number === '11-9959'),
      vr.map(r => String(r.part_number)).join(', ') || `-> ${v.status}`)
  }
  const v37 = await api('GET', '/api/parts/search?q=37-11-9959')
  record(F, 'the parts search finds 11-9959 when 37-11-9959 is typed',
    ((v37.json.results ?? []) as Array<Record<string, unknown>>).some(r => r.part_number === '11-9959'), `-> ${v37.status}`)
  const syn =await q(`maker=${encodeURIComponent('Carrier Transicold')}&model=${encodeURIComponent('Supra 660')}&q=${encodeURIComponent('lube filter')}`)
  const synRes = (syn.json.results ?? []) as Array<Record<string, unknown>>
  record(F, '"lube filter" means the oil filter', synRes.length > 0 && synRes.every(r => String(r.part_type).startsWith('Filter - oil')),
    synRes.map(r => String(r.part_number)).join(', '))
  const unv = await q('q=78-1341')
  const unvHit = ((unv.json.results ?? []) as Array<Record<string, unknown>>)[0]
  record(F, 'an unverified vendor-listing part says one source, verify by serial',
    !!unvHit && unvHit.display === 'one_source' && /verify by serial/.test(String(unvHit.advice)),
    unvHit ? `${unvHit.part_number} [${unvHit.badge}] ${unvHit.advice}` : `-> ${unv.status}`)
  const st = await api('GET', '/api/parts/stock')
  record(F, 'the inventory route reads this shop\'s stock and locations',
    st.status === 200 && Array.isArray(st.json.stock) && Array.isArray(st.json.locations), `-> ${st.status}`)
  // NWI has no parts-store partnerships: no store or vendor name beside a price, anywhere.
  const STORES = /auto ?zone|o.?reilly|\bnapa\b|advance auto|rock ?auto|carquest|mincarone|epicor/i
  const ldParts = await page('/parts')
  record(F, 'LD /parts names no store, retailer or vendor', !!ldParts && !STORES.test(ldParts.html),
    ldParts ? (ldParts.html.match(STORES)?.[0] ?? '') : 'did not load')
  const srch = await api('GET', '/api/parts/search?q=78-1341')
  record(F, 'the parts search response carries no source and no store name beside its cost',
    srch.status === 200 && Number(srch.json.count) > 0 && !STORES.test(JSON.stringify(srch.json)) && !/"source"/.test(JSON.stringify(srch.json)),
    `-> ${srch.status}`)
  const bad = await api('POST', '/api/parts/stock', { action: 'receive', part_id: '00000000-0000-0000-0000-000000000000', quantity: 1 })
  record(F, 'receiving a part that is not in the catalog is refused', bad.status === 422, `-> ${bad.status}`)
}

// ── Dn: the shop sets its next invoice, quote and work order number (Nov 24, 2026) ──
//
// Settings > Document numbers. Three counters, each per account, FORWARD ONLY: a value at
// or below the highest number already issued is refused and names that document. This
// flow only ever sends values the server must REFUSE, and checks the counters did not
// move - it never raises a real counter, because forward-only means it could not put one
// back.
async function flowDocNumbers(): Promise<void> {
  const F = 'Dn document numbers'
  const counters = async () => JSON.stringify(
    (await rest<Record<string, unknown>>(`hd_document_counters?user_id=eq.${OWNER}&select=doc_type,last_number&order=doc_type`)))
  const before = await counters()

  const got = await api('GET', '/api/hd/settings/document-numbers')
  const nums = (got.json.numbers ?? []) as Array<{ kind: string; next: number; next_formatted: string; highest_issued: string | null }>
  if (!record(F, 'the route reads this account\'s next invoice, quote and work order number',
    got.status === 200 && ['hd_invoice', 'hd_quote', 'hd_work_order'].every(k => nums.some(n => n.kind === k && n.next >= 1)),
    `-> ${got.status} ${nums.map(n => `${n.kind}=${n.next_formatted}`).join(', ')} ${String(got.json.error ?? '')}`)) return

  const pg = await page('/hd/settings')
  const pad = (n: number) => String(n).padStart(4, '0')
  record(F, 'Settings shows three fields, each starting at its current next number, zero-padded',
    !!pg && pg.text.includes('DOCUMENT NUMBERS') && ['Next invoice number', 'Next quote number', 'Next work order number'].every(x => pg.text.includes(x))
      && nums.every(n => pg.html.includes(`id="docnum-${n.kind}"`) && new RegExp(`id="docnum-${n.kind}"[^>]*value="${pad(n.next)}"|value="${pad(n.next)}"[^>]*id="docnum-${n.kind}"`).test(pg.html)),
    pg ? nums.map(n => `${n.kind} ${pad(n.next)} ${pg.html.includes(`id="docnum-${n.kind}"`) ? 'field' : 'NO FIELD'}`).join(', ') : 'did not load')

  for (const n of nums) {
    const m = /-(\d+)$/.exec(n.highest_issued ?? '')
    if (!m) {
      record(F, `${n.kind}: a number at the highest already issued is refused, naming it`, false, 'the account has no issued number of this type to test against')
      continue
    }
    const hi = Number(m[1])
    const r = await api('POST', '/api/hd/settings/document-numbers', { kind: n.kind, next: hi })
    const want = `You have already issued ${n.highest_issued}. The next number must be ${hi + 1} or higher.`
    record(F, `${n.kind}: ${hi} (= ${n.highest_issued}, already issued) is refused, naming it`,
      r.status === 422 && r.json.error === want, `-> ${r.status} ${String(r.json.error ?? '')}`)
    if (hi > 1) {
      const lower = await api('POST', '/api/hd/settings/document-numbers', { kind: n.kind, next: 1 })
      record(F, `${n.kind}: 1 (below it) is refused too`, lower.status === 422 && lower.json.error === want, `-> ${lower.status} ${String(lower.json.error ?? '')}`)
    }
    // A number the counter has already handed out (a deleted document's), above every
    // existing one: still behind the counter, so still refused.
    if (n.next - 1 > hi) {
      const behind = await api('POST', '/api/hd/settings/document-numbers', { kind: n.kind, next: n.next - 1 })
      record(F, `${n.kind}: ${n.next - 1} (behind the counter) is refused`, behind.status === 422 && /only move forward/.test(String(behind.json.error)),
        `-> ${behind.status} ${String(behind.json.error ?? '')}`)
    }
  }
  for (const bad of [0, 10000, 'abc', 12.5]) {
    const r = await api('POST', '/api/hd/settings/document-numbers', { kind: 'hd_invoice', next: bad })
    record(F, `${JSON.stringify(bad)} is refused as not 1 to 9999`, r.status === 422 && r.json.error === 'Enter a whole number from 1 to 9999.',
      `-> ${r.status} ${String(r.json.error ?? '')}`)
  }
  const odd = await api('POST', '/api/hd/settings/document-numbers', { kind: 'invoices', next: 5000 })
  record(F, 'an unknown document type is refused', odd.status === 400, `-> ${odd.status}`)
  const after = await counters()
  record(F, 'no refused value moved any counter', after === before, after === before ? 'unchanged' : `${before} -> ${after}`)
}

// ── Ul: the work order says WHY a unit did not link (Nov 24, 2026) ──────────────
//
// A customer approves a quote at the public link; its serial matches a unit whose model
// disagrees, so the work order has no unit (the 3f64cca1 rule, unchanged). The SHOP's
// work order page now says why. The customer's approval page never does.
async function flowUnitLinkReason(): Promise<void> {
  const F = 'Ul unit link reason'
  const NOTE = 'No unit linked: a unit with this serial exists but its model does not match. Pick the unit or add a new one.'
  const SERIAL = `ZZSERIALUL${Date.now().toString(36).toUpperCase()}`
  const unit = await fetch(`${SUPA}/rest/v1/hd_units`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: OWNER, unit_number: `${MARK}-UL`, manufacturer: 'Thermo King', model: 'S-600', serial_number: SERIAL, status: 'active' }),
  })
  const unitId = unit.ok ? String(((await unit.json()) as Record<string, unknown>[])[0]?.id ?? '') : ''
  if (unitId) created.fleetUnits.add(unitId)
  if (!record(F, 'a unit (S-600) with a known serial is arranged', !!unitId, `-> ${unit.status}`)) return

  const line = { id: 'zz-ul1', type: 'labor', amount: 100, quantity: 0, unit_cost: 0, amount_max: 100, book_hours: 0,
    description: `${MARK} unit link reason`, part_number: '', mobile_hours: 1, book_hours_max: 0, recharge_added: false,
    mobile_hours_max: 1, requires_refrigeration: false }
  const q = await api('POST', '/api/hd/quotes', {
    customer_name: `${MARK} unit link reason`, customer_phone: '+15555550189', status: 'sent', payment_terms: 'net30',
    unit_manufacturer: 'Thermo King', unit_model: 'C-600M', unit_serial: SERIAL,
    line_items: [line], labor_rate: 100, subtotal_labor: 100, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 100,
  })
  const quoteId = String(((q.json.quote ?? {}) as Record<string, unknown>).id ?? '')
  if (quoteId) created.hdQuotes.add(quoteId)
  await adoptSmokeCustomer(q.json.customer_id)
  const token = String((await rest<Record<string, unknown>>(`hd_quotes?id=eq.${quoteId}&select=public_token`))[0]?.public_token ?? '')
  if (!record(F, 'a sent quote with that serial and a DIFFERENT model (C-600M) has a public link', q.status === 201 && !!token,
    `-> ${q.status} ${String(q.json.error ?? '')}`)) return

  const pubBefore = await fetch(`${BASE}/hd/quote/${token}`, { redirect: 'follow' })
  const pubBeforeHtml = pubBefore.ok ? await pubBefore.text() : ''
  const appr = await fetch(`${BASE}/api/hd/quotes/public/${token}/respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) })
  const apprText = await appr.text()
  const wo = (await rest<{ id: string; unit_id: string | null }>(`hd_work_orders?quote_id=eq.${quoteId}&select=id,unit_id`))[0]
  if (wo) created.hdWorkOrders.add(wo.id)
  if (!record(F, 'the customer approves at the public link: the work order exists with NO unit',
    appr.ok && !!wo && wo.unit_id === null, `-> ${appr.status}, unit ${wo?.unit_id}`)) return

  const woPage = await page(`/hd/work-orders/${wo!.id}`)
  record(F, 'the shop\'s work order page says why, word for word', !!woPage && woPage.text.includes(NOTE),
    woPage ? (woPage.text.includes('is not linked to a fleet unit record') ? 'only the generic note' : 'no note') : 'did not load')
  record(F, 'and the generic "not linked" note is not printed beside it',
    !!woPage && !woPage.text.includes('is not linked to a fleet unit record'), woPage ? '' : 'did not load')

  const pubAfter = await fetch(`${BASE}/hd/quote/${token}`, { redirect: 'follow' })
  const pubAfterHtml = pubAfter.ok ? await pubAfter.text() : ''
  const leaks = (s: string) => /model does not match|No unit linked|already exists but its model/i.test(s)
  record(F, 'the customer\'s public page never says it, before or after approving',
    pubBefore.ok && pubAfter.ok && !leaks(pubBeforeHtml) && !leaks(pubAfterHtml),
    `before ${pubBefore.status}${leaks(pubBeforeHtml) ? ' LEAKS' : ''}, after ${pubAfter.status}${leaks(pubAfterHtml) ? ' LEAKS' : ''}`)
  record(F, 'nor does the approval answer the customer\'s browser receives', !leaks(apprText) && !/unit_notice/.test(apprText),
    leaks(apprText) || /unit_notice/.test(apprText) ? apprText.slice(0, 160) : 'clean')

  // A control: once the shop links the unit, the reason is gone.
  await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${wo!.id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify({ unit_id: unitId }) })
  const linked = await page(`/hd/work-orders/${wo!.id}`)
  record(F, 'once the unit is linked the note is gone', !!linked && !linked.text.includes(NOTE), linked ? '' : 'did not load')
}

// ── Ns: no negative availability prints (Nov 24, 2026) ──────────────────────────
//
// Display only: no inventory row is written. The counter, inventory and part screens
// render client-side from the stock JSON through lib/parts/stock-display, so this runs
// the SAME function the counter renders with over the live answer for every part whose
// stock is negative on this account, plus a fixed case so the check can fail whether
// or not any negative row exists today.
async function flowNegativeStock(): Promise<void> {
  const F = 'Ns negative stock'
  const fixed = counterStockLines({ on_hand: -1, allocated: 0, available: -1, locations: [{ location_name: 'Shop', bin: null, on_hand: -1 }] })
  record(F, 'a -1 part prints 0 available, and its count as wrong - not as stock',
    fixed.availability === '0 available' && fixed.onHandWrong && fixed.onHand === 'Count wrong'
      && fixed.locations.join() === 'Shop: count wrong (recorded -1)' && wrongCountLabel(-1) === 'Count is wrong (recorded -1) - correct it in Inventory',
    JSON.stringify(fixed))
  const alloc = counterStockLines({ on_hand: 1, allocated: 3, available: -2, locations: [{ location_name: 'Truck 4', bin: 'A1', on_hand: 1 }] })
  record(F, 'more on jobs than on the shelf prints 0 available, and the real on-hand',
    alloc.availability === '3 on open jobs - 0 available' && !alloc.onHandWrong && alloc.onHand === '1' && alloc.locations.join() === 'Truck 4 - bin A1: 1',
    JSON.stringify(alloc))
  record(F, 'availability never prints below 0', shownAvailable(-6) === 0 && shownAvailable(0) === 0 && shownAvailable(4) === 4)

  const neg = await rest<{ part_id: string }>(`inventory_position?user_id=eq.${OWNER}&available=lt.0&select=part_id`)
  const ids = [...new Set(neg.map(r => r.part_id))].slice(0, 6)
  const parts = ids.length ? await rest<{ id: string; part_number: string }>(`parts?id=in.(${ids.join(',')})&select=id,part_number`) : []
  const bad: string[] = []
  let seen = 0
  for (const p of parts) {
    const c = await api('GET', `/api/parts/counter?q=${encodeURIComponent(p.part_number)}`)
    const hit = ((c.json.results ?? []) as Array<Record<string, unknown>>).find(r => r.id === p.id)
    if (!hit?.stock) { bad.push(`${p.part_number}: not returned (-> ${c.status})`); continue }
    seen++
    const s = counterStockLines(hit.stock as Parameters<typeof counterStockLines>[0])
    const text = [s.onHand, s.availability, ...s.locations].join(' | ')
    // A minus sign may appear only inside the "recorded -N" flag, never as a quantity.
    if ([s.onHand, s.availability, ...s.locations].some(l => /-\d/.test(l.replace(/recorded -\d+/g, '')))) bad.push(`${p.part_number}: ${text}`)
  }
  record(F, `live: the counter prints no negative availability for this account's negative parts (${parts.length} checked)`,
    bad.length === 0 && seen === parts.length,
    parts.length === 0 ? 'no negative stock on this account today - the fixed cases above still ran' : bad.join('; ') || `${seen} part(s), all 0 available with the count flagged`)
}

async function main(): Promise<void> {
  console.log('='.repeat(96))
  console.log(`SMOKE  ${BASE}`)
  console.log('='.repeat(96))

  const session = await openSession(OWNER)
  cookie = session.cookie
  accessToken = session.accessToken
  console.log(`  session: ${session.email}`)

  const guard = await page('/financials')
  if (!guard) {
    console.log('\n  FATAL: /financials did not load with a session. Nothing else can be trusted.')
    rows.push({ flow: 'session', step: 'authenticated page loads', ok: false, detail: '/financials bounced or errored' })
    return
  }
  record('session', 'authenticated page loads', true, '/financials')
  await loadShop()

  try {
    const woA = await flowA()
    const woB = await flowB()

    // C..I run on the single-job work order: it has the money that makes the totals
    // checks meaningful. B is driven for its own controls and rollup.
    if (woA) {
      const invId = await flowC(woA)
      if (invId) {
        await flowD(invId)
        await flowE(invId)
        await flowF(invId)
        await flowG(invId)
        await flowI(invId)
      } else {
        for (const f of ['D in progress', 'E finalize', 'F reopen', 'G customer copy', 'I mark paid']) {
          record(f, 'blocked', false, 'the conversion in flow C failed, so this flow could not run')
        }
      }
    } else {
      for (const f of ['C convert', 'D in progress', 'E finalize', 'F reopen', 'G customer copy', 'I mark paid']) {
        record(f, 'blocked', false, 'flow A could not create a work order')
      }
    }
    void woB

    await flowH()
    await flowHD()
    await flowJ()
    await flowK()
    await flowN()
    await flowO()
    await flowP()
    await flowQ()
    await flowR()
    await flowS()
    await flowT()
    await flowUnitSerialModel()
    await flowIntelAutoAdd()
    await flowFleetManager()
    await flowU()
    await flowV()
    await flowLaborCards()
    await flowX()
    await flowW()
    await flowTerms()
    await flowDiscount()
    await flowQw()
    await flowSd()
    await flowUr()
    await flowLp()
    await flowQc()
    await flowCf()
    await flowNm()
    flowMj()
    await flowLm()
    await flowOd()
    await flowHw()
    await flowIe()
    await flowRi()
    await flowRd()
    await flowHq()
    await flowPe()
    await flowY()
    await flowZ()
    await flowReefer()
    await flowPartsCounter()
    await flowNegativeStock()
    await flowDocNumbers()
    await flowUnitLinkReason()
    await flowImportPreflight()
    await flowPc()
    await flowLj()
    await flowHt()
    await flowPa()
  } finally {
    await cleanup()
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Pa - payments (Dec 28, migration 203)
// ═══════════════════════════════════════════════════════════════════════════
//
// A payment on an open work order carries to its invoice at convert and is NOT
// duplicated; a reversal zeroes the balance back out; an invoice with no payments
// renders its total exactly as before, with no Payments section. Driven by
// scripts/verify-payments.ts against this same BASE, each of its checks a row here; it
// builds its fixtures from real rows and deletes every one in its own finally.
async function flowPa(): Promise<void> {
  const F = 'Pa payments'
  const { spawnSync } = await import('child_process')
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify-payments.ts'], {
    env: { ...process.env, PAGECHECK_BASE: BASE, BEFORE_BASE: '' }, encoding: 'utf8', timeout: 15 * 60_000,
  })
  const lines = String(r.stdout ?? '').split(/\r?\n/).filter(l => /^  (pass|FAIL)  Pa payments  /.test(l))
  if (!lines.length) { record(F, 'the payments check ran', false, (String(r.stderr ?? '') || String(r.error ?? 'no output')).slice(0, 300)); return }
  for (const l of lines) {
    const ok = l.startsWith('  pass')
    const body = l.replace(/^  (pass|FAIL)  Pa payments  /, '')
    const [step, ...rest] = body.split('  -- ')
    record(F, step, ok, ok ? '' : rest.join('  -- '))
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Pc - Brief F Phase C: procedures, draft work orders, customer opens, paste import
// ═══════════════════════════════════════════════════════════════════════════
//
// C1 PROCEDURES (197). A line comment and a write-up typed on a SMOKE quote are stored,
//    carried onto the invoice, and NEVER reach the customer while the invoice's "print
//    procedures" toggle is off: the pay page's raw HTML (its serialized props included)
//    and the PDF must not contain either marker. Toggled on through the route the shop's
//    checkbox calls, both appear. The customer's quote never carries them. A work order's
//    line comment and job write-up save and reach its convert payload.
// C2 DRAFTS. A draft saves with a customer and no number, is not in the work order list,
//    shows in the DRAFTS group, reopens with what was typed, and becomes a numbered work
//    order - the SAME row - when saved for real. A saved one can no longer be edited or
//    discarded as a draft.
// C3 OPENS (199). The customer pages count an open only from the browser beacon; the
//    server render alone counts nothing. Count goes up per open, the first-open time is
//    kept, and the shop view says so.
// C4 PASTE. Customers and units pasted, reviewed by the same parser, saved; a second
//    paste of the same rows saves nothing and says why.
// Every row it makes carries SMOKE and is deleted in cleanup().
async function flowPc(): Promise<void> {
  const F = 'Pc phase C'
  const stamp = Date.now().toString(36)
  const LINE_MARK = `SMOKEPROCLINE${stamp}`, WP_MARK = `SMOKEPROCWP${stamp}`
  const tok = () => Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
  const patch = (table: string, id: string, body: Record<string, unknown>) =>
    fetch(`${SUPA}/rest/v1/${table}?id=eq.${id}`, { method: 'PATCH', headers: SVC_H, body: JSON.stringify(body) })
  const raw = async (path: string, auth: boolean) => {
    const res = await fetch(`${BASE}${path}`, { headers: auth ? { cookie } : {}, redirect: 'follow' })
    return { ok: res.ok, status: res.status, html: res.ok ? await res.text() : '' }
  }

  // ── C1: quote -> invoice, the toggle ──
  const ownerProfile = (await rest<Record<string, unknown>>(`profiles?id=eq.${OWNER}&select=*`))[0] ?? {}
  const { body: qb } = hwQuoteBody(ownerProfile, `${MARK} Pc procedures`)
  for (const k of ['unit_manufacturer', 'unit_model', 'unit_serial', 'unit_number', 'truck_make', 'truck_model', 'truck_year', 'vin', 'unit_hours', 'vehicle_odometer']) delete qb[k]
  qb.line_items = (qb.line_items as Array<Record<string, unknown>>).map(l => ({ ...l, detail: `${LINE_MARK} torque in sequence` }))
  qb.work_performed = `${WP_MARK} replaced and tested`
  const madeQ = await api('POST', '/api/hd/quotes', qb)
  await adoptSmokeCustomer(madeQ.json.customer_id)
  const qId = String((madeQ.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (qId) created.hdQuotes.add(qId)
  const q = qId ? (await rest<Record<string, unknown>>(`hd_quotes?id=eq.${qId}&select=*`))[0] : undefined
  const qLines = (Array.isArray(q?.line_items) ? q!.line_items : []) as Array<Record<string, unknown>>
  if (record(F, 'C1 a quote saves each line comment and the write-up', madeQ.status === 201 && qLines.length > 0 &&
    qLines.every(l => String(l.detail ?? '').includes(LINE_MARK)) && String(q?.work_performed ?? '').includes(WP_MARK),
    `-> ${madeQ.status} ${String(madeQ.json.error ?? '')}; ${qLines.filter(l => l.detail).length}/${qLines.length} lines with a comment, write-up ${q?.work_performed ? 'stored' : 'missing'}`)) {
    const qTok = tok()
    await patch('hd_quotes', qId, { public_token: qTok, status: 'sent' })
    const shopQ = await page(`/hd/quotes/${qId}`)
    record(F, 'C1 the shop quote shows its procedures (shop only)', !!shopQ && shopQ.html.includes('data-testid="hd-quote-procedures"') && shopQ.html.includes(WP_MARK),
      shopQ ? 'not rendered' : 'did not load')
    const custQ = await raw(`/hd/quote/${qTok}`, false)
    record(F, 'C1 the customer quote carries neither marker anywhere in its HTML', custQ.ok && !custQ.html.includes(LINE_MARK) && !custQ.html.includes(WP_MARK),
      custQ.ok ? `line ${custQ.html.includes(LINE_MARK)}, write-up ${custQ.html.includes(WP_MARK)}` : `-> ${custQ.status}`)

    // C3 on the same quote: the render counted nothing; the beacon counts.
    const afterRender = (await rest(`hd_quotes?id=eq.${qId}&select=customer_view_count,customer_viewed_at`))[0] ?? {}
    record(F, 'C3 loading the customer quote server-side counts no open', !Number(afterRender.customer_view_count) && !afterRender.customer_viewed_at,
      `count ${afterRender.customer_view_count}, first ${afterRender.customer_viewed_at ?? 'null'}`)
    const b1 = await fetch(`${BASE}/api/hd/quotes/public/${qTok}/view`, { method: 'POST' })
    const v1 = (await rest(`hd_quotes?id=eq.${qId}&select=customer_view_count,customer_viewed_at`))[0] ?? {}
    await sleep(1100)
    const b2 = await fetch(`${BASE}/api/hd/quotes/public/${qTok}/view`, { method: 'POST' })
    const v2 = (await rest(`hd_quotes?id=eq.${qId}&select=customer_view_count,customer_viewed_at`))[0] ?? {}
    record(F, 'C3 each beacon counts one open and the FIRST open time is kept', b1.ok && b2.ok && Number(v1.customer_view_count) === 1 &&
      Number(v2.customer_view_count) === 2 && !!v1.customer_viewed_at && v2.customer_viewed_at === v1.customer_viewed_at,
      `-> ${b1.status}/${b2.status}; count ${v1.customer_view_count} then ${v2.customer_view_count}; first ${v1.customer_viewed_at} then ${v2.customer_viewed_at}`)
    const bad = await fetch(`${BASE}/api/hd/quotes/public/${'0'.repeat(64)}/view`, { method: 'POST' })
    const badJ = await bad.json().catch(() => ({})) as Record<string, unknown>
    record(F, 'C3 a token that matches nothing counts nothing', bad.ok && badJ.ok === false, `-> ${bad.status} ${JSON.stringify(badJ)}`)
    const shopQ2 = await page(`/hd/quotes/${qId}`)
    const viewedQ = visibleText(shopQ2?.html.match(/data-testid="hd-quote-viewed"[^>]*>[^<]*</)?.[0] ?? '')
    record(F, 'C3 the shop quote says "Opened by the customer 2 times"', viewedQ.includes('Opened by the customer 2 times'), viewedQ || 'no hd-quote-viewed line')

    // The invoice, through the product's own body.
    const madeI = await api('POST', '/api/hd/invoices', invoiceBodyFromQuote(q!))
    await adoptSmokeCustomer(madeI.json.customer_id)
    const iId = String((madeI.json.invoice as Record<string, unknown> | undefined)?.id ?? '')
    if (iId) created.hdInvoices.add(iId)
    const inv = iId ? (await rest<Record<string, unknown>>(`hd_invoices?id=eq.${iId}&select=*`))[0] : undefined
    const iLines = (Array.isArray(inv?.line_items) ? inv!.line_items : []) as Array<Record<string, unknown>>
    if (record(F, 'C1 the invoice carries the comments and the write-up, print_procedures OFF', (madeI.status === 201 || madeI.status === 200) &&
      iLines.some(l => String(l.detail ?? '').includes(LINE_MARK)) && JSON.stringify(inv?.job_work_performed ?? null).includes(WP_MARK) && inv?.print_procedures === false,
      `-> ${madeI.status} ${String(madeI.json.error ?? '')}; print_procedures ${inv?.print_procedures}`)) {
      const iTok = tok()
      await patch('hd_invoices', iId, { public_token: iTok })
      const check = async (want: boolean) => {
        for (const [name, path, auth] of [['pay page', `/hd/invoices/pay/${iTok}`, false], ['PDF', `/api/hd/invoices/${iId}/pdf`, true]] as const) {
          const r = await raw(path, auth)
          const has = { line: r.html.includes(LINE_MARK), wp: r.html.includes(WP_MARK) }
          record(F, want ? `C1 toggle ON: the ${name} prints both` : `C1 toggle OFF: neither marker is anywhere in the ${name} (payload included)`,
            r.ok && (want ? has.line && has.wp : !has.line && !has.wp), r.ok ? `line ${has.line}, write-up ${has.wp}` : `-> ${r.status}`)
        }
      }
      await check(false)
      const shopI = await page(`/hd/invoices/${iId}`)
      record(F, 'C1 the shop invoice renders the print-procedures toggle', !!shopI && shopI.html.includes('data-testid="print-procedures-toggle"'), shopI ? 'not rendered' : 'did not load')
      const on = await api('PUT', `/api/hd/invoices/${iId}`, { print_procedures: true })
      const stored = (await rest(`hd_invoices?id=eq.${iId}&select=print_procedures,total`))[0] ?? {}
      if (record(F, 'C1 the toggle saves and the total does not move', on.status === 200 && stored.print_procedures === true && usd(stored.total) === usd(inv!.total),
        `-> ${on.status} ${String(on.json.error ?? '')}; ${stored.print_procedures}, total ${usd(inv!.total)} -> ${usd(stored.total)}`)) await check(true)
    }
  }

  // ── C1: the work order's comment and job write-up reach its convert payload ──
  const wc = await api('POST', '/api/hd/work-orders', { scheduled_date: new Date().toISOString().slice(0, 10), customer_name: `${MARK} Pc work order` })
  const woId = String((wc.json.work_order as Record<string, unknown> | undefined)?.id ?? '')
  if (woId) created.hdWorkOrders.add(woId)
  if (record(F, 'C1 an HD work order is created', wc.status === 201 && !!woId, `-> ${wc.status} ${String(wc.json.error ?? '')}`)) {
    const rate = hdLaborRateFrom(ownerProfile) ?? 0
    const put = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, {
      jobs: [{ job_number: 1, description: `${MARK} Pc job`, work_performed: `${WP_MARK} wo` }],
      line_items: [{ type: 'labor', description: `${MARK} Pc labor`, quantity: 1, unit_price: rate, job_number: 1, detail: `${LINE_MARK} wo` }],
    })
    const back = await api('GET', `/api/hd/work-orders/${woId}/line-items`)
    const bl = (Array.isArray(back.json.line_items) ? back.json.line_items : []) as Array<Record<string, unknown>>
    record(F, 'C1 the work order line comment and job write-up save', put.status === 200 && back.json.has_197 === true &&
      bl.some(l => String(l.detail ?? '').includes(LINE_MARK)) && JSON.stringify(back.json.jobs ?? []).includes(WP_MARK),
      `-> ${put.status} ${String(put.json.error ?? '')}; has_197 ${back.json.has_197}`)
    const built = await api('GET', `/api/hd/work-orders/${woId}/convert`)
    const payload = JSON.stringify(built.json.invoice_payload ?? {})
    record(F, 'C1 and both reach the invoice it would convert to', built.status === 200 && payload.includes(`${LINE_MARK} wo`) && payload.includes(`${WP_MARK} wo`),
      `-> ${built.status} ${String(built.json.error ?? '')}`)
  }

  // ── C2: drafts ──
  const DRAFT_TEXT = `${MARK} Pc draft ${stamp}`
  const d1 = await api('POST', '/api/hd/work-orders/drafts', { customer_name: `${MARK} Pc draft`, job_description: DRAFT_TEXT })
  const dId = String((d1.json.draft as Record<string, unknown> | undefined)?.id ?? '')
  if (dId) created.hdWorkOrders.add(dId)
  const d1Row = dId ? (await rest(`hd_work_orders?id=eq.${dId}&select=status,work_order_number`))[0] ?? {} : {}
  const noName = await api('POST', '/api/hd/work-orders/drafts', { job_description: 'no customer' })
  record(F, 'C2 no customer, no draft', noName.status === 400, `-> ${noName.status}`)
  if (record(F, 'C2 a draft saves with a customer: status draft, NO number', d1.status === 201 && d1Row.status === 'draft' && d1Row.work_order_number == null,
    `-> ${d1.status} ${String(d1.json.error ?? '')}; ${d1Row.status}, number ${d1Row.work_order_number ?? 'null'}`)) {
    const EDITED = `${DRAFT_TEXT} edited`
    const up = await api('PUT', `/api/hd/work-orders/drafts/${dId}`, { customer_name: `${MARK} Pc draft`, job_description: EDITED })
    record(F, 'C2 the draft autosave (PUT) stores the change', up.status === 200 &&
      (await rest(`hd_work_orders?id=eq.${dId}&select=service_requests`))[0]?.service_requests === EDITED, `-> ${up.status}`)
    const list = await api('GET', '/api/hd/work-orders?limit=200')
    const listed = (Array.isArray(list.json.work_orders) ? list.json.work_orders : []) as Array<{ id: string }>
    record(F, 'C2 the draft is NOT in the work order list', list.status === 200 && !listed.some(w => w.id === dId), `-> ${list.status}`)
    const lp = await page('/hd/work-orders')
    record(F, 'C2 the work orders page shows it in DRAFTS, with no number', !!lp && lp.html.includes('data-testid="hd-wo-drafts"') && lp.html.includes(`?draft=${dId}`),
      lp ? 'no draft row for it' : 'did not load')
    const rp = await page(`/hd/work-orders?draft=${dId}`)
    record(F, 'C2 reopening the draft restores what was typed', !!rp && rp.html.includes(EDITED) && rp.html.includes('data-testid="hd-wo-draft-badge"'),
      rp ? `text ${rp.html.includes(EDITED)}, badge ${rp.html.includes('data-testid="hd-wo-draft-badge"')}` : 'did not load')
    const dp = await raw(`/hd/work-orders/${dId}`, true)
    record(F, 'C2 the numbered detail page sends a draft back to its form', dp.ok && dp.html.includes(EDITED), `-> ${dp.status}`)
    const saved = await api('POST', '/api/hd/work-orders', {
      draft_id: dId, customer_name: `${MARK} Pc draft`, job_description: EDITED, scheduled_date: new Date().toISOString().slice(0, 10),
    })
    const sw = saved.json.work_order as Record<string, unknown> | undefined
    const sRow = (await rest(`hd_work_orders?id=eq.${dId}&select=status,work_order_number`))[0] ?? {}
    if (sw?.id && sw.id !== dId) created.hdWorkOrders.add(String(sw.id))
    record(F, 'C2 saving the draft numbers the SAME row and it leaves draft', saved.status === 201 && sw?.id === dId && sRow.status !== 'draft' && !!sRow.work_order_number,
      `-> ${saved.status} ${String(saved.json.error ?? '')}; id ${sw?.id === dId ? 'same' : 'DIFFERENT'}, ${sRow.status} ${sRow.work_order_number ?? 'no number'}`)
    const again = await api('PUT', `/api/hd/work-orders/drafts/${dId}`, { customer_name: 'x' })
    const gone = await api('DELETE', `/api/hd/work-orders/drafts/${dId}`)
    const still = await rest(`hd_work_orders?id=eq.${dId}&select=id`)
    record(F, 'C2 a saved work order is no longer editable or discardable as a draft', again.status === 409 && gone.status !== 200 && still.length === 1,
      `PUT -> ${again.status}, DELETE -> ${gone.status}, row ${still.length ? 'kept' : 'DELETED'}`)
  }
  const d2 = await api('POST', '/api/hd/work-orders/drafts', { customer_name: `${MARK} Pc discard` })
  const d2Id = String((d2.json.draft as Record<string, unknown> | undefined)?.id ?? '')
  if (d2Id) created.hdWorkOrders.add(d2Id)
  const disc = d2Id ? await api('DELETE', `/api/hd/work-orders/drafts/${d2Id}`) : { status: 0, json: {} }
  record(F, 'C2 Discard removes a draft', disc.status === 200 && (await rest(`hd_work_orders?id=eq.${d2Id}&select=id`)).length === 0, `-> ${d2.status}/${disc.status}`)
  const now = Date.now(), old = new Date(now - 15 * 864e5).toISOString(), fresh = new Date(now - 864e5).toISOString()
  const shown = visibleDrafts([
    { id: 'empty-old', created_at: old }, { id: 'empty-fresh', created_at: fresh },
    { id: 'typed-old', created_at: old, service_requests: 'reefer not cooling' },
  ], now).map(r => r.id)
  record(F, 'C2 clutter rule: an EMPTY draft older than 14 days is hidden; typed or recent ones show',
    JSON.stringify(shown) === JSON.stringify(['empty-fresh', 'typed-old']), JSON.stringify(shown))

  // ── C3: the LD work order ──
  const lw = await api('POST', '/api/work-orders', { job_description: `${MARK} Pc opens`, pricing_mode: 'single' })
  const lwId = (lw.json.work_order as { id?: string } | undefined)?.id
  if (lwId) created.workOrders.add(lwId)
  if (record(F, 'C3 an LD work order is created', lw.status === 201 && !!lwId, `-> ${lw.status} ${JSON.stringify(lw.json).slice(0, 100)}`)) {
    const wTok = `zzpc${crypto.randomUUID().replace(/-/g, '')}`
    await patch('work_orders', lwId!, { public_token: wTok })
    const rendered = await raw(`/work-order/${wTok}`, false)
    await fetch(`${BASE}/api/work-orders/public/${wTok}`)
    const r0 = (await rest(`work_orders?id=eq.${lwId}&select=customer_view_count,customer_viewed_at`))[0] ?? {}
    record(F, 'C3 the LD customer page and its GET count nothing on their own', rendered.ok && !Number(r0.customer_view_count) && !r0.customer_viewed_at,
      `page -> ${rendered.status}; count ${r0.customer_view_count}, first ${r0.customer_viewed_at ?? 'null'}`)
    record(F, 'C3 the LD customer page carries the beacon', rendered.html.includes(`/api/work-orders/public/${wTok}/view`), 'beacon url not in the page')
    const b = await fetch(`${BASE}/api/work-orders/public/${wTok}/view`, { method: 'POST' })
    const r1 = (await rest(`work_orders?id=eq.${lwId}&select=customer_view_count,customer_viewed_at`))[0] ?? {}
    record(F, 'C3 the LD beacon counts the open and stamps the first', b.ok && Number(r1.customer_view_count) === 1 && !!r1.customer_viewed_at,
      `-> ${b.status}; count ${r1.customer_view_count}`)
    const sp = await page(`/work-orders/${lwId}`)
    const line = visibleText(sp?.html.match(/data-testid="wo-viewed"[^>]*>[^<]*</)?.[0] ?? '')
    record(F, 'C3 the shop work order says "Opened by the customer 1 time"', line.includes('Opened by the customer 1 time'), line || (sp ? 'no wo-viewed line' : 'did not load'))
  }

  // ── C4: paste ──
  const custPaste = `Customer\tContact\tPhone\tEmail\n${MARK} Pc Paste Freight ${stamp}\tDana\t555-0100\tdispatch@example.com\n${MARK} Pc Paste Haul ${stamp}\t\t\tnot-an-email\n\tNo name\t\t`
  const parsedC = parsePaste(custPaste, 'customers')
  record(F, 'C4 the review: heading row found, 1 ready, 2 refused with reasons',
    parsedC.headerFound && parsedC.rows.length === 3 && parsedC.rows[0].problems.length === 0 &&
    parsedC.rows[1].problems.includes('email is not an email address') && parsedC.rows[2].problems.includes('no customer name'),
    JSON.stringify(parsedC.rows.map(r => r.problems)))
  const pc1 = await api('POST', '/api/hd/import/paste', { kind: 'customers', text: custPaste })
  const pcRows = await rest(`hd_fleet_accounts?user_id=eq.${OWNER}&fleet_name=like.*Pc%20Paste*${stamp}&select=fleet_name,contact_phone,contact_email`)
  record(F, 'C4 customers save: only the ready row, with its contact details', pc1.status === 200 && Number(pc1.json.imported) === 1 &&
    pcRows.length === 1 && pcRows[0].contact_email === 'dispatch@example.com' && pcRows[0].contact_phone === '555-0100',
    `-> ${pc1.status} ${String(pc1.json.error ?? '')}; imported ${pc1.json.imported}, stored ${pcRows.length}`)
  const pc2 = await api('POST', '/api/hd/import/paste', { kind: 'customers', text: custPaste })
  record(F, 'C4 the same paste again saves nothing and says the customer is on file', pc2.status === 409 &&
    JSON.stringify(pc2.json.skipped ?? []).includes('already a customer'), `-> ${pc2.status} ${String(pc2.json.error ?? '')}`)
  const unitPaste = `ZZPC1${stamp}\tThermo King\tS-600\t2019\tZZSERIALPC1${stamp}\t12,345\t${MARK} Pc Paste Freight ${stamp}\nZZPC2${stamp}\tCarrier\tX4 7500\t19\t\t\t${MARK} Pc Paste Freight ${stamp}`
  const parsedU = parsePaste(unitPaste, 'units')
  record(F, 'C4 units with no heading row use the stated order; a 2-digit year is refused',
    !parsedU.headerFound && parsedU.rows[0].values.serial_number === `ZZSERIALPC1${stamp}` && parsedU.rows[1].problems.includes('year is not a 4-digit year'),
    JSON.stringify(parsedU.rows.map(r => r.problems)))
  const pu = await api('POST', '/api/hd/import/paste', { kind: 'units', text: unitPaste })
  const pUnits = await rest<Record<string, unknown>>(`hd_units?user_id=eq.${OWNER}&serial_number=eq.ZZSERIALPC1${stamp}&select=id,unit_number,total_hours,fleet_account_id`)
  for (const u of pUnits) created.fleetUnits.add(String(u.id))
  record(F, 'C4 units save through the CSV importer: hours read, linked to the pasted customer', pu.status === 200 && Number(pu.json.imported) === 1 &&
    pUnits.length === 1 && Number(pUnits[0].total_hours) === 12345 && !!pUnits[0].fleet_account_id,
    `-> ${pu.status} ${String(pu.json.error ?? '')}; ${pUnits.length} stored, hours ${pUnits[0]?.total_hours}`)
  const pu2 = await api('POST', '/api/hd/import/paste', { kind: 'units', text: unitPaste })
  record(F, 'C4 the same units again: nothing saved, "already on file"', pu2.status === 409 && JSON.stringify(pu2.json.skipped ?? []).includes('already on file'),
    `-> ${pu2.status} ${String(pu2.json.error ?? '')}`)
  const ip = await page('/hd/import/paste')
  record(F, 'C4 the paste screen renders: Customers, Units, the box and Review', !!ip && ['paste-kind-customers', 'paste-kind-units', 'paste-text', 'paste-review'].every(t => ip.html.includes(`data-testid="${t}"`)),
    ip ? 'a control is missing' : 'did not load')
}

function table(): void {
  const wFlow = Math.max(6, ...rows.map(r => r.flow.length))
  const wStep = Math.max(6, ...rows.map(r => r.step.length))
  console.log('\n' + '='.repeat(96))
  console.log('SMOKE RESULTS')
  console.log('='.repeat(96))
  console.log('  ' + 'FLOW'.padEnd(wFlow + 2) + 'STEP'.padEnd(wStep + 2) + 'RESULT  WHAT WAS MISSING')
  console.log('  ' + '-'.repeat(wFlow + wStep + 30))
  for (const r of rows) {
    console.log('  ' + r.flow.padEnd(wFlow + 2) + r.step.padEnd(wStep + 2) +
      (r.ok ? 'pass' : 'FAIL').padEnd(8) + r.detail)
  }
  const failed = rows.filter(r => !r.ok)
  console.log('  ' + '-'.repeat(wFlow + wStep + 30))
  console.log(`  ${rows.length - failed.length} passed, ${failed.length} failed`)
  if (failed.length) {
    console.log('')
    console.log('  BROKEN:')
    for (const f of failed) console.log(`    ${f.flow} / ${f.step}${f.detail ? ' -- ' + f.detail : ''}`)
  }
  console.log('='.repeat(96))
}

main()
  .catch(e => {
    rows.push({ flow: 'suite', step: 'ran to completion', ok: false, detail: e instanceof Error ? e.message : String(e) })
    console.error('\nSUITE ERROR:', e)
  })
  .finally(() => {
    table()
    process.exit(rows.some(r => !r.ok) ? 1 : 0)
  })

// ═══════════════════════════════════════════════════════════════════════════
// FLOW Lj - C5: LD typed job, AI hours overridden and recorded, exemption from the customer
// ═══════════════════════════════════════════════════════════════════════════
//
// Brief F C5, Dec 14, 2026. Through the real routes as the shop:
//   * a customer is made tax exempt on PARTS in Intel Hub (PUT /api/customers/[id]), and
//     the read QuickWrench's Quote tab seeds from returns it as the customer's;
//   * a TYPED job (category 'typed', no job card) saves with the AI's hours range from
//     the real guide parser (1.0-2.0 -> 1.5) overridden to 2.2: the line bills 2.2 and
//     keeps its ESTIMATED range; the quote stores the exemption and taxes no parts;
//   * the override is detected and, for the demo/smoke account 4a8c046f, NOT recorded -
//     the response says why; migration 200's CHECK refuses a row for it even written
//     directly with the service key (FAILS if the table is missing: 200 not applied);
//   * an exemption with no certificate is refused.
// The typed-job box and the exemption box live on client-side tabs the suite cannot
// render without a browser; that is said here, not hidden. The route is what they send to.

// ─── Ht: HD typed jobs (lib/hd/typed-job) ──────────────────────────────────────
// A job typed in plain words becomes a quote line: answered LIVE by the reefer route
// under its own system prompt (and a trailer job by the truck route with the trailer
// addendum), turned into a line by the page's own builder, saved as an HD quote with the
// shop's hours over the AI's. The override is detected and - for 4a8c046f - NOT recorded.
// Migration 201's unit columns must exist.
// Dec 19, 2026: ?tab=truck and ?tab=trailer render those tabs on first paint, so the truck
// and trailer boxes ARE asserted now (they shipped untested before); every typed job must
// come back with an answer, never a 504 (the reefer route was capped at 60s); the trailer
// box sits ABOVE the reference library; and a trailer job's safety block reaches the work
// order's banner through the snapshot the quote form saves.
async function flowHt(): Promise<void> {
  const F = 'Ht HD typed job'
  const DEMO = '4a8c046f-7db3-42bb-8422-fd47efb7678c'

  // 1. The screen: the typed-job box on the reefer tab, and the Symptom/Question box still there.
  const qw = await page('/hd/quickwrench')
  record(F, 'HD QuickWrench renders the reefer typed-job box beside the Symptom / Question box',
    !!qw && qw.html.includes('data-testid="hd-typed-job-reefer"') && qw.html.includes('id="hd-typed-job-input-reefer"')
      && qw.text.includes('Type the job being performed') && qw.text.includes('Symptom / Question'),
    qw ? (qw.html.includes('hd-typed-job-reefer') ? 'rendered' : 'no typed-job box') : 'did not load')

  // 1b. The truck and trailer tabs, opened the way a link opens them.
  const qwTruck = await page('/hd/quickwrench?tab=truck')
  record(F, 'the truck tab renders its typed-job box (?tab=truck)',
    !!qwTruck && qwTruck.html.includes('data-testid="hd-typed-job-truck"') && qwTruck.html.includes('id="hd-typed-job-input-truck"')
      && qwTruck.html.includes('data-testid="hd-typed-job-add-truck"'),
    qwTruck ? (qwTruck.html.includes('hd-typed-job-truck') ? 'rendered' : 'no truck typed-job box') : 'did not load')
  const qwTrailer = await page('/hd/quickwrench?tab=trailer')
  const boxAt = qwTrailer ? qwTrailer.html.indexOf('data-testid="hd-typed-job-trailer"') : -1
  const libAt = qwTrailer ? qwTrailer.html.indexOf('Loading trailer reference') : -1
  record(F, 'the trailer tab renders its typed-job box (?tab=trailer)',
    boxAt >= 0 && !!qwTrailer && qwTrailer.html.includes('id="hd-typed-job-input-trailer"') && qwTrailer.html.includes('aria-label="Trailer make"'),
    qwTrailer ? (boxAt >= 0 ? 'rendered' : 'no trailer typed-job box') : 'did not load')
  record(F, 'on the trailer tab the typed-job box sits ABOVE the reference library',
    boxAt >= 0 && libAt >= 0 && boxAt < libAt, `box at ${boxAt}, library at ${libAt}`)

  // 2. A reefer typed job, answered live through the reefer route.
  const job = 'Replace condenser fan motor'
  const rr = await api('POST', '/api/hd/quickwrench', { mode: 'reefer', job, manufacturer: 'Thermo King', model: 'Precedent S-600', unitType: 'trailer' })
  const answer = typeof rr.json.analysis === 'string' ? rr.json.analysis : ''
  record(F, 'the reefer route returns an answer to a typed job, not a timeout', rr.status !== 504 && rr.status !== 502 && answer.trim().length > 0,
    `-> ${rr.status}${rr.status === 504 ? ' (function timeout)' : ''}`)
  if (!record(F, 'the reefer route answers a typed job', rr.status === 200 && answer.trim().length > 0 && rr.json.equipment === 'reefer',
    `-> ${rr.status} ${String(rr.json.error ?? '')} ${answer.length} chars`)) return
  const est = parseDiagnosisLabor(answer).mobile
  if (!record(F, 'its answer states hours as a range the line can start from', !!est && est.high >= est.low && est.suggested > 0,
    est ? estimateLabel(est) : `no labelled labor line in: ${answer.slice(-200).replace(/\s+/g, ' ')}`)) return
  record(F, 'its answer has the usual sections (COMMON FIX, SAFETY WARNINGS)', parseAnalysis(answer).some(s => s.key === 'COMMON FIX') && /SAFETY WARNINGS/.test(answer))
  record(F, 'its answer carries no dollar figure', !/\$\s?\d/.test(answer), (answer.match(/\$\s?\d[\d,.]*/g) ?? []).join(' '))

  // 3. A trailer typed job, through the truck route with the trailer addendum.
  let trailerAnswer = ''
  try {
    const tr = await fetch(`${BASE}/api/hd/truck-diagnostic`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ job: 'Replace spring brake chamber, axle 2 curb side', equipment: 'trailer', trailerMake: 'Utility', trailerModel: '3000R' }),
    })
    const tText = await tr.text()
    record(F, 'the truck route answers a trailer typed job (no engine, no code needed)', tr.ok && tText.trim().length > 0 && tr.status !== 504, `-> ${tr.status} ${tText.slice(0, 120)}`)
    if (tr.ok) trailerAnswer = tText
    const blocks = safetyBlocksFor(tText)
    record(F, 'the trailer answer renders a safety block that says to cage the spring brake',
      blocks.length > 0 && /cag(e|ing)/i.test(blocks.map(b => b.text).join(' ')),
      `${blocks.length} block(s); ${/cag(e|ing)/i.test(tText) ? 'caging is in the answer' : 'caging is NOT in the answer'}`)
  } catch (e) {
    record(F, 'the truck route answers a trailer typed job', false, e instanceof Error ? e.message : String(e))
  }

  // 3b. A TRUCK typed job - the truck tab's own path, never exercised before Dec 19.
  try {
    const tk = await fetch(`${BASE}/api/hd/truck-diagnostic`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ job: 'Replace air dryer cartridge', equipment: 'truck', vehicleYear: '2020', vehicleMake: 'Freightliner', vehicleModel: 'Cascadia', truckBrand: 'Detroit', engineModel: 'DD15' }),
    })
    const kText = await tk.text()
    record(F, 'the truck route answers a truck typed job with an answer, not a timeout',
      tk.ok && tk.status !== 504 && kText.trim().length > 0 && parseAnalysis(kText).some(s => s.key === 'COMMON FIX'),
      `-> ${tk.status} ${kText.length} chars${tk.status === 504 ? ' (function timeout)' : ''}`)
  } catch (e) {
    record(F, 'the truck route answers a truck typed job', false, e instanceof Error ? e.message : String(e))
  }

  // 4. The line the page builds, the shop's hours over the AI's, saved as an HD quote.
  const billed = r2(est!.suggested + 0.5)
  const line = typedJobLine({ id: crypto.randomUUID(), job: `${MARK} ${job}`, equipment: 'reefer', answer, hours: billed })
  const body = {
    customer_name: `${MARK} typed job`, unit_manufacturer: 'Thermo King', unit_model: 'Precedent S-600', unit_serial: `${MARK}-HT`,
    unit_number: 'HT-1', complaint: `${MARK} - typed job`, status: 'draft', line_items: [line],
    labor_rate: 100, subtotal_labor: r2(billed * 100), subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: r2(billed * 100),
  }
  const q = await api('POST', '/api/hd/quotes', body)
  await adoptSmokeCustomer(q.json.customer_id)
  const qid = String((q.json.quote as Record<string, unknown> | undefined)?.id ?? '')
  if (qid) created.hdQuotes.add(qid)
  if (!record(F, 'an HD quote with the typed line saves', q.status === 201 && !!qid, `-> ${q.status} ${String(q.json.error ?? '')}`)) return
  const stored = ((await rest<Record<string, unknown>>(`hd_quotes?id=eq.${qid}&select=line_items`))[0]?.line_items ?? []) as Array<Record<string, unknown>>
  const sl = stored[0] ?? {}
  const sle = sl.labor_estimate as Record<string, unknown> | undefined
  record(F, 'the stored line bills the shop\'s hours and keeps the AI range, the machine and the procedure',
    Number(sl.mobile_hours) === billed && Number(sle?.suggested) === est!.suggested && sl.equipment_type === 'reefer' && typeof sl.detail === 'string' && sl.detail.length > 0,
    `billed ${sl.mobile_hours}, AI ${sle?.suggested}, ${sl.equipment_type}, detail ${typeof sl.detail === 'string' ? sl.detail.length : 0} chars`)

  // 5. The override: detected, never recorded for the smoke/test account.
  const check = (la: unknown, when: string) => {
    const a = la as Record<string, unknown> | null | undefined
    if (OWNER === DEMO) {
      record(F, `${when}: the override is detected and NOT recorded for 4a8c046f, saying why`,
        !!a && Number(a.overrides) === 1 && Number(a.recorded) === 0 && a.skipped === 'excluded account', JSON.stringify(a ?? null))
    } else {
      record(F, `${when}: the override is recorded once`, !!a && Number(a.overrides) >= 1, JSON.stringify(a ?? null))
    }
  }
  check(q.json.labor_adjustments, 'on create')
  const put = await api('PUT', `/api/hd/quotes/${qid}`, body)
  record(F, 'the quote saves again', put.status === 200, `-> ${put.status} ${String(put.json.error ?? '')}`)
  check(put.json.labor_adjustments, 'on edit')
  try {
    const rows = await rest<{ id: string }>(`labor_adjustments?select=id&document_id=eq.${qid}`)
    for (const r of rows) created.laborAdjustments.add(r.id)
    if (OWNER === DEMO) record(F, 'no labor_adjustments row exists for the smoke quote', rows.length === 0, `${rows.length} row(s)`)
    else record(F, 'exactly one labor_adjustments row for the line, across two saves', rows.length === 1, `${rows.length} row(s)`)
  } catch (e) {
    record(F, 'labor_adjustments can be read', false, e instanceof Error ? e.message : String(e))
  }

  // 5b. A trailer job's safety reaches the WORK ORDER (Dec 19, 2026): the quote form saves
  // the answer as a snapshot on the new quote (lib/hd/typed-job typedJobSnapshot), the
  // conversion carries it, and the banner renders its safety block.
  if (!trailerAnswer) {
    record(F, "a trailer job's safety block reaches the work order banner", false, 'no trailer answer to carry (step 3 failed)')
  } else {
    const tLine = typedJobLine({ id: crypto.randomUUID(), job: `${MARK} Replace spring brake chamber`, equipment: 'trailer', answer: trailerAnswer, hours: 1 })
    const tq = await api('POST', '/api/hd/quotes', {
      customer_name: `${MARK} typed trailer`, unit_manufacturer: 'Utility', unit_model: '3000R', unit_number: 'HT-2',
      complaint: `${MARK} - trailer typed job`, status: 'draft', line_items: [tLine],
      labor_rate: 100, subtotal_labor: 100, subtotal_parts: 0, tax_rate: 0, tax_amount: 0, total: 100,
    })
    await adoptSmokeCustomer(tq.json.customer_id)
    const tqId = String((tq.json.quote as Record<string, unknown> | undefined)?.id ?? '')
    if (tqId) created.hdQuotes.add(tqId)
    const snap = typedJobSnapshot({ line_id: tLine.id, job: tLine.description, equipment: 'trailer', answer: trailerAnswer, manufacturer: 'Utility', model: '3000R' })
    const sv = tqId ? await api('POST', '/api/hd/diagnostic-snapshots', { quote_id: tqId, tool: snap.tool, analysis: snap.analysis, manufacturer: snap.manufacturer, model: snap.model, symptom: snap.symptom }) : null
    record(F, 'the trailer job is saved onto its quote as a snapshot (tool truck, "Trailer job")',
      !!sv && (sv.status === 200 || sv.status === 201) && snap.tool === 'truck' && snap.symptom.startsWith('Trailer job:'),
      sv ? `-> ${sv.status} ${String(sv.json.error ?? '')}` : `quote not saved -> ${tq.status}`)
    if (tqId) await api('POST', `/api/hd/quotes/${tqId}/work-order`, { record_verbal_approval: true, note: `${MARK} trailer banner` })
    const tw = tqId ? await rest<{ id: string }>(`hd_work_orders?quote_id=eq.${tqId}&select=id`) : []
    for (const w of tw) created.hdWorkOrders.add(w.id)
    const wp = tw[0] ? await page(`/hd/work-orders/${tw[0].id}`) : null
    const banner = wp ? (wp.html.split('data-testid="wo-safety-banner"')[1] ?? '').slice(0, 6000) : ''
    record(F, 'the work order made from it shows the cage-the-spring-brake block in its safety banner',
      !!wp && banner.length > 0 && /cag(e|ing)/i.test(banner),
      !tw[0] ? 'the quote did not convert' : !wp ? 'work order page did not load' : banner ? (/cag(e|ing)/i.test(banner) ? 'banner carries it' : 'banner without caging') : 'no safety banner')
  }

  // 6. Migration 201: the unit columns exist.
  const cols = await fetch(`${SUPA}/rest/v1/labor_adjustments?select=equipment_type,unit_number,serial_number,unit_id,unit_manufacturer,unit_model&limit=1`, { headers: SVC_H })
  const cj = await cols.json().catch(() => ({})) as unknown
  record(F, 'labor_adjustments has the unit columns (migration 201)', cols.ok && Array.isArray(cj),
    cols.ok ? 'present' : `migration 201 not applied: ${String((cj as Record<string, unknown>)?.message ?? cols.status)}`)
}


async function flowLj(): Promise<void> {
  const F = 'Lj LD typed job'
  const DEMO = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
  const p = (await rest(`profiles?select=*&id=eq.${OWNER}`))[0] ?? {}
  const d = documentDefaultsFrom(p as Record<string, unknown>)
  const stamp = String(Date.now()).slice(-7)
  const cert = `${MARK}-CERT-${stamp}`

  // 1. The customer, exempt on parts, set once in Intel Hub.
  const c = await api('POST', '/api/customers', { first_name: `${MARK}Exempt${stamp}`, last_name: 'Fleet', phone: `556${stamp}` })
  const custId = (c.json.customer as { id?: string } | undefined)?.id
  if (!record(F, 'a customer saves', (c.status === 201 || c.status === 200) && !!custId, `-> ${c.status}`)) return
  created.customers.add(custId!)
  const put = await api('PUT', `/api/customers/${custId}`, { tax_exempt_parts: true, tax_exempt_labor: false, tax_exempt_certificate: cert })
  record(F, 'Intel Hub stores the exemption on the customer', put.status === 200, `-> ${put.status} ${String(put.json.error ?? '')}`)
  const got = await api('GET', `/api/customers/${custId}`)
  const fromCustomer = customerExemption(got.json.customer as Record<string, unknown>)
  if (!record(F, 'the read the Quote tab seeds from returns it, from the customer',
    !!fromCustomer && fromCustomer.parts && !fromCustomer.labor && fromCustomer.certificate === cert && fromCustomer.from === 'customer',
    JSON.stringify(fromCustomer))) return
  const exemption = exemptionFromDraft(draftFromExemption(fromCustomer))

  // 2. The typed job, AI hours 1.0-2.0 (starts 1.5), billed 2.2.
  const est = normaliseGuide({ hours_low: 1, hours_high: 2, parts: [] }).labor_estimate
  const name = `${MARK} replace driver window regulator ${stamp}`
  const save = await api('POST', '/api/quickwrench/quote', {
    vehicle: { year: '2018', make: 'Ford', model: 'F-150', engine: '5.0L V8' },
    job: { category: 'typed', categoryLabel: 'Typed job', name, hours: 2.2, typed: true },
    jobs: [{ id: `typed:${name}`, category: 'typed', subtype: name, labor_hours: 2.2, labor_rate: d.laborRate,
      parts: [{ name: `${MARK} window regulator`, qty: 1, unit_cost: 50, unit_price: r2(50 * (1 + d.markupPct / 100)) }],
      notes: '', labor_estimate: est }],
    extra_labor: [], parts: [],
    labor_rate: d.laborRate, markup_percent: d.markupPct, tax_percent: d.taxPct,
    travel_hours: 0, mileage_miles: 0, service_call_fee: 0,
    customer_id: custId, customer_name: `${MARK}Exempt${stamp} Fleet`, customer_phone: `556${stamp}`,
    send_sms: false, save_quote: true, tax_exemption: exemption,
  })
  const qId = save.json.quoteId as string | undefined
  const logId = (save.json.quote as { id?: string } | undefined)?.id
  if (logId) created.qwLogs.add(logId)
  if (qId) created.quotes.add(qId)
  if (!record(F, 'a quote with a typed job saves', save.status === 200 && !!qId, `-> ${save.status} ${JSON.stringify(save.json).slice(0, 160)}`)) return

  const q = (await rest(`quotes?select=*&id=eq.${qId}`))[0] as Record<string, unknown>
  const job0 = ((q.jobs ?? []) as Array<Record<string, unknown>>)[0] ?? {}
  record(F, 'the typed job is stored as typed, in the words typed', job0.category === 'typed' && job0.subtype === name, `${job0.category} / ${job0.subtype}`)
  const labor = ((q.line_items ?? []) as Array<Record<string, unknown>>).find(l => String(l.description ?? '').startsWith('Labor'))
  const le = labor?.labor_estimate as Record<string, unknown> | undefined
  record(F, 'the line bills the shop\'s 2.2 h, not the AI\'s 1.5', Number(labor?.quantity) === 2.2 && r2(Number(q.labor_subtotal)) === r2(2.2 * d.laborRate),
    `${labor?.quantity} h, labor ${usd(q.labor_subtotal)}`)
  record(F, 'and keeps its ESTIMATED range 1.0-2.0 (suggested 1.5)', !!le && Number(le.low) === 1 && Number(le.high) === 2 && Number(le.suggested) === 1.5, JSON.stringify(le ?? null))

  const te = q.tax_exemption as Record<string, unknown> | null
  record(F, 'the quote stores the customer\'s exemption and certificate', !!te && te.parts === true && te.labor === false && te.certificate === cert, JSON.stringify(te))
  const bd = parseBreakdown(q.tax_breakdown)
  record(F, 'no tax on parts', !!bd?.parts && bd.parts.taxed === false && Number(bd.parts.amount) === 0,
    bd ? `parts taxed ${bd.parts?.taxed} ${usd(bd.parts?.amount)}, labor taxed ${bd.labor?.taxed} ${usd(bd.labor?.amount)}` : 'no breakdown')

  // 3. The override: detected, and not recorded for the demo account.
  const la = save.json.labor_adjustments as Record<string, unknown> | null | undefined
  if (OWNER === DEMO) {
    record(F, 'the override is detected and NOT recorded for 4a8c046f, saying why',
      !!la && Number(la.overrides) === 1 && Number(la.recorded) === 0 && la.skipped === 'excluded account', JSON.stringify(la ?? null))
  } else {
    record(F, 'the override is recorded for this account', !!la && Number(la.overrides) === 1 && Number(la.recorded) === 1, JSON.stringify(la ?? null))
  }
  try {
    const rows = await rest<{ id: string; user_id: string; ai_suggested: number; billed_hours: number }>(
      `labor_adjustments?select=id,user_id,ai_suggested,billed_hours&document_id=eq.${qId}`)
    for (const r of rows) created.laborAdjustments.add(r.id)
    record(F, OWNER === DEMO ? 'no labor_adjustments row exists for the smoke quote' : 'its row holds AI 1.5 and billed 2.2',
      OWNER === DEMO ? rows.length === 0 : rows.length === 1 && Number(rows[0].ai_suggested) === 1.5 && Number(rows[0].billed_hours) === 2.2,
      JSON.stringify(rows))
  } catch (e) {
    record(F, 'labor_adjustments can be read (migration 200 applied)', false, e instanceof Error ? e.message : String(e))
  }

  // 4. The database refuses the demo account itself.
  const direct = await fetch(`${SUPA}/rest/v1/labor_adjustments`, {
    method: 'POST', headers: { ...SVC_H, Prefer: 'return=representation' },
    body: JSON.stringify({ user_id: DEMO, job_description: `${MARK} demo check`, ai_low: 1, ai_high: 2, ai_suggested: 1.5, billed_hours: 2 }),
  })
  const dj = await direct.json().catch(() => ({})) as Record<string, unknown> | Array<Record<string, unknown>>
  if (Array.isArray(dj)) for (const r of dj) if (r?.id) created.laborAdjustments.add(String(r.id))
  const msg = Array.isArray(dj) ? 'row inserted' : String(dj.message ?? '')
  record(F, '200\'s CHECK refuses a row for 4a8c046f even with the service key',
    !direct.ok && /labor_adjustments_not_demo_chk/.test(msg),
    direct.ok ? 'INSERTED - the CHECK is missing' : /does not exist|schema cache|could not find/i.test(msg) ? 'labor_adjustments missing: migration 200 not applied' : msg)

  // 5. An exemption with no certificate is refused.
  const bad = await api('POST', '/api/quickwrench/quote', {
    vehicle: { year: '2018', make: 'Ford', model: 'F-150', engine: '5.0L V8' },
    job: { category: 'typed', categoryLabel: 'Typed job', name, hours: 1 },
    jobs: [{ id: 'typed:x', category: 'typed', subtype: name, labor_hours: 1, labor_rate: d.laborRate, parts: [], notes: '' }],
    extra_labor: [], parts: [], labor_rate: d.laborRate, markup_percent: d.markupPct, tax_percent: d.taxPct,
    travel_hours: 0, mileage_miles: 0, send_sms: false, save_quote: true,
    tax_exemption: { parts: true, labor: false, certificate: '' },
  })
  const badLog = (bad.json.quote as { id?: string } | undefined)?.id
  if (badLog) created.qwLogs.add(badLog)
  if (typeof bad.json.quoteId === 'string') created.quotes.add(bad.json.quoteId)
  record(F, 'an exemption with no certificate is refused, nothing saved', bad.status === 422 && !bad.json.quoteId, `-> ${bad.status} ${String(bad.json.error ?? '')}`)
}
