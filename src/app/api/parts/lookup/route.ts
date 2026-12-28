// GET /api/parts/lookup?number=<part number>&kind=hd|ld
//
// What a tech gets on committing the PART # on a line: the catalog part, this shop's
// stock and cost, and the price to fill into an EMPTY line (lib/parts/lookup-price).
//
// THE SAME MATCH AS STOCK DEDUCTION. The number goes through resolvePartIds - the
// ledger's own normalizer, the one finalize uses - so a number that looks up here is the
// number that will come off the shelf. A superseded number is honored the way
// /api/parts/search does: through the one normalizer to its replacement, and the answer
// says so (superseded_from) - the line's own number is never rewritten here.
//
// NOT MATCHED, on purpose: a vendor 37- prefix. The ledger's normalizer keeps it, so a
// line typed 37-11-9959 deducts nothing at finalize; matching it here would show stock
// the line will never take. Reported Dec 28, not changed.
//
// READ ONLY. Nothing is written. The catalog is shared and read-only (148); stock is
// read through the user's own client, so row level security scopes it to this shop.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { resolvePartIds } from '@/lib/inventory/ledger'
import { partNumberSearchKeys } from '@/lib/parts/part-number'
import { loadDocumentDefaultsState } from '@/lib/document-defaults.server'
import { resolvePartPrice } from '@/lib/parts/lookup-price'

export const dynamic = 'force-dynamic'

const num = (v: unknown): number | null => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null)

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const number = (req.nextUrl.searchParams.get('number') ?? '').trim().slice(0, 60)
  const kind = req.nextUrl.searchParams.get('kind') === 'ld' ? 'ld' : 'hd'
  const none = { part_id: null, part_number: null, description: null, on_hand: null, last_cost: null, sell_price: null, markup_percent: null, found: 'none', resolved_price: null, price_source: null, superseded_from: null }
  if (!number) return NextResponse.json(none)

  let ids = await resolvePartIds(supabase, [number])
  let partId = [...ids.values()][0] ?? null
  let supersededFrom: string | null = null
  if (!partId) {
    const keys = partNumberSearchKeys(number)
    const { data: sup } = keys.length
      ? await supabase.from('part_supersession').select('old_number, new_number').in('old_number_normalized', keys).limit(1)
      : { data: [] as Array<{ old_number: string; new_number: string }> }
    if (sup?.[0]) {
      ids = await resolvePartIds(supabase, [String(sup[0].new_number)])
      partId = [...ids.values()][0] ?? null
      if (partId) supersededFrom = String(sup[0].old_number)
    }
  }
  if (!partId) return NextResponse.json(none)

  const [{ data: part }, { data: stock }] = await Promise.all([
    supabase.from('parts').select('id, part_number, description, part_type').eq('id', partId).maybeSingle(),
    supabase.from('inventory').select('on_hand, last_cost, sell_price, markup_percent, location_id, updated_at').eq('user_id', user.id).eq('part_id', partId),
  ])
  const rows = stock ?? []
  // One part may sit at several locations. Price and markup: the first location that
  // sets one (the shop's own figure); cost: the most recent receipt's.
  const byRecent = [...rows].sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
  const first = (k: 'sell_price' | 'markup_percent' | 'last_cost') => num(byRecent.find(r => num(r[k]) != null)?.[k])
  const onHand = rows.length ? rows.reduce((s, r) => s + Number(r.on_hand ?? 0), 0) : null
  const sellPrice = first('sell_price'), markupPercent = first('markup_percent'), lastCost = first('last_cost')

  // The shop default, honoring the third state: a failed read is null, never zero.
  let shopDefaultMarkup: number | null = null
  if (kind === 'hd') {
    const { data: prof, error } = await supabase.from('profiles').select('hd_parts_markup_percent').eq('id', user.id).maybeSingle()
    shopDefaultMarkup = error ? null : num(prof?.hd_parts_markup_percent)
  } else {
    const st = await loadDocumentDefaultsState(supabase, user.id)
    shopDefaultMarkup = st.failed || !st.defaults.markupSet ? null : st.defaults.markupPct
  }

  const price = rows.length ? resolvePartPrice({ sellPrice, markupPercent, lastCost, shopDefaultMarkup }) : { resolved_price: null, price_source: null }
  return NextResponse.json({
    part_id: partId,
    part_number: part?.part_number ?? null,
    description: (part?.description as string | null) ?? (part?.part_type as string | null) ?? null,
    on_hand: onHand,
    last_cost: lastCost,
    sell_price: sellPrice,
    markup_percent: markupPercent,
    found: rows.length ? 'inventory' : 'catalog',
    ...price,
    superseded_from: supersededFrom,
  })
}
