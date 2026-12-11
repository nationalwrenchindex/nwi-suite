// FMI is 0-31 (SAE J1939, a 5-bit field). The reference table, the box's range and
// Brock's wording for 16-31.
//   npx tsx scripts/verify-fmi-range.ts
import { readFileSync } from 'fs'
import { join } from 'path'
import { FMI_CODES, FMI_MIN, FMI_MAX } from '../src/lib/hd/fmi-codes'

let passes = 0, failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) passes++; else failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${detail})` : ''}`)
}

check('the range is 0-31', FMI_MIN === 0 && FMI_MAX === 31)
check('the table has every FMI 0-31, once, in order',
  FMI_CODES.length === 32 && FMI_CODES.every((c, i) => c.fmi === i), FMI_CODES.map(c => c.fmi).join(','))

const WANT: Record<number, string> = {
  16: 'Data valid but above normal operating range, moderately severe',
  17: 'Data valid but below normal operating range, least severe',
  18: 'Data valid but below normal operating range, moderately severe',
  19: 'Received network data in error',
  20: 'Data drifted high',
  21: 'Data drifted low',
  31: 'Condition exists / not available',
}
for (let f = 22; f <= 30; f++) WANT[f] = 'Reserved for SAE assignment'
const wrong = Object.entries(WANT).filter(([f, d]) => FMI_CODES[Number(f)]?.desc !== d).map(([f]) => f)
check('16-31 read exactly as Brock gave them (22-30 "Reserved for SAE assignment")', wrong.length === 0, `wrong: ${wrong.join(',')}`)
check('0-14 are unchanged from the page table', FMI_CODES[0].desc === 'Data valid but above normal operational range' && FMI_CODES[14].desc === 'Special instructions')

const page = readFileSync(join(__dirname, '..', 'src/app/hd/quickwrench/page.tsx'), 'utf8')
check('the FMI box takes its range from the table module', /min=\{FMI_MIN\}\s+max=\{FMI_MAX\}/.test(page) && /placeholder=\{`\$\{FMI_MIN\}–\$\{FMI_MAX\}`\}/.test(page))
check('no 0-15 limit is left on the page', !/max="15"|0–15"|0-15"/.test(page))
check('the guide renders the shared table', /FMI_CODES\.map\(/.test(page) && !/const FMI_CODES = \[/.test(page))

console.log(`\n${passes} passed, ${failures} failed`)
if (failures > 0) process.exit(1)
