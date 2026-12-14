// ─── LD torque: exact for this vehicle, or the service manual. Nothing between. ───
//
// Brock, Dec 14, 2026: "there are no generics when it comes to torquing a wheel lug
// nut, just right and wrong." HD already worked this way; LD did not. The LD tech-guide
// prompt TAUGHT the model generic ranges ("Passenger cars 80-100 ft-lbs, light
// trucks/SUVs 100-130 ft-lbs ...") and the model handed them back as specs, on every
// job, for every vehicle.
//
// The rule, in every LD prompt that can print a torque figure (tech guide, DTC,
// symptom diagnosis):
//   - a torque spec prints ONLY when the source gives an EXACT figure for THIS vehicle
//     and THIS fastener;
//   - otherwise the spec is TORQUE_SERVICE_MANUAL, word for word;
//   - never a range, never a "typical" figure, never a figure for a class of vehicle.
//
// The prompt is not trusted to obey. sanitizeTorqueSpec / stripGenericTorque are run
// over what comes back, so a range the model writes anyway never reaches the screen.
// A manufacturer occasionally prints a range itself; this cannot tell that apart from
// an invented one, so a range is replaced either way - the safe direction is a tech
// opening the manual, never a tech torquing to a guess.

export const TORQUE_SERVICE_MANUAL = 'Check the service manual for this vehicle'

export const LD_TORQUE_RULE = `TORQUE SPECS - EXACT OR NOTHING:
There are no generic torque values - only right and wrong. Give a torque spec ONLY when the manufacturer's service information gives an EXACT figure for THIS vehicle (year, make, model, engine) and THIS fastener. If you do not have that exact figure, the spec is exactly "${TORQUE_SERVICE_MANUAL}". Never give a range. Never give a "typical", "approximate" or "common" figure. Never give a figure for a class of vehicle (passenger car, light truck, SUV, pickup). Never invent a torque value to be helpful. This applies to every fastener, wheel lug nuts included.`

// A number, a range joiner, a number: "80-100", "80 - 100", "80 to 100", "80–100".
const NUMERIC_RANGE = /\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*\d+(?:\.\d+)?/i
// Torque units, written every way a model writes them.
const TORQUE_UNIT = String.raw`(?:ft[\s.\-]*lbs?|lb[s]?[\s.\-]*ft|foot[\s.\-]*pounds?|in[\s.\-]*lbs?|lb[s]?[\s.\-]*in|inch[\s.\-]*pounds?|n[\s.\-·]*m\b|newton[\s.\-]*met(?:er|re)s?)`
// "80-100 ft-lbs", "80 to 100 ft. lbs", "110–150 Nm".
const TORQUE_RANGE_IN_TEXT = new RegExp(
  String.raw`\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*\d+(?:\.\d+)?\s*` + TORQUE_UNIT, 'gi')
// Words that make a figure a generic one, whatever its shape.
const GENERIC_WORDS = /\b(typical(?:ly)?|approx(?:\.|imately)?|generally|usually|average|common(?:ly)?|around|about|roughly|most vehicles|varies|range)\b|~/i

/** True when a torque value is anything but one exact figure. */
export function isGenericTorque(spec: string): boolean {
  const s = String(spec ?? '').trim()
  if (!s) return true
  if (!/\d/.test(s)) return true          // no figure at all: "to spec", "hand tight"
  if (NUMERIC_RANGE.test(s)) return true
  if (GENERIC_WORDS.test(s)) return true
  return false
}

/** One torque entry's spec, as it may be printed. */
export function sanitizeTorqueSpec(spec: string): string {
  return isGenericTorque(spec) ? TORQUE_SERVICE_MANUAL : String(spec).trim()
}

/** A free-text step or note with every torque RANGE replaced by the service-manual instruction. */
export function stripGenericTorque(text: string): string {
  // "to 80-100 ft-lbs" -> "to the exact spec (...)": a "to" already before the range is kept once.
  return String(text ?? '').replace(new RegExp(String.raw`(\bto\s+)?` + TORQUE_RANGE_IN_TEXT.source, 'gi'),
    `to the exact spec (${TORQUE_SERVICE_MANUAL.toLowerCase()})`)
}

/** Every torque range in a text, for the test that proves none survives in a prompt. */
export function findTorqueRanges(text: string): string[] {
  return String(text ?? '').match(TORQUE_RANGE_IN_TEXT) ?? []
}
