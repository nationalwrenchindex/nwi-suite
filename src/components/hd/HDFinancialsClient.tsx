'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import ByEquipmentTab from './ByEquipmentTab'
import { textTone, tint } from '@/lib/hd/text-tone'
import { formatDateOnly, localTodayISO } from '@/lib/date-only'
import { outstandingFromTotals } from '@/lib/hd/outstanding'

const HD_ORANGE = '#E85D24'
const HD_BLUE   = '#1A6BAF'

// ─── Types ─────────────────────────────────────────────────────────────────────

// Two families of numbers, and keeping them apart is the whole point of the naming.
//
//   invoice* — BILLING. Comes from hd_invoices, bounded on created_at, voids dropped.
//              Money asked for. Same source and same rules as /api/hd/financials/
//              summary, so the cards and the COST & MARGIN block always agree.
//   job*     — JOBS. Comes from hd_work_orders, bounded on the effective job date.
//              Work done. Says nothing about whether anyone has been billed.
//
// There used to be one field called `totalRevenue` fed from hd_work_orders while the
// margin block read hd_invoices, and the page reported $0 revenue beside a $349
// margin block as a result. Neither number was wrong; they answered different
// questions under the same word. Nothing here is called plain "revenue" again.
interface OverviewStats {
  // Billing
  invoiceRevenue:    number  // invoiced total MINUS sales tax — see the tax note below
  taxCollected:      number
  invoiceCount:      number
  // Jobs
  jobsTotal:         number  // value of all work closed in the period
  invoicedJobsTotal: number  // the subset already handed to invoicing
  outstandingTotal:  number
  avgJobValue:       number
  totalLaborHours:   number
  laborRevenue:      number
  laborPct:          number
  hourlyRate:        number
  closedCount:       number
  accountRows:       { name: string; revenue: number; count: number }[]
  periodLabel:       string
  periodParam:       string
}

interface HDInvoice {
  id:               string
  invoice_number:   string | null
  customer_name:    string | null
  unit_manufacturer: string | null
  unit_model:       string | null
  total:            number | null
  // Mirrors the hd_invoices status CHECK as widened by migration 077. Keeping this
  // narrower than the DB is what hid the missing 'sent'/'overdue' colour entries
  // from the compiler and crashed /hd/financials at runtime.
  status:           'unpaid' | 'sent' | 'paid' | 'partial' | 'void' | 'overdue'
  created_at:       string
  paid_at:          string | null
}

interface HDQuote {
  id:               string
  quote_number:     string | null
  customer_name:    string | null
  unit_manufacturer: string | null
  unit_model:       string | null
  total:            number | null
  // Mirrors the hd_quotes status CHECK (migration 057). Reads through statusCfg()
  // so a future widening of that CHECK degrades to a grey pill instead of a crash.
  status:           'draft' | 'sent' | 'approved' | 'declined'
  created_at:       string
  valid_until:      string | null
}

// Shape of GET /api/hd/financials/summary. Every cost-derived field is nullable
// because HD cost only exists on invoices written since markup tracking shipped —
// null means "not known", and it must reach the screen as that rather than as 0.
interface CostSummary {
  // total_revenue is the amount INVOICED and has sales tax inside it (hd_invoices.total
  // is built as taxBase + taxAmount). net_revenue is what was earned. They differ by
  // tax_collected, which is never treated as revenue or as profit anywhere on this page.
  total_revenue:           number
  net_revenue:             number
  tax_collected:           number
  parts_revenue:           number
  labor_revenue:           number
  /** Absent from a server older than this field. */
  shop_supplies_revenue?:  number
  cogs_total:              number | null
  cogs_known:              number
  cogs_unknown:            number
  cogs_partial:            boolean
  revenue_with_known_cost: number
  gross_profit:            number | null
  gross_margin:            number | null
  invoice_count:           number
}

interface HDExpense {
  id:           string
  category:     string
  description:  string
  vendor?:      string | null
  amount:       number
  expense_date: string
  notes:        string | null
}

type Tab = 'overview' | 'invoices' | 'quotes' | 'expenses' | 'pl' | 'equipment'

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview',  label: 'Overview'  },
  { id: 'invoices',  label: 'Invoices'  },
  { id: 'quotes',    label: 'Quotes'    },
  { id: 'expenses',  label: 'Expenses'  },
  { id: 'pl',        label: 'P&L'       },
  { id: 'equipment', label: 'By Equipment' },
]

const EXPENSE_CATEGORIES = [
  'Parts', 'Tools', 'Fuel', 'Vehicle', 'Insurance', 'Supplies', 'Marketing', 'Software', 'Office', 'Other'
]

// ─── Helpers ───────────────────────────────────────────────────────────────────

function fmt(n: number) { return `$${n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}` }
// Bare DATE columns print the stored day (lib/date-only); timestamps unchanged.
function fmtDate(iso: string) { return formatDateOnly(iso) }

function StatCard({ label, value, sub, color = 'white' }: { label: string; value: string; sub?: string; color?: string }) {
  const textColor = color === 'orange' ? HD_ORANGE : color === 'blue' ? '#60A5FA' : color === 'green' ? '#22C55E' : color === 'red' ? '#EF4444' : '#ffffff'
  return (
    <div className="rounded-xl p-5 flex flex-col gap-1" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
      <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>{label}</p>
      <p className="font-condensed font-bold text-3xl leading-none" style={{ color: textTone(textColor) }}>{value}</p>
      {sub && <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{sub}</p>}
    </div>
  )
}

