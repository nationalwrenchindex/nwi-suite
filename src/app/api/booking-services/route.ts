import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { MECHANIC_SERVICES } from '@/lib/scheduler'
import { MECHANIC_BOOKING_SERVICES_TABLE, isMechanicService } from '@/lib/booking-services'

// PUT - a mechanic shop's on/off choice for each service on its public booking page
// (migration 195). Body: { services: Array<{ service_name, is_offered }> }
//
// Names must come from MECHANIC_SERVICES: picking from the existing list is the whole
// feature, there are no custom services. Every service in MECHANIC_SERVICES gets a row,
// so the saved state is exactly what the screen showed. At least one must stay on, or
// the booking page would offer a customer nothing to book.
export async function PUT(req: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: profile } = await supabase
    .from('profiles')
    .select('business_type')
    .eq('id', user.id)
    .single()
  if ((profile?.business_type ?? 'mechanic') !== 'mechanic')
    return NextResponse.json({ error: 'Booking services are set here for mechanic accounts only' }, { status: 403 })

  let body: unknown
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const list = (body as { services?: unknown })?.services
  if (!Array.isArray(list)) return NextResponse.json({ error: 'services must be an array' }, { status: 400 })

  const chosen = new Map<string, boolean>()
  for (const r of list as Array<Record<string, unknown>>) {
    const name = typeof r?.service_name === 'string' ? r.service_name : ''
    if (!isMechanicService(name))
      return NextResponse.json({ error: `Unknown service: ${name || '(blank)'}` }, { status: 400 })
    chosen.set(name, r.is_offered !== false)
  }

  // A service the request left out stays offered - absence means offered.
  const now  = new Date().toISOString()
  const rows = MECHANIC_SERVICES.map(s => ({
    user_id:      user.id,
    service_name: s,
    is_offered:   chosen.get(s) ?? true,
    updated_at:   now,
  }))
  if (!rows.some(r => r.is_offered))
    return NextResponse.json({ error: 'Leave at least one service on, or customers have nothing to book.' }, { status: 400 })

  const { error } = await supabase
    .from(MECHANIC_BOOKING_SERVICES_TABLE)
    .upsert(rows, { onConflict: 'user_id,service_name' })

  if (error) {
    // 195 not applied yet: say so plainly rather than a raw PostgREST message.
    const missing = error.code === '42P01' || error.code === 'PGRST205'
    return NextResponse.json(
      { error: missing ? 'Booking services are not available yet - the database update has not been applied.' : error.message },
      { status: missing ? 503 : 500 },
    )
  }
  return NextResponse.json({ ok: true })
}
