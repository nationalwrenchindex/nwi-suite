// ─── The HD booking form's customer and unit pickers (Dec 19, 2026) ──────────────
//
// The calendar's "Book a job" form had a unit picker but only a free-text customer name,
// so a job booked for a customer with no unit picked was linked to an account only if
// the typed name matched one exactly (lib/hd/document-links resolveFleet). Now:
//
//   * a CUSTOMER picker (the shop's fleet accounts) sets fleet_account_id, and fills the
//     customer name from the account;
//   * picking a UNIT selects its account in the customer picker;
//   * picking a customer narrows the unit list to that customer's units, with a "show all
//     units" switch for a unit not yet on the account;
//   * picking a customer whose units do not include the picked unit clears the unit -
//     a unit is never booked under a customer it does not belong to;
//   * typing a name by hand drops the picked customer (unless a unit is picked: the unit
//     carries its own account, as before), so a typed name never rides on another
//     customer's id.
//
// The server still checks ownership of both ids (api/hd/work-orders POST).

export interface PickAccount { id: string; fleet_name: string | null }
export interface PickUnitLite { id: string; fleet_account_id: string | null; fleet_account?: { fleet_name: string } | null }

export interface BookingLinkFields {
  customer_name: string
  fleet_account_id: string
  unit_id: string
}

/** The units the unit picker lists: the picked customer's, unless "show all" is on. */
export function unitsForAccount<U extends PickUnitLite>(units: U[], accountId: string, showAll: boolean): U[] {
  return !accountId || showAll ? units : units.filter(u => u.fleet_account_id === accountId)
}

/** A customer picked (or '' for "type it"). */
export function applyAccountPick<F extends BookingLinkFields>(f: F, account: PickAccount | null, units: PickUnitLite[]): F {
  if (!account) return { ...f, fleet_account_id: '', unit_id: '' }
  const unit = units.find(u => u.id === f.unit_id)
  const keepUnit = !!unit && unit.fleet_account_id === account.id
  return {
    ...f,
    fleet_account_id: account.id,
    customer_name: account.fleet_name ?? f.customer_name,
    unit_id: keepUnit ? f.unit_id : '',
  }
}

/** The customer name typed by hand. */
export function applyTypedName<F extends BookingLinkFields>(f: F, name: string): F {
  return { ...f, customer_name: name, fleet_account_id: f.unit_id ? f.fleet_account_id : '' }
}

/** A list of accounts, by name, for the picker. */
export function sortAccounts<A extends PickAccount>(a: A[]): A[] {
  return [...a].sort((x, y) => String(x.fleet_name ?? '').localeCompare(String(y.fleet_name ?? ''), undefined, { sensitivity: 'base' }))
}
