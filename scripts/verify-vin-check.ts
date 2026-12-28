// Pure tests for lib/vin-check (workstream 4). npx tsx scripts/verify-vin-check.ts
import { checkVin, vinCheckDigit, cleanVin } from '../src/lib/vin-check'
let pass = 0, fail = 0
const t = (name: string, ok: boolean, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`) }
// The NHTSA worked example (public) and SYNTHETIC VINs whose check digit was computed -
// never a subscriber's real VIN in the repo. Measured locally Dec 28: 513 of
// 661 stored VINs pass; the rest are short, carry an O, or fail the digit.
for (const v of ['1M8GDM9AXKP042788', '1ABCD2EFXGH000001', '2XYZW3AB8CD123456', '5TEST1AB4LM000042']) {
  t(`valid: ${v}`, checkVin(v).ok, JSON.stringify(checkVin(v)))
}
t('lower case and spaces are cleaned, not refused', checkVin(' 2xyzw3ab8cd123456 ').ok)
t('a Code 39 leading I (import marker) is dropped', cleanVin('I2XYZW3AB8CD123456') === '2XYZW3AB8CD123456' && checkVin('I2XYZW3AB8CD123456').ok)
const one = checkVin('2XYZW3AB8CD123457')
t('one wrong character fails the check digit', !one.ok && /check digit/.test((one as { reason: string }).reason))
const ioq = checkVin('2XYZW3AB8CD1O3456')
t('an O is refused as a misread, never corrected to 0', !ioq.ok && /never contains O/.test((ioq as { reason: string }).reason))
t('I and Q are refused', !checkVin('2XYZW3AB8CD1I3456').ok && !checkVin('2XYZW3AB8CD1Q3456').ok)
t('16 or 18 characters are refused', !checkVin('2XYZW3AB8CD12345').ok && !checkVin('2XYZW3AB8CD1234562').ok)
t('the check digit X (remainder 10)', vinCheckDigit('1M8GDM9AXKP042788') === 'X')
console.log(`\nvin-check: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
