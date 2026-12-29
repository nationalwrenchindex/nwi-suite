// ─── The diagnostic library: every cached AI answer, reviewable (Dec 30, 2026) ─────────
//
// hd_cached_diagnostics began as a cost saving. Brock (Dec 29): "every code for vehicle or
// spn fmi should be cache for future reference so we dont keep pulling AI and are buidling
// a datbase". A cache repeats whatever the model said the first time, so caching more is
// only safe with a way to correct an entry. Migration 204 added that:
//
//   review_status   'unreviewed' | 'verified' | 'corrected' | 'rejected'
//   corrected_html  a human's replacement answer
//   base_key        the cache key WITHOUT the prompt version
//
// SERVING (pickServed), one rule for every route:
//   * A 'corrected' row serves corrected_html - for every shop, from then on.
//   * A 'verified' row serves result_html (corrected_html if one was also written).
//   * A 'rejected' row is never served. The request falls through to a fresh answer, and
//     that fresh answer is NOT written over the rejected row (blockWrite): the rejected
//     answer and its note stay as the record, and each later request is answered fresh
//     until a founder corrects, verifies or deletes the entry.
//   * An 'unreviewed' row serves result_html, as the cache always has.
//
// SURVIVING A PROMPT-VERSION BUMP. Every key carries the prompt version (`...@p2`,
// lib/ai-parts-rules), so new wording routes past answers written under old wording. That
// is right for an unreviewed answer - and wrong for a reviewed one, which is somebody's
// real knowledge. So every row is written with base_key (the unversioned key), and a lookup
// that misses on the versioned key, or finds only an unreviewed or rejected row there,
// looks for a 'verified' or 'corrected' row with the same base_key under ANY version and
// serves that instead. On the next bump:
//   * a reviewed entry keeps being served, and no new row is generated for its question;
//   * an unreviewed entry is routed past, exactly as before - the new version writes a new
//     row beside it and the old one stays in the table (it is never deleted).
// Rows written before 204 have no base_key. None of them were reviewed (204's self-check
// asserted it). When the review route marks one, it fills base_key from cache_key minus
// its version suffix (baseKeyOf), so a reviewed old row is found by the fallback too.
//
// EXPIRY (Parts Manager rows only, 066) applies to UNREVIEWED rows. A reviewed parts
// answer is not regenerated over a human's review.
//
// The serving rule is pure (pickServed) so scripts/verify-diagnostic-library.ts tests it
// without a database.

import type { SupabaseClient } from '@supabase/supabase-js'
import { versionedCacheKey } from '@/lib/ai-parts-rules'
import { createServiceClient } from '@/lib/supabase/service'

export const REVIEW_STATUSES = ['unreviewed', 'verified', 'corrected', 'rejected'] as const
export type ReviewStatus = typeof REVIEW_STATUSES[number]
export const REVIEWED: ReviewStatus[] = ['verified', 'corrected']

export interface LibraryRow {
  id:              string
  cache_key:       string
  base_key:        string | null
  result_html:     string | null
  corrected_html:  string | null
  review_status:   ReviewStatus | string | null
  reviewed_at:     string | null
  citations:       string[] | null
  expires_at:      string | null
}

export const LIBRARY_COLUMNS =
  'id, cache_key, base_key, result_html, corrected_html, review_status, reviewed_at, citations, expires_at'

/** The answer a row serves, or null if it serves nothing (rejected, or empty). */
export function servedHtml(row: Pick<LibraryRow, 'result_html' | 'corrected_html' | 'review_status'> | null | undefined): string | null {
  if (!row) return null
  if (row.review_status === 'rejected') return null
  const corrected = row.corrected_html?.trim() ? row.corrected_html : null
  const html = corrected ?? row.result_html
  return html && html.trim() ? html : null
}

const isReviewed = (r: LibraryRow | null | undefined) =>
  !!r && (r.review_status === 'verified' || r.review_status === 'corrected')

const expired = (r: LibraryRow, now: Date) =>
  !!r.expires_at && new Date(r.expires_at) <= now

export interface LibraryPick {
  /** The row whose answer is served, or null for a miss. */
  row:        LibraryRow | null
  /** What to serve: corrected_html when present, else result_html. Null for a miss. */
  html:       string | null
  /** True when the versioned key holds a rejected row: answer fresh, never overwrite it. */
  blockWrite: boolean
}

