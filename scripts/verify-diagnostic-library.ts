// VERIFY the diagnostic library (Dec 30, 2026; migration 204, lib/diagnostic-library).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-diagnostic-library.ts
//   ... LIB_LIVE_MISS=1 ...   also run one real AI miss on a vehicle and prove it is written
//                             and served back (one Gemini call, and one "[NWI Cache]" email
//                             to the founders - so it is opt-in, not every run).
//
// 1. The serving rule, pure: corrected served over the original; rejected never served and
//    never overwritten; a reviewed entry survives a version bump; an unreviewed one does not;
//    expiry applies to unreviewed rows only.
// 2. The keys: the truck key carries the vehicle, two vehicles never collide, a lookup with
//    no vehicle keeps its old key; long free text is hashed whole.
// 3. The routes, by source: every one looks up through the library and never writes over a
//    rejected row; the truck route no longer refuses a vehicle-specific lookup.
// 4. The database: real rows (synthetic keys, ZZLIB), read as the signed-in user through
//    RLS, exactly as a route reads them.
// 5. The deployed routes: the truck route serves a vehicle's own seeded entry, a second
//    vehicle with the same code gets its own, a correction replaces the answer, a rejected
//    entry is not served (a fresh answer, and the rejected row is left as it was); the review
//    route is founder-only and reads its status back.
// Every row this creates has a ZZLIB key and is deleted in finally.

import { readFileSync } from 'fs'
import { createClient } from '@supabase/supabase-js'
import { loadEnv, openSession } from './lib/smoke-session'
import {
  pickServed, servedHtml, lookupLibrary, libraryKeys, baseKeyOf, textKeySegment, keySlug,
  type LibraryRow,
} from '../src/lib/diagnostic-library'
import { versionedCacheKey, AI_PROMPT_VERSION } from '../src/lib/ai-parts-rules'

loadEnv()
const BASE    = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const FOUNDER = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const NON_FOUNDER = process.env.NON_FOUNDER_ID ?? '52649241-874e-4fd6-a2f9-e07a020924aa'
const SUPA = process.env.NEXT_PUBLIC_SUPABASE_URL!, SVC = process.env.SUPABASE_SERVICE_ROLE_KEY!, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
const svc = createClient(SUPA, SVC, { auth: { persistSession: false } })

