import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { readKeepHistory, type UnitProduct } from '@/lib/unit-removal'
import { loadOwnedUnit, removeUnit, UnitRemovalError } from '@/lib/unit-removal-server'

/**
 * The one handler behind both remove routes (LD vehicles, HD units), so the two cannot
 * drift: signed in, keepHistory present and boolean (400 otherwise - never defaulted),
 * the unit this account's (404 otherwise), then lib/unit-removal-server.removeUnit.
 * A refusal is 409 with the reason; the counts come back with every answer.
 */
export async function handleUnitRemove(req: NextRequest, product: UnitProduct, id: string): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: unknown = null
  try { body = await req.json() } catch { /* handled below as missing */ }
  const keepHistory = readKeepHistory(body)
  if (keepHistory === null) {
    return NextResponse.json({ error: 'keepHistory is required: true to retire the unit and keep its history, false to delete it.' }, { status: 400 })
  }

  const svc  = createServiceClient()
  const unit = await loadOwnedUnit(svc, product, id, user.id)
  if (!unit) return NextResponse.json({ error: 'Unit not found' }, { status: 404 })

  try {
    const result = await removeUnit(svc, unit, user.id, keepHistory)
    if (result.action === 'refuse') return NextResponse.json({ ...result, error: result.reason }, { status: 409 })
    if (result.documents_intact === false) {
      return NextResponse.json({ ...result, error: 'The unit was deleted but a linked document could not be found afterwards. Contact support with this unit id.' }, { status: 500 })
    }
    return NextResponse.json(result)
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Could not remove the unit'
    console.error(`[unit-remove ${product}]`, id, msg)
    return NextResponse.json({ error: msg }, { status: e instanceof UnitRemovalError ? 409 : 500 })
  }
}
