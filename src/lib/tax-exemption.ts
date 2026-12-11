// ─── Tax exemption: the customer's default, the document's override ──────────
//
// Migration 198. Two levels:
//
//   CUSTOMER  customers / hd_fleet_accounts .tax_exempt_parts, .tax_exempt_labor,
//             .tax_exempt_certificate. Set once; every NEW quote, work order and
//             invoice for that customer starts exempt.
//   DOCUMENT  <document>.tax_exemption jsonb, null = not exempt. Starts from the
//             customer's default and can be changed on one document without touching
//             the account. The certificate is COPIED onto the document, so the reason
//             one invoice was not taxed survives the customer's certificate changing.
//
// PARTS AND LABOR STAY SEPARATE. Which of them is taxable varies by state and by job
// type, so an exemption names its buckets and the document's tax is still computed and
// recorded per bucket (lib/tax computeTax, tax_breakdown). Nothing here collapses a
// document into one taxable amount.
//
// THE CERTIFICATE IS REQUIRED. A yes/no is not what an auditor asks for. An exemption
// with no certificate number is refused here and by 198's CHECK constraints.
//
// HOW IT PRICES. An exemption is applied to the TaxSettings a document is priced under
// (exemptSettings): an exempt bucket is priced untaxed, so computeTax records it
// taxed:false. LIFTING an exemption is the one case "recorded values beat current
// settings" must not win: the recorded taxed:false was the exemption's doing, not the
// shop's terms, so a lifted bucket goes back to the shop's current setting.

import type { TaxSettings } from '@/lib/tax'

export interface TaxExemption {
  parts:       boolean
  labor:       boolean
  /** The exemption certificate number. Required. */
  certificate: string
  /** Where it came from: the customer's default, or set on this document. */
  from:        'customer' | 'document'
}

/** The customer columns (198), as read off customers or hd_fleet_accounts. */
export interface CustomerExemptionColumns {
  tax_exempt_parts?:       unknown
  tax_exempt_labor?:       unknown
  tax_exempt_certificate?: unknown
}

export const CUSTOMER_EXEMPTION_SELECT = 'tax_exempt_parts, tax_exempt_labor, tax_exempt_certificate'

const cert = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** A stored tax_exemption value, or null when absent, malformed or exempt on nothing. */
export function parseExemption(v: unknown): TaxExemption | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  const parts = o.parts === true
  const labor = o.labor === true
  const c = cert(o.certificate)
  if (!(parts || labor) || !c) return null
  return { parts, labor, certificate: c, from: o.from === 'customer' ? 'customer' : 'document' }
}

/** The customer's default exemption, or null when the customer is not exempt. */
export function customerExemption(row: CustomerExemptionColumns | null | undefined): TaxExemption | null {
  if (!row) return null
  return parseExemption({
    parts: row.tax_exempt_parts === true, labor: row.tax_exempt_labor === true,
    certificate: row.tax_exempt_certificate, from: 'customer',
  })
}

/**
 * Checks what a form is about to store. Returns the value to write (null = not exempt)
 * or a readable error. An exemption on anything needs a certificate number.
 */
export function exemptionForWrite(input: unknown): { value: TaxExemption | null } | { error: string } {
  if (input === null || input === undefined || input === false) return { value: null }
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'tax_exemption must be an object or null.' }
  const o = input as Record<string, unknown>
  const parts = o.parts === true, labor = o.labor === true
  if (!parts && !labor) return { value: null }
  if (!cert(o.certificate)) return { error: 'A tax exemption needs the exemption certificate number.' }
  return { value: parseExemption({ ...o, parts, labor }) }
}

/** The customer columns from a form body, or an error. Only keys that were sent. */
export function customerExemptionForWrite(body: Record<string, unknown>):
  { update: Record<string, unknown> } | { error: string } {
  const sent = 'tax_exempt_parts' in body || 'tax_exempt_labor' in body || 'tax_exempt_certificate' in body
  if (!sent) return { update: {} }
  const parts = body.tax_exempt_parts === true
  const labor = body.tax_exempt_labor === true
  const c = cert(body.tax_exempt_certificate)
  if ((parts || labor) && !c) return { error: 'A tax-exempt customer needs the exemption certificate number.' }
  return { update: { tax_exempt_parts: parts, tax_exempt_labor: labor, tax_exempt_certificate: c || null } }
}

/**
 * The settings a document is priced under, with its exemption applied, bucket by bucket.
 *
 *   exemption  what the document is exempt on now (null = nothing)
 *   recorded   what it was exempt on when last stored (null = nothing)
 *   shop       the shop's current settings, for a bucket whose exemption was LIFTED
 *
 * Returns null only when `settings` is null and nothing is exempt (a legacy single-rate
 * document, priced as it always was). An exemption on a legacy document needs buckets,
 * so it is priced on the shop's settings with the exempt bucket untaxed.
 */
export function exemptSettings(
  settings: TaxSettings | null,
  exemption: TaxExemption | null,
  recorded: TaxExemption | null,
  shop: TaxSettings | null,
): TaxSettings | null {
  if (!exemption && !recorded) return settings
  const base = settings ?? shop
  if (!base) return null
  const out: TaxSettings = { ...base }
  for (const k of ['parts', 'labor'] as const) {
    const flag = k === 'parts' ? 'tax_parts' : 'tax_labor'
    const rate = k === 'parts' ? 'tax_rate_parts' : 'tax_rate_labor'
    if (exemption?.[k]) {
      out[flag] = false
    } else if (recorded?.[k] && shop) {
      out[flag] = shop[flag]
      out[rate] = shop[rate]
    }
  }
  return out
}

/** One line for a customer-facing document, or null. */
export function exemptionPrintLine(e: TaxExemption | null): string | null {
  if (!e) return null
  const what = e.parts && e.labor ? 'parts and labor' : e.parts ? 'parts' : 'labor'
  return `Tax exempt (${what}) - certificate ${e.certificate}`
}

/** True when a write failed only because migration 198 has not been applied. */
export function isMissing198Column(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const m = String((error as { message?: unknown }).message ?? '').toLowerCase()
  return (m.includes('tax_exemption') || m.includes('tax_exempt_')) &&
    (m.includes('does not exist') || m.includes('could not find') || m.includes('schema cache'))
}

export const MIGRATION_198_MESSAGE =
  'Tax exemption cannot be saved yet: migration 198 has not been applied. Nothing was changed.'
