import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import AppNav from '@/components/layout/AppNav'
import WorkOrderForm from '@/components/work-orders/WorkOrderForm'
import { loadDocumentDefaultsState } from '@/lib/document-defaults.server'
import { WORK_ORDER_SELECT } from '@/app/api/work-orders/list'
import { STATUS_META, unitLabelFor, type WorkOrder, type WorkOrderPhoto } from '@/types/work-orders'
import SegmentList from '@/components/shared/SegmentList'
import { PARENTS } from '@/lib/segments/parent'
import { SEGMENT_SELECT, shapeSegments } from '@/lib/segments/select'
import { pricingModeOf } from '@/components/shared/segments'
import type { PhotoWithUrl } from '@/components/work-orders/WorkOrderPhotos'
import { viewedLine } from '@/lib/document-views'
import { vehicleFromSnapshot } from '@/lib/unit-removal'
import PaymentsPanel from '@/components/payments/PaymentsPanel'

export const metadata = { title: 'Work Order — National Wrench Index Suite™' }

export default async function WorkOrderDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles')
    .select('business_name, business_type, work_orders_enabled')
    .eq('id', user.id)
    .single()

  if (!profile?.business_name) redirect('/onboarding')
  if (profile.work_orders_enabled !== true) redirect('/dashboard')
  const { defaults: docDefaults, failed: defaultsFailed } = await loadDocumentDefaultsState(supabase, user.id)

  const [{ data }, { data: photoRows }] = await Promise.all([
    supabase
      .from('work_orders')
      .select(WORK_ORDER_SELECT)
      .eq('id', id)
      .eq('user_id', user.id)
      .single(),
    supabase
      .from('work_order_photos')
      .select('id, work_order_id, file_url, caption, created_at')
      .eq('work_order_id', id)
      .eq('user_id', user.id)
      .order('created_at', { ascending: true }),
  ])

  if (!data) notFound()
  // A deleted vehicle still prints from the work order's own snapshot (lib/unit-removal).
  const wo = vehicleFromSnapshot(data) as unknown as WorkOrder

  // The bucket is private, so every photo is displayed through a short-lived signed
  // URL. Signed here rather than stored, because a stored URL expires and leaves a
  // permanently broken image on the record.
  const photos: PhotoWithUrl[] = await Promise.all(
    ((photoRows ?? []) as WorkOrderPhoto[]).map(async photo => {
      const { data: signed } = await supabase.storage
        .from('work-order-photos')
        .createSignedUrl(photo.file_url, 3600)
      return { ...photo, signedUrl: signed?.signedUrl ?? null }
    }),
  )
  const { data: segRows } = await supabase
    .from('work_order_segments')
    .select(SEGMENT_SELECT)
    .eq(PARENTS.ld.fkColumn, wo.id)
    .eq('user_id', user.id)
    .order('sequence', { ascending: true })

  const segments = shapeSegments(segRows)
  // The stored mode decides. Only a record created before 138 has none, and that one
  // is inferred from its parent line items exactly as before — no backfill touches
  // records that are already invoiced.
  const parentPriced = pricingModeOf(wo.pricing_mode, wo.line_items, segments) === 'single'

  const meta = STATUS_META[wo.status]

  // An invoice sent back to this work order from its in-progress screen
  // (lib/invoice-work-order-hold): unlocked here for a correction, waiting on Create
  // Invoice to rebuild it. Named so the shop knows which invoice the button updates.
  const { data: waitingRows } = wo.converted_invoice_id ? { data: [] } : await supabase
    .from('invoices')
    .select('id, invoice_number')
    .eq('user_id', user.id)
    .eq('source_work_order_id', wo.id)
    .eq('invoice_status', 'in_progress')
    .limit(1)
  const waiting = (waitingRows ?? [])[0] as { id: string; invoice_number: string } | undefined

  return (
    <div className="min-h-dvh bg-dark flex flex-col">
      <AppNav
        workOrdersEnabled
        businessName={profile.business_name}
        businessType={(profile as Record<string, unknown>).business_type as string | undefined}
      />
      <main className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-6">
        <div className="mb-6">
          <Link href="/work-orders" className="text-white/40 hover:text-orange text-xs transition-colors">
            ← Work Orders
          </Link>
          <div className="flex items-center gap-3 flex-wrap mt-2">
            <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">
              {wo.work_order_number}
            </h1>
            <span
              className="px-2.5 py-0.5 rounded-full text-xs font-semibold"
              style={{ backgroundColor: meta.bg, color: meta.text }}
            >
              {meta.label}
            </span>
          </div>
          <p className="text-white/40 text-sm mt-1">
            {wo.customer ? `${wo.customer.first_name} ${wo.customer.last_name}` : 'No customer'}
            {' · '}{unitLabelFor(wo)}
            {wo.po_number ? ` · PO ${wo.po_number}` : ''}
          </p>
          {/* Opened by the customer (migration 199), the invoice's pattern. */}
          {(() => {
            const r = wo as unknown as Record<string, unknown>
            const line = viewedLine(r, Number(r.segments_times_sent ?? 0) > 0)
            return line ? <p data-testid="wo-viewed" className="text-white/40 text-xs mt-1">{line}</p> : null
          })()}
        </div>

        {waiting && (
          <div data-testid="wo-invoice-waiting" className="mb-6 rounded-xl border border-amber-400/40 bg-amber-400/10 px-4 py-3">
            <p className="text-amber-200 text-sm font-semibold">
              Invoice {waiting.invoice_number} is waiting on this work order.
            </p>
            <p className="text-white/60 text-sm mt-1">
              Make your changes, then press Create Invoice. {waiting.invoice_number} is rebuilt from
              this work order and keeps its number.
            </p>
          </div>
        )}

        <WorkOrderForm
          workOrder={wo}
          photos={photos}
          ownsPricing={parentPriced}
          defaultsFailed={defaultsFailed}
          defaults={{
            // lib/document-defaults: the one read every LD surface makes. An unset
            // rate is 0, never an invented 125 / 20 / 8.5.
            labor_rate:     docDefaults.laborRate,
            markup_percent: docDefaults.markupPct,
            tax_percent:    docDefaults.taxPct,
          }}
        />

        {/* Money taken before the job is billed (203). Moves to the invoice at convert. */}
        <div className="mt-6"><PaymentsPanel doc="work_order" kind="ld" id={String(wo.id)} /></div>

        {/* Segment-priced work orders get their money here instead. A legacy
            parent-priced record never shows this — it is one model or the other, and
            the segments route refuses to let a record become both. */}
        {!parentPriced && (
          <div className="mt-6 space-y-3">
            <h2 className="font-condensed font-bold text-xl text-white tracking-wide">SEGMENTS</h2>
            <p className="text-white/40 text-sm">
              One per complaint. The customer approves or declines each separately, and only
              what they authorize gets invoiced.
            </p>
            <SegmentList
              apiBase={`/api/work-orders/${wo.id}`}
              variant="ld"
              initialSegments={segments}
              defaultMarkup={docDefaults.markupPct}
              laborRate={docDefaults.laborRate}
              defaultTaxPercent={docDefaults.taxPct}
              locked={!!wo.converted_invoice_id}
            />
          </div>
        )}

        {parentPriced && (
          <p className="mt-4 text-white/30 text-xs">
            This work order is priced with its own line items, so it does not use segments.
            Start a new work order to use segments for additional work.
          </p>
        )}
      </main>
    </div>
  )
}
