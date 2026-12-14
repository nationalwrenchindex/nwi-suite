// A real browser for the few checks that cannot be made from server HTML: a control
// rendered by client code after a fetch (the scheduler's job cards, a form that opens
// on a click). Headless Chrome driven over the DevTools protocol with Node's own
// WebSocket - no new dependency. Signed in by handing it the smoke session's cookies.
//
//   const b = await openBrowser(BASE, cookie)
//   await b.goto(`${BASE}/scheduler`)
//   const ok = await b.waitFor(`!!document.querySelector('[data-testid="x"]')`, 20000)
//   await b.close()
//
// CHROME_PATH overrides the binary. If no Chrome is found, openBrowser throws - a
// check that needs a browser FAILS and says so, it never skips.

import { spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const CANDIDATES = [
  process.env.CHROME_PATH ?? '',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]

export interface Browser {
  goto(url: string): Promise<void>
  /** Evaluate an expression in the page; returns its JSON value. */
  eval<T = unknown>(expr: string): Promise<T>
  /** Poll an expression until truthy, or until ms pass. Returns the last value. */
  waitFor<T = unknown>(expr: string, ms?: number): Promise<T>
  close(): Promise<void>
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export async function openBrowser(base: string, cookie: string): Promise<Browser> {
  const bin = CANDIDATES.find(p => p && existsSync(p))
  if (!bin) throw new Error('no Chrome or Edge found - set CHROME_PATH')
  const dir = mkdtempSync(join(tmpdir(), 'nwi-headless-'))
  const proc: ChildProcess = spawn(bin, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,1600', 'about:blank',
  ], { stdio: 'ignore' })

  let port = ''
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100)
    try { port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim() } catch { /* not yet */ }
  }
  if (!port) { proc.kill(); throw new Error('Chrome did not open its debugging port') }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>
  const page = targets.find(t => t.type === 'page')
  if (!page) { proc.kill(); throw new Error('no page target') }

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('CDP socket failed')) })
  let id = 0
  const pending = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>()
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (m.id && pending.has(m.id)) { pending.get(m.id)!(m); pending.delete(m.id) }
  }
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((res, rej) => {
    const n = ++id
    pending.set(n, m => m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res((m.result ?? {}) as Record<string, unknown>))
    ws.send(JSON.stringify({ id: n, method, params }))
  })

  await send('Network.enable')
  const url = new URL(base)
  for (const part of cookie.split(/;\s*/).filter(Boolean)) {
    const i = part.indexOf('=')
    await send('Network.setCookie', {
      name: part.slice(0, i), value: part.slice(i + 1), domain: url.hostname, path: '/',
      secure: url.protocol === 'https:', httpOnly: false, sameSite: 'Lax',
    })
  }

  const evaluate = async <T>(expr: string): Promise<T> => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    const res = r.result as { value?: T } | undefined
    return res?.value as T
  }

  return {
    async goto(u) {
      await send('Page.enable')
      await send('Page.navigate', { url: u })
      for (let i = 0; i < 300; i++) {
        await sleep(100)
        if (await evaluate<string>('document.readyState').catch(() => '') === 'complete') break
      }
    },
    eval: evaluate,
    async waitFor<T>(expr: string, ms = 20000): Promise<T> {
      const until = Date.now() + ms
      let v: T = undefined as T
      while (Date.now() < until) {
        v = await evaluate<T>(expr).catch(() => undefined as T)
        if (v) return v
        await sleep(250)
      }
      return v
    },
    async close() {
      try { ws.close() } catch { /* ignore */ }
      proc.kill()
      await sleep(300)
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may still hold a lock */ }
    },
  }
}
