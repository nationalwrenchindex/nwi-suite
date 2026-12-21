// The units import, shared by the CSV wizard (POST /api/hd/import/units) and paste to
// import (POST /api/hd/import/paste). Moved here unchanged from the units route so the
// two cannot drift: the same serial check, the same fleet account resolution, the same
// equipment type rule. Returns the status and body the route answers with.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  partitionImportRows, summarizeSkips, isSerialUniqueViolation, type SerialHolder,
} from '@/app/api/hd/fleet-units/serials'
import { getEquipmentCategories } from '@/lib/hd/equipment-categories'
import { summarizeTypes, typeColumns } from '@/lib/hd/equipment-type-match'

export type UnitRow = {
  unit_number?: string
  manufacturer?: string
  model?: string
  year?: string
  serial_number?: string
  total_hours?: string
  fleet_name?: string
  /** Equipment type, when the file carries one (the import mapping's "Equipment type"). */
  unit_type?: string
}

type Answer = { status: number; body: Record<string, unknown> }
// The route's own answers, unchanged in wording and status; the route sends them.
const NextResponse = { json: (body: Record<string, unknown>, init?: { status?: number }): Answer => ({ status: init?.status ?? 200, body }) }

export async function importUnitRows(supabase: SupabaseClient, user: { id: string }, rows: UnitRow[]): Promise<Answer> {
  if (!Array.isArray(rows) || rows.length === 0) {
    return NextResponse.json({ error: 'No rows to import' }, { status: 400 })
  }

  // The shop's active units that carry a serial. Paged: PostgREST caps a response at
  // 1,000 rows, and a truncated list would let a duplicate through to the insert.
  let existing: SerialHolder[]
  try {
    existing = await fetchAllRows<SerialHolder>((from, to) =>
      supabase
        .from('hd_units')
        .select('id, unit_number, manufacturer, model, serial_number, active')
        .eq('user_id', user.id)
        .not('serial_number', 'is', null)
        .or('active.is.null,active.eq.true')
        .order('id')
        .range(from, to),
    )
  } catch (e) {
    console.error('[hd/import/units] existing units read failed:', e)
    return NextResponse.json({ error: 'Could not check existing serial numbers - nothing was imported.' }, { status: 500 })
  }

  const { keep, skipped } = partitionImportRows(rows, existing)

  if (keep.length === 0) {
    const onlyBlank = skipped.every(s => s.reason === 'no unit number or manufacturer')
    return NextResponse.json(
      {
        error: onlyBlank
          ? 'No valid rows (unit_number or manufacturer required)'
          : `Nothing imported - every row was skipped. ${summarizeSkips(skipped)}`,
        imported: 0,
        skipped,
      },
      { status: onlyBlank ? 400 : 409 },
    )
  }

  // Build fleet name → id cache to resolve fleet_name references
  const { data: existingFleets } = await supabase
    .from('hd_fleet_accounts')
    .select('id, fleet_name')
    .eq('user_id', user.id)
    .is('retired_at', null) // never import onto a retired customer (lib/customer-removal)

  const fleetCache: Record<string, string> = {}
  for (const f of existingFleets ?? []) {
    fleetCache[f.fleet_name.toLowerCase()] = f.id
  }

  // Resolve or create fleet accounts referenced by name - only for rows being imported,
  // so a skipped row does not leave behind an empty fleet account.
  const uniqueFleetNames = [...new Set(keep.map(r => r.fleet_name?.trim()).filter(Boolean) as string[])]
  for (const name of uniqueFleetNames) {
    if (!fleetCache[name.toLowerCase()]) {
      const { data: newFleet } = await supabase
        .from('hd_fleet_accounts')
        .insert({ user_id: user.id, fleet_name: name })
        .select('id, fleet_name')
        .single()
      if (newFleet) fleetCache[newFleet.fleet_name.toLowerCase()] = newFleet.id
    }
  }

  // Seeds the defaults first, so a shop importing before it ever opened the units screen
  // still matches "Truck", "Trailer", ... from its file.
  const categories = await getEquipmentCategories(supabase, user.id)
  const types = summarizeTypes(keep.map(r => r.unit_type), categories)

  const toInsert = keep.map(r => ({
    ...typeColumns(r.unit_type, categories),
    user_id:         user.id,
    unit_number:     r.unit_number?.trim()   || 'UNKNOWN',
    manufacturer:    r.manufacturer?.trim()  || 'UNKNOWN',
    model:           r.model?.trim()         || null,
    year:            r.year ? parseInt(r.year, 10) || null : null,
    serial_number:   r.serial_number?.trim() || null,
    total_hours:     r.total_hours ? parseFloat(r.total_hours) || null : null,
    fleet_account_id: r.fleet_name ? (fleetCache[r.fleet_name.trim().toLowerCase()] ?? null) : null,
  }))

  const { error } = await supabase.from('hd_units').insert(toInsert)
  if (error) {
    // The pre-check above cannot see a unit saved by someone else while this ran. The
    // insert is one statement, so on a clash nothing from this file went in.
    if (isSerialUniqueViolation(error)) {
      return NextResponse.json(
        {
          error: 'A unit with one of these serial numbers was saved while the import ran, so nothing was imported. ' +
                 'Run the import again - the duplicate will be skipped and listed.',
          imported: 0,
          skipped,
        },
        { status: 409 },
      )
    }
    console.error('[hd/import/units] insert failed:', error)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({
    imported: toInsert.length,
    skipped,
    types,
    ...(skipped.length > 0 ? { message: `Skipped ${skipped.length}: ${summarizeSkips(skipped)}` } : {}),
  })
}
