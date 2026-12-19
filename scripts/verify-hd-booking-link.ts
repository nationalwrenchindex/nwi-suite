// verify-hd-booking-link.ts - the HD booking form's customer link and moving a unit
// between customers (Dec 19, 2026).
//
//   npx tsx scripts/verify-hd-booking-link.ts
//
// 1. normName: punctuation ignored, business suffixes kept; unit numbers keep theirs.
// 2. lib/hd/booking-picker: customer pick, unit pick, narrowing, typed name.
// 3. The calendar form wires the picker (rendered source checks only - smoke drives screens).
// 4. api/hd/fleet-units/[id]/transfer: same shop only, 404 otherwise, null detaches, and
//    it writes hd_units.fleet_account_id and nothing else.
// 5. Migration 161's serial index is per user_id (so a move cannot collide).

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { normName, normUnitNumber } from '../src/lib/hd/document-links'
import { applyAccountPick, applyTypedName, unitsForAccount, sortAccounts } from '../src/lib/hd/booking-picker'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const ROOT = join(__dirname, '..')
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8')

// 1. normName.
const same = (a: string, b: string) => normName(a) === normName(b)
check('case and spaces, as before', same('  ABC   Transport ', 'abc transport'))
check('periods and commas dropped', same('J.B. Hunt, Inc.', 'JB Hunt Inc'))
check('both apostrophes dropped', same("Bob's Reefer", 'Bobs Reefer') && same('Bob\u2019s Reefer', 'Bobs Reefer'))
check('- & / read as a space', same('Smith-Jones', 'Smith Jones') && same('Smith & Jones', 'Smith  Jones') && same('A/B Freight', 'A B Freight'))
check('business suffixes are NOT stripped', !same('ABC Transport', 'ABC Transport LLC') && !same('ABC Inc', 'ABC'))
check('"and" is not "&"', !same('Smith and Jones', 'Smith & Jones'))
check('different names stay different', !same('ABC Transport', 'ABD Transport'))
check('unit numbers keep their punctuation (12-A vs 12A)', normUnitNumber('12-A') !== normUnitNumber('12A') && normUnitNumber(' T 12 ') === 't 12')
const links = src('src/lib/hd/document-links.ts')
check('resolveUnit matches unit numbers with normUnitNumber, not normName',
  /normUnitNumber\(u\.unit_number\) === normUnitNumber\(view\.number\)/.test(links) && !/normName\(u\.unit_number\)/.test(links))
check('resolveFleet logic unchanged (normName on fleet_name, ambiguous -> notice)',
  /accounts\.filter\(a => normName\(a\.fleet_name\) === normName\(name\)\)/.test(links) && /same\.length > 1\) \{ out\.notices\.push\(FLEET_NAME_AMBIGUOUS_NOTICE\(name\)\)/.test(links))
check('the document-links header says the rule, the side effect and the transfer route',
  /PUNCTUATION ignored/.test(links) && /SIDE EFFECT/.test(links) && /fleet-units\/\[id\]\/transfer/.test(links))

// 2. booking-picker.
const units = [
  { id: 'u1', fleet_account_id: 'a1' }, { id: 'u2', fleet_account_id: 'a2' }, { id: 'u3', fleet_account_id: null },
]
const f0 = { customer_name: '', fleet_account_id: '', unit_id: '', unit_serial: 'S1' }
check('picking a customer sets the id and the name', (() => { const f = applyAccountPick(f0, { id: 'a1', fleet_name: 'Acme' }, units); return f.fleet_account_id === 'a1' && f.customer_name === 'Acme' && f.unit_serial === 'S1' })())
check("picking a customer keeps a unit that is theirs", applyAccountPick({ ...f0, unit_id: 'u1' }, { id: 'a1', fleet_name: 'Acme' }, units).unit_id === 'u1')
check("picking a customer clears a unit that is not theirs", applyAccountPick({ ...f0, unit_id: 'u2' }, { id: 'a1', fleet_name: 'Acme' }, units).unit_id === '')
check('picking "type it" clears the customer and the unit', (() => { const f = applyAccountPick({ ...f0, fleet_account_id: 'a1', unit_id: 'u1', customer_name: 'Acme' }, null, units); return f.fleet_account_id === '' && f.unit_id === '' && f.customer_name === 'Acme' })())
check("a picked customer narrows the unit list to theirs", unitsForAccount(units, 'a1', false).map(u => u.id).join() === 'u1')
check('"show all units" lists every unit', unitsForAccount(units, 'a1', true).length === 3 && unitsForAccount(units, '', false).length === 3)
check('typing a name drops a picked customer', applyTypedName({ ...f0, fleet_account_id: 'a1' }, 'Other').fleet_account_id === '')
check("typing a name keeps a picked unit's customer", applyTypedName({ ...f0, fleet_account_id: 'a1', unit_id: 'u1' }, 'Other').fleet_account_id === 'a1')
check('accounts sorted by name, case-insensitive', sortAccounts([{ id: '1', fleet_name: 'beta' }, { id: '2', fleet_name: 'Alpha' }]).map(a => a.id).join() === '2,1')

