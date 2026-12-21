import { NextResponse, type NextRequest } from 'next/server'
import { recordHdQuoteAdjustments } from '@/lib/hd/quote-adjustments'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'

import { mintQuoteToken } from '@/lib/hd/quote-approval'
import { withoutMissing197 } from '@/lib/hd/procedures'
import { EDITABLE_QUOTE_STATUSES, isQuoteEditable, quoteEditUpdate, quoteLockReason } from '@/lib/hd/quote-edit'
import { isMissingReadingColumn, readingsFromBody, withoutMissingReadings } from '@/lib/hd/unit-hours'
import { checkDiscountWrite } from '@/lib/hd/hd-discount'
import { exemptionForWrite } from '@/lib/tax-exemption'
import { recordTermsSnapshot } from '@/lib/document-terms'
import { linkDocumentFleetAndUnit, type DocumentLinkInput } from '@/lib/hd/document-links'

export const dynamic = 'force-dynamic'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  const { data, error } = await supabase
    .from('hd_quotes')
    .select('*')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (error || !data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json({ quote: data })
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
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

  // THE PUBLIC TOKEN IS NEVER WRITTEN BY THIS ROUTE.
  //
  // This used to set `public_token: body.public_token ?? generateQuoteToken()` on every
  // PUT carrying status 'sent' - so any save of a sent quote that did not echo the token
  // back minted a NEW one and killed the link the customer already held, while the
  // comment above it claimed the opposite. The token is stripped from the body, and a
  // quote marked sent gets one through mintQuoteToken, which only fills an empty token
  // (compare-and-set) and never replaces a live one.
  //
  // THE TOKEN IS NOT EVEN IN THE ALLOW-LIST. quoteEditUpdate copies only the columns
  // the quote form sends (src/lib/hd/quote-edit.ts); public_token, quote_number,
  // user_id and the approval record cannot arrive through here at all.
  //
  // ONLY A DRAFT OR SENT QUOTE IS EDITED. An approved quote is what the customer agreed
  // to. The status is checked on the UPDATE itself (.in), not read first and trusted,
  // so a customer approving between the read and the write cannot be overwritten.
  const { data: current } = await supabase
    .from('hd_quotes')
    .select('status, fleet_account_id, unit_id, customer_name, customer_phone, customer_email, address_line1, address_line2, city, state, zip, unit_number, unit_manufacturer, unit_model, unit_year, unit_serial')
    .eq('id', id)
    .eq('user_id', user.id)
    // A draft (lib/hd/quote-draft) is written only through its own route.
    .eq('is_autosave', false)
    .maybeSingle()
  if (!current) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!isQuoteEditable(current.status)) {
    return NextResponse.json({ error: quoteLockReason(current.status), reason: 'locked' }, { status: 409 })
  }

  // Draft may become sent; sent stays sent. Nothing else is reachable from here -
  // approval and decline belong to the customer's link and the verbal-approval path.
  const status = current.status === 'sent' || body.status === 'sent' ? 'sent' : 'draft'
  let update: Record<string, unknown> = {
    ...quoteEditUpdate(body), status, updated_at: new Date().toISOString(),
  }
  // Migration 168: only a well-formed discount whose parts add up is written.
  const discountError = checkDiscountWrite(update)
  if (discountError) return NextResponse.json({ error: discountError }, { status: 400 })
  // Migration 198: the quote's tax exemption, priced by the form (its tax figures arrive
  // with it). Only a well-formed one is written: buckets plus a certificate number.
  if ('tax_exemption' in body) {
    const ex = exemptionForWrite(body.tax_exemption)
    if ('error' in ex) return NextResponse.json({ error: ex.error }, { status: 400 })
    update.tax_exemption = ex.value
  }
  // The readings at this service (179 + 183), parsed; an unreadable one is refused.
  const readings = readingsFromBody(body)
  if ('error' in readings) return NextResponse.json({ error: readings.error }, { status: 400 })
  Object.assign(update, readings.update)

  // THE CUSTOMER AND THE UNIT INTO INTEL HUB (lib/hd/document-links), on an edit that
  // touches them. What the edit left out is read off the quote, so a partial edit still
  // matches - and finds the account and unit the first save made, creating nothing new.
  let linkNotice: string | null = null
  const touches = ['customer_name', 'fleet_account_id', 'unit_id', 'unit_number', 'unit_manufacturer', 'unit_model', 'unit_serial', 'unit_year']
    .some(k => k in body)
  if (touches) {
    const doc = { ...(current as Record<string, unknown>), ...update } as DocumentLinkInput
    const links = await linkDocumentFleetAndUnit(supabase, user.id, {
      ...doc, company_name: typeof body.company_name === 'string' ? body.company_name : null,
    })
    update.fleet_account_id = links.fleet_account_id
    update.unit_id = links.unit_id
    linkNotice = links.notices.join(' ') || null
  }

  const write = (row: Record<string, unknown>) => supabase
    .from('hd_quotes')
    .update(row)
    .eq('id', id)
    .eq('user_id', user.id)
    .eq('is_autosave', false)
    .in('status', EDITABLE_QUOTE_STATUSES as unknown as string[])
    .select()
    .maybeSingle()

  let { data, error } = await write(update)
  // Migration 183 not applied: a blank reading drops its key; a typed one is refused.
  for (let i = 0; i < 2 && error && isMissingReadingColumn(error); i++) {
    const r = withoutMissingReadings(update, error)
    if ('error' in r) return NextResponse.json({ error: r.error }, { status: 409 })
    update = r.row
    ;({ data, error } = await write(update))
  }
  // Migration 197 not applied: an empty write-up drops its key; a typed one is refused.
  {
    const r = withoutMissing197(update, error)
    if (r && 'error' in r) return NextResponse.json({ error: r.error }, { status: 409 })
    if (r) {
      update = r.row
      ;({ data, error } = await write(update))
    }
  }
  // Migration 160 (tech_name) is applied by hand; the edit saves without the tech.
  if (error && /tech_name/i.test(error.message)) {
    console.error('[hd/quotes PUT] tech_name missing - run migration 160', error.message)
    const { tech_name: _t, ...withoutTech } = update
    void _t
    ;({ data, error } = await write(withoutTech))
  }

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) {
    // The status changed between the check and the write - the customer approved it.
    return NextResponse.json({ error: quoteLockReason('approved'), reason: 'locked' }, { status: 409 })
  }

  let quote = data as Record<string, unknown>
  // Marked sent from the form just now: record the shop's terms, as the send route
  // does. Only on that step - editing a quote that went out before migration 168 must
  // not give it terms the customer was never sent.
  if (current.status === 'draft' && quote?.status === 'sent') {
    await recordTermsSnapshot(supabase, 'hd_quotes', id, user.id)
  }

  if (quote?.status === 'sent' && !quote.public_token) {
    try {
      quote = { ...quote, public_token: await mintQuoteToken(id, user.id) }
    } catch (err) {
      // The edit is saved; only the link is missing, and Send issues it.
      console.error('[hd/quotes PUT] could not issue public_token:', err instanceof Error ? err.message : String(err))
    }
  }
  // Every AI labor figure the shop overrode on this save, once per line (lib/hd/quote-adjustments).
  const laborAdjustments = await recordHdQuoteAdjustments(supabase, user.id, quote)
  return NextResponse.json({ quote, unit_link_notice: linkNotice, labor_adjustments: laborAdjustments })
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  const { error } = await supabase
    .from('hd_quotes')
    .delete()
    .eq('id', id)
    .eq('user_id', user.id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ success: true })
}
