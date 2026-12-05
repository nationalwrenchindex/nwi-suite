import type { SupabaseClient } from '@supabase/supabase-js'
import { getServicesByBusinessType, MECHANIC_SERVICES } from '@/lib/scheduler'

// Which services a shop's PUBLIC booking page offers. One answer, read by the booking
// page, the public GET and the public POST, so what a customer sees and what the
// server accepts cannot disagree.
//
// The internal scheduler (BookJobTab, CustomersTab) deliberately does NOT use this: a
// shop may book a service internally that it does not advertise.

export const MECHANIC_BOOKING_SERVICES_TABLE = 'mechanic_booking_services'

export function isMechanicService(name: string): boolean {
  return (MECHANIC_SERVICES as readonly string[]).includes(name)
}

/**
 * The mechanic services this shop has turned OFF (migration 195). ABSENCE MEANS
 * OFFERED: no rows, no row for a service, or a read that fails (195 not applied yet)
 * all leave the service on, which is exactly the page as it was before 195.
 */
export async function hiddenMechanicServices(
  supabase: SupabaseClient,
  userId: string,
): Promise<Set<string>> {
  const { data, error } = await supabase
    .from(MECHANIC_BOOKING_SERVICES_TABLE)
    .select('service_name')
    .eq('user_id', userId)
    .eq('is_offered', false)
  if (error) {
    // 195 not applied is expected until Brock runs it; anything else is worth a line.
    if (error.code !== '42P01' && error.code !== 'PGRST205') console.warn('[booking-services] could not read mechanic_booking_services; offering every service:', error.message)
    return new Set()
  }
  return new Set((data ?? []).map((r: { service_name: string }) => r.service_name))
}

/** MECHANIC_SERVICES in its own order, minus what the shop turned off. */
export async function offeredMechanicServices(
  supabase: SupabaseClient,
  userId: string,
): Promise<string[]> {
  const hidden = await hiddenMechanicServices(supabase, userId)
  return MECHANIC_SERVICES.filter(s => !hidden.has(s))
}

/**
 * The detailer list, exactly as src/app/book/[techSlug]/page.tsx builds it: the
 * services with an is_offered pricing row, in DETAILER_SERVICES order, or every
 * detailer service when the shop has no offered row at all.
 */
export async function offeredDetailerServices(
  supabase: SupabaseClient,
  profileId: string,
): Promise<string[]> {
  const { data: pricingRows } = await supabase
    .from('detailer_service_pricing')
    .select('service_name')
    .eq('profile_id', profileId)
    .eq('is_offered', true)

  const all = [...getServicesByBusinessType('detailer')]
  if (pricingRows && pricingRows.length > 0) {
    const offeredSet = new Set(pricingRows.map((r: { service_name: string }) => r.service_name))
    return all.filter(s => offeredSet.has(s))
  }
  return all
}

/**
 * The public POST's check. `requested` is every service the booking names (services[]
 * when sent, otherwise the single service_type). Returns the first one this shop's page
 * does not offer, or null when every one is offered.
 */
export function firstRefusedService(requested: readonly string[], offered: readonly string[]): string | null {
  const ok = new Set(offered)
  for (const s of requested) if (!ok.has(s)) return s
  return null
}

/** The list a customer is offered on this shop's public booking page. */
export async function publicBookingServices(
  supabase: SupabaseClient,
  profileId: string,
  businessType: string | null | undefined,
): Promise<string[]> {
  return (businessType ?? 'mechanic') === 'detailer'
    ? offeredDetailerServices(supabase, profileId)
    : offeredMechanicServices(supabase, profileId)
}