// 3. The calendar.
const cal = src('src/components/hd/HDCalendarClient.tsx')
check('the booking form has a customer picker from /api/hd/fleet-accounts, paged',
  /data-testid="booking-customer-picker"/.test(cal) && /\/api\/hd\/fleet-accounts\?limit=200&offset=\$\{offset\}/.test(cal))
check('a customer pick goes through applyAccountPick', /applyAccountPick\(f, accounts\.find/.test(cal))
check('the unit list narrows with a show-all switch', /unitsForAccount\(units, bookingForm\.fleet_account_id, showAllUnits\)/.test(cal) && /booking-units-all/.test(cal))
check("picking a unit selects its customer", /fleet_account_id:\s+u\.fleet_account_id \?\? f\.fleet_account_id/.test(cal))
check('the typed name goes through applyTypedName', /applyTypedName\(f, e\.target\.value\)/.test(cal))

// 4. Transfer route.
const tr = src('src/app/api/hd/fleet-units/[id]/transfer/route.ts')
check('the transfer route is a POST', /export async function POST/.test(tr))
check('the unit is read under this user_id', /from\('hd_units'\)\.select\('id, fleet_account_id'\)\.eq\('id', id\)\.eq\('user_id', user\.id\)/.test(tr))
check('the target account is read under this user_id', /from\('hd_fleet_accounts'\)\.select\('id'\)\.eq\('id', target\)\.eq\('user_id', user\.id\)/.test(tr))
check('either missing is a 404', (tr.match(/status: 404/g) ?? []).length >= 3)
check('null detaches (no account read for null)', /given === null \? null/.test(tr) && /if \(target\) \{/.test(tr))
const updates = tr.match(/\.update\(([^)]*)\)/g) ?? []
check('it updates hd_units.fleet_account_id ONLY', updates.length === 1 && updates[0] === '.update({ fleet_account_id: target })', updates.join(' | '))
check('no other table is written', !/\.from\('(?!hd_units|hd_fleet_accounts)[a-z_]+'\)/.test(tr) && !/\.(insert|delete|upsert)\(/.test(tr))
check('the update is scoped to this user_id too', /\.update\(\{ fleet_account_id: target \}\)\s*\.eq\('id', id\)\s*\.eq\('user_id', user\.id\)/.test(tr))
const page = src('src/app/hd/fleet-units/page.tsx')
check('MOVE TO ANOTHER CUSTOMER is on the unit edit form', /<MoveUnitControl unitId=\{editId\}/.test(page) && /\/transfer`/.test(src('src/app/hd/fleet-units/MoveUnitControl.tsx')))

// 5. Migration 161.
const m161 = readdirSync(join(ROOT, 'supabase/migrations')).find(n => n.startsWith('161_'))!
const sql = src(`supabase/migrations/${m161}`)
check('161: the serial index is per user_id, not per account',
  /CREATE UNIQUE INDEX IF NOT EXISTS hd_units_user_serial_unique\s+ON public\.hd_units \(user_id, upper\(btrim\(serial_number\)\)\)/.test(sql) && !/fleet_account_id, upper\(btrim\(serial/.test(sql))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
