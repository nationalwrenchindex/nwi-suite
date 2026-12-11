// AI labor estimates -> the hours a quote starts with. One rule, LD and HD.
//
// WHY THIS EXISTS (Nov 8, 2026)
//
// A DTC result said "Labor estimate: 2.5 - 4.0 hours mobile labor" and Add to Quote
// billed 2.5h - the parser took the first number in the string, so every range silently
// became its LOW end. Nobody decided that. At $135/h the top of that range is $540
// against the $337.50 that was quoted: $202 left on one job.
//
// The rule now:
//   - a range starts at its MIDPOINT, rounded to the nearest TENTH of an hour
//     (2.5-4.0 -> 3.3). Labor runs in tenths, not quarters (Brock, Dec 2026); it was
//     the quarter hour until then (2.5-4.0 -> 3.25), and a figure already saved on a
//     document keeps what it was saved at - readLaborEstimate never re-rounds it;
//   - the range it came from travels with the number and is shown beside it
//     ("estimated 2.5-4.0 hours");
//   - the tech can change it before it reaches the quote - they are at the vehicle;
//   - the line is marked ESTIMATED (labor_estimate on the stored line), so when the
//     work order closes with real hours the two can be compared.
//
// A single number is its own estimate (low = high). Text with no number at all returns
// null: the caller decides, and says so - this never invents an hour.

export interface LaborEstimate {
  /** Where the figure came from. Only the AI produces one today. */
  source:    'ai'
  /** The range as the AI gave it, in hours. low === high for a single figure. */
  low:       number
  high:      number
  /** What the line STARTED at: the midpoint to the tenth of an hour. The tech may change it. */
  suggested: number
  /** The model's own words, for the record. */
  text:      string
}

/**
 * Nearest tenth of an hour - labor runs in TENTHS (1.1, 1.2), not quarters (Brock,
 * Dec 2026). 2.25 -> 2.3, 3.24 -> 3.2. The epsilon keeps a half that binary floating
 * point stores a hair low (1.15 is 1.1499...) rounding up, as it reads. This replaced
 * toQuarterHour; nothing rounds labor to a quarter any more.
 */
export function toTenthHour(h: number): number {
  return Math.round((h + Number.EPSILON) * 10) / 10
}

/**
 * THE range rule (Brock, Nov 2026; tenths since Dec 2026): a range bills its midpoint,
 * rounded to the nearest tenth - 2.0-3.0 is 2.5, 1.5-3.0 is 2.3, 5.0-10.0 is 7.5. The
 * one place it is computed: the AI estimates below, the HD labor-card pick (QuoteForm,
 * LaborLineModal), HD QuickWrench's Suggested Repairs and Trailer ABS, and LD's library
 * pick all call this.
 */
export function rangeMidpoint(low: number, high: number): number {
  return toTenthHour((low + high) / 2)
}

/** The same rule under the name the QuickWrench pages use. */
export const tenthsMidpoint = rangeMidpoint

// "2.5 - 4.0", "2.5-4", "2.5 to 4.0", "2.5–4.0" (en dash), "2.5 — 4" (em dash).
const RANGE = /(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)/i
const SINGLE = /(\d+(?:\.\d+)?)/

/**
 * Parse an AI labor estimate. The FIRST range or number in the text is the estimate -
 * "2.5 - 4.0 hours mobile labor (1.5 book)" is 2.5-4.0, not 1.5.
 */
export function parseLaborEstimate(text: string | null | undefined): LaborEstimate | null {
  const t = String(text ?? '').trim()
  if (!t) return null

  const r = t.match(RANGE)
  const s = t.match(SINGLE)
  // A range wins only when it starts where the first number starts - otherwise the
  // first number is a single figure and a later range is something else.
  if (r && s && r.index === s.index) {
    const a = parseFloat(r[1]), b = parseFloat(r[2])
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > 0) {
      const low = Math.min(a, b), high = Math.max(a, b)
      return { source: 'ai', low, high, suggested: rangeMidpoint(low, high), text: t }
    }
  }
  if (s) {
    const n = parseFloat(s[1])
    if (Number.isFinite(n) && n > 0) return { source: 'ai', low: n, high: n, suggested: toTenthHour(n), text: t }
  }
  return null
}

