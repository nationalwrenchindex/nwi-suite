// /api/hd/diagnostic-snapshots - save a QuickWrench result onto an HD quote or work
// order (migration 196). Internal only: nothing customer-facing reads this.
//
// GET  -> the shop's open quotes and open work orders (with their jobs), for the picker
//         on the QuickWrench result.
// POST -> save one snapshot onto the one the tech picked.
//         { tool, analysis, manufacturer?, model?, symptom?, captured_at?,
//           quote_id } | { ..., work_order_id, job_number? }
//
// Reads and writes go through the signed-in user's client, so RLS (TO authenticated,
// owner only, parent document must be the owner's) is the boundary; the ownership
// reads below exist to give a clear 404 instead of an RLS error.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { isMissingJobsSchema } from '@/lib/hd/work-order-jobs'
import { SNAPSHOT_TABLE, isMissingSnapshotTable, isSnapshotTool } from '@/lib/hd/diagnostic-snapshots'

export const dynamic = 'force-dynamic'

const OPEN_QUOTE_STATUSES = ['draft', 'sent', 'approved']
const CLOSED_WORK_ORDER_STATUSES = '(completed,invoiced,cancelled)'
const PICKER_LIMIT = 50
const MAX_ANALYSIS = 200_000

const NOT_APPLIED = 'Saving diagnostics onto a document is not available yet - the database update has not been applied.'

async function authorize() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as const
  const ok = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_diagnostics'))
  if (!ok) return { error: NextResponse.json({ error: 'HD subscription required' }, { status: 403 }) } as const
  return { supabase, user } as const
}

export async function GET() {
  const auth = await authorize()
  if ('error' in auth) return auth.error
  const { supabase, user } = auth

  const [quotesRes, wosRes] = await Promise.all([
    supabase
      .from('hd_quotes')
      .select('id, quote_number, customer_name, unit_manufacturer, unit_model, truck_make, truck_model, status, created_at')
      .eq('user_id', user.id)
      .in('status', OPEN_QUOTE_STATUSES)
      .eq('is_autosave', false)
      .order('created_at', { ascending: false })
      .limit(PICKER_LIMIT),
    supabase
      .from('hd_work_orders')
      .select('id, work_order_number, customer_name, unit_manufacturer, unit_model, status, created_at')
      .eq('user_id', user.id)
      .not('status', 'in', CLOSED_WORK_ORDER_STATUSES)
      .neq('status', 'draft') // a draft has no number to save a result against yet
      .order('created_at', { ascending: false })
      .limit(PICKER_LIMIT),
  ])
  if (quotesRes.error) return NextResponse.json({ error: quotesRes.error.message }, { status: 500 })
  if (wosRes.error) return NextResponse.json({ error: wosRes.error.message }, { status: 500 })

  const woIds = (wosRes.data ?? []).map(w => String(w.id))
  const jobsByWo = new Map<string, Array<{ job_number: number; description: string | null }>>()
  if (woIds.length) {
    const jobs = await supabase
      .from('hd_work_order_jobs')
      .select('work_order_id, job_number, description')
      .in('work_order_id', woIds)
      .order('job_number', { ascending: true })
    if (jobs.error && !isMissingJobsSchema(jobs.error)) {
      return NextResponse.json({ error: jobs.error.message }, { status: 500 })
    }
    for (const j of jobs.data ?? []) {
      const list = jobsByWo.get(String(j.work_order_id)) ?? []
      list.push({ job_number: Number(j.job_number), description: (j.description as string | null) ?? null })
      jobsByWo.set(String(j.work_order_id), list)
    }
  }

  const unit = (r: Record<string, unknown>) =>
    [r.unit_manufacturer, r.unit_model].filter(Boolean).join(' ')
    || [r.truck_make, r.truck_model].filter(Boolean).join(' ')
    || null

  return NextResponse.json({
    quotes: (quotesRes.data ?? []).map(q => ({
      id: String(q.id),
      number: String(q.quote_number ?? ''),
      customer: (q.customer_name as string | null) ?? null,
      unit: unit(q as Record<string, unknown>),
      status: String(q.status ?? ''),
    })),
    work_orders: (wosRes.data ?? []).map(w => ({
      id: String(w.id),
      number: String(w.work_order_number ?? ''),
      customer: (w.customer_name as string | null) ?? null,
      unit: unit(w as Record<string, unknown>),
      status: String(w.status ?? ''),
      // A work order made from a quote has no job rows until its lines are first
      // saved, and that save puts them on job 1 - so job 1 is always offered.
      jobs: jobsByWo.get(String(w.id))?.length
        ? jobsByWo.get(String(w.id))
        : [{ job_number: 1, description: null }],
    })),
  })
}

