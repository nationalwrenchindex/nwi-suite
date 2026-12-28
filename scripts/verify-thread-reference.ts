// Arithmetic check of src/lib/reference/threads.ts. Pure - no network.
//   npx tsx scripts/verify-thread-reference.ts
import {
  GAUGE_DRILLS, INCH_THREADS, METRIC_THREADS, NPT_THREADS, INSERT_SIZES, KNOWN_EXCEPTIONS,
  INCH_TOLERANCE, METRIC_TOLERANCE, computedInchTapDrill, computedMetricTapDrill, drillInches,
} from '../src/lib/reference/threads'

let pass = 0, fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) pass++; else fail++
  if (!ok) console.log(`FAIL  ${name}${detail ? '  -- ' + detail : ''}`)
}

// Gauge drills are in strict size order: #36 smallest .. #1, then letters A.. upward.
const nums = Object.entries(GAUGE_DRILLS).filter(([k]) => k.startsWith('#')).sort((a, b) => Number(b[0].slice(1)) - Number(a[0].slice(1)))
for (let i = 1; i < nums.length; i++) check(`gauge order ${nums[i - 1][0]} < ${nums[i][0]}`, nums[i - 1][1] < nums[i][1])
const lets = Object.entries(GAUGE_DRILLS).filter(([k]) => /^[A-Z]$/.test(k)).sort((a, b) => a[0].localeCompare(b[0]))
for (let i = 1; i < lets.length; i++) check(`gauge order ${lets[i - 1][0]} < ${lets[i][0]}`, lets[i - 1][1] < lets[i][1])
check('#1 is smaller than letter A sizes used', GAUGE_DRILLS['#1'] < GAUGE_DRILLS['F'])

// The brief's two worked checks.
check('1/4-20 computes 0.200, listed #7 0.201', Math.abs(computedInchTapDrill(INCH_THREADS.find(t => t.size === '1/4-20')!) - 0.2) < 1e-9 && drillInches('#7') === 0.201)
check('3/8-16 computes 5/16 exactly', Math.abs(computedInchTapDrill(INCH_THREADS.find(t => t.size === '3/8-16')!) - 0.3125) < 1e-9)
check('M8x1.25 computes 6.75', computedMetricTapDrill(METRIC_THREADS.find(t => t.size === 'M8x1.25')!) === 6.75)
check('M10x1.5 computes 8.5', computedMetricTapDrill(METRIC_THREADS.find(t => t.size === 'M10x1.5')!) === 8.5)

console.log('\nINCH (75% thread: major - 1/TPI), tolerance 0.005"')
const flagged: string[] = []
for (const t of INCH_THREADS) {
  const comp = computedInchTapDrill(t), listed = drillInches(t.tapDrill), diff = listed - comp
  const off = Math.abs(diff) > INCH_TOLERANCE
  if (off) flagged.push(t.size)
  console.log(`${off ? 'DIFF' : 'ok  '}  ${t.size.padEnd(8)} ${t.series}  listed ${t.tapDrill.padEnd(6)} ${listed.toFixed(4)}  computed ${comp.toFixed(4)}  diff ${diff >= 0 ? '+' : ''}${diff.toFixed(4)}"`)
  const close = drillInches(t.closeFit), free = drillInches(t.freeFit)
  check(`${t.size} close fit ${t.closeFit} is over the major`, close > t.major && close - t.major <= 0.035, `${close} vs ${t.major}`)
  check(`${t.size} free fit ${t.freeFit} is over the close fit`, free > close && free - t.major <= 0.05, `${free} vs ${close}`)
  check(`${t.size} tap drill is under the major`, listed < t.major)
}
check('inch rows off the formula are exactly KNOWN_EXCEPTIONS', JSON.stringify(flagged) === JSON.stringify(KNOWN_EXCEPTIONS), `flagged ${JSON.stringify(flagged)}`)

console.log('\nMETRIC (major - pitch), tolerance 0.15 mm')
for (const t of METRIC_THREADS) {
  const comp = computedMetricTapDrill(t), diff = t.tapDrill - comp
  const off = Math.abs(diff) > METRIC_TOLERANCE
  console.log(`${off ? 'DIFF' : 'ok  '}  ${t.size.padEnd(9)} ${t.series.padEnd(6)} listed ${t.tapDrill.toFixed(2)}  computed ${comp.toFixed(2)}  diff ${diff >= 0 ? '+' : ''}${diff.toFixed(2)} mm`)
  check(`${t.size} within 0.15 mm of the formula`, !off, `listed ${t.tapDrill} computed ${comp}`)
  check(`${t.size} close fit over the major`, t.closeFit > t.major && t.freeFit > t.closeFit)
}

console.log('\nNPT (tapered, fixed list - decimal checked against its fraction)')
for (const t of NPT_THREADS) {
  const d = drillInches(t.tapDrill)
  console.log(`ok    ${t.size.padEnd(11)} ${t.tapDrill.padEnd(7)} ${t.decimal.toFixed(4)} (fraction ${d.toFixed(5)})`)
  check(`${t.size} decimal matches ${t.tapDrill}`, Math.abs(d - t.decimal) < 0.00006, `${d} vs ${t.decimal}`)
}

console.log('\nTHREAD REPAIR INSERTS (drill over nominal by 0.25..0.45 of a pitch)')
for (const s of INSERT_SIZES) {
  const d = s.unit === 'mm' ? Number(s.drill) : drillInches(s.drill)
  const over = (d - s.nominal) / s.pitch
  const ok = over >= 0.25 && over <= 0.45
  console.log(`${ok ? 'ok  ' : 'DIFF'}  ${s.size.padEnd(9)} drill ${s.drill.padEnd(6)} over nominal ${(d - s.nominal).toFixed(4)} ${s.unit} = ${over.toFixed(2)} pitch`)
  check(`${s.size} insert drill in the plausible band`, ok, over.toFixed(2))
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
