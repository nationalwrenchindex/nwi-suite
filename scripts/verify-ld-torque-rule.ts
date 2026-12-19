// verify-ld-torque-rule.ts - no generic torque range survives in any LD prompt.
//
//   npx tsx scripts/verify-ld-torque-rule.ts
//
// Brock, Dec 14, 2026: "there are no generics when it comes to torquing a wheel lug
// nut, just right and wrong." The LD tech-guide prompt taught the model ranges
// ("Passenger cars 80-100 ft-lbs, light trucks/SUVs 100-130 ft-lbs ...") and it handed
// them back as specs on every job. This proves:
//   1. the detector CAN fail: it finds every range in the lines that were removed;
//   2. the tech-guide prompt as SENT (system + user turn, catalog and typed job) has no
//      torque range, no "typical" lug figure, and carries LD_TORQUE_RULE;
//   3. the DTC and symptom-diagnosis prompts (route source - the prompt IS that text)
//      have no torque range and carry LD_TORQUE_RULE;
//   4. what comes BACK is cleaned: a range or "typical" spec becomes the service-manual
//      instruction, an exact figure is kept, a range inside a step is replaced;
//   5. the AI's hours arrive as a range -> midpoint, marked ESTIMATED; no figure -> 0.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SYSTEM_PROMPT, buildTechGuideUserMessage, normaliseGuide } from '../src/lib/tech-guide'
import {
  LD_TORQUE_RULE, TORQUE_SERVICE_MANUAL, findTorqueRanges, isGenericTorque, sanitizeTorqueSpec, stripGenericTorque,
} from '../src/lib/ld-torque-rule'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

// 1. The detector can fail: the exact lines removed from lib/tech-guide.ts on Dec 14.
const REMOVED = [
  '- Lug nut torque is vehicle-specific — always torque to spec (typical range 80–120 ft-lbs for passenger, 100–140 ft-lbs for trucks/SUVs). Retorque after 50 miles.',
  '- Torque specs for lug nuts: Passenger cars 80-100 ft-lbs, light trucks/SUVs 100-130 ft-lbs, full-size pickups 120-150 ft-lbs. Always confirm vehicle-specific spec.',
]
const removedHits = REMOVED.flatMap(findTorqueRanges)
check('the detector finds all 5 ranges in the removed lines (it can fail)', removedHits.length === 5, JSON.stringify(removedHits))
check('and a lone exact figure is not a range', findTorqueRanges('Torque to 140 ft-lbs').length === 0)

// 2. The tech-guide prompt as sent.
const vehicle = '2018 Ford F-150 5.0L V8'
const sent = [
  SYSTEM_PROMPT,
  buildTechGuideUserMessage(vehicle, { name: 'Tire Rotation', categoryLabel: 'Tires & Wheels' }),
  buildTechGuideUserMessage(vehicle, { name: 'replace both front tires and torque the lugs', typed: true }),
].join('\n')
check('the tech-guide prompt as sent has no torque range', findTorqueRanges(sent).length === 0, JSON.stringify(findTorqueRanges(sent)))
check('no "typical" lug figure and no vehicle-class figure',
  !/typical range|passenger cars? \d|light trucks?\/suvs? \d|pickups? \d/i.test(sent))
check('the tech-guide prompt carries the published-or-manual rule with the wheel carve-out', SYSTEM_PROMPT.includes(LD_TORQUE_RULE))
check('and says lug nut torque has no generic figure', /There is no generic lug nut torque/.test(SYSTEM_PROMPT))
check('it asks for hours only - never a dollar figure', /HOURS ONLY - never a labor rate, a price, a cost or any dollar amount/.test(SYSTEM_PROMPT))
check('and never a part number', /never invent one/.test(SYSTEM_PROMPT))

// 3. The DTC and symptom-diagnosis prompts.
for (const rel of ['src/app/api/quickwrench/dtc/[code]/route.ts', 'src/app/api/quickwrench/diagnose/route.ts']) {
  const src = readFileSync(join(__dirname, '..', rel), 'utf8')
  const prompt = src.slice(0, src.indexOf('function ', src.indexOf('SYSTEM_PROMPT')))
  check(`${rel}: no torque range in its prompt`, findTorqueRanges(prompt).length === 0, JSON.stringify(findTorqueRanges(prompt)))
  check(`${rel}: carries LD_TORQUE_RULE`, /\$\{LD_TORQUE_RULE\}/.test(prompt))
  check(`${rel}: its answers are cleaned (repair_steps through stripGenericTorque)`, /repair_steps:\s+asStrArr\(o\.repair_steps\)\.map\(stripGenericTorque\)/.test(src))
}

