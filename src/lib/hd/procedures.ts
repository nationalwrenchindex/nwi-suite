// Procedures on HD documents (migration 197): a comment under each repair line, and a
// free-text "work performed" write-up per job (per quote, which has no jobs).
//
// WHERE THEY LIVE
//   hd_quotes.line_items[].detail            the line's comment (quote lines are JSON)
//   hd_quotes.work_performed                 the quote's write-up
//   hd_work_order_line_items.detail          the line's comment
//   hd_work_order_jobs.work_performed        each job's write-up
//   hd_invoices.line_items[].detail          carried copy, per line
//   hd_invoices.job_work_performed           carried copy, per job: ProcedureBlock[]
//   hd_invoices.print_procedures             default FALSE: whether the customer sees them
//
// THE CUSTOMER SEES THEM ONLY ON AN INVOICE WITH print_procedures ON. With it off they are
// not merely hidden: customerInvoiceProcedures removes them from the row before it leaves
// the server, so the pay page's payload and the PDF hold none of it. The quote approval
// page never carries them (customer-copy.ts is an allowlist that does not name them).
//
// THE QUICKWRENCH PULL takes the COMMON FIX section only - never the alarm meaning, the
// causes, the diagnostic steps or the safety warnings, and never the labor lines - the
// same rule as the quote's "Pull from QuickWrench" (Brock, Dec 2026).
//
// Pure: no React, no database.

import { parseAnalysis, stripLaborLines } from '@/lib/hd/qw-analysis'
import { isMissing197Column, MIGRATION_197_COLUMNS } from '@/lib/hd/work-order-jobs'

/** Longest comment or write-up kept. A procedure, not a manual. */
export const PROCEDURE_MAX = 4000

/** A trimmed comment, or null for nothing. Over-long text is cut, never refused. */
export function cleanProcedure(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.replace(/\r\n/g, '\n').trim()
  return t ? t.slice(0, PROCEDURE_MAX) : null
}

/** The COMMON FIX of a QuickWrench answer, labor lines out. null when it has none. */
export function commonFixOf(analysis: unknown): string | null {
  if (typeof analysis !== 'string' || !analysis.trim()) return null
  const fix = stripLaborLines(parseAnalysis(analysis).find(s => s.key === 'COMMON FIX')?.content ?? '')
  return fix ? fix : null
}

/**
 * Add the fix to a comment. Already there: unchanged. Empty comment: the fix. Otherwise
 * the fix goes on a new line under what the tech typed - their words are never replaced.
 */
export function withFix(comment: string, fix: string): string {
  const c = comment.trim()
  if (!fix.trim() || c.includes(fix.trim())) return comment
  return c ? `${c}\n${fix.trim()}` : fix.trim()
}

/** Take the fix back out, when it is still there word for word. Edited: left alone. */
export function withoutFix(comment: string, fix: string): string {
  const f = fix.trim()
  if (!f || !comment.includes(f)) return comment
  return comment.replace(f, '').replace(/\n{3,}/g, '\n\n').trim()
}

/** One job's write-up as an invoice carries it. job is null for a quote (no jobs). */
export interface ProcedureBlock {
  job: number | null
  label: string | null
  text: string
}

/** hd_invoices.job_work_performed read safely: blocks with text only. */
export function parseProcedureBlocks(v: unknown): ProcedureBlock[] {
  if (!Array.isArray(v)) return []
  const out: ProcedureBlock[] = []
  for (const r of v) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const text = cleanProcedure(o.text)
    if (!text) continue
    const n = Number(o.job)
    out.push({
      job: o.job != null && Number.isInteger(n) && n > 0 ? n : null,
      label: typeof o.label === 'string' && o.label.trim() ? o.label.trim() : null,
      text,
    })
  }
  return out
}

/** The write-ups of a work order's jobs, in job order, as the invoice stores them. */
export function blocksFromJobs(jobs: Array<{ job_number: number; description?: string | null; work_performed?: unknown }>): ProcedureBlock[] {
  return [...jobs]
    .sort((a, b) => a.job_number - b.job_number)
    .flatMap((j): ProcedureBlock[] => {
      const text = cleanProcedure(j.work_performed)
      if (!text) return []
      const d = (j.description ?? '').trim()
      return [{ job: j.job_number, label: d ? `Job ${j.job_number} - ${d}` : `Job ${j.job_number}`, text }]
    })
}

/** A quote's write-up as the invoice stores it: one block with no job. */
export function blocksFromQuote(workPerformed: unknown): ProcedureBlock[] {
  const text = cleanProcedure(workPerformed)
  return text ? [{ job: null, label: null, text }] : []
}

