// Public customer-facing quote page. No auth required.
// Fetches quote server-side via service client; interactive parts handled by client component.

import { notFound } from 'next/navigation'
import { createServiceClient } from '@/lib/supabase/service'
import QuoteApprovalClient from './QuoteApprovalClient'
import type { Metadata } from 'next'
import type { LineItem, MultiJobEntry } from '@/types/financials'
import { isLaborItem } from '@/components/shared/line-items'
import { money } from '@/lib/format'

/**
 * Spec 2.5 (docs/NWI-ESTIMATE-DOCUMENT-SPEC.md): what the work involves, indented under
 * the line in smaller type. Renders nothing for a line without one, which is every
 * line written before the field existed.
 */
function LineDetail({ text }: { text?: string | null }) {
  if (!text?.trim()) return null
  return (
    <span data-testid="line-detail" className="block pl-3 mt-1 text-xs text-white/50 whitespace-pre-line">
      {text.trim()}
    </span>
  )
}

/** "included" and "customer supplied", said in words beside a line that prints $0.00. */
function LineFlags({ li }: { li: LineItem }) {
  const word = li.is_included ? 'included' : li.customer_supplied ? 'customer supplied' : null
  if (!word) return null
  return (
    <span data-testid="line-flag" className="ml-1.5 text-[10px] uppercase tracking-wider text-white/45">
      {word}
    </span>
  )
}
import { BrandFooter } from '@/components/BrandHeader'
import { publicDocumentMetadata } from '@/lib/public-metadata'
import { parseBreakdown, taxDisplayRows } from '@/lib/tax'
import { extrasDisplayRows, extrasFromDocument } from '@/lib/billable-extras'
import { serviceCallOf } from '@/lib/service-call'
import { parseTermsSnapshot, termsBlockRows } from '@/lib/document-terms'
import { discountLabel, parseDiscount } from '@/lib/document-discount'
import { odometerLine } from '@/lib/odometer'
import { vehicleFromSnapshot } from '@/lib/unit-removal'

const QUOTE_SELECT = `
  id, quote_number, status, public_token,
  job_category, job_subtype, notes, jobs,
  line_items, labor_hours, labor_rate,
  parts_subtotal, parts_markup_percent, labor_subtotal,
  tax_percent, tax_amount, tax_breakdown, grand_total,
  travel_hours, travel_rate, travel_amount,
  mileage_miles, mileage_rate, mileage_amount,
  shop_supplies_percent_applied, shop_supplies_cap_applied, shop_supplies_fee,
  service_lines, adjustments,
  view_count, viewed_at, times_sent,
  sent_at, approved_at, declined_at, quote_expires_at,
  customer_response_note,
  customer:customers(id, first_name, last_name, phone),
  vehicle:vehicles(id, year, make, model, vin),
  vehicle_year, vehicle_make, vehicle_model, vehicle_vin, vehicle_engine, vehicle_trim,
  user_id
`

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuote = Record<string, any>

export async function generateMetadata(
  { params }: { params: Promise<{ token: string }> },
): Promise<Metadata> {
  const { token } = await params
  const sc = createServiceClient()
  const { data } = await sc.from('quotes').select('quote_number, user_id').eq('public_token', token).single()
  const num = data?.quote_number ?? 'Quote'

  // The subscriber's business on the tab. Was hard-coded to NWI's name.
  let businessName: string | null = null
  if (data?.user_id) {
    const { data: p } = await sc
      .from('profiles')
      .select('business_name, full_name')
      .eq('id', data.user_id as string)
      .single()
    businessName = (p?.business_name as string | null) || (p?.full_name as string | null) || null
  }

  return publicDocumentMetadata(num, businessName)
}