// 4. What comes back. Dec 19, 2026 (lib/hd/torque-rule): a published range is a correct
// answer EXCEPT for a wheel fastener. Corrected, not loosened: the Dec 14 assertions
// expected every range replaced, which was the rule then; Brock changed the rule.
const cases: Array<[string, string, boolean]> = [
  ['80-100 ft-lbs', 'Lug nuts', true], ['80 to 100 ft. lbs', 'Wheel studs', true], ['110–150 Nm', 'Hub nut', true],
  ['typically 100 ft-lbs', 'Caliper bolts', true], ['approx. 90 ft-lbs', 'Caliper bolts', true], ['to spec', 'Caliper bolts', true],
  ['', 'Caliper bolts', true], ['~100 ft-lbs', 'Caliper bolts', true],
  ['140 ft-lbs', 'Lug nuts', false], ['204 Nm', 'Axle nut', false], ['18 ft-lbs + 90 degrees', 'Head bolts', false],
  ['18-22 ft-lbs', 'EGR valve mounting bolts', false], ['80-100 ft-lbs', 'Caliper bracket bolts', false],
]
const wrong = cases.filter(([s, part, g]) => isGenericTorque(s, part) !== g)
check('generic vs printable, 13 shapes (a wheel range is generic, another range is not)', wrong.length === 0, JSON.stringify(wrong))
check('a wheel-fastener range prints the service-manual instruction', sanitizeTorqueSpec('80-100 ft-lbs', 'Lug nuts') === TORQUE_SERVICE_MANUAL)
check('a published range for another fastener prints as given', sanitizeTorqueSpec(' 18-22 ft-lbs ', 'Valve cover bolts') === '18-22 ft-lbs')
check('an exact spec prints as given', sanitizeTorqueSpec(' 150 ft-lbs ', 'Lug nuts') === '150 ft-lbs')
const step = stripGenericTorque('Install wheel and torque lug nuts to 80-100 ft-lbs in a star pattern')
check('a wheel range inside a step is replaced, reading as a sentence',
  step === 'Install wheel and torque lug nuts to the exact spec (check the service manual for this vehicle) in a star pattern', step)
check('a wheel range with no "to" before it still reads', stripGenericTorque('Lugs: 80-100 ft-lbs') === 'Lugs: to the exact spec (check the service manual for this vehicle)')
const mixed = stripGenericTorque('Torque the lug nuts to 80-100 ft-lbs. Torque the caliper bolts to 25-30 ft-lbs.')
check('only the wheel sentence loses its range', mixed === 'Torque the lug nuts to the exact spec (check the service manual for this vehicle). Torque the caliper bolts to 25-30 ft-lbs.', mixed)
check('a steering wheel or fan wheel is not a wheel fastener', stripGenericTorque('Torque the steering wheel nut to 30-40 ft-lbs') === 'Torque the steering wheel nut to 30-40 ft-lbs')

const g = normaliseGuide({
  kind: 'diagnostic',
  torque: [{ part: 'Lug nuts', spec: '100-130 ft-lbs' }, { part: 'Caliper bracket bolts', spec: '148 ft-lbs' }, { part: '', spec: '20 ft-lbs' }, { part: 'Caliper slide pins', spec: '20-25 ft-lbs' }],
  steps: ['Torque lugs to 100 to 140 ft lbs'], tools: [], warning: 'Retorque the wheel to 80-100 ft-lbs after 50 miles',
  hours_low: 1, hours_high: 2, parts: [{ name: 'Brake pads', qty: 1 }],
})
check('normaliseGuide: the lug-nut range spec becomes the service manual', g.torque[0]?.spec === TORQUE_SERVICE_MANUAL, JSON.stringify(g.torque))
check('normaliseGuide: the exact spec is kept', g.torque[1]?.spec === '148 ft-lbs')
check('normaliseGuide: a published range for a non-wheel part is kept', g.torque[2]?.spec === '20-25 ft-lbs', JSON.stringify(g.torque))
check('normaliseGuide: a torque entry with no part is dropped', g.torque.length === 3)
check('normaliseGuide: no wheel range in steps or warning', findTorqueRanges(g.steps.join(' ') + g.warning).length === 0, g.steps[0] + ' | ' + g.warning)
check('normaliseGuide: kind diagnostic carries through', g.kind === 'diagnostic')

// 5. Hours.
check('hours 1-2 start at 1.5, marked ESTIMATED with the range',
  g.hours === 1.5 && g.labor_estimate?.low === 1 && g.labor_estimate?.high === 2 && g.labor_estimate?.suggested === 1.5,
  JSON.stringify(g.labor_estimate))
const g2 = normaliseGuide({ steps: [], parts: [] })
check('no figure -> 0 hours and no estimate (never an invented hour)', g2.hours === 0 && g2.labor_estimate === null)
const g3 = normaliseGuide({ hours: 2.5, parts: [] })
check('the old single "hours" field -> a single-figure estimate', g3.hours === 2.5 && g3.labor_estimate?.low === 2.5 && g3.labor_estimate?.high === 2.5)
const g4 = normaliseGuide({ hours_low: 3, hours_high: 1.5, parts: [] })
check('a reversed range is put in order', g4.labor_estimate?.low === 1.5 && g4.labor_estimate?.high === 3 && g4.hours === 2.3, JSON.stringify(g4.labor_estimate))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
