import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import HDTrialBanner from '@/components/hd/HDTrialBanner'
import { provisionHdFromCheckoutSession } from '@/lib/hd-provision'
import { money } from '@/lib/format'
import { textTone, tint } from '@/lib/hd/text-tone'
import { REEFER_STANDALONE_TIER, REEFER_STANDALONE_PRICE_DOLLARS } from '@/lib/reefer-standalone'
import { onReeferSurface } from '@/lib/reefer-surface'

export const metadata = { title: 'Dashboard — NWI HD Suite' }

const HD_TIER_PRICES: Record<string, number> = {
  hd_reefer:  79,
  hd_starter: 49,
  hd_pro:     99,
  hd_elite:   159,
  // The /reefer product renders this same dashboard; its trial banner names its price.
  [REEFER_STANDALONE_TIER]: REEFER_STANDALONE_PRICE_DOLLARS,
}

const HD_ORANGE = '#E85D24'
const HD_BLUE   = '#1A6BAF'

function KpiCard({
  label, value, sub, color = 'white',
}: {
  label: string; value: string | number; sub?: string; color?: string
}) {
  // Theme tokens: '#ffffff' and the 400-weight hues were white / pastel on the light card.
  const textColor = color === 'orange' ? 'var(--hd-accent-text)' : color === 'blue' ? 'var(--hd-info)' : color === 'red' ? 'var(--hd-negative)' : color === 'green' ? 'var(--hd-positive)' : 'var(--hd-text)'
  return (
    <div
      className="rounded-xl p-5 flex flex-col gap-1"
      style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}
    >
      <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>{label}</p>
      <p className="font-condensed font-bold text-3xl leading-none" style={{ color: textTone(textColor) }}>{value}</p>
      {sub && <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{sub}</p>}
    </div>
  )
}

