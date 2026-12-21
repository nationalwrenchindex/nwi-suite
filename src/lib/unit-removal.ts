// REMOVING A UNIT NEVER REMOVES A FINANCIAL DOCUMENT.
//
// An invoice is a record of money that changed hands. A work order is the job it was
// billed from, and a quote is what the customer was told. Taking a vehicle or a piece
// of equipment off a shop's books - sold, scrapped, the customer moved on - must not
// take any of those with it: the shop still owes tax on them, the customer can still
// dispute them, and the year-end figures are built from them. So this feature has
// exactly two outcomes and neither deletes a document:
//
//   retire  - the unit row stays, flagged (vehicles.retired_at, hd_units.active=false).
//             It drops out of every picker; its documents keep linking to it.
//   delete  - the unit row goes. Before it does, every document that points at it has
//             the unit's description written onto itself (the snapshot columns from
//             migration 202) and its link cleared, so it still prints the unit it was
//             for. Only then is the unit deleted.
//
// What the unit OWNS goes with a delete by CASCADE, so a delete is refused while the
// unit owns any HISTORY - hand-logged service visits on LD, Fleet Pro service entries,
// fuel, pre-trip and meter records, compliance documents, and the EPA refrigerant log
// on HD. Those are the unit's service history; the answer for them is retire. Setup
// rows (reefer details, registration, PM schedules) are part of the unit and go with it.
//
// Nothing un-retires. There is no endpoint and no control for it, deliberately: a
// retired unit that should come back is added again.
//
// Pure: no database here, so scripts/verify-unit-removal.ts holds every rule.

export type UnitProduct = 'ld' | 'hd'

/** One table a unit is linked from, and how the dialog names it. */
export interface UnitLink {
  table:    string
  column:   string
  singular: string
  plural:   string
  /** history is destroyed by a delete (CASCADE, or no text of its own); documents are not. */
  kind:     'document' | 'history'
}

const doc  = (table: string, column: string, singular: string, plural: string): UnitLink => ({ table, column, singular, plural, kind: 'document' })
const hist = (table: string, column: string, singular: string, plural: string): UnitLink => ({ table, column, singular, plural, kind: 'history' })

// Order is the order the dialog lists them in: money first.
export const UNIT_LINKS: Record<UnitProduct, UnitLink[]> = {
  ld: [
    doc ('work_orders',     'vehicle_id', 'work order',     'work orders'),
    doc ('invoices',        'vehicle_id', 'invoice',        'invoices'),
    doc ('quotes',          'vehicle_id', 'quote',          'quotes'),
    doc ('jobs',            'vehicle_id', 'booked job',     'booked jobs'),
    hist('service_history', 'vehicle_id', 'service record', 'service records'),
  ],
  hd: [
    doc ('hd_work_orders',           'unit_id', 'work order',            'work orders'),
    doc ('hd_invoices',              'unit_id', 'invoice',               'invoices'),
    doc ('hd_quotes',                'unit_id', 'quote',                 'quotes'),
    doc ('hd_pm_checklists',         'unit_id', 'PM checklist',          'PM checklists'),
    doc ('hd_dot_inspections',       'unit_id', 'DOT inspection',        'DOT inspections'),
    doc ('hd_aerial_inspections',    'unit_id', 'aerial inspection',     'aerial inspections'),
    doc ('hd_equipment_inspections', 'unit_id', 'equipment inspection',  'equipment inspections'),
    // The EPA refrigerant log keeps no unit text of its own, and it is a record the shop
    // must be able to produce. It is history: it blocks a delete.
    hist('hd_epa_log',                    'unit_id', 'EPA refrigerant entry', 'EPA refrigerant entries'),
    hist('fleet_pro_service_entries',     'unit_id', 'fleet service entry',   'fleet service entries'),
    hist('fleet_pro_fuel_log',            'unit_id', 'fuel log entry',        'fuel log entries'),
    hist('fleet_pro_pretrip_inspections', 'unit_id', 'pre-trip inspection',   'pre-trip inspections'),
    hist('fleet_pro_unit_meter_readings', 'unit_id', 'meter reading',         'meter readings'),
    hist('fleet_pro_compliance_docs',     'unit_id', 'compliance document',   'compliance documents'),
  ],
}

