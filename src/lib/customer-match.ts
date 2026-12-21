// ─── Is this booker a customer the shop already has? ──────────────────────────
//
// Used where a customer arrives from outside (the public booking page) so a returning
// customer is not created a second time. The rule, in order:
//
//   1. PHONE + NAME   - same phone (last 10 digits, formatting ignored) and the same
//                       last name, or a record with no last name to contradict it.
//   2. PHONE + EMAIL  - same phone and the same email.
//   3. EMAIL + NAME   - same email and the same last name.
//   Otherwise no match: a new customer.
//
// A shared phone with a different surname is NOT a match - a family or a business on
// one number is real (two such customers exist). A name alone never matches. Where
// several qualify, the OLDEST record wins: the original, not a later duplicate.
//
// Why this exists: the booking route searched phone ILIKE '%3365551234%', which can
// never match a phone stored as "(336) 555-1234" or "1-336-...", so a returning
// customer typed with different punctuation became a second customer.

import type { SupabaseClient } from '@supabase/supabase-js'

export type MatchCandidate = {
  id: string
  last_name: string | null
  phone: string | null
  email: string | null
  created_at: string | null
}
export type MatchInput = { phone?: string | null; lastName?: string | null; email?: string | null }
export type MatchHow = 'phone+name' | 'phone+email' | 'email+name'

/** The last 10 digits of a phone, or '' when there are fewer than 10. */
export function phoneKey(p: string | null | undefined): string {
  const d = String(p ?? '').replace(/\D/g, '')
  return d.length >= 10 ? d.slice(-10) : ''
}
const nameKey  = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
const emailKey = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase()

/** The rule above over a candidate list. Pure, so it is tested without a database. */
export function pickCustomerMatch(candidates: MatchCandidate[], input: MatchInput): { id: string; how: MatchHow } | null {
  const pk = phoneKey(input.phone)
  const nk = nameKey(input.lastName)
  const ek = emailKey(input.email)
  const oldest = (rows: MatchCandidate[]) =>
    [...rows].sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))[0]

  const byPhone = pk ? candidates.filter(c => phoneKey(c.phone) === pk) : []
  const phoneName = byPhone.filter(c => !nameKey(c.last_name) || (nk !== '' && nameKey(c.last_name) === nk))
  if (phoneName.length) return { id: oldest(phoneName).id, how: 'phone+name' }
  const phoneEmail = ek ? byPhone.filter(c => emailKey(c.email) === ek) : []
  if (phoneEmail.length) return { id: oldest(phoneEmail).id, how: 'phone+email' }
  const emailName = ek && nk ? candidates.filter(c => emailKey(c.email) === ek && nameKey(c.last_name) === nk) : []
  if (emailName.length) return { id: oldest(emailName).id, how: 'email+name' }
  return null
}

/** '%3%3%6%5%5%5%1%2%3%4%' - finds the digits whatever punctuation sits between them. */
function digitsPattern(key: string): string {
  return '%' + key.split('').join('%') + '%'
}

/** The shop's customers that could match, then the rule. Never creates anything. */
export async function findCustomerMatch(
  supabase: SupabaseClient, userId: string, input: MatchInput,
): Promise<{ id: string; how: MatchHow } | null> {
  const cols = 'id, last_name, phone, email, created_at'
  const pool: MatchCandidate[] = []
  const pk = phoneKey(input.phone)
  if (pk) {
    const { data } = await supabase.from('customers').select(cols)
      .eq('user_id', userId).is('retired_at', null).ilike('phone', digitsPattern(pk)).limit(100)
    pool.push(...((data ?? []) as MatchCandidate[]))
  }
  const ek = emailKey(input.email)
  if (ek) {
    // ILIKE so case does not matter; _ and % in an address are escaped, and the rule
    // compares exactly anyway.
    const { data } = await supabase.from('customers').select(cols)
      .eq('user_id', userId).is('retired_at', null).ilike('email', ek.replace(/[\\%_]/g, m => '\\' + m)).limit(100)
    pool.push(...((data ?? []) as MatchCandidate[]))
  }
  const seen = new Set<string>()
  return pickCustomerMatch(pool.filter(c => !seen.has(c.id) && seen.add(c.id)), input)
}

export type VehicleCandidate = { id: string; year: number | null; make: string | null; model: string | null; created_at?: string | null }

/** The customer's existing vehicle with this make and model (and year, where both
 *  give one), oldest first - so a returning customer's car is not added again. */
export function pickVehicleMatch(
  vehicles: VehicleCandidate[], want: { year?: number | null; make?: string | null; model?: string | null },
): string | null {
  const mk = nameKey(want.make), md = nameKey(want.model)
  if (!mk || !md) return null
  const hits = vehicles
    .filter(v => nameKey(v.make) === mk && nameKey(v.model) === md)
    .filter(v => !want.year || !v.year || Number(v.year) === Number(want.year))
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))
  return hits[0]?.id ?? null
}
