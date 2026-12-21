import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  UNIT_LINKS, LD_SNAPSHOT, HD_SNAPSHOT,
  countLines, decideUnitRemoval, snapshotPatch,
  type UnitProduct, type UnitCounts, type UnitRemovalDecision, type UnitCountLine,
} from '@/lib/unit-removal'

// The database half of unit removal. The rules are in lib/unit-removal.ts; read its
// header first. Every function here takes a unit whose OWNERSHIP THE CALLER HAS
// ALREADY CHECKED (loadOwnedUnit) and a service-role client. The service client is
// deliberate: a count that RLS quietly trimmed - a Fleet Pro driver's fuel entry the
// shop's own session cannot see - would read as zero and let a delete cascade it away.

const LD_UNIT_COLS = 'id, year, make, model, vin, engine, trim, engine_info, retired_at'
const HD_UNIT_COLS = 'id, user_id, unit_number, manufacturer, model, serial_number, year, active'

export interface OwnedUnit { product: UnitProduct; id: string; retired: boolean; row: Record<string, unknown> }

/**
 * The unit, if it belongs to this user; null otherwise - another account's unit and a
 * unit that does not exist answer the same, so ids cannot be probed. LD vehicles have
 * no user_id: they belong to whoever owns their customer.
 */
export async function loadOwnedUnit(
  svc: SupabaseClient, product: UnitProduct, id: string, userId: string,
): Promise<OwnedUnit | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  if (product === 'ld') {
    const { data } = await svc.from('vehicles')
      .select(`${LD_UNIT_COLS}, customer:customers!inner(user_id)`)
      .eq('id', id).eq('customers.user_id', userId).maybeSingle()
    if (!data) return null
    const row = data as Record<string, unknown>
    return { product, id, retired: !!row.retired_at, row }
  }
  const { data } = await svc.from('hd_units').select(HD_UNIT_COLS).eq('id', id).eq('user_id', userId).maybeSingle()
  if (!data) return null
  const row = data as Record<string, unknown>
  return { product, id, retired: row.active === false, row }
}

/** Rows linked to the unit, per table. A read that fails throws: a guess is not a count. */
export async function gatherUnitCounts(svc: SupabaseClient, unit: OwnedUnit): Promise<UnitCounts> {
  const out: UnitCounts = {}
  await Promise.all(UNIT_LINKS[unit.product].map(async l => {
    const { count, error } = await svc.from(l.table).select('id', { count: 'exact', head: true }).eq(l.column, unit.id)
    if (error) throw new Error(`Could not count ${l.plural}: ${error.message}`)
    out[l.table] = count ?? 0
  }))
  return out
}

export interface UnitRemovalSummary {
  retired: boolean
  counts:  UnitCounts
  lines:   UnitCountLine[]
}

export async function unitRemovalSummary(svc: SupabaseClient, unit: OwnedUnit): Promise<UnitRemovalSummary> {
  const counts = await gatherUnitCounts(svc, unit)
  return { retired: unit.retired, counts, lines: countLines(unit.product, counts) }
}

export interface UnitRemovalResult extends UnitRemovalDecision {
  counts: UnitCounts
  lines:  UnitCountLine[]
  /** After a delete: every document that linked to the unit is still there. */
  documents_intact?: boolean
}

export class UnitRemovalError extends Error {}

/** Decide, then carry it out. Never deletes a document; see lib/unit-removal.ts. */
export async function removeUnit(
  svc: SupabaseClient, unit: OwnedUnit, userId: string, keepHistory: boolean,
): Promise<UnitRemovalResult> {
  const counts   = await gatherUnitCounts(svc, unit)
  const lines    = countLines(unit.product, counts)
  const decision = decideUnitRemoval({ product: unit.product, retired: unit.retired }, counts, { keepHistory })

  if (decision.action === 'refuse') return { ...decision, counts, lines }

  if (decision.action === 'retire') {
    const { error } = unit.product === 'ld'
      ? await svc.from('vehicles').update({ retired_at: new Date().toISOString(), retired_by: userId }).eq('id', unit.id)
      : await svc.from('hd_units').update({ active: false }).eq('id', unit.id).eq('user_id', userId)
    if (error) throw new UnitRemovalError(`Could not retire the unit: ${error.message}`)
    return { ...decision, counts, lines }
  }

  // DELETE. 1) Every document keeps the unit's description and lets go of the link.
  const documentLinks = UNIT_LINKS[unit.product].filter(l => l.kind === 'document')
  const kept: Record<string, string[]> = {}
  for (const l of documentLinks) {
    if (!counts[l.table]) continue
    const map  = unit.product === 'ld' ? LD_SNAPSHOT : (HD_SNAPSHOT[l.table] ?? {})
    const cols = ['id', ...Object.values(map)].join(', ')
    const rows = await fetchAllRows<Record<string, unknown>>((from, to) =>
      // cols is built at runtime, so it is typed as '*' (rows of unknown shape).
      svc.from(l.table).select(cols as '*').eq(l.column, unit.id).order('id').range(from, to))
    kept[l.table] = rows.map(r => String(r.id))
    for (const r of rows) {
      const patch: Record<string, unknown> = { ...snapshotPatch(map, unit.row, r), [l.column]: null }
      const { error } = await svc.from(l.table).update(patch).eq('id', String(r.id)).eq(l.column, unit.id)
      if (error) throw new UnitRemovalError(`Could not detach a ${l.singular} from the unit: ${error.message}. Nothing was deleted.`)
    }
  }

  // 2) Nothing may still point at the unit when it goes - re-read, never assume.
  const after = await gatherUnitCounts(svc, unit)
  const still = documentLinks.filter(l => (after[l.table] ?? 0) > 0)
  if (still.length > 0) {
    throw new UnitRemovalError(`Documents still link to the unit (${still.map(l => l.plural).join(', ')}). Nothing was deleted.`)
  }
  if (UNIT_LINKS[unit.product].some(l => l.kind === 'history' && (after[l.table] ?? 0) > 0)) {
    throw new UnitRemovalError('Service history was added to the unit while removing it. Nothing was deleted.')
  }

  // 3) The unit itself.
  const del = unit.product === 'ld'
    ? await svc.from('vehicles').delete().eq('id', unit.id)
    : await svc.from('hd_units').delete().eq('id', unit.id).eq('user_id', userId)
  if (del.error) throw new UnitRemovalError(`Could not delete the unit: ${del.error.message}`)

  // 4) Prove it: every document that linked to it is still there.
  let intact = true
  for (const [table, ids] of Object.entries(kept)) {
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      const { count, error } = await svc.from(table).select('id', { count: 'exact', head: true }).in('id', chunk)
      if (error || count !== chunk.length) intact = false
    }
  }
  if (!intact) console.error('[unit-removal] DOCUMENTS MISSING AFTER UNIT DELETE', unit.product, unit.id, kept)
  return { ...decision, counts, lines, documents_intact: intact }
}
