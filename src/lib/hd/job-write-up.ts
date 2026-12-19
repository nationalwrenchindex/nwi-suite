// ─── One write-up per job on the HD work order (Dec 19, 2026) ────────────────────
//
// The work order card had a comment box, with its own QuickWrench tick box, under EVERY
// line, and a WORK PERFORMED box under each job. A tech with five lines on a job saw six
// text boxes and five copies of the same "Add QuickWrench common fix", and the invoice
// prints the job's write-up, not the line comments. The per-line rows are gone from the
// card; the job's WORK PERFORMED box carries the one QuickWrench control.
//
// NOTHING IS DELETED. line_items.detail is stored, loaded and saved exactly as before -
// the card just no longer shows a box for it. A job whose write-up is empty and whose
// lines carry detail opens with the write-up PRE-FILLED from that detail (the tech then
// saves it, or not), so the text a tech typed under a line is never hidden from them.
//
// Display order: labor before parts, inside each job. Display only - the stored
// sort_order is untouched until the tech moves a row, and a row moves only among the
// rows of its own type, so what they see is what they reorder.

export interface WriteUpLine {
  job_number: number
  type: string
  detail?: string | null
}

export interface WriteUpJob {
  job_number: number
  work_performed?: string | null
}

/** A job's lines, labor first then parts, each group in its stored order. */
export function laborFirst<L extends { type: string }>(lines: L[]): L[] {
  return [...lines.filter(l => l.type === 'labor'), ...lines.filter(l => l.type !== 'labor')]
}

/** The write-up a job opens with when its own is empty: its lines' detail, labor first,
 *  each distinct text once (the same QuickWrench fix ticked on three lines is one fix). */
export function writeUpFromLines(lines: WriteUpLine[], jobNumber: number): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const l of laborFirst(lines.filter(x => x.job_number === jobNumber))) {
    const t = String(l.detail ?? '').trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out.join('\n\n')
}

/** Jobs with an empty write-up pre-filled from their lines. Never touches a job that has
 *  one, and never a line. `filled` lists the job numbers it pre-filled. */
export function prefillWriteUps<J extends WriteUpJob>(jobs: J[], lines: WriteUpLine[]): { jobs: J[]; filled: number[] } {
  const filled: number[] = []
  const next = jobs.map(j => {
    if (String(j.work_performed ?? '').trim()) return j
    const text = writeUpFromLines(lines, j.job_number)
    if (!text) return j
    filled.push(j.job_number)
    return { ...j, work_performed: text }
  })
  return { jobs: next, filled }
}

/** Where a row moves: the nearest row of the same job AND the same type in that direction,
 *  so a move matches the labor-first display. -1 when there is none. */
export function moveTarget(lines: Array<{ key: string; job_number: number; type: string }>, key: string, delta: number): number {
  const from = lines.findIndex(l => l.key === key)
  if (from < 0) return -1
  const same = (i: number) => lines[i].job_number === lines[from].job_number && (lines[i].type === 'labor') === (lines[from].type === 'labor')
  for (let to = from + delta; to >= 0 && to < lines.length; to += delta) if (same(to)) return to
  return -1
}
