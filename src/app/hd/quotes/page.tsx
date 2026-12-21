import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { checkHDAccess, reeferStandaloneCan } from '@/lib/hd-access'
import QuoteListActions from './QuoteListActions'
import QuoteDraftList from './QuoteDraftList'
import { visibleQuoteDrafts, quoteDraftSummary } from '@/lib/hd/quote-draft'
import { money } from '@/lib/format'

const ORANGE = '#FF6600'
const BLUE   = '#2969B0'

const STATUS_STYLE: Record<string, { bg: string; color: string }> = {
  draft:    { bg: '#F3F4F6', color: 'var(--paper-muted)' },
  sent:     { bg: '#DBEAFE', color: '#2969B0' },
  approved: { bg: '#DCFCE7', color: '#15803d' },
  declined: { bg: '#FEE2E2', color: '#b91c1c' },
}

function fmt(n: number | null) {
  return `${money((n ?? 0))}`
}

function fmtDate(s: string | null) {
  if (!s) return '—'
  return new Date(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

export default async function QuotesPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/hd/login')

  const hasAccess = (await checkHDAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_quotes'))
  if (!hasAccess) redirect('/hd/signup')

  const { data: quotes } = await supabase
    .from('hd_quotes')
    .select('id, quote_number, customer_name, unit_manufacturer, unit_model, total, status, created_at, valid_until')
    .eq('user_id', user.id)
    // Drafts (lib/hd/quote-draft) are not quotes: their own group below, never counted.
    .eq('is_autosave', false)
    .order('created_at', { ascending: false })
    .limit(200)

  const rows = quotes ?? []

  const { data: draftRows } = await supabase
    .from('hd_quotes')
    .select('id, customer_name, unit_id, unit_number, unit_manufacturer, unit_model, unit_serial, truck_make, truck_model, vin, complaint, diagnosis, work_performed, notes, line_items, created_at')
    .eq('user_id', user.id)
    .eq('is_autosave', true)
    .order('created_at', { ascending: false })
    .limit(100)
  const allDrafts = (draftRows ?? []) as Record<string, unknown>[]
  const shownDrafts = visibleQuoteDrafts(allDrafts)

  return (
    <div style={{ background: '#F4F5F7', minHeight: '100dvh', padding: '24px 20px' }}>
      <div style={{ maxWidth: 1100, margin: '0 auto' }}>

        {/* Header */}
        <div className="flex items-center justify-between gap-4 mb-6">
          <div>
            <h1 className="font-condensed text-3xl font-bold" style={{ color: '#1A1A1A', letterSpacing: '0.5px' }}>
              QUOTES
            </h1>
            <p style={{ color: 'var(--paper-muted)', fontSize: 14, marginTop: 2 }}>
              {rows.length} quote{rows.length !== 1 ? 's' : ''}
            </p>
          </div>
          <Link
            href="/hd/quotes/new"
            className="flex items-center gap-2 px-5 py-2.5 rounded-lg font-semibold text-sm text-on-accent"
            style={{ background: ORANGE, minHeight: 44 }}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            New Quote
          </Link>
        </div>

        <QuoteDraftList
          drafts={shownDrafts.map(d => ({ id: String(d.id), customer_name: String(d.customer_name ?? ''), summary: quoteDraftSummary(d), created_at: String(d.created_at ?? '') }))}
          hidden={allDrafts.length - shownDrafts.length}
        />

        {/* Table */}
        <div style={{ background: '#FFFFFF', borderRadius: 12, border: '1px solid #E5E7EB', overflow: 'hidden' }}>
          {rows.length === 0 ? (
            <div className="text-center py-16">
              <svg className="w-12 h-12 mx-auto mb-4" fill="none" stroke="#D1D5DB" strokeWidth={1.5} viewBox="0 0 24 24">
                <path d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              <p style={{ color: 'var(--paper-muted)', fontSize: 15 }}>No quotes yet</p>
              <Link
                href="/hd/quotes/new"
                className="inline-block mt-4 px-5 py-2 rounded-lg font-semibold text-sm text-on-accent"
                style={{ background: ORANGE }}
              >
                Create your first quote
              </Link>
            </div>
          ) : (
            <>
              {/* Desktop table (md+) */}
              <div className="hidden md:block">
                <div
                  className="grid gap-3 px-4 py-3 text-xs font-semibold uppercase tracking-wide"
                  style={{
                    gridTemplateColumns: '140px 1fr 1fr 90px 90px 120px auto',
                    background: '#F9FAFB',
                    borderBottom: '1px solid #E5E7EB',
                    color: 'var(--paper-muted)',
                  }}
                >
                  <span>Quote #</span>
                  <span>Customer</span>
                  <span>Unit</span>
                  <span>Total</span>
                  <span>Status</span>
                  <span>Date</span>
                  <span>Actions</span>
                </div>

                {rows.map(q => {
                  const st = STATUS_STYLE[q.status] ?? STATUS_STYLE.draft
                  return (
                    <div
                      key={q.id}
                      className="grid gap-3 px-4 py-3 items-center"
                      style={{
                        gridTemplateColumns: '140px 1fr 1fr 90px 90px 120px auto',
                        borderBottom: '1px solid #F3F4F6',
                      }}
                    >
                      <span className="font-mono text-xs font-semibold" style={{ color: 'var(--paper-text)' }}>{q.quote_number}</span>
                      <span className="text-sm font-medium truncate" style={{ color: '#1A1A1A' }}>{q.customer_name}</span>
                      <span className="text-sm truncate" style={{ color: 'var(--paper-muted)' }}>
                        {[q.unit_manufacturer, q.unit_model].filter(Boolean).join(' ') || '—'}
                      </span>
                      <span className="text-sm font-semibold" style={{ color: '#1A1A1A' }}>{fmt(q.total)}</span>
                      <span>
                        <span
                          className="text-xs font-semibold px-2 py-1 rounded-full capitalize"
                          style={{ background: st.bg, color: st.color }}
                        >
                          {q.status}
                        </span>
                      </span>
                      <span className="text-xs" style={{ color: 'var(--paper-muted)' }}>{fmtDate(q.created_at)}</span>
                      <QuoteListActions quoteId={q.id} quoteNumber={q.quote_number} />
                    </div>
                  )
                })}
              </div>

              {/* Mobile cards (below md) */}
              <div className="block md:hidden">
                {rows.map(q => {
                  const st = STATUS_STYLE[q.status] ?? STATUS_STYLE.draft
                  const unit = [q.unit_manufacturer, q.unit_model].filter(Boolean).join(' ')
                  return (
                    <div key={q.id} className="p-4" style={{ borderBottom: '1px solid #F3F4F6' }}>
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span className="font-mono text-xs font-semibold" style={{ color: 'var(--paper-text)' }}>{q.quote_number}</span>
                        <span className="text-xs font-semibold px-2 py-1 rounded-full capitalize" style={{ background: st.bg, color: st.color }}>{q.status}</span>
                      </div>
                      <p className="text-sm font-medium" style={{ color: '#1A1A1A' }}>{q.customer_name}</p>
                      {unit && <p className="text-xs" style={{ color: 'var(--paper-muted)' }}>{unit}</p>}
                      <p className="text-sm mt-1" style={{ color: '#1A1A1A' }}>
                        <span className="font-semibold">{fmt(q.total)}</span>
                        <span style={{ color: 'var(--paper-muted)' }}> • {fmtDate(q.created_at)}</span>
                      </p>
                      <div className="mt-3">
                        <QuoteListActions quoteId={q.id} quoteNumber={q.quote_number} />
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>

        {/* Summary row */}
        {rows.length > 0 && (
          <div className="flex gap-6 mt-4">
            {(['draft','sent','approved','declined'] as const).map(s => {
              const count = rows.filter(q => q.status === s).length
              const st = STATUS_STYLE[s]
              return (
                <div key={s} className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full" style={{ background: st.color }} />
                  <span className="text-xs" style={{ color: 'var(--paper-muted)' }}>
                    {count} {s}
                  </span>
                </div>
              )
            })}
          </div>
        )}

      </div>
    </div>
  )
}
