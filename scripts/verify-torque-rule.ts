// verify-torque-rule.ts - the one torque rule, HD and LD, and its wheel carve-out.
//
//   npx tsx scripts/verify-torque-rule.ts
//
// Brock, Dec 19, 2026 (lib/hd/torque-rule): a published torque figure or range is
// acceptable in an AI answer; an inferred or generalized one never is. Anything that
// holds a wheel on stays exact-or-check-the-manual - no range - in BOTH products. The
// carve-out is for AI answers only: the curated Trailer Systems table prints wheel lug
// nuts at 450-500 ft-lbs and MUST NOT change.

import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import {
  HD_TORQUE_RULE, WHEEL_TORQUE_CARVE_OUT, isWheelFastener, stripWheelTorqueRanges,
} from '../src/lib/hd/torque-rule'
import { LD_TORQUE_RULE, TORQUE_SERVICE_MANUAL, findTorqueRanges, isGenericTorque } from '../src/lib/ld-torque-rule'
import { stripUnsourcedTorque, findTorqueFigures } from '../src/lib/hd/torque-sourced'
import { TRUCK_SYSTEM_PROMPT } from '../src/lib/hd/truck-diagnostic'
import { WIRING_TORQUE_ROWS } from '../src/lib/hd/trailer/wiring-torque'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const src = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8')

// 1. One wording, both products.
check('HD and LD both carry the wheel carve-out, word for word',
  HD_TORQUE_RULE.includes(WHEEL_TORQUE_CARVE_OUT) && LD_TORQUE_RULE.includes(WHEEL_TORQUE_CARVE_OUT))
check('both say a published range is acceptable and an invented one is not',
  [HD_TORQUE_RULE, LD_TORQUE_RULE].every(r => /A published range is acceptable; an invented one is not/.test(r)))
check('both forbid an inferred, estimated or generalized figure',
  [HD_TORQUE_RULE, LD_TORQUE_RULE].every(r => /NEVER state a torque figure you inferred, estimated or generalized/.test(r)))
check('neither rule text contains a torque range itself', findTorqueRanges(HD_TORQUE_RULE + LD_TORQUE_RULE).length === 0)
check('the truck prompt (truck + trailer typed jobs) carries the HD rule', TRUCK_SYSTEM_PROMPT.includes(HD_TORQUE_RULE))
check('the reefer route sends the HD rule', /\$\{HD_TORQUE_RULE\}/.test(src('src/app/api/hd/quickwrench/route.ts')))
check('LD no longer has its own exact-or-nothing wording', !/EXACT OR NOTHING/.test(LD_TORQUE_RULE))

// 2. The wheel test.
const wheels = ['lug nuts', 'Wheel Lug Nuts', 'wheel studs', 'the hub nut', 'axle nut', 'spindle nut', 'Retorque the wheel']
const notWheels = ['caliper bracket bolts', 'EGR valve mounting bolts', 'steering wheel nut', 'condenser fan wheel set screw', 'flywheel bolts', 'U-bolts']
check('every wheel fastener is recognized', wheels.every(isWheelFastener), wheels.filter(w => !isWheelFastener(w)).join(', '))
check('nothing else is', notWheels.every(w => !isWheelFastener(w)), notWheels.filter(isWheelFastener).join(', '))

