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
import { join } from 'node:path'
import {
  HD_TORQUE_RULE, WHEEL_TORQUE_CARVE_OUT, isWheelFastener, stripWheelTorqueRanges,
} from '../src/lib/hd/torque-rule'
import { LD_TORQUE_RULE, findTorqueRanges } from '../src/lib/ld-torque-rule'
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
check('the reefer route strips wheel ranges from every answer it returns (typed job, cached, fresh, electrical)',
  (src('src/app/api/hd/quickwrench/route.ts').match(/stripWheelTorqueRanges\(filterCrossReferences\(/g) ?? []).length === 4)
check('the truck route strips wheel ranges from fresh, fallback and cached answers',
  (src('src/app/api/hd/truck-diagnostic/route.ts').match(/stripWheelTorqueRanges\(/g) ?? []).length === 3)

// 4. The curated table is NOT an AI answer and does not change.
const lug = WIRING_TORQUE_ROWS.find(r => r.component === 'Wheel Lug Nuts')
check('Trailer Systems still prints wheel lug nuts at 450-500 ft-lbs', lug?.value === '450-500' && lug?.units === 'ft-lbs', JSON.stringify({ value: lug?.value, units: lug?.units }))
check('the Trailer Systems data file does not import the torque rule',
  !/torque-rule/.test(src('src/lib/hd/trailer/wiring-torque.ts')))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
