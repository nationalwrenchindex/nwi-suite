// ─── HD torque: the manufacturer's published figure, or the service manual ───────
//
// Brock, Dec 19, 2026. Applied to the reefer prompt (api/hd/quickwrench) and the truck
// prompt (lib/hd/truck-diagnostic, which the trailer typed job also runs through). The
// wording is his. It is NOT "an exact value or nothing": a PUBLISHED range is fine. The
// failure it prevents is a fabricated figure - one inferred, estimated or generalized
// from a similar unit.
//
// TORQUE ONLY. Voltage, resistance and every other electrical value are untouched, in
// every HD prompt. The 400-480VAC supply range is the fix for the 12VDC incident and is
// manufacturer spec, not an invented range. Nothing here strips or rewrites a number
// in an answer either - unlike LD (lib/ld-torque-rule), HD has no range sanitizer,
// because a published range is a correct answer.
//
// The Trailer ABS prompt is deliberately NOT given this text: it already refuses to
// state any number that is not written in the prompt itself (abs-gemini-prompt.ts).

export const HD_TORQUE_RULE = `TORQUE SPECS - PUBLISHED FIGURES ONLY:
Give the manufacturer's published torque figure for this specific fastener on this specific unit. If you do not have it, say to check the service manual. NEVER state a torque figure you inferred, estimated or generalized from a similar unit. A published range is acceptable; an invented one is not. For torque only, telling the tech to check the service manual is the correct answer when you do not have the published figure - for torque this takes precedence over NEVER GENERALIZE. This rule does not apply to voltage, resistance or any other electrical value.`
