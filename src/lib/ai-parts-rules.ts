// ─── AI parts rules: one wording, every product ──────────────────────────────────
//
// THE SINGLE SOURCE for what every AI prompt that can name a part is told about part
// numbers, cross-references and prices - LD (QuickWrench DTC, symptom diagnosis, tech
// guide) and HD (reefer, truck and trailer QuickWrench, Parts Manager). Dec 19, 2026.
//
// Two standing rules were broken in production:
//   * A CROSS-REFERENCE is a part number issued by the company that MANUFACTURES the part
//     (Brock, Nov 3). A reseller's SKU is never one. The LD DTC and diagnosis prompts
//     ordered "(Aftermarket: Brand XXXXX)" on every part, and the truck prompt asked for
//     "OEM and aftermarket part numbers".
//   * NO RETAILER PRICING anywhere in the product. The LD prompts ordered "Est. $XX-$XX"
//     on every part, and the Parts Manager asked for "Approximate cost range" and
//     "Est. Cost: $XX to $XX".
// And "REQUIRED - never return an empty array" forced a part number, a brand and a price
// onto every diagnosis whether the model knew them or not. An empty parts list is a
// valid answer.
//
// lib/tech-guide (LD) already had the right approach - plain name and quantity, never a
// price, never a reseller - and keeps its stricter "no part number at all" for its JSON.
//
// The prompt is not trusted to obey: what comes back still goes through
// filterCrossReferences (lib/parts/cross-reference-filter) and stripPartPrices below.
// scripts/verify-ai-parts-rules.ts greps the whole repo for a prompt that breaks these.

/** Never an invented part number; never an aftermarket one; an empty list is fine. */
export const PART_NUMBER_RULE = `PART NUMBERS - NEVER INVENT ONE:
Give a part number only when it is the MANUFACTURER's number for this exact part on this exact vehicle or unit and you have it from a source. NEVER invent, guess, approximate or pattern-fill a part number - a made-up number orders the wrong part. When you do not have it, give the part name only and say to verify the number with the dealer using the VIN or serial number. Never give an aftermarket part number. If you do not know which parts the repair needs, say so: an empty parts list is a valid answer.`

/** Brock, Nov 3, 2026: the manufacturer's numbers only. */
export const CROSS_REFERENCE_RULE = `CROSS-REFERENCES - THE RULE:
A cross-reference is a part number issued by the company that MANUFACTURES the part - for example WIX, Fleetguard, Donaldson, Baldwin, Woodward, Facet, Carrier, Delco, Haldex, Bendix. A reseller's SKU is NOT a cross-reference: "FridayParts 42-0100" is the OEM number with a seller's name on it, and "TES 10-42-100" is a shelf number. Never name a reseller, retailer or marketplace (FridayParts, TES, Diselmart, Automann, eBay, Amazon, NAPA, Carquest, AutoZone, O'Reilly, RockAuto or any other) and never print their numbers. If you cannot tell whether a name is a manufacturer or a seller, leave it out.`

/** No price, cost or dollar figure for a part. */
export const NO_PRICE_RULE = `NO PRICES:
Never give a price, a cost, a cost range or any dollar figure for a part. The shop prices every part from its own supplier.`

/** All three, for a prompt that lists parts with numbers. */
export const AI_PARTS_RULES = `${PART_NUMBER_RULE}

${CROSS_REFERENCE_RULE}

${NO_PRICE_RULE}`

// ── On the way out ────────────────────────────────────────────────────────────────

// "Est. $80-$120", "Est. Cost: $45 to $60", "Approx. $30", "($25-$40)", "~$50".
const PRICE_TAG = /\s*\(?\s*(?:est(?:imated)?\.?\s*(?:cost|price)?|approx(?:imate|\.)?\s*(?:cost|price)?|cost|price|~)?\s*:?\s*\$\s?\d[\d,]*(?:\.\d+)?(?:\s*(?:-|–|—|to)\s*\$?\s?\d[\d,]*(?:\.\d+)?)?\s*\)?/gi
// A line that is nothing but a price label: "Est. Cost: $XX to $XX", "Price: $40".
const PRICE_LINE = /^\s*(?:[-*]\s*)?(?:est(?:imated)?\.?\s*)?(?:cost|price|approximate cost(?: range)?)\s*:.*$/i
// "(Aftermarket: Brand XXXXX)" as the LD prompts used to order it.
const AFTERMARKET_PAREN = /\s*\(\s*aftermarket\s*:[^)]*\)/gi

/**
 * A parts answer with every price and every "(Aftermarket: ...)" clause removed - for
 * answers cached before Dec 19, 2026, and for a model that writes one anyway. Lines
 * that are only a price label go entirely. Part names, OEM numbers and quantities stay.
 */
export function stripPartPrices(text: string): string {
  return String(text ?? '').split('\n')
    .filter(line => !PRICE_LINE.test(line))
    .map(line => line.replace(AFTERMARKET_PAREN, '').replace(PRICE_TAG, '').replace(/\s{2,}/g, ' ').replace(/\s+$/, ''))
    .join('\n')
}
