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
//   7. (Dec 29, 2026) THE WHOLE JOB. No prompt tells a model an empty parts list is
//      acceptable (it is honest only when the model does not know what the repair
//      involves), and every parts-returning prompt asks for the single-use and access
//      parts, not only the failed one. PART_NUMBER_RULE keeps every Dec 19 protection;
//      CROSS_REFERENCE_RULE and NO_PRICE_RULE are byte-for-byte what they were; neither new
//      rule carries a torque figure. The same checks are run against master's Dec 19
//      wording (git show) and must FAIL there - the field case they exist to catch.
//   8. Every route that caches an AI answer keys it with the prompt version, and the LD
//      keys carry the engine.
// Each pattern is first shown to FIND the line it exists to catch (a check that cannot
// fail proves nothing).

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { execSync } from 'node:child_process'
import { AI_PARTS_RULES, PART_NUMBER_RULE, COMPLETE_JOB_RULE, CROSS_REFERENCE_RULE, NO_PRICE_RULE, AI_PROMPT_VERSION, versionedCacheKey, stripPartPrices } from '../src/lib/ai-parts-rules'
import { typedJobDirective } from '../src/lib/hd/typed-job-prompts'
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

// 7. The whole job (Dec 29, 2026).
console.log('\n7. The whole job, not the minimum')
// "An empty array is a valid answer when you do not know them", "an empty parts list is a
// valid answer", "an empty list is fine" - any wording that lets a model stop at nothing.
const EMPTY_OK = /\bempty (?:parts )?(?:list|array)\b[^.]{0,60}?\b(?:is|are)\s+(?:a\s+|an\s+)?(?:valid|acceptable|fine|ok(?:ay)?|allowed)\b|\bnone is (?:a )?valid answer\b/i
const DEC19_DTC = "- parts_needed: array of the parts this repair needs - the primary failed component and any sensors or gaskets replaced with it. An empty array is a valid answer when you do not know them."
const DEC19_RULE = 'If you do not know which parts the repair needs, say so: an empty parts list is a valid answer.'
check('the empty-list pattern catches both Dec 19 lines (it can fail)', EMPTY_OK.test(DEC19_DTC) && EMPTY_OK.test(DEC19_RULE))
check('and passes the narrowed wording', !EMPTY_OK.test('An empty parts list is honest ONLY when you do not know what the repair involves at all.'))
// A prompt that asks for the single-use parts AND the access parts, by the shared rule or in words.
const COMPLETE = (t: string) => /\$\{(?:AI_PARTS_RULES|COMPLETE_JOB_RULE)\}/.test(t)
  || (/single-use/i.test(t) && /\b(?:access|comes? off|to reach)\b/i.test(t))
check('the complete-job pattern fails the Dec 19 LD line (failed part plus "any gaskets" is not the whole job)', !COMPLETE(DEC19_DTC))
check('and passes the shared rule', COMPLETE(COMPLETE_JOB_RULE) && COMPLETE('${AI_PARTS_RULES}'))
const emptyHits = prompts.filter(p => EMPTY_OK.test(p.text))
check('no prompt tells a model an empty parts list is acceptable', emptyHits.length === 0,
  emptyHits.map(p => `${p.file}:${p.line} "${(p.text.match(EMPTY_OK) ?? [''])[0]}"`).join('; '))
// The rules file's own constants are pieces of AI_PARTS_RULES, not prompts: PART_NUMBER_RULE
// says "parts list" and is never sent without COMPLETE_JOB_RULE (checked below, "all four").
const partial = partsPrompts.filter(p => p.file !== 'src/lib/ai-parts-rules.ts' && !COMPLETE(p.text))
check(`every parts-returning prompt asks for the single-use and access parts (${partsPrompts.length} prompts)`, partial.length === 0,
  partial.map(p => p.file + ':' + p.line).join('; '))
