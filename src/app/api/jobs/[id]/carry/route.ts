import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { bookingCarryText, bookingOriginLabel, readBookingCarry } from '@/lib/booking-carry'

// GET /api/jobs/[id]/carry - what a booking carries into a new quote or invoice
// (lib/booking-carry). Reads only; the document is created when the tech saves it.
type RouteContext = { params: Promise<{ id: string }> }

export async function GET(_req: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { id } = await params
  const carry = await readBookingCarry(supabase, user.id, id)
  if (!carry) return NextResponse.json({ error: 'Appointment not found' }, { status: 404 })
  return NextResponse.json({ carry, text: bookingCarryText(carry), origin: bookingOriginLabel(carry) })
}
