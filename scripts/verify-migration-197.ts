// Pure checks for migration 197 and the isMissingJobsSchema trap it would spring.
//   npx tsx scripts/verify-migration-197.ts
import { readFileSync } from 'fs'
import { join } from 'path'
import { isMissingJobsSchema, isMissing197Column } from '../src/lib/hd/work-order-jobs'

let passes = 0, failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) passes++; else failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${detail})` : ''}`)
}

console.log('The trap: a missing 197 column is never "177 missing"')
{
  // The exact shapes PostgREST and Postgres answer with.
  const rest197  = { code: 'PGRST204', message: "Could not find the 'work_performed' column of 'hd_work_order_jobs' in the schema cache" }
  const pg197    = { code: '42703',    message: 'column hd_work_order_jobs.work_performed does not exist' }
  const detail   = { code: 'PGRST204', message: "Could not find the 'detail' column of 'hd_work_order_line_items' in the schema cache" }
  const noTable  = { code: 'PGRST205', message: "Could not find the table 'public.hd_work_order_jobs' in the schema cache" }
  const noJobId  = { code: '42703',    message: 'column hd_work_order_line_items.job_id does not exist' }
  const restJob  = { code: 'PGRST204', message: "Could not find the 'job_id' column of 'hd_work_order_line_items' in the schema cache" }

  check('PostgREST: missing jobs.work_performed is NOT missing jobs schema', !isMissingJobsSchema(rest197))
  check('Postgres: missing jobs.work_performed is NOT missing jobs schema', !isMissingJobsSchema(pg197))
  check('...it is a missing 197 column', isMissing197Column(rest197) && isMissing197Column(pg197) && isMissing197Column(rest197, 'work_performed'))
  check('missing line detail is a 197 column, not jobs', isMissing197Column(detail, 'detail') && !isMissingJobsSchema(detail))
  check('a missing jobs table is still missing jobs schema (177)', isMissingJobsSchema(noTable) && !isMissing197Column(noTable))
  check('a missing job_id is still missing jobs schema (177), both shapes', isMissingJobsSchema(noJobId) && isMissingJobsSchema(restJob) && !isMissing197Column(restJob))
  check('a named column check does not answer for another column', !isMissing197Column(detail, 'work_performed'))
  check('null and unrelated errors are neither', !isMissingJobsSchema(null) && !isMissing197Column(null) &&
    !isMissing197Column({ code: '23505', message: "duplicate key 'work_performed'" }))
}

console.log('\nThe migration file')
{
  const buf = readFileSync(join(__dirname, '..', 'supabase/migrations/197_hd_work_performed_columns.sql'))
  const sql = buf.toString('utf8')
  check('plain 7-bit ASCII, no BOM', buf.every(b => b < 0x80) && !(buf[0] === 0xef && buf[1] === 0xbb))
  check('the committed file ends in ROLLBACK', /ROLLBACK;\s*$/.test(sql) && !/^\s*COMMIT;/m.test(sql))
  for (const [tbl, col, typ] of [
    ['hd_work_order_line_items', 'detail', 'text'],
    ['hd_work_order_jobs', 'work_performed', 'text'],
    ['hd_invoices', 'job_work_performed', 'jsonb'],
    ['hd_invoices', 'print_procedures', 'boolean NOT NULL DEFAULT false'],
    ['hd_quotes', 'work_performed', 'text'],
  ]) {
    const re = new RegExp(`ALTER TABLE public\\.${tbl}\\s+ADD COLUMN IF NOT EXISTS ${col}\\s+${typ.replace(/ /g, '\\s+')};`)
    check(`adds ${tbl}.${col} ${typ}`, re.test(sql))
  }
  // Statements only: the header comment says in words what is not touched.
  const statements = sql.replace(/--.*$/gm, '')
  check('touches no policy, view, grant or existing column',
    !/CREATE POLICY|DROP POLICY|CREATE (OR REPLACE )?VIEW|\bGRANT\b|\bREVOKE\b|ALTER COLUMN|DROP COLUMN/i.test(statements))
}

console.log(`\n${passes} passed, ${failures} failed`)
if (failures > 0) process.exit(1)
