// Shared vehicle-specific tech-guide generation (Gemini only).
// callTechGuideGemini is used by /api/quickwrench/tech-guide and
// /api/inspections/[id]/generate-quote. Same SYSTEM_PROMPT + JSON parser.

import type { TechGuide } from '@/types/quickwrench'
import { generateDiagnostic } from '@/lib/gemini/client'
import { LD_TORQUE_RULE, TORQUE_SERVICE_MANUAL, sanitizeTorqueSpec, stripGenericTorque } from '@/lib/ld-torque-rule'
import { rangeMidpoint, toTenthHour, type LaborEstimate } from '@/lib/labor-estimate'
import { filterCrossReferences } from '@/lib/parts/cross-reference-filter'
// The shared parts wording (Dec 19, 2026). This prompt keeps its stricter "no part number at
// all" - its JSON carries a name and a quantity only.
// Dec 29, 2026: no number is fine here, a missing PART is not - COMPLETE_JOB_RULE applies.
import { COMPLETE_JOB_RULE, CROSS_REFERENCE_RULE, NO_PRICE_RULE } from '@/lib/ai-parts-rules'

// The LD tech-guide prompt. Exported so scripts/verify-ld-torque-rule.ts reads exactly
// what is sent. Dec 14, 2026: the generic lug-nut torque ranges are GONE (they taught
// the model "80-100 ft-lbs" for every car); LD_TORQUE_RULE replaces them. Hours are a
// RANGE (hours_low/hours_high) so the line starts at its midpoint marked ESTIMATED with
// the range beside it (lib/labor-estimate); the shop's override is what bills.
export const SYSTEM_PROMPT = `You are an automotive technician. Respond ONLY with raw JSON — no markdown, no backticks, no preamble, no explanation after. First character must be { and last character must be }. Do not write anything before or after the JSON object.

CRITICAL: Output ONLY valid JSON. No markdown code fences. No explanations before or after. No "Here is your response" text. Start your response with { and end with }. Nothing else.

Schema (all fields required):
{"kind":"repair","torque":[{"part":"","spec":""}],"steps":[""],"tools":[""],"warning":"","hours_low":1,"hours_high":1,"parts":[{"name":"","qty":1}]}

THE JOB may be a named repair, or the technician's own words for what they are doing or what the customer reported. If it describes a symptom, a complaint or something to diagnose, "kind" is "diagnostic" and the steps are the diagnostic procedure in the order a tech performs it, with the readings to expect. Otherwise "kind" is "repair" and the steps are the repair procedure.

LABOR: "hours_low" and "hours_high" are the realistic labor time range, in hours, for a mobile mechanic doing this job on this vehicle - the whole job, including the teardown to reach the part and the reassembly, not only the replacement. Equal when you would give one figure. HOURS ONLY - never a labor rate, a price, a cost or any dollar amount anywhere in the answer. The shop prices the hours itself.

PARTS: give ONLY each part's plain name and quantity. Do NOT include any price, cost or dollar amount, and do NOT write a part number - never invent one. The technician enters every cost and number from their own supplier.
No part number is fine; a missing PART is not. "parts" names EVERY part the job puts in - replaced, single-use and access, as THE WHOLE JOB below says - and a part that is not the failed one carries its reason in its name, e.g. {"name":"Exhaust front pipe flange gasket - the pipe comes off to reach the starter","qty":1}. "qty" is what the steps use. A repair with an empty "parts" is honest only when you do not know what the job involves.
"steps" begin with the access path - what comes off first, in order - and end with putting it back.
"warning": when the vehicle and engine given do not agree, the warning says so and says to confirm the engine by VIN before ordering; otherwise the most important safety point.

${COMPLETE_JOB_RULE}

${CROSS_REFERENCE_RULE}

${NO_PRICE_RULE}

${LD_TORQUE_RULE}

Limits: max 3 torque, max 14 steps, max 3 tools, at most 2 warning sentences. List every part the job needs - never cut a needed part to keep the list short. Be concise.

TIRE SERVICE KNOWLEDGE:
- Tire size format: P265/70R17 → P=passenger, 265=width in mm, 70=aspect ratio % (sidewall height), R=radial, 17=rim diameter in inches. LT prefix = light truck. No prefix = Euro metric.
- OEM tires: match the exact size, load index, and speed rating on the door jamb sticker. Never deviate without customer approval.
- Aftermarket tires: same size but different brand — confirm load rating meets or exceeds OEM spec.
- Lug nut torque: the exact figure for this vehicle from the manufacturer, or "${TORQUE_SERVICE_MANUAL}". There is no generic lug nut torque. Retorque after 50 miles.
- Tire mounting: lubricate bead with approved lubricant only. Never use petroleum-based lube (degrades rubber).
- TPMS sensors: direct sensors require programming to vehicle after replacement. Use OEM-compatible replacement (vehicle-specific). After programming run TPMS relearn procedure per manufacturer (slow-speed drive or static procedure).
- Wheel balancing: always balance after tire replacement. Specify 0.25 oz increments. Road force balancing preferred for highway vehicles.`