// The source files, not only the scanned literals: no shared or per-route escape left anywhere.
const srcHits = files.filter(f => EMPTY_OK.test(readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')))
check('no source file outside comments says an empty parts list is acceptable', srcHits.length === 0, srcHits.map(f => relative(ROOT, f)).join(', '))

// PART_NUMBER_RULE: every Dec 19 protection kept, the missing half added.
for (const [name, re] of [
  ['never invent, guess, approximate or pattern-fill', /NEVER invent, guess, approximate or pattern-fill a part number/],
  ['the manufacturer\'s number only, from a source', /MANUFACTURER's number for this exact part on this exact vehicle or unit and you have it from a source/],
  ['never an aftermarket number', /Never give an aftermarket part number/],
  ['a part is named with or without a number', /If the repair requires a part, name it, with or without a number/],
  ['the no-number line is "verify part number with VIN at dealer"', /"verify part number with VIN at dealer"/],
  ['leaving a known part out is a failure, not caution', /Leaving out a part you know the job needs is a failure, not caution/],
  ['an empty list only when the repair itself is unknown', /empty parts list is honest ONLY when you do not know what the repair involves at all/],
  ['and never because the numbers are unknown', /never the answer because the part numbers are unknown/],
] as const) check(`PART_NUMBER_RULE: ${name}`, re.test(PART_NUMBER_RULE))
for (const [name, re] of [
  ['a list naming only the failed part is incomplete', /names only the failed part is INCOMPLETE/],
  ['a tech quotes from it, and a missed part is his money', /quotes the customer from this parts list[\s\S]*after the customer has already agreed/],
  ['1. replaced', /1\. REPLACED/],
  ['2. single-use, the kinds named', /2\. SINGLE-USE[^\n]*gaskets, seals, O-rings, crush washers, torque-to-yield fasteners, and sealant or RTV/],
  ['seal in the set or sold alone: verify', /verify whether it is included in the set/],
  ['3. access, with what puts it back', /3\. ACCESS - what has to come off to reach the part, and the gaskets, seals and fasteners needed to put each of those back/],
  ['say why a part is on the list', /SAY WHY A PART IS ON THE LIST/],
  ['quantities follow the procedure, per side', /QUANTITIES FOLLOW THE PROCEDURE[\s\S]*listed once per side/],
  ['every part the steps install is in the list', /Every part the steps say to install or replace is in the parts list/],
  ['steps start with the access path', /THE STEPS START WITH THE WAY IN/],
  ['labor covers teardown and reassembly', /labor estimate covers that teardown and reassembly/],
  ['challenge the vehicle, confirm by VIN', /CHECK THE VEHICLE[\s\S]*confirm the engine by VIN before ordering/],
  ['say what would narrow it', /say what would narrow it/],
] as const) check(`COMPLETE_JOB_RULE: ${name}`, re.test(COMPLETE_JOB_RULE))
check('AI_PARTS_RULES carries all four rules', [PART_NUMBER_RULE, COMPLETE_JOB_RULE, CROSS_REFERENCE_RULE, NO_PRICE_RULE].every(r => AI_PARTS_RULES.includes(r)))
// The two standing rules are untouched: the exact Dec 19 text.
check('CROSS_REFERENCE_RULE is exactly the Dec 19 text', CROSS_REFERENCE_RULE === `CROSS-REFERENCES - THE RULE:
A cross-reference is a part number issued by the company that MANUFACTURES the part - for example WIX, Fleetguard, Donaldson, Baldwin, Woodward, Facet, Carrier, Delco, Haldex, Bendix. A reseller's SKU is NOT a cross-reference: "FridayParts 42-0100" is the OEM number with a seller's name on it, and "TES 10-42-100" is a shelf number. Never name a reseller, retailer or marketplace (FridayParts, TES, Diselmart, Automann, eBay, Amazon, NAPA, Carquest, AutoZone, O'Reilly, RockAuto or any other) and never print their numbers. If you cannot tell whether a name is a manufacturer or a seller, leave it out.`)
check('NO_PRICE_RULE is exactly the Dec 19 text', NO_PRICE_RULE === `NO PRICES:
Never give a price, a cost, a cost range or any dollar figure for a part. The shop prices every part from its own supplier.`)
// Completeness never loosens torque: no figure, no "typical", no "similar vehicle" in either rule.
const TORQUE_FIGURE = /\d\s*(?:ft[.-]?\s*lbs?|in[.-]?\s*lbs?|Nm|N·m)\b|\btypical(?:ly)?\b|\bsimilar (?:vehicle|engine|model)s?\b|\bcommon on\b/i
check('the torque pattern catches the line Brock rejected (it can fail)', TORQUE_FIGURE.test('~8 ft-lbs is common on similar Kia covers, so double-check your manual'))
check('neither parts rule carries a torque figure or a "similar vehicle" figure',
  !TORQUE_FIGURE.test(PART_NUMBER_RULE) && !TORQUE_FIGURE.test(COMPLETE_JOB_RULE))
// The LD tech guide: its stricter no-number shape, and every part named.
check('tech guide: carries COMPLETE_JOB_RULE', TECH_GUIDE_PROMPT.includes(COMPLETE_JOB_RULE))
check('tech guide: still never writes a part number', /do NOT write a part number - never invent one/.test(TECH_GUIDE_PROMPT))
check('tech guide: no number is fine, a missing part is not', /No part number is fine; a missing PART is not/.test(TECH_GUIDE_PROMPT))
check('tech guide: no cap that cuts parts off the list', !/max \d+ parts/i.test(TECH_GUIDE_PROMPT) && /never cut a needed part/.test(TECH_GUIDE_PROMPT))
check('tech guide: hours cover the teardown and reassembly', /including the teardown to reach the part and the reassembly/.test(TECH_GUIDE_PROMPT))
check('HD typed-job directive: every part, the steps from the way in, hours for the teardown',
  (['reefer', 'truck', 'trailer'] as const).every(e => /list EVERY part the job puts in/.test(typedJobDirective(e, 'x'))
    && /starting with what comes off to reach the part/.test(typedJobDirective(e, 'x')) && /covering the teardown and reassembly/.test(typedJobDirective(e, 'x'))))
for (const rel of ['src/app/api/quickwrench/dtc/[code]/route.ts', 'src/app/api/quickwrench/diagnose/route.ts']) {
  const s = readFileSync(join(ROOT, rel), 'utf8')
  check(`${rel}: parts_needed asks for EVERY part, the reason and the quantity from the steps`,
    /parts_needed: array of EVERY part this repair puts in/.test(s) && /Part Name \(why/.test(s) && /The quantity is what repair_steps use/.test(s))
  check(`${rel}: the steps start with the access path, labor covers the teardown`,
    /access path/.test(s) && /labor_estimate: string with mobile field time estimate for the whole job/.test(s))
  check(`${rel}: suggested_repair starts with the vehicle check`, /it STARTS by saying so[^\n]*confirm the engine by VIN/.test(s))
}
const PM = readFileSync(join(ROOT, 'src/app/api/hd/parts-manager/route.ts'), 'utf8')
check('Parts Manager: "2 accurate parts is better than 8" is gone (it read as "fewer is safer")', !/2 accurate parts is better/.test(PM))
check('Parts Manager: a wrong part is never filler and a needed part is never left off', /A wrong or unrelated part is never filler/.test(PM) && /never left off because its number is unknown/.test(PM))

// The same checks against master's Dec 19 wording must fail - the field case.
const dec19 = (rel: string) => { try { return execSync(`git show 574fb037:"${rel}"`, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null } }
const oldRules = dec19('src/lib/ai-parts-rules.ts'), oldDtc = dec19('src/app/api/quickwrench/dtc/[code]/route.ts')
const oldDiag = dec19('src/app/api/quickwrench/diagnose/route.ts'), oldGuide = dec19('src/lib/tech-guide.ts')
check('master 574fb037 is readable for the before case', !!(oldRules && oldDtc && oldDiag && oldGuide))
if (oldRules && oldDtc && oldDiag && oldGuide) {
  check('Dec 19 wording: the empty-list check fails on the shared rule, the DTC and the diagnosis prompts',
    EMPTY_OK.test(oldRules) && EMPTY_OK.test(oldDtc) && EMPTY_OK.test(oldDiag))
  // The DTC and diagnosis prompts read ${AI_PARTS_RULES}, so on master their completeness is
  // the shared rule's: it had no single-use or access wording, and no COMPLETE_JOB_RULE.
  check('Dec 19 wording: the shared rule asked for no single-use or access parts',
    !/COMPLETE_JOB_RULE|single-use/i.test(oldRules) && !/single-use/i.test(oldDtc + oldDiag))
  check('Dec 19 wording: the tech guide fails the complete-job check', !COMPLETE(oldGuide))
  check('Dec 19 wording: the tech guide capped parts at 4', /max 4 parts/.test(oldGuide))
}

// 8. Cached answers carry the prompt version.
console.log('\n8. Cached answers are keyed by prompt version')
check('the version is p2 (p1 = every row written before Dec 29, 2026, with no version)', AI_PROMPT_VERSION === 'p2')
check('versionedCacheKey appends it', versionedCacheKey('ld-p0420-2020-kia-telluride') === 'ld-p0420-2020-kia-telluride@p2')
const cachers = files.filter(f => /from\('hd_cached_diagnostics'\)\s*\.upsert/.test(readFileSync(f, 'utf8').replace(/\r\n/g, '\n')))
check(`the scan finds every route that writes the cache (${cachers.length})`, cachers.length >= 5, cachers.map(f => relative(ROOT, f).replace(/\\/g, '/')).join(', '))
// Dec 30, 2026: the version is added by lib/diagnostic-library libraryKeys (cache_key =
// versionedCacheKey(base), plus base_key). Every writer spreads libraryKeys into its upsert
// and never writes a bare cache_key, and libraryKeys itself must version the key.
const libSrc = readFileSync(join(ROOT, 'src/lib/diagnostic-library.ts'), 'utf8')
check('libraryKeys versions the key', /cache_key: versionedCacheKey\(baseKey\), base_key: baseKey/.test(libSrc))
const unversioned = cachers.filter(f => {
  const src = readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
  const upserts = src.split(/from\('hd_cached_diagnostics'\)\s*\.upsert\(\{/).slice(1).map(p => p.slice(0, p.indexOf('}, { onConflict')))
  return upserts.length === 0 || upserts.some(u => !/\.\.\.libraryKeys\(baseKey\)/.test(u) || /^\s*cache_key:/m.test(u))
})
check('every one keys it with the prompt version (libraryKeys, no bare cache_key)', unversioned.length === 0, unversioned.map(f => relative(ROOT, f)).join(', '))
for (const rel of ['src/app/api/quickwrench/dtc/[code]/route.ts', 'src/app/api/quickwrench/diagnose/route.ts']) {
  check(`${rel}: the LD key carries the engine`, /engineKey = engine \? `-\$\{slug\(engine\)\}` : ''/.test(readFileSync(join(ROOT, rel), 'utf8')))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
