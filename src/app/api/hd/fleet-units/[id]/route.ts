import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { loadOwnedUnit, unitRemovalSummary } from '@/lib/unit-removal-server'

export const dynamic = 'force-dynamic'

// GET /api/hd/fleet-units/[id] - one unit, with what links to it, so the remove dialog
// can show the real counts before anything is pressed. Another account's unit is 404.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const svc  = createServiceClient()
  const unit = await loadOwnedUnit(svc, 'hd', id, user.id)
  if (!unit) return NextResponse.json({ error: 'Unit not found' }, { status: 404 })

  try {
    const removal = await unitRemovalSummary(svc, unit)
    return NextResponse.json({ unit: unit.row, removal })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not read the unit' }, { status: 500 })
  }
}
