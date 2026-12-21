import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { loadOwnedCustomer, customerRemovalSummary, removeCustomer } from '@/lib/customer-removal-server'
import { customerExemptionForWrite, isMissing198Column, MIGRATION_198_MESSAGE } from '@/lib/tax-exemption'

type RouteContext = { params: Promise<{ id: string }> }

const CUSTOMER_FULL_SELECT = `
  *,
  vehicles(
    *,
    service_history(*),
    jobs(id, job_date, service_type, services, status, estimated_duration_minutes)
  )
`

// ─── GET /api/customers/[id] ──────────────────────────────────────────────────
// Returns customer with all vehicles + full service history, ordered by date desc
export async function GET(req: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params

  // Every job form picks its vehicle from this list, so a retired vehicle is left out.
  // The Intel Hub asks for them (?include_retired=1) to show its Retired filter.
  let customerQuery = supabase
    .from('customers')
    .select(CUSTOMER_FULL_SELECT)
    .eq('id', id)
    .eq('user_id', user.id)
  if (req.nextUrl.searchParams.get('include_retired') !== '1') customerQuery = customerQuery.is('vehicles.retired_at', null)
  const { data, error } = await customerQuery.single()

  if (error || !data) {
    return NextResponse.json({ error: 'Customer not found' }, { status: 404 })
  }

  // Sort service history and jobs newest-first per vehicle
  if (data.vehicles) {
    data.vehicles = data.vehicles.map((v: { service_history?: { service_date: string }[]; jobs?: { job_date: string }[] }) => ({
      ...v,
      service_history: (v.service_history ?? []).sort(
        (a: { service_date: string }, b: { service_date: string }) =>
          new Date(b.service_date).getTime() - new Date(a.service_date).getTime(),
      ),
      jobs: (v.jobs ?? []).sort(
        (a: { job_date: string }, b: { job_date: string }) =>
          new Date(b.job_date).getTime() - new Date(a.job_date).getTime(),
      ),
    }))
  }

  return NextResponse.json({ customer: data })
}

// ─── PUT /api/customers/[id] ──────────────────────────────────────────────────
export async function PUT(request: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params

  let body: Record<string, unknown>
  try { body = await request.json() }
  catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }

  // Strip server-managed fields
  const { id: _id, user_id: _uid, created_at: _ca, updated_at: _ua, vehicles: _v, ...updateData } =
    body as Record<string, unknown>

  if (Object.keys(updateData).length === 0)
    return NextResponse.json({ error: 'No updatable fields provided' }, { status: 400 })

  // TAX EXEMPTION (migration 198): parts and labor separately, and never without the
  // certificate number. Only when the form sent the keys; normalised, never passed raw.
  const exempt = customerExemptionForWrite(updateData)
  if ('error' in exempt) return NextResponse.json({ error: exempt.error }, { status: 422 })
  delete updateData.tax_exempt_parts; delete updateData.tax_exempt_labor; delete updateData.tax_exempt_certificate
  Object.assign(updateData, exempt.update)

  const { data, error } = await supabase
    .from('customers')
    .update(updateData)
    .eq('id', id)
    .eq('user_id', user.id)
    .select('*')
    .single()

  // Before 198 is applied: setting an exemption is refused readably, never dropped.
  if (error && isMissing198Column(error)) {
    return NextResponse.json({ error: MIGRATION_198_MESSAGE }, { status: 409 })
  }
  if (error) {
    console.error('[PUT /api/customers/[id]]', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (!data) return NextResponse.json({ error: 'Customer not found' }, { status: 404 })

  return NextResponse.json({ customer: data })
}

// ─── DELETE /api/customers/[id] ───────────────────────────────────────────────
// This used to delete the row outright - and with it, by CASCADE, every vehicle and
// its service history. It now goes through the one customer-removal rule
// (lib/customer-removal.ts): it deletes ONLY a customer with nothing on file, and
// answers 409 with the counts otherwise. Retiring is POST /api/customers/[id]/remove.
export async function DELETE(_req: NextRequest, { params }: RouteContext) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const svc = createServiceClient()
  const c   = await loadOwnedCustomer(svc, 'ld', id, user.id)
  if (!c) return NextResponse.json({ error: 'Customer not found' }, { status: 404 })

  try {
    const summary = await customerRemovalSummary(svc, c)
    if (summary.action !== 'delete') {
      return NextResponse.json({ ...summary, error: summary.action === 'retire' ? `Not deleted. ${summary.reason}` : summary.reason }, { status: 409 })
    }
    await removeCustomer(svc, c, user.id)
  } catch (e) {
    console.error('[DELETE /api/customers/[id]]', e)
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not delete the customer' }, { status: 500 })
  }

  return NextResponse.json({ success: true })
}
