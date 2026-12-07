// QuickWrench diagnostic snapshots on HD quotes and work orders (migration 196).
//
// A snapshot is the analysis text a tech saw, saved onto the document it was for, with
// no expiry. Several per document. A quote snapshot has no job (quotes have no jobs);
// a work order snapshot may name a job by job_number - never by the job's id, which the
// line editor deletes and re-creates.
//
// INTERNAL ONLY. Nothing here is ever read by a customer-facing page (the quote
// approval page, the invoice pay page, the PDF, the fleet portal), and nothing here
// writes the quote's diagnosis, the work order's comments or anything on an invoice.
// The localStorage 'hd_last_quickwrench_result' pull into the diagnosis field is a
// separate, older path and is unchanged.

import type { SupabaseClient } from '@supabase/supabase-js'

export const SNAPSHOT_TABLE = 'hd_diagnostic_snapshots'

export type SnapshotTool = 'reefer' | 'truck' | 'electrical'
export const SNAPSHOT_TOOLS: readonly SnapshotTool[] = ['reefer', 'truck', 'electrical']
export const SNAPSHOT_TOOL_LABEL: Record<SnapshotTool, string> = {
  reefer:     'Reefer',
  truck:      'Truck',
  electrical: 'Electrical',
}

export function isSnapshotTool(v: unknown): v is SnapshotTool {
  return v === 'reefer' || v === 'truck' || v === 'electrical'
}

export interface DiagnosticSnapshot {
  id: string
  quote_id: string | null
  work_order_id: string | null
  job_number: number | null
  tool: SnapshotTool
  analysis: string
  manufacturer: string | null
  model: string | null
  symptom: string | null
  captured_at: string
  carried_from: string | null
}

export const SNAPSHOT_SELECT =
  'id, quote_id, work_order_id, job_number, tool, analysis, manufacturer, model, symptom, captured_at, carried_from'

/** True when migration 196 is not applied: the table is missing. */
export function isMissingSnapshotTable(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null
  if (!e) return false
  return (e.code === '42P01' || e.code === 'PGRST205') && /hd_diagnostic_snapshots/.test(String(e.message ?? ''))
}

function toSnapshot(r: Record<string, unknown>): DiagnosticSnapshot | null {
  if (!isSnapshotTool(r.tool) || typeof r.analysis !== 'string') return null
  const job = r.job_number == null ? null : Number(r.job_number)
  return {
    id:            String(r.id),
    quote_id:      (r.quote_id as string | null) ?? null,
    work_order_id: (r.work_order_id as string | null) ?? null,
    job_number:    job != null && Number.isInteger(job) && job > 0 ? job : null,
    tool:          r.tool,
    analysis:      r.analysis,
    manufacturer:  (r.manufacturer as string | null) ?? null,
    model:         (r.model as string | null) ?? null,
    symptom:       (r.symptom as string | null) ?? null,
    captured_at:   String(r.captured_at),
    carried_from:  (r.carried_from as string | null) ?? null,
  }
}

/**
 * A document's snapshots, oldest first. Read with the signed-in user's client, so RLS
 * limits it to the owner. Empty when migration 196 is not applied, or on any read
 * error - a reference panel failing must never take the document page down.
 */
export async function loadSnapshots(
  supabase: SupabaseClient,
  parent: { quoteId: string } | { workOrderId: string },
): Promise<DiagnosticSnapshot[]> {
  const q = supabase.from(SNAPSHOT_TABLE).select(SNAPSHOT_SELECT)
  const { data, error } = await ('quoteId' in parent
    ? q.eq('quote_id', parent.quoteId)
    : q.eq('work_order_id', parent.workOrderId)
  ).order('captured_at', { ascending: true })
  if (error) {
    if (!isMissingSnapshotTable(error)) console.error('[diagnostic-snapshots] read failed:', error.message)
    return []
  }
  return (data ?? []).map(r => toSnapshot(r as Record<string, unknown>)).filter((s): s is DiagnosticSnapshot => s != null)
}

/** One group per job, in job order; snapshots on no job come first as the whole document. */
export function groupByJob(snaps: DiagnosticSnapshot[]): Array<{ job: number | null; snapshots: DiagnosticSnapshot[] }> {
  const map = new Map<number | null, DiagnosticSnapshot[]>()
  for (const s of snaps) {
    const list = map.get(s.job_number) ?? []
    list.push(s)
    map.set(s.job_number, list)
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a == null ? -1 : b == null ? 1 : a - b))
    .map(([job, snapshots]) => ({ job, snapshots }))
}

/** The rows to insert when a quote's snapshots are carried onto its new work order. */
export function carriedSnapshotRows(
  quoteSnaps: Array<Record<string, unknown>>,
  workOrderId: string,
): Array<Record<string, unknown>> {
  return quoteSnaps.map(s => ({
    user_id:       s.user_id,
    quote_id:      null,
    work_order_id: workOrderId,
    // Quotes have no jobs, so a carried snapshot starts on the whole work order.
    job_number:    null,
    tool:          s.tool,
    analysis:      s.analysis,
    manufacturer:  s.manufacturer ?? null,
    model:         s.model ?? null,
    symptom:       s.symptom ?? null,
    captured_at:   s.captured_at,
    carried_from:  s.id,
  }))
}

/**
 * Copy a quote's snapshots onto the work order just made from it. Called ONLY when the
 * work order is first created, the same moment tech_name is copied; a snapshot saved
 * onto the quote afterwards stays on the quote. Never throws and never fails the
 * conversion: a missing table (196 not applied) or a failed copy is logged and the work
 * order stands.
 */
export async function carrySnapshotsToWorkOrder(
  supabase: SupabaseClient,
  quoteId: string,
  workOrderId: string,
): Promise<number> {
  try {
    const { data, error } = await supabase
      .from(SNAPSHOT_TABLE)
      .select('id, user_id, tool, analysis, manufacturer, model, symptom, captured_at')
      .eq('quote_id', quoteId)
      .order('captured_at', { ascending: true })
    if (error) {
      if (!isMissingSnapshotTable(error)) console.error('[diagnostic-snapshots] carry read failed:', error.message)
      return 0
    }
    if (!data || data.length === 0) return 0
    const { error: insErr } = await supabase
      .from(SNAPSHOT_TABLE)
      .insert(carriedSnapshotRows(data as Array<Record<string, unknown>>, workOrderId))
    if (insErr) {
      console.error('[diagnostic-snapshots] carry insert failed, work order kept:', insErr.message)
      return 0
    }
    return data.length
  } catch (err) {
    console.error('[diagnostic-snapshots] carry threw, work order kept:', err instanceof Error ? err.message : String(err))
    return 0
  }
}
