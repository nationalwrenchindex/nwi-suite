'use client'

import { useEffect, useState } from 'react'
import { taxSettingsFrom, type TaxSettings } from '@/lib/tax'

// Reads the shop's tax settings (Settings → Sales Tax) for the quote, work order and
// invoice forms in both products. Replaces useDefaultTaxPercent, which returned one
// rate and could not express "parts are taxed and labor is not".
//
// Returns null until the fetch resolves, so a caller can tell "not loaded yet" from
// a genuine 0% rate and avoid prefilling a form with a zero the tech did not choose.
//
// useTaxSettingsState (Dec 19, 2026) adds the third state: `loaded` is false while the
// fetch is in flight and true once it has answered - with settings, or with none
// because it failed. null-while-loading and null-because-it-failed are different: the
// first must not be priced at all, the second falls back to the form's own rate.

export interface TaxSettingsState {
  settings: TaxSettings | null
  /** True once the fetch has answered, success or not. "Not loaded" is never "0%". */
  loaded: boolean
}

export function useTaxSettingsState(): TaxSettingsState {
  const [state, setState] = useState<TaxSettingsState>({ settings: null, loaded: false })

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/user/profile')
        if (!res.ok) { if (!cancelled) setState({ settings: null, loaded: true }); return }
        const json = await res.json()
        // taxSettingsFrom carries the pre-migration-140 fallback: no tax columns
        // means labor stays taxed at default_tax_percent, which is what the forms
        // did before the split. It never falls back to a 0% rate -- that would
        // under-collect, and under-collected tax is money the shop owes itself.
        if (!cancelled) setState({ settings: taxSettingsFrom(json), loaded: true })
      } catch {
        // Leave the form on its own defaults rather than blocking the tech.
        if (!cancelled) setState({ settings: null, loaded: true })
      }
    })()
    return () => { cancelled = true }
  }, [])

  return state
}

export function useTaxSettings(): TaxSettings | null {
  return useTaxSettingsState().settings
}
