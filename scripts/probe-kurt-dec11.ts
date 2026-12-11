// READ-ONLY. The Dec 11 morning job: WO-2026-0003/0004 on a560c8b6, their quotes and
// invoices, line by line. No writes.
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
const U = 'a560c8b6'
const show = (label: string, r: Row | undefined, keys: string[]) => {
  if (!r) return console.log(label, 'NONE')
  console.log(`\n--- ${label}`)
  for (const k of keys) if (k in r) console.log(`  ${k}:`, JSON.stringify(r[k]))
  const li = Array.isArray(r.line_items) ? r.line_items as Row[] : []
  for (const l of li) console.log('   *', l.type, '|', l.description, '| qty', l.quantity ?? l.qty, '| unit', l.unit_price ?? l.unit_cost, '| total', l.total, '| part', l.part_number ?? '')
}
;(async () => {
  const wos = await get<Row>(`work_orders?select=*&user_id=like.${U}*&work_order_number=in.(WO-2026-0003,WO-2026-0004)`).catch(async () => {
    const all = await get<Row>(`work_orders?select=*&work_order_number=in.(WO-2026-0003,WO-2026-0004)`)
    return all.filter(w => String(w.user_id).startsWith(U))
  })
  const WK = ['id','work_order_number','status','job_description','tech_notes','parts_subtotal','labor_subtotal','tax_percent','tax_amount','tax_breakdown','grand_total','converted_invoice_id','converted_at','completed_at','updated_at','source_quote_id','pricing_mode']
  for (const wo of wos) {
    show(`WO ${wo.work_order_number}`, wo, WK)
    const segs = await get<Row>(`work_order_segments?select=*&ld_work_order_id=eq.${wo.id}`)
    console.log('  segments:', segs.length, segs.map(s => `${s.sequence}:${s.status}:${s.title ?? s.complaint ?? ''}`))
    const [q] = await get<Row>(`quotes?select=*&id=eq.${wo.source_quote_id}`)
    show(`QUOTE ${q?.quote_number}`, q, ['status','notes','parts_subtotal','labor_subtotal','tax_percent','tax_amount','grand_total','converted_invoice_id','updated_at'])
    const invs = await get<Row>(`invoices?select=*&or=(id.eq.${wo.converted_invoice_id},source_work_order_id.eq.${wo.id},source_quote_id.eq.${wo.source_quote_id})`)
    for (const i of invs) show(`INV ${i.invoice_number}`, i, ['source','source_quote_id','source_work_order_id','invoice_status','notes','job_notes','subtotal','tax_amount','tax_breakdown','total','additional_parts','additional_labor','finalized_at','sent_to_customer_at','times_sent','created_at','updated_at'])
  }
})().catch(e => { console.error(e); process.exit(1) })
