// ─── Reading an HD QuickWrench answer: its sections and its safety blocks ─────────
//
// Shared by the HD QuickWrench page (src/app/hd/quickwrench/page.tsx), which renders a
// fresh or cached answer, and the work order screen, which shows the safety blocks of
// the answers saved on it (migration 196, the shop-only safety banner). One reader, so
// the field sees on the work order exactly the warning the tech saw in QuickWrench.
//
// Moved here from the page (Dec 2026); the page's own section styling stays on the
// page. One change in the move: LABOR_LINE_RE also takes out the truck prompt's
// "Estimated Labor:" line, which the page's labor block already shows (it reads the
// hours through parseDiagnosisLabor) - before, the line was printed twice. Pure: no React, no database - safe on the server and the client.

// ── Sections ──────────────────────────────────────────────────────────────────────

/** The headers the HD prompts end every answer with, plus the formatter's SPECIAL TOOLS. */
export const ANALYSIS_SECTION_KEYS = [
  'ALARM MEANING', 'MOST LIKELY CAUSES', 'DIAGNOSTIC STEPS', 'COMMON FIX',
  'PARTS NEEDED', 'SPECIAL TOOLS REQUIRED', 'SAFETY WARNINGS', 'PM NOTE',
] as const

export type AnalysisSectionKey = typeof ANALYSIS_SECTION_KEYS[number]

/** An answer split at its section headers. Empty and "None." sections are dropped. */
export function parseAnalysis(text: string): Array<{ key: AnalysisSectionKey; content: string }> {
  const escapedKeys = ANALYSIS_SECTION_KEYS.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const headerRe = new RegExp(`(${escapedKeys.join('|')}):`, 'g')

  const positions: Array<{ key: AnalysisSectionKey; contentStart: number; headerStart: number }> = []
  let m
  while ((m = headerRe.exec(text)) !== null) {
    positions.push({ key: m[1] as AnalysisSectionKey, headerStart: m.index, contentStart: m.index + m[0].length })
  }

  return positions
    .map((pos, i) => ({
      key: pos.key,
      content: text.slice(pos.contentStart, positions[i + 1]?.headerStart ?? text.length).trim(),
    }))
    .filter(s => s.content && s.content.toLowerCase() !== 'none.' && s.content.toLowerCase() !== 'none')
}

// The labor lines the prompts append. They get their own block, so they are taken out
// of every section before it renders - never inside the safety warning. "Estimated
// Labor" is the truck prompt's line (lib/labor-estimate parses it into the hours).
const LABOR_LINE_RE = /^\s*(book time|mobile\s*(?:field\s*)?time|estimated\s+labor|at\s*\$|diagnostic fee|refrigeration recovery(?:\s*(?:and|&)\s*recharge)?|after hours)/i

export function stripLaborLines(content: string): string {
  return content
    .split('\n')
    .filter(l => !LABOR_LINE_RE.test(l))
    .join('\n')
    .trim()
}

// ── Safety ────────────────────────────────────────────────────────────────────────
// SAFETY-CRITICAL: hazard warnings must render at the TOP of every result - fresh OR
// cached - before anything else. We detect the hazard categories below from the
// diagnostic text; electrical hazards render NWI orange, all others bright red. A
// tech's life depends on seeing this before they touch anything.

const HAZARD_PATTERNS = {
  highVoltageAC:     /\bVAC\b|\b3[\s-]?phase\b|three[\s-]?phase|\b230\s?V\b|\b460\s?V\b|high voltage|\bAC power\b/i,
  refrigerant:       /refrigerant recovery|recover(?:ing|y)?\s+refrigerant|EPA\s?608|recovery required|open(?:ing)?\s+the\s+system|refrigerant line/i,
  highPressure:      /high pressure|discharge pressure|refrigerant pressure|pressurized/i,
  runningEngine:     /engine running|running engine|live engine|rotating component|engine is running|with the engine running/i,
  generalElectrical: /shore power|contactor|energized|\b3[\s-]?phase\b|high voltage/i,
}

// Returns whether ANY hazard is present, and whether it is an electrical hazard
// (which controls the alert color: orange for electrical, red otherwise).
export function detectHazards(text: string): { any: boolean; electrical: boolean } {
  const electrical = HAZARD_PATTERNS.highVoltageAC.test(text) || HAZARD_PATTERNS.generalElectrical.test(text)
  const any =
    electrical ||
    HAZARD_PATTERNS.refrigerant.test(text) ||
    HAZARD_PATTERNS.highPressure.test(text) ||
    HAZARD_PATTERNS.runningEngine.test(text)
  return { any, electrical }
}

export const GENERIC_SAFETY = 'THIS REPAIR INVOLVES HAZARDOUS CONDITIONS. Review all safety precautions before beginning work.'

// Procedure-aware electrical classification of a SAFETY WARNINGS section. The
// danger this fixes: a live electrical diagnostic (motor/voltage/contactor
// checks) needs the unit RUNNING, so a blanket "turn it off" warning is
// contradictory. Live testing -> ORANGE; unit-off repair -> RED; a result that
// contains BOTH phases renders the live (orange) block first and the repair
// (red) block second - never a single generic shutdown warning.
export interface SafetyBlock { text: string; label: string; color: string }

