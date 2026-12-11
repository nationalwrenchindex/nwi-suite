import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { decodeVin } from '@/lib/vin-decode'

// ─── GET /api/vin-decode/[vin] ────────────────────────────────────────────────
// Vehicle identification for documents (HD and LD quotes, work orders, invoices):
// year, make, model, engine - nothing else. Any signed-in user; never public, so
// the NHTSA proxy cannot be used anonymously. Cached by VIN (lib/vin-decode).

type RouteContext = { params: Promise<{ vin: string }> }

export async function GET(_req: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { vin } = await params
  const r = await decodeVin(vin)
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({ vehicle: r.vehicle })
}
