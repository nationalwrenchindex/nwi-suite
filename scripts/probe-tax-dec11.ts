// READ-ONLY. Dec 11, 2026 "switching a work order to apply sales tax did not persist":
// Kurt's (a560c8b6) tax settings and the tax columns of his documents touched this week.
import { loadEnv } from './lib/smoke-session'
loadEnv()
const S = process.env.NEXT_PUBLIC_SUPABASE_URL!, K = process.env.SUPABASE_SERVICE_ROLE_KEY!
const H = { apikey: K, Authorization: `Bearer ${K}` }
async function get(p: string): Promise<Record<string, unknown>[]> {
  const r = await fetch(`${S}/rest/v1/${p}`, { headers: H }); const t = await r.text()
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${t}`); return JSON.parse(t)
}
;(async () => {
  const [p] = await get(`profiles?select=*&id=like.a560c8b6*`).catch(() => [] as Record<string, unknown>[])
  const prof = p ?? (await get(`profiles?select=*`)).find(x => String(x.id).startsWith('a560c8b6'))
  const taxKeys = Object.keys(prof ?? {}).filter(k => /tax/i.test(k))
  console.log('profile tax:', Object.fromEntries(taxKeys.map(k => [k, (prof as Record<string, unknown>)[k]])))
  const uid = String(prof!.id)
  const since = new Date(Date.now() - 7 * 864e5).toISOString()
  const [hdOne] = await get(`hd_work_orders?select=*&limit=1`)
  console.log('hd_work_orders tax cols:', Object.keys(hdOne).filter(k => /tax/i.test(k)).join(','))
  for (const w of await get(`hd_work_orders?select=*&user_id=eq.${uid}&created_at=gte.${since}&order=created_at`))
    console.log('HD', w.work_order_number, w.status, Object.fromEntries(Object.keys(w).filter(k => /tax|total/i.test(k)).map(k => [k, w[k]])))
  for (const w of await get(`work_orders?select=work_order_number,status,tax_percent,tax_amount,tax_breakdown,grand_total,updated_at&user_id=eq.${uid}&order=created_at`))
    console.log('LD', w.work_order_number, w.status, w.tax_percent, w.tax_amount, JSON.stringify(w.tax_breakdown), w.grand_total, w.updated_at)
})().catch(e => { console.error(e); process.exit(1) })
