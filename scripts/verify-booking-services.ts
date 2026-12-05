// npx tsx scripts/verify-booking-services.ts
//
// The public booking page's service list and the public POST's check (migration 195).
// No network, no database: a stub client answers the two reads the helper makes, so
// nothing is created and no subscriber is texted.
//
// The point of most of these: a booking the page could produce BEFORE 195 must still
// be accepted when the shop has no setting, and the list a shop sees with no setting
// must be the old list exactly.

import type { SupabaseClient } from '@supabase/supabase-js'
import { MECHANIC_SERVICES, DETAILER_SERVICES, getServicesByBusinessType } from '../src/lib/scheduler'
import {
  firstRefusedService, offeredMechanicServices, offeredDetailerServices, publicBookingServices,
  hiddenMechanicServices,
} from '../src/lib/booking-services'

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else    { fail++; console.log(`  FAIL  ${name}${detail ? ' -- ' + detail : ''}`) }
}
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

type Row = Record<string, unknown>
type Tables = Record<string, Row[] | { error: { message: string; code?: string } }>

// Answers .from(t).select(..).eq(col, v)... with the rows that match every eq.
function stub(tables: Tables): SupabaseClient {
  return {
    from(table: string) {
      const filters: Array<[string, unknown]> = []
      const q = {
        select() { return q },
        eq(col: string, v: unknown) { filters.push([col, v]); return q },
        then(resolve: (r: { data: Row[] | null; error: unknown }) => void) {
          const t = tables[table]
          if (t === undefined) return resolve({ data: null, error: { message: `relation "${table}" does not exist`, code: '42P01' } })
          if (!Array.isArray(t)) return resolve({ data: null, error: t.error })
          resolve({ data: t.filter(r => filters.every(([c, v]) => r[c] === v)), error: null })
        },
      }
      return q
    },
  } as unknown as SupabaseClient
}

// The page's detailer list exactly as page.tsx:60-74 wrote it before 195.
function oldDetailerList(rows: Row[]): string[] {
  const pricingRows = rows.filter(r => r.is_offered === true)
  if (pricingRows.length > 0) {
    const offeredSet = new Set(pricingRows.map(r => r.service_name as string))
    return [...getServicesByBusinessType('detailer')].filter(s => offeredSet.has(s))
  }
  return [...getServicesByBusinessType('detailer')]
}

const SHOP = 'shop-a'
const OTHER = 'shop-b'
const OLD_MECHANIC_LIST = [...getServicesByBusinessType('mechanic')]

