// ─── LD torque: the published figure, or the service manual. Wheels: exact only. ───
//
// HISTORY. Dec 14, 2026 (Brock): "there are no generics when it comes to torquing a wheel
// lug nut, just right and wrong." The LD tech-guide prompt TAUGHT the model generic
// ranges ("Passenger cars 80-100 ft-lbs, light trucks/SUVs 100-130 ft-lbs ...") and the
// model handed them back as specs, on every job, for every vehicle. LD then went to
// exact-or-nothing for every fastener.
//
// Dec 19, 2026 (Brock): LD follows the HD wording - a PUBLISHED figure or range is
// acceptable, never one inferred or generalized - with ONE carve-out in both products:
// anything that holds a wheel on stays exact-or-check-the-manual, never a range. The
// wording and the wheel test live in lib/hd/torque-rule (the single source); this file
// is LD's phrase for the manual and LD's sanitizers.
//
// The rule, in every LD prompt that can print a torque figure (tech guide, DTC,
// symptom diagnosis), and on what comes back:
//   - a "typical", "approximate" or "common" figure, or no figure at all, prints as
//     TORQUE_SERVICE_MANUAL, word for word - that is a generalized figure;
//   - a RANGE for a wheel fastener (lug nuts, wheel studs, hub/axle/spindle nuts)
//     prints as TORQUE_SERVICE_MANUAL;
//   - a range for any other fastener prints as given: a manufacturer's published range
//     is a correct answer.

import { isWheelFastener, stripWheelTorqueRanges, torqueRule, TORQUE_RANGE_SOURCE } from '@/lib/hd/torque-rule'

export const TORQUE_SERVICE_MANUAL = 'Check the service manual for this vehicle'

export const LD_TORQUE_RULE = torqueRule({ machine: 'vehicle', manualPhrase: TORQUE_SERVICE_MANUAL })

// A number, a range joiner, a number: "80-100", "80 - 100", "80 to 100", "80–100".
const NUMERIC_RANGE = /\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*\d+(?:\.\d+)?/i
const TORQUE_RANGE_IN_TEXT = new RegExp(TORQUE_RANGE_SOURCE, 'gi')
// Words that make a figure a generic one, whatever its shape.
const GENERIC_WORDS = /\b(typical(?:ly)?|approx(?:\.|imately)?|generally|usually|average|common(?:ly)?|around|about|roughly|most vehicles|varies|range)\b|~/i

/**
 * True when a torque value may not be printed: no figure, a generic one, or a RANGE for
 * a wheel fastener. `part` is what the figure is for ("Lug nuts"); a range for anything
 * that is not a wheel fastener is a published range and prints.
 */
export function isGenericTorque(spec: string, part = ''): boolean {
  const s = String(spec ?? '').trim()
  if (!s) return true
  if (!/\d/.test(s)) return true          // no figure at all: "to spec", "hand tight"
  if (GENERIC_WORDS.test(s)) return true
  if (NUMERIC_RANGE.test(s) && isWheelFastener(`${part} ${s}`)) return true
  return false
}

/** One torque entry's spec, as it may be printed. */
export function sanitizeTorqueSpec(spec: string, part = ''): string {
  return isGenericTorque(spec, part) ? TORQUE_SERVICE_MANUAL : String(spec).trim()
}

/** A free-text step or note with every WHEEL-fastener torque range replaced by the service-manual instruction. */
export function stripGenericTorque(text: string): string {
  return stripWheelTorqueRanges(text, TORQUE_SERVICE_MANUAL)
}

/** Every torque range in a text, for the test that proves none survives in a prompt. */
export function findTorqueRanges(text: string): string[] {
  return String(text ?? '').match(TORQUE_RANGE_IN_TEXT) ?? []
}