/**
 * The serving rule. `exact` is the row at the versioned key; `reviewed` is the newest
 * verified/corrected row with the same base_key under any version.
 */
export function pickServed(
  exact: LibraryRow | null,
  reviewed: LibraryRow | null,
  opts: { honorExpiry?: boolean; now?: Date } = {},
): LibraryPick {
  const now = opts.now ?? new Date()
  const blockWrite = exact?.review_status === 'rejected'
  // 1. A reviewed row at the exact key.
  if (isReviewed(exact) && servedHtml(exact)) return { row: exact, html: servedHtml(exact), blockWrite: false }
  // 2. A reviewed row for the same question under another version.
  if (isReviewed(reviewed) && servedHtml(reviewed)) return { row: reviewed, html: servedHtml(reviewed), blockWrite }
  // 3. An unreviewed row at the exact key, unless it has expired.
  if (exact && !blockWrite && servedHtml(exact) && !(opts.honorExpiry && expired(exact, now))) {
    return { row: exact, html: servedHtml(exact), blockWrite: false }
  }
  return { row: null, html: null, blockWrite }
}

/** The unversioned key of a stored cache_key: `ld-p0420-...@p2` -> `ld-p0420-...`. */
export function baseKeyOf(cacheKey: string): string {
  return cacheKey.replace(/@p\d+$/, '')
}

/** The two key columns every write carries. */
export function libraryKeys(baseKey: string): { cache_key: string; base_key: string } {
  return { cache_key: versionedCacheKey(baseKey), base_key: baseKey }
}

/** Short, stable hash for text too long to key on in full (FNV-1a, 32-bit, hex). */
export function textHash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

export const keySlug = (s: string | null | undefined) =>
  String(s ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * A free-text key segment: the slug, cut to `max`, plus a hash of the WHOLE slug when it
 * was cut - so two texts that share their first `max` characters never share a key.
 * Text that fits is keyed exactly as before (no hash), so existing keys do not move.
 */
export function textKeySegment(text: string, max: number): string {
  const s = keySlug(text)
  if (s.length <= max) return s
  return `${s.slice(0, max).replace(/-+$/, '')}-h${textHash(s)}`
}

/**
 * Look a question up in the library. Two reads, never an `or=` filter: keys carry spaces,
 * parentheses and commas that PostgREST's filter grammar would have to quote.
 */
export async function lookupLibrary(
  client: SupabaseClient,
  baseKey: string,
  opts: { suite?: 'ld'; source?: string; honorExpiry?: boolean } = {},
): Promise<LibraryPick> {
  const cacheKey = versionedCacheKey(baseKey)
  let exactQ = client.from('hd_cached_diagnostics').select(LIBRARY_COLUMNS).eq('cache_key', cacheKey)
  let revQ = client.from('hd_cached_diagnostics').select(LIBRARY_COLUMNS)
    .eq('base_key', baseKey).in('review_status', REVIEWED)
    .order('reviewed_at', { ascending: false, nullsFirst: false }).limit(1)
  if (opts.suite)  { exactQ = exactQ.eq('suite', opts.suite);   revQ = revQ.eq('suite', opts.suite) }
  if (opts.source) { exactQ = exactQ.eq('source', opts.source); revQ = revQ.eq('source', opts.source) }
  const [exactRes, revRes] = await Promise.all([exactQ.maybeSingle(), revQ])
  if (exactRes.error) console.error('[diagnostic-library] exact lookup failed', exactRes.error)
  if (revRes.error)   console.error('[diagnostic-library] reviewed lookup failed', revRes.error)
  const exact    = (exactRes.data ?? null) as LibraryRow | null
  const reviewed = ((revRes.data ?? [])[0] ?? null) as LibraryRow | null
  return pickServed(exact, reviewed, { honorExpiry: opts.honorExpiry })
}

/** Count a hit on the row actually served (atomic, service client). */
export async function countLibraryHit(row: LibraryRow, tag: string): Promise<void> {
  try {
    await createServiceClient().rpc('increment_hd_cache_hit', { p_cache_key: row.cache_key })
  } catch (e) {
    console.error(`[${tag}] cache hit increment failed`, e)
  }
}
