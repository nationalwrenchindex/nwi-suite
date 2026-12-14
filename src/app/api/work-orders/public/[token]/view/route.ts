// POST /api/work-orders/public/[token]/view - the LD work order approval page's mount
// beacon. No auth: the token is the credential. Counts one open (lib/document-views).
import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { recordCustomerView } from '@/lib/document-views'

export const dynamic = 'force-dynamic'

export async function POST(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const count = await recordCustomerView(createServiceClient(), 'work_orders', token)
  return NextResponse.json({ ok: count != null })
}
