// Tap drill, clearance and thread-repair reference. STATIC - no model call, no API, no
// network. Shown by ThreadReferencePanel on the QuickWrench "Taps & Drills" tab.
//
// HOW THESE ROWS ARE CHECKED (scripts/verify-thread-reference.ts, run it after any edit):
//   inch, 75% thread   tap drill ~ major diameter - 1/TPI
//   metric             tap drill ~ major diameter - pitch
//   A row more than 0.005" (0.15 mm) from that is either wrong or a deliberate standard
//   exception, and the verifier prints it with both numbers. A wrong tap drill ruins a
//   part, so the listed size is never "fixed" to the formula without saying so: the
//   flagged rows below are the drills every standard chart prints, and they are listed
//   in KNOWN_EXCEPTIONS with the reason.
//   NPT is TAPERED and does not follow the formula: its drills are the brief's fixed list.
//
// Drill decimals come from DRILL_INCHES: fractional sizes are computed, number and letter
// sizes are the standard American drill gauge (checked to be in strict size order).
//
// NO TORQUE. Deliberately left off: "there are no generics when it comes to torquing a
// wheel lug nut, just right and wrong" (Brock). Critical fasteners use the
// manufacturer's specification, and a generic chart on the same page invites the wrong one.

/** Number and letter drill sizes used below, in inches. */
export const GAUGE_DRILLS: Record<string, number> = {
  '#36': 0.1065, '#33': 0.1130, '#29': 0.1360, '#27': 0.1440, '#25': 0.1495, '#21': 0.1590,
  '#18': 0.1695, '#16': 0.1770, '#14': 0.1820, '#9': 0.1960, '#7': 0.2010, '#3': 0.2130,
  '#2': 0.2210, '#1': 0.2280,
  'F': 0.2570, 'H': 0.2660, 'I': 0.2720, 'P': 0.3230, 'Q': 0.3320, 'U': 0.3680,
  'W': 0.3860, 'X': 0.3970,
}

/** A drill's diameter in inches: a fraction ("27/64", "1-5/32") or a gauge size. */
export function drillInches(drill: string): number {
  if (drill in GAUGE_DRILLS) return GAUGE_DRILLS[drill]
  const m = /^(?:(\d+)-)?(\d+)\/(\d+)$/.exec(drill)
  if (!m) throw new Error(`unknown drill ${drill}`)
  return Number(m[1] ?? 0) + Number(m[2]) / Number(m[3])
}

export interface InchThread {
  size: string          // "1/4-20"
  series: 'UNC' | 'UNF'
  major: number         // inches
  tpi: number
  tapDrill: string      // 75% thread
  closeFit: string
  freeFit: string
}

const NUM_MAJOR: Record<string, number> = { '#6': 0.138, '#8': 0.164, '#10': 0.190, '#12': 0.216 }
const majorOf = (nominal: string) => NUM_MAJOR[nominal] ?? drillInches(nominal)

const inch = (nominal: string, tpi: number, series: 'UNC' | 'UNF', tapDrill: string, closeFit: string, freeFit: string): InchThread =>
  ({ size: `${nominal}-${tpi}`, series, major: majorOf(nominal), tpi, tapDrill, closeFit, freeFit })

export const INCH_THREADS: InchThread[] = [
  inch('#6', 32, 'UNC', '#36', '#27', '#25'),
  inch('#6', 40, 'UNF', '#33', '#27', '#25'),
  inch('#8', 32, 'UNC', '#29', '#18', '#16'),
  inch('#8', 36, 'UNF', '#29', '#18', '#16'),
  inch('#10', 24, 'UNC', '#25', '#9', '#7'),
  inch('#10', 32, 'UNF', '#21', '#9', '#7'),
  inch('#12', 24, 'UNC', '#16', '#2', '#1'),
  inch('#12', 28, 'UNF', '#14', '#2', '#1'),
  inch('1/4', 20, 'UNC', '#7', 'F', 'H'),
  inch('1/4', 28, 'UNF', '#3', 'F', 'H'),
  inch('5/16', 18, 'UNC', 'F', 'P', 'Q'),
  inch('5/16', 24, 'UNF', 'I', 'P', 'Q'),
  inch('3/8', 16, 'UNC', '5/16', 'W', 'X'),
  inch('3/8', 24, 'UNF', 'Q', 'W', 'X'),
  inch('7/16', 14, 'UNC', 'U', '29/64', '15/32'),
  inch('7/16', 20, 'UNF', '25/64', '29/64', '15/32'),
  inch('1/2', 13, 'UNC', '27/64', '33/64', '17/32'),
  inch('1/2', 20, 'UNF', '29/64', '33/64', '17/32'),
  inch('9/16', 12, 'UNC', '31/64', '37/64', '39/64'),
  inch('9/16', 18, 'UNF', '33/64', '37/64', '39/64'),
  inch('5/8', 11, 'UNC', '17/32', '41/64', '43/64'),
  inch('5/8', 18, 'UNF', '37/64', '41/64', '43/64'),
  inch('3/4', 10, 'UNC', '21/32', '49/64', '51/64'),
  inch('3/4', 16, 'UNF', '11/16', '49/64', '51/64'),
]

export interface MetricThread {
  size: string          // "M8x1.25"
  series: 'Coarse' | 'Fine'
  major: number         // mm
  pitch: number         // mm
  tapDrill: number      // mm
  closeFit: number      // mm, ISO 273 fine
  freeFit: number       // mm, ISO 273 medium
}

const metric = (major: number, pitch: number, series: 'Coarse' | 'Fine', tapDrill: number, closeFit: number, freeFit: number): MetricThread =>
  ({ size: `M${major}x${pitch}`, series, major, pitch, tapDrill, closeFit, freeFit })

