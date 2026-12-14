'use client'

// The document's tax exemption (migration 198, lib/tax-exemption): exempt on parts
// and/or labor, with the certificate number. Starts from the customer's default; a
// change here is this document only and never touches the customer's account.

import type { CSSProperties } from 'react'
import type { TaxExemption } from '@/lib/tax-exemption'

export interface ExemptionDraft { parts: boolean; labor: boolean; certificate: string; from: 'customer' | 'document' }

export function draftFromExemption(e: TaxExemption | null): ExemptionDraft {
  return e ? { ...e } : { parts: false, labor: false, certificate: '', from: 'document' }
}

/** The value to send: null when exempt on nothing. The server checks the certificate. */
export function exemptionFromDraft(d: ExemptionDraft): TaxExemption | null {
  if (!d.parts && !d.labor) return null
  return { parts: d.parts, labor: d.labor, certificate: d.certificate.trim(), from: d.from }
}

/** The form's own refusal, so a save is stopped before it is sent. */
export function exemptionDraftError(d: ExemptionDraft): string | null {
  return (d.parts || d.labor) && !d.certificate.trim()
    ? 'A tax exemption needs the exemption certificate number.'
    : null
}

export default function TaxExemptionField({
  value, onChange, disabled = false, testId = 'tax-exemption', tone = 'dark', inputStyle, accountWord = 'customer',
}: {
  value: ExemptionDraft
  onChange: (next: ExemptionDraft) => void
  disabled?: boolean
  testId?: string
  /** 'hd': the HD forms' inline-styled look (inherits their text colour and input style). */
  tone?: 'dark' | 'hd'
  inputStyle?: CSSProperties
  /** What the default comes from, in words: 'customer' (LD) or 'fleet account' (HD). */
  accountWord?: string
}) {
  // Any edit here makes it this document's own, no longer the customer's default.
  const set = (patch: Partial<ExemptionDraft>) => onChange({ ...value, ...patch, from: 'document' })
  const exempt = value.parts || value.labor
  if (tone === 'hd') {
    const muted: CSSProperties = { opacity: 0.65, fontSize: 11 }
    return (
      <div data-testid={testId} style={{ border: '1px solid rgba(127,127,127,0.35)', borderRadius: 8, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ ...muted, textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 600 }}>Sales tax exemption</span>
          {exempt && value.from === 'customer' && <span style={{ ...muted, fontWeight: 600 }} data-testid={`${testId}-from-account`}>From the {accountWord}</span>}
        </div>
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 14 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={value.parts} disabled={disabled} onChange={e => set({ parts: e.target.checked })} data-testid={`${testId}-parts`} />
            Exempt on parts
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={value.labor} disabled={disabled} onChange={e => set({ labor: e.target.checked })} data-testid={`${testId}-labor`} />
            Exempt on labor
          </label>
        </div>
        {exempt && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span style={muted}>Exemption certificate number</span>
            <input value={value.certificate} disabled={disabled} placeholder="Required" style={inputStyle}
              onChange={e => set({ certificate: e.target.value })} data-testid={`${testId}-certificate`} />
          </label>
        )}
        <span style={muted}>This document only. To exempt every job for this {accountWord}, set it on the {accountWord}.</span>
      </div>
    )
  }
  return (
    <div className="rounded-lg border border-white/10 p-3 space-y-2" data-testid={testId}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <p className="text-white/30 text-xs uppercase tracking-widest">Sales tax exemption</p>
        {exempt && value.from === 'customer' && (
          <span className="text-[10px] text-blue-light">From the customer&apos;s account</span>
        )}
      </div>
      <div className="flex gap-5 flex-wrap text-sm text-white/80">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={value.parts} disabled={disabled} onChange={e => set({ parts: e.target.checked })} />
          Exempt on parts
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={value.labor} disabled={disabled} onChange={e => set({ labor: e.target.checked })} />
          Exempt on labor
        </label>
      </div>
      {exempt && (
        <div>
          <label className="nwi-label text-[10px]">Exemption certificate number</label>
          <input className="nwi-input text-sm" value={value.certificate} disabled={disabled}
            placeholder="Required" onChange={e => set({ certificate: e.target.value })} />
        </div>
      )}
      <p className="text-white/35 text-[11px]">
        This document only. To exempt every job for this customer, set it on the customer.
      </p>
    </div>
  )
}
