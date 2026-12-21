import { likeEscape, postgrestQuoted } from '@/lib/hd/labor-library'

/**
 * Shared shape for the fleet-units list.
 *
 * Lives outside route.ts because Next rejects any export from a route file that
 * is not a handler or a route-segment config.
 */

// `year` is here for the HD quote form, which fills Unit Year from the picked unit.
// Without it the pick left the field empty, its "2018" placeholder read as a value,
// and the work order then showed the unit's real year - so the two looked like they
// disagreed when the quote had recorded no year at all (Q-2026-0010 / WO-2026-1563).
// `category_id` is for the units list's Category column; the name comes from the shop's
// category list on the client, so a rename shows without re-reading every unit.
export const FLEET_UNIT_LIST_SELECT = `
  id, fleet_account_id, unit_number, manufacturer, model, year, serial_number, bm_number,
  total_hours, next_pm_due_hours, status, category_id,
  fleet_account:hd_fleet_accounts(fleet_name)
`

export const FLEET_UNIT_PAGE_SIZE = 50

/**
 * Retired units (hd_units.active = false, lib/unit-removal) are off every list and
 * picker by default; ?retired=1 shows ONLY them, for the Retired filter. Null counts as
 * in service, the same reading as the serial index (migration 161).
 */
export function wantsRetired(v: string | string[] | null | undefined): boolean {
  return v === '1'
}
type ActiveFilterable = { eq(c: string, v: boolean): unknown; not(c: string, op: string, v: boolean): unknown }
export function retiredScope<Q>(q: Q, retired: boolean): Q {
  const b = q as unknown as ActiveFilterable
  return (retired ? b.eq('active', false) : b.not('active', 'is', false)) as Q
}

// ?search= - unit number, serial or BM number contains the text. Escaped the same way
// the labor library search is (lib/hd/labor-library), so % _ , ( ) in the text are
// literal, never a wildcard or a broken or() filter.
export const FLEET_UNIT_SEARCH_MAX = 60
export function fleetUnitSearchFilter(q: string): string {
  const v = postgrestQuoted(`%${likeEscape(q)}%`)
  return `unit_number.ilike.${v},serial_number.ilike.${v},bm_number.ilike.${v}`
}

export interface FleetUnitListRow {
  id:                string
  // For pickers that link a work order to a unit: the unit's fleet comes with it.
  fleet_account_id:  string | null
  unit_number:       string
  manufacturer:      string
  model:             string
  year:              number | null
  serial_number:     string | null
  bm_number:         string | null
  total_hours:       number | null
  next_pm_due_hours: number | null
  status:            string
  category_id:       string | null
  fleet_account:     { fleet_name: string } | null
}
