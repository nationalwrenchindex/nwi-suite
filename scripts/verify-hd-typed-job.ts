// verify-hd-typed-job.ts - HD typed jobs (lib/hd/typed-job), the HD torque rule, the
// trailer safety addendum, and the HD override record.
//
//   npx tsx scripts/verify-hd-typed-job.ts
//
// What Brock fixed on Dec 19, 2026, held as checks:
//   A. TORQUE ONLY. His wording is in the reefer and truck prompts. Every electrical range
//      in all three prompts (reefer, truck, ABS) is exactly as it was - 26, 7 and 11 - and
//      the 400-480VAC text (the 12VDC-incident fix) is intact. The reefer prompt's three
//      hardcoded EGR torque ranges are still there, for Brock to check.
//   B. A trailer job runs under TRUCK_SYSTEM_PROMPT plus the trailer addendum (cage the
//      spring brake; chock and secure the trailer). A truck job does not get the addendum.
//   C. An override of the AI's hours is recorded with the unit - never for 4a8c046f.
// The answer fixture is in the shape the HD prompts produce (sectioned text + labelled
// labor lines) and is read by the product's own parsers. The live round trip - a real
// AI answer, a real quote save - is smoke flow Ht.

import { readFileSync } from 'node:fs'
import { HD_TORQUE_RULE } from '../src/lib/hd/torque-rule'
import { TRUCK_SYSTEM_PROMPT } from '../src/lib/hd/truck-diagnostic'
import { ABS_GEMINI_SYSTEM_PROMPT } from '../src/lib/hd/trailer/abs-gemini-prompt'
import {
  typedJobLine, hdQuoteAdjustmentJobs, hdQuoteUnit, hdQuoteVehicle, cleanTypedJob,
  EQUIPMENT_LABEL, TYPED_JOB_MAX,
} from '../src/lib/hd/typed-job'
import { TRAILER_SAFETY_ADDENDUM, truckRouteSystemPrompt, typedJobDirective } from '../src/lib/hd/typed-job-prompts'
import { planLaborAdjustments, isMissing201Column, LABOR_ADJUSTMENT_EXCLUDED_USERS } from '../src/lib/labor-adjustments'
import { safetyBlocksFor } from '../src/lib/hd/qw-analysis'
import { findTorqueRanges } from '../src/lib/ld-torque-rule'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const REEFER_ROUTE = readFileSync('src/app/api/hd/quickwrench/route.ts', 'utf8')
const ELECTRICAL = /\d+(?:\.\d+)?\s*(?:-|–|to)\s*\d+(?:\.\d+)?\s*(?:VAC|VDC|V\b|volts?|ohms?|Ω)/gi
const elec = (s: string) => s.match(ELECTRICAL) ?? []

console.log('\nA. Torque only - Brock\'s wording; electrical untouched')
const WORDING = "Give the manufacturer's published torque figure for this specific fastener on this specific unit. If you do not have it, say to check the service manual. NEVER state a torque figure you inferred, estimated or generalized from a similar unit."
check('the rule carries Brock\'s wording verbatim', HD_TORQUE_RULE.includes(WORDING))
check('the rule says a published range is acceptable', /published range is acceptable/.test(HD_TORQUE_RULE))
check('the truck prompt carries the rule', TRUCK_SYSTEM_PROMPT.includes(HD_TORQUE_RULE))
check('the reefer prompt carries the rule', /\$\{HD_TORQUE_RULE\}\n\nCROSS-REFERENCES - THE RULE:/.test(REEFER_ROUTE.replace(/\r\n/g, '\n')))
check('the ABS prompt is left alone (it already refuses any number not written in it)', !ABS_GEMINI_SYSTEM_PROMPT.includes(HD_TORQUE_RULE))
check('reefer prompt: 26 electrical ranges, as before', elec(REEFER_ROUTE).length === 26, String(elec(REEFER_ROUTE).length))
check('truck prompt: 7 electrical ranges, as before', elec(TRUCK_SYSTEM_PROMPT).length === 7, String(elec(TRUCK_SYSTEM_PROMPT).length))
check('ABS prompt: 11 electrical ranges, as before', elec(ABS_GEMINI_SYSTEM_PROMPT).length === 11, String(elec(ABS_GEMINI_SYSTEM_PROMPT).length))
check('400-480VAC is intact in the reefer prompt (4) and the truck prompt (1)',
  (REEFER_ROUTE.match(/400-480 ?VAC/g) ?? []).length === 4 && (TRUCK_SYSTEM_PROMPT.match(/400-480 ?VAC/g) ?? []).length === 1)
