'use client'

// The QuickWrench snapshots saved on an HD quote or work order (migration 196), each
// with a Reference button that opens the saved analysis in a panel.
//
// READ ONLY. Opening a panel changes nothing - no status, no save, no reopen - so it
// works the same on a draft, a sent quote, a finalised work order or an invoiced one.
//
// INTERNAL ONLY. Rendered by the shop's own quote, work order and invoice view pages (the
// invoice reads its work order's snapshots through work_order_id), never by
// the customer's approval page, the invoice pay page, the PDF or the fleet portal, and
// hidden when the shop prints its own view.

import { useEffect, useState } from 'react'
import { SNAPSHOT_TOOL_LABEL, groupByJob, type DiagnosticSnapshot } from '@/lib/hd/diagnostic-snapshots'

type Variant = 'paper' | 'hd'

const THEME: Record<Variant, { card: string; border: string; text: string; faint: string; inner: string; panel: string }> = {
  // The quote view is a light "paper" page.
  paper: { card: '#FFFFFF', border: '#E5E7EB', text: '#1A1A1A', faint: 'var(--paper-muted)', inner: '#F9FAFB', panel: '#FFFFFF' },
  hd:    { card: 'var(--hd-card)', border: 'var(--hd-border)', text: 'var(--hd-text)', faint: 'var(--hd-text-faint)', inner: 'var(--hd-inner)', panel: 'var(--hd-card)' },
}

function when(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function title(s: DiagnosticSnapshot): string {
  return [SNAPSHOT_TOOL_LABEL[s.tool], s.model || s.manufacturer].filter(Boolean).join(' - ')
}

export default function DiagnosticReference({
  snapshots, variant, jobLabels = {},
}: {
  snapshots: DiagnosticSnapshot[]
  variant: Variant
  /** job_number -> "Job 2 - Replace compressor", for a work order's headings. */
  jobLabels?: Record<number, string>
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  const t = THEME[variant]
  const open = snapshots.find(s => s.id === openId) ?? null

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenId(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  if (snapshots.length === 0) return null
  const groups = groupByJob(snapshots)
  const showHeadings = groups.length > 1 || groups[0].job != null

  return (
    <section className="print:hidden rounded-xl p-5 mb-5" data-testid="diagnostic-reference"
      style={{ background: t.card, border: `1px solid ${t.border}` }}>
      <h3 className="text-xs font-semibold uppercase tracking-widest mb-1" style={{ color: t.faint }}>
        QuickWrench reference
      </h3>
      <p className="text-xs mb-4" style={{ color: t.faint }}>
        Saved diagnostics for this job. Shop only - never shown to the customer.
      </p>

      <div className="space-y-4">
        {groups.map(g => (
          <div key={g.job ?? 'doc'}>
            {showHeadings && (
              <p className="text-xs font-semibold mb-2" style={{ color: t.text }}>
                {g.job == null ? 'Whole document' : (jobLabels[g.job] ?? `Job ${g.job}`)}
              </p>
            )}
            <ul className="space-y-2">
              {g.snapshots.map(s => (
                <li key={s.id} className="flex items-center gap-3 rounded-lg px-3 py-2"
                  style={{ background: t.inner, border: `1px solid ${t.border}` }}>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate" style={{ color: t.text }}>{title(s)}</p>
                    <p className="text-xs truncate" style={{ color: t.faint }}>
                      {[s.symptom, when(s.captured_at)].filter(Boolean).join(' - ')}
                    </p>
                  </div>
                  <button type="button" onClick={() => setOpenId(s.id)}
                    data-testid="diagnostic-reference-open"
                    className="text-xs font-semibold px-3 py-1.5 rounded-lg flex-shrink-0"
                    style={{ color: t.text, border: `1px solid ${t.border}`, background: 'transparent' }}>
                    Reference
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 print:hidden"
          style={{ background: 'rgba(0,0,0,0.55)' }}
          onClick={() => setOpenId(null)}
          role="dialog" aria-modal="true" aria-label={title(open)}>
          <div className="w-full max-w-2xl max-h-[85dvh] flex flex-col rounded-xl"
            style={{ background: t.panel, border: `1px solid ${t.border}` }}
            onClick={e => e.stopPropagation()}>
            <div className="flex items-start gap-3 px-5 py-4" style={{ borderBottom: `1px solid ${t.border}` }}>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold" style={{ color: t.text }}>{title(open)}</p>
                <p className="text-xs mt-0.5" style={{ color: t.faint }}>
                  {[open.symptom, `Captured ${when(open.captured_at)}`].filter(Boolean).join(' - ')}
                </p>
              </div>
              <button type="button" onClick={() => setOpenId(null)} aria-label="Close"
                className="text-sm px-2" style={{ color: t.faint }}>
                Close
              </button>
            </div>
            <div className="overflow-y-auto px-5 py-4">
              <p className="text-sm whitespace-pre-wrap leading-relaxed" style={{ color: t.text }}
                data-testid="diagnostic-reference-text">
                {open.analysis}
              </p>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
