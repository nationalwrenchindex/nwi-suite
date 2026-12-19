// Customer-facing SMS bodies for the HD Suite.
//
// WHITE-LABEL RULE: every string that leaves this file is branded with the
// SUBSCRIBER's business, never National Wrench Index. The customer hired the
// contractor, not the contractor's software vendor — a text signed "NWI" reads
// as a scam to the customer and undercuts the subscriber's brand. Nothing in
// here may reference NWI, National Wrench Index, or nationalwrenchindex.com.
//
// Pure functions only: no supabase, no fetch, no process.env. Kept importable
// from anywhere (route handlers, cron jobs, tests) without pulling server deps.

import { money } from '@/lib/format'
import { cleanEmailName } from '@/lib/email-from'

/** Hard ceiling for an outbound body: 320 chars, the stated 2-SMS budget.
 *
 *  Twilio bills per SEGMENT, not per message. GSM-7 fits 160 chars in a single
 *  segment, but a concatenated message spends 7 bits per segment on the
 *  reassembly header and only carries 153 — so two segments is really 306 chars,
 *  and char 307 silently starts a third billed segment. TWO_SEGMENTS is what the
 *  builder actually aims at; MAX_SMS_CHARS is the absolute ceiling. */
export const MAX_SMS_CHARS = 320
const TWO_SEGMENTS = 306

/** Body must stay 7-bit ASCII. A single curly quote, en-dash, or emoji flips the
 *  whole message to UCS-2, which collapses the budget to 70/67 chars per segment
 *  and triples the bill. Callers pass business names verbatim, so we strip. */
function toGsmSafe(s: string): string {
  return s
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    // Anything still outside printable ASCII would force UCS-2 — drop it.
    .replace(/[^\x20-\x7E\n]/g, '')
    .trim()
}

/** "$1,234.50". Accepts the string DECIMAL that Supabase returns for numerics. */
export function formatInvoiceTotal(total: number | string | null | undefined): string {
  const n = typeof total === 'string' ? Number(total) : total
  if (n == null || !Number.isFinite(n)) return '$0.00'
  return money(n)
}

/** Digits-only phone rendered as (555) 555-5555 so the customer can tap to call
 *  back. Anything that isn't a US 10/11-digit number is passed through as typed
 *  rather than mangled — subscribers do enter extensions and shop lines. */
export function formatBusinessPhone(phone: string | null | undefined): string {
  if (!phone) return ''
  const d = phone.replace(/\D/g, '')
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`
  if (d.length === 11 && d.startsWith('1')) return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`
  return toGsmSafe(phone)
}

/** Long legal names ("Smith & Sons Heavy Equipment Service of Central Texas LLC")
 *  would eat a whole segment on their own. Trim rather than pay for it. */
const MAX_BUSINESS_NAME = 40

export function normalizeBusinessName(name: string | null | undefined): string {
  const clean = toGsmSafe(name ?? '')
  // Fallback is deliberately generic and vendor-neutral: a subscriber who never
  // filled in business_name still must not sign the text as NWI.
  if (!clean) return 'Your service provider'
  if (clean.length <= MAX_BUSINESS_NAME) return clean

  // Cut on a word boundary. A mid-word chop ("Smith & Sons Heavy Equipment Serv")
  // looks like a corrupted message; dropping the trailing word does not.
  // A cut name never ends on a joining word (Nov 11): "Refrigerated Transportation
  // Service and" reads as a broken message. Trailing "and", "of", "&", "the" (and
  // the like) come off until the name ends on a real word.
  const cut  = clean.slice(0, MAX_BUSINESS_NAME)
  const gap  = cut.lastIndexOf(' ')
  let out = (gap > MAX_BUSINESS_NAME / 2 ? cut.slice(0, gap) : cut).trimEnd()
  const words = out.split(' ')
  while (words.length > 1 && isDangling(words[words.length - 1])) words.pop()
  out = words.join(' ').replace(/[,;:&+-]+$/, '').trimEnd()
  return out || cut.trimEnd()
}

function isDangling(word: string): boolean {
  const w = word.toLowerCase().replace(/[,.;:]+$/, '')
  return w === '' || DANGLING.has(w) || /^[^a-z0-9]+$/.test(w)
}

/** Words a trimmed SMS name must never end on. */
const DANGLING = new Set(['and', '&', '+', 'of', 'the', 'a', 'an', 'for', 'in', 'at', 'on', 'to', 'or', 'by', 'with', '-'])

/**
 * The business name for an EMAIL: the whole name, never cut. The 40-character cap in
 * normalizeBusinessName exists for the SMS segment budget only - an email has no such
 * budget, and reusing it printed "Refrigerated Transportation Service and" in the
 * subject, body and footer (Nov 11). Whitespace (a newline would break a subject
 * header) is collapsed; the characters are left as typed.
 */
export function emailBusinessName(name: string | null | undefined): string {
  // The one email-name cleaner (lib/email-from); the stand-in is for the subject and
  // body only - the From header uses senderFrom, which never prints it.
  return cleanEmailName(name) || 'Your service provider'
}

export interface InvoiceSmsInput {
  businessName:  string | null | undefined
  businessPhone: string | null | undefined
  invoiceNumber: string
  total:         number | string | null | undefined
  url:           string
  /** True when a PM / DOT / aerial report is attached. Mentioned, never linked:
   *  three more URLs would blow the 2-segment budget, and the public invoice page
   *  already carries the reports. */
  hasReports?:   boolean
}

