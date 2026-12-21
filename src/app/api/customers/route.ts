import { NextResponse, type NextRequest } from 'next/server'
import { findDuplicateCustomer, DEDUPE_MESSAGE } from '@/lib/customers/dedupe'
import { createClient } from '@/lib/supabase/server'

// Address is included so a picker can prefill it straight from the list rather than
// firing a second request per selection. Five short text columns; the list is already
// paged.
// company_name is returned as well as searched. A fleet customer's identity IS the
// company, and a picker that cannot display it shows a row with a person's name on it
// and leaves the tech guessing which "Mike" is the trucking firm.
const CUSTOMER_LIST_SELECT = `
  id, first_name, last_name, company_name, phone, email,
  address_line1, address_line2, city, state, zip,
  vehicles(id)
`

// ─── GET /api/customers ───────────────────────────────────────────────────────
// Query params: search, limit, offset
export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const sp     = request.nextUrl.searchParams
  const search = sp.get('search')?.trim()
  const limit  = Math.min(Number(sp.get('limit') ?? 100), 200)
  const offset = Number(sp.get('offset') ?? 0)

  let query = supabase
    .from('customers')
    .select(CUSTOMER_LIST_SELECT)
    .eq('user_id', user.id)
    // The vehicle count is of vehicles still in service; retired ones are off the books.
    .is('vehicles.retired_at', null)
    .order('last_name', { ascending: true })
    .range(offset, offset + limit - 1)
  // A retired customer (lib/customer-removal) is off every picker this list feeds.
  // ?retired=1 lists ONLY retired customers - the Intel Hub's Retired filter.
  query = sp.get('retired') === '1' ? query.not('retired_at', 'is', null) : query.is('retired_at', null)

  if (search) {
    // Search across name, COMPANY, phone, email.
    //
    // company_name was missing, and it is the field a heavy-duty customer is known by.
    // Proved on live data: "National Wrench Index" could not be found by typing
    // "National", and the fleet customers that did work only worked because the
    // company had been split across first/last ("SGA" / "Trucking LLC") by
    // logHDCustomer. A tech typing the name on the side of the truck got nothing.
    //
    // COMMAS AND PARENTHESES ARE STRIPPED from the term. PostgREST parses this
    // or() string itself - a comma starts a new condition and a parenthesis opens a
    // group - so searching "JRC Logistics, LLC" built a filter that is not the one
    // anybody intended. Stripping is right rather than escaping: these characters
    // carry no meaning in a name search.
    const safe = search.replace(/[(),*]/g, ' ').trim()
    if (safe) {
      query = query.or(
        `first_name.ilike.%${safe}%,last_name.ilike.%${safe}%,company_name.ilike.%${safe}%,phone.ilike.%${safe}%,email.ilike.%${safe}%`,
      )
    }
  }

  const { data, error } = await query

  if (error) {
    console.error('[GET /api/customers]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ customers: data ?? [] })
}

// ─── POST /api/customers ──────────────────────────────────────────────────────
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: Record<string, unknown>
  try { body = await request.json() }
  catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }

  if (!body.first_name || typeof body.first_name !== 'string')
    return NextResponse.json({ error: 'first_name is required' }, { status: 400 })
  // A surname may be empty: a customer who gives one name is stored as it, never with
  // an invented one (lib/customer-name). It must still be text - the column is NOT NULL.
  if (body.last_name === undefined || body.last_name === null) body.last_name = ''
  if (typeof body.last_name !== 'string')
    return NextResponse.json({ error: 'last_name must be text' }, { status: 400 })

  // ── Already on file? ──
  // This route inserted unconditionally, so every "+ New customer" minted a row
  // whether or not the shop already had that person. Production shows the cost: Josh
  // Johnston three times at one shop inside 32 minutes, Polk Sherrif three times
  // inside five. Matching rules are shared with logHDCustomer so the LD and HD paths
  // cannot disagree about who is the same person.
  const dup = await findDuplicateCustomer(supabase, user.id, body)
  if (dup) {
    const { data: existing } = await supabase
      .from('customers')
      .select('*')
      .eq('id', dup.id)
      .eq('user_id', user.id)
      .single()
    if (existing) {
      // 200, not 201: nothing was created. The reason is returned so the UI can say
      // what happened instead of appearing to ignore the button.
      return NextResponse.json({
        customer: existing,
        deduped:  true,
        reason:   dup.reason,
        message:  DEDUPE_MESSAGE[dup.reason],
      })
    }
    // The match vanished between the two reads. Fall through and insert rather than
    // fail a create over a race nobody can see.
  }

  const { data, error } = await supabase
    .from('customers')
    .insert({
      user_id:      user.id,
      first_name:   (body.first_name as string).trim(),
      last_name:    (body.last_name as string).trim(),
      // company_name WAS SILENTLY DROPPED HERE. The column has existed since
      // migration 067 and PUT /api/customers/[id] has always accepted it, but this
      // insert never did - so the only writer in the whole codebase was
      // logHDCustomer, as a side effect of saving an HD quote or invoice. A customer
      // added deliberately through Intel Hub could not carry the name on the side of
      // the truck, which is the name a heavy-duty customer is known by and the one
      // the HD quote picker now searches.
      company_name: typeof body.company_name === 'string' && body.company_name.trim()
        ? body.company_name.trim()
        : null,
      phone:        body.phone        ?? null,
      email:        body.email        ?? null,
      address_line1:body.address_line1 ?? null,
      address_line2:body.address_line2 ?? null,
      city:         body.city         ?? null,
      state:        body.state        ?? null,
      zip:          body.zip          ?? null,
      corp_address_line1: body.corp_address_line1 ?? null,
      corp_address_line2: body.corp_address_line2 ?? null,
      corp_city:    body.corp_city    ?? null,
      corp_state:   body.corp_state   ?? null,
      corp_zip:     body.corp_zip     ?? null,
      has_corp_address: body.has_corp_address ?? false,
      // No terms until someone sets them (Brock, Oct 25). This was 'net30', and with the
      // column default it gave 870 of 877 customers terms nobody agreed to.
      payment_terms: body.payment_terms || null,
      notes:        body.notes        ?? null,
    })
    .select('*')
    .single()

  if (error) {
    console.error('[POST /api/customers]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ customer: data }, { status: 201 })
}