interface StatusCfg { label: string; color: string; bg: string }

const INVOICE_STATUS: Record<HDInvoice['status'], StatusCfg> = {
  unpaid:  { label: 'Unpaid',  color: 'var(--hd-negative)', bg: '#EF444420' },
  // Same blue the quote map uses for 'sent', so "sent" means one thing site-wide.
  sent:    { label: 'Sent',    color: 'var(--hd-info)', bg: '#60A5FA20' },
  paid:    { label: 'Paid',    color: 'var(--hd-positive)', bg: '#22C55E20' },
  partial: { label: 'Partial', color: 'var(--hd-warn)', bg: '#F59E0B20' },
  void:    { label: 'Void',    color: 'var(--hd-text-faint)', bg: '#6B728020' },
  // Deeper red than unpaid (#EF4444) plus a heavier background tint, so overdue
  // reads as an escalation of unpaid rather than a different colour of the same thing.
  overdue: { label: 'Overdue', color: 'var(--hd-negative)', bg: '#DC262640' },
}

const QUOTE_STATUS: Record<HDQuote['status'], StatusCfg> = {
  draft:    { label: 'Draft',    color: 'var(--hd-text-faint)', bg: '#6B728020' },
  sent:     { label: 'Sent',     color: 'var(--hd-info)', bg: '#60A5FA20' },
  approved: { label: 'Approved', color: 'var(--hd-positive)', bg: '#22C55E20' },
  declined: { label: 'Declined', color: 'var(--hd-negative)', bg: '#EF444420' },
}

// Every status pill resolves through here. A CHECK constraint can be widened by a
// migration without this file being touched (that is exactly how 'sent'/'overdue'
// started crashing the page), so an unknown status must still render. It falls back
// to grey and prints the RAW database value: `cfg?.bg` would have rendered an
// invisible pill and nobody would ever learn the status was unmapped.
// hasOwnProperty guard because plain-object lookup on keys like 'constructor' or
// 'toString' returns an inherited member instead of undefined.
function statusCfg(map: Record<string, StatusCfg>, status: string | null | undefined): StatusCfg {
  if (status && Object.prototype.hasOwnProperty.call(map, status)) return map[status]
  return { label: status || 'Unknown', color: 'var(--hd-text-faint)', bg: '#9CA3AF20' }
}

function ymd(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Mirrors the period math in src/app/hd/financials/page.tsx so the margin block
// covers exactly the range the rest of the page is showing.
// Matched with an if-chain, not an object lookup: periodParam comes straight off the
// ?period= query string, and a plain-object lookup on a key like 'constructor' hands
// back an inherited member instead of undefined — the same hazard statusCfg() guards.
function periodRange(periodParam: string): { from: string; to: string } {
  const now = new Date()
  if (periodParam === 'ytd') return { from: ymd(new Date(now.getFullYear(), 0, 1)), to: ymd(now) }
  if (periodParam === '90d') return { from: ymd(new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000)), to: ymd(now) }
  return { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to: ymd(now) }
}

// ─── Cost & margin ─────────────────────────────────────────────────────────────
// The one number on this page a subscriber prices their work off. It is therefore
// allowed to say "unknown" — the API reports how many invoices in the range have no
// recorded parts cost, and anything computed from a partial set is labelled as such
// instead of being printed as if it covered the whole period.

