// GET /api/hd/account-exemption?fleet_account_id=...&customer_id=...
//
// The tax exemption (migration 198) of the account an HD document is being written for:
// its fleet account's, else its customers row's. The HD quote and invoice forms read it
// when the tech picks the customer, as the document's default (lib/hd/document-exemption).
// Only this shop's own accounts: the read is scoped by user_id.

import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { accountExemption } from '@/lib/hd/document-exemption'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const ok = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!ok) return NextResponse.json({ error: 'HD subscription required' }, { status: 403 })
  const sp = req.nextUrl.searchParams
  const exemption = await accountExemption(supabase, user.id, {
    fleet_account_id: sp.get('fleet_account_id') ?? undefined,
    customer_id: sp.get('customer_id') ?? undefined,
  })
  return NextResponse.json({ exemption })
}
