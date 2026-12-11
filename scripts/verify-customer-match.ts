// VERIFY lib/customer-match - the booking page's "is this a customer we already have".
//   npx tsx scripts/verify-customer-match.ts
// The phone shapes are the ones found in production (Dec 11, 2026): the same number
// stored as "1NNNNNNNNNN" and "NNNNNNNNNN", and as "1NNNNNNNNNN" and "(NNN) NNN-NNNN"
// under a DIFFERENT surname. Digits changed; shapes kept.

import { phoneKey, pickCustomerMatch, pickVehicleMatch, type MatchCandidate } from '../src/lib/customer-match'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const c = (id: string, last: string | null, phone: string | null, email: string | null, at: string): MatchCandidate =>
  ({ id, last_name: last, phone, email, created_at: at })

check('phoneKey drops punctuation and a leading 1', phoneKey('1-(336) 555-0199') === '3365550199' && phoneKey('13365550199') === '3365550199')
check('phoneKey is empty under 10 digits', phoneKey('555-0199') === '')

// Production shape 1: same number, one with a leading 1, no surname on record.
const shape1 = [c('old', null, '13615550142', null, '2026-10-30'), c('new', null, '3615550142', null, '2026-11-05')]
const m1 = pickCustomerMatch(shape1, { phone: '(361) 555-0142', lastName: 'Garza', email: null })
check('a record with no surname and the same phone matches, oldest first', m1?.id === 'old' && m1.how === 'phone+name', JSON.stringify(m1))

// Production shape 2: same phone, DIFFERENT surnames - a shared family/business phone.
const shape2 = [c('p', 'Patel', '13365550123', null, '2026-10-20'), c('m', 'Moore', '(336) 555-0123', null, '2026-10-20')]
const m2 = pickCustomerMatch(shape2, { phone: '336.555.0123', lastName: 'moore', email: null })
check('same phone picks the one with the SAME surname, whatever the formatting/case', m2?.id === 'm', JSON.stringify(m2))
const m3 = pickCustomerMatch(shape2, { phone: '3365550123', lastName: 'Nguyen', email: null })
check('same phone under a NEW surname is not a match (new customer)', m3 === null, JSON.stringify(m3))
const m4 = pickCustomerMatch([c('p', 'Patel', '3365550123', 'Shop@Example.com', '2026-10-20')], { phone: '3365550123', lastName: 'Nguyen', email: 'shop@example.com' })
check('same phone + same email matches even under another surname', m4?.id === 'p' && m4.how === 'phone+email', JSON.stringify(m4))
const m5 = pickCustomerMatch([c('e', 'Lee', '9105550000', 'kim@example.com', '2026-09-01')], { phone: '3365550123', lastName: 'Lee', email: 'KIM@example.com' })
check('a new phone with the same email AND surname matches', m5?.id === 'e' && m5.how === 'email+name', JSON.stringify(m5))
const m6 = pickCustomerMatch([c('e', 'Lee', '9105550000', 'kim@example.com', '2026-09-01')], { phone: '3365550123', lastName: 'Park', email: 'kim@example.com' })
check('same email under another surname and another phone is not a match', m6 === null)
const m7 = pickCustomerMatch([c('n', 'Smith', null, null, '2026-09-01')], { phone: '3365550123', lastName: 'Smith', email: null })
check('a name alone never matches', m7 === null)

const vs = [
  { id: 'v1', year: 2019, make: 'Toyota', model: 'Camry', created_at: '2026-01-01' },
  { id: 'v2', year: 2012, make: 'Ford', model: 'F-150', created_at: '2026-02-01' },
]
check('the same car (make/model/year, any case) is reused', pickVehicleMatch(vs, { year: 2019, make: 'toyota', model: 'CAMRY' }) === 'v1')
check('no year on the booking still reuses make + model', pickVehicleMatch(vs, { year: null, make: 'Ford', model: 'F-150' }) === 'v2')
check('a different year is a different car', pickVehicleMatch(vs, { year: 2020, make: 'Toyota', model: 'Camry' }) === null)
check('no make/model never matches', pickVehicleMatch(vs, { year: 2019, make: '', model: '' }) === null)

console.log(`\n  ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
