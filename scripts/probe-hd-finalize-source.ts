// READ-ONLY. Dec 11, 2026 report: which documents were touched in the last 2 days, HD
// and LD, so the reported job can be found and its invoice's source read. No writes.
import { loadEnv } from './lib/smoke-session'
loadEnv()
const S = process.env.NEXT_PUBLIC_SUPABASE_URL!
const K = process.env.SUPABASE_SERVICE_ROLE_KEY!
const H = { apikey: K, Authorization: `Bearer ${K}` }
async function get<T>(p: string): Promise<T[]> {
  const r = await fetch(`${S}/rest/v1/${p}`, { headers: H })
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${await r.text()}`)
  return await r.json() as T[]
}
type Row = Record<string, unknown>
;(async () => {
  const since = new Date(Date.now() - 2 * 864e5).toISOString()
  const [one] = await get<Row>(`hd_work_orders?select=*&limit=1&order=created_at.desc`)
  console.log('hd_work_orders columns:', Object.keys(one ?? {}).join(','))
  const wos = await get<Row>(`hd_work_orders?select=*&created_at=gte.${since}&order=created_at.desc`)
  console.log('HD WOs touched since', since, wos.length)
  for (const w of wos) console.log(w.work_order_number ?? w.wo_number, w.status, String(w.user_id).slice(0, 8), 'quote', w.quote_id ?? w.source_quote_id, 'inv', w.invoice_id ?? w.converted_invoice_id, 'total', w.grand_total ?? w.total, 'updated', w.updated_at)
  const ldInv = await get<Row>(`invoices?select=invoice_number,source,source_quote_id,source_work_order_id,invoice_status,total,user_id,created_at,updated_at&updated_at=gte.${since}&order=updated_at.desc`)
  console.log('\nLD invoices touched since', ldInv.length)
  for (const i of ldInv) console.log(i.invoice_number, i.source, 'q', !!i.source_quote_id, 'wo', !!i.source_work_order_id, i.invoice_status, i.total, String(i.user_id).slice(0, 8), i.created_at)
})().catch(e => { console.error(e); process.exit(1) })
