import { withoutMissing197 } from '@/lib/hd/procedures'
import { recordHdQuoteAdjustments } from '@/lib/hd/quote-adjustments'
import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { logHDCustomer } from '@/lib/hd/customer-logging'
import { missingMigration142Column, withoutMigration142Columns } from '@/lib/migration-142'
import { isMissingTaxBreakdownColumn, withoutTaxBreakdown } from '@/lib/tax'
import { isMissingReadingColumn, readingsFromBody, withoutMissingReadings } from '@/lib/hd/unit-hours'
import { checkDiscountWrite } from '@/lib/hd/hd-discount'
import { exemptionForCreate } from '@/lib/hd/document-exemption'
import { recordTermsSnapshot } from '@/lib/document-terms'
import { addressFrom } from '@/lib/address'

import { generateQuoteToken } from '@/lib/hd/quote-approval'
import { linkDocumentFleetAndUnit, type DocumentLinkInput } from '@/lib/hd/document-links'

export const dynamic = 'force-dynamic'

/**
 * True when the write failed only because hd_quotes.customer_id is not there yet.
 *
 * Narrow on purpose, and separate from missingMigration142Column: that helper
 * leaves customer_id out of its strip list so an LD invoice cannot be orphaned by
 * a retry, which means this one table needs its own check.
 */
