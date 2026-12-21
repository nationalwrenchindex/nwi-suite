import type { NextRequest } from 'next/server'
import { handleUnitRemove } from '@/lib/unit-removal-route'

export const dynamic = 'force-dynamic'

// POST /api/hd/fleet-units/[id]/remove  { keepHistory: boolean }
// Retires (active = false) or deletes an HD unit. Never deletes a work order, invoice
// or quote - see lib/unit-removal.ts. keepHistory is required; missing is a 400.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return handleUnitRemove(req, 'hd', id)
}