export const METRIC_THREADS: MetricThread[] = [
  metric(3, 0.5, 'Coarse', 2.5, 3.2, 3.4),
  metric(4, 0.7, 'Coarse', 3.3, 4.3, 4.5),
  metric(5, 0.8, 'Coarse', 4.2, 5.3, 5.5),
  metric(6, 1.0, 'Coarse', 5.0, 6.4, 6.6),
  metric(6, 0.75, 'Fine', 5.25, 6.4, 6.6),
  metric(8, 1.25, 'Coarse', 6.8, 8.4, 9.0),
  metric(8, 1.0, 'Fine', 7.0, 8.4, 9.0),
  metric(10, 1.5, 'Coarse', 8.5, 10.5, 11.0),
  metric(10, 1.25, 'Fine', 8.8, 10.5, 11.0),
  metric(10, 1.0, 'Fine', 9.0, 10.5, 11.0),
  metric(12, 1.75, 'Coarse', 10.2, 13.0, 13.5),
  metric(12, 1.5, 'Fine', 10.5, 13.0, 13.5),
  metric(12, 1.25, 'Fine', 10.8, 13.0, 13.5),
  metric(14, 2.0, 'Coarse', 12.0, 15.0, 15.5),
  metric(14, 1.5, 'Fine', 12.5, 15.0, 15.5),
  metric(16, 2.0, 'Coarse', 14.0, 17.0, 17.5),
  metric(16, 1.5, 'Fine', 14.5, 17.0, 17.5),
]

/** Tapered pipe thread. NOT the formula - these are fixed (brief, Dec 28). */
export const NPT_THREADS: Array<{ size: string; tapDrill: string; decimal: number }> = [
  { size: '1/8-27 NPT',  tapDrill: '11/32',  decimal: 0.3438 },
  { size: '1/4-18 NPT',  tapDrill: '7/16',   decimal: 0.4375 },
  { size: '3/8-18 NPT',  tapDrill: '37/64',  decimal: 0.5781 },
  { size: '1/2-14 NPT',  tapDrill: '23/32',  decimal: 0.7188 },
  { size: '3/4-14 NPT',  tapDrill: '59/64',  decimal: 0.9219 },
  { size: '1-11.5 NPT',  tapDrill: '1-5/32', decimal: 1.1563 },
]

/** Head markings. Identification only - no strength or torque figures. */
export const BOLT_GRADES: Array<{ system: 'SAE' | 'Metric'; grade: string; marking: string }> = [
  { system: 'SAE', grade: 'Grade 2', marking: 'Plain head, no radial lines' },
  { system: 'SAE', grade: 'Grade 5', marking: '3 radial lines' },
  { system: 'SAE', grade: 'Grade 8', marking: '6 radial lines' },
  { system: 'Metric', grade: 'Class 8.8', marking: '"8.8" stamped on the head' },
  { system: 'Metric', grade: 'Class 10.9', marking: '"10.9" stamped on the head' },
  { system: 'Metric', grade: 'Class 12.9', marking: '"12.9" stamped on the head' },
]

/**
 * Helical thread repair inserts: the drill for the STI tap. Kit makers differ - the
 * page tells the tech to use the drill in the kit. The verifier holds each drill to a
 * plausible band over the nominal size (0.25 to 0.45 of a pitch), not to a formula.
 * 7/16-14 was dropped (Dec 28): the drill on hand (29/64) sat outside that band and could
 * not be confirmed, and a guessed insert drill strips the hole it was meant to save.
 */
export interface InsertSize { size: string; nominal: number; pitch: number; drill: string; unit: 'in' | 'mm' }
export const INSERT_SIZES: InsertSize[] = [
  { size: '#10-24',  nominal: 0.190, pitch: 1 / 24, drill: '13/64', unit: 'in' },
  { size: '#10-32',  nominal: 0.190, pitch: 1 / 32, drill: '13/64', unit: 'in' },
  { size: '1/4-20',  nominal: 0.250, pitch: 1 / 20, drill: '17/64', unit: 'in' },
  { size: '5/16-18', nominal: 0.3125, pitch: 1 / 18, drill: 'Q', unit: 'in' },
  { size: '3/8-16',  nominal: 0.375, pitch: 1 / 16, drill: 'X', unit: 'in' },
  { size: '1/2-13',  nominal: 0.500, pitch: 1 / 13, drill: '17/32', unit: 'in' },
  { size: 'M6x1.0',  nominal: 6, pitch: 1.0, drill: '6.3', unit: 'mm' },
  { size: 'M8x1.25', nominal: 8, pitch: 1.25, drill: '8.4', unit: 'mm' },
  { size: 'M10x1.5', nominal: 10, pitch: 1.5, drill: '10.5', unit: 'mm' },
  { size: 'M12x1.75', nominal: 12, pitch: 1.75, drill: '12.5', unit: 'mm' },
]

/** Formula value for a tap drill: inch 75% thread, or metric. */
export const computedInchTapDrill = (t: InchThread) => t.major - 1 / t.tpi
export const computedMetricTapDrill = (t: MetricThread) => t.major - t.pitch

export const INCH_TOLERANCE = 0.005
export const METRIC_TOLERANCE = 0.15

/**
 * Rows where the standard chart's drill is more than the tolerance from the formula.
 * Kept as printed on every standard chart; the formula is an approximation of 75%
 * thread and the chart rounds to the nearest stocked drill that gives a usable thread.
 * The verifier fails if this list and the arithmetic ever disagree.
 */
export const KNOWN_EXCEPTIONS: string[] = ['9/16-12', '9/16-18', '5/8-18', '3/4-10']
