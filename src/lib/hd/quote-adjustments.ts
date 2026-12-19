// ─── HD quote saves -> labor_adjustments ───────────────────────────────────────
//
// Called by api/hd/quotes (POST) and api/hd/quotes/[id] (PUT) with the row as SAVED.
// Every labor line that started from an AI estimate (a typed job, a diagnosis line) and
// is billed at other than the AI's suggested hours is recorded once, with the unit
// (migration 201) and the truck. Never for 4a8c046f (lib/labor-adjustments). Never
// fails the save: the result rides along in the response.

import type { SupabaseClient } from '@supabase/supabase-js'
import { recordLaborAdjustments, type AdjustmentResult } from '@/lib/labor-adjustments'
import { hdQuoteAdjustmentJobs, hdQuoteUnit, hdQuoteVehicle } from '@/lib/hd/typed-job'

export async function recordHdQuoteAdjustments(
  supabase: SupabaseClient, userId: string, quote: Record<string, unknown> | null,
): Promise<AdjustmentResult | null> {
  if (!quote?.id) return null
  const jobs = hdQuoteAdjustmentJobs(quote)
  if (jobs.length === 0) return { overrides: 0, recorded: 0, skipped: null }
  // Lines this quote already recorded (an earlier save) are not written again.
  let existingKeys = new Set<string>()
  try {
    const { data } = await supabase.from('labor_adjustments').select('job_key').eq('document_id', String(quote.id))
    existingKeys = new Set((data ?? []).map(r => String((r as { job_key?: unknown }).job_key ?? '')).filter(Boolean))
  } catch { /* the insert below reports a missing table */ }
  return recordLaborAdjustments(supabase, jobs, {
    userId, suite: 'hd', source: 'hd_quote', documentType: 'quote', documentId: String(quote.id),
    vehicle: hdQuoteVehicle(quote), unit: hdQuoteUnit(quote), existingKeys,
  })
}
