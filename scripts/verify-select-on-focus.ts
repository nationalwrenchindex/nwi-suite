// Drives lib/select-on-focus with fake elements: which boxes select, the click
// mouseup, and the hard rule - no value is ever read-modified-written.
//   npx tsx scripts/verify-select-on-focus.ts
import { readFileSync } from 'fs'
import { join } from 'path'
import { attachSelectOnFocus, selectsOnFocus } from '../src/lib/select-on-focus'

let passes = 0, failures = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) passes++; else failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  (${detail})` : ''}`)
}

type Fn = (e: { target: unknown; preventDefault(): void }) => void
function fakeDoc() {
  const listeners: Record<string, Fn[]> = {}
  const doc = {
    activeElement: null as unknown,
    addEventListener: (t: string, f: Fn) => { (listeners[t] ??= []).push(f) },
    removeEventListener: (t: string, f: Fn) => { listeners[t] = (listeners[t] ?? []).filter(x => x !== f) },
    fire(t: string, target: unknown) {
      let prevented = false
      for (const f of listeners[t] ?? []) f({ target, preventDefault: () => { prevented = true } })
      return prevented
    },
    count: () => Object.values(listeners).reduce((n, a) => n + a.length, 0),
  }
  return doc
}
function box(init: Partial<{ type: string; inputMode: string; value: string; disabled: boolean; readOnly: boolean; attrs: string[]; tagName: string }> = {}) {
  let value = init.value ?? '0'
  let writes = 0
  const el = {
    tagName: init.tagName ?? 'INPUT', type: init.type ?? 'number', inputMode: init.inputMode ?? '',
    disabled: !!init.disabled, readOnly: !!init.readOnly,
    get value() { return value },
    set value(v: string) { writes++; value = v },
    selects: 0,
    hasAttribute: (n: string) => (init.attrs ?? []).includes(n),
    getAttribute: (n: string) => (n === 'inputmode' ? (init.inputMode ?? null) : null),
    select() { this.selects++ },
    writes: () => writes,
  }
  return el
}

console.log('Which boxes')
{
  check('type=number selects', selectsOnFocus(box()))
  check('text with inputmode=decimal selects', selectsOnFocus(box({ type: 'text', inputMode: 'decimal' })))
  check('text with inputmode=numeric selects (the odometer)', selectsOnFocus(box({ type: 'text', inputMode: 'numeric' })))
  check('plain text does not', !selectsOnFocus(box({ type: 'text' })))
  check('a textarea does not', !selectsOnFocus(box({ tagName: 'TEXTAREA' })))
  check('disabled and read-only do not', !selectsOnFocus(box({ disabled: true })) && !selectsOnFocus(box({ readOnly: true })))
  check('data-keep-caret opts out', !selectsOnFocus(box({ attrs: ['data-keep-caret'] })))
}

console.log('\nBehaviour')
{
  const doc = fakeDoc()
  const deferred: Array<() => void> = []
  const detach = attachSelectOnFocus(doc, fn => deferred.push(fn))

  // Tab into a part price box holding 0.
  const price = box({ value: '0' })
  doc.activeElement = price
  doc.fire('focusin', price)
  deferred.splice(0).forEach(f => f())
  check('tabbing into a 0 selects it (plus the deferred iOS retry)', price.selects === 2, String(price.selects))
  check('...and a later click places the caret as normal', !doc.fire('mouseup', price))

  // Click into it: pointerdown, focus, mouseup.
  const qty = box({ value: '1' })
  doc.fire('pointerdown', qty)
  doc.activeElement = qty
  doc.fire('focusin', qty)
  check("a click's own mouseup does not undo the selection", doc.fire('mouseup', qty) === true)
  check('...only once: the next click places the caret', doc.fire('mouseup', qty) === false)

  // The deferred retry does not grab a box the user has already left.
  const a = box({ value: '5' }), b = box({ value: '6' })
  doc.activeElement = a; doc.fire('focusin', a)
  doc.activeElement = b
  deferred.splice(0).forEach(f => f())
  check('the retry skips a box no longer focused', a.selects === 1)

  const empty = box({ value: '' })
  doc.fire('focusin', empty)
  check('an empty box is left alone', empty.selects === 0)

  const plain = box({ type: 'text', value: 'Thermo King' })
  doc.fire('focusin', plain)
  check('a text box is left alone', plain.selects === 0)

  const throws = { ...box({ value: '3' }), select() { throw new Error('no selection on this box') } }
  let threw = false
  try { doc.fire('focusin', throws) } catch { threw = true }
  check('a box whose select() throws does not break the page', !threw)

  // THE HARD RULE: nothing it does ever writes a value.
  const all = [price, qty, a, b, empty, plain]
  check('no value was written on any box (an untouched box saves what it saved before)',
    all.every(x => x.writes() === 0) && price.value === '0' && qty.value === '1' && empty.value === '')

  detach()
  check('detach removes every listener', doc.count() === 0)
}

console.log('\nWiring')
{
  const root = join(__dirname, '..')
  const layout = readFileSync(join(root, 'src/app/layout.tsx'), 'utf8')
  check('the root layout mounts it once (HD and LD both sit under it)', (layout.match(/<SelectNumberOnFocus \/>/g) ?? []).length === 1)
  const lib = readFileSync(join(root, 'src/lib/select-on-focus.ts'), 'utf8')
  check('the library never assigns a value', !/\.value\s*=[^=]/.test(lib) && !/dispatchEvent|new Event\(/.test(lib))
}

console.log(`\n${passes} passed, ${failures} failed`)
if (failures > 0) process.exit(1)
