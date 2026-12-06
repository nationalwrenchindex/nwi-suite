'use client'

// "Save to a quote or work order" under an HD QuickWrench result (migration 196).
//
// The tech picks one of the shop's open quotes or work orders - and, on a work order,
// the job - and the result is saved onto it as a snapshot: the text as it is now, kept
// with no expiry. Several can go on one document. Internal only.
//
// This does not touch the localStorage 'hd_last_quickwrench_result' hand-off or the
// quote form's "Pull from QuickWrench"; those keep working exactly as before.
//
// Known limit: a diagnostic run BEFORE its quote exists has nothing to attach to here.

import { useState } from 'react'
import type { SnapshotTool } from '@/lib/hd/diagnostic-snapshots'

export interface SnapshotMeta {
  manufacturer: string | null
  model:        string | null
  symptom:      string | null
  captured_at:  string
}

interface QuoteTarget { id: string; number: string; customer: string | null; unit: string | null; status: string }
interface WorkOrderTarget extends QuoteTarget { jobs: Array<{ job_number: number; description: string | null }> }

const HD_ORANGE = '#E85D24'
const btn = 'text-xs font-semibold text-on-accent px-3 py-2 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed'

export default function SaveDiagnosticToDocument({
  tool, analysis, meta,
}: {
  tool: SnapshotTool
  analysis: string
  meta: SnapshotMeta
}) {
  const [open,    setOpen]    = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving,  setSaving]  = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const [savedTo, setSavedTo] = useState<string[]>([])
  const [quotes,  setQuotes]  = useState<QuoteTarget[]>([])
  const [wos,     setWos]     = useState<WorkOrderTarget[]>([])
  // "q:<id>" or "w:<id>"
  const [target,  setTarget]  = useState('')
  const [job,     setJob]     = useState('')

  async function openPicker() {
    setOpen(true)
    setError(null)
    setLoading(true)
    try {
      const res = await fetch('/api/hd/diagnostic-snapshots')
      const json = await res.json().catch(() => ({})) as { quotes?: QuoteTarget[]; work_orders?: WorkOrderTarget[]; error?: string }
      if (!res.ok) throw new Error(json.error ?? 'Could not load your open quotes and work orders.')
      setQuotes(json.quotes ?? [])
      setWos(json.work_orders ?? [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load your open quotes and work orders.')
    } finally {
      setLoading(false)
    }
  }

  const pickedWo = target.startsWith('w:') ? wos.find(w => w.id === target.slice(2)) ?? null : null
  const pickedQuote = target.startsWith('q:') ? quotes.find(q => q.id === target.slice(2)) ?? null : null

  async function save() {
    if (!pickedQuote && !pickedWo) { setError('Pick a quote or work order.'); return }
    setSaving(true)
    setError(null)
    try {
      const res = await fetch('/api/hd/diagnostic-snapshots', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          tool,
          analysis,
          manufacturer: meta.manufacturer,
          model:        meta.model,
          symptom:      meta.symptom,
          captured_at:  meta.captured_at,
          ...(pickedQuote
            ? { quote_id: pickedQuote.id }
            : { work_order_id: pickedWo!.id, job_number: job ? Number(job) : null }),
        }),
      })
      const json = await res.json().catch(() => ({})) as { error?: string }
      if (!res.ok) throw new Error(json.error ?? 'Could not save the diagnostic.')
      const label = pickedQuote
        ? `Quote ${pickedQuote.number}`
        : `Work order ${pickedWo!.number}${job ? `, job ${job}` : ''}`
      setSavedTo(s => [...s, label])
      setTarget('')
      setJob('')
      setOpen(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the diagnostic.')
    } finally {
      setSaving(false)
    }
  }

  const describe = (t: QuoteTarget) => [t.number, t.customer, t.unit].filter(Boolean).join(' - ')

  return (
    <div className="rounded-xl p-4" data-testid="qw-save-to-document"
      style={{ background: 'var(--hd-card)', border: '1px solid var(--hd-border)' }}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold" style={{ color: 'var(--hd-text)' }}>Save to a quote or work order</p>
          <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
            Keeps this result on the job for reference. Shop only - never shown to the customer.
          </p>
        </div>
        {!open && (
          <button type="button" onClick={openPicker} className={btn}
            style={{ background: HD_ORANGE }}>
            Save to job
          </button>
        )}
      </div>

      {savedTo.length > 0 && (
        <p className="text-xs mt-2" style={{ color: 'var(--hd-positive)' }}>
          Saved to {savedTo.join('; ')}.
        </p>
      )}

      {open && (
        <div className="mt-3 space-y-3">
          {loading && <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>Loading open quotes and work orders...</p>}
          {!loading && quotes.length === 0 && wos.length === 0 && !error && (
            <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
              No open quotes or work orders. Create the quote first, then run or reopen this result to save it.
            </p>
          )}
          {!loading && (quotes.length > 0 || wos.length > 0) && (
            <>
              <label className="block">
                <span className="text-xs uppercase tracking-wider block mb-1" style={{ color: 'var(--hd-text-faint)', fontSize: 10 }}>Document</span>
                <select value={target} onChange={e => { setTarget(e.target.value); setJob('') }}
                  className="w-full text-sm rounded-lg px-3 py-2"
                  style={{ background: 'var(--hd-bg)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>
                  <option value="">Pick a quote or work order...</option>
                  {quotes.length > 0 && (
                    <optgroup label="Open quotes">
                      {quotes.map(q => <option key={q.id} value={`q:${q.id}`}>{describe(q)}</option>)}
                    </optgroup>
                  )}
                  {wos.length > 0 && (
                    <optgroup label="Open work orders">
                      {wos.map(w => <option key={w.id} value={`w:${w.id}`}>{describe(w)}</option>)}
                    </optgroup>
                  )}
                </select>
              </label>
              {pickedWo && (
                <label className="block">
                  <span className="text-xs uppercase tracking-wider block mb-1" style={{ color: 'var(--hd-text-faint)', fontSize: 10 }}>Job</span>
                  <select value={job} onChange={e => setJob(e.target.value)}
                    className="w-full text-sm rounded-lg px-3 py-2"
                    style={{ background: 'var(--hd-bg)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>
                    <option value="">Whole work order</option>
                    {pickedWo.jobs.map(j => (
                      <option key={j.job_number} value={String(j.job_number)}>
                        {j.description ? `Job ${j.job_number} - ${j.description}` : `Job ${j.job_number}`}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {error && <p className="text-xs" style={{ color: 'var(--hd-negative)' }}>{error}</p>}
          <div className="flex gap-2 justify-end">
            <button type="button" onClick={() => { setOpen(false); setError(null) }} className={btn}
              style={{ background: 'transparent', color: 'var(--hd-text-faint)', border: '1px solid var(--hd-border)' }}>
              Cancel
            </button>
            <button type="button" onClick={save} disabled={saving || loading || !target} className={btn}
              style={{ background: HD_ORANGE }}>
              {saving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
