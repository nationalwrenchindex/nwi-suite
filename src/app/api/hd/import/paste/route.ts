import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isReeferStandaloneUser } from '@/lib/hd-access'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { parsePaste, rowsToSave, type PasteKind } from '@/lib/hd/paste-import'
import { importUnitRows } from '@/lib/hd/import-units'

export const dynamic = 'force-dynamic'

// POST /api/hd/import/paste  { kind: 'customers' | 'units', text }
//
// The PASTED TEXT, not rows: the server parses it with the same function the review
// screen showed (lib/hd/paste-import), so what is saved is exactly what was reviewed -
// rows with a problem are not saved. Then:
//   customers  a name the shop already has (any case) is skipped and listed; the rest
//              become fleet accounts.
//   units      a unit number the shop already has under the same customer is skipped
//              and listed; the rest go through the CSV importer's own code
//              (lib/hd/import-units): serial check, customer resolution, type rule.
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (await isReeferStandaloneUser(user.id)) return NextResponse.json({ error: 'Not available on Reefer Standalone' }, { status: 403 })

  let body: { kind?: unknown; text?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid body' }, { status: 400 }) }
  const kind: PasteKind | null = body.kind === 'customers' || body.kind === 'units' ? body.kind : null
  if (!kind) return NextResponse.json({ error: 'kind must be customers or units' }, { status: 400 })
  if (typeof body.text !== 'string' || !body.text.trim()) return NextResponse.json({ error: 'Nothing was pasted.' }, { status: 400 })

  const parsed = parsePaste(body.text, kind)
  const notSaved = parsed.rows.filter(r => r.problems.length).map(r => ({ line: r.line, reason: r.problems.join('; ') }))
  const good = parsed.rows.filter(r => r.problems.length === 0)
  const rows = rowsToSave(parsed)
  if (!rows.length) return NextResponse.json({ error: 'No row can be saved - every row has a problem.', imported: 0, skipped: notSaved }, { status: 400 })

  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

  if (kind === 'customers') {
    const existing = await fetchAllRows<{ fleet_name: string }>((from, to) =>
      supabase.from('hd_fleet_accounts').select('fleet_name').eq('user_id', user.id).is('retired_at', null).order('id').range(from, to))
    const have = new Set(existing.map(e => norm(e.fleet_name ?? '')))
    const skipped = [...notSaved]
    const insert: Array<Record<string, unknown>> = []
    rows.forEach((v, i) => {
      if (have.has(norm(v.fleet_name))) { skipped.push({ line: good[i].line, reason: `${v.fleet_name} is already a customer` }); return }
      insert.push({
        user_id: user.id, fleet_name: v.fleet_name,
        contact_name: v.contact_name ?? null, contact_phone: v.contact_phone ?? null,
        contact_email: v.contact_email ?? null, address: v.address ?? null, notes: v.notes ?? null,
      })
    })
    if (!insert.length) return NextResponse.json({ error: 'Nothing new to save - every customer is already on file.', imported: 0, skipped }, { status: 409 })
    const { error } = await supabase.from('hd_fleet_accounts').insert(insert)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ imported: insert.length, skipped })
  }

  // Units: the shop's unit numbers by customer, read to the end (1,000-row cap).
  const units = await fetchAllRows<{ unit_number: string | null; fleet: { fleet_name: string } | null }>((from, to) =>
    supabase.from('hd_units').select('unit_number, fleet:hd_fleet_accounts(fleet_name)')
      .eq('user_id', user.id).or('active.is.null,active.eq.true').order('id').range(from, to) as never)
  const have = new Set(units.map(u => `${norm(u.unit_number ?? '')}|${norm(u.fleet?.fleet_name ?? '')}`))
  const skipped: Array<{ line: number; reason: string }> = [...notSaved]
  const send: Array<Record<string, string>> = []
  rows.forEach((v, i) => {
    if (have.has(`${norm(v.unit_number ?? '')}|${norm(v.fleet_name ?? '')}`)) {
      skipped.push({ line: good[i].line, reason: `unit ${v.unit_number} is already on file${v.fleet_name ? ` for ${v.fleet_name}` : ''}` })
      return
    }
    send.push(v)
  })
  if (!send.length) return NextResponse.json({ error: 'Nothing new to save - every unit is already on file.', imported: 0, skipped }, { status: 409 })
  const r = await importUnitRows(supabase, user, send)
  // The importer's own skips name rows of what it was sent; say which paste line each was.
  const sentLines = good.filter((_, i) => send.includes(rows[i])).map(g => g.line)
  const importerSkips = Array.isArray(r.body.skipped)
    ? (r.body.skipped as Array<{ row?: number; reason?: string }>).map(s => ({
        line: typeof s.row === 'number' ? (sentLines[s.row - 2] ?? s.row) : 0, reason: String(s.reason ?? 'skipped'),
      }))
    : []
  return NextResponse.json({ ...r.body, skipped: [...skipped, ...importerSkips] }, { status: r.status })
}