check('the 12VDC control-voltage text is still in the truck prompt', /12VDC/.test(TRUCK_SYSTEM_PROMPT))
check('the reefer prompt\'s 3 EGR torque ranges are still there, unchanged',
  REEFER_ROUTE.includes('EGR TORQUE SPECS: Valve mounting bolts: 18-22 ft-lbs. Cooler block fasteners: 20-24 ft-lbs. Pipe flange nuts: 15-18 ft-lbs.')
  && findTorqueRanges(REEFER_ROUTE).length === 3, JSON.stringify(findTorqueRanges(REEFER_ROUTE)))
check('the torque rule itself carries no voltage or ohm figure', elec(HD_TORQUE_RULE).length === 0)

console.log('\nB. Trailer through TRUCK_SYSTEM_PROMPT, with the addendum')
check('the truck prompt had no spring-brake caging text of its own', !/cage|caging/i.test(TRUCK_SYSTEM_PROMPT))
const trailerSys = truckRouteSystemPrompt('trailer'), truckSys = truckRouteSystemPrompt('truck')
check('a trailer job: the whole truck prompt, then the addendum', trailerSys.startsWith(TRUCK_SYSTEM_PROMPT) && trailerSys.endsWith(TRAILER_SAFETY_ADDENDUM))
check('a truck job: the truck prompt alone, no addendum', truckSys === TRUCK_SYSTEM_PROMPT && !truckSys.includes(TRAILER_SAFETY_ADDENDUM))
check('the addendum: cage the spring brake before any brake chamber work', /CAGE THE SPRING BRAKE[^.]*before any work on a brake chamber/i.test(TRAILER_SAFETY_ADDENDUM))
check('the addendum: chock and support the trailer before going under it', /Before going under the trailer[^.]*chock the wheels/i.test(TRAILER_SAFETY_ADDENDUM))
check('the addendum puts it in SAFETY WARNINGS', /SAFETY WARNINGS section/.test(TRAILER_SAFETY_ADDENDUM))
check('each directive names its machine', (['reefer', 'truck', 'trailer'] as const).every(e => typedJobDirective(e, 'x').includes(`Equipment: ${EQUIPMENT_LABEL[e]}`)))
check('the directive forbids invented part numbers, reseller SKUs and dollars',
  /never invent a part number/i.test(typedJobDirective('truck', 'x')) && /reseller/.test(typedJobDirective('truck', 'x')) && /never a dollar amount/i.test(typedJobDirective('truck', 'x')))
check('the directive keeps the safety rules ("applies to this job exactly as")', /Every safety rule in your instructions applies to this job/.test(typedJobDirective('reefer', 'x')))
check('cleanTypedJob trims, collapses and caps', cleanTypedJob('  replace   chamber ') === 'replace chamber' && cleanTypedJob('x'.repeat(400)).length === TYPED_JOB_MAX && cleanTypedJob(7) === '')

console.log('\nThe quote line, from an answer in the HD shape')
const ANSWER = `ALARM MEANING:
Brake chamber replacement on a trailer axle.

MOST LIKELY CAUSES:
1. Ruptured service diaphragm

DIAGNOSTIC STEPS:
1. Listen for an air leak at the chamber with brakes applied.

COMMON FIX:
1. Chock the wheels and cage the spring brake.
2. Disconnect the air lines and remove the clevis pin.
3. Remove the mounting nuts and the chamber.
4. Install the new chamber, set pushrod length, uncage, test.

PARTS NEEDED:
- Type 30/30 spring brake chamber

SPECIAL TOOLS REQUIRED:
- None

SAFETY WARNINGS:
DANGER - STORED ENERGY: Cage the spring brake before removing the chamber. The power spring can release with lethal force.

PM NOTE:
Inspect the other chambers on the axle.

Book Time: 1.0-1.5 hours
Mobile Field Time: 1.5-2.0 hours
Estimated Labor: 1.5-2.0 hours`
const line = typedJobLine({ id: 'l-1', job: 'Replace brake chamber axle 2 curb side', equipment: 'trailer', answer: ANSWER })
check('hours start at the mobile range midpoint, in tenths (1.5-2.0 -> 1.8)', line.mobile_hours === 1.8 && line.mobile_hours_max === 1.8, String(line.mobile_hours))
check('the estimate rides with the line (range kept beside it)', line.labor_estimate?.low === 1.5 && line.labor_estimate?.high === 2 && line.labor_estimate?.suggested === 1.8)
check('the line says which machine', line.equipment_type === 'trailer')
check('the procedure is the line\'s detail, labor lines stripped', !!line.detail && /cage the spring brake/i.test(line.detail) && !/Book Time|Mobile Field Time/.test(line.detail))
check('no dollar figure on the line', line.amount === 0 && line.unit_cost === 0)
const overridden = typedJobLine({ id: 'l-2', job: 'x', equipment: 'reefer', answer: ANSWER, hours: 2.5 })
check('the shop\'s hours bill; the AI estimate is kept', overridden.mobile_hours === 2.5 && overridden.labor_estimate?.suggested === 1.8)
const noHours = typedJobLine({ id: 'l-3', job: 'x', equipment: 'truck', answer: 'COMMON FIX:\n1. Do it.' })
check('no hours in the answer: 0 hours, no estimate (never invented)', noHours.mobile_hours === 0 && !noHours.labor_estimate)
check('the answer\'s safety warning renders through safetyBlocksFor', safetyBlocksFor(ANSWER).length > 0)