function isMissingHdQuoteCustomerId(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; message?: unknown }
  const text = String(e.message ?? '').toLowerCase()
  const looksMissing =
    text.includes('does not exist') ||
    text.includes('could not find') ||
    text.includes('schema cache') ||
    String(e.code ?? '') === 'PGRST204' ||
    String(e.code ?? '') === '42703'
  return looksMissing && text.includes('customer_id')
}

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  const { data, error } = await supabase
    .from('hd_quotes')
    .select('id, quote_number, customer_name, unit_manufacturer, unit_model, total, status, created_at, valid_until')
    .eq('user_id', user.id)
    // A draft (lib/hd/quote-draft) is not a quote: never listed, never in Financials.
    .eq('is_autosave', false)
    .order('created_at', { ascending: false })
    .limit(200)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ quotes: data })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  if (!body.customer_name) {
    return NextResponse.json({ error: 'customer_name required' }, { status: 400 })
  }

  // SAVING A DRAFT (lib/hd/quote-draft): the draft row itself becomes this quote and
  // takes its number now. Only a row that is still this shop's draft.
  const draftId = typeof body.draft_id === 'string' && body.draft_id ? body.draft_id : null
  delete body.draft_id
  delete body.is_autosave
  if (draftId) {
    const { data: draft } = await supabase.from('hd_quotes').select('id')
      .eq('id', draftId).eq('user_id', user.id).eq('is_autosave', true).maybeSingle()
    if (!draft) return NextResponse.json({ error: 'That draft was already saved or discarded.' }, { status: 409 })
  }

  // company_name is a customers-table field, not an hd_quotes column — pull it out
  // of the insert body and use it only for customer logging.
  //
  // customer_id USED TO BE DISCARDED HERE. hd_invoices got one in migration 118;
  // hd_quotes did not, so the route resolved a customer, returned the id to the
  // caller, and threw it away rather than storing it. A quote could not be found
  // from a customer record and the customer could not be corrected from the quote.
  // Migration 142 adds the column.
  const { company_name, customer_id: clientCustomerId, ...quoteBody } = body

  // Migration 168. The terms are recorded when the quote is SENT, never by the form.
  // A discount is stored only as a well-formed record whose parts add up.
  delete quoteBody.terms_snapshot
  const discountError = checkDiscountWrite(quoteBody)
  if (discountError) return NextResponse.json({ error: discountError }, { status: 400 })
  // The unit hours and odometer at this service (migrations 179 + 183), parsed; an
  // unreadable one is refused, never stored as blank.
  const readings = readingsFromBody(quoteBody)
  if ('error' in readings) return NextResponse.json({ error: readings.error }, { status: 400 })
  Object.assign(quoteBody, readings.update)

  const { count } = await supabase
    .from('hd_quotes')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id)

  const year = new Date().getFullYear()
  const seq = String((count ?? 0) + 1).padStart(4, '0')
  const quote_number = `Q-${year}-${seq}`

  // RESOLVED BEFORE THE INSERT, so the id can actually be written. It was after it.
  //
  // Still best-effort: wrapped, because a contacts failure must not cost the tech
  // the quote they just typed. A null customer_id is the old behaviour, which is
  // a quote that saves without a link rather than a quote that does not save.
  let customer_id: string | null = null
  try {
    customer_id = await logHDCustomer({
      userId:        user.id,
      customerName:  typeof body.customer_name  === 'string' ? body.customer_name  : null,
      customerPhone: typeof body.customer_phone === 'string' ? body.customer_phone : null,
      customerEmail: typeof body.customer_email === 'string' ? body.customer_email : null,
      companyName:   typeof company_name        === 'string' ? company_name        : null,
      // Carry the address onto the customer so the NEXT document for this customer
      // prefills it. Without this the prefill has nothing to read.
      address:       addressFrom(body),
    })
  } catch (err) {
    console.error('[hd/quotes] customer logging failed, saving the quote without a link:',
      err instanceof Error ? err.message : String(err))
  }
  // A caller that already knows the customer wins over the resolver — it had a real
  // selection, the resolver only had a name and a phone number to match on.
  const linkedCustomerId =
    (typeof clientCustomerId === 'string' && clientCustomerId) || customer_id || null

  // THE CUSTOMER AND THE UNIT INTO INTEL HUB (lib/hd/document-links). A typed customer
  // becomes this shop's fleet account (found by name first) and a typed unit becomes a
  // unit on it (found by number or serial first) - so the quote, and the work order and
  // invoice built from it, land on that unit's history. Never blocks the save.
  const links = await linkDocumentFleetAndUnit(supabase, user.id, {
    ...(quoteBody as DocumentLinkInput), company_name: typeof company_name === 'string' ? company_name : null,
  })

  // Migration 198: the exemption the form priced the quote under, checked (buckets
  // plus a certificate number) - lib/hd/document-exemption.
  const exemption = await exemptionForCreate(supabase, user.id, quoteBody,
    { fleet_account_id: links.fleet_account_id, customer_id: linkedCustomerId })
  if ('error' in exemption) return NextResponse.json({ error: exemption.error }, { status: 400 })
  delete quoteBody.tax_exemption

  let quoteRow: Record<string, unknown> = {
    ...quoteBody, user_id: user.id, quote_number, customer_id: linkedCustomerId,
    fleet_account_id: links.fleet_account_id, unit_id: links.unit_id,
    ...(exemption.value ? { tax_exemption: exemption.value } : {}),
  }

  // A draft is UPDATED into the quote - is_autosave going false is what makes the 202
  // trigger number it, and its date becomes today's. Anything else is inserted.
  const writeQuote = (row: Record<string, unknown>) => draftId
    ? supabase.from('hd_quotes')
        .update({ ...row, is_autosave: false, quote_number: null, created_at: new Date().toISOString() })
        .eq('id', draftId).eq('user_id', user.id).eq('is_autosave', true)
        .select().single()
    : supabase.from('hd_quotes').insert(row).select().single()

  let { data, error } = await writeQuote(quoteRow)

  // Migration 183 not applied: a blank reading drops its key and the quote saves; a
  // typed one is refused with the reason rather than silently lost. Twice, because
  // PostgREST names one missing column at a time.
  for (let i = 0; i < 2 && error && isMissingReadingColumn(error); i++) {
    const r = withoutMissingReadings(quoteRow, error)
    if ('error' in r) return NextResponse.json({ error: r.error }, { status: 409 })
    quoteRow = r.row
    ;({ data, error } = await writeQuote(quoteRow))
  }

  // Migration 197 not applied: an empty write-up drops its key; a typed one is refused.
  {
    const r = withoutMissing197(quoteRow, error)
    if (r && 'error' in r) return NextResponse.json({ error: r.error }, { status: 409 })
    if (r) {
      quoteRow = r.row
      ;({ data, error } = await writeQuote(quoteRow))
    }
  }

  // Migration 140 is applied by hand and a preview deploy runs against the same
  // database, so there is a window where this writes tax_breakdown and the column
  // does not exist yet. The quote is complete without it -- tax_amount and the total
  // are already correct -- so retry rather than cost the tech the quote they typed.
  if (error && isMissingTaxBreakdownColumn(error)) {
    console.error('[hd/quotes] tax_breakdown missing — run migration 140', error.message)
    ;({ data, error } = await writeQuote(withoutTaxBreakdown(quoteRow)))
  }

  // Migration 142 adds hd_quotes.customer_id and is applied by hand, so there is a
  // window where this writes a column that does not exist.
  //
  // customer_id IS STRIPPED EXPLICITLY, not through withoutMigration142Columns.
  // That helper deliberately leaves customer_id alone, because invoices.customer_id
  // and hd_invoices.customer_id have existed since migrations 001 and 118 and
  // stripping the name globally would orphan an LD invoice on any retry. hd_quotes
  // is the one table where the column really is new, so it is handled here.
  if (error && isMissingHdQuoteCustomerId(error)) {
    console.error('[hd/quotes] customer_id missing — run migration 142', error.message)
    const { customer_id: _drop, ...withoutLink } = withoutMigration142Columns(withoutTaxBreakdown(quoteRow))
    void _drop
    ;({ data, error } = await writeQuote(withoutLink))
  }

  // Migration 153 adds hd_quotes.customer_po_number, and the quote form now sends it.
  // Same hand-applied-migration window as the two retries above: the quote is complete
  // without the PO - every figure on it is correct - so it saves and loses the PO
  // rather than costing the tech the quote they just typed.
  if (error && /customer_po_number/i.test(error.message)) {
    console.error('[hd/quotes] customer_po_number missing - run migration 153', error.message)
    const { customer_po_number: _dropPo, ...withoutPo } = quoteRow as Record<string, unknown>
    void _dropPo
    ;({ data, error } = await writeQuote(withoutPo))
  }

  // Migration 158 adds hd_quotes.fleet_account_id and unit_id. Same hand-applied
  // window: the quote saves without the Intel Hub links rather than not saving.
  if (error && /fleet_account_id|unit_id/i.test(error.message)) {
    console.error('[hd/quotes] fleet_account_id/unit_id missing - run migration 158', error.message)
    const { fleet_account_id: _f, unit_id: _u, ...withoutLinks } = quoteRow as Record<string, unknown>
    void _f; void _u
    ;({ data, error } = await writeQuote(withoutLinks))
  }

  // Migration 160 adds hd_quotes.tech_name. The quote saves without the tech rather
  // than not saving; only the name is lost.
  if (error && /tech_name/i.test(error.message)) {
    console.error('[hd/quotes] tech_name missing - run migration 160', error.message)
    const { tech_name: _t, ...withoutTech } = quoteRow as Record<string, unknown>
    void _t
    ;({ data, error } = await writeQuote(withoutTech))
  }

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // A SENT quote needs a link the customer can open. Issued here rather than as a
  // separate step so the share link exists the moment the quote is sent, and the tech
  // never has to remember a second action.
  //
  // Tolerated if migration 153 has not been applied: the quote still saves, it simply
  // has no public link yet. Losing a quote the tech just typed over a missing column
  // would be the wrong trade - same reasoning as the costing-column retries above.
  let quote = data as Record<string, unknown> | null
  if (quote && quote.status === 'sent' && !quote.public_token) {
    const { data: tokened, error: tokenErr } = await supabase
      .from('hd_quotes')
      .update({ public_token: generateQuoteToken() })
      .eq('id', quote.id)
      .select()
      .single()
    if (tokenErr) {
      console.error('[hd/quotes POST] could not issue public_token - run migration 153:', tokenErr.message)
    } else if (tokened) {
      quote = tokened as Record<string, unknown>
    }
  }

  // Saved straight to sent: record the shop's terms now (migration 168), as the send
  // route does. Never fails the save.
  if (quote && quote.status === 'sent') {
    await recordTermsSnapshot(supabase, 'hd_quotes', String(quote.id), user.id)
  }

  // Every AI labor figure the shop overrode, with the unit (lib/hd/quote-adjustments).
  // Never 4a8c046f. Never fails the save.
  const laborAdjustments = await recordHdQuoteAdjustments(supabase, user.id, quote)

  // unit_link_notice: a customer or unit that could not be linked, said to the user.
  return NextResponse.json({ quote, customer_id: linkedCustomerId, unit_link_notice: links.notices.join(' ') || null, labor_adjustments: laborAdjustments }, { status: 201 })
}
