// ─── Torque in AI answers: the published figure, or the service manual ──────────────
//
// THE SINGLE SOURCE for torque wording in every AI prompt, HD and LD.
//
// Brock, Dec 19, 2026. First written for HD (the reefer prompt in api/hd/quickwrench and
// the truck prompt in lib/hd/truck-diagnostic, which the trailer typed job also runs
// through). The same day LD was moved onto the same wording (lib/ld-torque-rule builds
// LD_TORQUE_RULE from torqueRule() below). It is NOT "an exact value or nothing": a
// PUBLISHED range is fine. The failure it prevents is a fabricated figure - one
// inferred, estimated or generalized from a similar unit or vehicle.
//
// THE WHEEL CARVE-OUT, BOTH PRODUCTS. Anything that holds a wheel on - wheel nuts, lug
// nuts, wheel studs, hub, axle and spindle nuts - stays EXACT OR CHECK THE MANUAL. No
// range, ever, for a wheel fastener. In the prompt (WHEEL_TORQUE_CARVE_OUT) and on the
// way out (stripWheelTorqueRanges), because a prompt is not trusted to obey.
//
// AI ANSWERS ONLY. Nothing here touches a curated static table: the Trailer Systems
// reference (lib/hd/trailer/wiring-torque, which correctly prints wheel lug nuts at
// 450-500 ft-lbs), the parts reference, or the alarm code seed. Those are reviewed data,
// not model output. scripts/verify-torque-rule.ts asserts the Trailer Systems figure is
// unchanged.
//
// TORQUE ONLY. Voltage, resistance and every other electrical value are untouched, in
// every prompt. The 400-480VAC supply range is the fix for the 12VDC incident and is
// manufacturer spec, not an invented range.
//
// The Trailer ABS prompt is deliberately NOT given this text: it already refuses to
// state any number that is not written in the prompt itself (abs-gemini-prompt.ts).
//
// USED BY: lib/hd/truck-diagnostic (HD_TORQUE_RULE); api/hd/quickwrench (HD_TORQUE_RULE,
// stripWheelTorqueRanges); api/hd/truck-diagnostic (stripWheelTorqueRanges); lib/ld-
// torque-rule (torqueRule, isWheelFastener, stripWheelTorqueRanges) and through it
// lib/tech-guide and api/quickwrench/dtc/[code] and api/quickwrench/diagnose.

export const HD_SERVICE_MANUAL = 'Check the service manual'

/** The carve-out, word for word in every prompt that can print a torque figure. */
export const WHEEL_TORQUE_CARVE_OUT = `WHEEL FASTENERS - EXACT OR THE SERVICE MANUAL, NEVER A RANGE: for anything that holds a wheel on (wheel nuts, lug nuts, wheel studs, hub nuts, axle nuts, spindle nuts) give ONLY the manufacturer's single exact figure for this specific vehicle or unit, or say to check the service manual. Never a range for a wheel fastener, not even a published one.`

/**
 * The torque rule. Brock's HD wording verbatim, with the product's word for the machine;
 * `manualPhrase` is the exact words a product's sanitizer prints (LD), when it has one.
 */
export function torqueRule(opts: { machine: string; manualPhrase?: string }): string {
  const phrase = opts.manualPhrase ? ` - write exactly "${opts.manualPhrase}"` : ''
  return `TORQUE SPECS - PUBLISHED FIGURES ONLY:
Give the manufacturer's published torque figure for this specific fastener on this specific ${opts.machine}. If you do not have it, say to check the service manual. NEVER state a torque figure you inferred, estimated or generalized from a similar ${opts.machine}. A published range is acceptable; an invented one is not. Never a "typical", "approximate" or "common" figure, and never one for a whole class of ${opts.machine}s. For torque only, telling the tech to check the service manual${phrase} is the correct answer when you do not have the published figure - for torque this takes precedence over NEVER GENERALIZE. This rule does not apply to voltage, resistance or any other electrical value.
${WHEEL_TORQUE_CARVE_OUT}`
}

export const HD_TORQUE_RULE = torqueRule({ machine: 'unit' })

// ── Enforcement on the way out ──────────────────────────────────────────────────────

/** Wheels that hold nothing on the road: a fan, a blower, a steering or hand wheel. */
const NOT_A_ROAD_WHEEL = /\b(?:fan|blower|steering|hand|idler|impeller)\s+wheels?\b/gi
/** Words that make a fastener one that holds a wheel on. */
const WHEEL_FASTENER = /\b(?:wheels?|lugs?|lug[\s-]?nuts?|hub[\s-]?nuts?|axle[\s-]?nuts?|spindle[\s-]?nuts?|wheel[\s-]?studs?)\b/i

/** True when the text names a fastener that holds a wheel on. */
export function isWheelFastener(text: string): boolean {
  return WHEEL_FASTENER.test(String(text ?? '').replace(NOT_A_ROAD_WHEEL, ' '))
}

// Torque units, written every way a model writes them.
export const TORQUE_UNIT = String.raw`(?:ft[\s.\-]*lbs?|lb[s]?[\s.\-]*ft|foot[\s.\-]*pounds?|in[\s.\-]*lbs?|lb[s]?[\s.\-]*in|inch[\s.\-]*pounds?|n[\s.\-·]*m\b|newton[\s.\-]*met(?:er|re)s?)`
/** "450-500 ft-lbs", "80 to 100 ft. lbs", "110–150 Nm". */
export const TORQUE_RANGE_SOURCE =
  String.raw`\d+(?:\.\d+)?\s*(?:-|–|—|to)\s*\d+(?:\.\d+)?\s*` + TORQUE_UNIT

/**
 * Every torque RANGE in a sentence that names a wheel fastener, replaced by the
 * service-manual instruction. A range for any other fastener passes untouched - a
 * published range is a correct answer there. Pure.
 */
export function stripWheelTorqueRanges(text: string, manual = HD_SERVICE_MANUAL): string {
  const range = new RegExp(String.raw`(\bto\s+)?` + TORQUE_RANGE_SOURCE, 'gi')
  // Sentence by sentence inside each line, so "Torque the lug nuts to 450-500 ft-lbs.
  // Torque the U-bolts to 300-350 ft-lbs." loses only the first range. A sentence ends at
  // . ; ! ? followed by a capital or a digit - never at the "ft." of "ft. lbs".
  return String(text ?? '').split('\n').map(line =>
    line.split(/(?<=[.;!?])(\s+)(?=[A-Z0-9])/).map(part =>
      /^\s+$/.test(part) || !isWheelFastener(part)
        ? part
        : part.replace(range, `to the exact spec (${manual.toLowerCase()})`),
    ).join(''),
  ).join('\n')
}