/** "2.5-4.0" or "3.0" - one decimal, as the AI writes them. */
export function formatEstimateRange(e: Pick<LaborEstimate, 'low' | 'high'>): string {
  const f = (n: number) => n.toFixed(1)
  return e.low === e.high ? f(e.low) : `${f(e.low)}-${f(e.high)}`
}

/** "estimated 2.5-4.0 hours" - printed beside the hours wherever the tech sees them. */
export function estimateLabel(e: Pick<LaborEstimate, 'low' | 'high'>): string {
  return `estimated ${formatEstimateRange(e)} hours`
}

/** A stored value read back: an object with numeric low/high, or null. */
export function readLaborEstimate(v: unknown): LaborEstimate | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const low = Number(o.low), high = Number(o.high), suggested = Number(o.suggested)
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null
  return {
    source: 'ai', low, high,
    suggested: Number.isFinite(suggested) ? suggested : rangeMidpoint(low, high),
    text: typeof o.text === 'string' ? o.text : '',
  }
}

// ─── The labor a DIAGNOSIS states (HD QuickWrench) ──────────────────────────────
//
// The HD prompts end every answer with labelled labor lines:
//   reefer  "Book Time: 2.0 hours" / "Mobile Field Time: 2.5 to 2.75 hours"
//   truck   "Estimated Labor: 1.5-3.0 hours"
// and, on their own lines, "Diagnostic fee: 1.0 hour" and "Road call fee: ...". Only the
// labelled job lines are read, so a fee is never taken for the job's hours - the
// first-number rule above, run over a whole answer, would bill "1.0 hr diag" as the job.
//
// Each figure is the midpoint of its range in TENTHS (1.5-3.0 -> 2.3), carried as a
// LaborEstimate so the line is marked ESTIMATED and its range shown beside the hours.
// A label with no number, or no label at all, is null: the caller bills no invented
// hour (the hand-off used to send a fixed 1.0 book / 1.5 mobile whatever the AI said).

export interface DiagnosisLabor {
  /** Book (shop) time: Book Time, else Estimated Labor, else Mobile Field Time. */
  book:   LaborEstimate | null
  /** Field (mobile) time - what the line bills: Mobile Field Time, else Estimated Labor, else Book Time. */
  mobile: LaborEstimate | null
}

// A label at the start of a line, allowing a list bullet or stray emphasis around it.
// Spaces and tabs only around the label ([ \t], never \s), so a match never runs onto
// the next line.
const labelled = (label: string) => new RegExp(String.raw`^[ \t*\-•]*${label}[ \t*]*:[ \t*]*(.+)$`, 'im')
const BOOK_RE      = labelled(String.raw`book[ \t]*time`)
const MOBILE_RE    = labelled(String.raw`mobile[ \t]*(?:field[ \t]*)?time`)
const ESTIMATED_RE = labelled(String.raw`estimated[ \t]+labor(?:[ \t]+time)?`)

function labelledEstimate(text: string, re: RegExp): LaborEstimate | null {
  const m = text.match(re)
  if (!m) return null
  const e = parseLaborEstimate(m[1])
  return e ? { ...e, suggested: tenthsMidpoint(e.low, e.high) } : null
}

export function parseDiagnosisLabor(analysis: string | null | undefined): DiagnosisLabor {
  const t = String(analysis ?? '')
  const book = labelledEstimate(t, BOOK_RE)
  const mobile = labelledEstimate(t, MOBILE_RE)
  const estimated = labelledEstimate(t, ESTIMATED_RE)
  return {
    book:   book ?? estimated ?? mobile,
    mobile: mobile ?? estimated ?? book,
  }
}
