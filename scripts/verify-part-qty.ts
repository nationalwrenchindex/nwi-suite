// verify-part-qty.ts - the quantity a parts list states reaches the quote line and multiplies.
//
//   npx tsx scripts/verify-part-qty.ts
//
// Brock, Dec 30, 2026: "if the parts list says 6 needed, then when it goes to quote it
// should say 6 times the parts price when tech enters the part price it should multiply it
// by 6, no questions." The AI writes the quantity into the part string in two shapes - the
// tech guide's leading "6 x Spark plug tube seals" and the diagnosis's trailing
// "... — Qty 6" - and the quote line got 1 for every string. lib/quickwrench-parts
// parsePartQty reads both, takes it out of the name, and defaults to 1 (never 0, never a
// dropped line). A set or kit is 1 set: "(Set of 6)" is never read as 6.
// Strings are the shapes the Dec 29 Telluride runs actually produced (no real customer data).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsePartQty, enrichParts } from '../src/lib/quickwrench-parts'
import { quickwrenchItems } from '../src/lib/quickwrench-money'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const src = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8')

console.log('1. The two shapes, and their relatives')
const cases: Array<[string, number, string]> = [
  ['6 x Spark plug tube seals', 6, 'Spark plug tube seals'],
  ['Spark Plug Tube Seals Set (single-use seals inserted into valve covers) — verify part number with VIN at dealer — Qty 6', 6,
   'Spark Plug Tube Seals Set (single-use seals inserted into valve covers) — verify part number with VIN at dealer'],
  ['Spark plug tube seals - single-use seals inside valve covers preventing oil entry into spark plug wells - Qty: 6 (verify part number with VIN at dealer).', 6,
   'Spark plug tube seals - single-use seals inside valve covers preventing oil entry into spark plug wells (verify part number with VIN at dealer).'],
  ['Spark Plug Tube Seals - single-use seals for spark plug wells - quantity 6 - Kia part number 22443-2E000', 6,
   'Spark Plug Tube Seals - single-use seals for spark plug wells - Kia part number 22443-2E000'],
  ['Upper Intake Manifold Gaskets - single-use intake gaskets, upper intake manifold removed to reach Bank 1 rear valve cover - quantity 1 set - verify part number with VIN at dealer', 1,
   'Upper Intake Manifold Gaskets - single-use intake gaskets, upper intake manifold removed to reach Bank 1 rear valve cover - verify part number with VIN at dealer'],
  ['Valve cover gasket kit (Bank 1 rear and Bank 2 front perimeter gaskets) - Qty: 1 kit (verify part number with VIN at dealer).', 1,
   'Valve cover gasket kit (Bank 1 rear and Bank 2 front perimeter gaskets) (verify part number with VIN at dealer).'],
  ['Upper Intake Manifold Gaskets (Set of 6) — OEM Part# 28215-3CFA0', 1, 'Upper Intake Manifold Gaskets (Set of 6) — OEM Part# 28215-3CFA0'],
  ['Throttle Body Gasket (single-use access gasket) — verify part number with VIN at dealer — Qty 1', 1,
   'Throttle Body Gasket (single-use access gasket) — verify part number with VIN at dealer'],
  ['MAF Sensor — OEM Part# 22680-7S000', 1, 'MAF Sensor — OEM Part# 22680-7S000'],
  ['Brake pads (Qty 2)', 2, 'Brake pads'],
  ['Wiper blades x2', 2, 'Wiper blades'],
  ['Engine oil — Qty 0', 1, 'Engine oil'],
  ['Quantity depends on bank - valve cover gasket', 1, 'Quantity depends on bank - valve cover gasket'],
]
for (const [s, qty, name] of cases) {
  const r = parsePartQty(s)
  check(`"${s.slice(0, 60)}${s.length > 60 ? '...' : ''}" -> qty ${qty}, quantity out of the name`, r.qty === qty && r.name === name, JSON.stringify(r))
}
check('the quantity is never 0 and the line is never empty', cases.every(([s]) => parsePartQty(s).qty >= 1 && parsePartQty(s).name.length > 0))

console.log('\n2. Through to the quote line')
// A diagnosis result's parts_needed (strings) - what Add to Quote seeds the Quote tab with.
const seeded = enrichParts([cases[1][0], cases[0][0], 'MAF Sensor — OEM Part# 22680-7S000'], 'job')
check('the diagnosis string seeds the line with qty 6', seeded[0].qty === 6, String(seeded[0].qty))
check('the tech-guide string seeds the line with qty 6', seeded[1].qty === 6, String(seeded[1].qty))
check('a string with no quantity seeds qty 1', seeded[2].qty === 1)
check('no "Qty" left in a line name, no part number either', seeded.every(p => !/\bqty\b|\bquantity\b|OEM Part#/i.test(p.name)), seeded.map(p => p.name).join(' | '))
const guidePart = enrichParts([{ name: 'Spark plug tube seals', qty: 6, unit_cost: 0, unit_price: 0 }], 'g')[0]
check('a tech-guide object keeps its own qty field', guidePart.qty === 6)
const zeroObj = enrichParts([{ name: 'Gasket', qty: 0, unit_cost: 0, unit_price: 0 }], 'g')[0]
check('an object qty of 0 becomes 1, never a 0 line', zeroObj.qty === 1)
// The tech enters $4.50 a seal; the quote line multiplies it by 6.
const markup = 20
const { items } = quickwrenchItems([{ subtype: 'Valve cover gaskets', labor_hours: 3, parts: [{ name: seeded[0].name, qty: seeded[0].qty, unit_cost: 4.5, unit_price: 4.5 * 1.2 }] }], [], 120, markup)
const line = items[0]
const lineTotal = Math.round(line.quantity * line.unit_price * (1 + markup / 100) * 100) / 100
check('the quote line\'s quantity is 6', line.quantity === 6, String(line.quantity))
check('the line total is 6 x the unit price ($5.40 x 6 = $32.40)', lineTotal === 32.4, String(lineTotal))

console.log('\n3. The screens use it, and the tech can change it')
const dt = src('src/components/quickwrench/DiagnosticTools.tsx')
check('parsePartString (Parts on the Way) reads the quantity', /const \{ name: s, qty \} = parsePartQty\(raw\)/.test(dt) && /\n\s+qty,\n\s+\}/.test(dt.replace(/\r\n/g, '\n')))
check('PartInput carries qty', /export interface PartInput \{[^}]*qty: number/.test(src('src/components/parts-delivery/PartsOnTheWay.tsx')))
check('the HD Parts on the Way list reads the quantity too', /parsePartQty\(l\)/.test(src('src/app/hd/quickwrench/page.tsx')))
const qw = src('src/components/quickwrench/QuickWrenchClient.tsx')
check('the Quote screen part row has a Qty box seeded from the line, not locked',
  /data-testid="qw-quote-part-qty"/.test(qw) && /defaultValue=\{p\.qty\}/.test(qw) && !/qw-quote-part-qty"[^>]*\b(?:readOnly|disabled)\b/.test(qw))
check('and a change goes back to the line the total multiplies', /onPartQtyChange=\{\(id, qty\) => setPartsByJob\(/.test(qw) && /customerUnitPrice\(p\) \* p\.qty/.test(qw))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
