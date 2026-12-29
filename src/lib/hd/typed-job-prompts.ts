// Server-only half of lib/hd/typed-job: the prompt text a typed job is answered under.
// Imported by the two routes (api/hd/quickwrench, api/hd/truck-diagnostic) - never by a
// client component, so no prompt text reaches the browser. See lib/hd/typed-job for why.

import { TRUCK_SYSTEM_PROMPT } from '@/lib/hd/truck-diagnostic'
import { EQUIPMENT_LABEL, type HdEquipment } from '@/lib/hd/typed-job'

// ── The trailer addendum (B) ──────────────────────────────────────────────────────
// TRUCK_SYSTEM_PROMPT had NO stored-energy, spring-brake caging or chocking warning
// (checked Dec 19, 2026: its hazard list is AC voltage, refrigerant, pressure, running
// engine and circuits over 50V). Applied ONLY when the equipment is a trailer. Brock
// verifies the wording; it is not final until he does.
export const TRAILER_SAFETY_ADDENDUM = `TRAILER SAFETY — MANDATORY WHEN THE EQUIPMENT IS A TRAILER:
The equipment is a TRAILER — not the truck, not the engine, not a reefer unit. Trailer work carries stored-energy hazards that REQUIRE a safety warning in the SAFETY WARNINGS section:
- Spring brake chambers hold a compressed power spring that can release with lethal force. CAGE THE SPRING BRAKE with its caging bolt before any work on a brake chamber, pushrod, slack adjuster or foundation brake, and confirm it is caged. Never disassemble a spring brake chamber — replace it as a unit.
- Before going under the trailer or pulling a wheel: chock the wheels that stay on the ground, front and rear, and support the trailer on its landing gear or rated stands on firm, level ground. Never work under a trailer held up only by a jack or the air suspension.`

/** The truck route's system prompt for this equipment: the trailer addendum on a trailer only. */
export function truckRouteSystemPrompt(equipment: HdEquipment): string {
  return equipment === 'trailer' ? `${TRUCK_SYSTEM_PROMPT}\n\n${TRAILER_SAFETY_ADDENDUM}` : TRUCK_SYSTEM_PROMPT
}

/** The web-search directive for a typed job on the truck route (the DTC one asks for a code). */
export function typedJobSearchDirective(equipment: HdEquipment): string {
  const kind = equipment === 'reefer' ? 'transport refrigeration' : equipment === 'trailer' ? 'heavy duty trailer' : 'heavy duty truck'
  return `You are an expert ${kind} service technician with web search. Search for the manufacturer's service procedure for this exact job on this exact equipment before answering: the repair steps, the special tools, and the manufacturer's published torque figures. Never give a generic answer when equipment-specific information is available.`
}

/** The job, added to the USER turn. The system prompt - every safety rule - is unchanged. */
export function typedJobDirective(equipment: HdEquipment, job: string): string {
  return `TYPED JOB - THE TECHNICIAN IS PERFORMING THIS JOB, NOT ASKING FOR A DIAGNOSIS:
Equipment: ${EQUIPMENT_LABEL[equipment]}
Job: "${job}"
Answer with the same section headers as always. Under COMMON FIX give the repair procedure for THIS job on THIS equipment, one numbered step per line, in the order the tech performs it, starting with what comes off to reach the part and ending with putting it back. Under DIAGNOSTIC STEPS give only the checks that confirm the job is needed and that verify the repair afterwards. Every safety rule in your instructions applies to this job exactly as it does to a diagnosis.
Parts: never invent a part number. Under PARTS NEEDED list EVERY part the job puts in - replaced, single-use and access, each with its reason and the quantity the procedure uses (see THE WHOLE JOB in your instructions); a part with no number is still listed. A cross-reference is a number issued by the company that MANUFACTURES the part; a reseller, retailer or marketplace SKU is never a cross-reference and is never printed.
Labor: end with your usual labor lines, giving the time for THIS job on THIS equipment as a range of hours (low-high), covering the teardown and reassembly as well as the replacement. Hours only - never a dollar amount, a labor rate or a price.`
}

/** A formatter note for a typed job: keep the procedure as steps and the labor lines intact. */
export const TYPED_JOB_FORMAT_NOTE = `THIS IS A TYPED JOB (a repair being performed). Under COMMON FIX keep the full repair procedure as a numbered list, one step per line, every step kept - do not shorten it to sentences. Keep the labor lines (Book Time, Mobile Field Time, Estimated Labor) exactly as written, each on its own line at the very end, after PM NOTE.`
