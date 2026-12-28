// One-off probe of migration 203's payments rules, as a SIGNED-IN user (the smoke
// account), because constraints and column grants are invisible to the schema dump.
// Every row it makes is deleted in finally (service role).
import { loadEnv, openSession } from './lib/smoke-session'
import { createClient } from '@supabase/supabase-js'

loadEnv()
const OWNER = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
const svc = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!)
const made: string[] = []
let pass = 0, fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) pass++; else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

async function main() {
  const s = await openSession(OWNER)
  const u = createClient(url, anonKey, { global: { headers: { Authorization: `Bearer ${s.accessToken}` } } })
  const anon = createClient(url, anonKey)
  const wo = crypto.randomUUID(), inv = crypto.randomUUID()

  const ins = await u.from('payments').insert({ user_id: OWNER, amount: 1.23, work_order_kind: 'hd', work_order_id: wo, note: 'SMOKE 203 probe' }).select('id').single()
  check('signed-in user inserts own payment', !ins.error, ins.error?.message)
  if (ins.data) made.push(ins.data.id)
  const id = ins.data?.id

  const both = await u.from('payments').insert({ user_id: OWNER, amount: 1, work_order_kind: 'hd', work_order_id: wo, invoice_kind: 'hd', invoice_id: inv, note: 'SMOKE 203 probe' }).select('id')
  check('both pairs refused', !!both.error && both.error.code === '23514', both.error?.code)
  both.data?.forEach(r => made.push(r.id))
  const neither = await u.from('payments').insert({ user_id: OWNER, amount: 1, note: 'SMOKE 203 probe' }).select('id')
  check('neither pair refused', !!neither.error && neither.error.code === '23514', neither.error?.code)
  neither.data?.forEach(r => made.push(r.id))
  const half = await u.from('payments').insert({ user_id: OWNER, amount: 1, work_order_kind: 'hd', invoice_kind: 'hd', invoice_id: inv, note: 'SMOKE 203 probe' }).select('id')
  check('half pair refused', !!half.error && half.error.code === '23514', half.error?.code)
  half.data?.forEach(r => made.push(r.id))
  const posRev = await u.from('payments').insert({ user_id: OWNER, amount: 1.23, reverses_id: id, work_order_kind: 'hd', work_order_id: wo, note: 'SMOKE 203 probe' }).select('id')
  check('positive reversal refused', !!posRev.error && posRev.error.code === '23514', posRev.error?.code)
  posRev.data?.forEach(r => made.push(r.id))
  const other = await u.from('payments').insert({ user_id: 'b94a0e8d-742f-4d4a-a308-6beba0a4d3b3', amount: 1, work_order_kind: 'hd', work_order_id: wo, note: 'SMOKE 203 probe' }).select('id')
  check('insert for another user refused', !!other.error, other.error?.code)
  other.data?.forEach(r => made.push(r.id))

  const rev = await u.from('payments').insert({ user_id: OWNER, amount: -1.23, reverses_id: id, work_order_kind: 'hd', work_order_id: wo, note: 'SMOKE 203 probe' }).select('id').single()
  check('negative reversal accepted', !rev.error, rev.error?.message)
  if (rev.data) made.push(rev.data.id)
  const rev2 = await u.from('payments').insert({ user_id: OWNER, amount: -1.23, reverses_id: id, work_order_kind: 'hd', work_order_id: wo, note: 'SMOKE 203 probe' }).select('id')
  check('second reversal of same payment refused', !!rev2.error && rev2.error.code === '23505', rev2.error?.code)
  rev2.data?.forEach(r => made.push(r.id))

  for (const col of ['amount', 'paid_at', 'method', 'reference', 'note', 'reverses_id'] as const) {
    const val = col === 'amount' ? 9.99 : col === 'paid_at' ? '2026-01-01' : col === 'reverses_id' ? null : 'x'
    const up = await u.from('payments').update({ [col]: val }).eq('id', id!).select('id')
    check(`update ${col} refused`, !!up.error && up.error.code === '42501', up.error?.code ?? `updated ${up.data?.length}`)
  }
  const rp = await u.from('payments').update({ work_order_kind: null, work_order_id: null, invoice_kind: 'hd', invoice_id: inv }).eq('id', id!).select('id, invoice_id')
  check('re-point to invoice allowed', !rp.error && rp.data?.[0]?.invoice_id === inv, rp.error?.message)
  const rs = await u.from('payments').update({ receipt_sent_at: new Date().toISOString() }).eq('id', id!).select('id')
  check('stamp receipt_sent_at allowed', !rs.error && rs.data?.length === 1, rs.error?.message)
  const del = await u.from('payments').delete().eq('id', id!).select('id')
  check('delete refused', !!del.error || (del.data?.length ?? 0) === 0, del.error?.code ?? `deleted ${del.data?.length}`)
  const still = await svc.from('payments').select('amount').eq('id', id!).single()
  check('amount unchanged after attempts', Number(still.data?.amount) === 1.23, String(still.data?.amount))

  const ar = await anon.from('payments').select('id').limit(1)
  check('anon cannot read payments', !!ar.error, ar.error?.code ?? `rows ${ar.data?.length}`)
}

main().catch(e => { fail++; console.log('FAIL  probe crashed  --', e.message) }).finally(async () => {
  const { data } = await svc.from('payments').select('id').eq('user_id', OWNER).eq('note', 'SMOKE 203 probe')
  const ids = [...new Set([...made, ...(data ?? []).map(r => r.id)])]
  // reversals first: reverses_id references the original
  if (ids.length) {
    await svc.from('payments').delete().in('id', ids).not('reverses_id', 'is', null)
    await svc.from('payments').delete().in('id', ids)
  }
  const left = await svc.from('payments').select('id', { count: 'exact', head: true }).eq('note', 'SMOKE 203 probe')
  console.log(`\n${pass} passed, ${fail} failed; cleanup left ${left.count} probe rows`)
})
