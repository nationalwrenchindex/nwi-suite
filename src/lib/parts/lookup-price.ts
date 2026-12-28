// The price a looked-up part fills into an EMPTY line (workstream 3, Dec 28). PURE.
//
// Resolved in this exact order:
//   1. inventory.sell_price       priced to a number     -> 'part_price'
//   2. inventory.markup_percent   priced to a margin     -> 'part_markup'
//   3. the shop's default markup  (document defaults)    -> 'shop_default'
//
// NULL, never a number computed against a zero:
//   * the shop's defaults did not load (the third state - lib/use-document-defaults says
//     `loaded` must never be collapsed into "the shop bills nothing"; a money bug shipped
//     from exactly that), or the shop never set a markup;
//   * there is no cost to mark up. Blank cost times any markup is zero, and a zero sell
//     price is how a part goes out free.
//
// NO MARKUP TIERS BY COST BAND. Brock's tier sheet (80% under $20, 50% $20-50, 30% over)
// disagrees with his actual prices by about a factor of two; that is his to settle.

import { lineUnitPrice } from '@/lib/shared/work-order-lines'

export type PriceSource = 'part_price' | 'part_markup' | 'shop_default'

export interface PriceInputs {
  sellPrice: number | null
  markupPercent: number | null
  lastCost: number | null
  /** The shop default markup, or null when defaults did not load or were never set. */
  shopDefaultMarkup: number | null
}

const usable = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n)

export function resolvePartPrice(p: PriceInputs): { resolved_price: number | null; price_source: PriceSource | null } {
  if (usable(p.sellPrice) && p.sellPrice > 0) return { resolved_price: Math.round(p.sellPrice * 100) / 100, price_source: 'part_price' }
  if (!usable(p.lastCost) || p.lastCost <= 0) return { resolved_price: null, price_source: null }
  if (usable(p.markupPercent)) return { resolved_price: lineUnitPrice(p.lastCost, p.markupPercent), price_source: 'part_markup' }
  if (usable(p.shopDefaultMarkup)) return { resolved_price: lineUnitPrice(p.lastCost, p.shopDefaultMarkup), price_source: 'shop_default' }
  return { resolved_price: null, price_source: null }
}
