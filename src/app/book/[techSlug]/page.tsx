import { notFound } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/service'
import BookingClient from '@/components/booking/BookingClient'
import { getServicesByBusinessType } from '@/lib/scheduler'
import { offeredMechanicServices } from '@/lib/booking-services'
import { BRANDING_SELECT, resolveBranding, type BrandingSource } from '@/lib/branding'
import { publicPageMetadata } from '@/lib/public-metadata'

type PageProps = {
  params:       Promise<{ techSlug: string }>
  searchParams: Promise<{ step?: string }>
}

export const dynamic = 'force-dynamic'

// This page had no metadata of its own, so it fell all the way back to the root
// layout's default -- a customer booking with a white-label shop got a tab that
// said 'National Wrench Index™' and nothing about the shop they were booking.
//
// Indexable on purpose, unlike the token documents: this is the one public page a
// subscriber actively wants found.
export async function generateMetadata({ params }: PageProps) {
  const { techSlug } = await params
  const { data } = await createServiceClient()
    .from('profiles')
    .select('business_name, full_name')
    .eq('slug', techSlug)
    .single()
  const name = (data?.business_name as string | null) || (data?.full_name as string | null) || null
  return publicPageMetadata('Book a Job', name)
}

export default async function BookingPage({ params, searchParams }: PageProps) {
  const { techSlug } = await params
  const { step: stepParam } = await searchParams
  const parsed      = parseInt(stepParam ?? '1')
  const supabase    = createServiceClient()

  const { data: profile } = await supabase
    .from('profiles')
    // BRANDING_SELECT carries business_name, full_name, phone and both logo
    // columns, so the header can resolve through the shared branding helper.
    .select(`id, profession_type, service_area_description, working_hours, offer_mpi_on_booking, business_type, ${BRANDING_SELECT}`)
    .eq('slug', techSlug)
    .single()

  if (!profile) notFound()

  const p            = profile as Record<string, unknown>
  const businessType = (p.business_type as string) ?? 'mechanic'
  const isDetailer   = businessType === 'detailer'

  // Logo when the subscriber uploaded one, business name in text when not.
  // phone is dropped deliberately: profiles.phone is the technician's
  // notification number, and this page is public — the header showed no phone
  // before and should not start now.
  const branding = { ...resolveBranding(profile as BrandingSource), phone: null }

  // For detailers, try to fetch their custom offered services; fall back to defaults
  let services: string[]
  if (isDetailer) {
    const { data: pricingRows } = await supabase
      .from('detailer_service_pricing')
      .select('service_name')
      .eq('profile_id', profile.id)
      .eq('is_offered', true)

    if (pricingRows && pricingRows.length > 0) {
      // Preserve DETAILER_SERVICES order, keep only offered ones
      const offeredSet = new Set(pricingRows.map((r: { service_name: string }) => r.service_name))
      const allServices = [...getServicesByBusinessType('detailer')]
      services = allServices.filter(s => offeredSet.has(s))
    } else {
      services = [...getServicesByBusinessType('detailer')]
    }
  } else {
    // The shop's own choice (migration 195). No setting means every service, as before.
    services = await offeredMechanicServices(supabase, profile.id)
  }

  // Detailer flow has 5 steps (adds vehicle category); mechanic has 4
  const maxSteps    = isDetailer ? 5 : 4
  const initialStep = parsed >= 1 && parsed <= maxSteps ? parsed : 1

  return (
    <div className="min-h-dvh bg-dark">
      <BookingClient
        techSlug={techSlug}
        businessType={businessType}
        profile={{
          business_name:            profile.business_name   ?? null,
          full_name:                profile.full_name       ?? null,
          profession_type:          profile.profession_type ?? null,
          service_area_description: (profile.service_area_description as string | null) ?? null,
          working_hours:            (profile.working_hours  as Record<string, { enabled: boolean; open: string; close: string }> | null) ?? null,
          business_logo_url:        (p.business_logo_url   as string | null) ?? null,
        }}
        branding={branding}
        services={services}
        offerMpi={!!(p.offer_mpi_on_booking)}
        initialStep={initialStep}
      />
    </div>
  )
}
