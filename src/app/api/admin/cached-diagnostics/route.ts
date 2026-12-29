import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { revalidatePath } from 'next/cache'
import { REVIEW_STATUSES, baseKeyOf, type ReviewStatus } from '@/lib/diagnostic-library'

// Founder-only admin endpoint for reviewing/correcting the diagnostic library
// (hd_cached_diagnostics, every suite). This app has no admin role: the id check below is
// the whole gate, the same as api/admin/work-orders-flag. All writes use the service-role
// client; there is no user write policy on the table and none is added.
// Actions:
//   review   set review_status (migration 204), and for 'corrected' write corrected_html;
//            stamps reviewed_by / reviewed_at, keeps review_note. result_html - what the
//            model said - is never overwritten, so a correction can be compared and undone.
//   update   the older "Save correction": now a review to 'corrected' (it used to overwrite
//            result_html, which lost the model's original).
//   delete   drop a bad entry so the next lookup regenerates fresh.
//   promote  insert a reviewed entry into the verified hd_alarm_codes table, then remove
//            the cached row.
const FOUNDER_ID = '4a8c046f-7db3-42bb-8422-fd47efb7678c'

/**
 * An LD row's answer is a JSON object the screen parses (api/quickwrench/dtc, diagnose); a
 * correction that is not one would fail to parse and silently fall back to a fresh answer.
 */
function ldCorrectionError(html: string): string | null {
  try {
    const o = JSON.parse(html) as unknown
    if (!o || typeof o !== 'object' || Array.isArray(o)) return 'An LD correction must be a JSON object'
    if (typeof (o as { name?: unknown }).name !== 'string' || !(o as { name: string }).name.trim()) {
      return 'An LD correction needs a "name"'
    }
    return null
  } catch {
    return 'An LD correction must be valid JSON (the same shape as the original)'
  }
}

const SEVERITIES = ['immediate', 'check', 'maintenance', 'info']

const asStr = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null

