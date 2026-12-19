// ─── Labor adjustments: what the AI suggested, what the shop billed ──────────
//
// Brock, Dec 14, 2026 (C5): when the shop overrides an AI-suggested labor figure,
// store BOTH - the AI's figure and the shop's - with the job description and the
// vehicle. NOTHING READS THIS YET. It exists so the data is there when the real-world
// labor guide is built; without it every override between now and then is lost.
//
// Table labor_adjustments (migration 200). One row per overridden line per save.
//
// WHAT COUNTS AS AN OVERRIDE: a line that started from an AI estimate (it carries a
// LaborEstimate, lib/labor-estimate) and is billed at hours other than the estimate's
// suggested starting figure. A line billed exactly at the suggestion is not recorded -
// the shop did not adjust it. A line with no estimate (the tech's own hours from the
// start, a catalog card) has nothing to compare and is never recorded.
//
// TEST ACCOUNTS NEVER FEED IT. 4a8c046f is the demo/smoke account (CLAUDE.md, "Learning
// from completed work"). It is refused here, in code, and again by a CHECK constraint in
// migration 200. The other accounts CLAUDE.md lists as not real are not filtered at write
// time: whatever reads this later must apply the allowlist of real accounts, as that rule
// requires - this only makes sure the data exists.
//
// HD (Dec 19, 2026). The same table records HD quote lines (api/hd/quotes, POST and
// PUT). Migration 201 adds the UNIT: equipment_type (reefer|truck|trailer), unit_number,
// serial_number, unit_id, unit_manufacturer, unit_model - a labor time is close to
// worthless without knowing whether it was a Vector or an X2. vehicle_* stay the TRUCK
// (the one a reefer is mounted on). Before 201 is applied the row is written without the
// unit and the result says so. An HD line already recorded for that quote is not written
// again on a later save (no update policy: a record is a record).
//
// BEST EFFORT. A failure here (the table missing before 200 is applied, anything) never
// fails the save it rides on. It is logged and reported in the save's response.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { LaborEstimate } from '@/lib/labor-estimate'

/** Never recorded: the demo / smoke account (CLAUDE.md). Also refused by 200's CHECK. */
export const LABOR_ADJUSTMENT_EXCLUDED_USERS: ReadonlySet<string> = new Set([
  '4a8c046f-7db3-42bb-8422-fd47efb7678c',
])

export interface AdjustmentJob {
  /** The line's key on the document (QuickWrench job key, HD line id). */
  key?:            string | null
  description:     string
  billed_hours:    number
  labor_estimate:  LaborEstimate | null | undefined
  /** HD: the machine this line was on (migration 201). */
  equipment_type?: 'reefer' | 'truck' | 'trailer' | null
}

/** HD: the unit a job was on (migration 201). Every field optional. */
export interface AdjustmentUnit {
  unit_id?:           string | null
  unit_number?:       string | null
  serial_number?:     string | null
  unit_manufacturer?: string | null
  unit_model?:        string | null
}

/** The columns migration 201 adds. */
export const MIGRATION_201_COLUMNS = ['equipment_type', 'unit_number', 'serial_number', 'unit_id', 'unit_manufacturer', 'unit_model'] as const

export interface AdjustmentContext {
  userId:        string
  suite:         'ld' | 'hd'
  source:        string                 // 'quickwrench'
  documentType:  'quote' | 'work_order' | 'invoice'
  documentId:    string | null
  vehicle: {
    year?:   string | number | null
    make?:   string | null
    model?:  string | null
    engine?: string | null
    vin?:    string | null
  } | null
  /** HD only. When present, every row carries the 201 unit columns. */
  unit?: AdjustmentUnit | null
  /** Line keys already recorded for this document: not written again. */
  existingKeys?: ReadonlySet<string>
}

export interface LaborAdjustmentRow {
  user_id:         string
  suite:           'ld' | 'hd'
  source:          string
  document_type:   string
  document_id:     string | null
  job_key:         string | null
  job_description: string
  vehicle_year:    string | null
  vehicle_make:    string | null
  vehicle_model:   string | null
  vehicle_engine:  string | null
  vin:             string | null
  ai_low:          number
  ai_high:         number
  ai_suggested:    number
  billed_hours:    number
  // Migration 201 - HD rows only.
  equipment_type?:    string | null
  unit_number?:       string | null
  serial_number?:     string | null
  unit_id?:           string | null
  unit_manufacturer?: string | null
  unit_model?:        string | null
}

export type AdjustmentPlan =
  | { rows: LaborAdjustmentRow[]; overrides: number; skipped: null }
  | { rows: []; overrides: number; skipped: 'excluded account' }