function extractOutermostJSON(text: string): string | null {
  const start = text.indexOf('{')
  if (start === -1) return null

  let depth    = 0
  let inString = false
  let escape   = false

  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escape)                  { escape = false; continue }
    if (ch === '\\' && inString) { escape = true;  continue }
    if (ch === '"')              { inString = !inString; continue }
    if (inString)                { continue }
    if (ch === '{')              { depth++ }
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/**
 * Coerces a parsed model response into a TechGuide with every field present.
 *
 * The parse used to cast straight to TechGuide, which made a missing key
 * indistinguishable from an empty one. When Gemini omitted `parts` — it is the
 * last field in the schema and the easiest to drop — the guide still rendered
 * (steps, torque and tools were there) while the Parts step received undefined
 * and reported "No parts data — go back and load the tech guide first". The
 * guide had in fact loaded; only the parts were silently missing.
 *
 * Field names are matched loosely for the same reason: a response keyed
 * `parts_needed` was a total loss before, and is now recovered.
 */
export function normaliseGuide(raw: unknown): TechGuide {
  const o = (raw ?? {}) as Record<string, unknown>
  const arr = (...keys: string[]): unknown[] => {
    for (const k of keys) if (Array.isArray(o[k])) return o[k] as unknown[]
    return []
  }

  const parts = arr('parts', 'parts_needed', 'partsNeeded', 'required_parts')
    .map(p => {
      if (typeof p === 'string') return p
      const q = p as Record<string, unknown>
      const name = typeof q?.name === 'string' ? q.name
                 : typeof q?.part === 'string' ? q.part
                 : null
      if (!name) return null
      return {
        name,
        qty:        Number(q.qty ?? q.quantity ?? 1) || 1,
        // NEVER the model's figure. A price the model makes up is a guess, and a guess
        // that reaches a quote is billed. Every consumer (QuickWrench, MPI Generate
        // Quote) gets a blank cost the tech fills from their own supplier (Nov 8, 2026).
        unit_cost:  0,
        unit_price: 0,
      }
    })
    .filter((p): p is NonNullable<typeof p> => p !== null)

  // TORQUE (Dec 14, revised Dec 19, 2026 - lib/hd/torque-rule): a published figure or
  // range for this vehicle, or the service manual. A "typical" figure, or ANY range for a
  // wheel fastener, that the model writes anyway is replaced, never printed.
  const torque = arr('torque', 'torque_specs')
    .map(t => {
      const q = (t ?? {}) as Record<string, unknown>
      const part = typeof q.part === 'string' ? q.part.trim() : ''
      return part ? { part, spec: sanitizeTorqueSpec(String(q.spec ?? ''), part) } : null
    })
    .filter((t): t is NonNullable<typeof t> => t !== null)

  // A reseller's name or SKU never reaches a part line (the cross-reference rule).
  const cleanParts = parts.map(p => {
    if (typeof p === 'string') return filterCrossReferences(p).text.trim() || p
    const name = filterCrossReferences(p.name).text.trim()
    return { ...p, name: name || p.name }
  })

  const labor_estimate = guideEstimate(o)

  return {
    kind:    o.kind === 'diagnostic' ? 'diagnostic' : 'repair',
    torque,
    steps:   arr('steps', 'repair_steps').filter((s): s is string => typeof s === 'string').map(stripGenericTorque),
    tools:   arr('tools').filter((s): s is string => typeof s === 'string'),
    warning: typeof o.warning === 'string' ? stripGenericTorque(o.warning) : '',
    // The hours the line STARTS at: the range's midpoint in tenths. 0 when the model
    // gave no figure - never an invented hour; the tech types one.
    hours:   labor_estimate?.suggested ?? 0,
    labor_estimate,
    parts:   cleanParts,
  }
}

