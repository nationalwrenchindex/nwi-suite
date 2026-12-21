// VERIFY HD quote drafts (Phase 13) against a DEPLOYED site (migration 202).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-quote-drafts.ts
//
// THE RULES UNDER TEST (lib/hd/quote-draft - the draft work order's mechanism, C2):
//   * a draft saves once there is a customer, never before; it has NO number and shows
//     DRAFT; it writes nothing outside itself (no customer, fleet account or unit);
//   * backing out keeps it, and reopening restores what was entered;
//   * a draft is never listed as a quote, never in the list API Financials reads, never
//     sent, never given a customer link, never converted, never edited as a quote;
//   * saving it makes THAT row the quote, with a number; a late autosave then changes
//     nothing; discarding deletes only a draft;
//   * another account's draft is not reachable.
// The draft's body is copied from a REAL quote of the smoke account (its lines, prices
// and unit) - the shape the form actually produces. Everything created is deleted in
// finally.

import { randomUUID } from 'crypto'
import { loadEnv, openSession } from './lib/smoke-session'
import { quoteDraftColumns, isEmptyQuoteDraft, visibleQuoteDrafts, QUOTE_DRAFT_KEYS } from '../src/lib/hd/quote-draft'

loadEnv()

const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const TS    = Date.now()
const TAG   = `QD${TS}`
const NAME  = `SMOKE ${TAG}`

