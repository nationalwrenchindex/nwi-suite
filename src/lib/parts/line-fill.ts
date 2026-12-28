// Filling a PART # line from /api/parts/lookup (workstream 3, Dec 28). PURE, shared by
// the HD line editor and its verifier.

import { lineUnitPrice } from '@/lib/shared/work-order-lines'

/** The draft fields a lookup may fill. Strings, as the editor holds them. */
export interface LineFillable {
  part_number: string
  description: string
  unit_cost: string
  markup_percent: string
  part_id?: string | null
  stock_note?: string
}

/** The PART # lookup (workstream 3): /api/parts/lookup. */
export interface PartLookup {
  part_id: string | null
  part_number?: string | null
  description: string | null
  on_hand: number | null
  last_cost: number | null
  found: 'inventory' | 'catalog' | 'none'
  resolved_price: number | null
  price_source: 'part_price' | 'part_markup' | 'shop_default' | null
  markup_percent: number | null
  superseded_from: string | null
}

/** The quiet note beside the number. A superseded number names its replacement: stock
 *  comes off by the number on the line, so the old number deducts nothing until it is
 *  changed to the new one - said, not done for the tech. */
export function stockNoteFor(r: PartLookup, asTyped: string): string {
  void asTyped
  const sup = r.superseded_from ? `superseded by ${r.part_number ?? 'a newer number'}; ` : ''
  if (r.found === 'inventory') return `${sup}${r.on_hand ?? 0} on hand`
  if (r.found === 'catalog') return `${sup}in catalog, not stocked`
  return 'not in catalog'
}

/**
 * Fill a part line from a lookup - EMPTY fields only. A typed description, a typed cost,
 * a markup the tech changed: each stays exactly as typed. The markup is replaced only
 * while it is still the work order's own default, and only by the part's own figure:
 *   part_markup  -> the part's markup percent
 *   part_price   -> the markup that lands exactly on the part's sell price from this cost
 *                   (left alone when no markup does, rather than store a near miss)
 *   shop_default -> nothing: the line already carries the shop's markup
 */
export function fillFromLookup<T extends LineFillable>(d: T, r: PartLookup, markupDefault: number): T {
  const next: T = { ...d, part_id: r.part_id, stock_note: stockNoteFor(r, d.part_number.trim()) }
  if (!r.part_id) return next
  if (d.description.trim() === '' && r.description) next.description = r.description
  if (d.unit_cost.trim() === '' && r.last_cost != null && r.last_cost > 0) next.unit_cost = String(r.last_cost)
  const untouchedMarkup = d.markup_percent.trim() === '' || d.markup_percent === String(markupDefault)
  const cost = next.unit_cost.trim() === '' ? null : Number(next.unit_cost)
  if (untouchedMarkup && cost != null && cost > 0) {
    if (r.price_source === 'part_markup' && r.markup_percent != null) next.markup_percent = String(r.markup_percent)
    if (r.price_source === 'part_price' && r.resolved_price != null) {
      const m = Math.round((r.resolved_price / cost - 1) * 10000) / 100
      if (m >= 0 && lineUnitPrice(cost, m) === r.resolved_price) next.markup_percent = String(m)
    }
  }
  return next
}
