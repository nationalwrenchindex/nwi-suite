// REMOVING A CUSTOMER NEVER REMOVES A VEHICLE, A UNIT OR A DOCUMENT.
//
// Same shape as lib/unit-removal.ts (read its header first). A customer is deleted
// outright only when NOTHING is on file for them: no vehicles (LD) or units (HD), no
// quote, work order, invoice, booked job or inspection, and on HD no Fleet Pro record.
// With any of those the only offer is RETIRE - customers.retired_at /
// hd_fleet_accounts.retired_at - which takes the customer off every picker and leaves
// everything they own exactly as it is. Nothing un-retires.
//
// Why there is no "delete anyway": deleting a customer used to delete their vehicles
// and those vehicles' service history by CASCADE (vehicles.customer_id, migration 001).
// Migration 202 made that FK RESTRICT, so the database now refuses it too - this module
// refuses first, with the counts, instead of surfacing a foreign-key error. On HD the
// Fleet Pro tables still CASCADE off hd_fleet_accounts, so a Fleet Pro record blocks a
// delete the same way, and a live Fleet Pro subscription blocks even a retire: hiding
// the account would leave its portal and its billing running on a customer the shop
// can no longer see.
//
// Pure: no database here; scripts/verify-customer-delete.ts holds every rule.

export type CustomerProduct = 'ld' | 'hd'

export interface CustomerLink {
  table:    string
  column:   string
  singular: string
  plural:   string
  kind:     'vehicle' | 'document' | 'fleet_pro'
}
const L = (kind: CustomerLink['kind']) => (table: string, column: string, singular: string, plural: string): CustomerLink => ({ table, column, singular, plural, kind })
const veh = L('vehicle'), doc = L('document'), fp = L('fleet_pro')

// Vehicles first: the brief's "2 vehicles, 3 invoices, 1 work order".
export const CUSTOMER_LINKS: Record<CustomerProduct, CustomerLink[]> = {
  ld: [
    veh('vehicles',       'customer_id', 'vehicle',        'vehicles'),
    doc('invoices',       'customer_id', 'invoice',        'invoices'),
    doc('work_orders',    'customer_id', 'work order',     'work orders'),
    doc('quotes',         'customer_id', 'quote',          'quotes'),
    doc('jobs',           'customer_id', 'booked job',     'booked jobs'),
    doc('inspections',    'customer_id', 'inspection',     'inspections'),
    // HD documents can name an LD customer row too (the HD forms' customer search).
    doc('hd_invoices',    'customer_id', 'HD invoice',     'HD invoices'),
    doc('hd_work_orders', 'customer_id', 'HD work order',  'HD work orders'),
    doc('hd_quotes',      'customer_id', 'HD quote',       'HD quotes'),
  ],
  hd: [
    veh('hd_units',                 'fleet_account_id', 'unit',                 'units'),
    doc('hd_invoices',              'fleet_account_id', 'invoice',              'invoices'),
    doc('hd_work_orders',           'fleet_account_id', 'work order',           'work orders'),
    doc('hd_quotes',                'fleet_account_id', 'quote',                'quotes'),
    doc('hd_dot_inspections',       'fleet_account_id', 'DOT inspection',       'DOT inspections'),
    doc('hd_aerial_inspections',    'fleet_account_id', 'aerial inspection',    'aerial inspections'),
    doc('hd_equipment_inspections', 'fleet_account_id', 'equipment inspection', 'equipment inspections'),
    fp('fleet_pro_members',             'fleet_account_id', 'Fleet Pro member',        'Fleet Pro members'),
    fp('fleet_pro_drivers',             'fleet_account_id', 'Fleet Pro driver',        'Fleet Pro drivers'),
    fp('fleet_pro_service_entries',     'fleet_account_id', 'fleet service entry',     'fleet service entries'),
    fp('fleet_pro_fuel_log',            'fleet_account_id', 'fuel log entry',          'fuel log entries'),
    fp('fleet_pro_pretrip_inspections', 'fleet_account_id', 'pre-trip inspection',     'pre-trip inspections'),
    fp('fleet_pro_unit_meter_readings', 'fleet_account_id', 'meter reading',           'meter readings'),
    fp('fleet_pro_compliance_docs',     'fleet_account_id', 'compliance document',     'compliance documents'),
    fp('fleet_pro_fleet_compliance',    'fleet_account_id', 'fleet compliance record', 'fleet compliance records'),
    fp('fleet_pro_driver_incidents',    'fleet_account_id', 'driver incident',         'driver incidents'),
    fp('fleet_pro_pm_schedules',        'fleet_account_id', 'PM schedule',             'PM schedules'),
    fp('fleet_pro_unit_registration',   'fleet_account_id', 'unit registration',       'unit registrations'),
    fp('fleet_pro_reseller_accounts',   'fleet_account_id', 'Fleet Pro partner link',  'Fleet Pro partner links'),
  ],
}

