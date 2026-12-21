'use client'

// The DRAFTS group above the quote list (lib/hd/quote-draft) - the work order's
// DraftList, for quotes. A draft has no number - it shows DRAFT - and opens the New
// Quote form with what was entered.

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { DRAFT_STALE_DAYS } from '@/lib/hd/quote-draft'

export interface QuoteDraftRow { id: string; customer_name: string; summary: string; created_at: string }

export default function QuoteDraftList({ drafts, hidden }: { drafts: QuoteDraftRow[]; hidden: number }) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)
  if (!drafts.length && !hidden) return null

  async function discard(id: string) {
    if (!confirm('Discard this draft? What was entered on it is deleted.')) return
    setBusy(id)
    try {
      const res = await fetch(`/api/hd/quotes/drafts/${id}`, { method: 'DELETE' })
      if (!res.ok) window.alert((await res.json().catch(() => ({}))).error ?? 'Could not discard the draft.')
      router.refresh()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="rounded-xl mb-6" data-testid="hd-quote-drafts" style={{ background: '#FFFFFF', border: '1px dashed #D1D5DB' }}>
      <div className="px-4 py-3 flex items-center justify-between gap-3" style={{ borderBottom: drafts.length ? '1px solid #E5E7EB' : 'none' }}>
        <p className="font-condensed font-bold tracking-wide" style={{ color: '#1A1A1A' }}>DRAFTS</p>
        <p className="text-xs" style={{ color: 'var(--paper-muted)' }}>
          Not quotes yet - no number until saved, never sent, never in a total.
          {hidden > 0 ? ` ${hidden} empty draft${hidden === 1 ? '' : 's'} older than ${DRAFT_STALE_DAYS} days hidden.` : ''}
        </p>
      </div>
      {drafts.map(d => (
        <div key={d.id} className="px-4 py-3 flex flex-wrap items-center gap-3" style={{ borderTop: '1px solid #F3F4F6' }} data-testid="hd-quote-draft-row">
          <span className="text-[10px] font-bold px-2 py-0.5 rounded" style={{ background: '#F3F4F6', color: '#374151', border: '1px solid #E5E7EB' }}>DRAFT</span>
          <Link href={`/hd/quotes/new?draft=${d.id}`} className="text-sm font-semibold hover:underline" style={{ color: '#1A1A1A' }}>{d.customer_name || '(no customer)'}</Link>
          <span className="text-xs" style={{ color: 'var(--paper-muted)' }}>{d.summary}</span>
          <span className="ml-auto text-xs" style={{ color: 'var(--paper-muted)' }}>started {d.created_at.slice(0, 10)}</span>
          <button type="button" onClick={() => void discard(d.id)} disabled={busy === d.id}
            className="px-2 py-1 rounded text-xs" style={{ color: '#DC2626', border: '1px solid rgba(239,68,68,0.3)' }}>
            Discard
          </button>
        </div>
      ))}
    </div>
  )
}
