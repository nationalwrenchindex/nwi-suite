import ViewBeacon from '@/components/shared/ViewBeacon'
import { notFound } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/service'
import { PARENTS } from '@/lib/segments/parent'
import { SEGMENT_SELECT, shapeSegments } from '@/lib/segments/select'
import SegmentApprovalClient from '@/components/shared/SegmentApprovalClient'
import { BRANDING_SELECT, resolveBranding, type BrandingSource } from '@/lib/branding'
import { publicDocumentMetadata } from '@/lib/public-metadata'
import { customerSegments } from '@/lib/customer-copy'
import { odometerLine } from '@/lib/odometer'
import { vehicleFromSnapshot } from '@/lib/unit-removal'

// Public. No auth, no AppNav — the token is the credential, same arrangement as
// /quote/[token] and /invoice/[token]. Read with the service client so no anon policy
// is needed on a table holding every shop's pricing.
export const dynamic = 'force-dynamic'

export async function generateMetadata(
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params
  const sc = createServiceClient()
  const { data } = await sc
    .from('work_orders')
    .select('work_order_number, user_id')
    .eq('public_token', token)
    .single()

  // The shop's name on the tab, not ours. Two queries rather than an embed: this
  // runs on a public route and a plain lookup cannot become ambiguous later.
  let businessName: string | null = null
  if (data?.user_id) {
    const { data: p } = await sc
      .from('profiles')
      .select('business_name, full_name')
      .eq('id', data.user_id as string)
      .single()
    businessName = (p?.business_name as string | null) || (p?.full_name as string | null) || null
  }

  return publicDocumentMetadata(
    data?.work_order_number ? `Approve work — ${data.work_order_number}` : 'Approve work',
    businessName,
  )
}

export default async function PublicWorkOrderPage({
  params,
}: {
  params: Promise<{ token: string }>
}) {
  const { token } = await params
  const sc = createServiceClient()

  const { data: woRow } = await sc
    .from('work_orders')
    .select(`
      id, work_order_number, po_number, job_description, user_id, customer_viewed_at,
      customer:customers(first_name, last_name),
      vehicle:vehicles(year, make, model),
      vehicle_year, vehicle_make, vehicle_model, vehicle_vin
    `)
    .eq('public_token', token)
    .single()

  if (!woRow) notFound()
  // A deleted vehicle still prints from the work order's own snapshot (lib/unit-removal).
  const wo = vehicleFromSnapshot(woRow)

  const [{ data: segRows }, { data: profile }] = await Promise.all([
    sc.from('work_order_segments')
      .select(SEGMENT_SELECT)
      .eq(PARENTS.ld.fkColumn, wo.id)
      .order('sequence', { ascending: true }),
    sc.from('profiles')
      // Through BRANDING_SELECT so this page gets the same logo and the same
      // full_name fallback every other customer-facing document already had. It
      // was reading business_name alone, so a subscriber who had uploaded a logo
      // saw it on their invoice and not on their approval page.
      .select(BRANDING_SELECT)
      .eq('id', wo.user_id as string)
      .single(),
  ])

  // Opens are counted by the ViewBeacon below, from the browser (lib/document-views,
  // migration 199) - the count and the first-open stamp in one place. A link preview
  // that fetches this page without running it is no longer recorded as the customer.

  // The odometer this work order recorded (migration 184), never the vehicle's current
  // mileage. Its own read, so a database without 184 loses the line, never the page.
  const { data: odoRow } = await sc
    .from('work_orders').select('mileage_at_service').eq('id', wo.id).maybeSingle()

  const customer = wo.customer as unknown as { first_name: string; last_name: string } | null
  const vehicle  = wo.vehicle  as unknown as { year: number | null; make: string; model: string } | null

  return (
    <div className="min-h-dvh bg-dark">
      <ViewBeacon url={`/api/work-orders/public/${token}/view`} />
      <SegmentApprovalClient
        token={token}
        apiBase="/api/work-orders/public"
        variant="ld"
        workOrder={{
          work_order_number: wo.work_order_number as string,
          po_number:         (wo.po_number as string | null) ?? null,
          job_description:   (wo.job_description as string | null) ?? null,
          customer_name:     customer ? `${customer.first_name} ${customer.last_name}`.trim() : null,
          vehicle_label:     vehicle ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ') : null,
          odometer_line:     odometerLine(odoRow as Record<string, unknown> | null),
        }}
        business={(() => {
          const b = resolveBranding(profile as BrandingSource | null)
          return { name: b.name, phone: b.phone, logoUrl: b.logoUrl }
        })()}
        initialSegments={customerSegments(shapeSegments(segRows))}
      />
    </div>
  )
}