/** Rows per linked table, keyed by table name. A table missing from the map counts 0. */
export type UnitCounts = Record<string, number>

export interface UnitCountLine { table: string; label: string; count: number; kind: UnitLink['kind'] }

/** The non-zero counts, named, in dialog order: "4 work orders", "1 invoice". */
export function countLines(product: UnitProduct, counts: UnitCounts): UnitCountLine[] {
  return UNIT_LINKS[product]
    .map(l => ({ l, n: Math.max(0, Math.trunc(Number(counts[l.table] ?? 0)) || 0) }))
    .filter(x => x.n > 0)
    .map(({ l, n }) => ({ table: l.table, label: `${n} ${n === 1 ? l.singular : l.plural}`, count: n, kind: l.kind }))
}

/** "4 work orders, 2 invoices, 1 quote" - or '' when nothing is linked. */
export function describeCounts(product: UnitProduct, counts: UnitCounts): string {
  return countLines(product, counts).map(c => c.label).join(', ')
}

export function totals(product: UnitProduct, counts: UnitCounts): { documents: number; history: number; all: number } {
  let documents = 0, history = 0
  for (const c of countLines(product, counts)) {
    if (c.kind === 'document') documents += c.count
    else history += c.count
  }
  return { documents, history, all: documents + history }
}

export type UnitRemovalAction = 'delete' | 'retire' | 'refuse'

export interface UnitRemovalDecision {
  action: UnitRemovalAction
  reason: string
}

/**
 * What removing this unit does. `keepHistory` is the dialog's checkbox and has no
 * default here: the routes reject a request that leaves it out.
 */
export function decideUnitRemoval(
  unit: { product: UnitProduct; retired: boolean },
  counts: UnitCounts,
  { keepHistory }: { keepHistory: boolean },
): UnitRemovalDecision {
  const t = totals(unit.product, counts)
  if (t.all === 0) {
    return { action: 'delete', reason: 'Nothing on file links to this unit.' }
  }
  if (keepHistory) {
    if (unit.retired) return { action: 'refuse', reason: 'This unit is already retired.' }
    return { action: 'retire', reason: `Its ${describeCounts(unit.product, counts)} stay on file.` }
  }
  if (t.history > 0) {
    const lost = countLines(unit.product, counts).filter(c => c.kind === 'history').map(c => c.label).join(', ')
    return {
      action: 'refuse',
      reason: `Deleting this unit would also delete its ${lost}. Keep service history and retire it instead.`,
    }
  }
  return {
    action: 'delete',
    reason: `Its ${describeCounts(unit.product, counts)} stay on file but will no longer link back to the unit.`,
  }
}

// ── The dialog's wording, here so the verify script holds it too ──

export const KEEP_HISTORY_HELP = 'Unit is hidden from job pickers but its past work stays on file.'

/** The checkbox shows, and starts checked, whenever anything links to the unit. */
export function showsKeepHistory(product: UnitProduct, counts: UnitCounts): boolean {
  return totals(product, counts).all > 0
}

export function removeButtonLabel(product: UnitProduct, counts: UnitCounts, keepHistory: boolean): string {
  return showsKeepHistory(product, counts) && keepHistory ? 'Retire unit' : 'Delete unit'
}

/** The plain warning shown when the box is unchecked and documents exist; null otherwise. */
export function deleteWarning(product: UnitProduct, counts: UnitCounts, keepHistory: boolean): string | null {
  if (keepHistory || !showsKeepHistory(product, counts)) return null
  return `The unit record goes away. Its ${describeCounts(product, counts)} stay on file but will no longer link back to it.`
}

/** keepHistory from a request body: a boolean, or null when missing or not a boolean. */
export function readKeepHistory(body: unknown): boolean | null {
  const v = (body as { keepHistory?: unknown } | null)?.keepHistory
  return typeof v === 'boolean' ? v : null
}

