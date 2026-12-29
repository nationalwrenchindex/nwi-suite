// LD QuickWrench parts, as the Tech Guide lists them and the Quote screen opens with them.
// Moved out of components/quickwrench/QuickWrenchClient on Nov 7, 2026, so the walk
// (scripts/walk-qw-parts-on-guide.ts) runs the same code the screen does.

import type { PartWithSuppliers, Supplier, TechGuidePart } from '@/types/quickwrench'

// ── The quantity a parts line states (Dec 30, 2026) ───────────────────────────────
//
// Brock: "if the parts list says 6 needed, then when it goes to quote it should say 6
// times the parts price when tech enters the part price it should multiply it by 6, no
// questions." The AI writes the quantity INTO the string, in two shapes:
//   leading   "6 x Spark plug tube seals"                                (tech guide form)
//   trailing  "Spark Plug Tube Seals Set (...) — verify ... — Qty 6"     (diagnosis form)
//             also "Qty: 6", "quantity 6", "(Qty 2)", "... x6"
// A string that states none is 1 - never 0, and the line is never dropped. The quantity
// is taken out of the name. "quantity 1 set" / "Qty: 1 kit" is 1: the number is how many
// SETS, and a set is never multiplied by what is in it or by the banks it covers -
// "Gaskets (Set of 6)" carries no quantity at all, so it is 1. The tech owns the figure
// afterwards: it seeds the line's quantity and he changes it there.

const LEADING_QTY  = /^\s*(\d+(?:\.\d+)?)\s*[x×]\s+/i
const TRAILING_X   = /\s+[x×]\s*(\d+(?:\.\d+)?)\s*$/i
// The separator before it goes with it: "— Qty 6", " - quantity 1 set", ", Qty: 2", "(Qty 2)".
const QTY_SEGMENT  = /\s*(?:[—–-]\s*|,\s*)?\(?\s*\b(?:qty|quantity)\b\s*[:.#]?\s*(\d+(?:\.\d+)?)(?:\s*(?:sets?|kits?|pairs?|pcs?|pieces?|tubes?|each|ea)\b\.?)?\s*\)?/i

/** A part string's own quantity (1 when it states none) and its name without it. Pure. */
export function parsePartQty(text: string): { name: string; qty: number } {
  let name = String(text ?? '')
  let found: number | null = null
  const take = (re: RegExp) => {
    const m = name.match(re)
    if (!m) return
    if (found === null) found = Number(m[1])
    name = name.replace(re, ' ')
  }
  take(LEADING_QTY)
  take(QTY_SEGMENT)
  take(TRAILING_X)
  name = name.replace(/\s{2,}/g, ' ').replace(/\s*[—–-]\s*$/, '').replace(/^\s*[—–-]\s*/, '').trim()
  const n = found as number | null
  const qty = n !== null && Number.isFinite(n) && n > 0 && n < 1000 ? n : 1
  return { name: name || String(text ?? '').trim(), qty }
}

// A generated part name can carry a generated part number ("... - OEM Part# 12345")
// or a price ("($45.99)"). Neither has a source behind it, so neither is shown: the
// parts list is names and quantities only. No QuickWrench parts source supplies a
// real part number today, so no number is shown at all rather than a made-up one.
export function partNameOnly(full: string): string {
  return full
    .replace(/\s*(?:[—-]\s*)?[(\[]?\s*(?:(?:OEM\s*)?Part\s*(?:#|No\.?|Number)|OEM\s*(?:#|No\.|Number|:)|P\/N)\s*:?\s*[A-Za-z0-9][A-Za-z0-9-]{2,}\s*[)\]]?/gi, '')
    .replace(/\s*[(\[]?\s*(?:approx\.?|est\.?|~)?\s*\$\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:each|ea|\/\s*\w+))?\s*[)\]]?/gi, '')
    .replace(/\$/g, '')
    .replace(/\s+[—-]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim() || 'Part'
}

// `scope` is the job key. Without it two jobs both produce `part-0-…`, and
// since partCosts and partPriceOverrides are keyed by part id, editing a price
// on one job silently rewrote the same-index part on the other.
//
// NO GENERATED PRICE (Nov 7). The tech guide's AI answer carries a "demo" unit_cost
// per part - round numbers with no source. That figure used to seed the Parts
// screen's price box; it is dropped here, so nothing generated is ever shown or
// sent. The Quote screen prices a part only from the Cost the tech types.
export function enrichParts(raw: Array<TechGuidePart | string>, scope = ''): PartWithSuppliers[] {
  return raw.map((part, i) => {
    // The quantity the AI stated - the object's own qty, else what the string says.
    const parsed = parsePartQty(typeof part === 'string' ? part : part.name)
    const name = partNameOnly(parsed.name)
    const own  = typeof part === 'string' ? null : Number(part.qty)
    const qty  = own !== null && Number.isFinite(own) && own > 0 ? own : parsed.qty
    return {
      name,
      part_number_hint:  '',
      qty,
      price_estimate:    0,
      id:                `part-${scope}-${i}-${name.slice(0, 8).replace(/\s/g, '')}`,
      included:          true,
      // There used to be four invented "retailer" prices here (the estimate x 1.06 /
      // 1.02 / 1.10 / 0.76, labelled AutoZone, O'Reilly, NAPA, RockAuto) with O'Reilly
      // preselected. NWI has no retailer partnerships, and no store name may sit beside
      // a price.
      selected_supplier: 'custom' as Supplier,
      custom_price:      0,
    }
  })
}
