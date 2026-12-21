// ─── VIN DECODE (NHTSA vPIC) - vehicle identification only ───────────────────
//
// The ONE decoder for "what vehicle is this VIN": year, make, model, engine. No
// recalls, no diagnostics, no parts. Moved here unchanged from the HD QuickWrench
// route so the documents (HD and LD quotes, work orders, invoices) use the same
// decode instead of a second copy. The Intel tab (/api/vin) and LD QuickWrench
// (/api/quickwrench/vin) keep their own wider lookups - they fetch recalls and
// specs this does not.
//
// Cached BY VIN: a VIN's decode never changes, so the fetch is held in Next's data
// cache for 30 days, keyed by the URL (= the VIN). A quote, its work order and its
// invoice for one truck ask NHTSA once.

export type DecodedVehicle = {
  vin:    string
  year:   string
  make:   string
  model:  string
  engine: string | null
  /** NHTSA "Other Engine Info" - where cylinder deactivation (AFM/DOD) is stated
   *  (lib/vehicle-detail). Null when NHTSA gives none. */
  engine_info: string | null
}

export type VinDecodeResult =
  | { ok: true; vehicle: DecodedVehicle }
  | { ok: false; status: number; error: string }

export const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/i
const NOT_FOUND = 'VIN not found — please enter vehicle info manually'
const CACHE_SECONDS = 60 * 60 * 24 * 30

type NHTSAItem = { Variable: string; Value: string | null }

function field(results: NHTSAItem[], name: string): string {
  return results.find((r) => r.Variable === name)?.Value?.trim() ?? ''
}

export async function decodeVin(rawVin: string): Promise<VinDecodeResult> {
  const vin = rawVin.trim().toUpperCase()
  if (!VIN_RE.test(vin)) return { ok: false, status: 400, error: NOT_FOUND }

  let decodeData: { Results: NHTSAItem[] }
  try {
    const res = await fetch(
      `https://vpic.nhtsa.dot.gov/api/vehicles/decodevinextended/${vin}?format=json`,
      { next: { revalidate: CACHE_SECONDS }, signal: AbortSignal.timeout(12_000) },
    )
    if (!res.ok) throw new Error(`NHTSA ${res.status}`)
    decodeData = await res.json()
  } catch (err) {
    console.error('[vin-decode] decode failed:', err)
    return { ok: false, status: 502, error: NOT_FOUND }
  }

  const results = decodeData.Results ?? []
  const errorCode = field(results, 'Error Code')
  const make  = field(results, 'Make')
  const model = field(results, 'Model')
  const year  = field(results, 'Model Year')

  const fatal = ['6', '7', '8', '9', '10', '11'].some((c) =>
    errorCode.split(',').map((x) => x.trim()).includes(c),
  )
  if (fatal || (!make && !model)) return { ok: false, status: 422, error: NOT_FOUND }

  // Engine description from the available fields, displacement first.
  const cylinders    = field(results, 'Engine Number of Cylinders')
  const displacement = field(results, 'Displacement (L)')
  const fuelType     = field(results, 'Fuel Type - Primary')
  const engineModel  = field(results, 'Engine Model')
  let engine = ''
  if (displacement) engine += `${parseFloat(displacement).toFixed(1)}L `
  if (cylinders)    engine += `${cylinders}-cyl `
  if (fuelType && fuelType !== 'Gasoline') engine += `${fuelType} `
  if (engineModel)  engine += engineModel
  engine = engine.trim()

  const engineInfo = field(results, 'Other Engine Info')
  return { ok: true, vehicle: { vin, year, make, model, engine: engine || null, engine_info: engineInfo || null } }
}