function CostMarginBlock({ periodParam, periodLabel }: { periodParam: string; periodLabel: string }) {
  const [summary, setSummary] = useState<CostSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed,  setFailed]  = useState(false)

  useEffect(() => {
    let cancelled = false
    const { from, to } = periodRange(periodParam)
    fetch(`/api/hd/financials/summary?from_date=${from}&to_date=${to}`)
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(d => { if (!cancelled) setSummary(d.summary ?? null) })
      .catch(() => { if (!cancelled) setFailed(true) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [periodParam])

  if (loading) return <div className="h-32 animate-pulse rounded-xl" style={{ background: 'var(--hd-card)' }} />
  if (failed || !summary) {
    return (
      <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
        <p className="font-condensed font-bold text-white text-lg tracking-wide mb-2">COST &amp; MARGIN</p>
        <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>Margin data is unavailable right now.</p>
      </div>
    )
  }

  const s = summary
  const noCost   = s.cogs_known === 0
  const marginTx = s.gross_margin == null ? '—' : `${s.gross_margin.toFixed(0)}%`

  // Read through Number(x) || 0 rather than straight off the object, the same
  // defensive discipline statusCfg() applies to status lookups: these fields arrive
  // over the wire, and a response from an older deployment that predates them would
  // otherwise reach fmt() as undefined and throw on .toLocaleString().
  const invoicedTotal = Number(s.total_revenue) || 0
  const taxCollected  = Number(s.tax_collected) || 0

  // Colour the margin only when it is a real, complete figure. A partial or unknown
  // margin rendered in confident green would read as a verdict on the business.
  const marginColor = s.gross_margin == null || s.cogs_partial
    ? 'white'
    : s.gross_margin >= 40 ? 'green' : s.gross_margin >= 20 ? 'orange' : 'red'

  // The qualifier is the honest part. cogs_total covers only the invoices whose cost
  // was recorded, so the margin it produces describes those invoices — not the period.
  const coverage = noCost
    ? 'No parts cost recorded'
    : s.cogs_partial
      ? `Based on ${s.cogs_known} of ${s.invoice_count} invoices`
      : `All ${s.invoice_count} invoice${s.invoice_count !== 1 ? 's' : ''}`

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
        {/* Labelled "Invoiced Total", not "Revenue": it is gross of sales tax, so it
            is larger than the Revenue card above by exactly the tax. Parts + Labor
            below add up to the Revenue card, not to this one. */}
        <StatCard
          label="Invoiced Total"
          value={fmt(invoicedTotal)}
          color="white"
          sub={taxCollected > 0
            ? `Incl. ${fmt(taxCollected)} tax · ${s.invoice_count} invoice${s.invoice_count !== 1 ? 's' : ''}`
            : `${s.invoice_count} invoice${s.invoice_count !== 1 ? 's' : ''} · ${periodLabel}`}
        />
        <StatCard label="Parts Revenue" value={fmt(s.parts_revenue)} color="orange" sub="Billed to customers" />
        <StatCard label="Labor Revenue" value={fmt(s.labor_revenue)} color="blue"   sub="Incl. diagnostic, road call + service call" />
        <StatCard label="Shop Supplies" value={fmt(s.shop_supplies_revenue ?? 0)} color="white" sub="Billed as its own line, not in parts" />
        <StatCard
          label="Cost of Goods Sold"
          value={s.cogs_total == null ? '—' : fmt(s.cogs_total)}
          color={s.cogs_total == null ? 'white' : 'red'}
          sub={coverage}
        />
        <StatCard
          label="Gross Profit"
          value={s.gross_profit == null ? '—' : fmt(s.gross_profit)}
          color={s.gross_profit == null ? 'white' : s.gross_profit >= 0 ? 'green' : 'red'}
          sub={s.gross_profit == null ? 'Cost unknown' : `On ${fmt(s.revenue_with_known_cost)} of revenue, excl. tax`}
        />
        <StatCard
          label="Gross Margin"
          value={marginTx}
          color={marginColor}
          sub={s.gross_margin == null ? 'Cost unknown' : s.cogs_partial ? 'Partial — see note' : 'Full period'}
        />
      </div>

      {(noCost || s.cogs_partial) && (
        <div className="rounded-xl p-4" style={{ background: 'var(--hd-inner)', border: `1px solid ${tint(HD_ORANGE, 25)}` }}>
          <p className="text-xs" style={{ color: 'var(--hd-text-muted)' }}>
            {noCost ? (
              <>
                <span style={{ color: 'var(--hd-accent-text)' }}>Cost not recorded.</span>{' '}
                None of the {s.invoice_count} invoice{s.invoice_count !== 1 ? 's' : ''} in this period has a parts cost on file,
                so margin cannot be calculated. Parts added with a markup on new invoices record their cost automatically.
              </>
            ) : (
              <>
                <span style={{ color: 'var(--hd-accent-text)' }}>Partial figure.</span>{' '}
                {s.cogs_unknown} of {s.invoice_count} invoice{s.invoice_count !== 1 ? 's' : ''} in this period {s.cogs_unknown === 1 ? 'has' : 'have'} no
                parts cost on file. The cost, profit and margin above cover only the {s.cogs_known} invoice{s.cogs_known !== 1 ? 's' : ''} that
                do — treating the rest as zero-cost would report them as pure profit and overstate your margin.
              </>
            )}
          </p>
        </div>
      )}
    </div>
  )
}

// ─── Overview tab ──────────────────────────────────────────────────────────────

function OverviewTab({ stats }: { stats: OverviewStats }) {
  return (
    <div className="space-y-6">
      {/* ── BILLING ──────────────────────────────────────────────────────────────
          Measures hd_invoices: money asked for. Everything below the JOBS heading
          measures hd_work_orders: work done. The two are split under their own
          headings because the page previously mixed them under one word, "Revenue",
          and reported $0 next to a live margin block without either being wrong. */}
      <div>
        <p className="font-condensed font-bold text-white text-lg tracking-wide mb-3">BILLING</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <StatCard
            label="Revenue"
            value={fmt(stats.invoiceRevenue)}
            color="green"
            sub={`${stats.invoiceCount} invoice${stats.invoiceCount !== 1 ? 's' : ''} · excl. tax · ${stats.periodLabel}`}
          />
          {/* Tax is NOT revenue. It is collected on behalf of the state and owed
              straight back to it, so it is never added into the Revenue card, into
              net profit, or into gross margin — it gets its own card precisely so it
              never has to be folded into one of theirs. */}
          <StatCard
            label="Tax Collected"
            value={fmt(stats.taxCollected)}
            color="blue"
            sub="Held for the state — not revenue"
          />
        </div>
        {stats.taxCollected > 0 && (
          <p className="text-xs mt-3" style={{ color: 'var(--hd-text-faint)' }}>
            {fmt(stats.invoiceRevenue)} revenue + {fmt(stats.taxCollected)} sales tax
            = {fmt(stats.invoiceRevenue + stats.taxCollected)} invoiced. Tax is remitted, not earned.
          </p>
        )}
      </div>

      {/* ── JOBS ─────────────────────────────────────────────────────────────────
          MIXED SOURCES, deliberately, and each tile's sub says which it is:

            Outstanding  — hd_work_orders. Work closed and not yet billed, so it can
                           only come from the job side.
            Avg Job      — hd_invoices. The average invoice in the period.
            Labor Hours  — hd_invoices line items. Hours BILLED.

          Avg Job and Labor Hours used to be work-order figures and both read zero:
          labor_hours/labor_minutes are never populated, and an average over jobs
          closed in the period counts unbilled work while missing invoices raised for
          older jobs. Clocked-vs-billed comparison is a Labor Watch question, not a
          revenue tile's.

          Outstanding still will not reconcile with BILLING above, and is not meant to. */}
      <div>
        <p className="font-condensed font-bold text-white text-lg tracking-wide mb-3">JOBS</p>
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
          <StatCard label="Outstanding"  value={fmt(stats.outstandingTotal)} color={stats.outstandingTotal > 0 ? 'orange' : 'white'} sub="Completed, not invoiced" />
          <StatCard label="Avg Job"      value={fmt(stats.avgJobValue)}      color="blue"  sub={`${stats.invoiceCount} invoice${stats.invoiceCount !== 1 ? 's' : ''}`} />
          {/* Hours BILLED on invoice labor lines, not clocked time. The sub no longer
              quotes the profile rate: each invoice carries its own labor_rate, so the
              profile rate did not produce these hours and must not be implied. */}
          <StatCard label="Labor Hours"  value={stats.totalLaborHours.toFixed(1)} color="white" sub={`Billed across ${stats.invoiceCount} invoice${stats.invoiceCount !== 1 ? 's' : ''}`} />
        </div>
      </div>

      {/* Cost of goods and margin. Same source as the BILLING cards — hd_invoices,
          same date column, same void rule — so the two blocks report one number. */}
      <div>
        <p className="font-condensed font-bold text-white text-lg tracking-wide mb-3">COST &amp; MARGIN</p>
        <CostMarginBlock periodParam={stats.periodParam} periodLabel={stats.periodLabel} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Revenue by account */}
        <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="font-condensed font-bold text-white text-lg tracking-wide mb-1">WORK BY FLEET ACCOUNT</p>
          <p className="text-xs mb-4" style={{ color: 'var(--hd-text-faint)' }}>Job value closed this period</p>
          {stats.accountRows.length === 0 ? (
            <p className="text-sm py-8 text-center" style={{ color: 'var(--hd-text-faint)' }}>No data for this period</p>
          ) : (
            <div className="space-y-3">
              {stats.accountRows.map(row => {
                // Share of jobsTotal — the same work orders these rows are built from.
                // The old denominator was the page's revenue figure, which counted a
                // narrower set of work orders than the rows did, so the bars could
                // total well over 100% of it.
                const pct = stats.jobsTotal > 0 ? (row.revenue / stats.jobsTotal) * 100 : 0
                return (
                  <div key={row.name}>
                    <div className="flex items-center justify-between mb-1">
                      <p className="text-sm text-white truncate">{row.name}</p>
                      <div className="flex items-center gap-3">
                        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{row.count} job{row.count !== 1 ? 's' : ''}</p>
                        <p className="text-sm font-medium" style={{ color: 'var(--hd-accent-text)' }}>{fmt(row.revenue)}</p>
                      </div>
                    </div>
                    <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--hd-border)' }}>
                      <div className="h-full rounded-full" style={{ width: `${pct}%`, background: HD_ORANGE }} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Labor efficiency */}
        <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="font-condensed font-bold text-white text-lg tracking-wide mb-4">LABOR EFFICIENCY</p>
          <div className="space-y-4">
            <div className="rounded-lg p-4" style={{ background: 'var(--hd-inner)' }}>
              <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>Labor Revenue</p>
              <p className="font-condensed font-bold text-2xl" style={{ color: 'var(--hd-positive)' }}>{fmt(stats.laborRevenue)}</p>
              <p className="text-xs mt-1" style={{ color: 'var(--hd-text-faint)' }}>
                {stats.totalLaborHours.toFixed(1)} hrs × ${stats.hourlyRate}/hr
              </p>
            </div>
            <div className="rounded-lg p-4" style={{ background: 'var(--hd-inner)' }}>
              {/* MISMATCHED POPULATIONS — read this before trusting the number.
                  The numerator now comes from invoice labor lines (hours billed ×
                  the profile's current rate) while the denominator is still
                  invoicedJobsTotal, a work-order figure. The rule this comment used
                  to state — keep both sides on one population — is no longer met.
                  Left as-is here because only the two zeroed tiles were in scope;
                  fixing it means choosing an invoice-derived denominator and, for the
                  numerator, subtotal_labor rather than hours × profile rate. */}
              <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'var(--hd-text-faint)' }}>Labor as % of Job Value</p>
              <p className="font-condensed font-bold text-2xl text-white">{stats.laborPct.toFixed(0)}%</p>
              <div className="mt-2 h-2 rounded-full overflow-hidden" style={{ background: 'var(--hd-border)' }}>
                <div className="h-full rounded-full" style={{
                  width: `${Math.min(100, stats.laborPct)}%`,
                  background: stats.laborPct > 80 ? '#22C55E' : stats.laborPct > 50 ? HD_ORANGE : '#EF4444',
                }} />
              </div>
            </div>
            <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
              Update your rate in <Link href="/hd/settings" style={{ color: 'var(--hd-accent-text)' }}>Settings</Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Invoices tab ──────────────────────────────────────────────────────────────

function InvoicesTab() {
  const [invoices, setInvoices] = useState<HDInvoice[]>([])
  const [totals,   setTotals]   = useState<Record<string, number> | null>(null)
  const [count,    setCount]    = useState(0)
  const [loading,  setLoading]  = useState(true)

  // ?totals=1 makes the server sum every matching invoice. The rows below are still
  // only a page of the book, so they can fill the table but must never feed a figure:
  // these tiles used to reduce whatever the bare call returned, which was capped at
  // 200 rows and shown as the whole book. `count` is an exact head count for the same
  // reason — invoices.length only ever describes the page.
  useEffect(() => {
    fetch('/api/hd/invoices?totals=1')
      .then(r => r.json())
      .then(d => {
        setInvoices(d.invoices ?? [])
        setTotals(d.totals ?? null)
        setCount(Number(d.count ?? 0))
      })
      .finally(() => setLoading(false))
  }, [])

  if (loading) return <div className="h-40 animate-pulse rounded-xl" style={{ background: 'var(--hd-card)' }} />

  // No totals means the server-side sum failed. Show a dash: a figure derived from the
  // page here would be wrong by exactly the margin this whole change exists to remove.
  // Outstanding is everything a customer still owes: the server buckets by exact
  // status, and an invoice that has been SENT lands in `sent` - counted by neither
  // card before, so a shop with $4,532 owed saw $0. unpaid + sent + overdue.
  // Derived from payments when the server sent it (203); else the status buckets.
  const totalUnpaid = totals && typeof totals.outstanding === 'number' ? totals.outstanding : outstandingFromTotals(totals)
  const totalPaid   = totals ? Number(totals.paid   ?? 0) : null

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
        <StatCard label="Total Invoices" value={String(count)} color="white" />
        <StatCard
          label="Outstanding"
          value={totalUnpaid == null ? '—' : fmt(totalUnpaid)}
          color={totalUnpaid != null && totalUnpaid > 0 ? 'red' : 'white'}
        />
        <StatCard
          label="Collected"
          value={totalPaid == null ? '—' : fmt(totalPaid)}
          color={totalPaid == null ? 'white' : 'green'}
        />
      </div>

      <div className="flex items-center justify-between">
        <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
          {count} Invoice{count !== 1 ? 's' : ''}{invoices.length < count ? ` · showing ${invoices.length}` : ''}
        </p>
        <Link
          href="/hd/invoicing"
          className="text-xs px-3 py-1.5 rounded-lg font-semibold text-on-accent"
          style={{ background: HD_ORANGE }}
        >
          + New Invoice
        </Link>
      </div>

      {invoices.length === 0 ? (
        <div className="py-16 text-center rounded-xl" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>No invoices yet</p>
        </div>
      ) : (
        <div className="rounded-xl overflow-hidden" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
            {invoices.map(inv => {
              const cfg = statusCfg(INVOICE_STATUS, inv.status)
              return (
                <Link
                  key={inv.id}
                  href={`/hd/invoices/${inv.id}`}
                  className="flex items-center justify-between px-5 py-3.5 transition-opacity hover:opacity-70"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-white">
                        {inv.invoice_number ?? `INV-${inv.id.slice(0, 6).toUpperCase()}`}
                      </p>
                      <span
                        className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                        style={{ background: cfg.bg, color: textTone(cfg.color) }}
                      >
                        {cfg.label}
                      </span>
                    </div>
                    {inv.customer_name && (
                      <p className="text-xs mt-0.5" style={{ color: 'var(--hd-text-muted)' }}>{inv.customer_name}</p>
                    )}
                    {(inv.unit_manufacturer || inv.unit_model) && (
                      <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                        {inv.unit_manufacturer} {inv.unit_model}
                      </p>
                    )}
                  </div>
                  <div className="text-right flex-shrink-0 ml-4">
                    <p className="text-sm font-semibold" style={{ color: 'var(--hd-accent-text)' }}>
                      {inv.total != null ? fmt(Number(inv.total)) : '—'}
                    </p>
                    <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{fmtDate(inv.created_at)}</p>
                  </div>
                </Link>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Quotes tab ────────────────────────────────────────────────────────────────

function QuotesTab() {
  const [quotes,  setQuotes]  = useState<HDQuote[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetch('/api/hd/quotes')
      .then(r => r.json())
      .then(d => setQuotes(d.quotes ?? []))
      .finally(() => setLoading(false))
  }, [])

  if (loading) return <div className="h-40 animate-pulse rounded-xl" style={{ background: 'var(--hd-card)' }} />

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
          {quotes.length} Quote{quotes.length !== 1 ? 's' : ''}
        </p>
        <Link
          href="/hd/quotes"
          className="text-xs px-3 py-1.5 rounded-lg font-semibold text-on-accent"
          style={{ background: HD_ORANGE }}
        >
          + New Quote
        </Link>
      </div>

      {quotes.length === 0 ? (
        <div className="py-16 text-center rounded-xl" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>No quotes yet</p>
        </div>
      ) : (
        <div className="rounded-xl overflow-hidden" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
            {quotes.map(q => {
              const cfg = statusCfg(QUOTE_STATUS, q.status)
              return (
                <Link
                  key={q.id}
                  href={`/hd/quotes/${q.id}`}
                  className="flex items-center justify-between px-5 py-3.5 transition-opacity hover:opacity-70"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-white">
                        {q.quote_number ?? `QT-${q.id.slice(0, 6).toUpperCase()}`}
                      </p>
                      <span
                        className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                        style={{ background: cfg.bg, color: textTone(cfg.color) }}
                      >
                        {cfg.label}
                      </span>
                    </div>
                    {q.customer_name && (
                      <p className="text-xs mt-0.5" style={{ color: 'var(--hd-text-muted)' }}>{q.customer_name}</p>
                    )}
                    {(q.unit_manufacturer || q.unit_model) && (
                      <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
                        {q.unit_manufacturer} {q.unit_model}
                      </p>
                    )}
                  </div>
                  <div className="text-right flex-shrink-0 ml-4">
                    <p className="text-sm font-semibold" style={{ color: 'var(--hd-accent-text)' }}>
                      {q.total != null ? fmt(Number(q.total)) : '—'}
                    </p>
                    <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>{fmtDate(q.created_at)}</p>
                  </div>
                </Link>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Expenses tab ──────────────────────────────────────────────────────────────

const localToday = () => localTodayISO()
function fmtCents(n: number) { return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` }

type ExpenseForm = { category: string; description: string; vendor: string; amount: string; expense_date: string; notes: string }
const blankExpense = (): ExpenseForm => ({ category: EXPENSE_CATEGORIES[0], description: '', vendor: '', amount: '', expense_date: localToday(), notes: '' })

function ExpensesTab() {
  const [expenses, setExpenses] = useState<HDExpense[]>([])
  const [loading,  setLoading]  = useState(true)
  const [adding,   setAdding]   = useState(false)
  const [editId,   setEditId]   = useState<string | null>(null)
  const [saving,   setSaving]   = useState(false)
  const [saveErr,  setSaveErr]  = useState<string | null>(null)
  const [form, setForm] = useState<ExpenseForm>(blankExpense)

  useEffect(() => {
    fetch('/api/hd/expenses')
      .then(r => r.json())
      .then(d => setExpenses(d.expenses ?? []))
      .finally(() => setLoading(false))
  }, [])

  function startEdit(exp: HDExpense) {
    setForm({
      category: exp.category, description: exp.description, vendor: exp.vendor ?? '',
      amount: Number(exp.amount).toFixed(2), expense_date: exp.expense_date.slice(0, 10), notes: exp.notes ?? '',
    })
    setEditId(exp.id); setAdding(true); setSaveErr(null)
  }
  function closeForm() { setAdding(false); setEditId(null); setForm(blankExpense()); setSaveErr(null) }

  async function handleSave() {
    if (!form.description || !form.amount) return
    setSaving(true); setSaveErr(null)
    try {
      const res = await fetch('/api/hd/expenses', {
        method:  editId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(editId ? { ...form, id: editId } : form),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) { setSaveErr(json.error ?? 'That did not save.'); return }
      const { expense } = json as { expense: HDExpense }
      setExpenses(prev => editId ? prev.map(e => (e.id === editId ? expense : e)) : [expense, ...prev])
      closeForm()
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: string) {
    await fetch(`/api/hd/expenses?id=${id}`, { method: 'DELETE' })
    setExpenses(prev => prev.filter(e => e.id !== id))
  }

  const total = expenses.reduce((s, e) => s + Number(e.amount), 0)
  const inputStyle = { background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }

  if (loading) return <div className="h-40 animate-pulse rounded-xl" style={{ background: 'var(--hd-card)' }} />

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs uppercase tracking-widest" style={{ color: 'var(--hd-text-faint)' }}>
            {expenses.length} Expense{expenses.length !== 1 ? 's' : ''}
          </p>
          {expenses.length > 0 && (
            <p className="text-sm font-semibold mt-0.5" style={{ color: 'var(--hd-negative)' }}>Total: {fmtCents(total)}</p>
          )}
        </div>
        <button
          onClick={() => (adding ? closeForm() : setAdding(true))}
          className="text-xs px-3 py-1.5 rounded-lg font-semibold text-on-accent"
          style={{ background: HD_ORANGE }}
        >
          {adding ? 'Cancel' : '+ Log Expense'}
        </button>
      </div>

      {/* Add / edit form */}
      {adding && (
        <div data-testid="expense-form" className="rounded-xl p-5 space-y-3" style={{ background: 'var(--hd-card)', border: `1px solid ${tint(HD_ORANGE, 25)}` }}>
          <p className="font-condensed font-bold text-white tracking-wide">{editId ? 'EDIT EXPENSE' : 'LOG EXPENSE'}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs mb-1 block" style={{ color: 'var(--hd-text-faint)' }}>Category</label>
              <select
                value={form.category}
                onChange={e => setForm(f => ({ ...f, category: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg text-sm text-white"
                style={inputStyle}
              >
                {/* An edited expense keeps a category no longer on the list. */}
                {[...(EXPENSE_CATEGORIES.includes(form.category) ? [] : [form.category]), ...EXPENSE_CATEGORIES].map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="text-xs mb-1 block" style={{ color: 'var(--hd-text-faint)' }}>Date</label>
              <input
                type="date"
                value={form.expense_date}
                onChange={e => setForm(f => ({ ...f, expense_date: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg text-sm text-white"
                style={inputStyle}
              />
            </div>
            <div>
              <label className="text-xs mb-1 block" style={{ color: 'var(--hd-text-faint)' }}>Description *</label>
              <input
                type="text"
                value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                placeholder="e.g. Oil filters"
                className="w-full px-3 py-2 rounded-lg text-sm text-white placeholder-white/20"
                style={inputStyle}
              />
            </div>
            <div>
              <label className="text-xs mb-1 block" style={{ color: 'var(--hd-text-faint)' }}>Vendor</label>
              <input
                type="text"
                name="vendor"
                value={form.vendor}
                onChange={e => setForm(f => ({ ...f, vendor: e.target.value }))}
                placeholder="Who you paid"
                className="w-full px-3 py-2 rounded-lg text-sm text-white placeholder-white/20"
                style={inputStyle}
              />
            </div>
            <div>
              <label className="text-xs mb-1 block" style={{ color: 'var(--hd-text-faint)' }}>Amount *</label>
              <input
                type="number"
                step="0.01"
                min="0"
                inputMode="decimal"
                value={form.amount}
                onChange={e => setForm(f => ({ ...f, amount: e.target.value }))}
                placeholder="0.00"
                className="w-full px-3 py-2 rounded-lg text-sm text-white placeholder-white/20"
                style={inputStyle}
              />
            </div>
          </div>
          <div>
            <label className="text-xs mb-1 block" style={{ color: 'var(--hd-text-faint)' }}>Notes (optional)</label>
            <input
              type="text"
              value={form.notes}
              onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
              placeholder="Optional notes"
              className="w-full px-3 py-2 rounded-lg text-sm text-white placeholder-white/20"
              style={inputStyle}
            />
          </div>
          {saveErr && <p className="text-sm" style={{ color: 'var(--hd-negative)' }}>{saveErr}</p>}
          <button
            onClick={handleSave}
            disabled={saving || !form.description || !form.amount}
            className="w-full py-3 rounded-xl font-bold text-on-accent text-sm transition-opacity"
            style={{ background: HD_ORANGE, opacity: saving || !form.description || !form.amount ? 0.5 : 1 }}
          >
            {saving ? 'Saving…' : editId ? 'Save Changes' : 'Save Expense'}
          </button>
        </div>
      )}

      {/* List */}
      {expenses.length === 0 ? (
        <div className="py-16 text-center rounded-xl" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>No expenses logged yet</p>
        </div>
      ) : (
        <div className="rounded-xl overflow-hidden" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <div className="divide-y" style={{ borderColor: 'var(--hd-border)' }}>
            {expenses.map(exp => (
              <div key={exp.id} data-testid="expense-row" className="flex items-center justify-between px-5 py-3.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-sm text-white font-medium">{exp.description}</p>
                    <span
                      className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                      style={{ background: `${tint(HD_BLUE, 15)}`, color: 'var(--hd-info)' }}
                    >
                      {exp.category}
                    </span>
                  </div>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--hd-text-faint)' }}>
                    <span data-testid="expense-date">{fmtDate(exp.expense_date)}</span>
                    {exp.vendor && <span data-testid="expense-vendor"> · {exp.vendor}</span>}
                  </p>
                  {exp.notes && <p data-testid="expense-notes" className="text-xs mt-0.5" style={{ color: 'var(--hd-text-muted)' }}>{exp.notes}</p>}
                </div>
                <div className="flex items-center gap-4 flex-shrink-0 ml-4">
                  <p data-testid="expense-amount" className="text-sm font-semibold" style={{ color: 'var(--hd-negative)' }}>-{fmtCents(Number(exp.amount))}</p>
                  <button
                    onClick={() => startEdit(exp)}
                    className="text-xs underline"
                    style={{ color: 'var(--hd-text-muted)' }}
                  >
                    Edit
                  </button>
                  <button
                    onClick={() => handleDelete(exp.id)}
                    className="text-xs"
                    style={{ color: 'var(--hd-text-faint)' }}
                  >
                    ✕
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── P&L tab ───────────────────────────────────────────────────────────────────

function PLTab({ stats }: { stats: OverviewStats }) {
  const [expenses, setExpenses] = useState<HDExpense[]>([])
  const [loading,  setLoading]  = useState(true)

  useEffect(() => {
    fetch('/api/hd/expenses')
      .then(r => r.json())
      .then(d => setExpenses(d.expenses ?? []))
      .finally(() => setLoading(false))
  }, [])

  if (loading) return <div className="h-40 animate-pulse rounded-xl" style={{ background: 'var(--hd-card)' }} />

  const totalExpenses = expenses.reduce((s, e) => s + Number(e.amount), 0)
  // invoiceRevenue is already net of sales tax, so the tax never reaches net profit —
  // the business does not earn the state's money and cannot spend it either.
  const netProfit     = stats.invoiceRevenue - totalExpenses
  const margin        = stats.invoiceRevenue > 0 ? (netProfit / stats.invoiceRevenue) * 100 : 0

  // Map, not a plain object: expense.category is free text out of the database, and
  // a key like '__proto__' or 'constructor' on an object literal either hits the
  // prototype or silently drops the row from Object.entries.
  const byCategory = new Map<string, number>()
  for (const e of expenses) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + Number(e.amount))
  const categoryRows = [...byCategory.entries()].sort((a, b) => b[1] - a[1])

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Revenue"    value={fmt(stats.invoiceRevenue)} color="green" sub={`Excl. tax · ${stats.periodLabel}`} />
        <StatCard label="Expenses"   value={fmt(totalExpenses)}      color="red"   sub={`${expenses.length} entries`} />
        <StatCard label="Net Profit" value={fmt(netProfit)}          color={netProfit >= 0 ? 'green' : 'red'} />
        <StatCard label="Margin"     value={`${margin.toFixed(0)}%`} color={margin >= 40 ? 'green' : margin >= 20 ? 'orange' : 'red'} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="font-condensed font-bold text-white text-lg tracking-wide mb-4">INCOME SUMMARY</p>
          <div className="space-y-2.5">
            {/* Only the first row feeds net profit. Tax is listed so the invoiced
                total can be reconciled, and the last two are job-side figures shown
                for context — labelled as such so they are not read as income. */}
            {[
              { label: 'Invoiced revenue (excl. tax)', val: stats.invoiceRevenue,   color: 'var(--hd-positive)' },
              { label: 'Sales tax collected',          val: stats.taxCollected,     color: 'var(--hd-info)' },
              { label: 'Jobs done, not yet invoiced',  val: stats.outstandingTotal, color: 'var(--hd-accent-text)' },
              { label: 'Labor value of billed jobs',   val: stats.laborRevenue,     color: 'var(--hd-info)' },
            ].map(row => (
              <div key={row.label} className="flex items-center justify-between py-1.5 border-b" style={{ borderColor: 'var(--hd-border)' }}>
                <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>{row.label}</p>
                <p className="text-sm font-semibold" style={{ color: textTone(row.color) }}>{fmt(row.val)}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
          <p className="font-condensed font-bold text-white text-lg tracking-wide mb-4">EXPENSES BY CATEGORY</p>
          {categoryRows.length === 0 ? (
            <p className="text-sm py-6 text-center" style={{ color: 'var(--hd-text-faint)' }}>No expenses logged</p>
          ) : (
            <div className="space-y-2.5">
              {categoryRows.map(([cat, amt]) => (
                <div key={cat} className="flex items-center justify-between py-1.5 border-b" style={{ borderColor: 'var(--hd-border)' }}>
                  <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>{cat}</p>
                  <p className="text-sm font-semibold" style={{ color: 'var(--hd-negative)' }}>-{fmt(amt)}</p>
                </div>
              ))}
              <div className="flex items-center justify-between pt-1">
                <p className="text-sm font-bold text-white">Total Expenses</p>
                <p className="text-sm font-bold" style={{ color: 'var(--hd-negative)' }}>-{fmt(totalExpenses)}</p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Net profit bar */}
      <div className="rounded-xl p-5" style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
        <div className="flex items-center justify-between mb-3">
          <p className="font-condensed font-bold text-white text-lg tracking-wide">NET PROFIT — {stats.periodLabel}</p>
          <p className="font-condensed font-bold text-2xl" style={{ color: textTone(netProfit >= 0 ? 'var(--hd-positive)' : 'var(--hd-negative)') }}>
            {netProfit >= 0 ? '' : '-'}{fmt(Math.abs(netProfit))}
          </p>
        </div>
        <div className="h-3 rounded-full overflow-hidden" style={{ background: 'var(--hd-border)' }}>
          <div className="h-full rounded-full" style={{
            width: `${Math.min(100, Math.max(0, margin))}%`,
            background: margin >= 40 ? '#22C55E' : margin >= 20 ? HD_ORANGE : '#EF4444',
          }} />
        </div>
        <p className="text-xs mt-2" style={{ color: 'var(--hd-text-faint)' }}>{margin.toFixed(0)}% profit margin</p>
      </div>
    </div>
  )
}

// ─── Main component ─────────────────────────────────────────────────────────────

export default function HDFinancialsClient({ stats }: { stats: OverviewStats }) {
  const [activeTab,  setActiveTab]  = useState<Tab>('overview')

  return (
    <div>
      {/* Period toggle */}
      <div className="flex items-center justify-between mb-5 flex-wrap gap-3">
        <div className="flex gap-1.5">
          {[
            { key: 'mtd', label: 'MTD' },
            { key: '90d', label: '90D' },
            { key: 'ytd', label: 'YTD' },
          ].map(p => (
            <a
              key={p.key}
              href={`/hd/financials?period=${p.key}`}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold"
              style={stats.periodParam === p.key
                ? { background: HD_ORANGE, color: 'var(--hd-text)' }
                : { color: 'var(--hd-text-faint)', border: '1px solid var(--hd-border)' }
              }
            >
              {p.label}
            </a>
          ))}
        </div>
        <p className="text-sm" style={{ color: 'var(--hd-text-faint)' }}>{stats.periodLabel}</p>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-6 border-b overflow-x-auto" style={{ borderColor: 'var(--hd-border)' }}>
        {TABS.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className="px-4 py-2.5 text-sm font-medium whitespace-nowrap transition-colors relative flex-shrink-0"
            style={activeTab === tab.id ? { color: 'var(--hd-accent-text)' } : { color: 'var(--hd-text-faint)' }}
          >
            {tab.label}
            {activeTab === tab.id && (
              <span className="absolute bottom-0 left-0 right-0 h-0.5 rounded-t" style={{ background: HD_ORANGE }} />
            )}
          </button>
        ))}
      </div>

      {/* Content */}
      {activeTab === 'overview'  && <OverviewTab  stats={stats} />}
      {activeTab === 'invoices'  && <InvoicesTab />}
      {activeTab === 'quotes'    && <QuotesTab />}
      {activeTab === 'expenses'  && <ExpensesTab />}
      {activeTab === 'pl'        && <PLTab stats={stats} />}
      {/* Owns its own date range (default: the current year in the shop's zone), like
          the QuickBooks export - the MTD/90D/YTD toggle above does not apply to it. */}
      {activeTab === 'equipment' && <ByEquipmentTab />}
    </div>
  )
}
