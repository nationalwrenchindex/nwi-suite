// SELECT A NUMBER BOX'S CONTENTS WHEN IT TAKES FOCUS - every product, every screen.
//
// A number box that starts at 0 (a new part's price, a quantity, a discount) made the
// user fight it: click, the caret lands after the 0, type 45 and the box reads 045 or
// 450, or they backspace first every time. Selecting the contents on focus means the
// first keystroke REPLACES what is there. There was no shared number input to fix this
// in once (140 type="number" boxes across 48 files), so this is one document-level
// listener, mounted once in the root layout (components/shared/SelectNumberOnFocus).
//
// IT NEVER TOUCHES A VALUE. No read-modify-write, no clearing a 0, no event fired: a
// box nobody types in keeps exactly the value it had and saves exactly what it saved
// before. Selection only.
//
// Which boxes: <input type="number">, and text boxes marked inputmode="decimal" or
// "numeric" (the odometer, money boxes typed as text). Not a disabled or read-only box,
// and not one marked data-keep-caret (an opt-out for a box where a caret is wanted).
//
// The click problem: a mouse click focuses the box (we select) and then its mouseup
// puts the caret where the pointer is, undoing the selection. So when THIS box's focus
// came from a pointer press on it, its next mouseup is told not to move the caret - once.
// Tabbing in needs no help; a second click places the caret as normal.

interface FocusableInput {
  tagName: string
  type?: string
  inputMode?: string
  disabled?: boolean
  readOnly?: boolean
  value?: string
  hasAttribute(name: string): boolean
  getAttribute?(name: string): string | null
  select(): void
}

interface DocLike {
  addEventListener(type: string, fn: (e: { target: unknown; preventDefault(): void }) => void, capture?: boolean): void
  removeEventListener(type: string, fn: (e: { target: unknown; preventDefault(): void }) => void, capture?: boolean): void
  activeElement?: unknown
}

/** True for a box this applies to. */
export function selectsOnFocus(el: unknown): el is FocusableInput {
  const i = el as FocusableInput | null
  if (!i || typeof i.tagName !== 'string' || i.tagName.toUpperCase() !== 'INPUT') return false
  if (typeof i.select !== 'function' || typeof i.hasAttribute !== 'function') return false
  if (i.disabled || i.readOnly || i.hasAttribute('data-keep-caret')) return false
  const type = String(i.type ?? '').toLowerCase()
  const mode = String(i.inputMode || i.getAttribute?.('inputmode') || '').toLowerCase()
  return type === 'number' || ((type === 'text' || type === '' || type === 'tel') && (mode === 'decimal' || mode === 'numeric'))
}

/**
 * Attach the listener to a document. Returns the detach function. `defer` schedules the
 * one retry iOS Safari needs (it can drop a select() made inside the focus event).
 */
export function attachSelectOnFocus(doc: DocLike, defer: (fn: () => void) => void = fn => setTimeout(fn, 0)): () => void {
  let pressed: unknown = null      // the box a pointer went down on
  let keepOnce: unknown = null     // the box whose next mouseup must not move the caret

  const select = (el: FocusableInput) => { try { el.select() } catch { /* a box that cannot select is left alone */ } }

  const onPointerDown = (e: { target: unknown }) => { pressed = e.target }
  const onFocusIn = (e: { target: unknown }) => {
    const el = e.target
    if (!selectsOnFocus(el)) return
    if (String(el.value ?? '') === '') return     // nothing to select
    select(el)
    defer(() => { if (doc.activeElement === el) select(el) })
    keepOnce = pressed === el ? el : null
  }
  const onMouseUp = (e: { target: unknown; preventDefault(): void }) => {
    if (keepOnce && e.target === keepOnce) e.preventDefault()
    keepOnce = null
    pressed = null
  }

  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('mouseup', onMouseUp, true)
  return () => {
    doc.removeEventListener('pointerdown', onPointerDown, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('mouseup', onMouseUp, true)
  }
}