const r2 = (n: number) => Math.round(n * 100) / 100
const txt = (v: unknown): string | null => {
  const s = v === null || v === undefined ? '' : String(v).trim()
  return s && s.toUpperCase() !== 'N/A' ? s : null
}

/** True when the billed hours are not the AI's suggested starting figure. */
export function isOverride(billed: number, e: LaborEstimate | null | undefined): e is LaborEstimate {
  if (!e || !Number.isFinite(e.suggested) || !Number.isFinite(billed)) return false
  return Math.abs(r2(billed) - r2(e.suggested)) > 0.001
}

/** The rows to write for a save. Pure - the tests call it directly. */
export function planLaborAdjustments(jobs: AdjustmentJob[], ctx: AdjustmentContext): AdjustmentPlan {
  const overridden = jobs.filter(j => isOverride(Number(j.billed_hours), j.labor_estimate))
  if (LABOR_ADJUSTMENT_EXCLUDED_USERS.has(ctx.userId)) {
    return { rows: [], overrides: overridden.length, skipped: 'excluded account' }
  }
  const v = ctx.vehicle ?? {}
  const u = ctx.unit ?? null
  const fresh = overridden.filter(j => !(j.key && ctx.existingKeys?.has(String(j.key))))
  const rows = fresh.map(j => {
    const e = j.labor_estimate as LaborEstimate
    return {
      user_id:         ctx.userId,
      suite:           ctx.suite,
      source:          ctx.source,
      document_type:   ctx.documentType,
      document_id:     ctx.documentId,
      job_key:         txt(j.key),
      job_description: String(j.description ?? '').trim() || '(no description)',
      vehicle_year:    txt(v.year),
      vehicle_make:    txt(v.make),
      vehicle_model:   txt(v.model),
      vehicle_engine:  txt(v.engine),
      vin:             txt(v.vin),
      ai_low:          r2(e.low),
      ai_high:         r2(e.high),
      ai_suggested:    r2(e.suggested),
      billed_hours:    r2(Number(j.billed_hours)),
      ...(u ? {
        equipment_type:    j.equipment_type ?? null,
        unit_number:       txt(u.unit_number),
        serial_number:     txt(u.serial_number),
        unit_id:           txt(u.unit_id),
        unit_manufacturer: txt(u.unit_manufacturer),
        unit_model:        txt(u.unit_model),
      } : {}),
    }
  })
  return { rows, overrides: overridden.length, skipped: null }
}

export interface AdjustmentResult {
  overrides: number
  recorded:  number
  skipped:   string | null
  error?:    string
}

/** Writes the plan. Never throws: the save it rides on always goes ahead. */
export async function recordLaborAdjustments(
  supabase: SupabaseClient, jobs: AdjustmentJob[], ctx: AdjustmentContext,
): Promise<AdjustmentResult> {
  const plan = planLaborAdjustments(jobs, ctx)
  if (plan.skipped) return { overrides: plan.overrides, recorded: 0, skipped: plan.skipped }
  if (plan.rows.length === 0) return { overrides: 0, recorded: 0, skipped: null }
  try {
    let { error } = await supabase.from('labor_adjustments').insert(plan.rows)
    // Migration 201 not applied: write the row without the unit, and say so.
    if (error && isMissing201Column(error.message)) {
      const bare = plan.rows.map(r => {
        const o = { ...r } as Record<string, unknown>
        for (const c of MIGRATION_201_COLUMNS) delete o[c]
        return o
      })
      ;({ error } = await supabase.from('labor_adjustments').insert(bare))
      if (!error) return { overrides: plan.overrides, recorded: bare.length, skipped: 'migration 201 not applied - unit not recorded' }
    }
    if (error) {
      const missing = /labor_adjustments/i.test(error.message) &&
        /does not exist|could not find|schema cache/i.test(error.message)
      console.warn('[labor-adjustments] not recorded:', error.message)
      return { overrides: plan.overrides, recorded: 0, skipped: missing ? 'migration 200 not applied' : 'write failed', error: error.message }
    }
    return { overrides: plan.overrides, recorded: plan.rows.length, skipped: null }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[labor-adjustments] not recorded:', msg)
    return { overrides: plan.overrides, recorded: 0, skipped: 'write failed', error: msg }
  }
}

/** True when a write failed only because migration 201's unit columns are missing. */
export function isMissing201Column(message: string | null | undefined): boolean {
  const m = String(message ?? '')
  return MIGRATION_201_COLUMNS.some(c => m.includes(c)) && /does not exist|could not find|schema cache/i.test(m)
}