export const ORANGE_HAZARD = '#FF6600'
export const RED_HAZARD    = '#CC0000'
export const LIVE_LABEL    = '⚠ LIVE ELECTRICAL HAZARD — READ FIRST'
export const OFF_LABEL     = '⚠ ELECTRICAL HAZARD — UNIT MUST BE OFF'
export const GENERIC_ELEC_LABEL = '⚠ ELECTRICAL HAZARD — READ FIRST'
export const GENERIC_LABEL      = '⚠ SAFETY WARNING — READ FIRST'

// "unit to be running" / "live electrical" / "insulated test leads" -> live
const SAFETY_LIVE_RE = /unit to be running|live electrical|insulated test leads/i
// "turn off" / "OFF switch" / "lockout" -> unit must be off
const SAFETY_OFF_RE  = /turn off|off switch|lockout/i

export function classifySafety(content: string): SafetyBlock[] {
  // Type C - explicit two-phase content: split on the REPAIR PHASE label so the
  // live (diagnostic) phase renders ORANGE first and the repair phase renders
  // RED second. Splitting on the labels keeps the two from contradicting.
  const repairIdx = content.search(/⚠?\s*REPAIR PHASE/i)
  if (/DIAGNOSTIC PHASE/i.test(content) && repairIdx >= 0) {
    const livePart = content.slice(0, repairIdx).trim()
    const offPart  = content.slice(repairIdx).trim()
    const blocks: SafetyBlock[] = []
    if (livePart) blocks.push({ text: livePart, label: LIVE_LABEL, color: ORANGE_HAZARD })
    if (offPart)  blocks.push({ text: offPart,  label: OFF_LABEL,  color: RED_HAZARD })
    if (blocks.length) return blocks
  }

  const isLive = SAFETY_LIVE_RE.test(content)
  const isOff  = SAFETY_OFF_RE.test(content)

  // Both live and shutdown cues but no explicit phase labels (e.g. the labels
  // were dropped during reformatting). Split at the first shutdown cue so the
  // live (orange) and repair (red) blocks NEVER share the same text.
  if (isLive && isOff) {
    const cueIdx    = content.search(SAFETY_OFF_RE)
    const lineStart = cueIdx > 0 ? content.lastIndexOf('\n', cueIdx) : -1
    const splitIdx  = lineStart >= 0 ? lineStart + 1 : cueIdx
    if (splitIdx > 0) {
      const livePart = content.slice(0, splitIdx).trim()
      const offPart  = content.slice(splitIdx).trim()
      const blocks: SafetyBlock[] = []
      if (livePart)                        blocks.push({ text: livePart, label: LIVE_LABEL, color: ORANGE_HAZARD })
      if (offPart && offPart !== livePart) blocks.push({ text: offPart,  label: OFF_LABEL,  color: RED_HAZARD })
      if (blocks.length) return blocks
    }
    // No clean split point - one combined block, never the same text twice.
    return [{ text: content, label: LIVE_LABEL, color: ORANGE_HAZARD }]
  }
  if (isLive) return [{ text: content, label: LIVE_LABEL, color: ORANGE_HAZARD }]
  if (isOff)  return [{ text: content, label: OFF_LABEL,  color: RED_HAZARD }]

  // Non-electrical hazard (refrigerant / pressure / running engine) or generic.
  return [{ text: content, label: GENERIC_LABEL, color: RED_HAZARD }]
}

/**
 * The safety blocks an answer renders at its top: its SAFETY WARNINGS section,
 * classified (labor lines removed); else, when hazard words appear anywhere, one
 * generic warning; else none. The QuickWrench page and the work order banner both
 * call this, so the two can never show different warnings for the same answer.
 */
export function safetyBlocksFor(analysis: string): SafetyBlock[] {
  const section = parseAnalysis(analysis).find(s => s.key === 'SAFETY WARNINGS')
  const content = section ? stripLaborLines(section.content) : ''
  if (content) return classifySafety(content)
  const hazards = detectHazards(analysis)
  return hazards.any
    ? [{
        text:  GENERIC_SAFETY,
        label: hazards.electrical ? GENERIC_ELEC_LABEL : GENERIC_LABEL,
        color: hazards.electrical ? ORANGE_HAZARD : RED_HAZARD,
      }]
    : []
}

// ── The work order's banner ──────────────────────────────────────────────────────

export interface SourcedSafetyBlock extends SafetyBlock {
  /** Where it came from: "Job 2 - Replace compressor" or "Work order". */
  sources: string[]
}

/**
 * Every saved result's safety blocks, in save order; the same warning from two results
 * is shown once, naming both. Takes only what it reads, so no snapshot type is needed.
 */
export function safetyBannerBlocks(
  snapshots: Array<{ analysis: string; job_number: number | null }>,
  jobLabels: Record<number, string>,
): SourcedSafetyBlock[] {
  const out: SourcedSafetyBlock[] = []
  for (const snap of snapshots) {
    const source = snap.job_number != null ? (jobLabels[snap.job_number] ?? `Job ${snap.job_number}`) : 'Work order'
    for (const b of safetyBlocksFor(snap.analysis)) {
      const same = out.find(o => o.label === b.label && o.text === b.text)
      if (same) { if (!same.sources.includes(source)) same.sources.push(source) }
      else out.push({ ...b, sources: [source] })
    }
  }
  return out
}