console.log('\nC. The override record - with the unit, never the demo account')
const quoteRow = {
  id: 'q-hd-1',
  unit_id: null, unit_number: 'T-114', unit_serial: '1UYVS2538', unit_manufacturer: 'Utility', unit_model: '3000R',
  truck_make: '', truck_model: '', truck_year: '', vin: '1UYVS2538AU000000',
  line_items: [
    overridden,                                    // AI 1.8, billed 2.5 -> recorded
    line,                                          // accepted as suggested -> not recorded
    { id: 'l-4', type: 'labor', description: 'Shop hours, no AI', mobile_hours: 3 },  // no estimate -> not considered
    { id: 'l-6', type: 'labor', description: 'Older line, no machine', mobile_hours: 4, labor_estimate: line.labor_estimate },  // overridden, no equipment_type
    { id: 'l-5', type: 'part', description: 'Chamber', unit_cost: 89, labor_estimate: line.labor_estimate },  // a part -> not considered
  ],
}
const jobs = hdQuoteAdjustmentJobs(quoteRow)
check('only AI-estimated labor lines are considered', jobs.length === 3, JSON.stringify(jobs.map(j => j.key)))
check('each line\'s machine comes from the line', jobs.find(j => j.key === 'l-2')?.equipment_type === 'reefer' && jobs.find(j => j.key === 'l-1')?.equipment_type === 'trailer')
check('a line without a machine records NULL, never a guess', jobs.find(j => j.key === 'l-6')?.equipment_type === null)

const REAL = '11111111-2222-3333-4444-555555555555'
const DEMO = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const hdCtx = (userId: string, existing?: string[]) => ({
  userId, suite: 'hd' as const, source: 'hd_quote', documentType: 'quote' as const, documentId: 'q-hd-1',
  vehicle: hdQuoteVehicle(quoteRow), unit: hdQuoteUnit(quoteRow), ...(existing ? { existingKeys: new Set(existing) } : {}),
})
const plan = planLaborAdjustments(jobs, hdCtx(REAL))
const row = plan.rows[0]
const row6 = plan.rows.find(r => r.job_key === 'l-6')
check('a real account: exactly the 2 overridden lines are recorded', plan.rows.length === 2 && row?.job_key === 'l-2' && !!row6, JSON.stringify(plan.rows.map(r => r.job_key)))
check('AI suggested and billed are both recorded', row?.ai_suggested === 1.8 && row?.billed_hours === 2.5 && row?.ai_low === 1.5 && row?.ai_high === 2)
check('the job description is recorded', row?.job_description === 'x')
check('the unit is recorded (201): equipment, number, serial, make, model',
  row?.equipment_type === 'reefer' && row?.unit_number === 'T-114' && row?.serial_number === '1UYVS2538' && row?.unit_manufacturer === 'Utility' && row?.unit_model === '3000R' && row?.unit_id === null)
check('the VIN is recorded', row?.vin === '1UYVS2538AU000000')
check('an HD line already recorded on this quote is not written again', planLaborAdjustments(jobs, hdCtx(REAL, ['l-2'])).rows.map(r => r.job_key).join() === 'l-6')
const demo = planLaborAdjustments(jobs, hdCtx(DEMO))
check('4a8c046f (smoke/test account): NOTHING is recorded', demo.rows.length === 0 && LABOR_ADJUSTMENT_EXCLUDED_USERS.has(DEMO), `${demo.rows.length} rows, skipped=${demo.skipped}`)
check('4a8c046f: the overrides are still counted and the skip says why', demo.overrides === 2 && !!demo.skipped)
const ld = planLaborAdjustments(jobs, { ...hdCtx(REAL), unit: undefined })
check('without a unit (LD) the 201 columns are not sent', ld.rows.length === 2 && !('unit_number' in ld.rows[0]))
check('a missing-201-column error is recognised; another error is not',
  isMissing201Column('column "unit_model" of relation "labor_adjustments" does not exist')
  && isMissing201Column("Could not find the 'equipment_type' column of 'labor_adjustments' in the schema cache")
  && !isMissing201Column('new row violates check constraint "labor_adjustments_not_demo_chk"'))

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
