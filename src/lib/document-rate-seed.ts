// ─── Seeding a new document's rates from the shop's defaults, once they exist ────
//
// THE BUG (Dec 19, 2026). NewQuoteForm seeded labor rate, markup and tax with
// useState(defaults.x). useState reads its argument on the FIRST render only, and the
// first render happens before useDocumentDefaults' profile fetch resolves - so the form
// locked in NO_DOCUMENT_DEFAULTS (0 / 0 / 0) for good. A quote saved that way billed
// labor at $0/hr with no tax and looked normal (QT-2026-0015 on the test account).
//
// THE RULE (use-document-defaults' header): `loaded` is a third state, never "the shop
// bills nothing". So a rate is NULL until the defaults have arrived, the input is
// disabled while it is null, and it is filled from the defaults ONCE - only where the
// field is still null, so nothing the tech typed is ever overwritten. A failed fetch
// leaves the fields null and disabled: 0 is never shown as a real setting.
//
// Same pattern and guard as the service call fee (callFee === null) in NewQuoteForm.

export interface DocumentRates {
  labor_rate:     number | null
  markup_percent: number | null
  tax_percent:    number | null
}

export type RateDefaults = { labor_rate: number; markup_percent: number; tax_percent: number }

/** The defaults are usable: the fetch resolved AND succeeded. */
export function defaultsReady(s: { loaded: boolean; failed?: boolean }): boolean {
  return s.loaded && !s.failed
}

/** The rates a form starts with: the defaults when they are already here, else null. */
export function initialRates(defaults: RateDefaults, ready: boolean): DocumentRates {
  return ready
    ? { labor_rate: defaults.labor_rate, markup_percent: defaults.markup_percent, tax_percent: defaults.tax_percent }
    : { labor_rate: null, markup_percent: null, tax_percent: null }
}

/**
 * Fills every still-null rate from the defaults, once they are ready. A field that holds
 * a number - seeded already, or typed by the tech - is returned unchanged. Returns the
 * SAME object when nothing changes, so an effect calling it settles.
 */
export function seedUntouchedRates(current: DocumentRates, defaults: RateDefaults, ready: boolean): DocumentRates {
  if (!ready) return current
  const next: DocumentRates = {
    labor_rate:     current.labor_rate     ?? defaults.labor_rate,
    markup_percent: current.markup_percent ?? defaults.markup_percent,
    tax_percent:    current.tax_percent    ?? defaults.tax_percent,
  }
  return next.labor_rate === current.labor_rate && next.markup_percent === current.markup_percent
    && next.tax_percent === current.tax_percent ? current : next
}

/** True when every rate has a real value and the document can be priced and saved. */
export function ratesSeeded(r: DocumentRates): r is { labor_rate: number; markup_percent: number; tax_percent: number } {
  return r.labor_rate !== null && r.markup_percent !== null && r.tax_percent !== null
}

/** What a rate input shows while there is no value yet. */
export function rateWaitingText(s: { loaded: boolean; failed?: boolean }): string {
  return s.loaded && s.failed ? 'Settings did not load' : 'Loading…'
}