let passed = 0, failed = 0
const check = (step: string, ok: boolean, detail = '') => {
  ok ? passed++ : failed++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${step}${detail ? '  -- ' + detail : ''}`)
}
const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

const row = (o: Partial<LibraryRow>): LibraryRow => ({
  id: 'x', cache_key: 'k@p2', base_key: 'k', result_html: 'MODEL ANSWER', corrected_html: null,
  review_status: 'unreviewed', reviewed_at: null, citations: null, expires_at: null, ...o,
})

// The truck route's key, built the way the route builds it (asserted against its source below).
const truckBase = (brand: string, engine: string, spn: string, fmi: string, v?: { year?: string; make?: string; model?: string; engine?: string }) => {
  const specific = !!(v && (v.year || v.make || v.model || v.engine))
  const vk = specific ? `-v-${keySlug(v!.year)}-${keySlug(v!.make)}-${keySlug(v!.model)}-${keySlug(v!.engine)}` : ''
  return `truck-${brand}-${engine}-${spn}-${fmi}${vk}`
}

;(async () => {
  console.log(`VERIFY diagnostic library  ${BASE}`)

  // ── 1. The serving rule ───────────────────────────────────────────────────
  console.log('\n1. The serving rule (lib/diagnostic-library pickServed)')
  {
    const u = pickServed(row({}), null)
    check('an unreviewed entry serves the model answer', u.html === 'MODEL ANSWER' && !u.blockWrite)
    const c = pickServed(row({ review_status: 'corrected', corrected_html: 'HUMAN ANSWER' }), null)
    check('a corrected entry serves the human answer, not the model\'s', c.html === 'HUMAN ANSWER')
    const v = pickServed(row({ review_status: 'verified' }), null)
    check('a verified entry serves its answer', v.html === 'MODEL ANSWER')
    const r = pickServed(row({ review_status: 'rejected', corrected_html: 'HUMAN ANSWER' }), null)
    check('a rejected entry is not served at all, even with a correction on it', r.html === null && r.row === null)
    check('a rejected entry blocks the write: a fresh answer never overwrites it', r.blockWrite === true)
    check('servedHtml(rejected) is null', servedHtml({ review_status: 'rejected', result_html: 'x', corrected_html: 'y' }) === null)
    check('an empty correction falls back to the original', servedHtml({ review_status: 'corrected', result_html: 'x', corrected_html: '   ' }) === 'x')

    // Version bump: nothing at the new key, a reviewed row under the old one.
    const old = row({ cache_key: 'k@p1', review_status: 'corrected', corrected_html: 'HUMAN ANSWER' })
    const bump = pickServed(null, old)
    check('version bump: a corrected entry from the old version is still served', bump.html === 'HUMAN ANSWER' && bump.row?.cache_key === 'k@p1')
    check('version bump: a verified entry from the old version is still served',
      pickServed(null, row({ cache_key: 'k@p1', review_status: 'verified' })).html === 'MODEL ANSWER')
    check('version bump: an unreviewed entry is routed past (a miss, so the new version answers fresh)', pickServed(null, null).html === null)
    check('version bump: a reviewed old entry beats an unreviewed new one',
      pickServed(row({ result_html: 'NEW UNREVIEWED' }), old).html === 'HUMAN ANSWER')
    check('version bump: a reviewed old entry beats a rejected new one, and the rejected row is still not overwritten',
      (() => { const p = pickServed(row({ review_status: 'rejected' }), old); return p.html === 'HUMAN ANSWER' && p.blockWrite })())

    const past = new Date(Date.now() - 86400_000).toISOString()
    check('expiry: an expired unreviewed parts entry is a miss',
      pickServed(row({ expires_at: past }), null, { honorExpiry: true }).html === null)
    check('expiry: an expired REVIEWED parts entry is still served',
      pickServed(row({ expires_at: past, review_status: 'corrected', corrected_html: 'HUMAN' }), null, { honorExpiry: true }).html === 'HUMAN')
  }

  // ── 2. The keys ───────────────────────────────────────────────────────────
  console.log('\n2. The keys')
  {
    check(`libraryKeys versions cache_key and keeps base_key bare (${AI_PROMPT_VERSION})`,
      JSON.stringify(libraryKeys('truck-a')) === JSON.stringify({ cache_key: `truck-a@${AI_PROMPT_VERSION}`, base_key: 'truck-a' }))
    check('baseKeyOf strips the version; an unversioned (p1) key is its own base',
      baseKeyOf('ld-p0420-x@p2') === 'ld-p0420-x' && baseKeyOf('ld-p0420---') === 'ld-p0420---')
    const a = truckBase('Freightliner', 'DD15', '3031', '3', { year: '2020', make: 'Freightliner', model: 'Cascadia', engine: 'DD15' })
    const b = truckBase('Freightliner', 'DD15', '3031', '3', { year: '2018', make: 'Freightliner', model: 'Cascadia', engine: 'DD15' })
    check('two trucks with the same engine and code have different keys', a !== b, `${a} | ${b}`)
    check('a lookup with no vehicle keeps its old key exactly', truckBase('Freightliner', 'DD15', '3031', '3') === 'truck-Freightliner-DD15-3031-3')
    const t1 = 'customer complains rear makes noise when turning left at low speed'
    const t2 = 'customer complains rear makes noise when braking hard on the highway'
    check('two long descriptions that share their first 40 characters do not share a key',
      textKeySegment(t1, 40) !== textKeySegment(t2, 40), `${textKeySegment(t1, 40)} | ${textKeySegment(t2, 40)}`)
    check('a description that fits keeps its old slug exactly (no hash)', textKeySegment('timing belt', 40) === 'timing-belt')
  }

  // ── 3. The routes, by source ──────────────────────────────────────────────
  console.log('\n3. The routes')
  {
    const truck = read('src/app/api/hd/truck-diagnostic/route.ts')
    const cacheableLine = truck.match(/const cacheable = .*/)?.[0] ?? ''
    check('truck: a vehicle-specific coded lookup is cacheable (!vehicleSpecific is gone)', !!cacheableLine && !/vehicleSpecific/.test(cacheableLine), cacheableLine)
    check('truck: a typed job and a free-text symptom are still never cached', /!typedJob/.test(cacheableLine) && /!\(truckSymptom\?\.trim\(\)\)/.test(cacheableLine))
    check('truck: the key is the one tested above (vehicle segment)',
      truck.includes('`-v-${keySlug(vehicleYear)}-${keySlug(vehicleMake)}-${keySlug(vehicleModel)}-${keySlug(vehicleEngine)}`')
      && truck.includes('const baseKey   = `truck-${truckBrand}-${engineModel}-${spnKey}-${fmiKey}${vehicleKey}`'))
    check('truck: the vehicle is written to its own columns',
      ['vehicle_year:', 'vehicle_make:', 'vehicle_model:', 'vehicle_engine:'].every(c => truck.includes(c)))
    for (const f of ['src/app/api/hd/truck-diagnostic/route.ts', 'src/app/api/hd/quickwrench/route.ts', 'src/app/api/hd/parts-manager/route.ts',
                     'src/app/api/quickwrench/dtc/[code]/route.ts', 'src/app/api/quickwrench/diagnose/route.ts']) {
      const s = read(f)
      const direct = /\.from\('hd_cached_diagnostics'\)\s*\.select/.test(s)
      check(`${f}: reads through lookupLibrary, never the table directly`, /lookupLibrary\(supabase, baseKey/.test(s) && !direct)
      check(`${f}: never writes over a rejected entry`, /blockWrite/.test(s) && /\.\.\.libraryKeys\(baseKey\)/.test(s))
    }
  }

  // ── 4 + 5. The database and the deployed routes ───────────────────────────
  const created: string[] = []
  const seed = async (o: Record<string, unknown>) => {
    const { data, error } = await svc.from('hd_cached_diagnostics').insert({ source: 'gemini_web_search', search_count: 1, ...o }).select('id').single()
    if (error) throw new Error('seed failed: ' + error.message)
    created.push(data.id); return data.id as string
  }
  try {
    console.log('\n4. The database (read as the signed-in user, through RLS)')
    const founder = await openSession(FOUNDER)
    const userDb = createClient(SUPA, ANON, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${founder.accessToken}` } } })

    const vA = { year: '2020', make: 'ZZLIB', model: 'Alpha', engine: 'DD15' }
    const vB = { year: '2019', make: 'ZZLIB', model: 'Beta',  engine: 'DD15' }
    const baseA = truckBase('ZZLIB', 'SMOKE', '9999', '1', vA)
    const baseB = truckBase('ZZLIB', 'SMOKE', '9999', '1', vB)
    const ansA = 'ZZLIB SEEDED ANSWER ALPHA - inspect the harness at the connector.'
    const ansB = 'ZZLIB SEEDED ANSWER BETA - replace the sensor.'
    const idA = await seed({ ...libraryKeys(baseA), engine_brand: 'ZZLIB', engine_model: 'SMOKE', spn: '9999', fmi: '1',
      vehicle_year: vA.year, vehicle_make: vA.make, vehicle_model: vA.model, vehicle_engine: vA.engine, result_html: ansA })
    const idB = await seed({ ...libraryKeys(baseB), engine_brand: 'ZZLIB', engine_model: 'SMOKE', spn: '9999', fmi: '1',
      vehicle_year: vB.year, vehicle_make: vB.make, vehicle_model: vB.model, vehicle_engine: vB.engine, result_html: ansB })

    const pA = await lookupLibrary(userDb, baseA)
    const pB = await lookupLibrary(userDb, baseB)
    check('a vehicle\'s entry is found by its key, through RLS', pA.html === ansA && pA.row?.id === idA)
    check('a second vehicle with the same code gets its own entry', pB.html === ansB && pB.row?.id === idB)
    check('a third vehicle with the same code is a miss', (await lookupLibrary(userDb, truckBase('ZZLIB', 'SMOKE', '9999', '1', { ...vA, year: '2015' }))).html === null)
    const { data: stored } = await svc.from('hd_cached_diagnostics').select('review_status, base_key').eq('id', idA).single()
    check('a new row starts unreviewed, with its base_key', stored?.review_status === 'unreviewed' && stored?.base_key === baseA, JSON.stringify(stored))

    // Version bump, on real rows: a reviewed row under p1 and an unreviewed one.
    const baseOld = truckBase('ZZLIB', 'SMOKE', '8888', '2')
    await seed({ cache_key: `${baseOld}@p1`, base_key: baseOld, engine_brand: 'ZZLIB', result_html: 'OLD MODEL', corrected_html: 'OLD HUMAN',
      review_status: 'corrected', reviewed_at: new Date().toISOString() })
    const bumped = await lookupLibrary(userDb, baseOld)
    check(`a corrected p1 entry is served under ${AI_PROMPT_VERSION} (survives the bump)`, bumped.html === 'OLD HUMAN', String(bumped.html))
    const baseOldU = truckBase('ZZLIB', 'SMOKE', '8888', '3')
    await seed({ cache_key: `${baseOldU}@p1`, base_key: baseOldU, engine_brand: 'ZZLIB', result_html: 'OLD UNREVIEWED' })
    check(`an unreviewed p1 entry is not served under ${AI_PROMPT_VERSION}`, (await lookupLibrary(userDb, baseOldU)).html === null)
    check('versionedCacheKey is what the routes look up', versionedCacheKey(baseOld) === `${baseOld}@${AI_PROMPT_VERSION}`)

    console.log('\n5. The deployed routes')
    const truck = (cookie: string, v: typeof vA) => fetch(`${BASE}/api/hd/truck-diagnostic`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ truckBrand: 'ZZLIB', engineModel: 'SMOKE', spn: '9999', fmi: '1',
        vehicleYear: v.year, vehicleMake: v.make, vehicleModel: v.model, vehicleEngine: v.engine }),
    }).then(async r => ({ status: r.status, text: await r.text() }))
    const review = (cookie: string, body: unknown) => fetch(`${BASE}/api/admin/cached-diagnostics`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(async r => ({ status: r.status, json: await r.json().catch(() => ({})) as Record<string, unknown> }))

    const hA = await truck(founder.cookie, vA)
    check('truck route: a coded lookup on a known vehicle is served from the library', hA.status === 200 && hA.text.includes('ZZLIB SEEDED ANSWER ALPHA'), `${hA.status} ${hA.text.slice(0, 80)}`)
    const hB = await truck(founder.cookie, vB)
    check('truck route: the same code on another vehicle gets that vehicle\'s answer, not the first one', hB.status === 200 && hB.text.includes('ZZLIB SEEDED ANSWER BETA') && !hB.text.includes('ALPHA'), hB.text.slice(0, 80))
    const { data: hitRow } = await svc.from('hd_cached_diagnostics').select('search_count, last_accessed').eq('id', idA).single()
    check('truck route: the hit is counted on the served row', (hitRow?.search_count ?? 0) >= 2, JSON.stringify(hitRow))

    // The review route: founder only, status read back.
    const out = await review('', { action: 'review', id: idA, status: 'verified' })
    const nf = await review((await openSession(NON_FOUNDER)).cookie, { action: 'review', id: idA, status: 'verified' })
    const { data: still } = await svc.from('hd_cached_diagnostics').select('review_status').eq('id', idA).single()
    check('review route: 403 signed out and for a non-founder, and nothing changed', out.status === 403 && nf.status === 403 && still?.review_status === 'unreviewed', `${out.status} ${nf.status} ${still?.review_status}`)
    const bad = await review(founder.cookie, { action: 'review', id: idA, status: 'approved' })
    check('review route: an unknown status is refused', bad.status === 400, String(bad.status))
    const noText = await review(founder.cookie, { action: 'review', id: idA, status: 'corrected' })
    check('review route: a correction with no answer is refused', noText.status === 400, String(noText.status))

    const corrected = 'ZZLIB CORRECTED ANSWER ALPHA - the harness chafes at the frame rail; repair it there.'
    const cr = await review(founder.cookie, { action: 'review', id: idA, status: 'corrected', corrected_html: corrected, review_note: 'ZZLIB test' })
    const ent = cr.json.entry as Record<string, unknown> | undefined
    check('review route: a correction is saved and the status is read back from the column',
      cr.status === 200 && ent?.review_status === 'corrected' && ent?.corrected_html === corrected && ent?.reviewed_by === FOUNDER && !!ent?.reviewed_at, `${cr.status} ${JSON.stringify(ent)?.slice(0, 160)}`)
    const { data: orig } = await svc.from('hd_cached_diagnostics').select('result_html').eq('id', idA).single()
    check('review route: the model\'s original answer is kept', orig?.result_html === ansA)
    const hC = await truck(founder.cookie, vA)
    check('truck route: the corrected answer is served in place of the original', hC.text.includes('ZZLIB CORRECTED ANSWER ALPHA') && !hC.text.includes('SEEDED ANSWER ALPHA'), hC.text.slice(0, 80))

    // LD rows: a correction must keep the JSON shape the screen parses.
    const baseLd = 'ld-p0420-2020-zzlib-smoke'
    const idLd = await seed({ ...libraryKeys(baseLd), suite: 'ld', alarm_code: 'P0420', result_html: JSON.stringify({ code: 'P0420', name: 'ZZLIB' }) })
    const ldBad = await review(founder.cookie, { action: 'review', id: idLd, status: 'corrected', corrected_html: 'not json' })
    const ldOk  = await review(founder.cookie, { action: 'review', id: idLd, status: 'corrected', corrected_html: JSON.stringify({ code: 'P0420', name: 'ZZLIB fixed' }) })
    check('review route: an LD correction that is not the JSON shape is refused; one that is, is saved', ldBad.status === 400 && ldOk.status === 200, `${ldBad.status} ${ldOk.status}`)

    // Rejected: not served. The route answers fresh (one AI call) and leaves the row alone.
    const rj = await review(founder.cookie, { action: 'review', id: idB, status: 'rejected', review_note: 'ZZLIB test' })
    check('review route: rejected is saved and read back', rj.status === 200 && (rj.json.entry as Record<string, unknown>)?.review_status === 'rejected')
    const hR = await truck(founder.cookie, vB)
    check('truck route: a rejected entry is not served (a fresh answer comes back instead)', hR.status === 200 && !hR.text.includes('ZZLIB SEEDED ANSWER BETA') && hR.text.trim().length > 0, hR.text.slice(0, 80))
    const { data: rjRow } = await svc.from('hd_cached_diagnostics').select('result_html, review_status').eq('id', idB).single()
    check('truck route: the fresh answer did not overwrite the rejected entry', rjRow?.result_html === ansB && rjRow?.review_status === 'rejected')

    if (process.env.LIB_LIVE_MISS === '1') {
      const vC = { year: '2021', make: 'ZZLIB', model: 'Gamma', engine: 'DD15' }
      const baseC = truckBase('ZZLIB', 'SMOKE', '9999', '1', vC)
      const m1 = await truck(founder.cookie, vC)
      const { data: w } = await svc.from('hd_cached_diagnostics').select('id, base_key, vehicle_year, vehicle_make, vehicle_model, vehicle_engine, review_status, result_html').eq('cache_key', versionedCacheKey(baseC)).maybeSingle()
      if (w?.id) created.push(w.id)
      check('live miss: a coded lookup on a known vehicle is written to the library with its vehicle',
        m1.status === 200 && !!w && w.base_key === baseC && w.vehicle_year === '2021' && w.vehicle_model === 'Gamma' && w.review_status === 'unreviewed', JSON.stringify({ ...w, result_html: undefined }))
      const t0 = Date.now()
      const m2 = await truck(founder.cookie, vC)
      check('live miss: the second lookup is served back from the library', m2.status === 200 && !!w && m2.text.trim() === m1.text.trim(), `${Date.now() - t0} ms`)
    }
  } catch (e) {
    check('the run completed', false, e instanceof Error ? e.message : String(e))
  } finally {
    const { error } = await svc.from('hd_cached_diagnostics').delete().or('cache_key.like.truck-ZZLIB%,cache_key.like.ld-p0420-2020-zzlib%')
    const { count } = await svc.from('hd_cached_diagnostics').select('id', { count: 'exact', head: true }).or('cache_key.like.truck-ZZLIB%,cache_key.like.ld-p0420-2020-zzlib%')
    check(`cleanup: every ZZLIB row is gone (${created.length} created)`, !error && count === 0, error?.message ?? `left ${count}`)
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
