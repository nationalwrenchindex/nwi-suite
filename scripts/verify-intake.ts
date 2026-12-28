// VERIFY intake speed (workstream 4, Dec 28) against a DEPLOYED site.
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-intake.ts
//
//   * lib/vin-check: the check digit, I/O/Q refused, Code 39's leading I, length - on
//     real VINs from the vehicles table (scripts/verify-vin-check.ts runs the full set)
//   * the scanner asks for every format inventory scanning always used, plus code_39 and
//     data_matrix, and falls back to the old six if a browser refuses a name
//   * the decode a valid VIN fills from still answers on the deployed site
//   * the address line the LD customer form now splits
//   * the pages the scan buttons sit on still load
//
// NOT PROVEN HERE, and said plainly: a live camera scan. The scan buttons render only
// after mount where the browser has BarcodeDetector, so no server-rendered HTML shows
// them, and no headless check can point a camera at a door jamb. Unverified until a
// phone does it.

import { loadEnv, openSession } from './lib/smoke-session'
import { checkVin } from '../src/lib/vin-check'
import { SCAN_FORMATS } from '../src/components/inventory/BarcodeScanner'
import { parseAddress } from '../src/lib/hd/address-parse'
import { readFileSync } from 'fs'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const results: boolean[] = []
const record = (step: string, ok: boolean, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  In intake  ${step}${detail ? '  -- ' + detail : ''}`)
}

;(async () => {
  console.log(`VERIFY intake  ${BASE}`)
  // The public worked example, its one-character misread, an O.
  const REAL = '1M8GDM9AXKP042788'  // NHTSA's public worked example - never a subscriber's VIN
  record('a real VIN passes; one wrong character fails the check digit; an O is refused',
    checkVin(REAL).ok && !checkVin('1M8GDM9AXKP042789').ok && !checkVin('1M8GDM9AXKPO42788').ok)
  record('a Code 39 label\'s leading I is dropped, not refused', checkVin('I' + REAL).ok && checkVin('I' + REAL).vin === REAL)

  const legacy = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'qr_code']
  record('the scanner keeps every format inventory scanning used, and adds code_39 + data_matrix',
    legacy.every(f => (SCAN_FORMATS as readonly string[]).includes(f)) && SCAN_FORMATS.includes('code_39') && SCAN_FORMATS.includes('data_matrix'), SCAN_FORMATS.join(','))
  const scanner = readFileSync('src/components/inventory/BarcodeScanner.tsx', 'utf8')
  record('a browser that refuses a format name falls back to the six inventory always used',
    /catch \{\s*detector = new window\.BarcodeDetector!\(\{ formats: \[\.\.\.LEGACY_FORMATS\] \}\)/.test(scanner) && /SCAN_FORMATS\.slice\(0, 6\)/.test(scanner))
  const inv = readFileSync('src/components/inventory/InventoryClient.tsx', 'utf8')
  record('inventory\'s scanner call is unchanged: same component, same props, default title',
    /<BarcodeScanner\s/.test(inv) && !/title=/.test(inv.slice(inv.indexOf('<BarcodeScanner'), inv.indexOf('<BarcodeScanner') + 200)))

  const a = parseAddress('4521 Main St Suite 200, Dallas, TX 75201')
  record('the LD customer form\'s address line splits into the fields (the HD parser)',
    a.address_line1 === '4521 Main St' && a.address_line2 === 'Suite 200' && a.city === 'Dallas' && a.state === 'TX' && a.zip === '75201', JSON.stringify(a))

  try {
    const { cookie } = await openSession(OWNER)
    const d = await fetch(`${BASE}/api/vin-decode/${REAL}`, { headers: { cookie } })
    const j = await d.json().catch(() => ({})) as { vehicle?: { make?: string; year?: string } }
    record('the VIN decode a scan fills from answers on the deployed site', d.ok && !!j.vehicle?.make, `${d.status} ${JSON.stringify(j).slice(0, 120)}`)
    const intel = await fetch(`${BASE}/intel`, { headers: { cookie }, redirect: 'manual' })
    record('/intel loads (the Scan VIN button sits on its customers tab)', intel.status === 200 && (await intel.text()).length > 1000, String(intel.status))
    // /inventory (the part scanner) is DETAILER-only by design; the smoke account is not
    // one, so the page answering with its redirect to /dashboard is the page working.
    const inv = await fetch(`${BASE}/inventory`, { headers: { cookie }, redirect: 'manual' })
    record('/inventory answers: a non-detailer is sent to /dashboard, as designed', [307, 308].includes(inv.status) && /\/dashboard/.test(inv.headers.get('location') ?? ''), `${inv.status} ${inv.headers.get('location')}`)
  } catch (e) {
    record('live checks ran', false, e instanceof Error ? e.message : String(e))
  }
  const pass = results.filter(Boolean).length
  console.log(`\nIn: ${pass} passed, ${results.length - pass} failed`)
  process.exit(results.length - pass ? 1 : 0)
})()