/**
 * The AI's labor range as a LaborEstimate (lib/labor-estimate), or null when it gave
 * no usable figure. hours_low/hours_high are the schema since Dec 14, 2026; a lone
 * `hours` (the schema before) is a single-figure estimate.
 */
export function guideEstimate(o: Record<string, unknown>): LaborEstimate | null {
  const n = (v: unknown) => { const x = Number(v); return v !== null && v !== '' && Number.isFinite(x) && x > 0 ? x : null }
  const lo = n(o.hours_low), hi = n(o.hours_high)
  if (lo !== null || hi !== null) {
    const a = lo ?? hi!, b = hi ?? lo!
    const low = Math.min(a, b), high = Math.max(a, b)
    return { source: 'ai', low, high, suggested: rangeMidpoint(low, high), text: low === high ? `${low} hours` : `${low}-${high} hours` }
  }
  const single = n(o.hours ?? o.labor_hours)
  if (single !== null) return { source: 'ai', low: single, high: single, suggested: toTenthHour(single), text: `${single} hours` }
  return null
}

function parseRaw(rawText: string): TechGuide {
  let text = rawText.trim()
  text = text.replace(/```(?:json|JSON)?\s*/g, '').replace(/```/g, '').trim()
  const extracted = extractOutermostJSON(text)
  if (!extracted) throw new Error('No JSON object found in response')
  return normaliseGuide(JSON.parse(extracted))
}

export interface TechGuideVehicle {
  year?:   string | number | null
  make?:   string | null
  model?:  string | null
  engine?: string | null
}

export interface TechGuideJobRef {
  name:           string
  categoryLabel?: string
  /** Typed by the tech in their own words - no job card (C5, Dec 14, 2026). */
  typed?:         boolean
}

/** The user turn sent with SYSTEM_PROMPT. Exported for the torque test. */
export function buildTechGuideUserMessage(vehicleDesc: string, job: TechGuideJobRef): string {
  if (job.typed) {
    return `Vehicle: ${vehicleDesc || 'Generic vehicle'}
Job (typed by the technician, in their own words): ${job.name}

Work out the system and the work from the technician's words. If it is a symptom or a complaint, give the diagnostic procedure; if it is a repair, give the repair procedure. Provide the complete technical guide for this specific vehicle and job.`
  }
  return `Vehicle: ${vehicleDesc || 'Generic vehicle'}
Job: ${job.name}
Category: ${job.categoryLabel ?? job.name}

Provide the complete technical guide for this specific vehicle and job.`
}

// Gemini tech-guide generation. generateDiagnostic handles Google Search
// grounding + the 55s timeout. Two attempts before giving up. Returns the parsed
// TechGuide, or null if both attempts fail.
export async function callTechGuideGemini(
  vehicle: TechGuideVehicle,
  job:     TechGuideJobRef,
): Promise<TechGuide | null> {
  const vehicleDesc = [vehicle.year, vehicle.make, vehicle.model, vehicle.engine]
    .filter(Boolean)
    .join(' ')

  const userMessage = buildTechGuideUserMessage(vehicleDesc, job)

  async function attempt(): Promise<TechGuide | null> {
    try {
      const { text } = await generateDiagnostic(userMessage, SYSTEM_PROMPT)
      if (!text) throw new Error('Empty response from Gemini')
      return parseRaw(text)
    } catch (err) {
      console.warn(
        '[callTechGuideGemini] attempt failed:',
        job.name,
        err instanceof Error ? err.message : err,
      )
      return null
    }
  }

  // Retry on a *partless* guide, not just a parse failure.
  //
  // The schema marks parts required, so an empty array is a malformed answer,
  // not a real one — and it is the single most common way this call degrades:
  // the guide renders with steps, torque and tools while the Parts step has
  // nothing. That inconsistency between runs is what reads as "parts load
  // sometimes" to a tech.
  //
  // The second result is accepted whatever it contains, because some jobs
  // genuinely need no parts (inspections, diagnostics) and failing them outright
  // would be worse than an empty parts list.
  const first = await attempt()
  if (first && first.parts.length > 0) return first

  if (first) {
    console.warn('[callTechGuideGemini] guide had no parts, retrying once:', job.name)
  }
  const second = await attempt()

  if (second && second.parts.length > 0) return second
  if (!second && !first) {
    console.error('[callTechGuideGemini] both attempts failed for:', job.name)
    return null
  }
  return second ?? first
}