// ── Document snapshots: what a document keeps of its unit once the link is gone ──

/** LD: vehicle column -> document snapshot column (migration 202). */
export const LD_SNAPSHOT: Record<string, string> = {
  year: 'vehicle_year', make: 'vehicle_make', model: 'vehicle_model', vin: 'vehicle_vin',
  engine: 'vehicle_engine', trim: 'vehicle_trim', engine_info: 'vehicle_engine_info',
}

/** HD: per document table, hd_units column -> the document's own unit text column. */
export const HD_SNAPSHOT: Record<string, Record<string, string>> = {
  hd_work_orders:           { unit_number: 'unit_number', manufacturer: 'unit_manufacturer', model: 'unit_model', serial_number: 'unit_serial', year: 'unit_year' },
  hd_invoices:              { unit_number: 'unit_number', manufacturer: 'unit_manufacturer', model: 'unit_model', serial_number: 'unit_serial', year: 'unit_year' },
  hd_quotes:                { unit_number: 'unit_number', manufacturer: 'unit_manufacturer', model: 'unit_model', serial_number: 'unit_serial', year: 'unit_year' },
  hd_dot_inspections:       { unit_number: 'unit_number', manufacturer: 'unit_manufacturer', model: 'unit_model', serial_number: 'unit_serial' },
  hd_aerial_inspections:    { unit_number: 'unit_number', manufacturer: 'unit_make',         model: 'unit_model', serial_number: 'unit_serial' },
  hd_equipment_inspections: { unit_number: 'unit_number', manufacturer: 'unit_make',         model: 'unit_model', serial_number: 'unit_serial' },
  hd_pm_checklists:         { unit_number: 'unit_number' },
}

/**
 * The snapshot patch for one document: the unit's values for the snapshot columns the
 * document has left EMPTY. A value the document already recorded is never overwritten -
 * it is what was printed, and the unit may have been edited since.
 */
export function snapshotPatch(
  map: Record<string, string>,
  unit: Record<string, unknown>,
  document: Record<string, unknown>,
): Record<string, string> {
  const patch: Record<string, string> = {}
  for (const [from, to] of Object.entries(map)) {
    const have = document[to]
    if (have !== null && have !== undefined && String(have).trim() !== '') continue
    const v = unit[from]
    if (v === null || v === undefined || String(v).trim() === '') continue
    patch[to] = String(v)
  }
  return patch
}

/**
 * A document's vehicle for display: the live join when the vehicle still exists, else
 * rebuilt from the document's own snapshot columns, else null. LD renderers read
 * `doc.vehicle`; this keeps them printing the vehicle after it was deleted.
 */
export function vehicleFromSnapshot<T>(row: T): T {
  if (!row || typeof row !== 'object') return row
  const r = row as unknown as Record<string, unknown>
  if (r.vehicle) return row
  const has = (k: string) => r[k] !== null && r[k] !== undefined && String(r[k]).trim() !== ''
  if (!['vehicle_year', 'vehicle_make', 'vehicle_model', 'vehicle_vin'].some(has)) return row
  const yr = has('vehicle_year') ? Number(r.vehicle_year) : null
  return {
    ...r,
    vehicle: {
      id:     null,
      year:   yr !== null && Number.isFinite(yr) ? yr : null,
      make:   has('vehicle_make')  ? String(r.vehicle_make)  : null,
      model:  has('vehicle_model') ? String(r.vehicle_model) : null,
      vin:    has('vehicle_vin')   ? String(r.vehicle_vin)   : null,
      engine: has('vehicle_engine') ? String(r.vehicle_engine) : null,
      trim:   has('vehicle_trim')  ? String(r.vehicle_trim)  : null,
      unit_number: has('unit_number') ? String(r.unit_number) : null,
    },
  } as unknown as T
}

/** The snapshot columns, for selects that list columns instead of `*`. */
export const LD_SNAPSHOT_SELECT = 'vehicle_year, vehicle_make, vehicle_model, vehicle_vin, vehicle_engine, vehicle_trim'
