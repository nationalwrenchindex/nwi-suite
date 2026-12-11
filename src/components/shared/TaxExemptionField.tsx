'use client'

// The document's tax exemption (migration 198, lib/tax-exemption): exempt on parts
// and/or labor, with the certificate number. Starts from the customer's default; a
// change here is this document only and never touches the customer's account.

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
  value, onChange, disabled = false, testId = 'tax-exemption',
}: {
  value: ExemptionDraft
  onChange: (next: ExemptionDraft) => void
  disabled?: boolean
  testId?: string
}) {
  // Any edit here makes it this document's own, no longer the customer's default.
  const set = (patch: Partial<ExemptionDraft>) => onChange({ ...value, ...patch, from: 'document' })
  const exempt = value.parts || value.labor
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
