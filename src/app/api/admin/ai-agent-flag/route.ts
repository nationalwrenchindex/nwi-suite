// POST /api/admin/ai-agent-flag - turn the AI agent on or off for one account
// (workstream 5, Dec 28; migration 203). Founder-only, exactly the work-orders-flag
// pattern: this app has no admin role, the check is an id comparison, and that is the
// whole gate. Nothing reads the flag yet (lib/ai-agent-enabled is for a later build).
//
// GET lists who has it on, for the admin screen.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { revalidatePath } from 'next/cache'

const FOUNDER_ID = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function founder(): Promise<boolean> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return !!user && user.id === FOUNDER_ID
}

export async function GET() {
  if (!(await founder())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const { data, error } = await createServiceClient().from('profiles').select('id, email, full_name').eq('ai_agent_enabled', true)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ enabled: data ?? [] })
}

export async function POST(request: NextRequest) {
  if (!(await founder())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  let body: { user_id?: string; enabled?: boolean }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }
  const userId = typeof body.user_id === 'string' ? body.user_id : ''
  if (!UUID.test(userId)) return NextResponse.json({ error: 'user_id required' }, { status: 400 })
  // Only a literal true turns it on. "yes", 1, a missing field: off.
  const enabled = body.enabled === true

  // Service client: this writes a profile that is not the caller's, which RLS exists to
  // prevent. The founder check above is what authorises it.
  const { data, error } = await createServiceClient()
    .from('profiles').update({ ai_agent_enabled: enabled }).eq('id', userId).select('id')
  if (error) {
    console.error('[admin/ai-agent-flag]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  if (!data?.length) return NextResponse.json({ error: 'No such account' }, { status: 404 })

  revalidatePath('/admin')
  return NextResponse.json({ ok: true, user_id: userId, enabled })
}
