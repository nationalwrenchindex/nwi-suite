// VERIFY VIN decode on documents, against a DEPLOYED site.
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-vin-decode.ts
//
// * /api/vin-decode refuses a signed-out caller (401) and a malformed VIN (400).
// * A VIN taken from a REAL row (an HD work order or quote, else an LD vehicle) decodes
//   to year / make / model, and the answer carries nothing but identification
//   (vin, year, make, model, engine) - no recalls, specs or diagnostics.
// * The same VIN asked twice gives the same answer (the by-VIN cache).
// * HD QuickWrench's own route still decodes it - one decoder, both routes.
// * Rendered HTML: the new HD quote and new HD invoice show the VIN box with a Decode
//   button on the truck row, and the HD work order edit form does too.
// Reads only; creates nothing. Exit 1 on any failure.

import { loadEnv, openSession } from './lib/smoke-session'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}` }
type Row = Record<string, unknown>

const results: Array<{ ok: boolean }> = []
function record(step: string, ok: boolean, detail = ''): boolean {
  results.push({ ok })
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Vd vin decode  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
async function rest(q: string): Promise<Row[]> {
  const r = await fetch(`${SUPA}/rest/v1/${q}`, { headers: SVC_H })
  const j = await r.json()
  return Array.isArray(j) ? j as Row[] : []
}
const VIN17 = /^[A-HJ-NPR-Z0-9]{17}$/

;(async () => {
  console.log(`VERIFY vin decode  ${BASE}`)
  const { cookie } = await openSession(OWNER)
  const get = (path: string, withCookie = true) => fetch(`${BASE}${path}`, { headers: withCookie ? { cookie } : {} })

  // A real VIN from a real row, never a made-up one.
  const pool = [
    ...(await rest('hd_work_orders?select=vin&vin=not.is.null&order=created_at.desc&limit=200')),
    ...(await rest('hd_quotes?select=vin&vin=not.is.null&order=created_at.desc&limit=200')),
    ...(await rest('vehicles?select=vin&vin=not.is.null&limit=200')),
  ].map(r => String(r.vin ?? '').trim().toUpperCase()).filter(v => VIN17.test(v))
  const vins = [...new Set(pool)]
  if (!record('a real 17-character VIN exists in the database to decode', vins.length > 0, `${vins.length} candidates`)) return finish()

  const anon = await get(`/api/vin-decode/${vins[0]}`, false)
  record('a signed-out caller is refused (401)', anon.status === 401, `-> ${anon.status}`)
  const bad = await get('/api/vin-decode/NOTAVIN')
  record('a malformed VIN is refused (400)', bad.status === 400, `-> ${bad.status}`)

  // The first candidate NHTSA can name. Up to five tries: an imported VIN can be wrong.
  let vin = '', body: Row = {}
  for (const v of vins.slice(0, 5)) {
    const r = await get(`/api/vin-decode/${v}`)
    const j = await r.json().catch(() => ({})) as Row
    if (r.ok && j.vehicle) { vin = v; body = j; break }
  }
  const veh = body.vehicle as Row | undefined
  if (!record('a real VIN decodes to year / make / model', !!veh && !!veh.make && !!veh.model && !!veh.year,
    veh ? `${vin} -> ${veh.year} ${veh.make} ${veh.model}${veh.engine ? ' / ' + veh.engine : ''}` : `none of ${Math.min(5, vins.length)} decoded`)) return finish()
  const keys = Object.keys(veh!).sort().join(',')
  record('the answer is identification only: vin, year, make, model, engine', keys === 'engine,make,model,vin,year' && Object.keys(body).join(',') === 'vehicle', keys)

  const again = await (await get(`/api/vin-decode/${vin}`)).json().catch(() => ({})) as Row
  record('the same VIN asked twice gives the same answer', JSON.stringify(again) === JSON.stringify(body))

  const hd = await get(`/api/hd/quickwrench/vin/${vin}`)
  const hdj = await hd.json().catch(() => ({})) as Row
  record('HD QuickWrench decodes it identically through the same decoder', hd.ok && JSON.stringify(hdj) === JSON.stringify(body), `-> ${hd.status}`)

  // Rendered pages: the Decode button sits beside the VIN box on the truck row.
  for (const [path, id] of [['/hd/quotes/new', 'quote-vin'], ['/hd/invoices/new', 'invoice-vin']] as const) {
    const r = await get(path)
    const html = r.ok ? await r.text() : ''
    record(`${path} renders the VIN box with a Decode button`,
      html.includes(`data-testid="${id}-input"`) && html.includes(`data-testid="${id}-button"`), r.ok ? '' : `-> ${r.status}`)
  }
  const wo = (await rest(`hd_work_orders?select=id&user_id=eq.${OWNER}&status=neq.invoiced&order=created_at.desc&limit=1`))[0]
  if (record('an un-invoiced HD work order exists to open for edit', !!wo)) {
    const r = await get(`/hd/work-orders/${wo.id}/edit`)
    const html = r.ok ? await r.text() : ''
    record('the HD work order edit form renders the VIN box with a Decode button',
      html.includes('data-testid="wo-vin-input"') && html.includes('data-testid="wo-vin-button"'), r.ok ? '' : `-> ${r.status}`)
  }
  // LD: the VIN box is on the document form itself (CustomerUnitPicker's Unit block),
  // not only inside "+ Add vehicle". The new work order page renders it on the server;
  // the quote and invoice forms open on a click and are asserted in a real browser by
  // verify-booking-carry (opened from an appointment).
  {
    const r = await get('/work-orders/new')
    const html = r.ok ? await r.text() : ''
    record('the LD new work order form renders the VIN box with a Decode button on the form itself',
      html.includes('data-testid="doc-vin-input"') && html.includes('data-testid="doc-vin-button"'), r.ok ? '' : `-> ${r.status}`)
  }
  finish()
})().catch(e => { record('the check ran to the end', false, e instanceof Error ? e.message : String(e)); finish() })

function finish(): void {
  const failed = results.filter(r => !r.ok).length
  console.log(`\n  ${results.length - failed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
