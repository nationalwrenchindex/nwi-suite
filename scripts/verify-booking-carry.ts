// VERIFY a booking carries into a document, against a DEPLOYED site.
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-booking-carry.ts
//
// Builds a SMOKE appointment for the smoke owner from one of its REAL customers and
// that customer's real vehicle (a jobs row, the shape the booking route writes), then:
//   * GET /api/jobs/<id>/carry returns that customer, contact details, vehicle,
//     service, the customer's own description, address and appointment.
//   * another shop's appointment is refused (404), and so is a signed-out caller.
//   * /work-orders/new?fromJob=<id> RENDERS with the description filled in and the
//     origin line shown; ?fromJob=<someone else's> renders a blank form with a notice.
//   * /financials?tab=invoices&fromJob=<id> loads (the invoice/quote fill happens in
//     the browser from the carry route asserted above).
//   * IN A REAL BROWSER (scripts/lib/headless): the "Start from this appointment" row
//     renders on the scheduler's Calendar card (the tab it opens on) and on My Jobs,
//     and the quote and invoice forms opened from the appointment render filled in -
//     customer, description - with the document's VIN box. The appointment is dated
//     TODAY for this, so the calendar's default day shows it.
// It does NOT post through the public booking page: that texts and emails real people.
// The matching rule the booking page now uses is tested by verify-customer-match.ts.
// The appointment is deleted in finally. Exit 1 on any failure.

import { loadEnv, openSession, visibleText } from './lib/smoke-session'
import { openBrowser } from './lib/headless'

loadEnv()
const BASE  = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const OWNER = process.env.SMOKE_OWNER_ID ?? '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const SUPA  = process.env.NEXT_PUBLIC_SUPABASE_URL!
const SVC   = process.env.SUPABASE_SERVICE_ROLE_KEY!
const SVC_H = { apikey: SVC, Authorization: `Bearer ${SVC}`, 'Content-Type': 'application/json' }
type Row = Record<string, unknown>

