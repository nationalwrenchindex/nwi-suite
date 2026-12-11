// Pure checks for lib/hd/qw-analysis: the section parser, the safety classifier, the
// work order's safety banner, and the guards that keep the banner shop-only.
//   npx tsx scripts/verify-qw-analysis.ts
import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import {
  parseAnalysis, stripLaborLines, safetyBlocksFor, safetyBannerBlocks,
  LIVE_LABEL, OFF_LABEL, GENERIC_LABEL, GENERIC_ELEC_LABEL, ORANGE_HAZARD, RED_HAZARD,
} from '../src/lib/hd/qw-analysis'

let passes = 0, failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) passes++; else failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${detail})` : ''}`)
}

// Shaped like the reefer prompt's answer (headers end every answer).
const REEFER = [
  'ALARM MEANING:', 'Return air sensor out of range.', '',
  'MOST LIKELY CAUSES:', '1. Open sensor', '', 'DIAGNOSTIC STEPS:', '1. Check resistance', '',
  'COMMON FIX:', 'Replace the return air sensor and enter its grade code.', 'Book Time: 1.0 hours', '',
  'PARTS NEEDED:', 'None.', '',
  'SAFETY WARNINGS:',
  'DIAGNOSTIC PHASE: requires the unit to be running - use insulated test leads.',
  'REPAIR PHASE: turn off the unit and apply lockout before removing the sensor.',
  'Mobile Field Time: 1.5 hours', '',
  'PM NOTE:', 'Check the harness at the next PM.',
].join('\n')

console.log('Sections')
{
  const secs = parseAnalysis(REEFER)
  const keys = secs.map(s => s.key)
  check('every non-empty section is found, in order',
    JSON.stringify(keys) === JSON.stringify(['ALARM MEANING', 'MOST LIKELY CAUSES', 'DIAGNOSTIC STEPS', 'COMMON FIX', 'SAFETY WARNINGS', 'PM NOTE']), keys.join(','))
  check('a "None." section is dropped', !keys.includes('PARTS NEEDED'))
  const fix = stripLaborLines(secs.find(s => s.key === 'COMMON FIX')!.content)
  check('COMMON FIX alone, its labor line removed', fix === 'Replace the return air sensor and enter its grade code.', fix)
  check('the truck "Estimated Labor" line is a labor line', stripLaborLines('Replace the cooler.\nEstimated Labor: 1.5-3.0 hours') === 'Replace the cooler.')
}

console.log('\nSafety blocks')
{
  const b = safetyBlocksFor(REEFER)
  check('two phases -> live (orange) then unit-off (red)',
    b.length === 2 && b[0].label === LIVE_LABEL && b[0].color === ORANGE_HAZARD && b[1].label === OFF_LABEL && b[1].color === RED_HAZARD,
    b.map(x => x.label).join(' | '))
  check('a labor line never lands inside a safety block', !b.some(x => /Mobile Field Time/i.test(x.text)))
  const off = safetyBlocksFor('SAFETY WARNINGS:\nTurn off the unit before opening the control box.')
  check('a shutdown cue alone -> UNIT MUST BE OFF', off.length === 1 && off[0].label === OFF_LABEL)
  const generic = safetyBlocksFor('COMMON FIX:\nRefrigerant recovery required before opening the system.')
  check('no safety section but a hazard word -> one generic red warning', generic.length === 1 && generic[0].label === GENERIC_LABEL && generic[0].color === RED_HAZARD)
  const elec = safetyBlocksFor('DIAGNOSTIC STEPS:\nCheck the contactor on shore power.')
  check('an electrical hazard word -> the generic electrical warning, orange', elec.length === 1 && elec[0].label === GENERIC_ELEC_LABEL && elec[0].color === ORANGE_HAZARD)
  check('no hazard anywhere -> no block', safetyBlocksFor('COMMON FIX:\nReplace the air filter.').length === 0)
}

console.log('\nThe work order banner')
{
  const banner = safetyBannerBlocks([
    { analysis: REEFER, job_number: 1 },
    { analysis: REEFER, job_number: 2 },
    { analysis: 'SAFETY WARNINGS:\nTurn off the unit.', job_number: null },
  ], { 1: 'Job 1 - Sensor' })
  check('the same warning from two results shows once, naming both',
    banner.length === 3 && JSON.stringify(banner[0].sources) === JSON.stringify(['Job 1 - Sensor', 'Job 2']), JSON.stringify(banner.map(x => x.sources)))
  check('a result saved on no job is "Work order"', banner[2].sources[0] === 'Work order')
  check('no snapshots -> no banner', safetyBannerBlocks([], {}).length === 0)
}

console.log('\nShop only (source guards)')
{
  const root = join(__dirname, '..')
  const read = (p: string) => readFileSync(join(root, p), 'utf8')
  const comp = read('src/components/hd/WorkOrderSafetyBanner.tsx')
  check('the banner is print-hidden', /className="print:hidden/.test(comp))
  check('the banner writes nothing (no fetch, no supabase)', !/fetch\(|supabase|\.update\(|\.insert\(/.test(comp))
  check('the work order screen renders the banner', /<WorkOrderSafetyBanner\b/.test(read('src/app/hd/work-orders/[id]/WorkOrderDetail.tsx')))

  const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : []
  })
  // Never on an invoice, a quote the customer sees, a PDF or the fleet view.
  const notHere = [
    ...walk(join(root, 'src/app/hd/invoices')),
    ...walk(join(root, 'src/app/hd/quote')),
    join(root, 'src/components/hd/PublicInvoicePay.tsx'),
    join(root, 'src/app/api/hd/invoices/[id]/pdf/route.ts'),
    join(root, 'src/lib/hd/invoice-print.ts'),
    join(root, 'src/lib/fleet-view/unit-history.ts'),
  ]
  const offenders = notHere.filter(f => /WorkOrderSafetyBanner|safetyBannerBlocks|safetyBlocksFor|classifySafety/.test(readFileSync(f, 'utf8')))
  check(`no invoice, customer page, PDF or fleet file reaches the safety blocks (${notHere.length} files)`,
    offenders.length === 0 && notHere.length >= 6, offenders.map(f => f.slice(root.length + 1)).join(', '))

  // Pull from QuickWrench takes COMMON FIX only into the quote's diagnosis.
  const qf = read('src/app/hd/quotes/QuoteForm.tsx')
  const pull = qf.slice(qf.indexOf('function pullFromQW'), qf.indexOf('function setField'))
  check('Pull from QuickWrench fills the diagnosis from COMMON FIX only',
    /sec\.key === 'COMMON FIX'/.test(pull) && /diagnosis: fix\b/.test(pull) && !/diagnosis: stored\.analysis/.test(pull))
}

console.log(`\n${passes} passed, ${failures} failed`)
if (failures > 0) process.exit(1)
