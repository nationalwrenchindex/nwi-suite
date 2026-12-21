import type { NextRequest } from 'next/server'
import { handleCustomerRemove } from '@/lib/customer-removal-server'

export const dynamic = 'force-dynamic'

// GET  - what is on file for an HD customer (fleet account), and what removing it would do.
// POST - delete it when nothing is on file, retire it otherwise. Never touches its
//        vehicles/units or documents - see lib/customer-removal.ts. Another account's is 404.
type Ctx = { params: Promise<{ id: string }> }
export async function GET(req: NextRequest, { params }: Ctx)  { return handleCustomerRemove(req, 'hd', (await params).id) }
export async function POST(req: NextRequest, { params }: Ctx) { return handleCustomerRemove(req, 'hd', (await params).id) }
