// VERIFY the AI agent gate (workstream 5, Dec 28; migration 203) against a DEPLOYED site.
//
//   PAGECHECK_BASE=https://<preview> npx tsx scripts/verify-ai-agent-gate.ts
//
// The flag is turned ON for nobody, by this test included: everything below is proven
// with off-writes, refusals and reads. The smoke account (the founder id) stays false.
//   * the column defaults false and is false everywhere
//   * lib/ai-agent-enabled: false for the smoke account, a missing account, an empty id;
//     reads the database every call (no cache, no module state - read from its source)
//   * nothing calls it yet
//   * POST /api/admin/ai-agent-flag: 403 signed out, 403 for a signed-in non-founder;
//     the founder's off-write is 200 and stays false; "yes" / 1 is not true; a bad or
//     unknown id is refused
//   * the admin screen lists who has it: nobody

import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { createClient } from '@supabase/supabase-js'
import { loadEnv, openSession } from './lib/smoke-session'
import { aiAgentEnabled } from '../src/lib/ai-agent-enabled'

loadEnv()
const BASE    = (process.env.PAGECHECK_BASE ?? 'https://tools.nationalwrenchindex.com').replace(/\/$/, '')
const FOUNDER = '4a8c046f-7db3-42bb-8422-fd47efb7678c'
// A test signup (CLAUDE.md: excluded test accounts), used only to be refused.
const NON_FOUNDER = process.env.NON_FOUNDER_ID ?? '52649241-874e-4fd6-a2f9-e07a020924aa'
const SUPA = process.env.NEXT_PUBLIC_SUPABASE_URL!, SVC = process.env.SUPABASE_SERVICE_ROLE_KEY!
const svc = createClient(SUPA, SVC, { auth: { persistSession: false } })

const results: boolean[] = []
const record = (step: string, ok: boolean, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'pass' : 'FAIL'}  Ai agent gate  ${step}${detail ? '  -- ' + detail : ''}`)
}
const post = (cookie: string, body: unknown) => fetch(`${BASE}/api/admin/ai-agent-flag`, {
  method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then(async r => ({ status: r.status, json: await r.json().catch(() => ({})) as Record<string, unknown> }))
const onCount = async () => (await svc.from('profiles').select('id', { count: 'exact', head: true }).eq('ai_agent_enabled', true)).count

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) { const p = join(dir, n); statSync(p).isDirectory() ? walk(p, out) : /\.(ts|tsx)$/.test(n) && out.push(p) }
  return out
}

;(async () => {
  console.log(`VERIFY ai agent gate  ${BASE}`)
  const before = await onCount()
  try {
    record('the flag is on for nobody', before === 0, `on: ${before}`)
    const { data: anyRow, error } = await svc.from('profiles').select('ai_agent_enabled').eq('id', FOUNDER).maybeSingle()
    record('the smoke account has it, and it is false', !error && anyRow?.ai_agent_enabled === false, JSON.stringify(anyRow ?? error))

    record('aiAgentEnabled: false for the smoke account', (await aiAgentEnabled(svc, FOUNDER)) === false)
    record('aiAgentEnabled: false for an account that does not exist, and for no id',
      (await aiAgentEnabled(svc, '00000000-0000-0000-0000-000000000000')) === false && (await aiAgentEnabled(svc, '')) === false)
    const broken = createClient(SUPA, 'not-a-key', { auth: { persistSession: false } })
    record('aiAgentEnabled: a read that fails is off', (await aiAgentEnabled(broken, FOUNDER)) === false)
    const src = readFileSync('src/lib/ai-agent-enabled.ts', 'utf8').replace(/\/\/.*$/gm, '')
    // Comments stripped (the header SAYS no cache). Module level: imports and the one
    // export only. Anywhere: no cache, memo or Map.
    const moduleLevel = src.split('\n').filter(l => /^(let|const|var)\s/.test(l))
    record('aiAgentEnabled reads the database every call: no cache, no memo, no module state',
      /\.from\('profiles'\)/.test(src) && moduleLevel.length === 0 && !/cache|memo|new (Weak)?Map/i.test(src), moduleLevel.join(' | '))
    const callers = walk('src').filter(f => !f.endsWith(join('lib', 'ai-agent-enabled.ts')) && /ai-agent-enabled'/.test(readFileSync(f, 'utf8')))
    record('nothing calls it yet (it is for a later build)', callers.length === 0, callers.join(', '))

    const out = await post('', { user_id: NON_FOUNDER, enabled: true })
    record('signed out: 403', out.status === 403, String(out.status))
    const other = await openSession(NON_FOUNDER)
    const nf = await post(other.cookie, { user_id: NON_FOUNDER, enabled: true })
    const nfGet = await fetch(`${BASE}/api/admin/ai-agent-flag`, { headers: { cookie: other.cookie } })
    record('a signed-in non-founder: 403 on POST and GET, and nothing changed', nf.status === 403 && nfGet.status === 403 && (await onCount()) === 0, `${nf.status} ${nfGet.status}`)

    const f = await openSession(FOUNDER)
    const off = await post(f.cookie, { user_id: FOUNDER, enabled: false })
    record('founder: an off-write is accepted and the flag stays false', off.status === 200 && off.json.enabled === false && (await aiAgentEnabled(svc, FOUNDER)) === false, `${off.status} ${JSON.stringify(off.json)}`)
    const yes = await post(f.cookie, { user_id: NON_FOUNDER, enabled: 'yes' })
    const one = await post(f.cookie, { user_id: NON_FOUNDER, enabled: 1 })
    record('founder: only a literal true turns it on - "yes" and 1 write false',
      yes.status === 200 && yes.json.enabled === false && one.json.enabled === false && (await aiAgentEnabled(svc, NON_FOUNDER)) === false, `${yes.status} ${JSON.stringify([yes.json.enabled, one.json.enabled])}`)
    const bad = await post(f.cookie, { user_id: 'not-a-uuid', enabled: false })
    const unknown = await post(f.cookie, { user_id: '00000000-0000-0000-0000-000000000000', enabled: false })
    record('founder: a bad id is 400, an unknown one 404', bad.status === 400 && unknown.status === 404, `${bad.status} ${unknown.status}`)
    const list = await fetch(`${BASE}/api/admin/ai-agent-flag`, { headers: { cookie: f.cookie } }).then(r => r.json()) as { enabled?: unknown[] }
    record('founder: the list of who has it is empty', Array.isArray(list.enabled) && list.enabled.length === 0, JSON.stringify(list))
    const admin = await fetch(`${BASE}/admin`, { headers: { cookie: f.cookie } }).then(r => r.text())
    record('the admin screen says it is on for nobody', admin.includes('data-testid="ai-agent-list"') && admin.includes('On for nobody'))
  } catch (e) {
    record('ran to the end', false, e instanceof Error ? e.message : String(e))
  } finally {
    // Belt and braces: nothing above turns it on, and if anything did, it goes off.
    const n = await onCount()
    if (n) await svc.from('profiles').update({ ai_agent_enabled: false }).eq('ai_agent_enabled', true)
    record('the flag is still on for nobody at the end', (await onCount()) === 0, `was ${n}`)
  }
  const pass = results.filter(Boolean).length
  console.log(`\nAi: ${pass} passed, ${results.length - pass} failed`)
  process.exit(results.length - pass ? 1 : 0)
})()
