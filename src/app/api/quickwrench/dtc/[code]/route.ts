import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { hasQuickWrenchAccess } from '@/lib/subscription'
import { generateDiagnostic } from '@/lib/gemini/client'
// Dec 14, 2026, revised Dec 19 (lib/hd/torque-rule): the published torque figure or range for this
// vehicle or the service manual - and a wheel fastener exact or the manual, never a range.
import { LD_TORQUE_RULE, stripGenericTorque } from '@/lib/ld-torque-rule'
// Dec 19, 2026: part numbers, cross-references and prices - the one shared wording.
import { AI_PARTS_RULES, stripPartPrices } from '@/lib/ai-parts-rules'
import { lookupLibrary, countLibraryHit, libraryKeys, textKeySegment } from '@/lib/diagnostic-library'
import { filterCrossReferences } from '@/lib/parts/cross-reference-filter'

// Gemini + JSON parsing can take >10s; 60s prevents Vercel's default timeout kill.
export const maxDuration = 60

type RouteContext = { params: Promise<{ code: string }> }

// Diagnostic AI: Gemini with Google Search grounding returns structured JSON
// (same shape the frontend renders as colored severity cards and symptom pills).
// Gemini-only — on any Gemini/parse failure the route returns a 502 and the tech
// retries.
const GEMINI_JSON_SYSTEM_PROMPT = `You are an expert automotive diagnostic technician. Return ONLY valid JSON — no markdown, no backticks, no preamble. First character must be {, last must be }.

Return a JSON object with these exact fields:
- code: the DTC code
- name: official code name
- category: system category (e.g. Emissions/Catalyst)
- symptoms: array of symptom strings
- severity: one of 'low', 'moderate', 'high', 'critical'
- severity_description: one sentence on driveability impact
- common_causes: array of cause strings, vehicle-specific, ordered by field frequency
- related_codes: array of related DTC code strings
- diagnostic_order: array of diagnostic step strings with exact specs (voltages, resistances, sensor ranges)
- repair_steps: array of step-by-step repair procedure strings in the order a tech would perform them. These are REPAIR actions (remove, replace, torque, install) NOT diagnostic actions. Always include:
  * Torque specifications ONLY as the manufacturer's published figure or range for THIS vehicle - a wheel fastener exact only (see TORQUE SPECS below), otherwise 'torque to spec - check the service manual for this vehicle'
  * Special tool requirements per step
  * Safety notes per step (e.g. 'Allow exhaust to cool before handling')
  * The manufacturer's part numbers for components being replaced, only when you have them - never invented (see PART NUMBERS below)
  * Whether engine must be cold, warm, or off for each step
  * The access path as its own steps first - what comes off, in order, to reach the part - and each piece put back after the replacement (see THE WHOLE JOB below)
Example steps:
  'Allow exhaust system to cool completely — minimum 2 hours after last operation'
  'Spray all manifold bolts with penetrating oil (PB Blaster). Wait 15 minutes.'
  'Remove upstream O2 sensor using O2 sensor socket. Note: sensor may be seized — do not force'
  'Remove 3 manifold-to-pipe flange bolts. Replace if corroded'
  'Install new catalytic converter. Torque flange bolts, then manifold bolts in star pattern, to the exact spec for this vehicle'
  'Install new upstream O2 sensor to the exact spec for this vehicle. Apply anti-seize to threads'
  'Clear DTCs. Perform drive cycle to verify repair'
- suggested_repair: field-realistic repair recommendation. When the engine or details entered do not exist or do not agree for this year, make and model, it STARTS by saying so, names the engine this vehicle came with if you know it, and says to confirm the engine by VIN before ordering (see CHECK THE VEHICLE below)
- parts_needed: array of EVERY part this repair puts in, not only the failed one: the part being replaced, every single-use part it disturbs (gaskets, seals, O-rings, crush washers, torque-to-yield fasteners, sealant where the manufacturer specifies it), and the parts for putting back whatever comes off to reach it (see THE WHOLE JOB below). Never leave a part out because you do not have its number. An empty array is honest ONLY when you do not know what the repair involves at all. Format each as 'Part Name (why it is on the list, when it is not the failed part) — OEM Part# XXXXX — Qty N' when you have the manufacturer's number, otherwise 'Part Name (why) — verify part number with VIN at dealer — Qty N'. The quantity is what repair_steps use; a part that differs side to side or bank to bank is one entry per side. Every part repair_steps say to install or replace is in this array. No price and no aftermarket number (see PART NUMBERS and NO PRICES below)
- special_tools: string listing tools needed or 'None beyond standard hand tools and multimeter'
- labor_estimate: string with mobile field time estimate for the whole job - the teardown to reach the part, the replacement and the reassembly, not only the replacement
- safety_warnings: string with any safety precautions

TECHNICAL SPECIFICITY — MANDATORY:
All diagnostic steps must include exact voltage specs, resistance values, and sensor output ranges. Include the manufacturer's part numbers when you have them - never invent one. Be vehicle-specific — not generic.

${LD_TORQUE_RULE}

${AI_PARTS_RULES}`

