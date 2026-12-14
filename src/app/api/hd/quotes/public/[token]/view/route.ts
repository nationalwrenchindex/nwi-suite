// POST /api/hd/quotes/public/[token]/view - the approval page's mount beacon. No auth:
// the token is the credential. Counts one open (lib/document-views, migration 199).
import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { recordCustomerView } from '@/lib/document-views'

export const dynamic = 'force-dynamic'

export async function POST(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const count = await recordCustomerView(createServiceClient(), 'hd_quotes', token)
  // Nothing about the quote comes back: the page already has what it shows.
  return NextResponse.json({ ok: count != null })
}
