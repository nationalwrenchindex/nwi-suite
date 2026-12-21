import { redirect, notFound } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { checkHDStarterAccess, reeferStandaloneCan } from '@/lib/hd-access'
import { textTone, tint } from '@/lib/hd/text-tone'
import FleetManagerAccess from './FleetManagerAccess'
import {
  CUSTOMER_EXEMPTION_SELECT, customerExemption, customerExemptionForWrite, exemptionPrintLine, isMissing198Column,
} from '@/lib/tax-exemption'

export const metadata = { title: 'Fleet Account — NWI HD Suite' }

const HD_ORANGE = '#E85D24'
const HD_BLUE   = '#1A6BAF'

const WO_STATUS_STYLE: Record<string, { bg: string; color: string; label: string }> = {
  open:        { bg: 'rgba(var(--hd-ink-rgb), 0.08)', color: 'var(--hd-text-muted)', label: 'Open' },
  in_progress: { bg: `${HD_ORANGE}25`,          color: 'var(--hd-accent-text)',              label: 'In Progress' },
  completed:   { bg: 'rgba(96,165,250,0.15)',   color: 'var(--hd-info)',              label: 'Completed' },
  invoiced:    { bg: 'rgba(34,197,94,0.15)',    color: 'var(--hd-positive)',              label: 'Invoiced' },
}

const UNIT_STATUS_STYLE: Record<string, { color: string; label: string }> = {
  active:         { color: 'var(--hd-positive)', label: 'Active' },
  inactive:       { color: 'var(--hd-text-faint)', label: 'Inactive' },
  out_of_service: { color: 'var(--hd-negative)', label: 'Out of Service' },
}