function buildLdUserPrompt(
  code: string, year: string, make: string, model: string, engine: string, displayMessage: string,
): string {
  const vehicle = [year, make, model].filter(Boolean).join(' ') || 'an unspecified vehicle'
  return [
    `Diagnose DTC ${code} on a ${vehicle}`,
    engine         ? `Engine: ${engine}`                : '',
    displayMessage ? `Display shows: ${displayMessage}` : '',
    'Provide vehicle-specific diagnostic procedures, part numbers, and field repair guidance for a mobile mechanic.',
  ].filter(Boolean).join('\n')
}

// ── Structured shape shared by the Gemini path + the frontend ──

interface DTCStructured {
  code?:                 string
  name?:                 string
  category?:             string
  symptoms?:             string[]
  severity?:             string
  severity_description?: string
  common_causes?:        string[]
  related_codes?:        string[]
  diagnostic_order?:     string[]
  repair_steps?:         string[]
  suggested_repair?:     string
  parts_needed?:         string[]
  special_tools?:        string
  labor_estimate?:       string
  safety_warnings?:      string
}

const asStr    = (v: unknown): string   => (typeof v === 'string' ? v : '')
const asStrArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

// Coerce any raw object (loose Gemini JSON) into the exact
// structured shape, so the frontend never sees a missing array or wrong type.
function normalizeStructured(raw: unknown): DTCStructured {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    code:                 asStr(o.code),
    name:                 asStr(o.name),
    category:             asStr(o.category),
    symptoms:             asStrArr(o.symptoms),
    severity:             asStr(o.severity).toLowerCase(),
    severity_description: asStr(o.severity_description),
    common_causes:        asStrArr(o.common_causes),
    related_codes:        asStrArr(o.related_codes),
    // A wheel-fastener torque RANGE never reaches the screen, cached answers included (lib/ld-torque-rule).
    diagnostic_order:     asStrArr(o.diagnostic_order).map(stripGenericTorque),
    repair_steps:         asStrArr(o.repair_steps).map(stripGenericTorque),
    suggested_repair:     stripGenericTorque(asStr(o.suggested_repair)),
    // No price and no reseller or aftermarket number reaches the screen, cached answers
    // included (lib/ai-parts-rules, lib/parts/cross-reference-filter).
    parts_needed:         asStrArr(o.parts_needed).map(p => stripPartPrices(filterCrossReferences(p).text).trim()).filter(Boolean),
    special_tools:        asStr(o.special_tools),
    labor_estimate:       asStr(o.labor_estimate),
    safety_warnings:      asStr(o.safety_warnings),
  }
}

// Gemini returns text; strip any stray markdown fences and parse the {...} body.
function parseJsonLoose(text: string): unknown | null {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim()
  const start = cleaned.indexOf('{')
  const end   = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) return null
  try {
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return null
  }
}

// ── Cache key — vehicle-specific, so P0420 on a Yukon XL ≠ P0420 on a Neon ──

const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
// Dec 29, 2026: the prompt version (lib/ai-parts-rules) and the engine are in the key - the
// engine is in the prompt, so one engine's answer is never served for another. Rows written
// under the old key stay where they are; this key routes past them.
// Dec 30, 2026: the tech's description ("display") is in the prompt too, so it is in the key:
// one shop's description of the fault is never served to the next shop with the same code.
// A lookup with no description keeps its key exactly. Long text is cut and hashed whole
// (lib/diagnostic-library textKeySegment). This is the UNVERSIONED base key; libraryKeys
// adds the version. api/quickwrench/diagnose builds the same key for a coded lookup, so the
// two routes keep sharing one answer per code and vehicle.
function ldBaseKey(code: string, year: string, make: string, model: string, engine: string, display: string): string {
  const engineKey = engine ? `-${slug(engine)}` : ''
  const displayKey = display ? `-d-${textKeySegment(display, 40)}` : ''
  return `ld-${slug(code)}-${slug(year)}-${slug(make)}-${slug(model)}${engineKey}${displayKey}`
}

