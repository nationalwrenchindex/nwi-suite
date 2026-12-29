import { NextResponse, type NextRequest, after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { generateDiagnostic } from '@/lib/gemini/client'
import { formatParts } from '@/lib/gemini/formatter'
import { sendNewCacheAlert } from '@/lib/email-alerts'
import { filterCrossReferences } from '@/lib/parts/cross-reference-filter'
import { AI_PARTS_RULES, stripPartPrices } from '@/lib/ai-parts-rules'
import { lookupLibrary, countLibraryHit, libraryKeys, keySlug, textKeySegment } from '@/lib/diagnostic-library'

// THE CROSS-REFERENCE RULE, applied to every answer this route returns - fresh or
// cached, since a cached answer can predate the rule: manufacturer numbers only, no
// reseller / retailer / marketplace names or SKUs (src/lib/parts/cross-reference-filter) - and,
// since Dec 19, 2026, no price or cost range either (lib/ai-parts-rules stripPartPrices).
// What is stored stays as the AI wrote it, so a later change to the rule re-applies.
function served(text: string, cacheKey: string): string {
  const f = filterCrossReferences(stripPartPrices(text))
  if (f.unknown.length) console.log(`[hd/parts-manager] ${cacheKey}: left out unclassified names: ${f.unknown.join(', ')}`)
  return f.text
}

export const maxDuration = 60
export const dynamic = 'force-dynamic'

const PARTS_SYSTEM_PROMPT = `You are a transport refrigeration parts specialist with expert knowledge of Thermo King and Carrier Transicold parts catalogs, supersession chains, and cross-reference numbers.

When given a unit model and fault code, provide a complete parts list for that repair - the parts being replaced AND every single-use gasket, seal, O-ring and fastener the repair disturbs AND the parts for putting back whatever comes off to reach them (see THE WHOLE JOB below). Always include:
1. Primary OEM part number (current, not superseded)
2. Supersession chain if the part has been updated (old to new)
3. Manufacturer cross-reference numbers if available - see CROSS-REFERENCES below
4. Thread size, pressure rating, or electrical specs where relevant
5. Quantity needed for the repair, as the procedure uses it
6. Why the part is on the list, when it is not the failed component itself

FORMAT AS A CLEAN PARTS LIST:
PARTS FOR [MANUFACTURER] [MODEL] — [CODE/FAULT]:

[Part Name]
OEM Part Number: XXXXX (supersedes XXXXX)
Cross-reference: [manufacturer] XXXXX
Spec: [thread/pressure/voltage spec]
Qty: [number]
Why: [only for a part that is not the failed component]

If part numbers are uncertain or vary by build year, state that clearly and tell the tech what to provide to their dealer for exact identification (serial number, compressor model, refrigerant type). Never guess part numbers. If uncertain, say so and provide the best available cross-reference information.

CRITICAL RULES:
1. Only return parts that are DIRECTLY related to diagnosing or repairing the specific fault code provided. Never return parts for unrelated systems (e.g. do not return pressure transducers for an electric motor fault, do not return controller boards unless the fault is specifically a controller fault).

2. If you cannot find the specific OEM part number for a component, say exactly: 'Part number not available in public sources — provide unit serial number to TK/Carrier dealer for exact identification.' Do not substitute unrelated parts to fill space.

3. Start from the most likely failed components for this specific fault code - for an electric motor fault, motor assembly, contactor and overload relay, not sensors or controllers - then add what replacing them consumes and disturbs: their gaskets, seals, O-rings and fasteners. Those belong to the repair; they are not unrelated parts.

4. A wrong or unrelated part is never filler. A part the repair needs is never left off because its number is unknown - name it and say to verify the number with the unit serial number at the dealer.

${AI_PARTS_RULES}`

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Reefer Standalone reaches the reefer (Thermo King / Carrier) lookup only - checked below.
  const hdAccess  = await checkHDAccess(user.id)
  const hasAccess = hdAccess || (await reeferStandaloneCan(user.id, 'reefer_diagnostics'))
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  let body: {
    manufacturer?:   string
    model?:          string
    alarmCode?:      string
    displayMessage?: string
    unitType?:       string
    serialNumber?:   string
  }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  const manufacturer   = (body.manufacturer   ?? '').trim()
  const model          = (body.model          ?? '').trim()
  const alarmCode      = (body.alarmCode      ?? '').trim()
  const displayMessage = (body.displayMessage ?? '').trim()
  const unitType       = (body.unitType       ?? '').trim()

  if (!manufacturer || !model) {
    return NextResponse.json({ error: 'manufacturer and model required' }, { status: 400 })
  }
  if (!hdAccess && !/thermo|^tk\b|carrier/i.test(manufacturer)) {
    return NextResponse.json({ error: 'Reefer parts only on this plan' }, { status: 403 })
  }

  // Dec 30, 2026: the unit type and the display message (on a truck, the tech's symptom)
  // are in the prompt, so they are in the key - one display's parts list is never served
  // for another's. A long display is cut and hashed whole (textKeySegment), so two that
  // share their first 30 characters never collide. The prompt version is added by
  // lib/diagnostic-library, which keeps a reviewed entry reachable across a version bump.
  const baseKey = `parts-${manufacturer}-${model}-${alarmCode}`
    + (unitType ? `-u-${keySlug(unitType)}` : '')
    + (displayMessage ? `-d-${textKeySegment(displayMessage, 30)}` : '')
  const { cache_key: cacheKey } = libraryKeys(baseKey)

  // 1. Cache check — parts_manager entries only. Expiry applies to an unreviewed entry; a
  // reviewed one is never regenerated over the review. A corrected entry serves the
  // human's answer; a rejected one is never served or overwritten.
  const pick = await lookupLibrary(supabase, baseKey, { source: 'parts_manager', honorExpiry: true })
  if (pick.row && pick.html) {
    await countLibraryHit(pick.row, 'hd/parts-manager')
    return NextResponse.json({ parts: served(pick.html, cacheKey), cached: true })
  }

  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json({ error: 'Parts service not configured' }, { status: 503 })
  }

  // 2. Gemini parts query (grounded).
  const userPrompt = `Provide the complete parts list for repairing a ${manufacturer} ${model}${unitType ? ' ' + unitType : ''} with alarm ${alarmCode || 'the reported fault'}${displayMessage ? ` (${displayMessage})` : ''}. Include all OEM part numbers, supersession chains, manufacturer cross-references, and specifications.`

  let raw = ''
  try {
    const { text } = await generateDiagnostic(userPrompt, PARTS_SYSTEM_PROMPT)
    raw = text.trim()
  } catch (err) {
    console.error('[hd/parts-manager] Gemini parts lookup failed', err)
    return NextResponse.json({ error: 'Parts lookup failed. Please try again.' }, { status: 502 })
  }
  if (!raw) {
    return NextResponse.json({ error: 'No parts information found.' }, { status: 502 })
  }

  // 3. Gemini formatting pass.
  const formatted = (await formatParts(raw)).trim()

  // 4. Cache with a 12-month expiry; notify founders on a genuinely new write.
  const expiresAt = new Date()
  expiresAt.setMonth(expiresAt.getMonth() + 12)
  if (!pick.blockWrite) try {
    const { error: cacheErr } = await createServiceClient().from('hd_cached_diagnostics').upsert({
      ...libraryKeys(baseKey),
      manufacturer,
      alarm_code:   alarmCode || null,
      unit_model:   model,
      result_html:  formatted,
      source:       'parts_manager',
      needs_review: true,   // parts results need founder review before being trusted
      expires_at:   expiresAt.toISOString(),
    }, { onConflict: 'cache_key' })
    if (cacheErr) {
      console.error('[hd/parts-manager] cache write failed', cacheErr)
    } else {
      after(() => sendNewCacheAlert({
        manufacturer,
        unitModel:      model,
        alarmCode:      alarmCode || '—',
        displayMessage,
        cacheKey,
        source:         'parts_manager',
      }))
    }
  } catch (e) {
    console.error('[hd/parts-manager] cache write failed', e)
  }

  return NextResponse.json({ parts: served(formatted, cacheKey) })
}
