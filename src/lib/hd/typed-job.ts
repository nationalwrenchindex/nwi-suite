// ─── HD typed jobs: a job in plain words, straight to a quote line ────────────────
//
// Brock, Dec 19, 2026 - HD gets what LD got in C5. The Symptom/Question box diagnoses;
// this box takes the JOB being performed ("replace condenser fan motor", "R&R brake
// chamber axle 2 curb side") and makes it a quote line with hours, as many per quote as
// the work needs. No labor card needed - the HD catalog has 26 reefer cards, 1 truck and
// 0 trailer, so on a truck or trailer the tappable list is nearly empty.
//
// THROUGH THE HARDENING, NOT AROUND IT. A typed job is posted to the SAME route as that
// tab's diagnosis and answered under the SAME system prompt:
//   reefer   -> /api/hd/quickwrench, reefer SYSTEM_PROMPT (Type A/B/C electrical, motor
//               supply vs 12VDC control, NEVER GENERALIZE, cross-references, hours only)
//   truck    -> /api/hd/truck-diagnostic, TRUCK_SYSTEM_PROMPT (the same electrical rules)
//   trailer  -> /api/hd/truck-diagnostic, TRUCK_SYSTEM_PROMPT + TRAILER_SAFETY_ADDENDUM
// with the job added to the USER turn (typedJobDirective) - nothing in the system prompt
// is replaced or loosened. The answer comes back in the same sections and renders through
// the same AnalysisCard -> safetyBlocksFor (lib/hd/qw-analysis) as a diagnosis.
//
// EQUIPMENT. Each tab sends its own machine: the reefer unit (manufacturer, model, unit
// type, serial), the truck (year/make/model, engine brand and model), the trailer (year,
// make, model, VIN). The directive names the equipment in capitals so a reefer job, a
// truck job and a trailer job are never answered as each other.
//
// CLIENT-SAFE. The prompts live in lib/hd/typed-job-prompts (server only), so the
// QuickWrench page can build lines from this file without shipping any prompt text.
//
// HOURS. The answer's labelled labor lines are read by parseDiagnosisLabor (lib/labor-
// estimate): a range's midpoint in TENTHS, marked ESTIMATED with the range beside it. The
// shop's own figure is what bills; an override is recorded (lib/labor-adjustments).

import { parseDiagnosisLabor, readLaborEstimate, type LaborEstimate } from '@/lib/labor-estimate'
import { parseAnalysis, stripLaborLines } from '@/lib/hd/qw-analysis'
import type { AdjustmentJob, AdjustmentUnit } from '@/lib/labor-adjustments'

export type HdEquipment = 'reefer' | 'truck' | 'trailer'
export const HD_EQUIPMENT: readonly HdEquipment[] = ['reefer', 'truck', 'trailer']

export const EQUIPMENT_LABEL: Record<HdEquipment, string> = {
  reefer:  'REEFER UNIT (transport refrigeration unit)',
  truck:   'TRUCK (chassis and engine)',
  trailer: 'TRAILER (not the truck, not the engine, not a reefer unit)',
}

export function isHdEquipment(v: unknown): v is HdEquipment {
  return v === 'reefer' || v === 'truck' || v === 'trailer'
}

/** The longest typed job accepted. */
export const TYPED_JOB_MAX = 300

/** A typed job as sent, trimmed; '' when there is none. */
export function cleanTypedJob(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, TYPED_JOB_MAX) : ''
}

// ── The quote line ────────────────────────────────────────────────────────────────

/** A typed job as the hand-off carries it to the quote (same shape as the page's HandoffLine). */
export interface TypedJobLine {
  id:                     string
  type:                   'labor'
  description:            string
  book_hours:             number
  book_hours_max:         number
  mobile_hours:           number
  mobile_hours_max:       number
  requires_refrigeration: boolean
  recharge_added:         boolean
  part_number:            string
  quantity:               number
  unit_cost:              number
  amount:                 number
  amount_max:             number
  labor_estimate?:        LaborEstimate
  /** Which machine the job was on - recorded with an override (migration 201). */
  equipment_type:         HdEquipment
  /** The repair procedure (COMMON FIX), as the line's shop-only detail (migration 197). */
  detail?:                string
}

/**
 * The quote line for a typed job's answer. Hours start at the AI range's midpoint in
 * tenths (parseDiagnosisLabor, mobile figure - HD bills mobile hours); `hours` is the
 * shop's own figure when it changed it here. No figure in the answer: 0 hours and no
 * estimate - never an invented hour.
 */
export function typedJobLine(input: {
  id: string; job: string; equipment: HdEquipment; answer: string; hours?: number | null
}): TypedJobLine {
  const labor = parseDiagnosisLabor(input.answer)
  const est = labor.mobile
  const suggested = est?.suggested ?? 0
  const typed = Number(input.hours)
  const mobile = input.hours != null && Number.isFinite(typed) && typed >= 0 ? typed : suggested
  const book = labor.book?.suggested ?? mobile
  const fix = parseAnalysis(input.answer).find(s => s.key === 'COMMON FIX')
  const detail = fix ? stripLaborLines(fix.content).trim() : ''
  return {
    id:                     input.id,
    type:                   'labor',
    description:            input.job,
    book_hours:             book, book_hours_max: book,
    mobile_hours:           mobile, mobile_hours_max: mobile,
    requires_refrigeration: false,
    recharge_added:         false,
    part_number: '', quantity: 1, unit_cost: 0, amount: 0, amount_max: 0,
    ...(est ? { labor_estimate: est } : {}),
    equipment_type:         input.equipment,
    ...(detail ? { detail } : {}),
  }
}

