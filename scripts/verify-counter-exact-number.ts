// VERIFY the Parts Counter's exact-number rule against a DEPLOYED site (Dec 13).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-counter-exact-number.ts
//
// An exact part number is NEVER filtered by the part-type filter - the document
// lookup's rule (api/parts/search). 11-6182 with "Filter - fuel/water separator" picked
// returned nothing. Words and partial numbers stay filtered by the type. The part and
// its type are read from the catalog, not assumed. Read-only: creates nothing.

import { loadEnv, openSession } from './lib/smoke-session'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? process.env.BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}` }
type Row = Record<string, unknown>

let failed = 0, passed = 0
function record(step: string, ok: boolean, detail = ''): void {
  if (ok) passed++; else failed++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Pc counter  ${step}${detail ? '  -- ' + detail : ''}`)
}

;(async () => {
  console.log(`VERIFY parts counter exact number  ${BASE}`)
  const cookie = (await openSession(OWNER)).cookie
  const counter = async (params: Record<string, string>) => {
    const res = await fetch(`${BASE}/api/parts/counter?${new URLSearchParams(params)}`, { headers: { cookie } })
    const j = await res.json().catch(() => ({})) as Row
    return { status: res.status, results: (Array.isArray(j.results) ? j.results : []) as Row[], error: String(j.error ?? '') }
  }
  try {
    const part = ((await (await fetch(`${SUPA}/rest/v1/parts?select=part_number,part_type&part_number=eq.11-6182`, { headers: SVC_H })).json()) as Row[])[0]
    if (!part) { record('11-6182 is in the catalog', false); return }
    const OTHER = 'Filter - fuel/water separator'
    record('the catalog types 11-6182 as something other than the filter picked', part.part_type !== OTHER, String(part.part_type))

    const exact = await counter({ q: '11-6182', part_type: OTHER })
    const hit = exact.results.find(r => r.part_number === '11-6182')
    record(`11-6182 with "${OTHER}" picked returns 11-6182`, exact.status === 200 && !!hit,
      `-> ${exact.status} ${exact.error} ${exact.results.length} result(s)`)
    record('and says it is listed under another type', String(hit?.matched_on ?? hit?.matchedOn ?? '').includes(`listed as ${part.part_type}`),
      String(hit?.matched_on ?? hit?.matchedOn ?? 'no matched-on text'))

    const vendor = await counter({ q: '37-11-6182', part_type: OTHER })
    record('the vendor 37- form is the same exact number and passes the filter too',
      vendor.status === 200 && vendor.results.some(r => r.part_number === '11-6182'), `${vendor.results.length} result(s)`)

    // Still filtered: a partial number and words.
    const partial = await counter({ q: '11-61', part_type: OTHER })
    const offType = partial.results.filter(r => r.part_type !== OTHER && r.current !== false)
    record('a partial number stays filtered by the type', partial.status === 200 && offType.length === 0,
      offType.length ? `off-type: ${offType.map(r => r.part_number).join(', ')}` : `${partial.results.length} result(s), all ${OTHER}`)
    const words = await counter({ q: 'filter', part_type: OTHER })
    const offWords = words.results.filter(r => r.part_type !== OTHER && r.current !== false)
    record('words stay filtered by the type', words.status === 200 && offWords.length === 0,
      offWords.length ? `off-type: ${offWords.map(r => r.part_number).join(', ')}` : `${words.results.length} result(s)`)
  } catch (e) {
    record('the check ran to the end', false, e instanceof Error ? e.message : String(e))
  }
  console.log(`\n  ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
