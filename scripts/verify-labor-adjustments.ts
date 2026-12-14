// verify-labor-adjustments.ts - the AI-vs-billed labor record (lib/labor-adjustments).
//
//   npx tsx scripts/verify-labor-adjustments.ts
//
// Pure: planLaborAdjustments decides the rows; the route writes them. The estimate
// fixture is built by the real parser (parseLaborEstimate / normaliseGuide), never an
// assumed shape. The live write is proved by smoke flow Lj.

import { planLaborAdjustments, isOverride, LABOR_ADJUSTMENT_EXCLUDED_USERS } from '../src/lib/labor-adjustments'
import { normaliseGuide } from '../src/lib/tech-guide'
import { parseLaborEstimate } from '../src/lib/labor-estimate'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const REAL = '11111111-2222-3333-4444-555555555555'
const DEMO = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const guideEst = normaliseGuide({ hours_low: 1, hours_high: 2, parts: [] }).labor_estimate   // suggested 1.5
const dtcEst = parseLaborEstimate('2.5 - 4.0 hours mobile labor')                             // suggested 3.3
const ctx = (userId: string) => ({
  userId, suite: 'ld' as const, source: 'quickwrench', documentType: 'quote' as const, documentId: 'q-1',
  vehicle: { year: '2018', make: 'Ford', model: 'F-150', engine: 'N/A', vin: '1FTEW1E50JFA00000' },
})

check('fixtures came from the real parsers', guideEst?.suggested === 1.5 && dtcEst?.suggested === 3.3, `${guideEst?.suggested} / ${dtcEst?.suggested}`)

const jobs = [
  { key: 'typed:regulator', description: 'Replace driver window regulator', billed_hours: 2.2, labor_estimate: guideEst },  // raised
  { key: 'diag:p0420',      description: 'P0420 catalyst',                  billed_hours: 3.0, labor_estimate: dtcEst },    // lowered
  { key: 'typed:accepted',  description: 'Accepted as suggested',           billed_hours: 1.5, labor_estimate: guideEst },  // not adjusted
  { key: 'brakes:pads',     description: 'Front pads (catalog hours)',      billed_hours: 1.8, labor_estimate: null },      // no AI figure
]

const real = planLaborAdjustments(jobs, ctx(REAL))
check('a real account: exactly the 2 overridden lines are recorded', real.rows.length === 2 && real.overrides === 2 && real.skipped === null,
  JSON.stringify(real.rows.map(r => r.job_key)))
const up = real.rows.find(r => r.job_key === 'typed:regulator')
check('raised: AI 1.5 (1.0-2.0) and billed 2.2, with description and vehicle',
  !!up && up.ai_suggested === 1.5 && up.ai_low === 1 && up.ai_high === 2 && up.billed_hours === 2.2 &&
  up.job_description === 'Replace driver window regulator' && up.vehicle_make === 'Ford' && up.vehicle_model === 'F-150' && up.vin === '1FTEW1E50JFA00000',
  JSON.stringify(up))
const down = real.rows.find(r => r.job_key === 'diag:p0420')
check('lowered: AI 3.3 (2.5-4.0) and billed 3.0', !!down && down.ai_suggested === 3.3 && down.billed_hours === 3, JSON.stringify(down))
check('"N/A" engine is stored as nothing, not as text', up?.vehicle_engine === null)
check('a line billed at the suggestion is not recorded', !real.rows.some(r => r.job_key === 'typed:accepted'))
check('a line with no AI figure is not recorded', !real.rows.some(r => r.job_key === 'brakes:pads'))

const demo = planLaborAdjustments(jobs, ctx(DEMO))
check('the demo/smoke account 4a8c046f: nothing recorded, and it says why', demo.rows.length === 0 && demo.skipped === 'excluded account' && demo.overrides === 2,
  JSON.stringify(demo))
check('4a8c046f is on the exclusion list', LABOR_ADJUSTMENT_EXCLUDED_USERS.has(DEMO))

check('isOverride: a hair of float noise is not an override', !isOverride(1.5000000001, guideEst))
check('isOverride: 0.1 h is', isOverride(1.6, guideEst))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
