import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { checkHDAccess } from '@/lib/hd-access'
import Anthropic from '@anthropic-ai/sdk'
import {
  TRUCK_SYSTEM_PROMPT,
  TRUCK_WEB_SEARCH_DIRECTIVE,
  TRUCK_FALLBACK_ANALYSIS,
} from '@/lib/hd/truck-diagnostic'
import { generateDiagnostic, isGeminiConfigured } from '@/lib/gemini/client'
import { formatDiagnostic } from '@/lib/gemini/formatter'
import { detectsHazard } from '@/lib/gemini/hazard'
import { sendNewCacheAlert } from '@/lib/email-alerts'
import { filterCrossReferences } from '@/lib/parts/cross-reference-filter'
// Dec 30, 2026 (Brock): a torque figure the model was not given prints as the service
// manual, LD's words (lib/hd/torque-sourced). The wheel-range strip runs inside it, unchanged.
import { stripUnsourcedTorque } from '@/lib/hd/torque-sourced'
import { stripPartPrices } from '@/lib/ai-parts-rules'
import { lookupLibrary, countLibraryHit, libraryKeys, keySlug } from '@/lib/diagnostic-library'
import { cleanTypedJob, type HdEquipment } from '@/lib/hd/typed-job'
import { typedJobDirective, typedJobSearchDirective, truckRouteSystemPrompt, TYPED_JOB_FORMAT_NOTE } from '@/lib/hd/typed-job-prompts'

// Dedicated truck-engine DTC route. Streams the answer back so the connection
// stays alive while web search runs (a full search can take 10-30s) and the tech
// sees text as it arrives, instead of buffering the whole response and risking
// the Vercel function timeout. 300s (Dec 19, 2026), the same as the reefer route:
// the grounded search (up to 55s), the formatting pass (up to 55s) and the 45s Haiku
// fallback can run past 60s on a typed job, and a stream cut at the limit leaves the
// tech with nothing.
export const maxDuration = 300
export const dynamic = 'force-dynamic'

// Pull the useful, inspectable bits out of an AI/SDK error so the exact
// failure (status, error type, message, request id) shows up in logs AND in the
// _debug field of the response. Returns a short one-line summary.
function summarizeErr(stage: string, err: unknown): string {
  const e = err as {
    name?: string; message?: string; status?: number
    error?: { error?: { type?: string; message?: string } }
    headers?: Record<string, string> | { get?: (k: string) => string | null }
    stack?: string
  }
  let requestId: string | undefined
  try {
    const h = e?.headers as { get?: (k: string) => string | null } | undefined
    requestId = (typeof h?.get === 'function' ? h.get('request-id') : undefined) ?? undefined
  } catch { /* ignore */ }

  const summary = {
    stage,
    name:    e?.name,
    status:  e?.status,
    apiType: e?.error?.error?.type,
    apiMsg:  e?.error?.error?.message,
    message: e?.message,
    requestId,
  }
  console.error(`[hd/truck-diagnostic] ${stage} failed:`, JSON.stringify(summary))
  if (e?.stack) console.error(`[hd/truck-diagnostic] ${stage} stack:`, e.stack.split('\n').slice(0, 4).join(' | '))
  return `${stage}: ${e?.status ?? ''} ${e?.error?.error?.type ?? e?.name ?? ''} ${e?.error?.error?.message ?? e?.message ?? 'unknown error'}`.trim()
}