export async function GET(req: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!await hasQuickWrenchAccess(user.id)) {
    return NextResponse.json({ error: 'QuickWrench requires QuickWrench or Elite plan.' }, { status: 403 })
  }

  const { code } = await params
  const normalized = code.trim().toUpperCase()
  if (!/^[PBCU][0-9]{4}$/.test(normalized)) {
    return NextResponse.json({ error: 'Invalid DTC format. Expected e.g. P0420' }, { status: 400 })
  }

  const year    = (req.nextUrl.searchParams.get('year')    ?? '').trim()
  const make    = (req.nextUrl.searchParams.get('make')    ?? '').trim()
  const model   = (req.nextUrl.searchParams.get('model')   ?? '').trim()
  const engine  = (req.nextUrl.searchParams.get('engine')  ?? '').trim()
  const display = (req.nextUrl.searchParams.get('display') ?? '').trim()
  const baseKey     = ldBaseKey(normalized, year, make, model, engine, display)

  // ── Cache read (RLS-scoped authenticated client; LD entries only) ──
  // A corrected entry serves the human's answer; a rejected one is never served and never
  // overwritten (blockWrite) - lib/diagnostic-library.
  const pick = await lookupLibrary(supabase, baseKey, { suite: 'ld' })

  if (pick.row && pick.html) {
    // Structured JSON cache hit — restore the object and return with no model call.
    // Legacy text entries (from the earlier text-cache build) won't parse as JSON;
    // fall through and regenerate so the entry self-heals to structured.
    try {
      const parsed = normalizeStructured(JSON.parse(pick.html))
      await countLibraryHit(pick.row, 'dtc')
      return NextResponse.json({
        result: { ...parsed, code: normalized, citations: pick.row.citations ?? [] },
        source: 'cache',
        cached: true,
      })
    } catch {
      console.warn('[dtc] cached entry is not JSON (legacy text) — regenerating')
    }
  }

  // ── Miss — Gemini 2.5 Flash (grounded) → structured JSON ──
  const userPrompt = buildLdUserPrompt(normalized, year, make, model, engine, display)
  let structured: DTCStructured | null = null
  let citations: string[] = []
  const source = 'gemini_web_search'

  try {
    const raw    = await generateDiagnostic(userPrompt, GEMINI_JSON_SYSTEM_PROMPT)
    const parsed = parseJsonLoose(raw.text)
    if (parsed) {
      structured = normalizeStructured(parsed)
      citations  = raw.citations
    }
  } catch (gemErr) {
    console.error('[dtc] Gemini failed', gemErr)
  }

  if (!structured || !structured.name) {
    return NextResponse.json({ error: 'AI response could not be generated — please try again' }, { status: 502 })
  }
  structured.code = normalized

  // ── Cache write — only genuine Gemini results (never a temporary-outage
  // fallback). LD cache is automatic: no email, no founder review, no expiry.
  // Stored as a JSON string so hits restore the exact structured object. ──
  //
  // ONE-TIME CLEANUP (Brock, run manually AFTER promoting — do NOT automate):
  // repair_steps is a new field; existing cached LD entries lack it and won't
  // show a Repair Procedure section. Flush them so they regenerate with the new
  // schema:
  //   DELETE FROM public.hd_cached_diagnostics WHERE suite = 'ld';
  if (source === 'gemini_web_search' && !pick.blockWrite) {
    try {
      const { error: cacheErr } = await createServiceClient().from('hd_cached_diagnostics').upsert({
        ...libraryKeys(baseKey),
        vehicle_year:   year   || null,
        vehicle_make:   make   || null,
        vehicle_model:  model  || null,
        vehicle_engine: engine || null,
        suite:        'ld',
        manufacturer: make || null,
        alarm_code:   normalized,
        unit_model:   model || null,
        result_html:  JSON.stringify(structured),
        source:       'gemini_web_search',
        citations,
        needs_review: false,
        expires_at:   null,
      }, { onConflict: 'cache_key' })
      if (cacheErr) console.error('[dtc] cache write failed', cacheErr)
    } catch (e) {
      console.error('[dtc] cache write threw', e)
    }
  }

  return NextResponse.json({
    result: { ...structured, citations },
    source,
    cached: false,
  })
}
