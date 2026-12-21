// DRAFT HD QUOTES (Phase 13). The same mechanism as the draft work order (Brief F, C2,
// lib/hd/work-order-draft), applied to the quote:
//
//   REUSED FROM C2
//   * WHEN ONE IS SAVED: once a customer is typed on the New Quote form, then on a
//     debounce as it changes (the work order's 1.2 s) - never on every keystroke, and
//     nothing before there is a customer.
//   * ONE ROW, NO NUMBER: a draft is the hd_quotes row itself, with no quote_number.
//     Saving it turns THAT row into the quote and only then takes a number, through the
//     same route and the same row builder as any new quote (POST /api/hd/quotes with
//     draft_id).
//   * NOTHING OUTSIDE THE DRAFT: no Intel Hub fleet account or unit, no customer record,
//     no shop defaults - only the final save does those. Picked ids are checked against
//     the shop's own rows (checkDraftLinks, shared with the work order).
//   * THE DRAFTS GROUP and its CLUTTER RULE: drafts show in their own group above the
//     list; an empty one older than DRAFT_STALE_DAYS is hidden, never deleted.
//   * The address bar carries the draft, so Back, a reload or the DRAFTS group returns
//     to it with what was entered.
//
//   DIFFERENT FROM C2
//   * The marker is is_autosave (migration 202), NOT status: an HD quote's status
//     'draft' already means a saved, numbered quote that has not been sent. A quote
//     draft keeps status 'draft' and is_autosave = true; the 202 trigger leaves an
//     autosave insert numberless and numbers it when is_autosave goes false.
//
// WHAT A DRAFT IS NOT: a quote. Never in the quote list, Financials, a report or a total;
// never sent, never shown to the customer (it has no public_token and the token routes
// refuse it), never converted to a work order.
//
// Pure: no React, no database.

export { DRAFT_STALE_DAYS } from './work-order-draft'
import { DRAFT_STALE_DAYS } from './work-order-draft'

/** The columns a quote draft may hold: exactly what the quote form sends, nothing a
 *  route owns (number, status, token, terms, user, is_autosave). */
export const QUOTE_DRAFT_KEYS = [
  'customer_name', 'customer_phone', 'customer_email', 'customer_id', 'fleet_account_id', 'unit_id',
  'address_line1', 'address_line2', 'city', 'state', 'zip',
  'has_corp_address', 'corp_address_line1', 'corp_address_line2', 'corp_city', 'corp_state', 'corp_zip',
  'payment_terms', 'unit_number', 'unit_manufacturer', 'unit_model', 'unit_serial', 'unit_year',
  'truck_make', 'truck_model', 'truck_year', 'vin', 'unit_hours', 'vehicle_odometer',
  'complaint', 'diagnosis', 'line_items', 'work_performed',
  'labor_rate', 'subtotal_labor', 'subtotal_parts', 'diagnostic_fee', 'road_call_fee',
  'service_call_fee', 'service_call_tax',
  'tax_rate', 'tax_breakdown', 'tax_amount', 'total', 'discount', 'tax_exemption',
  'travel_hours', 'travel_rate', 'travel_amount', 'mileage_miles', 'mileage_rate', 'mileage_amount',
  'shop_supplies_percent_applied', 'shop_supplies_cap_applied', 'shop_supplies_fee',
  'notes', 'valid_until', 'customer_po_number', 'tech_name',
] as const

const t = (v: unknown): string | null => {
  if (v == null) return null
  const x = String(v).trim()
  return x ? x : null
}

/** A draft row's columns from the form body: the allowed keys only, as sent. */
export function quoteDraftColumns(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of QUOTE_DRAFT_KEYS) if (k in body) out[k] = body[k] === '' ? null : body[k]
  return out
}

/** The marker every reader of quotes filters on: a draft is not a quote. */
export const QUOTE_DRAFT_FILTER = { column: 'is_autosave', value: false } as const

/** True for a row that is a draft (migration 202). */
export function isQuoteDraft(row: Record<string, unknown> | null | undefined): boolean {
  return row?.is_autosave === true
}

/**
 * True when a draft holds nothing but its customer: no unit, no lines, no complaint,
 * diagnosis, write-up or notes. Rates and dates are the form's own defaults.
 */
export function isEmptyQuoteDraft(row: Record<string, unknown>): boolean {
  const lines = Array.isArray(row.line_items) ? row.line_items.length : 0
  return lines === 0 && ['unit_id', 'unit_number', 'unit_manufacturer', 'unit_model', 'unit_serial', 'truck_make',
    'truck_model', 'vin', 'complaint', 'diagnosis', 'work_performed', 'notes'].every(k => t(row[k]) == null)
}

/** The drafts the DRAFTS group shows: all, except empty ones past the stale age. */
export function visibleQuoteDrafts<R extends Record<string, unknown>>(rows: R[], now = Date.now()): R[] {
  const cutoff = now - DRAFT_STALE_DAYS * 24 * 60 * 60 * 1000
  return rows.filter(r => {
    if (!isEmptyQuoteDraft(r)) return true
    const at = new Date(String(r.created_at ?? '')).getTime()
    return !Number.isFinite(at) || at >= cutoff
  })
}

/** One line for the DRAFTS group: the machine, then the first line or the complaint. */
export function quoteDraftSummary(row: Record<string, unknown>): string {
  const unit = [t(row.unit_number) ? `#${t(row.unit_number)}` : null, t(row.unit_manufacturer), t(row.unit_model)]
    .filter(Boolean).join(' ') || [t(row.truck_make), t(row.truck_model)].filter(Boolean).join(' ')
  const first = Array.isArray(row.line_items) && row.line_items[0] && typeof row.line_items[0] === 'object'
    ? t((row.line_items[0] as Record<string, unknown>).description) : null
  const lines = Array.isArray(row.line_items) ? row.line_items.length : 0
  return [unit || null, first ?? t(row.complaint), lines ? `${lines} line${lines === 1 ? '' : 's'}` : null].filter(Boolean).join(' - ')
}
