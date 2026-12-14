'use client'

// The DRAFTS group above the work order list (lib/hd/work-order-draft). A draft has no
// number - it shows DRAFT - and opens the New Work Order form with what was entered.

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { DRAFT_STALE_DAYS } from '@/lib/hd/work-order-draft'

export interface DraftRow { id: string; customer_name: string; service_type: string | null; summary: string; created_at: string }

export default function DraftList({ drafts, hidden }: { drafts: DraftRow[]; hidden: number }) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)
  if (!drafts.length && !hidden) return null

  async function discard(id: string) {
    if (!confirm('Discard this draft? What was entered on it is deleted.')) return
    setBusy(id)
    try {
      const res = await fetch(`/api/hd/work-orders/drafts/${id}`, { method: 'DELETE' })
      if (!res.ok) window.alert((await res.json().catch(() => ({}))).error ?? 'Could not discard the draft.')
      router.refresh()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="rounded-xl mb-6" data-testid="hd-wo-drafts" style={{ background: 'var(--hd-card)', border: '1px dashed var(--hd-border)' }}>
      <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: drafts.length ? '1px solid var(--hd-border)' : 'none' }}>
        <p className="font-condensed font-bold text-white tracking-wide">DRAFTS</p>
        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
          Not work orders yet - no number until saved.
          {hidden > 0 ? ` ${hidden} empty draft${hidden === 1 ? '' : 's'} older than ${DRAFT_STALE_DAYS} days hidden.` : ''}
        </p>
      </div>
      {drafts.map(d => (
        <div key={d.id} className="px-4 py-3 flex flex-wrap items-center gap-3" style={{ borderTop: '1px solid var(--hd-border)' }} data-testid="hd-wo-draft-row">
          <span className="text-[10px] font-bold px-2 py-0.5 rounded" style={{ background: 'var(--hd-inner)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>DRAFT</span>
          <Link href={`/hd/work-orders?draft=${d.id}`} className="text-sm font-semibold text-white hover:underline">{d.customer_name || '(no customer)'}</Link>
          <span className="text-xs" style={{ color: 'var(--hd-text-muted)' }}>{[d.service_type, d.summary].filter(Boolean).join(' - ')}</span>
          <span className="ml-auto text-xs" style={{ color: 'var(--hd-text-faint)' }}>started {d.created_at.slice(0, 10)}</span>
          <button type="button" onClick={() => void discard(d.id)} disabled={busy === d.id}
            className="px-2 py-1 rounded text-xs" style={{ color: 'var(--hd-negative)', border: '1px solid rgba(239,68,68,0.3)' }}>
            Discard
          </button>
        </div>
      ))}
    </div>
  )
}