export default async function HDDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string }>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  // The same dashboard on /reefer, in reefer words. Nothing it reads or counts changes.
  const reefer = await onReeferSurface()
  const product = reefer ? 'NWI Reefer' : 'HD Suite'
  // Every link stays on the surface the dashboard is shown on. /reefer used to link to
  // /hd/... and relied on the middleware to bounce each click back to /reefer.
  const base = reefer ? '/reefer' : '/hd'

  // Arriving straight from Stripe checkout. Grant access from the session now
  // rather than waiting on the webhook, which can land after this page renders
  // and would otherwise show a paying subscriber an empty, locked dashboard.
  const { session_id: checkoutSessionId } = await searchParams
  if (checkoutSessionId) {
    const provisioned = await provisionHdFromCheckoutSession(user.id, checkoutSessionId)
    if (!provisioned.ok) {
      // Non-fatal: the webhook is still the source of truth and will catch up.
      console.error('[hd/dashboard] checkout provisioning skipped:', provisioned.reason)
    }
  }

  const [{ data: profile }, { data: hdSub }] = await Promise.all([
    supabase
      .from('profiles')
      .select('full_name, business_name')
      .eq('id', user.id)
      .single(),
    supabase
      .from('subscriptions')
      .select('status, current_period_end, tier')
      .eq('user_id', user.id)
      .eq('vertical', 'heavy_duty')
      .maybeSingle(),
  ])

  const isTrialing      = hdSub?.status === 'trialing' && !!hdSub.current_period_end
  const trialMonthPrice = HD_TIER_PRICES[hdSub?.tier ?? ''] ?? 49

  // Parallel data fetch
  const [
    { data: units,      count: unitCount },
    { data: workOrders, count: openWOCount },
    { data: recentPMs },
    { data: epaLog },
    { data: invoices },
    { data: hdInvoices },
    { data: pmUnits },
  ] = await Promise.all([
    supabase
      .from('hd_units')
      .select('id, unit_number, manufacturer, model, status, total_hours, next_pm_due_hours, last_pm_date, last_pm_type', { count: 'exact' })
      .eq('user_id', user.id)
      .eq('status', 'active')
      .not('active', 'is', false) // retired units are not in the fleet count or PM alerts
      .order('unit_number')
      .limit(20),

    supabase
      .from('hd_work_orders')
      .select('id, work_order_number, status, service_type, total_amount, created_at', { count: 'exact' })
      .eq('user_id', user.id)
      .in('status', ['open', 'in_progress'])
      .order('created_at', { ascending: false })
      .limit(5),

    supabase
      .from('hd_pm_checklists')
      .select('id, pm_type, completed_at, flagged_items, alarm_codes_found, unit_id')
      .eq('user_id', user.id)
      .not('completed_at', 'is', null)
      .order('completed_at', { ascending: false })
      .limit(5),

    supabase
      .from('hd_epa_log')
      .select('id, date, refrigerant_type, action, pounds')
      .eq('user_id', user.id)
      .order('date', { ascending: false })
      .limit(5),

    supabase
      .from('hd_work_orders')
      .select('total_amount')
      .eq('user_id', user.id)
      .eq('status', 'invoiced')
      .gte('created_at', new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString()),

    supabase
      .from('hd_invoices')
      .select('total, status, due_date')
      .eq('user_id', user.id)
      .in('status', ['sent', 'overdue', 'unpaid']),

    // All active units' PM readings (unbounded) for the "Units Due for PM" count.
    supabase
      .from('hd_units')
      .select('total_hours, next_pm_due_hours')
      .eq('user_id', user.id)
      .eq('status', 'active')
      .not('active', 'is', false),
  ])

  const mtdRevenue = (invoices ?? []).reduce((s, i) => s + Number(i.total_amount ?? 0), 0)

  // Overdue = explicitly flagged overdue, or past its due date and not yet paid.
  const todayStr = new Date().toISOString().slice(0, 10)
  const overdueInvoices = (hdInvoices ?? []).filter(i =>
    i.status === 'overdue' || (i.due_date && String(i.due_date) < todayStr),
  )
  const overdueCount  = overdueInvoices.length
  const overdueAmount = overdueInvoices.reduce((s, i) => s + Number(i.total ?? 0), 0)

  // Units overdue for PM or due within 150 hours.
  const pmDueCount = (pmUnits ?? []).filter(u => {
    if (u.next_pm_due_hours == null || u.total_hours == null) return false
    return Number(u.next_pm_due_hours) - Number(u.total_hours) <= 150
  }).length
  const today      = new Date()
  const dayLabel   = today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })

  // Units due for PM (within 200 hours)
  const pmDueSoon = (units ?? []).filter(u =>
    u.next_pm_due_hours !== null &&
    u.total_hours !== null &&
    Number(u.next_pm_due_hours) - Number(u.total_hours) <= 200
  )

  const alarmCount = (recentPMs ?? []).filter(p =>
    p.alarm_codes_found && String(p.alarm_codes_found).trim().length > 0
  ).length

  const totalEpaLbs = (epaLog ?? []).reduce((s, e) => s + Number(e.pounds), 0)

  return (
    <main className="flex-1 p-4 sm:p-6 space-y-6">

      {/* Trial banner */}
      {isTrialing && hdSub?.current_period_end && (
        <HDTrialBanner
          trialEndISO={hdSub.current_period_end}
          monthlyPrice={trialMonthPrice}
        />
      )}

      {/* Header */}
      <div
        className="rounded-2xl px-6 py-6 relative overflow-hidden"
        style={{ background: `linear-gradient(135deg, ${HD_BLUE} 0%, #0d3460 100%)` }}
      >
        <div className="absolute -right-8 -top-8 w-40 h-40 rounded-full pointer-events-none" style={{ background: 'rgba(var(--hd-ink-rgb), 0.04)' }} />
        <div className="absolute right-10 bottom-0 w-16 h-16 rounded-full pointer-events-none" style={{ background: `${tint(HD_ORANGE, 15)}` }} />
        <div className="relative z-10">
          <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-muted)' }}>
            {product} · {dayLabel}
          </p>
          <h1 className="font-condensed font-bold text-3xl text-white tracking-wide">
            {profile?.full_name ?? user.email}
          </h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--hd-text-muted)' }}>{profile?.business_name ?? product}</p>
        </div>
      </div>

      {/* KPI grid */}
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
        <KpiCard label="MTD Revenue" value={`$${mtdRevenue.toLocaleString()}`} color="green" sub="Invoiced this month" />
        <KpiCard label={reefer ? 'Active Reefer Units' : 'Active Fleet Units'} value={unitCount ?? 0} color="blue" sub="Active units" />
        <KpiCard label="Open Work Orders" value={openWOCount ?? 0} color="orange" />
        <KpiCard label="Active Alarm Codes" value={alarmCount} color={alarmCount > 0 ? 'red' : 'white'} sub="From recent PMs" />
        <Link href={`${base}/fleet-units`} className="rounded-xl transition-opacity hover:opacity-80">
          <KpiCard
            label="Units Due for PM"
            value={pmDueCount}
            color={pmDueCount > 0 ? 'red' : 'green'}
            sub={pmDueCount > 0 ? 'Overdue or within 150 hrs' : 'All up to date'}
          />
        </Link>
        <Link href={`${base}/invoices?filter=overdue`} className="rounded-xl transition-opacity hover:opacity-80">
          <KpiCard
            label="Overdue Invoices"
            value={overdueCount}
            color={overdueCount > 0 ? 'red' : 'white'}
            sub={overdueCount > 0 ? `$${overdueAmount.toLocaleString()} outstanding` : 'All current'}
          />
        </Link>
      </div>

      {/* Main grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">

        {/* Open Work Orders */}
        <div className="lg:col-span-2 rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <div className="flex items-center justify-between mb-4">
            <p className="font-condensed font-bold text-white text-lg tracking-wide">OPEN WORK ORDERS</p>
            <Link href={`${base}/work-orders`}
              className="text-xs rounded-lg px-3 py-1.5 border transition-colors"
              style={{ color: 'var(--hd-text-faint)', borderColor: 'var(--hd-border)' }}
            >
              View all →
            </Link>
          </div>
          {!workOrders || workOrders.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>No open work orders</p>
              <Link href={`${base}/work-orders`}
                className="mt-2 inline-block text-xs" style={{ color: 'var(--hd-accent-text)' }}>
                + New Work Order
              </Link>
            </div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
              {workOrders.map(wo => (
                <div key={wo.id} className="py-3 flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-white font-medium">{wo.work_order_number ?? `WO-${wo.id.slice(0, 6).toUpperCase()}`}</p>
                    <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{wo.service_type ?? 'Service'}</p>
                  </div>
                  <span
                    className="text-xs px-2 py-0.5 rounded-full font-medium"
                    style={{
                      background: wo.status === 'in_progress' ? `${HD_ORANGE}25` : 'rgba(var(--hd-ink-rgb), 0.08)',
                      color:      textTone(wo.status === 'in_progress' ? 'var(--hd-accent-text)' : 'var(--hd-text-muted)'),
                    }}
                  >
                    {wo.status === 'in_progress' ? 'In Progress' : 'Open'}
                  </span>
                  {wo.total_amount && (
                    <p className="text-sm font-medium text-white">{money(wo.total_amount)}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* EPA 608 Log summary */}
        <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <div className="flex items-center justify-between mb-4">
            <p className="font-condensed font-bold text-white text-lg tracking-wide">EPA 608 LOG</p>
            <Link href={`${base}/epa-log`} className="text-xs" style={{ color: 'var(--hd-accent-text)' }}>View all →</Link>
          </div>
          <div className="mb-3 p-3 rounded-lg" style={{ background: 'var(--hd-inner)' }}>
            <p className="text-xs uppercase tracking-widest mb-1" style={{ color: 'var(--hd-text-faint)' }}>Total Refrigerant Tracked</p>
            <p className="font-condensed font-bold text-2xl text-white">{totalEpaLbs.toFixed(1)} <span className="text-sm font-normal" style={{ color: 'var(--hd-text-faint)' }}>lbs</span></p>
          </div>
          {!epaLog || epaLog.length === 0 ? (
            <p className="text-xs text-center py-6" style={{ color: 'var(--hd-text-faint)' }}>No EPA log entries</p>
          ) : (
            <div className="space-y-2">
              {epaLog.slice(0, 4).map(e => (
                <div key={e.id} className="flex items-center gap-2 text-xs">
                  <div className="flex-1 truncate" style={{ color: 'rgba(var(--hd-ink-rgb), 0.7)' }}>
                    {e.action} — {e.refrigerant_type}
                  </div>
                  <span style={{ color: 'var(--hd-accent-text)' }}>{Number(e.pounds).toFixed(1)} lbs</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* PM Due Soon */}
      <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
        <div className="flex items-center justify-between mb-4">
          <p className="font-condensed font-bold text-white text-lg tracking-wide">PM DUE SOON</p>
          <Link href={`${base}/pm-schedules`} className="text-xs" style={{ color: 'var(--hd-accent-text)' }}>PM Schedules →</Link>
        </div>
        {pmDueSoon.length === 0 ? (
          <div className="py-8 text-center">
            <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>
              {unitCount === 0 ? 'No fleet units added yet' : 'All units up to date on PMs'}
            </p>
            {unitCount === 0 && (
              <Link href={`${base}/fleet-units`}
                className="mt-2 inline-block text-xs" style={{ color: 'var(--hd-accent-text)' }}>
                {reefer ? '+ Add Reefer Units' : '+ Add Fleet Units'}
              </Link>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {pmDueSoon.map(u => {
              const hoursUntil = u.next_pm_due_hours !== null && u.total_hours !== null
                ? Number(u.next_pm_due_hours) - Number(u.total_hours)
                : null
              const pct = hoursUntil !== null ? Math.max(0, Math.min(100, ((200 - hoursUntil) / 200) * 100)) : 0
              return (
                <div key={u.id}>
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-sm text-white">{u.unit_number} — {u.manufacturer} {u.model}</p>
                    <p className="text-xs" style={{ color: textTone(hoursUntil !== null && hoursUntil <= 0 ? 'var(--hd-negative)' : 'var(--hd-accent-text)') }}>
                      {hoursUntil !== null
                        ? hoursUntil <= 0 ? 'OVERDUE' : `${hoursUntil.toFixed(0)} hrs`
                        : 'No schedule'
                      }
                    </p>
                  </div>
                  <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--hd-border)' }}>
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${pct}%`,
                        background: pct >= 80 ? '#EF4444' : pct >= 60 ? HD_ORANGE : HD_BLUE,
                      }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* HD QuickWrench quick access */}
      <div>
        <p className="text-xs uppercase tracking-widest mb-3" style={{ color: 'var(--hd-text-faint)' }}>Quick Access</p>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { href: `${base}/quickwrench`,   label: reefer ? 'REEFER DIAGNOSTICS' : 'HD QUICKWRENCH', sub: 'Alarm codes & specs', color: 'var(--hd-accent-text)' },
            { href: `${base}/pm-checklist`,  label: 'PM CHECKLIST',   sub: 'Start a new PM',      color: HD_BLUE   },
            { href: `${base}/fleet-units`,   label: reefer ? 'REEFER UNITS' : 'FLEET UNITS', sub: reefer ? 'Manage your reefer units' : 'Manage your fleet', color: 'var(--hd-text-faint)' },
            { href: `${base}/epa-log`,       label: 'EPA 608 LOG',    sub: 'Refrigerant tracking', color: 'var(--hd-text-faint)' },
          ].map(({ href, label, sub, color }) => (
            <Link
              key={href}
              href={href}
              className="rounded-xl p-4 flex flex-col gap-1 transition-opacity hover:opacity-80"
              style={{ background: `${tint(color, 9)}`, border: `1px solid ${tint(color, 21)}` }}
            >
              <p className="font-condensed font-bold text-white text-sm tracking-wide">{label}</p>
              <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{sub}</p>
            </Link>
          ))}
        </div>
      </div>

    </main>
  )
}
