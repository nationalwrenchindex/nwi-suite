import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isReeferStandaloneUser } from '@/lib/hd-access'
import { importUnitRows, type UnitRow } from '@/lib/hd/import-units'

// POST /api/hd/import/units  { rows: UnitRow[] }
//   -> { imported, skipped: [{ row, unit_number, serial_number, reason }] }
//
// DUPLICATE SERIALS ARE FOUND BEFORE THE INSERT. hd_units_user_serial_unique (migration
// 161) allows one active unit per serial per shop, and the insert is one batch, so a
// single repeated serial used to fail the whole file with a raw "duplicate key value"
// error. Each row is now checked against the shop's active units and against earlier
// rows of the same file (trim + uppercase, the index's own rule), and the duplicates are
// skipped and listed by line, serial and the unit that already has it. The rest import.
// If every row is skipped the answer is a 409 whose error lists why, because the import
// screens show `error` and nothing else on a failure.
//
// EQUIPMENT TYPE IS READ, NEVER GUESSED. A type in the file that names one of the shop's
// categories sets that category; anything else leaves the unit blank (Uncategorized),
// with unit_type written as null so the column's old 'trailer' default cannot fill it.
// The response's `types` says how many landed blank and which file types matched nothing.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Not part of Reefer Standalone. Only a reefer_standalone account is refused here;
  // every other account gets exactly what it got before.
  if (await isReeferStandaloneUser(user.id)) return NextResponse.json({ error: 'Not available on Reefer Standalone' }, { status: 403 })

  let body: { rows: UnitRow[] }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }

  // The import itself lives in lib/hd/import-units, shared with paste to import.
  const r = await importUnitRows(supabase, user, body.rows)
  return NextResponse.json(r.body, { status: r.status })
}