// 3. On the way out (HD answers).
const hdAnswer = [
  'COMMON FIX:',
  '1. Torque the wheel lug nuts to 450-500 ft-lbs in a star pattern.',
  '2. Torque the brake chamber mounting nuts to 90-100 ft-lbs.',
  '3. Torque the EGR valve mounting bolts to 18-22 ft-lbs. Torque the hub nut to 300 to 350 ft. lbs.',
].join('\n')
const out = stripWheelTorqueRanges(hdAnswer)
check('a wheel range in an AI answer is replaced', !/450-500/.test(out) && /lug nuts to the exact spec \(check the service manual\)/.test(out), out.split('\n')[1])
check('a non-wheel published range is kept', /90-100 ft-lbs/.test(out) && /18-22 ft-lbs/.test(out))
check('a wheel range in the second sentence of a line is replaced, the first kept', /18-22 ft-lbs\. Torque the hub nut to the exact spec/.test(out), out.split('\n')[3])
check('an exact wheel figure passes', stripWheelTorqueRanges('Torque lug nuts to 475 ft-lbs.') === 'Torque lug nuts to 475 ft-lbs.')
check('a voltage range is never touched', stripWheelTorqueRanges('Wheel speed sensor reads 400-480VAC? No: 0.2-2.0 VAC at the wheel.') === 'Wheel speed sensor reads 400-480VAC? No: 0.2-2.0 VAC at the wheel.')
// Dec 30, 2026: the routes now call stripUnsourcedTorque, which runs this same wheel strip
// FIRST (asserted here) - the four reefer and three truck answers are counted in section 5.
// The reefer route's final return keeps the wheel strip itself (it also wraps a verified row).
check('stripUnsourcedTorque runs the unchanged wheel strip first',
  /const wheelSafe = stripWheelTorqueRanges\(String\(text \?\? ''\)\)/.test(src('src/lib/hd/torque-sourced.ts')))
