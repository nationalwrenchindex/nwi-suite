// SERVER ONLY. Reading an HD work order's lines together with its jobs (migration 177).
//
// Code deploys before the migration is applied, so both reads fall back: without the
// job_id column the lines are read exactly as before, and without the jobs table there
// are no jobs. `hasJobs` says which world this is, so a writer can refuse to save
// several jobs into a database that cannot hold them.

import type { SupabaseClient } from '@supabase/supabase-js'
import { isJobStatus, isMissing197Column, isMissingJobsSchema, type WorkOrderJob } from '@/lib/hd/work-order-jobs'
import { isMissingRepairItemColumn } from '@/lib/hd/labor-card-link'

export const LINE_SELECT = 'id, work_order_id, type, description, part_number, quantity, unit_cost, unit_price, markup_percent, total, sort_order'

export interface LinesAndJobs {
  lines: Array<Record<string, unknown>>
  jobs: WorkOrderJob[]
  /** false until migration 177 is applied. */
  hasJobs: boolean
  /** false until migration 197 is applied: no line detail, no job work_performed. */
  has197: boolean
  error: { message: string } | null
}

/** Migration 203 not applied: hd_work_order_line_items has no part_id yet. */
export function isMissingPartIdColumn(e: { message?: string; code?: string } | null | undefined): boolean {
  return !!e && /part_id/.test(String(e.message ?? '')) && (e.code === '42703' || e.code === 'PGRST204' || /column|schema cache/i.test(String(e.message ?? '')))
}

export async function loadLinesAndJobs(supabase: SupabaseClient, workOrderId: string): Promise<LinesAndJobs> {
  let hasJobs = true
  let has197 = true
  const read = (cols: string) => supabase
    .from('hd_work_order_line_items')
    .select(cols)
    .eq('work_order_id', workOrderId)
    .order('sort_order', { ascending: true })
    .then(r => ({ data: r.data as unknown as Array<Record<string, unknown>> | null, error: r.error }))
  // job_id (177), repair_item_id (187) and detail (197) are each dropped from the read
  // when the database does not have them yet; the lines come back exactly as before.
  // part_id (203) likewise: the catalog part a line was looked up or picked as.
  let cols = [LINE_SELECT, 'job_id', 'repair_item_id', 'detail', 'part_id']
  let res = await read(cols.join(', '))
  for (let tries = 0; res.error && tries < 4; tries++) {
    if (cols.includes('part_id') && isMissingPartIdColumn(res.error)) {
      cols = cols.filter(c => c !== 'part_id')
    } else if (cols.includes('detail') && isMissing197Column(res.error, 'detail')) {
      has197 = false
      cols = cols.filter(c => c !== 'detail')
    } else if (cols.includes('repair_item_id') && isMissingRepairItemColumn(res.error)) {
      cols = cols.filter(c => c !== 'repair_item_id')
    } else if (cols.includes('job_id') && isMissingJobsSchema(res.error)) {
      hasJobs = false
      cols = cols.filter(c => c !== 'job_id')
    } else break
    res = await read(cols.join(', '))
  }
  if (res.error) return { lines: [], jobs: [], hasJobs, has197, error: res.error }

  let jobs: WorkOrderJob[] = []
  if (hasJobs) {
    const readJobs = (withWork: boolean) => supabase
      .from('hd_work_order_jobs')
      .select(withWork ? 'id, job_number, description, status, work_performed' : 'id, job_number, description, status')
      .eq('work_order_id', workOrderId)
      .order('job_number', { ascending: true })
      .then(r => ({ data: r.data as unknown as Array<Record<string, unknown>> | null, error: r.error }))
    let j = await readJobs(has197)
    if (j.error && has197 && isMissing197Column(j.error, 'work_performed')) {
      has197 = false
      j = await readJobs(false)
    }
    if (j.error) {
      if (!isMissingJobsSchema(j.error)) return { lines: [], jobs: [], hasJobs, has197, error: j.error }
      hasJobs = false
    } else {
      jobs = (j.data ?? []).map(r => ({
        id: String(r.id),
        job_number: Number(r.job_number),
        description: (r.description as string | null) ?? null,
        status: isJobStatus(r.status) ? r.status : 'open',
        ...(has197 ? { work_performed: (r.work_performed as string | null) ?? null } : {}),
      }))
    }
  }

  return { lines: (res.data ?? []) as Array<Record<string, unknown>>, jobs, hasJobs, has197, error: null }
}
