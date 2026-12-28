// Is the AI agent on for this account? (workstream 5, Dec 28; migration 203)
//
// FOR A LATER BUILD. Nothing calls this yet - it is exported so the first feature that
// acts on a subscriber's behalf (drafting a quote, answering a customer, ordering a part)
// has one gate to ask, and so that gate exists and is tested before anything depends
// on it. Adding a caller is the decision; this file is not.
//
// THE RULES IT HOLDS:
//   * Off unless the founder turned it on for this account (profiles.ai_agent_enabled,
//     default false, set only by POST /api/admin/ai-agent-flag). Nobody has it on.
//   * Read from the database EVERY call. No cache, no memo, no module-level state: a
//     switch turned off must stop the agent on its very next step, not after a TTL.
//   * Any failure is OFF. A missing column (203 not applied), a read error, no row,
//     a null - none of them is a yes.

import type { SupabaseClient } from '@supabase/supabase-js'

export async function aiAgentEnabled(supabase: SupabaseClient, userId: string): Promise<boolean> {
  if (!userId) return false
  try {
    const { data, error } = await supabase.from('profiles').select('ai_agent_enabled').eq('id', userId).maybeSingle()
    if (error || !data) return false
    return (data as { ai_agent_enabled?: unknown }).ai_agent_enabled === true
  } catch {
    return false
  }
}