check('the reefer route: 4 answers through stripUnsourcedTorque, the final return through the wheel strip',
  (src('src/app/api/hd/quickwrench/route.ts').match(/stripUnsourcedTorque\(/g) ?? []).length === 4
  && (src('src/app/api/hd/quickwrench/route.ts').match(/stripWheelTorqueRanges\(filterCrossReferences\(/g) ?? []).length === 1)
check('the truck route: fresh, fallback and cached answers through stripUnsourcedTorque',
  (src('src/app/api/hd/truck-diagnostic/route.ts').match(/stripUnsourcedTorque\(/g) ?? []).length === 3)

// 4. The curated table is NOT an AI answer and does not change.
const lug = WIRING_TORQUE_ROWS.find(r => r.component === 'Wheel Lug Nuts')
check('Trailer Systems still prints wheel lug nuts at 450-500 ft-lbs', lug?.value === '450-500' && lug?.units === 'ft-lbs', JSON.stringify({ value: lug?.value, units: lug?.units }))
check('the Trailer Systems data file does not import the torque rule',
  !/torque-rule/.test(src('src/lib/hd/trailer/wiring-torque.ts')))


// 5. HD: a figure the model was not given never prints (Dec 30, 2026, lib/hd/torque-sourced).
// Brock: "on torque spec in HD i would say make sure it doesnt invent, if it dont knwo dont
// say." Brock's own reefer figures, written into the prompt, must survive.
console.log('\n5. HD torque on the way out: given, or the service manual')
const REEFER = src('src/app/api/hd/quickwrench/route.ts').replace(/\r\n/g, '\n')
const TRUCK  = src('src/app/api/hd/truck-diagnostic/route.ts').replace(/\r\n/g, '\n')
const LD_FREE_TEXT = `to the exact spec (${TORQUE_SERVICE_MANUAL.toLowerCase()})`
// Every hard-coded torque figure in the HD prompts, found by scan - a new one is listed here
// the day it is written, and this check fails until it is.
const BROCK = ['50 ft-lbs', '18-22 ft-lbs', '20-24 ft-lbs', '15-18 ft-lbs']
const hdPromptFiles = ['src/app/api/hd/quickwrench/route.ts', 'src/lib/hd/truck-diagnostic.ts', 'src/lib/hd/typed-job-prompts.ts', 'src/lib/gemini/formatter.ts']
const inPrompts = hdPromptFiles.flatMap(f => findTorqueFigures(src(f)))
check(`the HD prompts carry exactly Brock's 4 figures (${inPrompts.join(', ')})`,
  inPrompts.length === BROCK.length && BROCK.every(b => inPrompts.includes(b)))
check('ALTERNATOR PULLEY TORQUE 50 ft-lbs is in the reefer prompt', /ALTERNATOR PULLEY TORQUE: 50 ft-lbs\./.test(REEFER))
check('EGR TORQUE SPECS 18-22 / 20-24 / 15-18 ft-lbs are in the reefer prompt',
  /EGR TORQUE SPECS: Valve mounting bolts: 18-22 ft-lbs\. Cooler block fasteners: 20-24 ft-lbs\. Pipe flange nuts: 15-18 ft-lbs\./.test(REEFER))
// The reefer prompt is a route-file constant (a route may not export it), so the route's
// own source stands in for it as the "given" text: the template's figures are its figures.
const given = [REEFER]
for (const line of [
  'Torque the alternator pulley nut to 50 ft-lbs. Do not over-torque.',
  'Torque the EGR valve mounting bolts to 18-22 ft-lbs in a star pattern.',
  'Cooler block fasteners: 20-24 ft-lbs.',
  'Pipe flange nuts to 15-18 ft-lbs.',
  'EGR valve bolts 18 to 22 ft. lbs.',                    // Brock's figure in the model's words
  'Alternator pulley nut: 50 ft-lbs (68 Nm).',             // with a conversion beside it
]) check(`Brock's figure survives: "${line}"`, stripUnsourcedTorque(line, given) === line, stripUnsourcedTorque(line, given))
// The Telluride evidence (Dec 29 report, HD typed job, two runs, two answers).
const tel1 = '15. Torque the valve cover bolts in a crisscross pattern in two steps: initial pass to 3.6 to 4.3 lb-ft (4.9 to 5.9 Nm), and final pass to 7.2 to 8.7 lb-ft (9.8 to 11.8 Nm).'
const tel2 = '15. Install and torque all valve cover retaining bolts in a crisscross pattern starting from the center outward to 4 ft-lbs (5.4 N·m).'
const t1 = stripUnsourcedTorque(tel1, given), t2 = stripUnsourcedTorque(tel2, given)
check('Telluride run 1: both invented figures print as the service manual, LD\'s words',
  findTorqueFigures(t1).length === 0 && t1 === `15. Torque the valve cover bolts in a crisscross pattern in two steps: initial pass ${LD_FREE_TEXT}, and final pass ${LD_FREE_TEXT}.`, t1)
check('Telluride run 2: the 4 ft-lbs and its conversion go together', t2 === `15. Install and torque all valve cover retaining bolts in a crisscross pattern starting from the center outward ${LD_FREE_TEXT}.`, t2)
// The two shapes the Dec 30 re-run printed: the lead-in goes with the figure, so it reads.
for (const [line, want] of [
  ["17. Tighten valve cover bolts in a crisscross sequence starting from the center outward to the manufacturer's published torque spec of 4 ft-lbs (5.4 N·m).",
   `17. Tighten valve cover bolts in a crisscross sequence starting from the center outward ${LD_FREE_TEXT}.`],
  ['14. Tighten valve cover bolts in a crisscross sequence to published torque figure of 4 ft-lbs (5.4 N·m).',
   `14. Tighten valve cover bolts in a crisscross sequence ${LD_FREE_TEXT}.`],
  ['15. Torque valve cover perimeter bolts in a crisscross pattern to Kia published torque specification of 7.2 to 8.7 lb-ft.',
   `15. Torque valve cover perimeter bolts in a crisscross pattern ${LD_FREE_TEXT}.`],
]) check(`a "published spec of N" lead-in is replaced with the figure: "${line.slice(0, 50)}..."`, stripUnsourcedTorque(line, given) === want, stripUnsourcedTorque(line, given))
check('a figure picked out of Brock\'s range is the model\'s, not his', stripUnsourcedTorque('EGR valve bolts to 20 ft-lbs.', given) === `EGR valve bolts ${LD_FREE_TEXT}.`)
// Everything LD would have replaced, HD now replaces (LD's own test decides what that is).
const ldWouldReplace: Array<[string, string]> = [
  ['typically 25 ft-lbs', 'Caliper bolts'], ['approx. 30 Nm', 'Thermostat housing bolts'], ['~8 ft-lbs', 'Valve cover bolts'],
  ['about 40 ft-lbs', 'Compressor mount bolts'], ['450-500 ft-lbs', 'Wheel lug nuts'], ['80 to 100 ft. lbs', 'Wheel studs'],
]
const leaks = ldWouldReplace.filter(([spec, part]) => {
  if (!isGenericTorque(spec, part)) return true                          // the fixture must be one LD replaces
  const out = stripUnsourcedTorque(`Torque the ${part.toLowerCase()} to ${spec}.`, given)
  return findTorqueFigures(out).length > 0
})
check(`every figure LD would replace is replaced on HD (${ldWouldReplace.length} shapes)`, leaks.length === 0, JSON.stringify(leaks))
check('the wheel carve-out is unchanged: a wheel range gets the same words as before',
  stripUnsourcedTorque('Torque the lug nuts to 450-500 ft-lbs.', given) === stripWheelTorqueRanges('Torque the lug nuts to 450-500 ft-lbs.'))
const notTorque = 'Charge 12 lbs in the system. Discharge 150-250 psi. Battery 13.8V. Supply 400-480VAC. Box at 34°F. Belt deflection 0.5 in.'
check('voltage, pressure, weight, temperature and length are never touched', stripUnsourcedTorque(notTorque, given) === notTorque, stripUnsourcedTorque(notTorque, given))
check('the user turn counts as given (a figure the tech typed is not invented)',
  stripUnsourcedTorque('Retorque to 35 ft-lbs as you said.', [REEFER, 'Symptom/Question: I torqued it to 35 ft-lbs']) === 'Retorque to 35 ft-lbs as you said.')

// Every HD AI answer leaves through it. Run against master's wording too: it must FAIL there.
function routeLeaks(reefer: string, truck: string): string[] {
  const out: string[] = []
  const r = (re: RegExp) => (reefer.match(re) ?? []).length, t = (re: RegExp) => (truck.match(re) ?? []).length
  if (r(/stripUnsourcedTorque\(filterCrossReferences\(analysis\)\.text, \[ELECTRICAL_SYSTEM_PROMPT, userPrompt\]\)/g) !== 1) out.push('reefer electrical')
  if (r(/stripUnsourcedTorque\(filterCrossReferences\(jobText\)\.text, \[typedJobSearchDirective\('reefer'\), SYSTEM_PROMPT, jobPrompt\]\)/g) !== 1) out.push('reefer typed job')
  if (r(/stripUnsourcedTorque\(filterCrossReferences\(cached\.result_html\)\.text, givenToModel\)/g) !== 1) out.push('reefer cached')
  if (r(/analysis\s*=\s*stripUnsourcedTorque\(aiText, givenToModel\)/g) !== 1) out.push('reefer fresh')
  if (r(/analysis\s*=\s*aiText\b/g) !== 0) out.push('reefer: an unsanitized aiText assignment')
  if (t(/stripUnsourcedTorque\(filterCrossReferences\((?:cached\.result_html|pick\.html|formatted\.trim\(\)|t)\)\.text, givenToModel\)/g) !== 3) out.push('truck fresh/fallback/cached')
  if (t(/stripWheelTorqueRanges\(filterCrossReferences\(/g) !== 0) out.push('truck: an answer with the wheel strip only')
  if (!/const givenToModel = \[searchDirective, systemPrompt, truckUserPrompt\]/.test(truck)) out.push('truck: what the model is given')
  return out
}
const nowLeaks = routeLeaks(REEFER, TRUCK)
check('every HD AI answer (reefer: electrical, typed job, cached, fresh; truck: fresh, fallback, cached) leaves through stripUnsourcedTorque',
  nowLeaks.length === 0, nowLeaks.join(', '))
let masterReefer = '', masterTruck = ''
try {
  masterReefer = execSync('git show b6139371:src/app/api/hd/quickwrench/route.ts', { cwd: join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r\n/g, '\n')
  masterTruck  = execSync('git show b6139371:src/app/api/hd/truck-diagnostic/route.ts', { cwd: join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r\n/g, '\n')
} catch { /* reported below */ }
const masterLeaks = masterReefer && masterTruck ? routeLeaks(masterReefer, masterTruck) : []
const onMaster = !!masterReefer && !/stripUnsourcedTorque/.test(masterReefer)
check('the Dec 29 wording (b6139371, master before this change) FAILS the same check (it can fail)', onMaster && masterLeaks.length >= 7,
  `b6139371: ${masterLeaks.length} leaks - ${masterLeaks.join(', ')}`)
check('and on b6139371 the Telluride figure reached the screen (wheel strip only)', stripWheelTorqueRanges(tel1) === tel1)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
