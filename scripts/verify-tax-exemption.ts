// VERIFY lib/tax-exemption (migration 198): the customer default, the document
// override, the certificate rule, and that parts and labor stay separate buckets.
//
//   npx tsx scripts/verify-tax-exemption.ts
//
// Pure: no database, no network. Settings are Kurt's real shop settings read Dec 11,
// 2026 (a560c8b6: parts taxed at 7, labor untaxed) and a both-taxed shop.

import {
  parseExemption, customerExemption, exemptionForWrite, customerExemptionForWrite,
  exemptSettings, exemptionPrintLine, type TaxExemption,
} from '../src/lib/tax-exemption'
import { computeTax, documentTaxSettings, type TaxSettings } from '../src/lib/tax'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const KURT: TaxSettings = { tax_parts: true, tax_labor: false, tax_rate_parts: 7, tax_rate_labor: 7 }
const BOTH: TaxSettings = { tax_parts: true, tax_labor: true, tax_rate_parts: 7.75, tax_rate_labor: 7.75 }
const base = { parts: 279.33, labor: 500 }

// ── the certificate rule ──
check('an exemption with no certificate is refused', 'error' in exemptionForWrite({ parts: true, labor: false, certificate: '  ' }))
check('an exempt customer with no certificate is refused', 'error' in customerExemptionForWrite({ tax_exempt_parts: true, tax_exempt_certificate: '' }))
check('an exemption on nothing stores as not exempt', JSON.stringify(exemptionForWrite({ parts: false, labor: false, certificate: 'X' })) === '{"value":null}')
check('null clears it', JSON.stringify(exemptionForWrite(null)) === '{"value":null}')
const okW = exemptionForWrite({ parts: true, labor: true, certificate: ' NC-E595E-0042 ', from: 'customer' })
check('a valid one stores trimmed, with where it came from',
  'value' in okW && okW.value?.certificate === 'NC-E595E-0042' && okW.value.from === 'customer', JSON.stringify(okW))
check('a customer form that sends no exemption keys changes nothing', JSON.stringify(customerExemptionForWrite({ first_name: 'x' })) === '{"update":{}}')
check('a malformed stored value reads as not exempt', parseExemption({ parts: true }) === null && parseExemption('yes') === null)

// ── the customer default ──
const fleet = customerExemption({ tax_exempt_parts: true, tax_exempt_labor: true, tax_exempt_certificate: 'NC-E595E-0042' })
check('an exempt customer yields a document exemption from the customer', fleet?.from === 'customer' && fleet.parts && fleet.labor)
check('a customer not exempt yields none', customerExemption({ tax_exempt_parts: false, tax_exempt_labor: false, tax_exempt_certificate: 'X' }) === null)
check('a customer row from before 198 yields none', customerExemption({}) === null)

// ── pricing, per bucket ──
const all: TaxExemption = { parts: true, labor: true, certificate: 'C-1', from: 'customer' }
const partsOnly: TaxExemption = { parts: true, labor: false, certificate: 'C-2', from: 'document' }
const laborOnly: TaxExemption = { parts: false, labor: true, certificate: 'C-3', from: 'document' }

const tAll = computeTax(base, exemptSettings(BOTH, all, null, BOTH)!)
check('fully exempt: no tax', tAll.taxAmount === 0, String(tAll.taxAmount))
check('and both buckets are still recorded, separately, as exempt',
  tAll.breakdown.parts?.taxed === false && tAll.breakdown.labor?.taxed === false &&
  tAll.breakdown.parts.base === 279.33 && tAll.breakdown.labor.base === 500, JSON.stringify(tAll.breakdown))

const tParts = computeTax(base, exemptSettings(BOTH, partsOnly, null, BOTH)!)
check('parts exempt only: labor still taxed', tParts.breakdown.parts?.taxed === false && tParts.breakdown.labor?.taxed === true &&
  tParts.taxAmount === Math.round(500 * 0.0775 * 100) / 100, String(tParts.taxAmount))
const tLabor = computeTax(base, exemptSettings(BOTH, laborOnly, null, BOTH)!)
check('labor exempt only: parts still taxed', tLabor.breakdown.labor?.taxed === false && tLabor.breakdown.parts?.taxed === true &&
  tLabor.taxAmount === Math.round(279.33 * 0.0775 * 100) / 100, String(tLabor.taxAmount))

check('no exemption: settings returned untouched', exemptSettings(KURT, null, null, KURT) === KURT)
check('a legacy single-rate document with no exemption stays single-rate', exemptSettings(null, null, null, KURT) === null)
const legacyExempt = exemptSettings(null, partsOnly, null, KURT)
check('a legacy document made exempt is priced in buckets on the shop settings',
  !!legacyExempt && legacyExempt.tax_parts === false && legacyExempt.tax_labor === KURT.tax_labor, JSON.stringify(legacyExempt))

// ── lifting an exemption ──
// The document was stored exempt on parts, so its breakdown recorded parts taxed:false.
// "Recorded beats settings" would keep it untaxed forever; lifting must restore the shop's.
const storedExempt = computeTax(base, exemptSettings(KURT, partsOnly, null, KURT)!).breakdown
const reopened = documentTaxSettings(storedExempt, KURT, 7)
check('(the recorded breakdown alone would keep parts untaxed)', reopened?.tax_parts === false)
const lifted = exemptSettings(reopened, null, partsOnly, KURT)!
const tLifted = computeTax(base, lifted)
check('lifting the parts exemption taxes parts again at the shop rate', lifted.tax_parts === true && lifted.tax_rate_parts === 7 &&
  tLifted.taxAmount === Math.round(279.33 * 0.07 * 100) / 100, `${JSON.stringify(lifted)} -> ${tLifted.taxAmount}`)
check('and leaves labor as the shop has it (untaxed for this shop)', lifted.tax_labor === false)
// A bucket the shop itself does not tax is never "restored" into tax by a lift.
const liftedLabor = exemptSettings(documentTaxSettings(computeTax(base, exemptSettings(KURT, laborOnly, null, KURT)!).breakdown, KURT, 7), null, laborOnly, KURT)!
check('lifting a labor exemption on a shop that does not tax labor leaves labor untaxed', liftedLabor.tax_labor === false)

// ── the printed line ──
check('prints which buckets and the certificate', exemptionPrintLine(all) === 'Tax exempt (parts and labor) - certificate C-1' &&
  exemptionPrintLine(laborOnly) === 'Tax exempt (labor) - certificate C-3' && exemptionPrintLine(null) === null)

console.log(`\n  ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