const asNum = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() && !Number.isNaN(Number(v))) return Number(v)
  return null
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || user.id !== FOUNDER_ID) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  const action = body.action
  const id     = asStr(body.id)
  const svc    = createServiceClient()

  // ── REVIEW (and the older UPDATE, which is a review to 'corrected') ────────
  if (action === 'review' || action === 'update') {
    if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
    const status = (action === 'update' ? 'corrected' : body.status) as ReviewStatus
    if (!REVIEW_STATUSES.includes(status)) {
      return NextResponse.json({ error: `status must be one of ${REVIEW_STATUSES.join(', ')}` }, { status: 400 })
    }
    const correctedRaw = action === 'update' ? body.result_html : body.corrected_html
    const corrected = typeof correctedRaw === 'string' && correctedRaw.trim() ? correctedRaw : null
    if (status === 'corrected' && !corrected) {
      return NextResponse.json({ error: 'A correction needs the corrected answer' }, { status: 400 })
    }
    const note = typeof body.review_note === 'string' ? body.review_note.trim() || null : undefined

    const { data: row, error: readErr } = await svc
      .from('hd_cached_diagnostics')
      .select('id, cache_key, base_key, suite')
      .eq('id', id)
      .maybeSingle()
    if (readErr) {
      console.error('[admin/cached-diagnostics] review read', readErr)
      return NextResponse.json({ error: 'Database error' }, { status: 500 })
    }
    if (!row) return NextResponse.json({ error: 'Entry not found' }, { status: 404 })
    if (corrected && row.suite === 'ld') {
      const err = ldCorrectionError(corrected)
      if (err) return NextResponse.json({ error: err }, { status: 400 })
    }

    const now = new Date().toISOString()
    const patch: Record<string, unknown> = {
      review_status: status,
      reviewed_at:   now,
      reviewed_by:   user.id,
      // A decision on the entry takes it out of the older hazard queue (065); putting it
      // back to unreviewed leaves that flag as it was.
      ...(status !== 'unreviewed' ? { needs_review: false } : {}),
      // A row written before 204 has no base_key; fill it from its own key so a reviewed
      // entry survives the next prompt-version bump (lib/diagnostic-library).
      ...(row.base_key ? {} : { base_key: baseKeyOf(String(row.cache_key)) }),
    }
    if (corrected) patch.corrected_html = corrected
    if (note !== undefined) patch.review_note = note

    const { data: saved, error } = await svc
      .from('hd_cached_diagnostics')
      .update(patch)
      .eq('id', id)
      .select('id, review_status, corrected_html, review_note, reviewed_at, reviewed_by, base_key, needs_review')
      .single()
    if (error) {
      console.error('[admin/cached-diagnostics] review', error)
      return NextResponse.json({ error: 'Database error' }, { status: 500 })
    }
    revalidatePath('/admin')
    // The screen shows what was saved, read back - never what it asked for.
    return NextResponse.json({ ok: true, entry: saved })
  }

  // ── DELETE: drop a bad entry so the next lookup regenerates fresh ──────────
  if (action === 'delete') {
    if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
    const { error } = await svc.from('hd_cached_diagnostics').delete().eq('id', id)
    if (error) {
      console.error('[admin/cached-diagnostics] delete', error)
      return NextResponse.json({ error: 'Database error' }, { status: 500 })
    }
    revalidatePath('/admin')
    return NextResponse.json({ ok: true })
  }

  // ── PROMOTE: insert reviewed fields into verified hd_alarm_codes ───────────
  // Never silently copies AI text — the founder reviews/edits the fields client
  // side first; this only validates and persists what was submitted.
  if (action === 'promote') {
    if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
    const f = (typeof body.fields === 'object' && body.fields !== null ? body.fields : {}) as Record<string, unknown>

    const manufacturer = asStr(f.manufacturer)
    const unit_family  = asStr(f.unit_family)
    const meaning      = asStr(f.meaning)

    // hd_alarm_codes is reefer-only: manufacturer CHECK is ('TK','Carrier'),
    // unit_family and meaning are NOT NULL.
    if (manufacturer !== 'TK' && manufacturer !== 'Carrier') {
      return NextResponse.json({ error: 'manufacturer must be TK or Carrier' }, { status: 400 })
    }
    if (!unit_family) return NextResponse.json({ error: 'unit_family required' }, { status: 400 })
    if (!meaning)     return NextResponse.json({ error: 'meaning required' }, { status: 400 })

    const sevRaw   = asStr(f.severity) ?? 'check'
    const severity = SEVERITIES.includes(sevRaw) ? sevRaw : 'check'

    const insertRow = {
      manufacturer,
      unit_family,
      alarm_code:       asStr(f.alarm_code),
      display_text:     asStr(f.display_text),
      meaning,
      severity,
      common_causes:    asStr(f.common_causes),
      diagnostic_steps: asStr(f.diagnostic_steps),
      field_notes:      asStr(f.field_notes),
      common_fix:       asStr(f.common_fix),
      parts_needed:     asStr(f.parts_needed),
      safety_warning:   asStr(f.safety_warning),
      book_time:        asNum(f.book_time),
      mobile_time:      asNum(f.mobile_time),
      verified:         true,
    }

    const { data: inserted, error: insErr } = await svc
      .from('hd_alarm_codes')
      .insert(insertRow)
      .select('id')
      .single()
    if (insErr) {
      console.error('[admin/cached-diagnostics] promote insert', insErr)
      return NextResponse.json({ error: 'Verified insert failed' }, { status: 500 })
    }

    // After a successful promote, remove the cached row so it's no longer served
    // as AI-assisted (the verified entry is now authoritative).
    const { error: delErr } = await svc.from('hd_cached_diagnostics').delete().eq('id', id)
    if (delErr) console.error('[admin/cached-diagnostics] promote cleanup', delErr)

    revalidatePath('/admin')
    return NextResponse.json({ ok: true, verified_id: inserted.id })
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
}