export type CustomerCounts = Record<string, number>

export interface CustomerCountLine { table: string; label: string; count: number; kind: CustomerLink['kind'] }

export function customerCountLines(product: CustomerProduct, counts: CustomerCounts): CustomerCountLine[] {
  return CUSTOMER_LINKS[product]
    .map(l => ({ l, n: Math.max(0, Math.trunc(Number(counts[l.table] ?? 0)) || 0) }))
    .filter(x => x.n > 0)
    .map(({ l, n }) => ({ table: l.table, label: `${n} ${n === 1 ? l.singular : l.plural}`, count: n, kind: l.kind }))
}

/** "2 vehicles, 3 invoices, 1 work order" - vehicles first, named separately; '' when nothing. */
export function describeCustomerCounts(product: CustomerProduct, counts: CustomerCounts): string {
  return customerCountLines(product, counts).map(c => c.label).join(', ')
}

export function customerTotals(product: CustomerProduct, counts: CustomerCounts): { vehicles: number; documents: number; fleetPro: number; all: number } {
  let vehicles = 0, documents = 0, fleetPro = 0
  for (const c of customerCountLines(product, counts)) {
    if (c.kind === 'vehicle') vehicles += c.count
    else if (c.kind === 'document') documents += c.count
    else fleetPro += c.count
  }
  return { vehicles, documents, fleetPro, all: vehicles + documents + fleetPro }
}

export type CustomerRemovalAction = 'delete' | 'retire' | 'refuse'
export interface CustomerRemovalDecision { action: CustomerRemovalAction; reason: string }

/**
 * What removing this customer does. There is no choice to make: delete when nothing
 * is on file, retire otherwise. `fleetProLive` is an HD account with a running Fleet
 * Pro subscription - refused outright (see the header).
 */
export function decideCustomerRemoval(
  customer: { product: CustomerProduct; retired: boolean; fleetProLive?: boolean },
  counts: CustomerCounts,
): CustomerRemovalDecision {
  if (customer.fleetProLive) {
    return { action: 'refuse', reason: 'This customer has a live Fleet Pro subscription. Cancel it first, then remove the customer.' }
  }
  const t = customerTotals(customer.product, counts)
  if (t.all === 0) return { action: 'delete', reason: 'Nothing is on file for this customer.' }
  if (customer.retired) return { action: 'refuse', reason: 'This customer is already retired.' }
  const what = customer.product === 'ld' ? 'vehicles' : 'units'
  return {
    action: 'retire',
    reason: `On file: ${describeCustomerCounts(customer.product, counts)}. Retiring hides the customer from every picker; their ${what} and documents stay exactly as they are.`,
  }
}

export function customerButtonLabel(decision: CustomerRemovalDecision | null): string {
  return decision?.action === 'retire' ? 'Retire customer' : 'Delete customer'
}

/** Fleet Pro statuses that mean the portal and its billing are running (cron/fleet-pro-compliance-alerts). */
export const FLEET_PRO_LIVE = new Set(['active', 'trialing', 'past_due'])
export function isFleetProLive(row: { fleet_pro_enabled?: unknown; fleet_pro_status?: unknown } | null | undefined): boolean {
  return !!row && row.fleet_pro_enabled === true && FLEET_PRO_LIVE.has(String(row.fleet_pro_status ?? ''))
}
