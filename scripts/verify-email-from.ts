// verify-email-from.ts - the shop's name in the From header of every email a
// subscriber's CUSTOMER receives (lib/email-from, Dec 19, 2026).
//
//   npx tsx scripts/verify-email-from.ts
//
// 1. senderFrom formats: plain name, a name needing quotes, CR/LF injection, empty,
//    a stand-in, a 60-character name NOT cut.
// 2. EVERY send site in src/ - every file calling Resend's emails.send or nodemailer's
//    sendMail, found by scanning, not from a list - is classified, and every one that
//    reaches a CUSTOMER routes its From through senderFrom. A new send site fails this
//    until someone classifies it.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { senderFrom, bareAddress, cleanEmailName } from '../src/lib/email-from'
import { emailBusinessName, normalizeBusinessName } from '../src/lib/hd/sms-templates'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const A = 'invoices@nationalwrenchindex.com'

// 1. Formats.
check('a plain name: Display Name <address>', senderFrom('Smith Diesel Repair', A) === `Smith Diesel Repair <${A}>`, senderFrom('Smith Diesel Repair', A))
check('a name with a comma is quoted (one display name, not two addresses)',
  senderFrom('Smith, Jones & Co', A) === `"Smith, Jones & Co" <${A}>`, senderFrom('Smith, Jones & Co', A))
for (const ch of [';', ':', '<', '>', '@']) {
  const out = senderFrom(`Shop ${ch} One`, A)
  check(`a name with "${ch}" is quoted`, out.startsWith('"Shop ') && out.endsWith(`" <${A}>`), out)
}
check('a name with periods is quoted (W.R. Vernons)', senderFrom('W.R. Vernons', A) === `"W.R. Vernons" <${A}>`)
const inj = senderFrom('Evil Shop\r\nBcc: victim@example.com', A)
check('CR and LF are stripped: no header break', !/[\r\n]/.test(inj) && inj === `"Evil Shop Bcc: victim@example.com" <${A}>`, JSON.stringify(inj))
check('double quotes are stripped', senderFrom('The "Best" Shop', A) === `The Best Shop <${A}>`, senderFrom('The "Best" Shop', A))
check('whitespace is collapsed', senderFrom('  Big   Rig\tService  ', A) === `Big Rig Service <${A}>`)
check('empty gives the bare address', senderFrom('', A) === A && senderFrom(null, A) === A && senderFrom('  \r\n ', A) === A)
check('a stand-in is never a display name', ['Your service provider', 'Your Technician', 'your shop', 'Your service shop'].every(n => senderFrom(n, A) === A))
const long = 'Refrigerated Transportation Service and Repair of the Carolinas'.slice(0, 60)
check('a 60-character name is NOT truncated', long.length === 60 && senderFrom(long, A) === `${long} <${A}>`, senderFrom(long, A))
check('...where the SMS helper would cut it (that cap is the SMS budget only)', normalizeBusinessName(long).length < 60)
check('an address given as "Name <a@b>" is reduced to the bare address first',
  senderFrom('Shop', 'NWI <notifications@nationalwrenchindex.com>') === 'Shop <notifications@nationalwrenchindex.com>' && bareAddress('x@y.com') === 'x@y.com')
check('the subject/body helper is unchanged: whole name, stand-in when empty',
  emailBusinessName(long) === long && emailBusinessName('') === 'Your service provider' && emailBusinessName('A\nB') === 'A B')
check('one cleaner: emailBusinessName reads cleanEmailName',
  /cleanEmailName\(name\)/.test(readFileSync(join(__dirname, '../src/lib/hd/sms-templates.ts'), 'utf8')) && cleanEmailName(' a \n b ') === 'a b')

