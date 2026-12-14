// ─── What a customer's copy may carry ─────────────────────────────────────────
//
// The customer sees the marked-up price. Never the shop's cost, never its markup
// percentage - not printed, and not shipped to the browser in a page payload or a
// public JSON response either, where "view source" reads it just the same.
//
// THE COLUMN-NAME TRAP (CLAUDE.md): `unit_cost` means opposite things by table.
//   * work-order lines and LD invoice additional parts: unit_cost is the shop's COST
//   * hd_quotes / hd_invoices line_items:               unit_cost is the SELL price,
//                                                       unit_cost_base is the cost
// So the caller says which it has, and this strips accordingly.

import { parseExemption } from '@/lib/tax-exemption'

/** Keys that are cost or markup on every table that has them. */
const ALWAYS_COST = ['unit_cost_base', 'markup_percent', 'cost', 'cost_each'] as const

/**
 * A line array with cost and markup removed.
 *
 * `unitCostIsCost` is true where `unit_cost` is what the shop paid (work-order lines,
 * LD quote and invoice lines from QuickWrench, LD additional parts) and false where it
 * is the sell price (HD quotes and invoices).
 */
export function customerLines<T>(lines: T[] | null | undefined, unitCostIsCost: boolean): T[] {
  if (!Array.isArray(lines)) return []
  return lines.map(l => {
    if (!l || typeof l !== 'object') return l
    const out = { ...(l as Record<string, unknown>) }
    for (const k of ALWAYS_COST) delete out[k]
    if (unitCostIsCost) delete out.unit_cost
    return out as T
  })
}

// ─── The HD public quote: an ALLOWLIST ─────────────────────────────────────────
//
// customerLines above is a denylist: it removes the cost keys it knows about and passes
// every other key through, so a key added to a line later ships to the customer's
// browser without anyone deciding it should. The HD approval page (/hd/quote/[token])
// is projected through the lists below instead: a key reaches the customer only by
// being written here, and every key here is one HDQuoteApprovalClient renders.
//
// What stays OFF the page payload by being absent here: the shop's user_id, notes,
// customer_phone, customer_email, public_token (the page reads its token from the
// URL), labor_hours, travel_rate, mileage_rate, customer_response_note, the record's
// own bookkeeping (id, status, created_at, approval_method, customer_po_number), and on
// each line the top of a quoted range (book_hours_max, mobile_hours_max, amount_max),
// repair_item_id, unit_cost and the cost/markup keys.

/** The line keys the HD approval page renders. */
export const HD_QUOTE_CUSTOMER_LINE_KEYS = [
  'type', 'description', 'part_number', 'quantity', 'mobile_hours', 'book_hours', 'amount',
] as const

/** The quote keys the HD approval page renders. */
export const HD_QUOTE_CUSTOMER_KEYS = [
  'quote_number', 'customer_name',
  'unit_manufacturer', 'unit_model', 'unit_serial', 'unit_number',
  'truck_make', 'truck_model', 'vin', 'unit_hours', 'vehicle_odometer',
  'complaint', 'diagnosis',
  'labor_rate', 'subtotal_labor', 'subtotal_parts',
  'diagnostic_fee', 'road_call_fee', 'service_call_fee',
  'travel_hours', 'travel_amount', 'mileage_miles', 'mileage_amount',
  'shop_supplies_percent_applied', 'shop_supplies_fee',
  'tax_rate', 'tax_amount', 'tax_breakdown', 'total',
  'payment_terms', 'discount', 'terms_snapshot',
  'valid_until', 'approved_at', 'declined_at',
  // Migration 198: the tax exemption and its certificate, printed under the total.
  // Projected by customerHdQuote to the buckets and the certificate only.
  'tax_exemption',
] as const

function pick(row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (k in row) out[k] = row[k]
  return out
}

/** HD quote lines as the customer's approval page may hold them: allowlisted keys only. */
export function customerHdQuoteLines(lines: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(lines)) return []
  return lines
    .filter((l): l is Record<string, unknown> => !!l && typeof l === 'object')
    .map(l => pick(l, HD_QUOTE_CUSTOMER_LINE_KEYS))
}

/** An HD quote row as the customer's approval page may hold it: allowlisted keys only. */
export function customerHdQuote(row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...pick(row, HD_QUOTE_CUSTOMER_KEYS), line_items: customerHdQuoteLines(row.line_items) }
  if ('tax_exemption' in out) {
    const e = parseExemption(out.tax_exemption)
    out.tax_exemption = e ? { parts: e.parts, labor: e.labor, certificate: e.certificate } : null
  }
  return out
}

/** The per-unit price a customer reads for a line: what they pay divided by how many. */
export function customerUnitPrice(total: number | null | undefined, qty: number | null | undefined): number | null {
  const t = Number(total), q = Number(qty)
  if (!Number.isFinite(t) || !Number.isFinite(q) || q <= 0 || t <= 0) return null
  return Math.round((t / q) * 100) / 100
}

interface PricedRecord {
  line_items?: unknown
  parts_subtotal?: unknown
  parts_markup_percent?: unknown
}

/**
 * A segment (or segment option) as the customer's approval page may hold it: lines
 * without cost or markup, and no pre-markup parts subtotal or markup percentage.
 * Segment lines are work-order lines, so `unit_cost` is cost.
 */
export function customerPriced<T extends PricedRecord>(rec: T): T {
  const out = { ...rec } as T & Record<string, unknown>
  out.line_items = customerLines(rec.line_items as unknown[] | null | undefined, true)
  delete out.parts_subtotal
  delete out.parts_markup_percent
  return out
}

export function customerSegments<T extends PricedRecord & { options?: PricedRecord[] }>(segments: T[]): T[] {
  return segments.map(s => {
    const seg = customerPriced(s)
    if (Array.isArray(s.options)) (seg as { options?: PricedRecord[] }).options = s.options.map(customerPriced)
    return seg
  })
}
