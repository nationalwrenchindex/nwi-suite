import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkHDStarterAccess, reeferStandaloneCan } from '@/lib/hd-access'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_financials'))
  if (!hasAccess) return NextResponse.json({ error: 'HD access required' }, { status: 403 })

  const { searchParams } = req.nextUrl
  const since = searchParams.get('since')

  let q = supabase
    .from('hd_expenses')
    .select('id, category, description, vendor, amount, expense_date, notes, created_at')
    .eq('user_id', user.id)
    .order('expense_date', { ascending: false })
    .limit(200)

  if (since) q = q.gte('expense_date', since)

  const { data, error } = await q
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ expenses: data })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_financials'))
  if (!hasAccess) return NextResponse.json({ error: 'HD access required' }, { status: 403 })

  const body = await req.json().catch(() => ({}))
  const fields = expenseFields(body)
  if ('error' in fields) return NextResponse.json({ error: fields.error }, { status: 400 })

  const { data, error } = await supabase
    .from('hd_expenses')
    .insert({ user_id: user.id, ...fields })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ expense: data }, { status: 201 })
}

// One validation for create and edit. Amount is kept to the cent (hd_expenses.amount is
// DECIMAL(10,2)); expense_date is a bare DATE, written exactly as the picker gives it.
// vendor (migration 203) is its own field - existing descriptions are left alone.
function expenseFields(body: Record<string, unknown>):
  | { category: string; description: string; vendor: string | null; amount: number; expense_date: string; notes: string | null }
  | { error: string } {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const category = str(body.category), description = str(body.description), expense_date = str(body.expense_date)
  const amount = Math.round(Number(body.amount) * 100) / 100
  if (!category || !description || !expense_date || !Number.isFinite(amount) || amount <= 0) {
    return { error: 'category, description, amount, and expense_date are required' }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expense_date)) return { error: 'expense_date must be YYYY-MM-DD' }
  return { category, description, vendor: str(body.vendor).slice(0, 120) || null, amount, expense_date, notes: str(body.notes) || null }
}

export async function PATCH(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const hasAccess = (await checkHDStarterAccess(user.id)) || (await reeferStandaloneCan(user.id, 'reefer_financials'))
  if (!hasAccess) return NextResponse.json({ error: 'HD access required' }, { status: 403 })

  const body = await req.json().catch(() => ({}))
  const id = typeof body.id === 'string' ? body.id : ''
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
  const fields = expenseFields(body)
  if ('error' in fields) return NextResponse.json({ error: fields.error }, { status: 400 })

  const { data, error } = await supabase
    .from('hd_expenses')
    .update(fields)
    .eq('id', id)
    .eq('user_id', user.id)
    .select('id, category, description, vendor, amount, expense_date, notes, created_at')
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'Expense not found' }, { status: 404 })
  return NextResponse.json({ expense: data })
}

export async function DELETE(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { searchParams } = req.nextUrl
  const id = searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })

  const { error } = await supabase
    .from('hd_expenses')
    .delete()
    .eq('id', id)
    .eq('user_id', user.id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
