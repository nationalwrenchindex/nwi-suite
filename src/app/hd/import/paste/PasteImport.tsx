'use client'

// PASTE TO IMPORT (lib/hd/paste-import): paste, parse, review, save. No mapping screen -
// a heading row places the columns, or the default order shown below does.

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { DEFAULT_ORDER, PASTE_FIELDS, parsePaste, type PasteKind } from '@/lib/hd/paste-import'

const HD_ORANGE = '#E85D24'
const card = { background: 'var(--hd-card)', border: '1px solid var(--hd-border)' } as React.CSSProperties

export default function PasteImport() {
  const [kind, setKind] = useState<PasteKind>('customers')
  const [text, setText] = useState('')
  const [reviewed, setReviewed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [result, setResult] = useState<{ imported?: number; skipped?: Array<{ line: number; reason: string }>; error?: string } | null>(null)

  const parsed = useMemo(() => (reviewed && text.trim() ? parsePaste(text, kind) : null), [reviewed, text, kind])
  const good = parsed ? parsed.rows.filter(r => !r.problems.length).length : 0
  const labelOf = (key: string) => PASTE_FIELDS[kind].find(f => f.key === key)?.label ?? key

  async function save() {
    setSaving(true)
    setResult(null)
    try {
      const res = await fetch('/api/hd/import/paste', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, text }),
      })
      const json = await res.json().catch(() => ({}))
      setResult(res.ok ? json : { ...json, error: json.error ?? `Save failed (${res.status})` })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="max-w-5xl mx-auto space-y-4">
      <div>
        <Link href="/hd/import" className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>← Import Data</Link>
        <h1 className="font-condensed font-bold text-3xl text-white tracking-wide mt-1">PASTE TO IMPORT</h1>
        <p className="text-sm" style={{ color: 'var(--hd-text-muted)' }}>
          Copy rows from a spreadsheet or a list and paste them below. Check the review, then save.
        </p>
      </div>

      <div className="rounded-xl p-4 space-y-3" style={card}>
        <div className="flex gap-2">
          {(['customers', 'units'] as const).map(k => (
            <button key={k} type="button" data-testid={`paste-kind-${k}`}
              onClick={() => { setKind(k); setReviewed(false); setResult(null) }}
              className="px-4 py-2 rounded-lg text-sm font-semibold"
              style={kind === k ? { background: HD_ORANGE, color: '#1A1A1A' } : { background: 'var(--hd-inner)', color: 'var(--hd-text)', border: '1px solid var(--hd-border)' }}>
              {k === 'customers' ? 'Customers' : 'Units'}
            </button>
          ))}
        </div>
        <p className="text-xs" style={{ color: 'var(--hd-text-faint)' }}>
          With a heading row, columns are placed by their headings ({PASTE_FIELDS[kind].map(f => f.label).join(', ')}).
          Without one, the order is: {DEFAULT_ORDER[kind].map(labelOf).join(', ')}.
        </p>
        <textarea value={text} onChange={e => { setText(e.target.value); setReviewed(false); setResult(null) }}
          rows={10} data-testid="paste-text"
          placeholder={kind === 'customers' ? 'Customer\tContact\tPhone\tEmail\tAddress' : 'Unit #\tMake\tModel\tYear\tSerial\tHours\tCustomer'}
          className="w-full px-3 py-2 rounded-lg text-sm font-mono text-white"
          style={{ background: 'var(--hd-inner)', border: '1px solid var(--hd-border)' }} />
        <button type="button" onClick={() => setReviewed(true)} disabled={!text.trim()} data-testid="paste-review"
          className="px-5 py-2.5 rounded-lg text-sm font-semibold disabled:opacity-50" style={{ background: HD_ORANGE, color: '#1A1A1A' }}>
          Review
        </button>
      </div>

      {parsed && (
        <div className="rounded-xl p-4 space-y-3" style={card} data-testid="paste-review-table">
          <p className="text-sm text-white">
            {parsed.headerFound ? 'Heading row found.' : 'No heading row - the default order was used.'}
            {' '}{good} of {parsed.rows.length} row{parsed.rows.length === 1 ? '' : 's'} ready to save.
            {parsed.overflow > 0 ? ` ${parsed.overflow} rows past the first 1,000 were not read.` : ''}
          </p>
          {parsed.ignoredHeadings.length > 0 && (
            <p className="text-xs" style={{ color: 'var(--hd-warn)' }}>Not imported (no matching field): {parsed.ignoredHeadings.join(', ')}</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr style={{ color: 'var(--hd-text-faint)' }}>
                  <th className="text-left px-2 py-1">Line</th>
                  {parsed.columns.map(c => <th key={c.key} className="text-left px-2 py-1">{c.label}</th>)}
                  <th className="text-left px-2 py-1">Status</th>
                </tr>
              </thead>
              <tbody>
                {parsed.rows.map(r => (
                  <tr key={r.line} style={{ borderTop: '1px solid var(--hd-border)' }} data-testid="paste-row">
                    <td className="px-2 py-1" style={{ color: 'var(--hd-text-faint)' }}>{r.line}</td>
                    {parsed.columns.map(c => <td key={c.key} className="px-2 py-1 text-white">{r.values[c.key] ?? ''}</td>)}
                    <td className="px-2 py-1" style={{ color: r.problems.length ? 'var(--hd-negative)' : 'var(--hd-positive)' }}>
                      {r.problems.length ? `Not saved: ${r.problems.join('; ')}` : 'Ready'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="button" onClick={() => void save()} disabled={saving || good === 0} data-testid="paste-save"
            className="px-5 py-2.5 rounded-lg text-sm font-semibold disabled:opacity-50" style={{ background: HD_ORANGE, color: '#1A1A1A' }}>
            {saving ? 'Saving…' : `Save ${good} ${kind === 'customers' ? 'customer' : 'unit'}${good === 1 ? '' : 's'}`}
          </button>
        </div>
      )}

      {result && (
        <div className="rounded-xl p-4 text-sm" style={card} data-testid="paste-result">
          {result.error
            ? <p style={{ color: 'var(--hd-negative)' }}>{result.error}</p>
            : <p className="text-white">Saved {result.imported ?? 0}.</p>}
          {(result.skipped ?? []).length > 0 && (
            <ul className="mt-2 text-xs space-y-0.5" style={{ color: 'var(--hd-text-muted)' }}>
              {(result.skipped ?? []).map((s, i) => <li key={i}>Line {s.line}: {s.reason}</li>)}
            </ul>
          )}
          {!result.error && (
            <Link href={kind === 'customers' ? '/hd/fleet-accounts' : '/hd/fleet-units'} className="inline-block mt-3 text-sm font-semibold" style={{ color: HD_ORANGE }}>
              View {kind === 'customers' ? 'customers' : 'units'} →
            </Link>
          )}
        </div>
      )}
    </div>
  )
}
