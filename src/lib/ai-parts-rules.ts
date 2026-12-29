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
// onto every diagnosis whether the model knew them or not.
//
// Dec 29, 2026 - THE FIX SWUNG TOO FAR. The Dec 19 wording ended "an empty parts list is a
// valid answer", and a subscriber quoted valve cover gaskets on a 2020 Kia Telluride with
// nothing else on the list; the dealer told him the job also takes single-use seals and
// gaskets, about $300 more, after the customer had approved. Not inventing a part NUMBER is
// not the same as not naming a PART. The two failures are not symmetrical:
//   * a wrong part number is caught at the parts counter in minutes - ordering is itself a
//     check, because the catalog refuses it;
//   * a missing part is caught at the dealer, mid-job, after the customer said yes. Nothing
//     in the workflow asks whether the list is complete.
// Omission is the dearer failure and the one with no safety net, so PART_NUMBER_RULE now
// requires every part the job needs, named with or without a number, and an empty list is
// honest only when the model does not know what the repair involves at all.
// COMPLETE_JOB_RULE asks for the whole job: what is replaced, what is single-use, and what
// comes off to get there, each with its reason, quantities that follow the steps, and a
// challenge when the vehicle and engine do not agree. The cross-reference and price rules
// are unchanged - they were never the thing costing a shop a job. So is the torque wording
// (lib/ld-torque-rule, lib/hd/torque-rule): nothing here gives or loosens a torque figure.
//
// lib/tech-guide (LD) already had the right approach - plain name and quantity, never a
// price, never a reseller - and keeps its stricter "no part number at all" for its JSON.
//
// The prompt is not trusted to obey: what comes back still goes through
// filterCrossReferences (lib/parts/cross-reference-filter) and stripPartPrices below.
// scripts/verify-ai-parts-rules.ts greps the whole repo for a prompt that breaks these.

/**
 * Never an invented part number; never an aftermarket one; never a part left out because
 * its number is unknown. Dec 29, 2026: the empty-list escape is narrowed to "I do not know
 * what this repair involves".
 */
export const PART_NUMBER_RULE = `PART NUMBERS - NEVER INVENT ONE, AND NEVER LEAVE A PART OUT:
Give a part number only when it is the MANUFACTURER's number for this exact part on this exact vehicle or unit and you have it from a source. NEVER invent, guess, approximate or pattern-fill a part number - a made-up number orders the wrong part. Never give an aftermarket part number.
Not having a part NUMBER is never a reason to leave out the PART. If the repair requires a part, name it, with or without a number: when you do not have the manufacturer's number, give the part name and "verify part number with VIN at dealer" (for a reefer unit or a truck, with the serial number or VIN). Leaving out a part you know the job needs is a failure, not caution.
An empty parts list is honest ONLY when you do not know what the repair involves at all - then say that plainly. It is never the answer because the part numbers are unknown.`

/** Brock, Nov 3, 2026: the manufacturer's numbers only. */
export const CROSS_REFERENCE_RULE = `CROSS-REFERENCES - THE RULE:
A cross-reference is a part number issued by the company that MANUFACTURES the part - for example WIX, Fleetguard, Donaldson, Baldwin, Woodward, Facet, Carrier, Delco, Haldex, Bendix. A reseller's SKU is NOT a cross-reference: "FridayParts 42-0100" is the OEM number with a seller's name on it, and "TES 10-42-100" is a shelf number. Never name a reseller, retailer or marketplace (FridayParts, TES, Diselmart, Automann, eBay, Amazon, NAPA, Carquest, AutoZone, O'Reilly, RockAuto or any other) and never print their numbers. If you cannot tell whether a name is a manufacturer or a seller, leave it out.`

/** No price, cost or dollar figure for a part. */
export const NO_PRICE_RULE = `NO PRICES:
Never give a price, a cost, a cost range or any dollar figure for a part. The shop prices every part from its own supplier.`

/**
 * The whole job, not the minimum (Dec 29, 2026). A tech quotes from the parts list, so a
 * part that is not on it is paid for by the shop after the customer has agreed. Shared
 * by every prompt that names parts; it says nothing about torque.
 */
export const COMPLETE_JOB_RULE = `THE WHOLE JOB - EVERY PART GOING IN, NOT ONLY THE FAILED ONE:
A tech quotes the customer from this parts list. A part left off the list is found at the parts counter after the customer has already agreed the price, and it comes out of the tech's own pocket. A parts list that names only the failed part is INCOMPLETE. The parts list covers all three of these:
1. REPLACED - the failed or worn part itself.
2. SINGLE-USE - everything that cannot go back in once it is disturbed: gaskets, seals, O-rings, crush washers, torque-to-yield fasteners, and sealant or RTV where the manufacturer specifies it. Name each one on its own line. When you do not know whether a seal comes in a gasket set or is sold on its own, list it and say to verify whether it is included in the set.
3. ACCESS - what has to come off to reach the part, and the gaskets, seals and fasteners needed to put each of those back. If reaching the part means removing a manifold, a cover, a pipe or a bracket, the parts for putting it back belong to this job.
SAY WHY A PART IS ON THE LIST when it is not the failed part itself, in the same line: "Exhaust front pipe flange gasket - the front pipe comes off to reach the starter". A part with no reason looks like padding and gets deleted from the quote.
QUANTITIES FOLLOW THE PROCEDURE. If the steps take off two of something, the list has the gaskets and seals for two. A part that differs side to side or bank to bank is listed once per side, each with its own line. Every part the steps say to install or replace is in the parts list - a tech quotes from the parts list, not the procedure.
THE STEPS START WITH THE WAY IN. The procedure states the access path as its own steps - what comes off first, in order, to reach the part - before the replacement, and puts each piece back after it. Any labor estimate covers that teardown and reassembly, not only the replacement itself.
CHECK THE VEHICLE BEFORE ANSWERING. If the engine entered does not exist for that year, make and model, or the details do not agree with each other, say so first, name the engine this vehicle came with if you know it, and say to confirm the engine by VIN before ordering - a wrong engine makes every part after it wrong. Never silently answer for an engine the vehicle never had.
When it would change the list, say what would narrow it - for example which side or bank, the VIN, or the build date.`

/**
 * The prompt version every cached AI answer is keyed under (Dec 29, 2026). An answer is a
 * function of its prompt as well as its inputs, so a key without the wording in it keeps
 * serving what an older prompt said. Bump this whenever wording that shapes a cached
 * answer changes - the old rows stay where they are (the record of what a shop was shown
 * on a given day) and the new key routes past them. Rows written before Dec 29 carry no
 * version: that was p1.
 */
export const AI_PROMPT_VERSION = 'p2'

/** A cache key carrying the prompt version: `ld-p0420-2020-kia-telluride-3-8@p2`. */
export function versionedCacheKey(key: string): string {
  return `${key}@${AI_PROMPT_VERSION}`
}

/** All four, for a prompt that lists parts with numbers. */
export const AI_PARTS_RULES = `${PART_NUMBER_RULE}

${COMPLETE_JOB_RULE}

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
