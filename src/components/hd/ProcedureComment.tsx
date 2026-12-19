'use client'

// The comment under one repair line (migration 197), with the QuickWrench box.
//
// The box is UNTICKED by default. Ticking it adds the QuickWrench COMMON FIX - only that
// section (lib/hd/procedures commonFixOf) - to this line's comment; the comment stays
// editable. Unticking takes the fix back out only while it is still there word for word,
// so an edited comment is never wiped. No fix available: the box is disabled and says why.

import { useState } from 'react'
import { withFix, withoutFix } from '@/lib/hd/procedures'

export default function ProcedureComment({
  value, onChange, fix, fixSource, disabled = false, tone, testId,
}: {
  value: string
  onChange: (v: string) => void
  /** The COMMON FIX available to this line, or null when there is none. */
  fix: string | null
  /** Where the fix came from, said beside the box. */
  fixSource?: string | null
  disabled?: boolean
  tone: 'paper' | 'hd'
  testId?: string
}) {
  const [ticked, setTicked] = useState(false)
  const paper = tone === 'paper'
  const text   = paper ? 'var(--paper-text)'  : 'var(--hd-text)'
  const muted  = paper ? 'var(--paper-muted)' : 'var(--hd-text-muted)'
  const border = paper ? '#E5E7EB' : 'var(--hd-border, rgba(255,255,255,0.12))'
  const bg     = paper ? '#FFFFFF' : 'var(--hd-sunken)'

  function toggle(on: boolean) {
    if (!fix) return
    setTicked(on)
    onChange(on ? withFix(value, fix) : withoutFix(value, fix))
  }

  return (
    <div data-testid={testId} className="mt-1.5">
      <textarea
        value={value}
        onChange={e => onChange(e.target.value)}
        disabled={disabled}
        rows={value.includes('\n') || value.length > 90 ? 3 : 1}
        placeholder="Comment / procedure for this line (optional)"
        aria-label="Line comment"
        data-testid={testId ? `${testId}-text` : undefined}
        className="w-full px-2 py-1.5 rounded-lg text-base sm:text-xs"
        style={{ background: bg, color: text, border: `1px solid ${border}`, resize: 'vertical' }}
      />
      <label className="flex items-center gap-2 text-xs mt-1 select-none" style={{ color: fix ? text : muted }}
        title={fix ? undefined : 'No QuickWrench result with a Common Fix for this line.'}>
        <input
          type="checkbox" checked={ticked} disabled={disabled || !fix}
          onChange={e => toggle(e.target.checked)}
          data-testid={testId ? `${testId}-qw` : undefined}
        />
        <span>
          Add QuickWrench common fix
          {fix
            ? (fixSource ? <span style={{ color: muted }}> ({fixSource})</span> : null)
            : <span style={{ color: muted }}> - no QuickWrench result to pull</span>}
        </span>
      </label>
    </div>
  )
}

/** The free-text write-up below a job (or below a quote's lines).
 *
 *  With `fix` given (the HD work order, Dec 19, 2026), the box carries the job's ONE
 *  QuickWrench control. Ticking it APPENDS the COMMON FIX to what is written - it never
 *  replaces it, and a fix already there is not added twice. Unticking takes it back out
 *  only while it is still there word for word (withoutFix), so edited text is never wiped.
 *  Without `fix` (the quote form) the box is exactly as before. */
export function WorkPerformedBox({
  value, onChange, disabled = false, tone, label, testId, fix, fixSource,
}: {
  value: string
  onChange: (v: string) => void
  disabled?: boolean
  tone: 'paper' | 'hd'
  label: string
  testId?: string
  /** The QuickWrench COMMON FIX for this job: null shows the control disabled, saying
   *  why; undefined leaves the control off entirely. */
  fix?: string | null
  fixSource?: string | null
}) {
  const paper = tone === 'paper'
  const [ticked, setTicked] = useState(false)
  const muted = paper ? 'var(--paper-muted)' : 'var(--hd-text-muted)'
  function toggle(on: boolean) {
    if (!fix) return
    setTicked(on)
    onChange(on ? withFix(value, fix) : withoutFix(value, fix))
  }
  const control = fix === undefined ? null : (
    <label className="flex items-center gap-2 text-xs mt-1 select-none" style={{ color: fix ? (paper ? 'var(--paper-text)' : 'var(--hd-text)') : muted }}
      title={fix ? undefined : 'No QuickWrench result with a Common Fix for this job.'}>
      <input
        type="checkbox" checked={ticked} disabled={disabled || !fix}
        onChange={e => toggle(e.target.checked)}
        data-testid={testId ? `${testId}-qw` : undefined}
      />
      <span>
        Add QuickWrench common fix
        {fix
          ? (fixSource ? <span style={{ color: muted }}> ({fixSource})</span> : null)
          : <span style={{ color: muted }}> - no QuickWrench result to pull</span>}
      </span>
    </label>
  )
  return (
    <div className="mt-2">
      <label className="block text-[11px] font-semibold uppercase tracking-wide mb-1"
        style={{ color: paper ? 'var(--paper-muted)' : 'var(--hd-text-muted)' }}>{label}</label>
      <textarea
        value={value}
        onChange={e => onChange(e.target.value)}
        disabled={disabled}
        rows={3}
        placeholder="Work performed / procedure notes (optional). Printed on the invoice only when Print procedures is on."
        data-testid={testId}
        className="w-full px-3 py-2 rounded-lg text-base sm:text-sm"
        style={{
          background: paper ? '#FFFFFF' : 'var(--hd-sunken)',
          color: paper ? 'var(--paper-text)' : 'var(--hd-text)',
          border: `1px solid ${paper ? '#E5E7EB' : 'var(--hd-border, rgba(255,255,255,0.12))'}`,
          resize: 'vertical',
        }}
      />
      {control}
    </div>
  )
}
