// verify-quote-defaults.ts - a new LD quote / work order never prices on rates that
// have not arrived (lib/document-rate-seed).
//
//   npx tsx scripts/verify-quote-defaults.ts
//
// THE BUG: NewQuoteForm did useState(defaults.labor_rate) etc. useState reads its
// argument on the first render only, which is before useDocumentDefaults' fetch
// resolves - so the form locked in 0 / 0 / 0 forever and saved quotes at $0/hr with no
// tax (QT-2026-0015 on the test account: rate 0, tax 0, a 1.0 h labor line at $0).
//
// The repo has no DOM test runner, so this proves it two ways:
//   1. The sequence the form's effect runs - first render, the fetch landing late, a
//      tech typing, a fetch failing - through the SAME functions the form calls.
//   2. The real NewQuoteForm and WorkOrderForm rendered to HTML in each state, asserting
//      the inputs as rendered: disabled and empty while waiting, never a 0 shown as a
//      setting; the real numbers once the defaults are here.

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  defaultsReady, initialRates, seedUntouchedRates, ratesSeeded, rateWaitingText, type DocumentRates,
} from '../src/lib/document-rate-seed'
import { documentDefaultsFrom, NO_DOCUMENT_DEFAULTS } from '../src/lib/document-defaults'
import NewQuoteForm from '../src/components/financials/NewQuoteForm'
;(globalThis as unknown as { React: typeof React }).React = React

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

// The shop's real settings, through the product's own reader (a profiles row's columns).
const SHOP = documentDefaultsFrom({ default_labor_rate: 135, default_parts_markup_percent: 30, default_tax_percent: 7.75 })
const REAL = { labor_rate: SHOP.laborRate, markup_percent: SHOP.markupPct, tax_percent: SHOP.taxPct }
const ZERO = { labor_rate: NO_DOCUMENT_DEFAULTS.laborRate, markup_percent: NO_DOCUMENT_DEFAULTS.markupPct, tax_percent: NO_DOCUMENT_DEFAULTS.taxPct }
check('fixture: the reader gives 135 / 30 / 7.75, and zeroes before the fetch', REAL.labor_rate === 135 && REAL.markup_percent === 30 && REAL.tax_percent === 7.75 && ZERO.labor_rate === 0)

console.log('\n1. The sequence the form runs')
const waiting = { loaded: false, failed: false }, landed = { loaded: true, failed: false }, broke = { loaded: true, failed: true }

// The fetch is slow: first render happens with the zeroes.
let r: DocumentRates = initialRates(ZERO, defaultsReady(waiting))
check('first render, fetch pending: every rate is null - not 0', r.labor_rate === null && r.markup_percent === null && r.tax_percent === null)
r = seedUntouchedRates(r, ZERO, defaultsReady(waiting))
check('the effect does nothing while the fetch is pending', !ratesSeeded(r))
r = seedUntouchedRates(r, REAL, defaultsReady(landed))
check('the fetch lands late: the form ends with the real rate, markup and tax',
  r.labor_rate === 135 && r.markup_percent === 30 && r.tax_percent === 7.75, JSON.stringify(r))
const again = seedUntouchedRates(r, REAL, true)
check('a later render changes nothing (the effect settles)', again === r)

// The tech types a markup; then the defaults arrive (or re-arrive) - never overwritten.
let t: DocumentRates = { ...initialRates(ZERO, false), markup_percent: 45 }
t = seedUntouchedRates(t, REAL, true)
check('a typed value is never overwritten when the defaults land', t.markup_percent === 45 && t.labor_rate === 135 && t.tax_percent === 7.75, JSON.stringify(t))
t = { ...t, labor_rate: 0 }
check('a typed 0 is the tech\'s choice and stays 0', seedUntouchedRates(t, REAL, true).labor_rate === 0)

