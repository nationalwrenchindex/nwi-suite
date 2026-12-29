// VERIFY: HD QuickWrench hand-offs carry part lines (Dec 30, 2026; lib/hd/handoff-parts).
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-hd-handoff-parts.ts
//
// Needs Chrome and puppeteer-core for section 4, which is deliberately not a project
// dependency (scripts/audit-contrast.ts): npm i --no-save puppeteer-core
//
// 1. Reading an answer's PARTS NEEDED, pure: quantity from parsePartQty (Qty 6 is 6, a set
//    is 1, nothing stated is 1); the reason stays in the description; a part number only
//    when the answer plainly gives one (labeled, or a TK / Carrier shape; 37- off); a brand
//    cross-reference is never taken as the number; "None" adds nothing.
// 2. No duplicates and never over a tech's edit (partLineKey, mergePartLines).
// 3. The work order: the exact body the scheduler sends after booking, through the real
//    PUT route on a SMOKE work order - the part line is stored with its quantity and reason,
//    cost unknown and price zero.
// 4. The quote and the invoice, in a browser: a real saved reefer answer (read from the
//    cache, PARTS NEEDED extended with a Qty 6 single-use part and an access part) is
//    restored on HD QuickWrench, Create Quote / Create Invoice is pressed, and the form that
//    opens shows each part once, with its quantity and its reason, at $0, with a Price
//    control; pricing the Qty 6 line multiplies by 6.
// Every row this creates is SMOKE-marked and deleted in finally.

import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { loadEnv, openSession } from './lib/smoke-session'
import { answerParts, handoffParts, partLineKey, mergePartLines } from '../src/lib/hd/handoff-parts'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA = process.env.NEXT_PUBLIC_SUPABASE_URL!, SVC = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
const CHROME = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const MARK = 'SMOKE'