const text = (v: unknown, max = 500): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null

export async function POST(req: NextRequest) {
  const auth = await authorize()
  if ('error' in auth) return auth.error
  const { supabase, user } = auth

  let body: Record<string, unknown>
  try { body = await req.json() as Record<string, unknown> } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  if (!isSnapshotTool(body.tool)) return NextResponse.json({ error: 'tool must be reefer, truck or electrical' }, { status: 400 })
  const analysis = typeof body.analysis === 'string' ? body.analysis : ''
  if (!analysis.trim()) return NextResponse.json({ error: 'There is no analysis to save.' }, { status: 400 })
  if (analysis.length > MAX_ANALYSIS) return NextResponse.json({ error: 'That analysis is too long to save.' }, { status: 400 })

  const quoteId = text(body.quote_id, 64)
  const workOrderId = text(body.work_order_id, 64)
  if ((quoteId == null) === (workOrderId == null)) {
    return NextResponse.json({ error: 'Pick exactly one quote or work order.' }, { status: 400 })
  }

  let jobNumber: number | null = null
  if (body.job_number != null && body.job_number !== '') {
    if (!workOrderId) return NextResponse.json({ error: 'Quotes have no jobs - a quote snapshot cannot name one.' }, { status: 400 })
    const n = Number(body.job_number)
    if (!Number.isInteger(n) || n < 1) return NextResponse.json({ error: 'job_number must be a whole number of 1 or more.' }, { status: 400 })
    jobNumber = n
  }

  // The parent must be this shop's. RLS enforces it too; this makes the answer a 404.
  const parent = quoteId
    ? await supabase.from('hd_quotes').select('id').eq('id', quoteId).eq('user_id', user.id).maybeSingle()
    : await supabase.from('hd_work_orders').select('id').eq('id', workOrderId!).eq('user_id', user.id).maybeSingle()
  if (parent.error || !parent.data) {
    return NextResponse.json({ error: quoteId ? 'Quote not found.' : 'Work order not found.' }, { status: 404 })
  }

  const capturedRaw = typeof body.captured_at === 'string' ? new Date(body.captured_at) : null
  const capturedAt = capturedRaw && !Number.isNaN(capturedRaw.getTime()) && capturedRaw.getTime() <= Date.now() + 5 * 60_000
    ? capturedRaw.toISOString()
    : new Date().toISOString()

  const { data, error } = await supabase
    .from(SNAPSHOT_TABLE)
    .insert({
      user_id:       user.id,
      quote_id:      quoteId,
      work_order_id: workOrderId,
      job_number:    jobNumber,
      tool:          body.tool,
      analysis,
      manufacturer:  text(body.manufacturer),
      model:         text(body.model),
      symptom:       text(body.symptom, 2000),
      captured_at:   capturedAt,
    })
    .select('id')
    .single()

  if (error) {
    if (isMissingSnapshotTable(error)) return NextResponse.json({ error: NOT_APPLIED }, { status: 503 })
    console.error('[hd/diagnostic-snapshots POST] insert failed:', error.message)
    return NextResponse.json({ error: 'Could not save the diagnostic.' }, { status: 500 })
  }
  return NextResponse.json({ ok: true, id: data?.id ?? null })
}
