// ─── Tax exemption on HD documents (migration 198) ─────────────────────────────
//
// The rule is LD's (lib/tax-exemption): the account's exemption is every new
// document's default, a document can override it, parts and labor stay separate
// buckets, and the certificate is copied onto the document. What is HD's own is HOW the
// tax moves - lib/hd/document-tax and lib/hd/carried-tax, never LD's document-money:
//
//   * A NEW document is priced under its settings with the exemption applied
//     (exemptSettings): an exempt bucket is computed untaxed and recorded taxed:false.
//   * A SAVED document carries its tax. When its exemption CHANGES, each bucket whose
//     terms change is re-taxed on its own stored base (shiftCarriedTax with no change in
//     base): an exempted bucket's carried tax comes off exactly, a lifted one is taxed
//     again at the shop's terms, and nothing else moves by a cent.
//
// The default comes from the document's fleet account (hd_fleet_accounts), else its
// customers row - both carry the 198 columns. A create request that does not send
// tax_exemption at all gets the account's; one that sends it (null included) is taken
// as sent, after the certificate check.

import { round2 } from '@/lib/billable-extras'
import { parseDiscount } from '@/lib/document-discount'
import { recordedTaxSettings, shiftCarriedTax } from '@/lib/hd/carried-tax'
import { parseBreakdown, type TaxSettings } from '@/lib/tax'
import {
  CUSTOMER_EXEMPTION_SELECT, customerExemption, exemptSettings, exemptionForWrite, parseExemption,
  type TaxExemption,
} from '@/lib/tax-exemption'

/** Settings with the exemption applied; `settings` itself when nothing is exempt. */
export function hdExemptSettings(
  settings: TaxSettings, exemption: TaxExemption | null,
  recorded: TaxExemption | null = null, shop: TaxSettings = settings,
): TaxSettings {
  return exemptSettings(settings, exemption, recorded, shop) ?? settings
}

/** Same buckets and certificate. `from` is bookkeeping, not a change of exemption. */
export function sameExemption(a: TaxExemption | null, b: TaxExemption | null): boolean {
  if (!a || !b) return !a && !b
  return a.parts === b.parts && a.labor === b.labor && a.certificate === b.certificate
}

/** Same buckets: only the certificate (or nothing) differs - no tax moves. */
function sameBuckets(a: TaxExemption | null, b: TaxExemption | null): boolean {
  return (a?.parts ?? false) === (b?.parts ?? false) && (a?.labor ?? false) === (b?.labor ?? false)
}

/**
 * The columns that move when a SAVED document's exemption changes, tax_exemption
 * included. `totalKey` names the document's total column (hd_quotes.total,
 * hd_work_orders.total_amount, hd_invoices.total). Empty when nothing changes.
 *
 * A document carrying no tax (a work order not priced yet) only records the exemption:
 * it is applied when the document is priced. A carried tax with no stored split has no
 * base to re-tax a bucket on; the exemption is recorded and the figure is left alone
 * (reported by `unpriced`) rather than guessed at.
 */
export function rebaseForExemption(
  doc: Record<string, unknown>,
  next: TaxExemption | null,
  shop: TaxSettings,
  totalKey: 'total' | 'total_amount',
): { update: Record<string, unknown>; unpriced: boolean } {
  const prev = parseExemption(doc.tax_exemption)
  if (sameExemption(prev, next)) return { update: {}, unpriced: false }
  const update: Record<string, unknown> = { tax_exemption: next }
  if (sameBuckets(prev, next)) return { update, unpriced: false }

  const carried = doc.tax_amount == null || doc.tax_amount === '' ? null : Number(doc.tax_amount)
  if (carried == null || !Number.isFinite(carried)) return { update, unpriced: false }
  const breakdown = parseBreakdown(doc.tax_breakdown)
  if (!breakdown) return { update, unpriced: true }

  const recorded = recordedTaxSettings(breakdown, shop)
  const after = hdExemptSettings(recorded, next, prev, shop)
  const baseOf = (b: NonNullable<typeof breakdown>) => ({
    parts: b.parts?.base ?? 0, labor: b.labor?.base ?? 0, services: b.services?.base ?? 0,
  })
  const shifted = shiftCarriedTax({ taxAmount: carried, breakdown }, baseOf(breakdown), baseOf(breakdown), recorded, after)
  const delta = round2(shifted.taxAmount - carried)
  update.tax_amount = shifted.taxAmount
  update.tax_breakdown = shifted.breakdown
  const total = doc[totalKey] == null || doc[totalKey] === '' ? null : Number(doc[totalKey])
  if (total != null && Number.isFinite(total)) update[totalKey] = round2(total + delta)

  const d = parseDiscount(doc.discount)
  if (d && d.pre_tax_breakdown) {
    const pre = shiftCarriedTax(
      { taxAmount: d.tax_before, breakdown: d.pre_tax_breakdown },
      baseOf(d.pre_tax_breakdown), baseOf(d.pre_tax_breakdown), recorded, after,
    )
    update.discount = { ...d, tax_before: pre.taxAmount, pre_tax_breakdown: pre.breakdown }
  }
  return { update, unpriced: false }
}

type Db = {
  from: (t: string) => {
    select: (c: string) => {
      eq: (k: string, v: string) => { eq: (k: string, v: string) => { maybeSingle: () => PromiseLike<{ data: unknown; error: unknown }> } }
    }
  }
}

/** The exemption of the document's account: its fleet account, else its customer. */
export async function accountExemption(
  supabase: unknown, userId: string,
  link: { fleet_account_id?: unknown; customer_id?: unknown },
): Promise<TaxExemption | null> {
  const db = supabase as Db
  const read = async (table: string, id: unknown) => {
    if (typeof id !== 'string' || !id) return null
    const { data, error } = await db.from(table).select(CUSTOMER_EXEMPTION_SELECT).eq('id', id).eq('user_id', userId).maybeSingle()
    return error ? null : customerExemption(data as Record<string, unknown> | null)
  }
  return (await read('hd_fleet_accounts', link.fleet_account_id)) ?? (await read('customers', link.customer_id))
}

/**
 * The exemption a CREATE writes: what the body sent (checked), else the account's
 * default. `{ error }` for an exemption with no certificate.
 *
 * The default is applied ONLY to a document that arrives with no tax figure (a work
 * order, priced later under its exemption). A quote or invoice whose browser already
 * figured its tax must say what it figured it under - the forms always send
 * tax_exemption - because an exemption added here would disagree with a stored tax that
 * was computed without it.
 */
export async function exemptionForCreate(
  supabase: unknown, userId: string, body: Record<string, unknown>,
  link: { fleet_account_id?: unknown; customer_id?: unknown },
): Promise<{ value: TaxExemption | null } | { error: string }> {
  if ('tax_exemption' in body) return exemptionForWrite(body.tax_exemption)
  if (body.tax_amount != null && body.tax_amount !== '') return { value: null }
  return { value: await accountExemption(supabase, userId, link) }
}

/** What the customer's copy may carry of an exemption: the buckets and the certificate. */
export function printedExemption(v: unknown): { parts: boolean; labor: boolean; certificate: string } | null {
  const e = parseExemption(v)
  return e ? { parts: e.parts, labor: e.labor, certificate: e.certificate } : null
}