let passed = 0, failed = 0
const check = (step: string, ok: boolean, detail = '') => {
  ok ? passed++ : failed++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${step}${detail ? '  -- ' + detail : ''}`)
}
const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const rest = async <T>(p: string): Promise<T[]> => (await fetch(`${SUPA}/rest/v1/${p}`, { headers: SVC_H })).json() as Promise<T[]>

const SEAL   = 'Spark plug tube seals (single-use, replaced whenever the valve cover comes off) — Qty 6'
const ACCESS = 'Upper intake manifold gasket set — needed to reach the rear bank'
const answerWith = (parts: string[]) => `ALARM MEANING:\nx\n\nPARTS NEEDED:\n${parts.join('\n')}\n\nSAFETY WARNINGS:\nDisconnect the battery.`

;(async () => {
  console.log(`VERIFY HD hand-off part lines  ${BASE}`)

  // ── 1. Reading an answer ─────────────────────────────────────────────────
  console.log('\n1. Reading PARTS NEEDED (lib/hd/handoff-parts answerParts)')
  {
    const ps = answerParts(answerWith([
      `- ${SEAL}`,
      ACCESS,
      'Thermo King Engine RPM Sensor (TK part number 41-9311)',
      '2. Oil filter 37-11-9959 — Qty: 2',
      'Fuel filter (Fleetguard FF5488) — verify part number with serial at dealer',
      'Valve cover gasket set — quantity 1 set',
      'Dielectric grease',
    ]))
    const by = (s: string) => ps.find(p => p.description.toLowerCase().includes(s.toLowerCase()))
    check('every listed part becomes a line', ps.length === 7, String(ps.length))
    check('"— Qty 6" is quantity 6, and the quantity comes out of the description', by('spark plug tube')?.quantity === 6 && !/qty/i.test(by('spark plug tube')!.description), JSON.stringify(by('spark plug tube')))
    check('the reason stays with the part', /single-use, replaced whenever the valve cover comes off/.test(by('spark plug tube')!.description) && /needed to reach the rear bank/.test(by('intake manifold')!.description))
    check('nothing stated is 1', by('intake manifold')?.quantity === 1 && by('dielectric')?.quantity === 1)
    check('"quantity 1 set" is 1 (a set is never multiplied by what is in it)', by('valve cover gasket')?.quantity === 1)
    check('a labeled number is the part number ("TK part number 41-9311")', by('rpm sensor')?.part_number === '41-9311', String(by('rpm sensor')?.part_number))
    check('a TK-shaped number is read, 37- comes off, Qty: 2 is 2', by('oil filter')?.part_number === '11-9959' && by('oil filter')?.quantity === 2, JSON.stringify(by('oil filter')))
    check('a brand cross-reference is not taken as the part number', by('fuel filter')?.part_number === '', String(by('fuel filter')?.part_number))
    check('"verify part number with serial" is never read as a number', !ps.some(p => /^with$|serial/i.test(p.part_number)))
    check('no part line ever carries a price', ps.every(p => !('unit_cost' in p)))
    check('"None" adds nothing; no PARTS NEEDED adds nothing; no answer adds nothing',
      answerParts(answerWith(['None.'])).length === 0 && answerParts('ALARM MEANING:\nx').length === 0 && answerParts(null).length === 0)
    check('a torque range is not a part number', answerParts(answerWith(['Valve cover bolts torque 18-22 ft-lbs']))[0]?.part_number === '')
  }

  // ── 2. Duplicates and the tech's edits ──────────────────────────────────
  console.log('\n2. No duplicates, never over a tech edit')
  {
    check('the same canonical number is the same part (37-11-9959 = 11-9959)',
      partLineKey({ part_number: '37-11-9959' }) === partLineKey({ part_number: '11-9959' }))
    check('no number: the same part NAME is the same part, whatever the reason says',
      partLineKey({ description: 'Valve cover gasket — replaced' }) === partLineKey({ description: 'Valve Cover Gasket (single-use)' }))
    check('different numbers are different parts', partLineKey({ part_number: '11-9959' }) !== partLineKey({ part_number: '11-9958' }))
    const two = handoffParts([
      answerWith(['Oil filter 11-9959 — Qty 1', ACCESS]),
      answerWith(['Engine oil filter (TK 37-11-9959) — Qty 2', 'Upper intake manifold gasket set — single-use']),
    ])
    check('across the diagnosis and a typed job, each part arrives once (first mention kept)',
      two.length === 2 && two[0].quantity === 1, JSON.stringify(two.map(p => [p.description, p.part_number, p.quantity])))
    type L = { id: string; type: string; description: string; part_number: string; quantity: number }
    const existing: L[] = [
      { id: 'a', type: 'labor', description: 'Replace oil filter', part_number: '', quantity: 1 },
      { id: 'b', type: 'parts', description: 'Oil filter - customer asked for two', part_number: '11-9959', quantity: 3 },
    ]
    const incoming: L[] = [
      { id: 'c', type: 'parts', description: 'Oil filter', part_number: '37-11-9959', quantity: 1 },
      { id: 'd', type: 'parts', description: ACCESS, part_number: '', quantity: 1 },
    ]
    const merged = mergePartLines(existing, incoming, l => l.type === 'parts')
    check('a part already on the document is not added a second time', merged.filter(l => partLineKey(l) === partLineKey({ part_number: '11-9959' }) && l.type === 'parts').length === 1)
    check('the tech\'s changed quantity and description stay exactly as he left them', merged[1] === existing[1] && merged[1].quantity === 3 && merged[1].description === 'Oil filter - customer asked for two')
    check('a new part is appended after the lines already there', merged.length === 3 && merged[2].id === 'd')
  }

  // ── Source: every hand-off and every destination ────────────────────────
  console.log('\n   The hand-offs and the destinations (source)')
  {
    const page = read('src/app/hd/quickwrench/page.tsx')
    check('QuickWrench: reefer, truck and trailer hand-offs all push the answers\' part lines',
      page.includes("...partLines(analysis, 'reefer'),") && page.includes("...partLines(truckAnalysis, 'truck'),") && page.includes("[...typed, ...partLines(null, 'trailer')]"))
    check('QuickWrench: a part line is type part, cost and amount zero, quantity and number from the answer',
      /type:\s+'part' as const,[\s\S]{0,400}part_number:\s+p\.part_number,\s+quantity:\s+p\.quantity,\s+unit_cost: 0, amount: 0, amount_max: 0,/.test(page))
    check('QuickWrench: no second quantity parser (handoff-parts uses parsePartQty)', read('src/lib/hd/handoff-parts.ts').includes("import { parsePartQty } from '@/lib/quickwrench-parts'"))
    const quote = read('src/app/hd/quotes/QuoteForm.tsx'), inv = read('src/app/hd/invoices/new/page.tsx'), cal = read('src/components/hd/HDCalendarClient.tsx')
    check('quote: a hand-off part becomes a parts line at zero, merged without duplicates', /filter\(li => li\.type === 'part'\)/.test(quote) && /mergePartLines\(/.test(quote))
    check('invoice: the same', /filter\(li => li\.type === 'part'\)/.test(inv) && /mergePartLines\(/.test(inv))
    check('work order: part lines go up with the labor, cost unknown and price zero',
      /type: 'part', description: p\.description, part_number: p\.part_number, quantity: p\.quantity,\s+unit_cost: null, unit_price: 0, markup_percent: null,/.test(cal))
    check('work order: a part line is never counted as labor or as job hours', /\.filter\(li => li\.type !== 'part'\)\s+\.map\(li => \(\{ description/.test(cal))
  }

  const woIds: string[] = []
  let browser: any = null
  let pageRef: any = null
  try {
    const session = await openSession(OWNER)
    const api = (method: string, path: string, body?: unknown) => fetch(`${BASE}${path}`, {
      method, headers: { cookie: session.cookie, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async r => ({ status: r.status, json: await r.json().catch(() => ({})) as Record<string, unknown> }))

    // ── 3. The work order ─────────────────────────────────────────────────
    console.log('\n3. Work order (the scheduler\'s exact body, the real PUT route)')
    const made = await api('POST', '/api/hd/work-orders', {
      scheduled_date: new Date().toISOString().slice(0, 10), customer_name: `${MARK} hd handoff parts`,
      unit_manufacturer: 'Thermo King', unit_model: 'Precedent S-610M',
    })
    const woId = String((made.json.work_order as Record<string, unknown> | undefined)?.id ?? '')
    if (woId) woIds.push(woId)
    check('a SMOKE work order is booked', made.status === 201 && !!woId, `${made.status} ${String(made.json.error ?? '')}`)
    const sealPart = answerParts(answerWith([SEAL]))[0]
    const put = await api('PUT', `/api/hd/work-orders/${woId}/line-items`, { line_items: [
      { type: 'labor', description: 'HD Diagnostic & Repair', part_number: '', quantity: 1.5, unit_cost: null, unit_price: 125, markup_percent: null },
      { type: 'part', description: sealPart.description, part_number: sealPart.part_number, quantity: sealPart.quantity, unit_cost: null, unit_price: 0, markup_percent: null },
    ] })
    check('the work order accepts the part line', put.status === 200, `${put.status} ${String(put.json.error ?? '')}`)
    const rows = await rest<Record<string, unknown>>(`hd_work_order_line_items?work_order_id=eq.${woId}&select=type,description,part_number,quantity,unit_cost,unit_price,total&order=sort_order`)
    const pr = rows.find(r => r.type === 'part')
    check('stored: quantity 6, the reason in the description, cost unknown, price and total zero',
      !!pr && Number(pr.quantity) === 6 && /single-use/.test(String(pr.description)) && pr.unit_cost === null && Number(pr.unit_price) === 0 && Number(pr.total) === 0, JSON.stringify(pr))
    check('the labor line is untouched beside it', rows.some(r => r.type === 'labor' && Number(r.total) === 187.5), JSON.stringify(rows.find(r => r.type === 'labor')))

    // ── 4. Quote and invoice, in a browser ────────────────────────────────
    console.log('\n4. Quote and invoice (Chrome, from a restored QuickWrench answer)')
    const req = createRequire(import.meta.url)
    let puppeteer: any
    try { puppeteer = req('puppeteer-core') } catch { /* reported below */ }
    if (!puppeteer) { check('puppeteer-core is installed (npm i --no-save puppeteer-core)', false); throw new Error('no puppeteer') }

    // A real reefer answer from the cache - its own PARTS NEEDED is "Thermo King Engine RPM
    // Sensor (TK part number 41-9311)" and "Dielectric grease" - with a Qty 6 single-use
    // part, an access part and a repeat of the sensor (to be dropped) added to that list.
    const real = (await rest<{ result_html: string }>(`hd_cached_diagnostics?select=result_html&cache_key=eq.${encodeURIComponent('reefer-Thermo King-Precedent S-610M-620')}`))[0]
    check('the fixture is a real cached reefer answer with a parts list', !!real && /PARTS NEEDED:/.test(real.result_html))
    const analysis = real.result_html
      .replace('PARTS NEEDED:\n', `PARTS NEEDED:\n${SEAL}\n${ACCESS}\n`)
      .replace('\nDielectric grease\n', '\nDielectric grease\nRPM sensor 41-9311 — Qty 1\n')

    browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
    const page = await browser.newPage()
    pageRef = page
    // tsx names the functions it compiles with an __name helper that does not exist in the page.
    await page.evaluateOnNewDocument('window.__name = function (f) { return f }')
    const host = new URL(BASE).hostname
    await page.setCookie(...session.cookie.split('; ').map((c: string) => {
      const i = c.indexOf('='); return { name: c.slice(0, i), value: c.slice(i + 1), domain: host, path: '/', secure: true }
    }))

    // A step that lands while the page is still navigating is retried, never skipped.
    const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
      for (let i = 0; ; i++) {
        try { return await fn() } catch (e) {
          if (i >= 4 || !/context was destroyed|detached|navigat/i.test((e as Error).message)) throw e
          await new Promise(r => setTimeout(r, 1500))
        }
      }
    }
    const handOff = async (button: string, landing: RegExp) => retry(async () => {
      await page.goto(`${BASE}/hd/quickwrench`, { waitUntil: 'networkidle2' })
      // The page reloads itself a few times as it opens; let it settle before writing to it.
      await new Promise(r => setTimeout(r, 6000))
      await page.waitForFunction(() => /quickwrench|reefer diagnostics/i.test(document.body.innerText), { timeout: 30000 })
      await page.evaluate((a: string) => {
        localStorage.removeItem('hd_last_quickwrench_result_dismissed')
        localStorage.removeItem('hd_guided_diagnostic_prefill')
        localStorage.setItem('hd_last_quickwrench_result', JSON.stringify({
          analysis: a, timestamp: new Date().toISOString(), manufacturer: 'Thermo King', model: 'Precedent S-610M', symptom: '',
        }))
      }, analysis)
      await page.reload({ waitUntil: 'networkidle2' })
      await new Promise(r => setTimeout(r, 6000))
      // Printed in capitals (CSS), which innerText keeps.
      await page.waitForFunction(() => /Resume last diagnostic/i.test(document.body.innerText), { timeout: 30000 })
      const clickText = async (re: RegExp) => page.evaluate((src: string) => {
        const r = new RegExp(src, 'i')
        const b = Array.from(document.querySelectorAll('button')).find(el => r.test(el.textContent ?? '') && (el as HTMLElement).offsetParent !== null) as HTMLElement | undefined
        if (b) b.click(); return !!b
      }, re.source)
      const resumed = await clickText(/Resume last diagnostic/)
      await new Promise(r => setTimeout(r, 1500))
      const pushed = await clickText(new RegExp(`^${button}$`))
      await page.waitForFunction((src: string) => new RegExp(src).test(location.pathname), { timeout: 30000 }, landing.source).catch(() => null)
      await page.waitForFunction(() => /Upper intake manifold gasket set/.test(document.body.innerText), { timeout: 30000 }).catch(() => null)
      return { resumed, pushed, path: await page.evaluate(() => location.pathname), text: await page.evaluate(() => document.body.innerText) as string }
    })

    const q = await handOff('Create Quote', /\/hd\/quotes\/new/)
    check('QuickWrench: the saved answer restores and Create Quote opens a new quote', q.resumed && q.pushed && /\/hd\/quotes\/new/.test(q.path), JSON.stringify({ resumed: q.resumed, pushed: q.pushed, path: q.path }))
    const count = (t: string, s: string) => t.split(s).length - 1
    check('quote: the access part arrives with its reason', q.text.includes(ACCESS))
    check('quote: the single-use part arrives with its reason and quantity 6',
      q.text.includes('Spark plug tube seals (single-use, replaced whenever the valve cover comes off)') && /\b6×/.test(q.text))
    check('quote: the sensor (41-9311) arrives once, though the answer lists it twice', count(q.text, 'Thermo King Engine RPM Sensor') === 1 && !q.text.includes('RPM sensor 41-9311'), `sensor x${count(q.text, 'Thermo King Engine RPM Sensor')}`)
    // The labor line's description is an input box, so it is read from the input, not the page text.
    const laborBoxes = await page.evaluate(() => (Array.from(document.querySelectorAll('input[aria-label="Labor description"]')) as HTMLInputElement[]).map(i => i.value))
    check('quote: the labor line still arrives', laborBoxes.some((v: string) => /HD Diagnostic & Repair/.test(v)), JSON.stringify(laborBoxes))
    const priceButtons = await page.$$('[data-testid="hd-quote-part-edit"]')
    check('quote: every part line has a Price control (4 parts)', priceButtons.length === 4, String(priceButtons.length))

    // Price the Qty 6 line: $5.40 cost, 0% markup -> $32.40.
    // Plain script text from here: nothing tsx compiled is sent to the page.
    const ROOT = "Array.from(document.querySelectorAll('h3')).find(function (h) { return /EDIT PARTS LINE/.test(h.textContent || '') })"
    const sealIdx = await page.evaluate("Array.from(document.querySelectorAll('[data-testid=\"hd-quote-part-edit\"]')).findIndex(function (b) { return /Spark plug tube seals/.test((b.parentElement && b.parentElement.textContent) || '') })") as number
    if (sealIdx >= 0) {
      // A plain DOM click: ElementHandle.click runs puppeteer's own code in a world tsx's helper never reaches.
      await page.evaluate(`(function () { var b = document.querySelectorAll('[data-testid="hd-quote-part-edit"]')[${sealIdx}]; if (b) b.click() })()`)
      await page.waitForFunction("/EDIT PARTS LINE/.test(document.body.innerText)", { timeout: 10000 }).catch(() => null)
      const qtyShown = await page.evaluate(`(function () { var h = ${ROOT}; var root = h && h.parentElement; return root ? Array.from(root.querySelectorAll('input[type="number"][min="1"]')).map(function (i) { return i.value }) : [] })()`) as string[]
      check('quote: Price opens the parts form on that line, quantity 6', qtyShown.includes('6'), JSON.stringify(qtyShown))
      await page.evaluate(`(function () {
        var h = ${ROOT}; var root = h && h.parentElement; if (!root) return
        var nums = Array.from(root.querySelectorAll('input[type="number"]'))
        var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        var pairs = [[nums.find(function (i) { return i.getAttribute('step') === '0.01' }), '5.40'], [nums.find(function (i) { return i.getAttribute('step') === '1' }), '0']]
        pairs.forEach(function (p) { if (!p[0]) return; setter.call(p[0], p[1]); p[0].dispatchEvent(new Event('input', { bubbles: true })) })
      })()`)
      await page.evaluate("(function () { var b = Array.from(document.querySelectorAll('button')).find(function (el) { return /^Save Line$/.test(el.textContent || '') }); if (b) b.click() })()")
      await new Promise(r => setTimeout(r, 800))
      const after = await page.evaluate('document.body.innerText') as string
      check('quote: priced at $5.40, the Qty 6 line totals $32.40, still one line, still with its reason',
        after.includes('$32.40') && count(after, 'Spark plug tube seals') === 1 && after.includes('single-use, replaced whenever'))
    } else check('quote: Price opens the parts form on the Qty 6 line', false, 'no Price control on that line')

    const iv = await handOff('Create Invoice', /\/hd\/invoices\/new/)
    check('QuickWrench: Create Invoice opens a new invoice', iv.pushed && /\/hd\/invoices\/new/.test(iv.path), iv.path)
    check('invoice: the parts arrive with their reasons, Qty 6 as 6, at $0.00, each once',
      iv.text.includes(ACCESS) && /6 × \$0\.00/.test(iv.text) && count(iv.text, 'Spark plug tube seals') === 1, iv.text.match(/6 × [^\n]*/)?.[0] ?? '')
    check('invoice: every part line has a Price control (4 parts)', (await page.$$('[data-testid="hd-invoice-part-edit"]')).length === 4)

    const drafts = await rest<{ id: string }>(`hd_quotes?select=id&user_id=eq.${OWNER}&created_at=gte.${new Date(Date.now() - 15 * 60_000).toISOString()}&complaint=like.*Precedent S-610M*`)
    check('nothing was saved: no quote draft was written by the browser check', drafts.length === 0, String(drafts.length))
  } catch (e) {
    let where = ''
    try { if (pageRef) where = ` at ${await pageRef.evaluate(() => location.pathname)}: ${String(await pageRef.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 300)}` } catch { /* the page itself is gone */ }
    if ((e as Error).message !== 'no puppeteer') check('the run completed', false, (e instanceof Error ? e.message : String(e)) + where + (process.env.DEBUG_STACK ? '\n' + (e as Error).stack : ''))
  } finally {
    if (browser) await browser.close().catch(() => null)
    for (const id of woIds) {
      await fetch(`${SUPA}/rest/v1/stock_allocation?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
      await fetch(`${SUPA}/rest/v1/hd_work_order_line_items?work_order_id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
      await fetch(`${SUPA}/rest/v1/hd_work_orders?id=eq.${id}`, { method: 'DELETE', headers: SVC_H })
    }
    // Booking with a typed customer name adds that customer to HD Intel Hub as a fleet
    // account (the auto-add) - so that row is this run's too.
    const NAME = encodeURIComponent(`${MARK} hd handoff parts`)
    await fetch(`${SUPA}/rest/v1/hd_fleet_accounts?user_id=eq.${OWNER}&fleet_name=eq.${NAME}`, { method: 'DELETE', headers: SVC_H })
    const left = await rest<{ id: string }>(`hd_work_orders?select=id&user_id=eq.${OWNER}&customer_name=eq.${NAME}`)
    const leftFleet = await rest<{ id: string }>(`hd_fleet_accounts?select=id&user_id=eq.${OWNER}&fleet_name=eq.${NAME}`)
    check(`cleanup: the SMOKE work order, its lines and the fleet account it auto-added are gone (${woIds.length} made)`, left.length === 0 && leftFleet.length === 0, `${left.length} ${leftFleet.length}`)
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