function fmtDate(s: string | null | undefined) {
  if (!s) return '—'
  return new Date(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

function fmtMoney(n: number | string | null | undefined) {
  return `$${Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
}

interface Unit {
  id: string
  unit_number: string
  truck_trailer_number: string | null
  manufacturer: string
  model: string
  year: number | null
  unit_type: string | null
  status: string | null
  total_hours: number | string | null
}

interface WorkOrder {
  id: string
  work_order_number: string | null
  service_type: string | null
  status: string | null
  total_amount: number | string | null
  created_at: string
  completed_at: string | null
}

export default async function FleetAccountDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ edit?: string; saved?: string; error?: string }>
}) {
  const { id } = await params
  const sp = await searchParams
  const editMode = sp.edit === '1'
  const savedMsg = sp.saved === '1'
  const saveError = sp.error === '1'
  // Tax exemption (migration 198): 'tax' = exempt with no certificate, '198' = not applied.
  const taxError  = sp.error === 'tax' ? 'A tax-exempt account needs the exemption certificate number. Nothing was saved.'
                  : sp.error === '198' ? 'Tax exemption cannot be saved yet: migration 198 has not been applied. Nothing was saved.'
                  : null
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasStarterAccess = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_customers'))
  if (!hasStarterAccess) redirect('/hd/upgrade')

  // Update the fleet account (edit form submit).
  async function updateAccount(formData: FormData) {
    'use server'
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    const fleetName = (formData.get('fleet_name') as string ?? '').trim()
    if (!fleetName) { redirect(`/hd/fleet-accounts/${id}?edit=1&error=1`); return }

    // TAX EXEMPTION (migration 198), parts and labor separately, certificate required.
    const exempt = customerExemptionForWrite({
      tax_exempt_parts:       formData.get('tax_exempt_parts') === 'on',
      tax_exempt_labor:       formData.get('tax_exempt_labor') === 'on',
      tax_exempt_certificate: formData.get('tax_exempt_certificate') ?? '',
    })
    if ('error' in exempt) { redirect(`/hd/fleet-accounts/${id}?edit=1&error=tax`); return }
    const { error } = await supabase.from('hd_fleet_accounts').update({
      ...exempt.update,
      fleet_name:    fleetName,
      contact_name:  (formData.get('contact_name') as string ?? '').trim() || null,
      contact_phone: (formData.get('contact_phone') as string ?? '').trim() || null,
      contact_email: (formData.get('contact_email') as string ?? '').trim() || null,
      address:       (formData.get('address') as string ?? '').trim() || null,
      notes:         (formData.get('notes') as string ?? '').trim() || null,
    }).eq('id', id).eq('user_id', user.id)

    if (error && isMissing198Column(error)) {
      redirect(`/hd/fleet-accounts/${id}?edit=1&error=198`)
      return
    }
    if (error) {
      console.error('[fleet-accounts updateAccount] failed:', error.message)
      redirect(`/hd/fleet-accounts/${id}?edit=1&error=1`)
      return
    }
    revalidatePath(`/hd/fleet-accounts/${id}`)
    redirect(`/hd/fleet-accounts/${id}?saved=1`)
  }

  // The list shows the newest 50; the KPI tiles read every work order on the account, paged
  // past PostgREST's 1,000-row cap. They used to be summed from the 50 the list shows.
  const [{ data: account }, { data: units }, { data: workOrders }, kpiRows] = await Promise.all([
    supabase
      .from('hd_fleet_accounts')
      .select('id, fleet_name, contact_name, contact_phone, contact_email, address, notes, created_at')
      .eq('id', id)
      .eq('user_id', user.id)
      .single(),
    supabase
      .from('hd_units')
      .select('id, unit_number, truck_trailer_number, manufacturer, model, year, unit_type, status, total_hours')
      .eq('fleet_account_id', id)
      .eq('user_id', user.id)
      .not('active', 'is', false) // retired units: Intel Hub, Retired filter
      .order('unit_number'),
    supabase
      .from('hd_work_orders')
      .select('id, work_order_number, service_type, status, total_amount, created_at, completed_at')
      .eq('fleet_account_id', id)
      .eq('user_id', user.id)
      .neq('status', 'draft')
      .order('created_at', { ascending: false })
      .limit(50),
    fetchAllRows<{ status: string | null; total_amount: number | string | null }>((from, to) =>
      supabase
        .from('hd_work_orders')
        .select('id, status, total_amount')
        .eq('fleet_account_id', id)
        .eq('user_id', user.id)
        .neq('status', 'draft')
        .order('id')
        .range(from, to)),
  ])

  if (!account) notFound()

  // Read on its own so the page still loads before migration 198 is applied.
  const { data: exemptRow, error: exemptErr } = await supabase
    .from('hd_fleet_accounts').select(CUSTOMER_EXEMPTION_SELECT).eq('id', id).eq('user_id', user.id).maybeSingle()
  const exemptCols = (exemptErr ? null : exemptRow) as Record<string, unknown> | null
  const exemption  = customerExemption(exemptCols)

  // ── Edit mode ──
  if (editMode) {
    const inputStyle = { background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }
    const lbl = 'block text-xs uppercase tracking-widest mb-1.5'
    const cls = 'w-full px-3 py-2.5 rounded-lg text-base sm:text-sm text-white placeholder-white/20'
    return (
      <main className="flex-1 p-4 sm:p-6">
        <div className="mb-6">
          <Link href={`/hd/fleet-accounts/${account.id}`} className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>← {account.fleet_name}</Link>
          <h1 className="font-condensed font-bold text-3xl text-white tracking-wide mt-2">EDIT FLEET ACCOUNT</h1>
        </div>
        <form action={updateAccount} className="max-w-2xl rounded-xl p-6 space-y-4" style={{ background: 'var(--hd-card)', border: `1px solid ${tint(HD_ORANGE, 31)}` }}>
          {saveError && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
              Account could not be saved. Business name is required.
            </p>
          )}
          {taxError && (
            <p className="text-sm px-3 py-2 rounded-lg" style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
              {taxError}
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Business / Fleet Name *</label>
              <input name="fleet_name" required defaultValue={account.fleet_name ?? ''} className={cls} style={inputStyle} />
            </div>
            <div>
              <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Contact Name</label>
              <input name="contact_name" defaultValue={account.contact_name ?? ''} className={cls} style={inputStyle} />
            </div>
            <div>
              <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Phone</label>
              <input name="contact_phone" type="tel" defaultValue={account.contact_phone ?? ''} className={cls} style={inputStyle} />
            </div>
            <div>
              <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Email</label>
              <input name="contact_email" type="email" defaultValue={account.contact_email ?? ''} className={cls} style={inputStyle} />
            </div>
            <div>
              <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Address</label>
              <input name="address" defaultValue={account.address ?? ''} className={cls} style={inputStyle} />
            </div>
            <div className="sm:col-span-2">
              <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Notes</label>
              <textarea name="notes" rows={3} defaultValue={account.notes ?? ''} className={`${cls} resize-none`} style={inputStyle} />
            </div>
            {/* Tax exemption (migration 198). Every new quote, work order and invoice for
                this account starts exempt on what is ticked here. Parts and labor are
                separate: which is taxable varies by state and by job. */}
            {exemptCols && (
              <div className="sm:col-span-2 rounded-lg p-4 space-y-3" style={{ border: '1px solid var(--hd-border)' }} data-testid="fleet-tax-exemption">
                <p className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Sales tax exemption</p>
                <div className="flex gap-6 flex-wrap">
                  <label className="flex items-center gap-2 text-sm text-white">
                    <input type="checkbox" name="tax_exempt_parts" defaultChecked={exemptCols.tax_exempt_parts === true} /> Exempt on parts
                  </label>
                  <label className="flex items-center gap-2 text-sm text-white">
                    <input type="checkbox" name="tax_exempt_labor" defaultChecked={exemptCols.tax_exempt_labor === true} /> Exempt on labor
                  </label>
                </div>
                <div>
                  <label className={lbl} style={{ color: 'var(--hd-text-faint)' }}>Exemption certificate number</label>
                  <input name="tax_exempt_certificate" defaultValue={String(exemptCols.tax_exempt_certificate ?? '')}
                    placeholder="Required when exempt" className={cls} style={inputStyle} />
                </div>
              </div>
            )}
          </div>
          <div className="flex gap-3 pt-2">
            <button type="submit" className="px-6 py-2.5 rounded-lg text-sm font-semibold text-on-accent" style={{ background: HD_ORANGE }}>Save Account</button>
            <Link href={`/hd/fleet-accounts/${account.id}`} className="px-4 py-2.5 rounded-lg text-sm border" style={{ color: 'var(--hd-text-muted)', borderColor: 'var(--hd-border)' }}>Cancel</Link>
          </div>
        </form>
      </main>
    )
  }

  const unitList = (units ?? []) as Unit[]
  const woList   = (workOrders ?? []) as WorkOrder[]

  const openWoCount = kpiRows.filter(w => w.status === 'open' || w.status === 'in_progress').length
  const totalBilled = kpiRows.reduce((s, w) => s + Number(w.total_amount ?? 0), 0)

  return (
    <main className="flex-1 p-4 sm:p-6">
      {/* Breadcrumb + header */}
      <div className="mb-6">
        <Link href="/hd/fleet-accounts" className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
          ← Fleet Accounts
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3 mt-2">
          <div>
            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>HD Suite · Fleet Account</p>
            <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">{account.fleet_name}</h1>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Link
              href={`/hd/fleet-accounts/${account.id}?edit=1`}
              className="px-4 py-2.5 rounded-lg text-sm font-semibold"
              style={{ color: 'var(--hd-info)', border: '1px solid var(--hd-border)' }}
            >
              Edit
            </Link>
            <Link
              href={`/hd/work-orders?fleet_account_id=${account.id}`}
              className="px-4 py-2.5 rounded-lg text-sm font-semibold text-on-accent"
              style={{ background: HD_ORANGE }}
            >
              + New Work Order
            </Link>
          </div>
        </div>
        {savedMsg && (
          <p className="text-sm px-4 py-3 mt-3 rounded-lg" style={{ background: 'rgba(34,197,94,0.12)', color: 'var(--hd-positive)', border: '1px solid rgba(34,197,94,0.3)' }}>
            ✓ Account updated
          </p>
        )}
        {exemption && (
          <p data-testid="fleet-tax-exempt-badge" className="text-sm px-4 py-3 mt-3 rounded-lg" style={{ background: 'rgba(96,165,250,0.12)', color: 'var(--hd-info)', border: '1px solid rgba(96,165,250,0.3)' }}>
            {exemptionPrintLine(exemption)}
          </p>
        )}
      </div>

      {/* KPI row */}
      <div className="grid grid-cols-3 gap-4 mb-6">
        {[
          { label: 'Fleet Units',  value: unitList.length,      color: 'var(--hd-info)' },
          { label: 'Open Orders',  value: openWoCount,          color: openWoCount > 0 ? 'var(--hd-accent-text)' : '#ffffff' },
          { label: 'Total Billed', value: fmtMoney(totalBilled), color: 'var(--hd-positive)' },
        ].map(k => (
          <div key={k.label} className="rounded-xl p-4 sm:p-5 flex flex-col gap-1" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
            <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>{k.label}</p>
            <p className="font-condensed font-bold text-2xl sm:text-3xl leading-none" style={{ color: textTone(k.color) }}>{k.value}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Account info */}
        <div className="rounded-xl p-5 h-fit" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="font-condensed font-bold text-white text-lg tracking-wide mb-4">ACCOUNT INFO</p>
          {[
            { label: 'Contact',  value: account.contact_name },
            { label: 'Phone',    value: account.contact_phone },
            { label: 'Email',    value: account.contact_email },
            { label: 'Address',  value: account.address },
            { label: 'Added',    value: fmtDate(account.created_at) },
          ].map(({ label, value }) => (
            <div key={label} className="flex justify-between gap-4 py-2.5 border-b text-sm" style={{ borderColor: 'var(--hd-border)' }}>
              <span className="shrink-0" style={{ color: 'var(--hd-text-faint)' }}>{label}</span>
              <span className="text-right text-white">{value || '—'}</span>
            </div>
          ))}
          {account.notes && (
            <div className="mt-4">
              <p className="text-xs uppercase tracking-widest mb-1.5" style={{ color: 'var(--hd-text-faint)' }}>Notes</p>
              <p className="text-sm leading-relaxed" style={{ color: 'rgba(var(--hd-ink-rgb), 0.7)' }}>{account.notes}</p>
            </div>
          )}
          {/* The fleet's own login: units, PM due, repair history, sheets, and his invoices
              as printed for him - never cost, markup or internal notes. */}
          <FleetManagerAccess fleetAccountId={account.id} />
        </div>

        {/* Units + work orders */}
        <div className="lg:col-span-2 space-y-6">
          {/* Fleet units */}
          <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
            <div className="flex items-center justify-between mb-4">
              <p className="font-condensed font-bold text-white text-lg tracking-wide">FLEET UNITS</p>
              <Link href={`/hd/fleet-units?new=1&fleet_account_id=${account.id}`} className="text-xs" style={{ color: 'var(--hd-accent-text)' }}>Manage units →</Link>
            </div>
            {unitList.length === 0 ? (
              <p className="text-sm py-6 text-center" style={{ color: 'var(--hd-text-faint)' }}>No units assigned to this account yet.</p>
            ) : (
              <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
                {unitList.map(u => {
                  const st = UNIT_STATUS_STYLE[u.status ?? 'active'] ?? UNIT_STATUS_STYLE.active
                  return (
                    <div key={u.id} className="py-3 flex items-center gap-3">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-white font-medium">
                          {u.unit_number}
                          {u.truck_trailer_number ? <span style={{ color: 'var(--hd-text-faint)' }}> · {u.truck_trailer_number}</span> : null}
                        </p>
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                          {[u.year, u.manufacturer, u.model].filter(Boolean).join(' ')}
                          {u.unit_type ? ` · ${u.unit_type}` : ''}
                        </p>
                      </div>
                      {u.total_hours != null && (
                        <span className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{Number(u.total_hours).toFixed(0)} hrs</span>
                      )}
                      <span className="text-xs font-medium" style={{ color: textTone(st.color) }}>{st.label}</span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Work orders */}
          <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
            <div className="flex items-center justify-between mb-4">
              <p className="font-condensed font-bold text-white text-lg tracking-wide">WORK ORDERS</p>
              <Link href="/hd/work-orders" className="text-xs" style={{ color: 'var(--hd-accent-text)' }}>All work orders →</Link>
            </div>
            {woList.length === 0 ? (
              <p className="text-sm py-6 text-center" style={{ color: 'var(--hd-text-faint)' }}>No work orders for this account yet.</p>
            ) : (
              <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
                {woList.map(w => {
                  const st = WO_STATUS_STYLE[w.status ?? 'open'] ?? WO_STATUS_STYLE.open
                  return (
                    <Link key={w.id} href={`/hd/work-orders/${w.id}`} className="py-3 flex items-center gap-3 transition-opacity hover:opacity-80">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-white font-medium">{w.work_order_number ?? `WO-${w.id.slice(0, 6).toUpperCase()}`}</p>
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                          {w.service_type ?? 'Service'} · {fmtDate(w.completed_at ?? w.created_at)}
                        </p>
                      </div>
                      {w.total_amount != null && Number(w.total_amount) > 0 && (
                        <span className="text-sm font-medium text-white">{fmtMoney(w.total_amount)}</span>
                      )}
                      <span className="text-xs px-2 py-0.5 rounded-full font-medium" style={{ background: st.bg, color: textTone(st.color) }}>
                        {st.label}
                      </span>
                    </Link>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}
