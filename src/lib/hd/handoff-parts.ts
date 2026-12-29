// ─── HD hand-off part lines: the answer's parts list, carried onto the document ─────────
//
// Dec 30, 2026. HD QuickWrench showed a full parts list and Create Quote / Work Order /
// Invoice sent LABOR ONLY: buildRepairLines pushed type 'labor' lines with part_number '',
// quantity 1, unit_cost 0. So the whole-job parts (complete-parts, Dec 29), their reasons
// and their quantities (torque-and-qty, Dec 30) reached LD documents and never an HD one.
//
// What this does, and what it does not:
//   * One part line per item under PARTS NEEDED in each answer the hand-off carries (the
//     diagnosis and every answered typed job on the tab).
//   * QUANTITY from parsePartQty (lib/quickwrench-parts) - the one parser; "Qty 6" is 6,
//     a set or kit is 1, nothing stated is 1, never 0.
//   * THE REASON stays with the part: the description is the item as the answer wrote it,
//     minus only the quantity. "Upper intake manifold gasket set - needed to reach the rear
//     bank" is the line that stops a tech deleting it as padding.
//   * COST AND PRICE ZERO. Nothing is guessed and inventory is not consulted here; the tech
//     prices the line (the document's part lookup is where stock and catalog come in).
//   * A PART NUMBER only when the answer plainly gives one: a labeled number ("P/N",
//     "part number", "OEM #") or a Thermo King / Carrier shaped number (lib/parts/
//     part-number parsePartNumber, the one reader; 37- comes off). A brand's cross-reference
//     ("Fleetguard FF5488") is not taken as the part's number. Unsure: no number, and the
//     text is still in the description.
//   * NO DUPLICATES (partLineKey): two lines are the same part when their canonical part
//     numbers match (parsePartNumber key - "37-11-9959" is "11-9959"); a line with no number
//     matches another with no number by the part's NAME (the text before the first " - ",
//     "(", ":"), letters and digits only. A part already on the document is not added again.
//   * NEVER OVER A TECH'S EDIT (mergePartLines): lines already on the document are returned
//     exactly as they are; only new parts are appended.
//
// Pure: no React, no database.

import { parseAnalysis } from '@/lib/hd/qw-analysis'
import { parsePartQty } from '@/lib/quickwrench-parts'
import { parsePartNumber } from '@/lib/parts/part-number'

export interface AnswerPart {
  description: string
  part_number: string
  quantity:    number
}

/** The cap per hand-off, well under the work order's line limit. */
export const MAX_HANDOFF_PARTS = 40

const SKIP = /^(none\.?|no parts?\b|n\/a\b|not applicable)/i
// "P/N 11-9959", "Part number: 30-60143-01", "OEM # 4954200". The number must hold a digit,
// so "verify part number with VIN" is never read as a number.
const LABELED = /\b(?:p\/?n|part\s*(?:#|no\.?|number)|oem\s*(?:#|no\.?|number|part\s*number)?)\s*[:#]?\s*((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,})/i
// TK (NN-NNNN, NNN-NNNN) and Carrier (NN-NNNNN-NN) shapes, optionally with the 37- prefix.
const TK_CARRIER = /(?<![\w-])((?:37-)?\d{1,3}-\d{3,5}(?:-\d{1,2})?)(?![\w-])/

function numberIn(text: string): string {
  const lab = text.match(LABELED)
  if (lab) return parsePartNumber(lab[1]).canonical
  const shaped = text.match(TK_CARRIER)
  if (shaped) {
    const p = parsePartNumber(shaped[1])
    if (p.maker) return p.canonical
  }
  return ''
}

/** The PARTS NEEDED items of one answer, as part lines (quantity parsed, cost unset). */
export function answerParts(answer: string | null | undefined): AnswerPart[] {
  if (!answer) return []
  const sec = parseAnalysis(String(answer)).find(s => s.key === 'PARTS NEEDED')
  if (!sec) return []
  const out: AnswerPart[] = []
  for (const raw of sec.content.split('\n')) {
    const item = raw.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '').trim()
    if (item.length < 3 || SKIP.test(item) || /:$/.test(item)) continue
    const { name, qty } = parsePartQty(item)
    const description = name.replace(/\s+/g, ' ').trim()
    if (!description) continue
    out.push({ description, part_number: numberIn(item), quantity: qty > 0 ? qty : 1 })
  }
  return out
}

/** The part's name: the text before its reason or detail. */
function partName(description: string): string {
  return description.split(/\s[—–-]\s|\s*\(|:/)[0]
}

/** Two lines with the same key are the same part. */
export function partLineKey(line: { part_number?: string | null; description?: string | null }): string {
  const pn = String(line.part_number ?? '').trim()
  if (pn) return `pn:${parsePartNumber(pn).key}`
  return `name:${partName(String(line.description ?? '')).toLowerCase().replace(/[^a-z0-9]+/g, '')}`
}

/** The parts of several answers, first mention kept, duplicates dropped, capped. */
export function handoffParts(answers: Array<string | null | undefined>): AnswerPart[] {
  const seen = new Set<string>()
  const out: AnswerPart[] = []
  for (const a of answers) {
    for (const p of answerParts(a)) {
      const k = partLineKey(p)
      if (k === 'name:' || seen.has(k)) continue
      seen.add(k)
      out.push(p)
      if (out.length >= MAX_HANDOFF_PARTS) return out
    }
  }
  return out
}

/**
 * Append the incoming part lines a document does not already have. Lines already there -
 * a tech's changed quantity or description included - come back exactly as they were.
 * `isPart` says which existing lines are parts (each document names its type differently).
 */
export function mergePartLines<T extends { part_number?: string | null; description?: string | null }>(
  existing: T[], incoming: T[], isPart: (line: T) => boolean,
): T[] {
  const have = new Set(existing.filter(isPart).map(partLineKey))
  const added: T[] = []
  for (const line of incoming) {
    const k = partLineKey(line)
    if (have.has(k)) continue
    have.add(k)
    added.push(line)
  }
  return [...existing, ...added]
}
