// verify-typed-job-followups.ts - the Dec 19, 2026 follow-ups to HD typed jobs.
//
//   npx tsx scripts/verify-typed-job-followups.ts
//
// What is checked here is what a pure test can check: the route time limits, the
// snapshot a typed job becomes (its safety warnings reach the work order banner), the
// formatter's Special Tools fallback, and the Trailer Systems placement. The screens
// themselves - the truck and trailer tabs, the box above the library, the banner on a
// work order - are asserted against rendered HTML by the smoke suite (flow Ht).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { typedJobSnapshot, readTypedJobSnapshots } from '../src/lib/hd/typed-job'
import { safetyBannerBlocks } from '../src/lib/hd/qw-analysis'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const src = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8')

// 2.1 The time limits.
const limit = (rel: string) => Number((src(rel).match(/export const maxDuration = (\d+)/) ?? [])[1])
check('the reefer route (typed jobs, diagnoses) is allowed 300s', limit('src/app/api/hd/quickwrench/route.ts') === 300)
check('the truck route (truck and trailer typed jobs) is allowed 300s', limit('src/app/api/hd/truck-diagnostic/route.ts') === 300)
check('300 matches the longest route already in the app', limit('src/app/api/social/generate-images/route.ts') === 300)

// 2.7 The snapshot.
const answer = [
  'ALARM MEANING:', 'Brake chamber replacement.', '',
  'COMMON FIX:', '1. Chock the wheels.', '2. Cage the spring brake with its caging bolt.', '',
  'SAFETY WARNINGS:', 'Spring brake chambers hold a compressed power spring. CAGE THE SPRING BRAKE before removing the chamber.', '',
].join('\n')
const snap = typedJobSnapshot({ line_id: 'l-1', job: 'Replace spring brake chamber', equipment: 'trailer', answer, manufacturer: 'Utility', model: ' 3000R ' })
check('a trailer job is saved under the truck tool (196 allows reefer|truck|electrical)', snap.tool === 'truck')
check('and says it is a trailer job', snap.symptom === 'Trailer job: Replace spring brake chamber', snap.symptom)
check('the whole answer is kept, safety section included', snap.analysis === answer)
check('manufacturer and model trimmed', snap.manufacturer === 'Utility' && snap.model === '3000R')
check('a reefer job stays reefer', typedJobSnapshot({ line_id: 'x', job: 'j', equipment: 'reefer', answer }).tool === 'reefer')
const banner = safetyBannerBlocks([{ analysis: snap.analysis, job_number: null }], {})
check('the work order banner renders the caging block from that snapshot',
  banner.length > 0 && /cage the spring brake/i.test(banner.map(b => b.text).join(' ')), JSON.stringify(banner.map(b => b.label)))
const read = readTypedJobSnapshots([snap, { tool: 'trailer', analysis: 'x' }, { tool: 'truck', analysis: '  ' }, null, 'junk'])
check('the hand-off is read defensively: only well-formed snapshots survive', read.length === 1 && read[0].line_id === 'l-1', JSON.stringify(read.map(r => r.tool)))
check('readTypedJobSnapshots of nothing is empty', readTypedJobSnapshots(undefined).length === 0)
const form = src('src/app/hd/quotes/QuoteForm.tsx')
check('the quote form saves them only for lines still on the quote, after the quote is created',
  /onQuote\.has\(s\.form_line_id\)/.test(form) && /\/api\/hd\/diagnostic-snapshots/.test(form))

// 2.8 The multimeter.
const fmt = src('src/lib/gemini/formatter.ts')
check('the Special Tools fallback no longer adds a digital multimeter', !/multimeter only/i.test(fmt) && /Standard hand tools only/.test(fmt))

// 2.4 / 2.6 in source (the rendered order is smoke Ht's).
const qw = src('src/app/hd/quickwrench/page.tsx')
check('Add is disabled while a job is in flight', /disabled=\{inFlight\}/.test(qw) && /const inFlight = mine\.some\(j => j\.status === 'loading'\)/.test(qw))
check('the loading row has a spinner and a skeleton', /data-testid="hd-typed-job-loading"/.test(qw) && /animate-pulse/.test(qw))
const trailerTab = qw.slice(qw.indexOf("activeTab === 'trailer' &&"), qw.indexOf("activeTab === 'abs' &&"))
check('on the trailer tab the typed-job box comes before the reference library',
  trailerTab.indexOf('<TypedJobsPanel') >= 0 && trailerTab.indexOf('<TypedJobsPanel') < trailerTab.indexOf('<TrailerSystemsPanel'))
check('the typed-job prompts file is unchanged in its trailer wording (2.2 approved as written)',
  /CAGE THE SPRING BRAKE with its caging bolt/.test(src('src/lib/hd/typed-job-prompts.ts')))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