async function main() {
  console.log('\nMechanic list - absence means offered')
  {
    const noTable = await offeredMechanicServices(stub({}), SHOP)
    check('195 not applied (table missing): the old 17, in order', same(noTable, OLD_MECHANIC_LIST))

    const noRows = await offeredMechanicServices(stub({ mechanic_booking_services: [] }), SHOP)
    check('no rows for the shop: the old 17, in order', same(noRows, OLD_MECHANIC_LIST))
    check('the old list is still 17 long', OLD_MECHANIC_LIST.length === 17)

    const readError = await offeredMechanicServices(stub({ mechanic_booking_services: { error: { message: 'boom' } } }), SHOP)
    check('a read error offers everything (never empties the page)', same(readError, OLD_MECHANIC_LIST))

    const allOnRows = MECHANIC_SERVICES.map(s => ({ user_id: SHOP, service_name: s, is_offered: true }))
    const allOn = await offeredMechanicServices(stub({ mechanic_booking_services: allOnRows }), SHOP)
    check('every row saved as on: the old 17', same(allOn, OLD_MECHANIC_LIST))
  }

  console.log('\nMechanic list - a shop that does not do tires')
  const tires = ['Tire Rotation', 'Tire Replacement', 'Tire Balancing', 'TPMS Sensor Replacement']
  const noTireRows: Row[] = [
    ...tires.map(s => ({ user_id: SHOP, service_name: s, is_offered: false })),
    { user_id: SHOP, service_name: 'Oil Change', is_offered: true },
    // Another shop's choice must not leak in.
    { user_id: OTHER, service_name: 'Brake Service', is_offered: false },
  ]
  const db = stub({ mechanic_booking_services: noTireRows })
  const offered = await offeredMechanicServices(db, SHOP)
  check('the four tire services are gone', tires.every(t => !offered.includes(t)), offered.join(', '))
  check('13 left, in MECHANIC_SERVICES order', same(offered, OLD_MECHANIC_LIST.filter(s => !tires.includes(s))))
  check("another shop's choice does not apply", offered.includes('Brake Service'))
  const hidden = await hiddenMechanicServices(db, SHOP)
  check('hidden set is exactly the four', hidden.size === 4 && tires.every(t => hidden.has(t)))
  const otherShop = await offeredMechanicServices(db, OTHER)
  check('the other shop loses only its own Brake Service', same(otherShop, OLD_MECHANIC_LIST.filter(s => s !== 'Brake Service')))

  console.log('\nPOST - every booking the page could produce before 195 is still accepted (no setting)')
  {
    const list = await publicBookingServices(stub({ mechanic_booking_services: [] }), SHOP, 'mechanic')
    let refusedSingles = 0
    for (const s of OLD_MECHANIC_LIST) if (firstRefusedService([s], list) !== null) refusedSingles++
    check('each of the 17 alone: accepted', refusedSingles === 0, `${refusedSingles} refused`)
    let refusedPairs = 0, pairs = 0
    for (let i = 0; i < OLD_MECHANIC_LIST.length; i++)
      for (let j = i + 1; j < OLD_MECHANIC_LIST.length; j++) {
        pairs++
        if (firstRefusedService([OLD_MECHANIC_LIST[i], OLD_MECHANIC_LIST[j]], list) !== null) refusedPairs++
      }
    check(`every pair (${pairs}): accepted`, refusedPairs === 0, `${refusedPairs} refused`)
    check('all 17 at once: accepted', firstRefusedService(OLD_MECHANIC_LIST, list) === null)
    const listNoTable = await publicBookingServices(stub({}), SHOP, 'mechanic')
    check('all 17 at once with 195 NOT applied: accepted', firstRefusedService(OLD_MECHANIC_LIST, listNoTable) === null)
    const listNullType = await publicBookingServices(stub({ mechanic_booking_services: [] }), SHOP, null)
    check('business_type null is treated as mechanic', same(listNullType, OLD_MECHANIC_LIST))
  }

  console.log('\nPOST - the hole is closed')
  {
    const list = await publicBookingServices(db, SHOP, 'mechanic')
    check('an offered service is accepted', firstRefusedService(['Oil Change'], list) === null)
    check('several offered services are accepted', firstRefusedService(['Oil Change', 'Brake Service', 'Other'], list) === null)
    check('a hidden service alone is refused', firstRefusedService(['Tire Rotation'], list) === 'Tire Rotation')
    check('a hidden service mixed with offered ones is refused', firstRefusedService(['Oil Change', 'Tire Replacement'], list) === 'Tire Replacement')
    const open = await publicBookingServices(stub({}), SHOP, 'mechanic')
    check('a made-up service is refused even with no setting', firstRefusedService(['Free Car'], open) === 'Free Car')
    check('a detailer service is refused on a mechanic page', firstRefusedService(['Ceramic Coating (5 Year)'], open) === 'Ceramic Coating (5 Year)')
    check('case matters - a mangled name is refused', firstRefusedService(['oil change'], open) === 'oil change')
  }

  console.log('\nDetailer - same list as the page built before 195')
  {
    const cases: Array<[string, Row[]]> = [
      ['no pricing rows', []],
      ['some offered', [
        { profile_id: SHOP, service_name: 'Full Detail', vehicle_category: 'sedan', is_offered: true },
        { profile_id: SHOP, service_name: 'Basic Wash', vehicle_category: 'suv', is_offered: true },
        { profile_id: SHOP, service_name: 'Paint Correction', vehicle_category: 'sedan', is_offered: false },
      ]],
      ['all rows off (old code fell back to everything)', [
        { profile_id: SHOP, service_name: 'Full Detail', vehicle_category: 'sedan', is_offered: false },
      ]],
    ]
    for (const [name, rows] of cases) {
      const got = await offeredDetailerServices(stub({ detailer_service_pricing: rows }), SHOP)
      check(`${name}: matches the old page`, same(got, oldDetailerList(rows)), got.join(', '))
      const viaPublic = await publicBookingServices(stub({ detailer_service_pricing: rows }), SHOP, 'detailer')
      check(`${name}: publicBookingServices agrees`, same(viaPublic, got))
      check(`${name}: every service the page shows is accepted`, firstRefusedService(got, viaPublic) === null)
    }
    check('detailer list still DETAILER_SERVICES', same(getServicesByBusinessType('detailer'), DETAILER_SERVICES))
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
