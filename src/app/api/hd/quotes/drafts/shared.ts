import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { quoteDraftColumns } from '@/lib/hd/quote-draft'
import { readingsFromBody } from '@/lib/hd/unit-hours'
import { checkDiscountWrite } from '@/lib/hd/hd-discount'
import { checkDraftLinks } from '../../work-orders/drafts/links'

// Shared by the quote draft routes (lib/hd/quote-draft). The same access as the quote
// routes themselves.
export async function gate(): Promise<{ error: NextResponse } | { supabase: SupabaseClient; userId: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const ok = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!ok) return { error: NextResponse.json({ error: 'HD subscription required' }, { status: 403 }) }
  return { supabase, userId: user.id }
}

/**
 * The draft's columns from a form body, or the reason it cannot be held. A draft is
 * forgiving where the quote is strict: an unreadable reading or a discount that does not
 * add up is left off the DRAFT (the quote's own save refuses it, with the reason) rather
 * than costing the tech what they typed. A customer is the one thing it needs, and every
 * picked id must be the shop's own.
 */
export async function draftRow(supabase: SupabaseClient, userId: string, body: Record<string, unknown>):
  Promise<{ cols: Record<string, unknown> } | { error: string }> {
  const cols = quoteDraftColumns(body)
  if (typeof cols.customer_name !== 'string' || !cols.customer_name.trim()) return { error: 'A draft is saved once a customer is entered.' }
  const readings = readingsFromBody(cols)
  if ('error' in readings) { delete cols.unit_hours; delete cols.vehicle_odometer }
  else Object.assign(cols, readings.update)
  if (cols.discount != null && checkDiscountWrite(cols)) cols.discount = null
  const bad = await checkDraftLinks(supabase, userId, cols)
  if (bad) return { error: bad }
  if (cols.customer_id) {
    const { data } = await supabase.from('customers').select('id').eq('id', String(cols.customer_id)).eq('user_id', userId).maybeSingle()
    if (!data) return { error: 'That customer was not found in your customers.' }
  }
  return { cols }
}
