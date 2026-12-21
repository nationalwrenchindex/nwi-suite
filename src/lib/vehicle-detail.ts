// DECODED VEHICLE DETAIL ON DOCUMENTS (Phase 14; columns from migration 202).
//
// Phase 9 traced the decoded vehicle from quote to work order to invoice and found the
// ENGINE dropped at every HD hop (no column) and at the LD quote -> work order and
// quote -> invoice hops (LD documents stored only vehicle_id, read live). This is the
// one place that says what each document carries:
//
//   HD  hd_quotes / hd_work_orders / hd_invoices . truck_engine, truck_engine_info
//       - written by the VIN decode on the quote, work order and invoice forms (and
//       editable), carried at every conversion like truck_make/model/year and vin.
//   LD  quotes / work_orders / invoices . vehicle_year, _make, _model, _vin, _engine,
//       _trim, _engine_info - the vehicle AS IT WAS when the document was written,
//       taken from the vehicle when the document is created or its vehicle changes,
//       and carried from the source document at every conversion (the source's
//       recorded value wins; the vehicle only fills what it left empty).
//
// engine_info is NHTSA's "Other Engine Info", where cylinder deactivation (GM AFM /
// DFM, Chrysler MDS, Honda VCM, "DOD") is stated. hasCylinderDeactivation reads it so
// the screens can say so - those engines have their own lifter and oil-pressure faults.
//
// Pure except ldVehicleSnapshotFor, which reads one vehicles row.

import type { SupabaseClient } from '@supabase/supabase-js'

export const HD_ENGINE_COLUMNS = ['truck_engine', 'truck_engine_info'] as const
export const LD_VEHICLE_COLUMNS = [
  'vehicle_year', 'vehicle_make', 'vehicle_model', 'vehicle_vin', 'vehicle_engine', 'vehicle_trim', 'vehicle_engine_info',
] as const
/** vehicles column -> LD document column. */
export const LD_VEHICLE_MAP: Record<string, (typeof LD_VEHICLE_COLUMNS)[number]> = {
  year: 'vehicle_year', make: 'vehicle_make', model: 'vehicle_model', vin: 'vehicle_vin',
  engine: 'vehicle_engine', trim: 'vehicle_trim', engine_info: 'vehicle_engine_info',
}

const txt = (v: unknown): string | null => {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  return s ? s : null
}

/** The HD engine columns a converted document carries from its source. */
export function hdEngineCarry(source: Record<string, unknown> | null | undefined): Record<string, string | null> {
  const s = source ?? {}
  return { truck_engine: txt(s.truck_engine), truck_engine_info: txt(s.truck_engine_info) }
}

/**
 * The LD vehicle columns a document carries: the source document's recorded values,
 * and from the vehicle row only what the source left empty. Either may be absent.
 */
export function ldVehicleCarry(
  source: Record<string, unknown> | null | undefined,
  vehicle?: Record<string, unknown> | null,
): Record<string, string | null> {
  const s = source ?? {}
  const v = vehicle ?? {}
  const out: Record<string, string | null> = {}
  for (const [from, to] of Object.entries(LD_VEHICLE_MAP)) out[to] = txt(s[to]) ?? txt(v[from])
  return out
}

/** The snapshot of one vehicle, for a document being written against it. All seven
 *  columns, null where the vehicle has nothing; {} when there is no vehicle or it
 *  cannot be read (the document then saves exactly as before). */
export async function ldVehicleSnapshotFor(supabase: SupabaseClient, vehicleId: unknown): Promise<Record<string, string | null>> {
  const id = txt(vehicleId)
  if (!id) return {}
  const { data, error } = await supabase.from('vehicles').select('year, make, model, vin, engine, trim, engine_info').eq('id', id).maybeSingle()
  if (error || !data) return {}
  return ldVehicleCarry(null, data as Record<string, unknown>)
}

/** Only the keys that have a value: for filling a document without clearing anything. */
export function filledOnly(cols: Record<string, string | null>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(cols)) if (v) out[k] = v
  return out
}

const DEACTIVATION = /\b(AFM|DFM|DOD|MDS|VCM)\b|active fuel management|dynamic fuel management|displacement on demand|multi-?displacement|variable cylinder management|cylinder deactivation/i

/** True when the decoded engine info states cylinder deactivation (AFM/DOD and kin). */
export function hasCylinderDeactivation(info: unknown): boolean {
  const s = txt(info)
  return !!s && DEACTIVATION.test(s)
}

/** One line for a screen: the engine, then "cylinder deactivation (AFM/DOD)" when the
 *  decode says so. Empty when there is no engine detail at all. */
export function engineLine(engine: unknown, info: unknown): string {
  const e = txt(engine)
  const flag = hasCylinderDeactivation(info) ? 'cylinder deactivation (AFM/DOD)' : null
  return [e, flag].filter(Boolean).join(' - ')
}

/**
 * The LD vehicle columns for a document written from `source` (a quote or work order
 * being converted, or the row being created): the source's recorded values, the
 * vehicle filling only what it left empty. {} when there is no vehicle and nothing
 * recorded, so a document without one saves exactly as before.
 */
export async function ldVehicleCarryFor(supabase: SupabaseClient, source: Record<string, unknown>): Promise<Record<string, string | null>> {
  const id = txt(source.vehicle_id)
  let vehicle: Record<string, unknown> | null = null
  if (id) {
    const { data } = await supabase.from('vehicles').select('year, make, model, vin, engine, trim, engine_info').eq('id', id).maybeSingle()
    vehicle = (data ?? null) as Record<string, unknown> | null
  }
  const out = ldVehicleCarry(source, vehicle)
  return Object.values(out).some(Boolean) ? out : {}
}

/**
 * On an EDIT: when the document's vehicle changes, its snapshot becomes the new
 * vehicle's (all seven columns, cleared when the vehicle is removed). Unchanged vehicle,
 * nothing - a recorded value is never re-read from a vehicle row edited since.
 */
export async function ldVehicleOnChange(
  supabase: SupabaseClient, table: 'quotes' | 'work_orders' | 'invoices', id: string, nextVehicleId: unknown,
): Promise<Record<string, string | null>> {
  const { data } = await supabase.from(table).select('vehicle_id').eq('id', id).maybeSingle()
  if (!data) return {}
  const before = txt((data as Record<string, unknown>).vehicle_id)
  const next = txt(nextVehicleId)
  if (before === next) return {}
  if (!next) return Object.fromEntries(LD_VEHICLE_COLUMNS.map(c => [c, null]))
  return ldVehicleCarry(null, await (async () => {
    const { data: v } = await supabase.from('vehicles').select('year, make, model, vin, engine, trim, engine_info').eq('id', next).maybeSingle()
    return (v ?? null) as Record<string, unknown> | null
  })())
}

/** The LD document's trim and engine, as recorded on it: "LT - 5.3L 8-cyl - cylinder
 *  deactivation (AFM/DOD)". Empty when the document recorded neither. */
export function ldVehicleDetailLine(doc: Record<string, unknown> | null | undefined): string {
  const d = doc ?? {}
  return [txt(d.vehicle_trim), engineLine(d.vehicle_engine, d.vehicle_engine_info) || null].filter(Boolean).join(' - ')
}
