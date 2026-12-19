// verify-ai-parts-rules.ts - no AI prompt anywhere asks for a price or an aftermarket
// number, and every prompt that returns parts forbids inventing a part number.
//
//   npx tsx scripts/verify-ai-parts-rules.ts
//
// Dec 19, 2026 (lib/ai-parts-rules). WHOLE REPO, not a list of known files: every .ts and
// .tsx under src/ is read, and every template literal in it that is long enough to be a
// prompt is checked. A new prompt in a new file is covered the day it is written.
//
//   1. no prompt asks for a price, a cost range or a dollar figure ($XX, "Est. $",
//      "cost range", "approximate cost", "price range", "Est. Cost");
//   2. no prompt asks for an aftermarket part number ("(Aftermarket: Brand ...)",
//      "aftermarket part numbers", "OEM and aftermarket");
//   3. every prompt that returns parts (asks for PARTS NEEDED, parts_needed, a parts
//      list or OEM part numbers) forbids inventing a part number;
//   4. the shared module is what the LD and HD prompts read (one wording);
//   5. the Automann string from the field is rejected, Haldex and Bendix kept;
//   6. stripPartPrices removes a price and an "(Aftermarket: ...)" clause from an old
//      cached answer and keeps the OEM number.
// Each pattern is first shown to FIND the line it exists to catch (a check that cannot
// fail proves nothing).

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { AI_PARTS_RULES, PART_NUMBER_RULE, CROSS_REFERENCE_RULE, NO_PRICE_RULE, stripPartPrices } from '../src/lib/ai-parts-rules'
import { filterCrossReferences } from '../src/lib/parts/cross-reference-filter'
import { TRUCK_SYSTEM_PROMPT, TRUCK_WEB_SEARCH_DIRECTIVE } from '../src/lib/hd/truck-diagnostic'
import { SYSTEM_PROMPT as TECH_GUIDE_PROMPT } from '../src/lib/tech-guide'

let pass = 0, fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++; else fail++
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

const ROOT = join(__dirname, '..')
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(n => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : []
  })
}
const files = walk(join(ROOT, 'src'))