// 2. Every send site.
const ROOT = join(__dirname, '..')
const walk = (d: string): string[] => readdirSync(d).flatMap(n => {
  const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : []
})
const SENDS = /\.emails\.send\(|\.sendMail\(/
const sites = walk(join(ROOT, 'src')).filter(f => SENDS.test(readFileSync(f, 'utf8'))).map(f => relative(ROOT, f).replace(/\\/g, '/')).sort()

// How each is classed. CUSTOMER = a subscriber's customer receives it.
const CUSTOMER: Record<string, string> = {
  'src/app/api/hd/invoices/[id]/send/route.ts': 'HD invoice to the customer',
  'src/app/api/hd/quotes/[id]/send/route.ts': 'HD quote to the customer',
  'src/app/api/invoices/[id]/send/route.ts': 'LD invoice to the customer',
  'src/app/api/quotes/[id]/send/route.ts': 'LD quote to the customer',
  'src/lib/shared/customer-email.ts': 'LD work-order approval request (segments/send) to the customer',
  'src/lib/notifications.ts': 'booking confirmation, reminder, on-my-way, work started, job complete - to the customer (notifyMechanic, to the subscriber, passes no name)',
  'src/app/api/hd/fleet-accounts/[id]/managers/route.ts': "fleet-records login invite to the customer's fleet manager",
  'src/app/api/payments/[id]/receipt/route.ts': 'payment receipt to the customer (migration 203), LD and HD',
}
const INTERNAL: Record<string, string> = {
  'src/app/api/invoices/public/[token]/view/route.ts': 'tells the SUBSCRIBER their invoice was viewed',
  'src/app/api/quotes/public/[token]/respond/route.ts': 'tells the SUBSCRIBER their quote was answered',
  'src/lib/hd/pm-report-email.ts': "the PM report to the SUBSCRIBER's own address",
  'src/lib/email-alerts.ts': 'alerts to NWI (Brock)',
  'src/app/api/webhooks/brilliant-directories/route.ts': "NWI's own directory listing mail",
  'src/app/api/fleet-pro/members/route.ts': "NWI Fleet Pro member invite - NWI's product, NWI's customer",
  'src/app/api/fleet-pro/partner/accounts/[accountId]/invite/route.ts': "NWI Fleet Pro partner invite - NWI's product",
  'src/lib/fleet-pro/compliance-alert-email.ts': "NWI Fleet Pro compliance alerts to NWI's Fleet Pro customers",
  'src/lib/fleet-pro/pm-alert-email.ts': "NWI Fleet Pro PM alerts to NWI's Fleet Pro customers",
}
console.log(`\n  ${sites.length} send sites found:`)
for (const s of sites) console.log(`    ${CUSTOMER[s] ? 'CUSTOMER' : INTERNAL[s] ? 'internal' : 'UNCLASSED'}  ${s}  - ${CUSTOMER[s] ?? INTERNAL[s] ?? '?'}`)
const unclassed = sites.filter(s => !CUSTOMER[s] && !INTERNAL[s])
check('every send site in src/ is classified', unclassed.length === 0, unclassed.join(', '))
check('the scan finds them (it can fail)', sites.length >= 10 && Object.keys(CUSTOMER).every(s => sites.includes(s)), `${sites.length} found`)
for (const s of Object.keys(CUSTOMER)) {
  const src = readFileSync(join(ROOT, s), 'utf8')
  check(`${s}: From goes through senderFrom`, /senderFrom\(/.test(src) && !/from:\s+(?:INVOICE_FROM|QUOTE_FROM),/.test(src))
}
// The callers of the two shared senders pass the business name.
const seg = readFileSync(join(ROOT, 'src/app/api/work-orders/[id]/segments/send/route.ts'), 'utf8')
check('the segment approval send passes the business name', /sendCustomerEmail\([\s\S]{0,200}business_name/.test(seg))
const notes = readFileSync(join(ROOT, 'src/lib/notifications.ts'), 'utf8')
check('both customer notification sends pass the business name', (notes.match(/sendEmail\(email, subject, message, ctx\.business_name\)/g) ?? []).length === 2)
check('the subscriber notice (notifyMechanic) passes none', /sendEmail\(profile\.email as string, subject, message\)/.test(notes))
check('no "Your service provider" is put in a From header anywhere',
  sites.every(s => !/from:\s*[^,\n]*Your service provider/i.test(readFileSync(join(ROOT, s), 'utf8'))))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
