import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { checkHDStarterAccess, reeferStandaloneCan } from '@/lib/hd-access'
import PartsComingSoon from '@/components/hd/PartsComingSoon'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { WORK_ORDER_LIST_SELECT, WORK_ORDER_PAGE_SIZE, type WorkOrderListRow } from '@/app/api/hd/work-orders/list'
import NewWorkOrderForm from './NewWorkOrderForm'
import WorkOrderList from './WorkOrderList'
import { DRAFT_STATUS, draftForm, visibleDrafts } from '@/lib/hd/work-order-draft'
import DraftList from './DraftList'

export const metadata = { title: 'Work Orders — NWI HD Suite' }

const HD_ORANGE = '#E85D24'

export default async function WorkOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasStarterAccess = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_work_orders'))
  if (!hasStarterAccess) redirect('/hd/upgrade')

  const params   = await searchParams
  const presetAccountId = typeof params.fleet_account_id === 'string' ? params.fleet_account_id : null
  const showForm = params.new === '1' || !!presetAccountId || typeof params.draft === 'string'
  // Returning to a draft: the form opens with what was entered (lib/hd/work-order-draft).
  const draftId = typeof params.draft === 'string' ? params.draft : null

  // The list is paged (PostgREST silently caps any response at 1,000 rows, so a
  // tenant past that was quietly losing work orders off the bottom of the table).
  // The header total comes from its own exact/head count, which reports the real
  // number regardless of how many rows this page actually loaded.
  //
  // The two form dropdowns are a different problem: a <select> cannot page, so
  // those are read to exhaustion instead of truncated at the cap.
  const [{ data: workOrders }, { count: workOrderCount }, formUnits, fleetAccounts] = await Promise.all([
    supabase
      .from('hd_work_orders')
      .select(WORK_ORDER_LIST_SELECT)
      .eq('user_id', user.id)
      .neq('status', DRAFT_STATUS)
      // Must match the API's ordering exactly, or the offsets the client sends
      // would page through a different sequence than this first page came from.
      .order('created_at', { ascending: false })
      .order('id',         { ascending: false })
      .range(0, WORK_ORDER_PAGE_SIZE - 1),
    supabase
      .from('hd_work_orders')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .neq('status', DRAFT_STATUS),
    fetchAllRows<{ id: string; unit_number: string; manufacturer: string; model: string; serial_number: string | null; fleet_account_id: string | null }>(
      (from, to) => supabase
        .from('hd_units')
        .select('id, unit_number, manufacturer, model, serial_number, fleet_account_id')
        .eq('user_id', user.id)
        .not('active', 'is', false) // a retired unit is off every picker (lib/unit-removal)
        .order('unit_number')
        .order('id')
        .range(from, to),
    ),
    fetchAllRows<{ id: string; fleet_name: string; address: string | null }>(
      (from, to) => supabase
        .from('hd_fleet_accounts')
        // address comes along so picking an account can fill the service address.
        .select('id, fleet_name, address')
        .eq('user_id', user.id)
        .is('retired_at', null) // a retired customer is off every picker (lib/customer-removal)
        .order('fleet_name')
        .order('id')
        .range(from, to),
    ),
  ])

  // The DRAFTS group: newest first, empty stale ones hidden (never deleted).
  const { data: draftRows } = await supabase
    .from('hd_work_orders')
    .select('id, customer_name, service_type, service_requests, comments, unit_id, address_line1, address_line2, city, state, zip, created_at')
    .eq('user_id', user.id)
    .eq('status', DRAFT_STATUS)
    .order('created_at', { ascending: false })
    .limit(100)
  const drafts = visibleDrafts((draftRows ?? []) as Array<Record<string, unknown>>)
  const hiddenDrafts = (draftRows ?? []).length - drafts.length

  let openDraft: { id: string; form: ReturnType<typeof draftForm> } | null = null
  if (draftId) {
    const { data: d } = await supabase.from('hd_work_orders').select('*')
      .eq('id', draftId).eq('user_id', user.id).eq('status', DRAFT_STATUS).maybeSingle()
    if (d) openDraft = { id: String(d.id), form: draftForm(d as Record<string, unknown>) }
  }

  const rows  = (workOrders ?? []) as unknown as WorkOrderListRow[]
  const total = workOrderCount ?? rows.length

  return (
    <main className="flex-1 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>HD Suite</p>
          <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">WORK ORDERS</h1>
          <p className="text-sm mt-1" style={{ color: 'var(--hd-text-faint)' }}>
            {total.toLocaleString()} work order{total !== 1 ? 's' : ''}
          </p>
        </div>
        <Link
          href="?new=1"
          className="px-4 py-2.5 rounded-lg text-sm font-semibold text-on-accent"
          style={{ background: HD_ORANGE }}
        >
          + New Work Order
        </Link>
      </div>

      {showForm && (
        <NewWorkOrderForm
          key={openDraft?.id ?? 'new'}
          units={formUnits}
          fleetAccounts={fleetAccounts}
          presetAccountId={presetAccountId}
          draft={openDraft}
          draftMissing={!!draftId && !openDraft}
        />
      )}

      <DraftList drafts={drafts.map(d => ({
        id: String(d.id), customer_name: String(d.customer_name ?? ''),
        service_type: (d.service_type as string | null) ?? null,
        summary: String(d.service_requests ?? '').slice(0, 80), created_at: String(d.created_at),
      }))} hidden={hiddenDrafts} />

      {/* key: a server re-render (a new work order, say) does not remount a client
          component on its own, so without it the table would keep the stale rows it
          had already accumulated. */}
      <WorkOrderList key={total} initialRows={rows} total={total} />

      <PartsComingSoon />
    </main>
  )
}
