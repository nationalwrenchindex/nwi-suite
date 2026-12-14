import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess } from '@/lib/hd-access'
import { decodeVin } from '@/lib/vin-decode'

// ─── HD truck VIN decode (NHTSA vPIC) ───────────────────────────────────────────
// Gated on HD access. Returns year / make / model / engine for the truck engine
// diagnostic tab. The decode itself is lib/vin-decode - the same one the
// documents use through /api/vin-decode.

type RouteContext = { params: Promise<{ vin: string }> }

export async function GET(_req: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = await checkHDAccess(user.id)
  if (!hasAccess) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })

  const { vin } = await params
  const r = await decodeVin(vin)
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({ vehicle: r.vehicle })
}