// A prompt: a template literal of 300+ characters that talks to a model. Fixtures,
// SQL and HTML emails are not prompts and do not talk like one.
const TALKS_TO_A_MODEL = /\b(you are|respond|return (only|a json)|your (job|response)|never (guess|invent)|always (include|search)|do not (add|write)|format (each|as|it))\b/i
interface Prompt { file: string; line: number; text: string }
const prompts: Prompt[] = []
for (const f of files) {
  const src = readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
  const re = /`((?:[^`\\]|\\.)*)`/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const text = m[1]
    if (text.length >= 300 && TALKS_TO_A_MODEL.test(text)) {
      prompts.push({ file: relative(ROOT, f).replace(/\\/g, '/'), line: src.slice(0, m.index).split('\n').length, text })
    }
  }
}
check(`the scan finds the prompts (${prompts.length} in ${new Set(prompts.map(p => p.file)).size} files)`, prompts.length >= 15,
  [...new Set(prompts.map(p => p.file))].join(', '))

// EXTRACTION prompts read the numbers PRINTED on a customer's document (a receipt, an
// invoice, a fuel ticket) - transcription, not an estimate. Named, with the reason.
const EXTRACTION: Record<string, string> = {
  'src/app/api/inspect/extract-invoice/route.ts': 'reads the totals printed on a scanned vendor invoice',
  'src/app/api/fleet-pro/service-entries/extract/route.ts': 'reads the amounts printed on a scanned service invoice',
  'src/app/api/inspect/fuel-extract/route.ts': 'reads the price printed on a fuel receipt',
  'src/app/api/hd/import/analyze/route.ts': 'maps the columns of the shop\'s own spreadsheet, prices included',
  'src/app/api/import/analyze/route.ts': 'maps the columns of the shop\'s own spreadsheet, prices included',
  'src/app/api/hd/import/route.ts': 'maps the columns of the shop\'s own spreadsheet, prices included',
}

// 1. Price asks.
const PRICE_ASK = /\$XX|\bEst\.?\s*(?:Cost)?\s*:?\s*\$|\bcost range\b|\bprice range\b|\bapproximate (?:cost|price)\b|\bestimated (?:cost|price)\b|\bretail price\b/i
check('the price pattern catches the removed LD line', PRICE_ASK.test("Format each as 'Part Name — OEM Part# XXXXX (Aftermarket: Brand XXXXX) Est. $XX-$XX'"))
check('and the removed Parts Manager lines', PRICE_ASK.test('6. Approximate cost range if known') && PRICE_ASK.test('Est. Cost: $XX to $XX'))
const priceHits = prompts.filter(p => !EXTRACTION[p.file] && PRICE_ASK.test(p.text))
check('no prompt asks for a price, cost range or dollar figure', priceHits.length === 0,
  priceHits.map(p => `${p.file}:${p.line} "${(p.text.match(PRICE_ASK) ?? [''])[0]}"`).join('; '))

// 2. Aftermarket asks.
const AFTERMARKET_ASK = /\(\s*Aftermarket\s*:|aftermarket part numbers?|OEM and aftermarket|aftermarket (?:brand|number|cross)/i
check('the aftermarket pattern catches the removed lines',
  AFTERMARKET_ASK.test('(Aftermarket: Brand XXXXX)') && AFTERMARKET_ASK.test('- OEM and aftermarket part numbers if available'))
// A prohibition ("never give an aftermarket part number") is not an ask: a match with
// never/no/not just before it is the rule itself.
const asksAftermarket = (t: string) => [...t.matchAll(new RegExp(AFTERMARKET_ASK.source, "gi"))]
  .some(m => !/\b(?:never|no|not|nor)\b[^.]{0,30}$/i.test(t.slice(Math.max(0, (m.index ?? 0) - 40), m.index)))
check("a prohibition is not counted as an ask", !asksAftermarket("Never give an aftermarket part number.") && asksAftermarket("Give OEM and aftermarket part numbers."))
const afterHits = prompts.filter(p => asksAftermarket(p.text))
check('no prompt asks for an aftermarket part number', afterHits.length === 0,
  afterHits.map(p => `${p.file}:${p.line}`).join('; '))

// 3. Every parts-returning prompt forbids inventing a part number.
const RETURNS_PARTS = /PARTS NEEDED:|parts_needed|parts list|OEM part numbers?|part numbers? (?:for|when)/i
const FORBIDS_INVENTING = /\$\{(?:AI_PARTS_RULES|PART_NUMBER_RULE)\}|never (?:invent|guess)[^.]{0,40}part numbers?|never invent one|never guess part numbers/i
check('the guard pattern catches the shared rule', FORBIDS_INVENTING.test(PART_NUMBER_RULE) && FORBIDS_INVENTING.test('${AI_PARTS_RULES}'))
// A formatter reshapes an answer and must add nothing, so it may not name a number at all.
const FORMATTERS = new Set(['src/lib/gemini/formatter.ts'])
const partsPrompts = prompts.filter(p => RETURNS_PARTS.test(p.text) && !EXTRACTION[p.file] && !FORMATTERS.has(p.file))
const unguarded = partsPrompts.filter(p => !FORBIDS_INVENTING.test(p.text))
check(`every parts-returning prompt forbids inventing a part number (${partsPrompts.length} prompts)`, unguarded.length === 0,
  unguarded.map(p => `${p.file}:${p.line}`).join('; '))
check('the formatter is told to add nothing (it reshapes, never names a number)',
  /do not add information/i.test(readFileSync(join(ROOT, 'src/lib/gemini/formatter.ts'), 'utf8')))

// 4. One wording.
const uses = (rel: string, name: string) => new RegExp(`\\$\\{${name}\\}`).test(readFileSync(join(ROOT, rel), 'utf8'))
for (const rel of ['src/app/api/quickwrench/dtc/[code]/route.ts', 'src/app/api/quickwrench/diagnose/route.ts',
  'src/app/api/hd/quickwrench/route.ts', 'src/app/api/hd/parts-manager/route.ts', 'src/lib/hd/truck-diagnostic.ts']) {
  check(`${rel} reads AI_PARTS_RULES`, uses(rel, 'AI_PARTS_RULES'))
}
check('the truck prompt carries the cross-reference rule (it had none)', TRUCK_SYSTEM_PROMPT.includes(CROSS_REFERENCE_RULE))
check('the truck web-search directive no longer asks for aftermarket numbers', !AFTERMARKET_ASK.test(TRUCK_WEB_SEARCH_DIRECTIVE))
check('the LD tech guide reads the same cross-reference and price wording',
  TECH_GUIDE_PROMPT.includes(CROSS_REFERENCE_RULE) && TECH_GUIDE_PROMPT.includes(NO_PRICE_RULE))
check('the reefer and Parts Manager routes no longer carry their own copy of the cross-reference text',
  ['src/app/api/hd/quickwrench/route.ts', 'src/app/api/hd/parts-manager/route.ts']
    .every(rel => !/CROSS-REFERENCES - THE RULE:/.test(readFileSync(join(ROOT, rel), 'utf8'))))
check('an empty parts list is called a valid answer', /empty parts list is a valid answer/.test(AI_PARTS_RULES))
for (const rel of ['src/app/api/quickwrench/dtc/[code]/route.ts', 'src/app/api/quickwrench/diagnose/route.ts']) {
  check(`${rel}: no "never empty" requirement`, !/never (?:return an )?empty|REQUIRED — never/i.test(readFileSync(join(ROOT, rel), 'utf8')))
}

// 5. The Automann string (field report).
const field = 'OEM Haldex LC3030 / LC3030L or Bendix NT3030STD / NT3030ELS; Automann cross-reference 179.SB3030S / 179.SB3030L'
const r = filterCrossReferences(field)
check('Automann is rejected, both of its SKUs with it', !/Automann|179\.SB3030/.test(r.text) && r.resellers.includes('Automann'), r.text)
check('Haldex and Bendix still pass, every number intact',
  ['Haldex LC3030', 'LC3030L', 'Bendix NT3030STD', 'NT3030ELS'].every(k => r.text.includes(k)), r.text)
const unk = filterCrossReferences('Filter: Fleetguard FS19596, Acme cross-reference AC-1234 / AC-1235')
check('an unknown name labelled mid-line is left out and listed, the manufacturer kept',
  !/Acme|AC-123/.test(unk.text) && unk.unknown.includes('Acme') && unk.text.includes('Fleetguard FS19596'), unk.text)
const mid = filterCrossReferences('Use OEM TK 11-9959, FridayParts 11-9959 or NAPA 1515 if stocked')
check('a reseller name mid-line goes with every SKU after it', !/FridayParts|NAPA|1515/.test(mid.text) && mid.text.includes('TK 11-9959'), mid.text)

// 6. Old cached answers.
const old = stripPartPrices('MAF Sensor — OEM Part# 22680-7S000 (Aftermarket: Denso 1234) Est. $80-$120\nEst. Cost: $45 to $60\nQty: 1')
check('a cached price and aftermarket clause are stripped, the OEM number and qty kept',
  old === 'MAF Sensor — OEM Part# 22680-7S000\nQty: 1', JSON.stringify(old))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
