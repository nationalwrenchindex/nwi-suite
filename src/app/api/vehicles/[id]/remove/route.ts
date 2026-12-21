import type { NextRequest } from 'next/server'
import { handleUnitRemove } from '@/lib/unit-removal-route'

// POST /api/vehicles/[id]/remove  { keepHistory: boolean }
// Retires or deletes an LD vehicle. Never deletes a work order, invoice or quote - see
// lib/unit-removal.ts. keepHistory is required; leaving it out is a 400, not a default.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return handleUnitRemove(req, 'ld', id)
}
