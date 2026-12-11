// READ-ONLY. Dec 11, 2026: "deleted parts came back at finalize". For every LD work
// order opened from a quote in the last 3 days, print what the work order holds, what
// the quote holds, and every invoice tied to either - with which document it was billed
// from (invoices.source / source_quote_id / source_work_order_id). No writes.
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
const lines = (v: unknown) => Array.isArray(v) ? (v as Row[]).map(l => `${l.type ?? '?'}:${String(l.description ?? '').slice(0, 30)}`) : []
;(async () => {
  const since = new Date(Date.now() - 3 * 864e5).toISOString()
  const wos = await get<Row>(`work_orders?select=id,user_id,work_order_number,status,source_quote_id,converted_invoice_id,job_description,line_items,grand_total,updated_at&source_quote_id=not.is.null&updated_at=gte.${since}&order=updated_at.desc`)
  console.log(`LD work orders from a quote, touched since ${since}: ${wos.length}`)
  for (const wo of wos) {
    const [q] = await get<Row>(`quotes?select=id,quote_number,status,converted_invoice_id,notes,line_items,grand_total&id=eq.${wo.source_quote_id}`)
    const invs = await get<Row>(`invoices?select=id,invoice_number,source,source_quote_id,source_work_order_id,invoice_status,total,notes,line_items,created_at&or=(source_quote_id.eq.${wo.source_quote_id},source_work_order_id.eq.${wo.id})`)
    console.log('\n==', wo.work_order_number, 'status', wo.status, 'user', String(wo.user_id).slice(0, 8), 'wo.converted_invoice_id', wo.converted_invoice_id)
    console.log('  WO   total', wo.grand_total, 'desc', JSON.stringify(wo.job_description), 'lines', lines(wo.line_items))
    console.log('  QUOTE', q?.quote_number, 'status', q?.status, 'converted_invoice_id', q?.converted_invoice_id, 'total', q?.grand_total, 'lines', lines(q?.line_items))
    for (const i of invs) console.log('  INV ', i.invoice_number, 'source', i.source, 'from_quote', !!i.source_quote_id, 'from_wo', !!i.source_work_order_id, i.invoice_status, 'total', i.total, 'lines', lines(i.line_items))
  }
})().catch(e => { console.error(e); process.exit(1) })