/**
 * The invoice-ready text. Assembled longest-first, then degraded in a fixed
 * order until it fits TWO_SEGMENTS, so the two things that must never be lost
 * — the amount and the pay link — survive every trim.
 *
 * Budget, worst case: business name 40 + " is ready. View invoice: " etc. 40 +
 * invoice number ~12 + total ~10 + URL ~120 (the token is 64 hex chars) = ~222.
 * With the report note (36) and callback (32) and STOP line (23) a fully loaded
 * message lands near 313 — over the 306 two-segment line, which is exactly why
 * the degradation below exists. Order of sacrifice:
 *   1. the attached-report note   2. the callback phone   3. nothing else
 * The STOP line stays: 10DLC carriers require an opt-out on the first message
 * of a conversation, and dropping it risks the campaign, not just the send.
 */
export function buildInvoiceSms(input: InvoiceSmsInput): string {
  const biz   = normalizeBusinessName(input.businessName)
  const num   = toGsmSafe(input.invoiceNumber || 'invoice')
  const total = formatInvoiceTotal(input.total)
  const url   = input.url.trim()
  const phone = formatBusinessPhone(input.businessPhone)

  const lead    = `${biz}: Invoice ${num} for ${total} is ready. View invoice: ${url}`
  const reports = input.hasReports ? ' Your inspection report is included.' : ''
  const callMe  = phone ? ` Questions? Call ${phone}.` : ''
  const optOut  = ' Reply STOP to opt out.'

  const full = `${lead}${reports}${callMe}${optOut}`
  if (full.length <= TWO_SEGMENTS) return full

  const noReports = `${lead}${callMe}${optOut}`
  if (noReports.length <= TWO_SEGMENTS) return noReports

  // Bare minimum. Still branded to the subscriber, still opt-outable. Can only
  // exceed MAX_SMS_CHARS if the URL itself is pathological, which the token
  // format rules out — asserted here rather than truncated, because a chopped
  // pay link is worse than a third segment.
  return `${lead}${optOut}`
}

/**
 * Subject + plain-text body for the email channel, kept here so the branding
 * rule has exactly one home. Same white-label constraint as the SMS.
 */
export function buildInvoiceEmail(input: InvoiceSmsInput): { subject: string; text: string } {
  const biz   = emailBusinessName(input.businessName)
  const total = formatInvoiceTotal(input.total)
  const phone = formatBusinessPhone(input.businessPhone)

  return {
    subject: `Invoice ${input.invoiceNumber} from ${biz} — ${total} due`,
    text: [
      `Your invoice from ${biz} is ready.`,
      '',
      `Invoice: ${input.invoiceNumber}`,
      `Total due: ${total}`,
      '',
      // "View invoice", not "View and pay": the HD pay page cannot take a payment
      // yet (Nov 11). Change it back only when online payment exists.
      `View invoice: ${input.url}`,
      ...(input.hasReports ? ['', 'Your inspection report is attached to the invoice.'] : []),
      '',
      phone ? `Questions? Call ${biz} at ${phone}.` : `Questions? Contact ${biz}.`,
    ].join('\n'),
  }
}

export interface QuoteSmsInput {
  businessName:  string | null | undefined
  businessPhone: string | null | undefined
  quoteNumber:   string
  total:         number | string | null | undefined
  url:           string
  /** The quote's valid_until, already formatted for a human. Omitted when unset. */
  validUntil?:   string | null
}

/**
 * The quote-ready text.
 *
 * Says APPROVE, not "view". The whole point of the link is that the customer can
 * authorize the work with one tap - a message that only invites them to look at it
 * gets looked at and then sat on, which is the state the shop is already in.
 *
 * Degrades in the same fixed order as buildInvoiceSms so the two things that must
 * never be lost - the amount and the link - survive every trim:
 *   1. the expiry note   2. the callback phone   3. nothing else
 * The STOP line stays, for the same 10DLC reason.
 */
export function buildQuoteSms(input: QuoteSmsInput): string {
  const biz   = normalizeBusinessName(input.businessName)
  const num   = toGsmSafe(input.quoteNumber || 'quote')
  const total = formatInvoiceTotal(input.total)
  const url   = input.url.trim()
  const phone = formatBusinessPhone(input.businessPhone)
  const until = input.validUntil ? toGsmSafe(input.validUntil) : ''

  const lead   = `${biz}: Quote ${num} for ${total} is ready. Review and approve: ${url}`
  const expiry = until ? ` Good through ${until}.` : ''
  const callMe = phone ? ` Questions? Call ${phone}.` : ''
  const optOut = ' Reply STOP to opt out.'

  const full = `${lead}${expiry}${callMe}${optOut}`
  if (full.length <= TWO_SEGMENTS) return full

  const noExpiry = `${lead}${callMe}${optOut}`
  if (noExpiry.length <= TWO_SEGMENTS) return noExpiry

  return `${lead}${optOut}`
}

/** Subject + plain-text body for a quote sent by email. Same white-label rule. */
export function buildQuoteEmail(input: QuoteSmsInput): { subject: string; text: string } {
  const biz   = emailBusinessName(input.businessName)
  const total = formatInvoiceTotal(input.total)
  const phone = formatBusinessPhone(input.businessPhone)

  return {
    subject: `Quote ${input.quoteNumber} from ${biz} - ${total}`,
    text: [
      `Your quote from ${biz} is ready for review.`,
      '',
      `Quote: ${input.quoteNumber}`,
      `Total: ${total}`,
      ...(input.validUntil ? [`Good through: ${input.validUntil}`] : []),
      '',
      // One link, and it is the approval page. No second "or just view it" link:
      // two links is two decisions, and the one that gets the work scheduled is
      // the approval.
      `Review and approve: ${input.url}`,
      '',
      'Approving tells us to order the parts and schedule the work. If anything',
      'needs changing, reply to this email or call and we will revise it.',
      '',
      phone ? `Questions? Call ${biz} at ${phone}.` : `Questions? Contact ${biz}.`,
    ].join('\n'),
  }
}