/** Null when no block has text, so an invoice without procedures stores none. */
export function blocksOrNull(blocks: ProcedureBlock[]): ProcedureBlock[] | null {
  return blocks.length ? blocks : null
}

/** True when the row carries any procedure at all (a line comment or a write-up). */
export function hasProcedures(row: Record<string, unknown>): boolean {
  const lines = Array.isArray(row.line_items) ? row.line_items : []
  return lines.some(l => !!l && typeof l === 'object' && cleanProcedure((l as Record<string, unknown>).detail) != null)
    || parseProcedureBlocks(row.job_work_performed).length > 0
}

/**
 * An HD invoice row as it may reach its CUSTOMER (the pay page payload, the PDF).
 *
 * print_procedures is not exactly true: every line's `detail` key and the row's
 * `job_work_performed` are REMOVED - absent, not blanked - so nothing in the payload
 * holds them. True: both stay, cleaned. Every other key passes through unchanged.
 */
export function customerInvoiceProcedures<T extends Record<string, unknown>>(row: T): T {
  const show = row.print_procedures === true
  const out: Record<string, unknown> = { ...row }
  const lines = Array.isArray(row.line_items) ? row.line_items : null
  if (lines) {
    out.line_items = lines.map(l => {
      if (!l || typeof l !== 'object') return l
      const copy = { ...(l as Record<string, unknown>) }
      const d = cleanProcedure(copy.detail)
      delete copy.detail
      if (show && d) copy.detail = d
      return copy
    })
  }
  delete out.job_work_performed
  if (show) {
    const blocks = parseProcedureBlocks(row.job_work_performed)
    if (blocks.length) out.job_work_performed = blocks
  }
  return out as T
}

/** The browser's last QuickWrench answer ('hd_last_quickwrench_result'), if under 24 hours old. */
export const RECENT_QW_MS = 24 * 60 * 60 * 1000

/**
 * The COMMON FIX of the last QuickWrench answer stored in this browser, with a short
 * "where from" for the box. null when there is none, it is a day old, or it has no fix.
 * The caller reads localStorage and passes the raw string, so this stays pure.
 */
export function recentQwFix(raw: string | null | undefined, now = Date.now()): { fix: string; source: string } | null {
  if (!raw) return null
  try {
    const s = JSON.parse(raw) as { analysis?: unknown; timestamp?: unknown; model?: unknown }
    const at = new Date(String(s.timestamp ?? '')).getTime()
    if (!Number.isFinite(at) || now - at >= RECENT_QW_MS) return null
    const fix = commonFixOf(s.analysis)
    if (!fix) return null
    const time = new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    return { fix, source: `last QuickWrench result, ${time}` }
  } catch {
    return null
  }
}

/**
 * A write that failed because migration 197 is not applied. The 197 keys come off the
 * row when they carry nothing (blank, null, false, an empty list) and the caller retries;
 * a key that DOES carry something refuses the save, so a typed procedure is never
 * silently lost. null when the error is not a missing 197 column.
 */
export function withoutMissing197(
  row: Record<string, unknown>, error: unknown,
): { row: Record<string, unknown> } | { error: string } | null {
  if (!isMissing197Column(error)) return null
  const out = { ...row }
  for (const k of MIGRATION_197_COLUMNS) {
    if (!(k in out)) continue
    const v = out[k]
    const empty = v == null || v === false || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && v.length === 0)
    if (!empty) return { error: 'Procedures (line comments, work performed, print procedures) need migration 197, which is not applied yet. Nothing was saved.' }
    delete out[k]
  }
  return { row: out }
}

/**
 * The fix a line's box pulls from a document's saved QuickWrench results: the newest
 * snapshot with a COMMON FIX, preferring the given job's own. null when none has one.
 */
export function savedQwFix(
  snapshots: Array<{ analysis: string; captured_at: string; job_number: number | null; tool: string }>,
  job: number | null = null,
): { fix: string; source: string } | null {
  const newest = [...snapshots].sort((a, b) => b.captured_at.localeCompare(a.captured_at))
  const pick = (list: typeof newest) => {
    for (const s of list) {
      const fix = commonFixOf(s.analysis)
      if (fix) {
        const day = s.captured_at.slice(0, 10)
        return { fix, source: `saved ${s.tool} QuickWrench result${s.job_number ? `, job ${s.job_number}` : ''}, ${day}` }
      }
    }
    return null
  }
  return (job != null ? pick(newest.filter(s => s.job_number === job)) : null) ?? pick(newest)
}