let pass = 0, fail = 0
function record(step: string, ok: boolean, detail = ''): boolean {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Bk booking carry  ${step}${detail ? '  -- ' + detail : ''}`)
  return ok
}
async function rest(q: string, init: RequestInit = {}): Promise<Row[]> {
  const r = await fetch(`${SUPA}/rest/v1/${q}`, { ...init, headers: { ...SVC_H, Prefer: 'return=representation' } })
  const j = await r.json().catch(() => null)
  if (!Array.isArray(j)) throw new Error(`REST ${q} -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`)
  return j as Row[]
}
const decode = (s: string) => s.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')

// The browser's own date - the calendar selects its local today.
const now = new Date()
const TODAY = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

;(async () => {
  console.log(`VERIFY booking carry  ${BASE}`)
  const { cookie } = await openSession(OWNER)
  const get = (path: string, auth = true) => fetch(`${BASE}${path}`, { headers: auth ? { cookie } : {} })
  let jobId: string | null = null
  try {
    // A real customer of the smoke owner who has a real vehicle.
    const veh = (await rest(`vehicles?select=id,year,make,model,customer_id,customers!inner(id,user_id,first_name,last_name,phone,email)&customers.user_id=eq.${OWNER}&make=not.is.null&limit=1`))[0]
    if (!record('a real customer with a vehicle exists on the smoke owner', !!veh)) return
    const cust = veh.customers as Row
    const COMPLAINT = 'SMOKE Bk - grinding from the front left when braking, worse in the rain'
    const ADDRESS   = 'SMOKE Bk 100 Test Lane, Winston-Salem, NC 27101'
    const job = (await rest('jobs', { method: 'POST', body: JSON.stringify({
      user_id: OWNER, customer_id: veh.customer_id, vehicle_id: veh.id,
      job_date: TODAY, job_time: '09:30', service_type: 'Brake Service', services: ['Brake Service'],
      status: 'scheduled', location_address: ADDRESS, notes: COMPLAINT,
    }) }))[0]
    jobId = String(job.id)

    const r = await get(`/api/jobs/${jobId}/carry`)
    const j = await r.json().catch(() => ({})) as Row
    const c = (j.carry ?? {}) as Row
    record('the carry route answers for the shop\'s own appointment', r.ok && !!j.carry, `-> ${r.status}`)
    record('it carries the customer and their contact details',
      c.customerId === veh.customer_id && c.customerName === [cust.first_name, cust.last_name].filter(Boolean).join(' ')
        && c.phone === (cust.phone ?? null) && c.email === (cust.email ?? null), JSON.stringify({ n: c.customerName, p: c.phone, e: c.email }))
    record('it carries the vehicle', c.vehicleId === veh.id && String(c.vehicleLabel ?? '').includes(String(veh.make)), String(c.vehicleLabel))
    record('it carries the service, the complaint, the address and the appointment',
      c.service === 'Brake Service' && c.complaint === COMPLAINT && c.address === ADDRESS && String(c.appointment ?? '').length > 0,
      JSON.stringify({ s: c.service, a: c.appointment }))
    const text = String(j.text ?? '')
    record('the description it opens with names all four', ['Service requested: Brake Service', COMPLAINT, ADDRESS, 'Appointment:'].every(x => text.includes(x)), text.replace(/\n/g, ' | '))

    const anon = await get(`/api/jobs/${jobId}/carry`, false)
    record('a signed-out caller is refused', anon.status === 401, `-> ${anon.status}`)
    const other = (await rest(`jobs?select=id&user_id=neq.${OWNER}&limit=1`))[0]
    if (other) {
      const o = await get(`/api/jobs/${other.id}/carry`)
      record('another shop\'s appointment is refused (404)', o.status === 404, `-> ${o.status}`)
    }

    const wo = await get(`/work-orders/new?fromJob=${jobId}`)
    const html = wo.ok ? decode(await wo.text()) : ''
    record('/work-orders/new?fromJob= renders with the description filled in',
      wo.ok && html.includes(COMPLAINT) && html.includes('Service requested: Brake Service'), wo.ok ? '' : `-> ${wo.status}`)
    record('and shows where it came from', html.includes('data-testid="booking-carry-origin"') && visibleText(html).includes('From Appointment'))
    if (other) {
      const wo2 = await get(`/work-orders/new?fromJob=${other.id}`)
      const h2 = wo2.ok ? await wo2.text() : ''
      record('another shop\'s appointment opens a blank work order with a notice, nothing of theirs',
        wo2.ok && h2.includes('data-testid="booking-carry-error"') && !h2.includes('data-testid="booking-carry-origin"'), wo2.ok ? '' : `-> ${wo2.status}`)
    }
    for (const tab of ['quotes', 'invoices']) {
      const f = await get(`/financials?tab=${tab}&fromJob=${jobId}`)
      record(`/financials?tab=${tab}&fromJob= loads`, f.ok, `-> ${f.status}`)
    }

    // ── In a browser: the control and the filled forms as a tech sees them ──
    const browser = await openBrowser(BASE, cookie).catch(e => { record('a headless browser opens', false, String(e)); return null })
    if (browser) {
      try {
        const ctl = `!!document.querySelector('[data-testid="booking-to-document"] a[href*="fromJob=${jobId}"]')`
        await browser.goto(`${BASE}/scheduler`)
        record('the Calendar tab (the scheduler\'s first view) shows "Start from this appointment" on the job card',
          !!(await browser.waitFor(ctl, 25000)) && !!(await browser.eval(`document.body.innerText.includes('Start from this appointment')`)))
        const links = await browser.eval<string[]>(`[...document.querySelectorAll('[data-testid="booking-to-document"] a[href*="fromJob=${jobId}"]')].map(a => a.textContent.trim())`)
        record('with Quote, Work order and Invoice', ['Quote', 'Work order', 'Invoice'].every(x => (links ?? []).includes(x)), JSON.stringify(links))
        await browser.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'My Jobs')?.click()`)
        record('the My Jobs card shows it too, without expanding the card', !!(await browser.waitFor(ctl, 25000)))

        for (const [tab, what] of [['quotes', 'quote'], ['invoices', 'invoice']] as const) {
          await browser.goto(`${BASE}/financials?tab=${tab}&fromJob=${jobId}`)
          const filled = await browser.waitFor<boolean>(`[...document.querySelectorAll('textarea, input')].some(e => (e.value || '').includes(${JSON.stringify(COMPLAINT)}))`, 25000)
          record(`the ${what} form opened from the appointment is filled with the customer's description`, !!filled)
          const name = await browser.waitFor<boolean>(`document.body.innerText.includes(${JSON.stringify(String(cust.first_name))})`, 15000)
          record(`and names the customer`, !!name, String(cust.first_name))
          const vin = await browser.eval<boolean>(`!!document.querySelector('[data-testid="doc-vin-input"]') && !!document.querySelector('[data-testid="doc-vin-button"]')`)
          record(`and has the VIN box with Decode on the ${what} form itself`, !!vin)
        }
      } finally { await browser.close() }
    }
  } catch (e) {
    record('the check ran to the end', false, e instanceof Error ? e.message : String(e))
  } finally {
    if (jobId) {
      await fetch(`${SUPA}/rest/v1/jobs?id=eq.${jobId}`, { method: 'DELETE', headers: SVC_H })
      const left = await rest(`jobs?select=id&id=eq.${jobId}`)
      record('the SMOKE appointment is deleted', left.length === 0, `${left.length} left`)
    }
    console.log(`\n  ${pass} passed, ${fail} failed`)
    process.exit(fail ? 1 : 0)
  }
})()
