import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * A draft's picked fleet account and unit must be the shop's own. Returns the reason
 * when one is not, else null. Nothing is created - a draft never writes Intel Hub.
 */
export async function checkDraftLinks(supabase: SupabaseClient, userId: string, cols: Record<string, unknown>): Promise<string | null> {
  if (cols.unit_id) {
    const { data } = await supabase.from('hd_units').select('id').eq('id', String(cols.unit_id)).eq('user_id', userId).maybeSingle()
    if (!data) return 'That unit was not found in your units.'
  }
  if (cols.fleet_account_id) {
    const { data } = await supabase.from('hd_fleet_accounts').select('id').eq('id', String(cols.fleet_account_id)).eq('user_id', userId).maybeSingle()
    if (!data) return 'That fleet account was not found in your accounts.'
  }
  return null
}