export default async function PublicQuotePage(
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params
  const sc = createServiceClient()

  const { data: quoteRow, error } = await sc
    .from('quotes')
    .select(QUOTE_SELECT)
    .eq('public_token', token)
    .single()
  // A deleted vehicle still prints from the quote's own snapshot (lib/unit-removal).
  const quote = quoteRow ? vehicleFromSnapshot(quoteRow) : quoteRow

  if (error || !quote) notFound()

  // The terms this quote recorded at its first send (migration 164). A separate read,
  // so a database without 164 loses only this block, never the page.
  const { data: termsRow } = await sc
    .from('quotes')
    .select('terms_snapshot')
    .eq('id', (quote as { id: string }).id)
    .maybeSingle()
  const termsRows = termsBlockRows(
    parseTermsSnapshot((termsRow as { terms_snapshot?: unknown } | null)?.terms_snapshot),
    { includePayment: true },
  )
  // The discount it recorded (migration 165). Its own read for the same reason: a
  // database without 165 loses the row, never the page.
  const { data: discountRow } = await sc
    .from('quotes')
    .select('discount')
    .eq('id', (quote as { id: string }).id)
    .maybeSingle()
  const discount = parseDiscount((discountRow as { discount?: unknown } | null)?.discount)

  const { data: profile } = await sc
    .from('profiles')
    .select('full_name, business_name, phone, email, business_type, business_logo_url')
    .eq('id', quote.user_id)
    .single()

  const p = profile as { full_name?: string; business_name?: string; phone?: string; email?: string; business_type?: string; business_logo_url?: string | null } | null
  const bizName    = p?.business_name   ?? 'Your Technician'
  const techName   = p?.full_name       ?? 'Your Technician'
  const techPhone  = p?.phone           ?? null
  const isDetailer = p?.business_type   === 'detailer'

  const q = quote as AnyQuote
  // Empty for a quote written before migration 140, which then keeps its single
  // Tax line -- a quote the customer already received must not start reading
  // differently.
  const quoteTaxRows = taxDisplayRows(parseBreakdown(q.tax_breakdown))

  // Travel, mileage and shop supplies AS STORED on this quote. Read, never
  // recomputed: a quote the customer already has must not change because the shop
  // edited a rate afterwards. A zero extra returns no row, so a quote with no
  // travel shows no travel line.
  const quoteExtraRows = extrasDisplayRows(
    extrasFromDocument(q as unknown as Record<string, unknown>),
  )
  // The service call fee (migration 180) as stored, on its own line. Its own read, so a
  // database without 180 loses the row, never the page.
  const { data: callRow } = await sc
    .from('quotes').select('service_call_fee, service_call_tax').eq('id', q.id).maybeSingle()
  const quoteCallFee = serviceCallOf(callRow as Record<string, unknown> | null).fee

  const customerName = q.customer
    ? `${q.customer.first_name ?? ''} ${q.customer.last_name ?? ''}`.trim()
    : 'Valued Customer'

  const vehicleLabel = q.vehicle
    ? [q.vehicle.year, q.vehicle.make, q.vehicle.model].filter(Boolean).join(' ')
    : null

  // The odometer this quote recorded (migration 184), never the vehicle's current
  // mileage. Its own read, so a database without 184 loses the line, never the page.
  // Nothing recorded prints nothing.
  const { data: odoRow } = await sc
    .from('quotes')
    .select('mileage_at_service')
    .eq('id', q.id)
    .maybeSingle()
  const odometer = odometerLine(odoRow as Record<string, unknown> | null)

  const fmt = (n: number | null | undefined) =>
    n == null ? '$0.00' : money(n)

  // Multi-job support: prefer jobs[] if present and non-empty
  const jobs: MultiJobEntry[] = Array.isArray(q.jobs) && q.jobs.length > 0 ? q.jobs : []
  const isMultiJob = jobs.length > 0

  const lineItems: LineItem[] =
    Array.isArray(q.line_items) ? q.line_items : []

  const serviceLines: Array<{ service_name: string; vehicle_category: string | null; price_cents: number }> =
    Array.isArray(q.service_lines) ? q.service_lines : []
  const adjustments: Array<{ name: string; price_cents: number }> =
    Array.isArray(q.adjustments) ? q.adjustments : []
  const isDetailerModel = isDetailer && (serviceLines.length > 0 || adjustments.length > 0)

  // A line's own `type` wins; an untyped row falls back to the "starts with Labor"
  // convention, exactly as before (isLaborItem). Parts print first, then labour, each
  // in the order the tech arranged them - the grouping every sent quote already has.
  const partsItems  = lineItems.filter(li =>
    !isLaborItem(li) &&
    !(isDetailer && li.description?.trim() === 'Service')
  )
  const laborItems  = lineItems.filter(li => isLaborItem(li))

  const isExpired   = q.status === 'expired' || (
    q.status === 'sent' && q.quote_expires_at && new Date(q.quote_expires_at) < new Date()
  )

  return (
    <div className="min-h-screen bg-[#0f0f0f] text-white">

      {/* Header */}
      <div className="bg-[#1a1a1a] border-b border-white/10">
        <div className="max-w-2xl mx-auto px-4 py-4 flex items-center gap-3">
          {p?.business_logo_url ? (
            <div className="h-16 sm:h-20 max-w-[240px] rounded-md overflow-hidden border border-white/10 bg-white/5 flex-shrink-0 inline-flex">
              <img src={p.business_logo_url} alt={bizName} className="h-full w-auto object-contain p-1" />
            </div>
          ) : (
            <div className="h-16 sm:h-20 w-16 sm:w-20 rounded-md bg-[#FF6600] flex items-center justify-center flex-shrink-0">
              <svg className="w-8 sm:w-10 h-8 sm:h-10 text-white" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
              </svg>
            </div>
          )}
          <div className="h-6 w-px bg-white/15" />
          <p className="text-white/50 text-sm">Quote from {bizName}</p>
        </div>
      </div>

      <div className="max-w-2xl mx-auto px-4 py-8 space-y-6">

        {/* Quote number + greeting */}
        <div className="space-y-1">
          <p className="text-[#FF6600] font-mono text-sm font-semibold">{q.quote_number}</p>
          <h1 className="font-bold text-2xl text-white tracking-tight">Hello, {customerName}</h1>
          <p className="text-white/50 text-sm">{bizName} has sent you a service quote.</p>
        </div>

        {/* Vehicle */}
        {(vehicleLabel || odometer) && (
          <div className="bg-white/5 rounded-xl px-4 py-3 space-y-0.5">
            <p className="text-white/40 text-xs uppercase tracking-widest">Vehicle</p>
            {vehicleLabel && <p className="text-white font-medium">{vehicleLabel}</p>}
            {q.vehicle?.vin && (
              <p className="text-white/30 text-xs font-mono">VIN: {q.vehicle.vin}</p>
            )}
            {odometer && (
              <p className="text-white/50 text-xs" data-testid="quote-odometer-print">{odometer}</p>
            )}
          </div>
        )}

        {/* Service label */}
        {isMultiJob ? (
          <div className="bg-white/5 rounded-xl px-4 py-3 space-y-0.5">
            <p className="text-white/40 text-xs uppercase tracking-widest">Services ({jobs.length})</p>
            <ul className="space-y-0.5">
              {jobs.map((j, i) => (
                <li key={i} className="text-white font-medium text-sm">{j.subtype}</li>
              ))}
            </ul>
          </div>
        ) : (q.job_category || q.job_subtype) ? (
          <div className="bg-white/5 rounded-xl px-4 py-3 space-y-0.5">
            <p className="text-white/40 text-xs uppercase tracking-widest">Service</p>
            <p className="text-white font-medium">
              {[q.job_category, q.job_subtype].filter(Boolean).join(' — ')}
            </p>
          </div>
        ) : null}

        {/* Detailer: services + adjustments */}
        {isDetailerModel ? (
          <>
            {serviceLines.length > 0 && (
              <div className="bg-white/5 rounded-xl overflow-hidden">
                <p className="text-white/40 text-xs uppercase tracking-widest px-4 pt-4 pb-2">Services</p>
                {serviceLines.map((sl, i) => (
                  <div key={i} className="flex items-center justify-between px-4 py-2.5 border-b border-white/5 last:border-0">
                    <span className="text-white/80 text-sm">{sl.service_name}</span>
                    <span className="text-white text-sm font-medium">{fmt(sl.price_cents / 100)}</span>
                  </div>
                ))}
              </div>
            )}
            {adjustments.length > 0 && (
              <div className="bg-white/5 rounded-xl overflow-hidden">
                <p className="text-white/40 text-xs uppercase tracking-widest px-4 pt-4 pb-2">Adjustments</p>
                {adjustments.map((a, i) => (
                  <div key={i} className="flex items-center justify-between px-4 py-2.5 border-b border-white/5 last:border-0">
                    <span className="text-white/80 text-sm">{a.name}</span>
                    <span className={`text-sm font-medium ${a.price_cents < 0 ? 'text-emerald-400' : 'text-white'}`}>
                      {a.price_cents < 0 ? '-' : '+'}{fmt(Math.abs(a.price_cents) / 100)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : isMultiJob ? (
          /* Multi-job grouped breakdown */
          <div className="space-y-4">
            {jobs.map((j, ji) => {
              const jobPartsRevenue = j.parts.reduce((s, p) => s + p.unit_price * p.qty, 0)
              const jobLaborTotal   = j.labor_hours * j.labor_rate
              const jobSubtotal     = jobPartsRevenue + jobLaborTotal
              return (
                <div key={ji} className="bg-white/5 rounded-xl overflow-hidden border border-white/8">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-white/8 bg-white/[0.02]">
                    <p className="text-white font-semibold text-sm">{j.subtype}</p>
                    <span className="text-[#FF6600] font-bold text-sm">{fmt(jobSubtotal)}</span>
                  </div>
                  {j.parts.length > 0 && (
                    <table className="w-full text-sm">
                      <tbody>
                        {j.parts.map((p, pi) => (
                          <tr key={pi} className="border-b border-white/5">
                            <td className="px-4 py-2 text-white/70">{p.name}</td>
                            <td className="px-4 py-2 text-white/40 text-right">×{p.qty}</td>
                            <td className="px-4 py-2 text-white/80 text-right font-medium">{fmt(p.unit_price * p.qty)}</td>
                          </tr>
                        ))}
                        <tr className="border-b border-white/5">
                          <td className="px-4 py-2 text-white/50" colSpan={2}>Labor ({j.labor_hours}h)</td>
                          <td className="px-4 py-2 text-white/80 text-right font-medium">{fmt(jobLaborTotal)}</td>
                        </tr>
                      </tbody>
                    </table>
                  )}
                </div>
              )
            })}
          </div>
        ) : lineItems.length > 0 ? (
          <div className="bg-white/5 rounded-xl overflow-hidden">
            <p className="text-white/40 text-xs uppercase tracking-widest px-4 pt-4 pb-2">What&apos;s Included</p>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/10">
                  <th className="text-left px-4 py-2 text-white/40 font-medium">Description</th>
                  <th className="text-right px-4 py-2 text-white/40 font-medium">Qty</th>
                  <th className="text-right px-4 py-2 text-white/40 font-medium">Total</th>
                </tr>
              </thead>
              <tbody>
                {partsItems.map((li, i) => (
                  <tr key={i} className="border-b border-white/5 last:border-0">
                    <td className="px-4 py-2.5 text-white/80 align-top">
                      {li.description}
                      <LineFlags li={li} />
                      <LineDetail text={li.detail} />
                    </td>
                    <td className="px-4 py-2.5 text-white/50 text-right align-top">{li.quantity}</td>
                    <td className="px-4 py-2.5 text-white text-right font-medium align-top">{fmt(li.total)}</td>
                  </tr>
                ))}
                {laborItems.map((li, i) => (
                  <tr key={`labor-${i}`} className="border-b border-white/5 last:border-0">
                    <td className="px-4 py-2.5 text-white/80 align-top">
                      {li.description}
                      <LineFlags li={li} />
                      <LineDetail text={li.detail} />
                    </td>
                    <td className="px-4 py-2.5 text-white/50 text-right align-top">{li.quantity}h</td>
                    <td className="px-4 py-2.5 text-white text-right font-medium align-top">{fmt(li.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {/* Pricing summary */}
        <div className="bg-white/5 rounded-xl p-4 space-y-2">
          {isDetailerModel ? (
            <>
              {serviceLines.length > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/60">Services</span>
                  <span className="text-white">{fmt(serviceLines.reduce((s, sl) => s + sl.price_cents / 100, 0))}</span>
                </div>
              )}
              {adjustments.length > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/60">Adjustments</span>
                  <span className="text-white">{fmt(adjustments.reduce((s, a) => s + a.price_cents / 100, 0))}</span>
                </div>
              )}
            </>
          ) : isMultiJob ? (
            <>
              {(() => {
                const totalPartsRevenue = jobs.reduce((s, j) => s + j.parts.reduce((ps, p) => ps + p.unit_price * p.qty, 0), 0)
                const totalLabor = jobs.reduce((s, j) => s + j.labor_hours * j.labor_rate, 0)
                return (
                  <>
                    {totalPartsRevenue > 0 && (
                      <div className="flex justify-between text-sm">
                        <span className="text-white/60">Parts Total</span>
                        <span className="text-white">{fmt(totalPartsRevenue)}</span>
                      </div>
                    )}
                    {totalLabor > 0 && (
                      <div className="flex justify-between text-sm">
                        <span className="text-white/60">Labor Total</span>
                        <span className="text-white">{fmt(totalLabor)}</span>
                      </div>
                    )}
                  </>
                )
              })()}
            </>
          ) : (
            <>
              {/* THE PARTS LINES SUMMED (Dec 13), the figures printed above. This was
                  parts_subtotal x (1 + markup): re-deriving from the base lands a cent off
                  the lines the customer just read. Only a quote with no parts lines
                  (none on file today) falls back to the stored base and markup. */}
              {(() => {
                const partsShown = partsItems.length > 0
                  ? Math.round(partsItems.reduce((s, li) => s + Number(li.total ?? 0), 0) * 100) / 100
                  : q.parts_subtotal != null && q.parts_subtotal > 0
                    ? q.parts_subtotal * (1 + (q.parts_markup_percent ?? 0) / 100)
                    : 0
                return partsShown > 0 ? (
                  <div className="flex justify-between text-sm" data-testid="parts-total-row">
                    <span className="text-white/60">Parts</span>
                    <span className="text-white">{fmt(partsShown)}</span>
                  </div>
                ) : null
              })()}
              {q.labor_subtotal != null && q.labor_subtotal > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-white/60">
                    Labor{q.labor_hours && q.labor_rate ? ` (${q.labor_hours}h)` : ''}
                  </span>
                  <span className="text-white">{fmt(q.labor_subtotal)}</span>
                </div>
              )}
            </>
          )}
          {/* Travel, mileage and shop supplies, each on its own labelled line. These
              are part of what the customer is being asked to approve, so they belong
              above the tax rather than hidden inside the parts figure. */}
          {quoteCallFee > 0 && (
            <div className="flex justify-between text-sm" data-testid="service-call-row">
              <span className="text-white/50">Service Call Fee</span>
              <span className="text-white">{fmt(quoteCallFee)}</span>
            </div>
          )}
          {quoteExtraRows.map(r => (
            <div key={r.key} className="flex justify-between text-sm">
              <span className="text-white/50">
                {r.label}
                {r.detail && <span className="text-white/30 text-xs ml-1.5">{r.detail}</span>}
              </span>
              <span className="text-white">{fmt(r.amount)}</span>
            </div>
          ))}
          {/* THE DISCOUNT (migration 165): the subtotal before it, then the discount and
              its reason, then tax on what is left. A customer has to SEE the break - a
              discount nobody can see is money given away for nothing. None, no rows:
              every quote without one prints exactly as before. */}
          {discount && (
            <>
              <div className="flex justify-between text-sm border-t border-white/10 pt-2">
                <span className="text-white/60">Subtotal</span>
                <span className="text-white">{fmt(discount.subtotal_before)}</span>
              </div>
              <div className="flex justify-between text-sm" data-testid="discount-row">
                <span className="text-white/60">
                  {discountLabel(discount)}
                  {discount.reason && <span className="text-white/40 text-xs ml-1.5">· {discount.reason}</span>}
                </span>
                <span className="text-emerald-400">{'-' + fmt(discount.amount)}</span>
              </div>
            </>
          )}
          {/* What was taxed, including what was not, so a customer can see that labor
              is not taxable instead of wondering why the tax looks low. Quotes written
              before migration 140 have no breakdown and keep their single Tax line. */}
          {quoteTaxRows.length > 0 ? (
            quoteTaxRows.map(r => (
              <div key={r.category} className="flex justify-between text-sm">
                <span className="text-white/50">{r.text}</span>
                <span className={r.taxed ? 'text-white/70' : 'text-white/40'}>
                  {r.taxed ? fmt(r.amount) : '—'}
                </span>
              </div>
            ))
          ) : q.tax_amount != null && q.tax_amount > 0 && (
            <div className="flex justify-between text-sm border-t border-white/10 pt-2">
              <span className="text-white/50">Tax{q.tax_percent ? ` (${q.tax_percent}%)` : ''}</span>
              <span className="text-white/70">{fmt(q.tax_amount)}</span>
            </div>
          )}
          <div className="flex justify-between items-baseline border-t border-white/15 pt-3 mt-1">
            <span className="text-white font-bold text-base uppercase tracking-wide">Grand Total</span>
            <span className="text-[#FF6600] font-bold text-3xl">{fmt(q.grand_total)}</span>
          </div>
        </div>

        {/* Tech notes */}
        {q.notes && (
          <div className="bg-white/5 rounded-xl px-4 py-3 space-y-1">
            <p className="text-white/40 text-xs uppercase tracking-widest">Notes from {techName}</p>
            <p className="text-white/70 text-sm whitespace-pre-wrap">{q.notes}</p>
          </div>
        )}

        {/* Terms (spec 2.8): what this quote recorded when it was sent. A quote sent
            before migration 164 recorded none and prints no block - as before. */}
        {termsRows.length > 0 && (
          <div data-testid="terms-block" className="bg-white/5 rounded-xl px-4 py-3 space-y-3">
            <p className="text-white/40 text-xs uppercase tracking-widest">Terms</p>
            {termsRows.map(r => (
              <div key={r.key} className="space-y-0.5">
                <p className="text-white/50 text-xs font-semibold">{r.label}</p>
                {r.text && <p className="text-white/70 text-sm whitespace-pre-wrap">{r.text}</p>}
                {r.link && (
                  <a href={r.link} target="_blank" rel="noopener noreferrer nofollow"
                    className="inline-block text-[#FF6600] text-sm underline break-all">
                    Pay online
                  </a>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Interactive section: approve/decline or status banners */}
        <QuoteApprovalClient
          token={token}
          initialStatus={q.status}
          grandTotal={q.grand_total}
          quoteNumber={q.quote_number}
          bizName={bizName}
          isExpired={isExpired}
        />

        {/* Contact footer */}
        {techPhone && (
          <p className="text-center text-white/30 text-xs pt-2">
            Questions? Contact {bizName} at{' '}
            <a href={`tel:${techPhone}`} className="text-white/50 hover:text-white underline">
              {techPhone}
            </a>
          </p>
        )}

        {/* Routed through BrandFooter so the attribution that stays on customer
            documents is defined in ONE place (lib/branding NWI_TRADEMARK_FOOTER).
            This was a second, hand-written variant of the same line. */}
        <BrandFooter className="text-center pb-4" />

      </div>
    </div>
  )
}
