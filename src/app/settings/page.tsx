import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import AppNav from '@/components/layout/AppNav'
import SettingsClient from '@/components/settings/SettingsClient'
import ThemeToggle from '@/components/layout/ThemeToggle'
import { hasQuickWrenchAccess } from '@/lib/subscription'
import { TERMS_PROFILE_SELECT_164 } from '@/lib/document-terms'
import { LD_SERVICE_CALL_SELECT } from '@/lib/service-call'
import type { PricingRow } from '@/components/detailer/DetailerPricingEditor'
import Link from 'next/link'

export const metadata = { title: 'Settings — National Wrench Index Suite™' }

export default async function SettingsPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  async function signOut() {
    'use server'
    const supabase = await createClient()
    await supabase.auth.signOut()
    redirect('/login')
  }

  // Split in two so migration 142 cannot take the whole Settings page down with
  // it. Selecting a column that does not exist is a 400, and this page is the only
  // way to fix anything — losing it to an unapplied migration is the worst possible
  // failure mode, and it is the same bug class as Settings falling off the nav.
  const PROFILE_BASE =
    'full_name, business_name, slug, share_sms_template, share_email_subject, share_email_body, ' +
    'default_payment_instructions, average_mpg, fuel_type, offer_mpi_on_booking, default_labor_rate, ' +
    'default_parts_markup_percent, default_tax_percent, business_type, bill_consumables_separately, ' +
    'phone, sms_booking_notifications_enabled, business_logo_url, city, state, work_orders_enabled'
  const PROFILE_143 =
    'default_payment_terms, address_line1, address_line2, zip'
  const PROFILE_142 =
    'bill_travel, travel_rate_per_hour, bill_mileage, mileage_rate_per_mile, ' +
    'bill_shop_supplies, shop_supplies_percent, shop_supplies_cap'

  const [{ data: profile }, hasQW, { data: pricingRows }, { data: adjPresets }, { data: listing }] = await Promise.all([
    (async () => {
      // 164 (the terms block) first; without it, the page loads exactly as before.
      const with164 = await supabase
        .from('profiles')
        .select(`${PROFILE_BASE}, ${PROFILE_142}, ${PROFILE_143}, ${TERMS_PROFILE_SELECT_164}`)
        .eq('id', user.id)
        .single()
      if (!with164.error) return with164
      const full = await supabase
        .from('profiles')
        .select(`${PROFILE_BASE}, ${PROFILE_142}, ${PROFILE_143}`)
        .eq('id', user.id)
        .single()
      if (!full.error) return full
      // 142 or 143 not applied yet. Try 142 alone, then neither. Everything else
      // on this page keeps working either way.
      const partial = await supabase
        .from('profiles')
        .select(`${PROFILE_BASE}, ${PROFILE_142}`)
        .eq('id', user.id)
        .single()
      if (!partial.error) return partial
      return supabase.from('profiles').select(PROFILE_BASE).eq('id', user.id).single()
    })(),
    hasQuickWrenchAccess(user.id),
    supabase
      .from('detailer_service_pricing')
      .select('service_name, vehicle_category, base_price, estimated_hours, is_offered')
      .eq('profile_id', user.id),
    supabase
      .from('detailer_adjustment_presets')
      .select('id, user_id, name, price_cents, sort_order, created_at')
      .eq('user_id', user.id)
      .order('sort_order', { ascending: true }),
    // Resolves to { data: null } if migration 076 hasn't been applied yet, which
    // just renders the card as "not yet listed".
    supabase
      .from('directory_listings')
      .select('id')
      .eq('profile_id', user.id)
      .eq('status', 'created')
      .maybeSingle(),
  ])

  // The service call fee (migration 180), on its own so a database without it loses
  // that card's fee options and nothing else. Null tells the card 180 is not applied.
  const callRes = await supabase.from('profiles').select(LD_SERVICE_CALL_SELECT).eq('id', user.id).maybeSingle()
  const callRow = callRes.error ? null : (callRes.data as Record<string, unknown> | null)
  const initialServiceCall = callRow ? {
    bill_service_call: callRow.bill_service_call === true,
    service_call_fee:  callRow.service_call_fee == null ? null : Number(callRow.service_call_fee),
    service_call_tax:  callRow.service_call_tax === 'none' ? 'none' as const : 'labor' as const,
  } : null

  // Mechanic booking-page services (migration 195), on their own like the service call
  // above. Null tells the section 195 is not applied; no rows means every service on.
  const bookingSvcRes = await supabase
    .from('mechanic_booking_services')
    .select('service_name, is_offered')
    .eq('user_id', user.id)
  const initialHiddenBookingServices = bookingSvcRes.error
    ? null
    : (bookingSvcRes.data ?? [])
        .filter((r: { is_offered: boolean }) => r.is_offered === false)
        .map((r: { service_name: string }) => r.service_name)

  // Redirect to onboarding ONLY when setup is genuinely incomplete.
  // Never redirect on a DB query error (profile === null) — that is a different failure mode.
  if (profile != null && (!profile.business_name?.trim() || !profile.slug?.trim() || !profile.business_type)) {
    redirect('/onboarding')
  }

  const p = profile as {
    full_name?: string
    business_name?: string
    slug?: string
    share_sms_template?: string
    share_email_subject?: string
    share_email_body?: string
    default_payment_instructions?: string
    average_mpg?: number | null
    fuel_type?: string | null
    offer_mpi_on_booking?: boolean | null
    default_labor_rate?: number | null
    default_parts_markup_percent?: number | null
    default_tax_percent?: number | null
    business_type?: string | null
    bill_consumables_separately?:        boolean | null
    phone?:                              string | null
    sms_booking_notifications_enabled?:  boolean | null
    business_logo_url?:                  string | null
    city?:                               string | null
    state?:                              string | null
    work_orders_enabled?:                boolean | null
    // Migration 142. Absent until it is applied, which is why every one is
    // optional and the component defaults them all to off.
    bill_travel?:                        boolean | null
    travel_rate_per_hour?:               number | null
    bill_mileage?:                       boolean | null
    mileage_rate_per_mile?:              number | null
    bill_shop_supplies?:                 boolean | null
    shop_supplies_percent?:              number | null
    shop_supplies_cap?:                  number | null
    // Migration 143. Same reason they are optional.
    default_payment_terms?:              string | null
    address_line1?:                      string | null
    address_line2?:                      string | null
    zip?:                                string | null
    // Migration 164, the terms block. Absent until applied.
    warranty_terms?:                     string | null
    customer_supplied_parts_clause?:     string | null
    pay_link_url?:                       string | null
  }

  return (
    <div className="min-h-dvh bg-dark flex flex-col">
      <AppNav workOrdersEnabled={p.work_orders_enabled ?? false} businessName={p.business_name ?? ''} businessType={p.business_type ?? undefined} />
      <main className="flex-1 max-w-2xl w-full mx-auto px-4 sm:px-6 py-8">
        <div className="mb-8">
          <p className="text-white/40 text-xs uppercase tracking-widest mb-1">Account</p>
          <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">SETTINGS</h1>
        </div>

        {/* Business Logo card */}
        <Link
          href="/settings/logo"
          className="flex items-center gap-4 rounded-xl border border-[#333] bg-[#222] px-5 py-4 mb-6 hover:border-white/20 transition-colors"
        >
          <div className="w-12 h-12 rounded-xl overflow-hidden border border-dark-border bg-dark-card flex-shrink-0 flex items-center justify-center">
            {p.business_logo_url ? (
              <img
                src={p.business_logo_url}
                alt="Business logo"
                className="w-full h-full object-contain p-1"
              />
            ) : (
              <svg className="w-5 h-5 text-white/30" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/>
              </svg>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-white text-sm">Business Logo</p>
            <p className="text-white/40 text-xs mt-0.5">
              {p.business_logo_url
                ? 'Logo uploaded — appears on booking page and invoices'
                : 'No logo yet — add one to brand your booking page and invoices'}
            </p>
          </div>
          <svg className="w-4 h-4 text-white/30 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7"/>
          </svg>
        </Link>

        {/* Display */}
        <div className="rounded-xl border border-[#333] bg-[#222] px-5 py-4 mb-6">
          <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Display</p>
          <div className="flex items-center justify-between">
            <div>
              <p className="font-semibold text-white text-sm">Color Theme</p>
              <p className="text-white/40 text-xs mt-0.5">Switch between dark and light mode</p>
            </div>
            <ThemeToggle />
          </div>
        </div>

        <SettingsClient
          slug={p.slug ?? null}
          businessName={p.business_name ?? ''}
          techName={p.full_name ?? ''}
          businessType={p.business_type ?? 'mechanic'}
          initialTemplates={{
            share_sms_template:  p.share_sms_template  ?? undefined,
            share_email_subject: p.share_email_subject ?? undefined,
            share_email_body:    p.share_email_body    ?? undefined,
          }}
          defaultPaymentInstructions={p.default_payment_instructions ?? ''}
          initialAverageMpg={p.average_mpg ?? null}
          initialFuelType={p.fuel_type ?? 'gasoline'}
          hasQwAccess={hasQW}
          initialOfferMpi={p.offer_mpi_on_booking ?? false}
          initialLaborRate={p.default_labor_rate ?? 125}
          initialMarkupPct={p.default_parts_markup_percent ?? 20}
          initialExtras={{
            bill_travel:           p.bill_travel ?? false,
            travel_rate_per_hour:  p.travel_rate_per_hour ?? null,
            bill_mileage:          p.bill_mileage ?? false,
            mileage_rate_per_mile: p.mileage_rate_per_mile ?? null,
            bill_shop_supplies:    p.bill_shop_supplies ?? false,
            shop_supplies_percent: p.shop_supplies_percent ?? null,
            shop_supplies_cap:     p.shop_supplies_cap ?? null,
          }}
          initialServiceCall={initialServiceCall}
          initialAddress={{
            address_line1: p.address_line1 ?? null,
            address_line2: p.address_line2 ?? null,
            zip:           p.zip ?? null,
          }}
          initialDefaultTerms={p.default_payment_terms ?? 'net_7'}
          // undefined (not '') when 164 is not applied, so the card can say so.
          initialDocumentTerms={'warranty_terms' in p ? {
            warranty_terms:                 p.warranty_terms ?? '',
            customer_supplied_parts_clause: p.customer_supplied_parts_clause ?? '',
            pay_link_url:                   p.pay_link_url ?? '',
          } : undefined}
          initialPricingRows={(pricingRows ?? []) as PricingRow[]}
          initialHiddenBookingServices={initialHiddenBookingServices}
          initialBillConsumables={p.bill_consumables_separately ?? false}
          initialWorkOrdersEnabled={p.work_orders_enabled ?? false}
          initialPhone={p.phone ?? null}
          initialCity={p.city ?? ''}
          initialState={p.state ?? ''}
          alreadyListed={listing != null}
          initialSmsBookingNotif={p.sms_booking_notifications_enabled ?? true}
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          initialAdjustmentPresets={(adjPresets ?? []) as any[]}
        />

        {/* Sign out */}
        <div className="rounded-xl border border-[#333] bg-[#222] px-5 py-4 mt-6">
          <p className="text-white/40 text-xs uppercase tracking-widest mb-3">Session</p>
          <div className="flex items-center justify-between">
            <div>
              <p className="font-semibold text-white text-sm">Sign out</p>
              <p className="text-white/40 text-xs mt-0.5">Sign out of your NWI account on this device</p>
            </div>
            <form action={signOut}>
              <button
                type="submit"
                className="text-xs font-medium text-danger hover:text-danger/70 border border-danger/30 hover:border-danger/50 rounded-lg px-4 py-2 transition-colors"
              >
                Sign out
              </button>
            </form>
          </div>
        </div>
      </main>
    </div>
  )
}
