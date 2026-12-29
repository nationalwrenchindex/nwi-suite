// ─── HD torque on the way out: a figure the model was given, or the service manual ───
//
// Brock, Dec 30, 2026, on the Dec 29 Telluride report: "on torque spec in HD i would say
// make sure it doesnt invent, if it dont knwo dont say." Two HD runs for the same valve
// cover bolts on the same engine printed 7.2 to 8.7 lb-ft and 4 ft-lbs. Both were stated
// flatly - no "typical", no "approximately" - so the LD wording test (lib/ld-torque-rule,
// GENERIC_WORDS) would have let both through. A hedge is not what makes a figure invented;
// having no source is.
//
// What a source is here: the text the model was GIVEN - the system prompt, which carries
// Brock's own reefer specs (ALTERNATOR PULLEY TORQUE 50 ft-lbs; EGR valve mounting bolts
// 18-22, cooler block 20-24, pipe flange nuts 15-18 ft-lbs), the route's directive, and
// the user turn, which carries the alarm-code sources from the database and whatever the
// tech typed. A torque figure in the answer survives when the same figure is in that text.
// Every other torque figure prints as LD prints it, word for word:
//   "to the exact spec (check the service manual for this vehicle)".
//
// What this deliberately costs: a figure the model found by web search and copied
// correctly is replaced too. The answer cannot show its source for a number, and two
// grounded runs disagreeing on one bolt is the evidence that "it searched" is not a
// source. Replacing a right figure costs the tech a look in the manual; printing a wrong
// one costs a stripped thread or a leak.
//
// Matching is EXACT on the numbers and the unit family (ft-lb, in-lb, N·m): "18-22 ft-lbs"
// matches "18 to 22 ft. lbs" but a lone "20 ft-lbs" does not match Brock's 18-22 range -
// a figure picked out of his range is the model's, not his. A figure written with its
// conversion beside it ("50 ft-lbs (68 Nm)") is one figure: it survives when any part of
// it is sourced, and is replaced whole when none is.
//
// THE WHEEL CARVE-OUT IS UNCHANGED. stripWheelTorqueRanges (lib/hd/torque-rule) runs
// first, exactly as before, with its own wording; this runs on what is left.
//
// AI ANSWERS ONLY - never a curated table, a verified alarm-code row or the parts
// reference, which are reviewed data the route renders itself. Torque only: voltage,
// pressure, resistance, temperature and weight are never touched.

import { stripWheelTorqueRanges } from '@/lib/hd/torque-rule'
import { TORQUE_SERVICE_MANUAL } from '@/lib/ld-torque-rule'

// A number as a model writes one: "4", "7.2", "1,200".
const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`
// Torque units. A pound-inch needs its joiner ("lb-in", "lb·in") so that "12 lbs in the
// system" (a refrigerant charge) is never read as torque.
const UNIT = String.raw`(?:(?:ft|foot|feet)[\s.\-·]*(?:lbs?|pounds?)|lbs?[\s.\-·]*(?:ft|foot|feet)|(?:in|inch)[\s.\-·]*(?:lbs?|pounds?)|lbs?[.\-·]\s*in\b|n[\s.\-·]*m\b|newton[\s.\-·]*met(?:er|re)s?)`
// "4 ft-lbs", "7.2 to 8.7 lb-ft", "18-22 ft-lbs", "110–150 Nm".
const FIGURE = String.raw`${NUM}(?:\s*(?:-|–|—|to)\s*${NUM})?\s*${UNIT}`
// A figure with its conversions: "4 ft-lbs (5.4 N·m / 48 in-lbs)", "68 Nm / 50 ft-lbs".
// The lead-in goes with it, so the sentence still reads: "to the manufacturer's published
// torque spec of 4 ft-lbs" and "to Kia published torque specification of 4 ft-lbs" both
// become "to the exact spec (...)", never "spec of to the exact spec".
const LEAD = String.raw`\bto\s+(?:the\s+)?(?:[\w'’]+\s+){0,3}?(?:spec(?:ification)?s?|figure|value)\s+(?:of\s+)?|\bto\s+`
const CLUSTER = String.raw`(${LEAD})?(${FIGURE}(?:\s*[(/]\s*${FIGURE}(?:\s*/\s*${FIGURE})*\s*\)?)?)`

const figureRe = () => new RegExp(FIGURE, 'gi')

/** "7.2 to 8.7 lb-ft" -> "7.2-8.7 ftlb". Numbers exact, unit by family. */
export function torqueFigureKey(figure: string): string {
  const unitAt = figure.search(new RegExp(UNIT, 'i'))
  const nums = (figure.slice(0, unitAt < 0 ? undefined : unitAt).match(new RegExp(NUM, 'g')) ?? [])
    .map(n => String(Number(n.replace(/,/g, ''))))
  const u = figure.slice(unitAt).toLowerCase()
  const family = /^n|^newton/.test(u) ? 'nm' : /^(?:in|inch)|lbs?[.\-·]\s*in/.test(u) ? 'inlb' : 'ftlb'
  return `${nums.join('-')} ${family}`
}

/** Every torque figure in a text, as keys - what the model was given. */
export function sourcedTorqueKeys(sources: readonly string[]): Set<string> {
  const keys = new Set<string>()
  for (const s of sources) for (const m of String(s ?? '').match(figureRe()) ?? []) keys.add(torqueFigureKey(m))
  return keys
}

/** Every torque figure in a text, for the tests. */
export function findTorqueFigures(text: string): string[] {
  return String(text ?? '').match(figureRe()) ?? []
}

/**
 * An HD AI answer with every torque figure the model was not given replaced by the LD
 * service-manual wording. `sources` is the text the model was sent (system prompt,
 * directive, user turn). Wheel-fastener ranges go first, exactly as before. Pure.
 */
export function stripUnsourcedTorque(text: string, sources: readonly string[]): string {
  const known = sourcedTorqueKeys(sources)
  const wheelSafe = stripWheelTorqueRanges(String(text ?? ''))
  return wheelSafe.replace(new RegExp(CLUSTER, 'gi'), (whole: string, _to: string | undefined, cluster: string) => {
    const sourced = (cluster.match(figureRe()) ?? []).some(f => known.has(torqueFigureKey(f)))
    return sourced ? whole : `to the exact spec (${TORQUE_SERVICE_MANUAL.toLowerCase()})`
  })
}
