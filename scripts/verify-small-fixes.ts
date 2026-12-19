// verify-small-fixes.ts - the Dec 19, 2026 small fixes (overnight Phase 8).
//
//   npx tsx scripts/verify-small-fixes.ts
//
// 8.1 Draft invoices open from the Financials list.
// 8.2 A locked work order's line controls are disabled with the reason (no dead buttons).
// 8.3 HD photo upload says which of its three stages failed.
// 8.4 The HD work order page shows the tax exemption.
// 8.5 The invoice form never prices or saves on tax settings that have not arrived.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { invoiceOpensFromList, LIST_OPENABLE_STATUSES } from '../src/lib/invoice-open'
import { photoUploadMessage } from '../src/lib/hd/photo-upload-errors'
import { exemptionPrintLine, parseExemption } from '../src/lib/tax-exemption'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}
const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8')

// 8.1 - fixtures are the shapes of real rows on 4a8c046f (read Dec 19): a draft from a work
// order is status 'draft', invoice_status 'in_progress', source 'work_order', no quote.
const realDraft = { status: 'draft', invoice_status: 'in_progress', source: 'work_order', source_quote_id: null }
check('a draft from a work order (no quote) opens from the list', invoiceOpensFromList(realDraft.invoice_status))
check('awaiting_payment and paid open', invoiceOpensFromList('awaiting_payment') && invoiceOpensFromList('paid'))
check('void and null do not (the page would bounce them back)', !invoiceOpensFromList('void') && !invoiceOpensFromList(null))
const page = src('src/app/financials/invoices/[id]/page.tsx')
check('the list rule matches the statuses the invoice page renders',
  LIST_OPENABLE_STATUSES.every(s => page.includes(`inv.invoice_status === '${s}'`)))
const tab = src('src/components/financials/InvoicesTab.tsx')
check('the list uses it, and no longer demands a source quote', /const isNavigable = invoiceOpensFromList\(inv\.invoice_status\)/.test(tab) && !/invoice_status === 'in_progress' && !!inv\.source_quote_id\)\s*\|\|/.test(tab))

// 8.2
const editor = src('src/components/shared/LineItemEditor.tsx')
const woForm = src('src/components/work-orders/WorkOrderForm.tsx')
check('the locked work order passes the reason to the editor', /lockedReason=\{WO_LOCKED_REASON\}/.test(woForm))
check('remove is disabled when locked, titled with the reason', /onClick=\{\(\) => remove\(li\._id\)\} disabled=\{locked\}[^>]*title=\{lockedReason \?\? 'Remove item'\}/.test(editor))
check('edit and both moves are disabled when locked', /startEdit\(li\)\} disabled=\{locked\}/.test(editor) && (editor.match(/disabled=\{locked \|\| index ===/g) ?? []).length === 2)
check('the add buttons give way to the reason when locked', /\{locked \? \(\s*<p[^>]*data-testid="line-items-locked">\{lockedReason\}<\/p>/.test(editor))

// 8.3
const msgs = (['prepare', 'store', 'record'] as const).map(s => photoUploadMessage(s, new Error('boom')))
check('three different messages, one per stage', new Set(msgs.map(m => m.split('\n')[0])).size === 3)
check('each carries the underlying reason', msgs.every(m => m.endsWith('(boom)')))
check('a Supabase storage error object (not an Error) still gives its message', photoUploadMessage('store', { message: 'new row violates row-level security policy' }).includes('row-level security'))
const wod = src('src/app/hd/work-orders/[id]/WorkOrderDetail.tsx')
check('the upload sets the stage before each step and reports it', /stage = 'store'/.test(wod) && /stage = 'record'/.test(wod) && /alert\(photoUploadMessage\(stage, err\)\)/.test(wod) && !/Photo upload failed\. Please try again\./.test(wod))

// 8.4
check('the HD work order page prints the exemption line', /exemptionPrintLine\(parseExemption\(wo\.tax_exemption\)\)/.test(wod) && /data-testid="tax-exemption-line"/.test(wod))
check('...in the words every other document uses',
  exemptionPrintLine(parseExemption({ parts: true, labor: false, certificate: 'TX-123', from: 'customer' })) === 'Tax exempt (parts) - certificate TX-123')

// 8.5
const hook = src('src/lib/use-tax-settings.ts')
check('the hook reports loaded separately from the settings', /export function useTaxSettingsState\(\): TaxSettingsState/.test(hook) && /settings: null, loaded: true/.test(hook))
check('the invoice form refuses to save before the settings arrive', /if \(!taxState\.loaded\) \{\s*setFormError\('Your tax settings are still loading/.test(tab))
check('the tax and total say loading, never $0.00 of tax', /taxState\.loaded \? fmt\(taxAmt\) : 'Loading…'/.test(tab) && /taxState\.loaded \? fmt\(total\) : '—'/.test(tab))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