type Row = Record<string, unknown>
const results: boolean[] = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Qd quote drafts  ${step}${detail ? '  -- ' + detail : ''}`)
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
const page = (path: string) => fetch(`${BASE}${path}`, { headers: { cookie }, redirect: 'manual' })

const quoteIds = new Set<string>()
const users = new Set<string>()
async function cleanup(): Promise<void> {
  for (const r of await rest(`hd_quotes?select=id&user_id=eq.${OWNER}&customer_name=like.*${TAG}*`)) quoteIds.add(String(r.id))
  for (const id of quoteIds) await fetch(`${SUPA}/rest/v1/hd_quotes?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
  // What the final save's customer logging and Intel Hub linking made for this run's name.
  await fetch(`${SUPA}/rest/v1/hd_units?user_id=eq.${OWNER}&fleet_account_id=in.(${(await rest(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}&fleet_name=like.*${TAG}*`)).map(r => r.id).join(',') || '00000000-0000-0000-0000-000000000000'})`, { method: 'DELETE', headers: SVC_H })
  await fetch(`${SUPA}/rest/v1/hd_fleet_accounts?user_id=eq.${OWNER}&fleet_name=like.*${TAG}*`, { method: 'DELETE', headers: SVC_H })
  await fetch(`${SUPA}/rest/v1/customers?user_id=eq.${OWNER}&or=(first_name.like.*${TAG}*,last_name.like.*${TAG}*,company_name.like.*${TAG}*)`, { method: 'DELETE', headers: SVC_H })
  for (const uid of users) {
    await fetch(`${SUPA}/rest/v1/hd_quotes?user_id=eq.${uid}`, { method: 'DELETE', headers: SVC_H })
    await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { method: 'DELETE', headers: SVC_H })
  }
  const left = (await rest(`hd_quotes?select=id&customer_name=like.*${TAG}*`)).length
    + (await rest(`hd_fleet_accounts?select=id&fleet_name=like.*${TAG}*`)).length
    + (await rest(`customers?select=id&user_id=eq.${OWNER}&or=(first_name.like.*${TAG}*,last_name.like.*${TAG}*,company_name.like.*${TAG}*)`)).length
  let usersLeft = 0
  for (const uid of users) if ((await fetch(`${SUPA}/auth/v1/admin/users/${uid}`, { headers: SVC_H })).ok) usersLeft++
  record('every row this run created is deleted (and the throwaway account)', left + usersLeft === 0, `${left} rows, ${usersLeft} users left`)
}

function pure(): void {
  const cols = quoteDraftColumns({ customer_name: 'A', quote_number: 'Q-1', status: 'sent', public_token: 'x', is_autosave: false, user_id: 'u', terms_snapshot: {}, line_items: [] })
  record('pure: a draft holds only what the form sends - never a number, status, token, terms or owner',
    cols.customer_name === 'A' && Array.isArray(cols.line_items) && ['quote_number', 'status', 'public_token', 'is_autosave', 'user_id', 'terms_snapshot'].every(k => !(k in cols)))
  const old = new Date(Date.now() - 30 * 86400000).toISOString()
  const rows = [
    { id: 'empty-old', customer_name: 'A', line_items: [], created_at: old },
    { id: 'empty-new', customer_name: 'B', line_items: [], created_at: new Date().toISOString() },
    { id: 'full-old',  customer_name: 'C', line_items: [{ description: 'x' }], created_at: old },
  ]
  record('pure: the clutter rule hides only an EMPTY draft past the stale age',
    isEmptyQuoteDraft(rows[0]) && !isEmptyQuoteDraft(rows[2]) && visibleQuoteDrafts(rows).map(r => r.id).join() === 'empty-new,full-old')
}

async function live(): Promise<void> {
  // The fixture: a real quote of the smoke account, as the form would hold it.
  const real = await one(`hd_quotes?select=*&user_id=eq.${OWNER}&is_autosave=eq.false&quote_number=not.like.SMOKE*&line_items=not.is.null&order=created_at.desc&limit=1`)
  if (!real) throw new Error('no real hd_quotes row on the smoke account to copy')
  const body: Row = {}
  for (const k of QUOTE_DRAFT_KEYS) if (k in real) body[k] = real[k]
  Object.assign(body, { customer_name: NAME, customer_id: null, fleet_account_id: null, unit_id: null, customer_phone: null, customer_email: null, company_name: `${NAME} Co`, unit_number: `SMOKE-${TAG}`, tax_exemption: null })
  const lines = Array.isArray(real.line_items) ? real.line_items.length : 0

  const before = {
    fleets: (await rest(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}`)).length,
    units: (await rest(`hd_units?select=id&user_id=eq.${OWNER}`)).length,
    custs: (await rest(`customers?select=id&user_id=eq.${OWNER}&or=(first_name.like.*${TAG}*,last_name.like.*${TAG}*,company_name.like.*${TAG}*)`)).length,
  }

  const noCust = await api('POST', '/api/hd/quotes/drafts', { ...body, customer_name: '' })
  record('nothing is saved before there is a customer (400)', noCust.status === 400 && (await rest(`hd_quotes?select=id&user_id=eq.${OWNER}&unit_number=eq.SMOKE-${TAG}`)).length === 0, `-> ${noCust.status}`)

  // A forged number, status and token are ignored: a draft holds only the form's fields.
  const made = await api('POST', '/api/hd/quotes/drafts', { ...body, quote_number: 'Q-1999-9999', status: 'sent', public_token: randomUUID(), is_autosave: false })
  const id = String((made.json.draft as Row | undefined)?.id ?? '')
  if (id) quoteIds.add(id)
  if (!record('a draft saves once there is a customer (201)', made.status === 201 && !!id, `-> ${made.status} ${made.json.error ?? ''}`)) return
  const d1 = await one(`hd_quotes?select=*&id=eq.${id}`)
  record('the draft has NO number, no customer link, and is marked is_autosave',
    d1?.quote_number === null && d1?.is_autosave === true && d1?.public_token === null && d1?.status === 'draft', `number ${d1?.quote_number} token ${d1?.public_token}`)
  record(`the draft holds the real quote's ${lines} lines and its total`,
    Array.isArray(d1?.line_items) && (d1!.line_items as unknown[]).length === lines && Number(d1?.total) === Number(real.total))
  const after = {
    fleets: (await rest(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}`)).length,
    units: (await rest(`hd_units?select=id&user_id=eq.${OWNER}`)).length,
    custs: (await rest(`customers?select=id&user_id=eq.${OWNER}&or=(first_name.like.*${TAG}*,last_name.like.*${TAG}*,company_name.like.*${TAG}*)`)).length,
  }
  record('a draft writes nothing outside itself - no customer, fleet account or unit', JSON.stringify(before) === JSON.stringify(after), `${JSON.stringify(before)} -> ${JSON.stringify(after)}`)

  const put = await api('PUT', `/api/hd/quotes/drafts/${id}`, { ...body, complaint: `${TAG} reefer short cycling` })
  const d2 = await one(`hd_quotes?select=complaint,quote_number&id=eq.${id}`)
  record('the draft follows the form (PUT) and still has no number', put.status === 200 && d2?.complaint === `${TAG} reefer short cycling` && d2?.quote_number === null, `-> ${put.status}`)

  // Back out and reopen.
  const reopen = await (await page(`/hd/quotes/new?draft=${id}`)).text()
  record('reopening restores it: the form shows DRAFT, the customer and what was typed',
    reopen.includes('hd-quote-draft-badge') && reopen.includes(NAME) && reopen.includes(`${TAG} reefer short cycling`))
  const list = await (await page('/hd/quotes')).text()
  record('the quote list shows it in the DRAFTS group', list.includes('hd-quote-drafts') && list.includes(NAME) && list.includes(`/hd/quotes/new?draft=${id}`))
  const listApi = await api('GET', '/api/hd/quotes')
  const listed = ((listApi.json.quotes ?? []) as Row[]).map(q => q.id)
  record('the quote list API (what Financials reads) leaves it out', listApi.status === 200 && listed.length > 0 && !listed.includes(id))
  const detail = await page(`/hd/quotes/${id}`)
  const edit = await page(`/hd/quotes/${id}/edit`)
  record('the quote detail and edit pages send a draft back to its form',
    [detail, edit].every(r => r.status >= 300 && r.status < 400 && (r.headers.get('location') ?? '').includes(`/hd/quotes/new?draft=${id}`)), `${detail.status}/${edit.status}`)

  const send = await api('POST', `/api/hd/quotes/${id}/send`, { channel: 'email', email: 'smoke-qd@example.com' })
  const conv = await api('POST', `/api/hd/quotes/${id}/work-order`, {})
  const asQuote = await api('PUT', `/api/hd/quotes/${id}`, { ...body, status: 'draft' })
  const d3 = await one(`hd_quotes?select=public_token,status,quote_number,complaint&id=eq.${id}`)
  const wos = await rest(`hd_work_orders?select=id&quote_id=eq.${id}`)
  record('a draft cannot be sent, converted or saved as a quote through the quote routes',
    send.status >= 400 && conv.status >= 400 && asQuote.status >= 400, `${send.status}/${conv.status}/${asQuote.status}`)
  record('...and nothing about it changed: no customer link, no number, no work order',
    d3?.public_token === null && d3?.quote_number === null && d3?.status === 'draft' && wos.length === 0)

  // Save it: the draft becomes the quote.
  const fin = await api('POST', '/api/hd/quotes', { ...body, complaint: `${TAG} reefer short cycling`, status: 'draft', draft_id: id })
  const q = fin.json.quote as Row | undefined
  const saved = await one(`hd_quotes?select=id,quote_number,is_autosave,total&id=eq.${id}`)
  record('saving the draft makes THAT row the quote, with its number',
    (fin.status === 200 || fin.status === 201) && q?.id === id && saved?.is_autosave === false && /^Q-\d{4}-\d{4,}$/.test(String(saved?.quote_number ?? '')),
    `-> ${fin.status} ${fin.json.error ?? ''} number ${saved?.quote_number}`)
  record('...one row, not two', (await rest(`hd_quotes?select=id&user_id=eq.${OWNER}&customer_name=eq.${encodeURIComponent(NAME)}`)).length === 1)
  const listApi2 = await api('GET', '/api/hd/quotes')
  record('...and now it is listed as a quote', ((listApi2.json.quotes ?? []) as Row[]).some(r => r.id === id))
  const late = await api('PUT', `/api/hd/quotes/drafts/${id}`, { ...body, complaint: 'late autosave' })
  record('a late autosave after the save changes nothing (409)', late.status === 409 && (await one(`hd_quotes?select=complaint&id=eq.${id}`))?.complaint === `${TAG} reefer short cycling`, `-> ${late.status}`)
  const again = await api('POST', '/api/hd/quotes', { ...body, draft_id: id })
  record('saving the same draft twice is refused (409), no second quote', again.status === 409, `-> ${again.status}`)
  if (again.json.quote && (again.json.quote as Row).id) quoteIds.add(String((again.json.quote as Row).id))
  const gone = await (await page(`/hd/quotes/new?draft=${id}`)).text()
  record('the old draft link now says the draft is gone', gone.includes('hd-quote-draft-missing'))
  const notDraft = await api('DELETE', `/api/hd/quotes/drafts/${id}`)
  record('the discard route never deletes a quote (404), quote intact', notDraft.status === 404 && !!(await one(`hd_quotes?select=id&id=eq.${id}`)))

  // Discard.
  const m2 = await api('POST', '/api/hd/quotes/drafts', { ...body, customer_name: `${NAME} two` })
  const id2 = String((m2.json.draft as Row | undefined)?.id ?? '')
  if (id2) quoteIds.add(id2)
  const del = await api('DELETE', `/api/hd/quotes/drafts/${id2}`)
  record('discarding a draft deletes it', m2.status === 201 && del.status === 200 && !(await one(`hd_quotes?select=id&id=eq.${id2}`)), `-> ${m2.status}/${del.status}`)

  // Picked ids must be the shop's own.
  const foreignUnit = await api('POST', '/api/hd/quotes/drafts', { ...body, unit_id: randomUUID() })
  record('a draft refuses a unit that is not the shop\'s own (400)', foreignUnit.status === 400, `-> ${foreignUnit.status}`)
}

async function crossAccount(): Promise<void> {
  const res = await fetch(`${SUPA}/auth/v1/admin/users`, {
    method: 'POST', headers: SVC_H,
    body: JSON.stringify({ email: `smoke-reefer-qd-${TS}@example.com`, password: `Smk-${TS}-x9!`, email_confirm: true, user_metadata: { full_name: 'SMOKE qd', business_name: 'SMOKE Qd Shop' } }),
  })
  const u = await res.json().catch(() => ({})) as { id?: string }
  if (!record('cross-account: a throwaway account is created', res.ok && !!u.id, `-> ${res.status}`)) return
  users.add(u.id!)
  const other = await insert('hd_quotes', { user_id: u.id, customer_name: `${NAME} other`, is_autosave: true, quote_number: null, status: 'draft', line_items: [] })
  const put = await api('PUT', `/api/hd/quotes/drafts/${other.id}`, { customer_name: 'hijack' })
  const del = await api('DELETE', `/api/hd/quotes/drafts/${other.id}`)
  const fin = await api('POST', '/api/hd/quotes', { customer_name: `${NAME} hijack`, unit_manufacturer: 'Carrier', unit_model: 'X4', line_items: [], draft_id: other.id })
  const html = await (await page(`/hd/quotes/new?draft=${other.id}`)).text()
  const row = await one(`hd_quotes?select=customer_name,is_autosave,quote_number&id=eq.${other.id}`)
  record('cross-account: another account\'s draft cannot be written, discarded, saved or opened',
    put.status === 409 && del.status === 404 && fin.status === 409 && html.includes('hd-quote-draft-missing') && !html.includes(`${NAME} other`),
    `${put.status}/${del.status}/${fin.status}`)
  record('cross-account: and it is untouched', row?.customer_name === `${NAME} other` && row?.is_autosave === true && row?.quote_number === null)
}

;(async () => {
  console.log(`VERIFY quote drafts  ${BASE}`)
  pure()
  try {
    cookie = (await openSession(OWNER)).cookie
    for (const [name, fn] of [['live', live], ['cross-account', crossAccount]] as const) {
      try { await fn() } catch (e) { record(`${name} flow ran to the end`, false, e instanceof Error ? e.message : String(e)) }
    }
  } finally { await cleanup() }
  const failed = results.filter(r => !r).length
  console.log(`\n  ${results.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