// ── Reading a saved HD quote for the override record ─────────────────────────────

const txt = (v: unknown): string | null => {
  const s = v === null || v === undefined ? '' : String(v).trim()
  return s || null
}

/** Every AI-estimated labor line on a stored hd_quotes row, as the recorder takes it.
 *  The machine comes from the LINE (hd_quotes has no service_type column): typed-job
 *  lines and QuickWrench diagnosis lines both carry equipment_type; a line without one
 *  records NULL - never a guess. */
export function hdQuoteAdjustmentJobs(row: Record<string, unknown>): AdjustmentJob[] {
  const lines = Array.isArray(row.line_items) ? row.line_items as Array<Record<string, unknown>> : []
  return lines
    .filter(l => (l.type ?? 'labor') === 'labor' && readLaborEstimate(l.labor_estimate))
    .map(l => ({
      key:            txt(l.id),
      description:    String(l.description ?? ''),
      billed_hours:   Number(l.mobile_hours ?? 0),
      labor_estimate: readLaborEstimate(l.labor_estimate),
      equipment_type: isHdEquipment(l.equipment_type) ? l.equipment_type : null,
    }))
}

/** The unit on a stored hd_quotes row: the reefer, the engine, or the trailer. */
export function hdQuoteUnit(row: Record<string, unknown>): AdjustmentUnit {
  return {
    unit_id:           txt(row.unit_id),
    unit_number:       txt(row.unit_number),
    serial_number:     txt(row.unit_serial),
    unit_manufacturer: txt(row.unit_manufacturer),
    unit_model:        txt(row.unit_model),
  }
}

/** The truck the unit is on (a reefer's truck, the truck itself), from a stored hd_quotes row. */
export function hdQuoteVehicle(row: Record<string, unknown>) {
  return { year: txt(row.truck_year), make: txt(row.truck_make), model: txt(row.truck_model), engine: null, vin: txt(row.vin) }
}

// ── The answer as a diagnostic snapshot (safety on the work order) ───────────────────
//
// Dec 19, 2026. A trailer job showed the cage-the-spring-brake block in QuickWrench but
// not on the work order the tech works from: the line carries only the procedure
// (detail), and the work order's safety banner (components/hd/WorkOrderSafetyBanner)
// reads saved QuickWrench results - migration 196's snapshots. So the typed job's whole
// answer is saved as a snapshot on the quote it creates, through the same endpoint the
// "Save to a quote" button uses (/api/hd/diagnostic-snapshots). Converting the quote
// copies it onto the work order (carrySnapshotsToWorkOrder) and the banner renders its
// safety blocks through the same safetyBlocksFor the QuickWrench page used. Nothing is
// copied into a line, a comment or anything customer-facing.
//
// The snapshot table's tool is reefer | truck | electrical (196), so a TRAILER job is
// saved under 'truck' - the route that answered it - and says "Trailer" in its symptom.

export interface TypedJobSnapshot {
  tool:         'reefer' | 'truck'
  analysis:     string
  manufacturer: string | null
  model:        string | null
  symptom:      string
  /** Which hand-off line it belongs to: saved only while that line is still on the quote. */
  line_id:      string
}

export function typedJobSnapshot(input: {
  line_id: string; job: string; equipment: HdEquipment; answer: string; manufacturer?: string | null; model?: string | null
}): TypedJobSnapshot {
  const t = (v: string | null | undefined) => (v ?? '').trim() || null
  return {
    tool:         input.equipment === 'reefer' ? 'reefer' : 'truck',
    analysis:     input.answer,
    manufacturer: t(input.manufacturer),
    model:        t(input.model),
    symptom:      `${input.equipment === 'trailer' ? 'Trailer' : input.equipment === 'truck' ? 'Truck' : 'Reefer'} job: ${input.job}`.slice(0, 500),
    line_id:      input.line_id,
  }
}

/** The snapshots handed off with a quote, read back defensively (localStorage is untrusted). */
export function readTypedJobSnapshots(v: unknown): TypedJobSnapshot[] {
  if (!Array.isArray(v)) return []
  return v.flatMap(x => {
    const o = (x ?? {}) as Record<string, unknown>
    if ((o.tool !== 'reefer' && o.tool !== 'truck') || typeof o.analysis !== 'string' || !o.analysis.trim()) return []
    return [{
      tool: o.tool, analysis: o.analysis,
      manufacturer: typeof o.manufacturer === 'string' ? o.manufacturer : null,
      model: typeof o.model === 'string' ? o.model : null,
      symptom: typeof o.symptom === 'string' ? o.symptom : '',
      line_id: typeof o.line_id === 'string' ? o.line_id : '',
    }]
  })
}
