// npx tsx scripts/verify-diagnostic-snapshots.ts
//
// QuickWrench diagnostic snapshots (migration 196). No network, no database.
//
// 1. The pure pieces: grouping by job, and the rows a conversion copies.
// 2. The carry, against a stub client: it copies every quote snapshot, never fails the
//    conversion, and does nothing when 196 is not applied.
// 3. INTERNAL ONLY, as an import guard: no customer-facing file (the quote approval page,
//    the invoice pay page, the PDF, the fleet portal, the public quote API) imports or
//    names the snapshot code. This is a SOURCE check and says so - it proves those files
//    cannot reach the table, not what they render. The rendered check belongs in smoke
//    once 196 is applied.

import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  carriedSnapshotRows, carrySnapshotsToWorkOrder, groupByJob, isSnapshotTool, type DiagnosticSnapshot,
} from '../src/lib/hd/diagnostic-snapshots'

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else    { fail++; console.log(`  FAIL  ${name}${detail ? ' -- ' + detail : ''}`) }
}

const snap = (id: string, job: number | null, tool: DiagnosticSnapshot['tool'] = 'truck'): DiagnosticSnapshot => ({
  id, quote_id: null, work_order_id: 'wo', job_number: job, tool, analysis: `text ${id}`,
  manufacturer: null, model: null, symptom: null, captured_at: '2026-12-06T10:00:00Z', carried_from: null,
})

async function main() {
  console.log('\nGrouping')
  {
    const g = groupByJob([snap('a', 2), snap('b', null), snap('c', 1), snap('d', 2), snap('e', null)])
    check('whole-document first, then jobs in order', g.map(x => x.job).join(',') === ',1,2', JSON.stringify(g.map(x => x.job)))
    check('several snapshots on one job all kept, in order', g.find(x => x.job === 2)?.snapshots.map(s => s.id).join('') === 'ad')
    check('several on the whole document all kept', g[0].snapshots.length === 2)
    check('nothing dropped', g.reduce((n, x) => n + x.snapshots.length, 0) === 5)
    check('empty in, empty out', groupByJob([]).length === 0)
  }

  console.log('\nTools')
  check('reefer / truck / electrical accepted', ['reefer', 'truck', 'electrical'].every(isSnapshotTool))
  check('anything else refused', !isSnapshotTool('gemini') && !isSnapshotTool('') && !isSnapshotTool(null))

  console.log('\nThe rows a conversion copies')
  const quoteRows = [
    { id: 's1', user_id: 'u1', tool: 'truck',  analysis: 'SPN 3251 ... torque 45 ft-lb', manufacturer: 'Cummins', model: 'Cummins X15', symptom: 'SPN 3251', captured_at: '2026-12-06T09:00:00Z' },
    { id: 's2', user_id: 'u1', tool: 'reefer', analysis: 'Alarm 63 ...',                    manufacturer: 'Thermo King', model: 'Thermo King SB-210', symptom: '63', captured_at: '2026-12-06T09:30:00Z' },
  ]
  {
    const rows = carriedSnapshotRows(quoteRows, 'wo-9')
    check('one row per quote snapshot - a truck code and a reefer alarm both survive', rows.length === 2)
    check('every copy is on the new work order and off the quote', rows.every(r => r.work_order_id === 'wo-9' && r.quote_id === null))
    check('quotes have no jobs, so every copy starts on the whole work order', rows.every(r => r.job_number === null))
    check('the text is copied exactly', rows[0].analysis === quoteRows[0].analysis && rows[1].analysis === quoteRows[1].analysis)
    check('captured_at is the original, not now', rows[0].captured_at === '2026-12-06T09:00:00Z')
    check('carried_from points at the quote snapshot', rows[0].carried_from === 's1' && rows[1].carried_from === 's2')
    check('owner carried', rows.every(r => r.user_id === 'u1'))
    const keys = new Set(rows.flatMap(r => Object.keys(r)))
    check('a copy never carries a diagnosis, comments or invoice field', !['diagnosis', 'comments', 'service_requests', 'complaint'].some(k => keys.has(k)))
  }

  console.log('\nThe carry against a stub client')
  {
    const inserted: unknown[] = []
    const stub = (readResult: { data: unknown; error: unknown }, insertError: unknown = null) => ({
      from() {
        const q = {
          select() { return q }, eq() { return q }, order() { return Promise.resolve(readResult) },
          insert(rows: unknown) { inserted.push(rows); return Promise.resolve({ error: insertError }) },
        }
        return q
      },
    }) as unknown as SupabaseClient

    check('copies both', await carrySnapshotsToWorkOrder(stub({ data: quoteRows, error: null }), 'q', 'wo') === 2)
    check('and inserted them in one call', inserted.length === 1 && (inserted[0] as unknown[]).length === 2)
    inserted.length = 0
    check('no snapshots: nothing inserted', await carrySnapshotsToWorkOrder(stub({ data: [], error: null }), 'q', 'wo') === 0 && inserted.length === 0)
    const missing = { code: '42P01', message: 'relation "public.hd_diagnostic_snapshots" does not exist' }
    check('196 not applied: returns 0, does not throw', await carrySnapshotsToWorkOrder(stub({ data: null, error: missing }), 'q', 'wo') === 0)
    check('insert fails: returns 0, does not throw (the work order stands)',
      await carrySnapshotsToWorkOrder(stub({ data: quoteRows, error: null }, { message: 'boom' }), 'q', 'wo') === 0)
    const throwing = { from() { throw new Error('network down') } } as unknown as SupabaseClient
    check('client throws: returns 0, does not throw', await carrySnapshotsToWorkOrder(throwing, 'q', 'wo') === 0)
  }

  console.log('\nInternal only - customer-facing files cannot reach snapshots (source guard)')
  {
    const root = join(__dirname, '..')
    const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
      const p = join(dir, f)
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : []
    })
    const customerFacing = [
      ...walk(join(root, 'src/app/hd/quote')),                 // /hd/quote/[token] approval page
      ...walk(join(root, 'src/app/hd/invoices/pay')),          // /hd/invoices/pay/[token]
      ...walk(join(root, 'src/app/api/hd/quotes/public')),     // the approval page's API
      join(root, 'src/components/hd/PublicInvoicePay.tsx'),
      join(root, 'src/app/api/hd/invoices/[id]/pdf/route.ts'),
      join(root, 'src/lib/hd/invoice-print.ts'),
      join(root, 'src/lib/hd/invoice-token.ts'),
      join(root, 'src/lib/fleet-view/unit-history.ts'),
    ]
    const banned = /hd_diagnostic_snapshots|diagnostic-snapshots|DiagnosticReference|SaveDiagnosticToDocument/
    for (const f of customerFacing) {
      const src = readFileSync(f, 'utf8')
      check(`${f.slice(root.length + 1).replace(/\\/g, '/')} does not reach snapshots`, !banned.test(src))
    }
    check(`checked ${customerFacing.length} customer-facing files (at least 8)`, customerFacing.length >= 8)

    // The diagnosis field is customer-facing all the way down; nothing here writes it.
    const lib = readFileSync(join(root, 'src/lib/hd/diagnostic-snapshots.ts'), 'utf8')
    const route = readFileSync(join(root, 'src/app/api/hd/diagnostic-snapshots/route.ts'), 'utf8')
    check('the snapshot route writes only hd_diagnostic_snapshots', !/from\('hd_(quotes|work_orders|invoices)'\)\s*\.(update|insert|upsert)/.test(route))
    check('the snapshot library never names diagnosis or comments as a column', !/\bdiagnosis\s*:|\bcomments\s*:/.test(lib))
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