export async function POST(req: NextRequest) {
  console.log('[hd/truck-diagnostic] POST received')
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const hasAccess = await checkHDAccess(user.id)
    if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

    if (!isGeminiConfigured()) {
      console.error('[hd/truck-diagnostic] GEMINI_API_KEY missing — this is the immediate-fallback cause')
      return NextResponse.json({ error: 'AI service not configured' }, { status: 503 })
    }

    // Gemini is the primary model; Haiku is the reliability fallback (skipped if unset).
    const apiKey = process.env.ANTHROPIC_API_KEY

    let body: {
      truckBrand?:   string
      engineModel?:  string
      spn?:          string
      fmi?:          string
      symptom?:      string
      vehicleYear?:  string
      vehicleMake?:  string
      vehicleModel?: string
      vehicleEngine?: string
      // Typed job (lib/hd/typed-job): the job being performed, on the truck or a trailer.
      job?:          string
      equipment?:    string
      trailerYear?:  string
      trailerMake?:  string
      trailerModel?: string
      trailerVin?:   string
    }
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
    }

    const { truckBrand, engineModel, spn, fmi, symptom: truckSymptom, vehicleYear, vehicleMake, vehicleModel, vehicleEngine } = body

    // A TYPED JOB (lib/hd/typed-job) runs under TRUCK_SYSTEM_PROMPT - the same safety
    // rules as a diagnosis - with the job in the user turn. A trailer job adds the
    // trailer safety addendum (spring brake caging, chocking) to that system prompt.
    // It needs no engine and no fault code; it is never cached.
    const typedJob = cleanTypedJob(body.job)
    const equipment: HdEquipment = typedJob && body.equipment === 'trailer' ? 'trailer' : 'truck'
    if (!typedJob) {
      if (!truckBrand || !engineModel) {
        return NextResponse.json({ error: 'truckBrand and engineModel required' }, { status: 400 })
      }
      if (!spn && !fmi && !truckSymptom) {
        return NextResponse.json({ error: 'SPN, FMI, or symptom required' }, { status: 400 })
      }
    }
    const systemPrompt = typedJob ? truckRouteSystemPrompt(equipment) : TRUCK_SYSTEM_PROMPT
    const searchDirective = typedJob ? typedJobSearchDirective(equipment) : TRUCK_WEB_SEARCH_DIRECTIVE

    // Vehicle identity drives vehicle-specific results — surface it first so the
    // model searches for the exact year/make/model + code (or asks if missing).
    const vehicleBits = [
      vehicleYear?.trim()   ? `Year: ${vehicleYear.trim()}`     : null,
      vehicleMake?.trim()   ? `Make: ${vehicleMake.trim()}`     : null,
      vehicleModel?.trim()  ? `Model: ${vehicleModel.trim()}`   : null,
      vehicleEngine?.trim() ? `Engine: ${vehicleEngine.trim()}` : null,
    ].filter(Boolean)

    // Explicit web search query: always year + make + model + engine brand +
    // engine model + SPN + FMI — never the SPN alone.
    // e.g. "2020 Freightliner Cascadia DD13 SPN 3031 FMI 3 diagnostic repair procedure"
    const searchQuery = [
      vehicleYear?.trim(),
      vehicleMake?.trim(),
      vehicleModel?.trim(),
      truckBrand,
      engineModel,
      spn ? `SPN ${spn}` : null,
      (fmi !== undefined && fmi !== '') ? `FMI ${fmi}` : null,
    ].filter(Boolean).join(' ').trim()

    const parts: string[] = []
    if (vehicleBits.length > 0) parts.push(`Vehicle — ${vehicleBits.join(', ')}`)
    else parts.push('Vehicle: not specified — ask the tech for year, make, and model before giving a vehicle-specific answer.')
    parts.push(`Engine: ${truckBrand} ${engineModel}`)
    if (spn)          parts.push(`SPN (Suspect Parameter Number): ${spn}`)
    if (fmi !== undefined && fmi !== '') parts.push(`FMI (Failure Mode Identifier): ${fmi}`)
    if (truckSymptom) parts.push(`Symptom/Question: ${truckSymptom}`)
    if (searchQuery)  parts.push(`Run this web search first: "${searchQuery} diagnostic repair procedure"`)
    const trailerBits = [
      body.trailerYear?.trim()  ? `Year: ${body.trailerYear.trim()}`   : null,
      body.trailerMake?.trim()  ? `Make: ${body.trailerMake.trim()}`   : null,
      body.trailerModel?.trim() ? `Model: ${body.trailerModel.trim()}` : null,
      body.trailerVin?.trim()   ? `VIN: ${body.trailerVin.trim()}`     : null,
    ].filter(Boolean)
    const truckUserPrompt = !typedJob ? parts.join('\n')
      : equipment === 'trailer'
        ? [
            'Equipment: TRAILER',
            trailerBits.length ? `Trailer - ${trailerBits.join(', ')}` : 'Trailer: year, make and model not given - say what the answer depends on.',
            '',
            typedJobDirective('trailer', typedJob),
          ].join('\n')
        : [
            vehicleBits.length ? `Vehicle - ${vehicleBits.join(', ')}` : 'Vehicle: not specified - say what the answer depends on.',
            truckBrand && engineModel ? `Engine: ${truckBrand} ${engineModel}` : null,
            '',
            typedJobDirective('truck', typedJob),
          ].filter(v => v !== null).join('\n')

    // ── Response cache (engine + fault code + vehicle keyed) ────────────────
    // The key carries everything a coded lookup's answer depends on: engine brand and
    // model, SPN/FMI, and (Dec 30, 2026) the vehicle's year, make, model and engine. The
    // vehicle used to be missing from the key, so a vehicle-specific answer was not cached
    // at all - the coded lookup on a known truck, the most reusable answer there is, was
    // thrown away. With the vehicle in the key, two trucks with the same code never share
    // an answer, and the vehicle is written to its own columns so the library can be
    // browsed. A lookup with no vehicle keeps its old key exactly.
    // Still never cached: a typed job and a free-text symptom - one shop's description of
    // a noise is not the next shop's.
    const spnKey = spn?.trim() ?? ''
    const fmiKey = fmi?.trim() ?? ''
    const vehicleSpecific = !!(vehicleYear?.trim() || vehicleMake?.trim() || vehicleModel?.trim() || vehicleEngine?.trim())
    const cacheable = !typedJob && (spnKey.length > 0 || fmiKey.length > 0) && !(truckSymptom?.trim())
    const vehicleKey = vehicleSpecific
      ? `-v-${keySlug(vehicleYear)}-${keySlug(vehicleMake)}-${keySlug(vehicleModel)}-${keySlug(vehicleEngine)}`
      : ''
    // Unversioned; lib/diagnostic-library adds the prompt version and keeps reviewed
    // entries reachable across a version bump.
    const baseKey   = `truck-${truckBrand}-${engineModel}-${spnKey}-${fmiKey}${vehicleKey}`
    const { cache_key: cacheKey } = libraryKeys(baseKey)

    // What the model is given: the directive, the system prompt, the user turn.
    const givenToModel = [searchDirective, systemPrompt, truckUserPrompt]

    // A corrected entry serves the human's answer; a rejected one is never served and
    // never overwritten (blockWrite) - lib/diagnostic-library.
    let blockWrite = false
    if (cacheable) {
      const pick = await lookupLibrary(supabase, baseKey)
      blockWrite = pick.blockWrite
      if (pick.row && pick.html) {
        // Hit — return the cached result with NO API call. Atomic single-UPDATE
        // hit counter via the service client (no user write policy).
        await countLibraryHit(pick.row, 'hd/truck-diagnostic')
        return new Response(stripPartPrices(stripUnsourcedTorque(filterCrossReferences(pick.html).text, givenToModel)), {
          headers: {
            'Content-Type':      'text/plain; charset=utf-8',
            'Cache-Control':     'no-store, no-transform',
            'X-Accel-Buffering': 'no',
          },
        })
      }
    }

    const encoder = new TextEncoder()

    // Primary path: Gemini (grounded search) generates, a non-grounded Gemini
    // pass formats, then the formatted result is streamed. Generation is not
    // incremental, so the answer is emitted once it's ready — the response is
    // still a stream so the connection stays alive during generation. Plain Haiku
    // (no grounding) is the fallback; the canned placeholder is the last resort
    // and is never cached.
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let emitted = false
        let full = ''
        let citations: string[] = []
        let usedSource = 'gemini_web_search'
        const emit = (text: string) => {
          if (text) { emitted = true; full += text; controller.enqueue(encoder.encode(text)) }
        }

        // 1. Gemini grounded generation + Gemini formatting.
        try {
          const { text: rawText, citations: cites } = await generateDiagnostic(
            truckUserPrompt,
            `${searchDirective}\n\n${systemPrompt}`,
          )
          if (rawText.trim()) {
            const formatted = await formatDiagnostic(rawText, {
              engineBrand: truckBrand, engineModel, spn: spnKey, fmi: fmiKey,
              ...(typedJob ? { jobNote: TYPED_JOB_FORMAT_NOTE } : {}),
            })
            citations = cites
            // A typed job's parts: manufacturer cross-references only, never a reseller.
            // Every answer, a diagnosis included (Dec 19, 2026): manufacturer cross-references
            // only, no price, no wheel-fastener torque range.
            emit(stripPartPrices(stripUnsourcedTorque(filterCrossReferences(formatted.trim()).text, givenToModel)))
          }
        } catch (gemErr) {
          summarizeErr('gemini diagnostic', gemErr)
        }

        // 2. Fallback: plain Haiku (no grounding) if Gemini produced nothing.
        if (!emitted && apiKey) {
          usedSource = 'haiku_fallback'
          try {
            const client = new Anthropic({ apiKey })
            const msg = await client.messages.create(
              {
                model:      'claude-haiku-4-5-20251001',
                max_tokens: 1500,
                system:     systemPrompt,
                messages:   [{ role: 'user', content: truckUserPrompt }],
              },
              { maxRetries: 0, timeout: 45_000 },
            )
            const t = msg.content
              .filter(b => b.type === 'text')
              .map(b => (b as Anthropic.TextBlock).text)
              .join('\n')
              .trim()
            emit(stripPartPrices(stripUnsourcedTorque(filterCrossReferences(t).text, givenToModel)))
          } catch (fallbackErr) {
            summarizeErr('haiku fallback', fallbackErr)
          }
        }

        // Capture whether genuine AI text was produced BEFORE the placeholder
        // branch, so the canned TRUCK_FALLBACK_ANALYSIS is never cached.
        const producedReal = emitted
        if (!emitted) {
          console.error('[hd/truck-diagnostic] all calls failed — emitting placeholder')
          emit(TRUCK_FALLBACK_ANALYSIS)
        }

        // Cache genuine AI results only — never the placeholder. Flag hazardous
        // electrical content for founder review.
        if (cacheable && !blockWrite && producedReal && full.trim() && full !== TRUCK_FALLBACK_ANALYSIS) {
          try {
            const { error: cacheErr } = await createServiceClient().from('hd_cached_diagnostics').upsert({
              ...libraryKeys(baseKey),
              vehicle_year:   vehicleYear?.trim()   || null,
              vehicle_make:   vehicleMake?.trim()   || null,
              vehicle_model:  vehicleModel?.trim()  || null,
              vehicle_engine: vehicleEngine?.trim() || null,
              engine_brand: truckBrand,
              engine_model: engineModel,
              spn:          spnKey || null,
              fmi:          fmiKey || null,
              result_html:  full,
              source:       usedSource,
              citations,
              needs_review: detectsHazard(full),
            }, { onConflict: 'cache_key' })
            if (cacheErr) {
              console.error('[hd/truck-diagnostic] cache write failed', cacheErr)
            } else {
              // New cache write succeeded — notify founders. The diagnostic text
              // is already streamed to the tech, so awaiting the email here does
              // not block their answer.
              await sendNewCacheAlert({
                manufacturer:   truckBrand ?? '',
                unitModel:      engineModel ?? '',
                alarmCode:      [spnKey && `SPN ${spnKey}`, fmiKey && `FMI ${fmiKey}`].filter(Boolean).join(' ') || '—',
                displayMessage: '',
                cacheKey,
                source:         usedSource,
              })
            }
          } catch (e) {
            console.error('[hd/truck-diagnostic] cache write failed', e)
          }
        }

        controller.close()
      },
    })

    return new Response(stream, {
      headers: {
        'Content-Type':      'text/plain; charset=utf-8',
        'Cache-Control':     'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    })
  } catch (err) {
    summarizeErr('truck diagnostic (outer)', err)
    // Pre-stream failure (auth/parse/etc.) — return the placeholder as plain
    // text so the client renders it the same way as a streamed answer.
    return new Response(TRUCK_FALLBACK_ANALYSIS, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }
}
