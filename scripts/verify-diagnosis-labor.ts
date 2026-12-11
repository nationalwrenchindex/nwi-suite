// npx tsx scripts/verify-diagnosis-labor.ts
//
// The labor an HD QuickWrench diagnosis STATES, as the hand-off bills it
// (parseDiagnosisLabor, src/lib/labor-estimate.ts), and the truck prompt's hours-only
// rule. Pure: no database, no network.
//
// The answer shapes are the prompts' own labor formats: the truck prompt's
// "Estimated Labor: [time range] hours" (src/lib/hd/truck-diagnostic.ts) and the reefer
// prompt's "Book Time / Mobile Field Time / Diagnostic fee" block
// (src/app/api/hd/quickwrench/route.ts). The "1.5-3.0 hours plus a 1.0 hour diagnostic
// fee" case is the one Brock reported from a 2018 Cascadia, Dec 2026.

import {
  parseDiagnosisLabor, parseLaborEstimate, rangeMidpoint, readLaborEstimate, toTenthHour, tenthsMidpoint,
} from '../src/lib/labor-estimate'
import { cardBilledPrefill } from '../src/lib/hd/labor-library'
import { TRUCK_SYSTEM_PROMPT } from '../src/lib/hd/truck-diagnostic'

let failures = 0
let passes = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) passes++
  else failures++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}
const j = (v: unknown) => JSON.stringify(v)

console.log('\nTenths')
check('2.25 rounds half up to 2.3', toTenthHour(2.25) === 2.3, String(toTenthHour(2.25)))
check('1.15 (stored 1.1499...) still rounds to 1.2', toTenthHour(1.15) === 1.2, String(toTenthHour(1.15)))
check('3.24 rounds to 3.2', toTenthHour(3.24) === 3.2, String(toTenthHour(3.24)))
check('a whole number stays whole', toTenthHour(5) === 5)
check('the midpoint of 1.5-3.0 is 2.3', tenthsMidpoint(1.5, 3.0) === 2.3, String(tenthsMidpoint(1.5, 3.0)))
check('the midpoint of 5.0-10.0 is 7.5', tenthsMidpoint(5, 10) === 7.5)

console.log('\nTruck: "Estimated Labor:" with a diagnostic fee on its own line')
{
  const answer = [
    'COMMON FIX:', 'Reseal the windshield.', '',
    'Estimated Labor: 1.5-3.0 hours', 'Diagnostic fee: 1.0 hour if applicable',
    'Always note that mobile repair may add 10 to 20 percent to standard shop times.',
  ].join('\n')
  const l = parseDiagnosisLabor(answer)
  check('bills the midpoint in tenths, 2.3 - not the old fixed 1.5, not the fee\'s 1.0',
    l.mobile?.suggested === 2.3 && l.book?.suggested === 2.3, j(l.mobile))
  check('and carries the stated range for the ESTIMATED mark', l.mobile?.low === 1.5 && l.mobile?.high === 3.0, j(l.mobile))
}

console.log('\nReefer: Book Time and a ranged Mobile Field Time')
{
  const answer = [
    'Book Time: 2.0 hours', 'Mobile Field Time: 2.5 to 2.75 hours', 'Diagnostic fee: 1.0 hour',
    'Refrigeration recovery and recharge: 1.75 hours', 'Road call fee: 0.5 to 1.0 hour',
  ].join('\n')
  const l = parseDiagnosisLabor(answer)
  check('book is 2.0', l.book?.suggested === 2.0, j(l.book))
  check('mobile is the midpoint of 2.5-2.75 in tenths, 2.6', l.mobile?.suggested === 2.6, j(l.mobile))
}

console.log('\nNothing is invented')
{
  check('an answer with no labor line states no hours',
    j(parseDiagnosisLabor('ALARM MEANING:\nHigh head pressure.\n')) === j({ book: null, mobile: null }))
  check('a diagnostic fee alone is NOT the job\'s labor',
    j(parseDiagnosisLabor('Diagnostic fee: 1.0 hour')) === j({ book: null, mobile: null }))
  check('a road call fee alone is NOT the job\'s labor',
    j(parseDiagnosisLabor('Road call fee: 0.5 to 1.0 hour')) === j({ book: null, mobile: null }))
  check('a label with no number states no hours',
    j(parseDiagnosisLabor('Estimated Labor: see OEM labor guide')) === j({ book: null, mobile: null }))
}

console.log('\nFormatting the model may add')
{
  check('a bulleted label is read', parseDiagnosisLabor('- Estimated Labor: 3 hours').mobile?.suggested === 3)
  check('an emphasised label is read', parseDiagnosisLabor('**Book Time:** 1.2 hours').book?.suggested === 1.2)
  check('a mid-sentence mention is NOT a label',
    parseDiagnosisLabor('Allow extra over the estimated labor: 4 hours is common.').mobile === null)
}

console.log('\nThe truck prompt gives hours, never dollars')
check('no "$[rate]/hr" line', !TRUCK_SYSTEM_PROMPT.includes('$[rate]') && !TRUCK_SYSTEM_PROMPT.includes('[calculated range]'))
check('states the hours-only rule', TRUCK_SYSTEM_PROMPT.includes('NEVER STATE A LABOR RATE OR A DOLLAR AMOUNT'))
check('keeps the "Estimated Labor: [time range] hours" line the parser reads',
  TRUCK_SYSTEM_PROMPT.includes('Estimated Labor: [time range] hours'))

console.log('\nTenths everywhere (the shared range rule, LD and HD)')
{
  check('rangeMidpoint is tenths: 2.5-4.0 -> 3.3', rangeMidpoint(2.5, 4) === 3.3, String(rangeMidpoint(2.5, 4)))
  check('an LD DTC range starts in tenths: "2.5 - 4.0 hours" -> 3.3', parseLaborEstimate('2.5 - 4.0 hours')?.suggested === 3.3)
  check('a single AI figure is kept to a tenth: "1.15 hours" -> 1.2', parseLaborEstimate('1.15 hours')?.suggested === 1.2)
  check('the HD labor-card pick pre-fills in tenths: 2.5-3.25 -> "2.9"', cardBilledPrefill(2.5, 3.25).value === '2.9', cardBilledPrefill(2.5, 3.25).value)
  check('a saved estimate keeps the figure it was saved at (never re-rounded)',
    readLaborEstimate({ low: 2.5, high: 4, suggested: 3.25 })?.suggested === 3.25)
}

console.log(`\n${passes} passed, ${failures} failed`)
if (failures) process.exit(1)
