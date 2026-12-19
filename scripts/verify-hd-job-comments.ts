// verify-hd-job-comments.ts - one write-up per job on the HD work order (Dec 19, 2026).
//
//   npx tsx scripts/verify-hd-job-comments.ts
//
// The per-line comment rows are gone from WorkOrderLineItems; the job's WORK PERFORMED
// box carries the one QuickWrench control (append, never overwrite); labor shows before
// parts; an empty write-up is pre-filled from the lines' detail; detail itself is still
// loaded and saved untouched.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { laborFirst, writeUpFromLines, prefillWriteUps, moveTarget } from '../src/lib/hd/job-write-up'
import { withFix, withoutFix } from '../src/lib/hd/procedures'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8')
const card = src('src/components/hd/WorkOrderLineItems.tsx')
const box  = src('src/components/hd/ProcedureComment.tsx')

// 1. The card.
check('no per-line comment row on the work order card', !/<ProcedureComment\b/.test(card) && !/wo-line-comment/.test(card))
check('ProcedureComment.tsx stays (WorkPerformedBox lives there; the quote form uses both)',
  /export function WorkPerformedBox/.test(box) && /export default function ProcedureComment/.test(box) && /ProcedureComment/.test(src('src/app/hd/quotes/QuoteForm.tsx')))
check('the job box gets the QuickWrench fix for ITS job (fixFor(job.job_number))',
  /<WorkPerformedBox[\s\S]{0,400}fix=\{fixFor\(job\.job_number\)\?\.fix \?\? null\}/.test(card))
check('line detail is still loaded and saved as before (not altered)',
  /detail:\s+String\(\(l as WorkOrderLine & \{ detail\?: string \| null \}\)\.detail \?\? ''\)/.test(card) && /\.\.\.\(has197 \? \{ detail: d\.detail \?\? '' \} : \{\}\)/.test(card))
check('the card renders lines labor first', /const shown = laborFirst\(jobLines\)/.test(card) && /\.\.\.shown\.flatMap\(/.test(card))
check('a pre-fill is offered, never saved behind the tech (dirty + a note)', /prefillWriteUps\(loadedJobs, loadedLines\)/.test(card) && /Save to keep it/.test(card))

// 2. The QuickWrench control appends.
const fix = 'Replace the dryer cartridge and purge the tanks.'
check('ticking appends to what is written', withFix('Found the purge valve stuck.', fix) === `Found the purge valve stuck.\n${fix}`)
check('ticking an empty box fills it', withFix('', fix) === fix)
check('ticking twice adds it once', withFix(withFix('x', fix), fix) === `x\n${fix}`)
check('unticking takes it out only while it is word for word', withoutFix(`x\n${fix}`, fix) === 'x' && withoutFix(`x\n${fix.replace('purge', 'drain')}`, fix) === `x\n${fix.replace('purge', 'drain')}`)
check('the box control calls withFix/withoutFix (no overwrite path)', /onChange\(on \? withFix\(value, fix\) : withoutFix\(value, fix\)\)/.test(box.slice(box.indexOf('export function WorkPerformedBox'))))
check('the quote form box is unchanged (no fix prop -> no control)', /fix === undefined \? null/.test(box))

// 3. Labor first.
const L = (key: string, type: string, job = 1, detail = '') => ({ key, type, job_number: job, detail })
const mixed = [L('p1', 'part'), L('l1', 'labor'), L('p2', 'part'), L('l2', 'labor')]
check('labor before parts, each in stored order', laborFirst(mixed).map(x => x.key).join() === 'l1,l2,p1,p2')
check('a row moves among its own type in its own job', moveTarget(mixed, 'l1', 1) === 3 && moveTarget(mixed, 'p1', 1) === 2 && moveTarget(mixed, 'l2', 1) === -1 && moveTarget(mixed, 'p1', -1) === -1)
check('a move never crosses a job', moveTarget([L('a', 'labor', 1), L('b', 'labor', 2)], 'a', 1) === -1)

// 4. Pre-fill.
const lines = [L('p', 'part', 1, 'Torque the fitting.'), L('l', 'labor', 1, fix), L('l2', 'labor', 1, fix), L('x', 'labor', 2, 'Job two note.')]
check('the write-up is the lines\' detail, labor first, each text once', writeUpFromLines(lines, 1) === `${fix}\n\nTorque the fitting.`, JSON.stringify(writeUpFromLines(lines, 1)))
const jobs = [{ job_number: 1, work_performed: '' }, { job_number: 2, work_performed: 'Already written.' }, { job_number: 3, work_performed: null }]
const pre = prefillWriteUps(jobs, lines)
check('an empty write-up is pre-filled', pre.jobs[0].work_performed === `${fix}\n\nTorque the fitting.` && pre.filled.join() === '1')
check('a written one is never touched', pre.jobs[1].work_performed === 'Already written.' && pre.jobs[1] === jobs[1])
check('a job with no detail stays empty', pre.jobs[2].work_performed === null)
check('lines are not changed by the pre-fill', lines[0].detail === 'Torque the fitting.' && lines.length === 4)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