// The fetch fails: the hook reports loaded + failed with zeroes.
let f: DocumentRates = initialRates(ZERO, defaultsReady(waiting))
f = seedUntouchedRates(f, ZERO, defaultsReady(broke))
check('the fetch fails: the rates stay null (never seeded with the zeroes)', !ratesSeeded(f) && f.labor_rate === null)
check('and the input says the settings did not load', rateWaitingText(broke) === 'Settings did not load' && rateWaitingText(waiting) === 'Loading…')

// Already loaded when the form opens (the defaults arrived first).
const open = initialRates(REAL, true)
check('opened after the fetch: seeded at once', open.labor_rate === 135 && open.tax_percent === 7.75)

console.log('\n2. NewQuoteForm as rendered')
const render = (defaults: typeof REAL, state: { loaded: boolean; failed: boolean }, laborHours?: number) =>
  renderToStaticMarkup(React.createElement(NewQuoteForm, {
    defaults, defaultsState: state, onCreated: () => {}, onCancel: () => {},
    ...(laborHours ? { seed: { source: 'booking', laborHours } as never } : {}),
  }))
const inputs = (html: string) => Object.fromEntries((['labor', 'markup', 'tax'] as const).map(k =>
  [k, html.match(new RegExp(`<input[^>]*data-testid="quote-rate-${k}"[^>]*>`))?.[0] ?? '']))
const val = (tag: string) => tag.match(/\svalue="([^"]*)"/)?.[1]

const pend = render(ZERO, waiting)
const pi = inputs(pend)
check('while loading: all three inputs render', !!pi.labor && !!pi.markup && !!pi.tax)
check('while loading: all three are disabled and empty - no 0 shown as a setting',
  Object.values(pi).every(tag => /\sdisabled=""/.test(tag) && val(tag) === '' && /placeholder="Loading…"/.test(tag)), JSON.stringify(Object.values(pi).map(val)))
check('while loading: totals and the line editor wait; Create Quote is disabled',
  pend.includes('data-testid="quote-rates-waiting"') && pend.includes('data-testid="quote-lines-waiting"')
  && /<button[^>]*disabled=""[^>]*>Create Quote<\/button>/.test(pend))

const fails = render(ZERO, broke)
const fi = inputs(fails)
check('fetch failed: the inputs stay disabled and empty, saying so - not 0',
  Object.values(fi).every(tag => /\sdisabled=""/.test(tag) && val(tag) === '' && /placeholder="Settings did not load"/.test(tag)))

const done = render(REAL, landed)
const di = inputs(done)
check('loaded: the real 135 / 30 / 7.75, editable',
  val(di.labor) === '135' && val(di.markup) === '30' && val(di.tax) === '7.75' && Object.values(di).every(tag => !/\sdisabled=""/.test(tag)),
  JSON.stringify(Object.values(di).map(val)))
check('loaded: the totals render', !done.includes('quote-rates-waiting'))

void (async () => {
console.log('\n3. WorkOrderForm ("Single job") - its defaults are read on the server')
// LD work orders get their defaults from loadDocumentDefaultsState on the page, before
// any HTML exists - there is no client fetch to race. The gap was a FAILED read, whose
// zeroes "Single job" would have seeded. It now refuses and says why.
try {
  const { default: WorkOrderForm } = await import('../src/components/work-orders/WorkOrderForm')
  // The form calls useRouter(); a stub router through Next's own context mounts it.
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime')
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} }
  const wo = (failed: boolean) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never },
    React.createElement(WorkOrderForm as never, { defaults: REAL, defaultsFailed: failed } as never)))
  const bad = wo(true), good = wo(false)
  check('a failed defaults read shows the notice by the pricing choice', bad.includes('data-testid="wo-defaults-failed"'))
  check('a good read shows no notice', !good.includes('wo-defaults-failed'))
} catch (e) {
  check('WorkOrderForm renders on the server', false, e instanceof Error ? e.message.split('\n')[0] : String(e))
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
})()
