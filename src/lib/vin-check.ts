// Is this a VIN? (workstream 4, Dec 28). PURE.
//
// A VIN is 17 characters from 0-9 and A-Z WITHOUT I, O or Q (they read as 1 and 0), and
// position 9 is a check digit computed from the other sixteen (49 CFR 565.15): each
// character transliterates to a number, is multiplied by its position's weight, the sum
// is taken mod 11, and 10 is written X.
//
// NEVER SAVE A FAILED VIN. A misread scan that is saved becomes the truck's identity on
// every work order and decode after it. The scan path refuses one outright, with the
// reason, and the tech types it from the plate instead.
//
// Barcode quirks handled here, not in the scanner: Code 39 VIN labels often carry a
// leading I (an "import" marker) making 18 characters; spaces and dashes from a printed
// label are dropped. Nothing else is rewritten - an O is not "corrected" to 0.

const VALUES: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8,
  J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
  S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
}
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2]

export type VinCheck = { ok: true; vin: string } | { ok: false; vin: string; reason: string }

/** The check digit position 9 should hold, or null when a character has no value. */
export function vinCheckDigit(vin: string): string | null {
  let sum = 0
  for (let i = 0; i < 17; i++) {
    const c = vin[i]
    const v = /[0-9]/.test(c) ? Number(c) : VALUES[c]
    if (v === undefined) return null
    sum += v * WEIGHTS[i]
  }
  const r = sum % 11
  return r === 10 ? 'X' : String(r)
}

/** Clean what a scanner or a tech produced, without guessing at a character. */
export function cleanVin(raw: string): string {
  let v = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '')
  if (v.length === 18 && v.startsWith('I')) v = v.slice(1)
  return v
}

export function checkVin(raw: string): VinCheck {
  const vin = cleanVin(raw)
  if (vin.length !== 17) return { ok: false, vin, reason: `A VIN is 17 characters; this is ${vin.length}.` }
  const bad = [...new Set(vin.match(/[IOQ]/g) ?? [])]
  if (bad.length) return { ok: false, vin, reason: `A VIN never contains ${bad.join(', ')} - this is a misread. Type it from the plate.` }
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return { ok: false, vin, reason: 'A VIN is letters and digits only.' }
  const want = vinCheckDigit(vin)
  if (want === null || vin[8] !== want) {
    return { ok: false, vin, reason: `The check digit (9th character) does not match - this is a misread. Type it from the plate.` }
  }
  return { ok: true, vin }
}
