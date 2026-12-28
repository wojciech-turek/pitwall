import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { waitFor } from '../helpers/wait'
import { launchApp, makeE2eEnv, paneText, SCREENS, type E2eEnv } from './helpers'

/**
 * The real agents drive the real browser: only when asked for (PITWALL_E2E_REAL_AGENTS=1), since it uses the
 * developer's own Claude Code and Codex logins. The app's own sessions still run the stubs; the real CLI is started
 * here, headless, with exactly the MCP config and settings a session's agent gets.
 */
const REAL = process.env.PITWALL_E2E_REAL_AGENTS === '1'
test.skip(!REAL, 'set PITWALL_E2E_REAL_AGENTS=1')
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

const exec = promisify(execFile)
/** Runs a CLI with nothing on stdin (Codex waits for more prompt on an open pipe). */
const run = (file: string, args: string[], opts: Parameters<typeof exec>[2]): Promise<{ stdout: string }> => {
  const p = exec(file, args, opts)
  p.child.stdin?.end()
  return p as unknown as Promise<{ stdout: string }>
}
let e: E2eEnv
let app: ElectronApplication | undefined
let page: Page
let server: Server
let base = ''
let id = ''
const orders: string[] = []

const PAGE = `<!doctype html><title>Order desk</title><h1>Order desk</h1>
<form onsubmit="event.preventDefault(); fetch('/order', { method: 'POST', body: document.getElementById('item').value + ' x' + document.getElementById('qty').value }).then(r => r.text()).then(t => document.getElementById('out').textContent = t)">
<label>Item <input id="item"></label>
<label>Quantity <select id="qty"><option>1</option><option>2</option><option>3</option></select></label>
<button>Place order</button></form><p id="out"></p>`

test.beforeAll(async () => {
  e = await makeE2eEnv()
  server = createServer((req, res) => {
    if (req.url === '/order') {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => { orders.push(body); res.end(`Order ${orders.length} received: ${body}. Code ZX-${orders.length}41.`) })
      return
    }
    res.setHeader('content-type', 'text/html')
    res.end(PAGE)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  ;({ app, page } = await launchApp({ ...e.env, SHELL: '/bin/sh' }))
  await page.getByTestId('create-first-project').click()
  await page.getByTestId('project-name-input').fill('Acme')
  await page.getByTestId('git-name-input').fill('Jane Doe')
  await page.getByTestId('git-email-input').fill('jane@acme.test')
  await page.getByTestId('save-project').click()
  await page.getByTestId('project-row').hover()
  await page.getByTestId('add-folder').click()
  await page.getByTestId('subproject-row').hover()
  await page.getByTestId('new-session').click()
  await page.getByTestId('session-title-input').fill('Real')
  await page.getByTestId('start-session').click()
  await expect(page.getByTestId('new-session-dialog')).toHaveCount(0, { timeout: 30_000 })
  id = (await page.getByTestId('session-row').getAttribute('data-session-id'))!
  await waitFor(async () => (await paneText(e, id)).includes('STUB CLAUDE READY'), 15_000, 'ready')
})
test.afterAll(async () => {
  await app?.close().catch(() => undefined)
  await new Promise((r) => server?.close(() => r(undefined)))
  await e?.cleanup()
})

const task = (item: string, qty: number): string =>
  `Use your built-in browser tools (browser_navigate, browser_snapshot, browser_type, browser_select_option, browser_click) to open ${base}/ , ` +
  `order ${qty} of "${item}" with the form, and tell me the order code the page shows. Then take a screenshot with browser_take_screenshot and say what colour the page background is. Finish by calling browser_close.`

// The developer's own logins: not the test's empty config folders.
const realEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.CLAUDE_CONFIG_DIR
  delete env.CODEX_HOME
  return env
}

test('real Claude Code orders through the built-in browser', async () => {
  const dir = join(e.dataDir, 'sessions', id)
  const { stdout } = await run('claude', ['-p', task('blue widget', 2), '--mcp-config', join(dir, 'mcp.json'), '--settings', join(dir, 'hooks.json')],
    { cwd: e.repo.root, env: realEnv(), timeout: 240_000, maxBuffer: 10 * 1024 * 1024 })
  writeFileSync(join(SCREENS, '..', 'browser-real-claude.txt'), stdout)
  expect(orders).toContain('blue widget x2')
  expect(stdout).toContain('ZX-141')
})

test('real Codex orders through the built-in browser', async () => {
  const dir = join(e.dataDir, 'sessions', id)
  const conf = (JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { url: string }> }).mcpServers['pitwall-browser']
  const vars = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) as Record<string, string>
  // As the launcher gives it to Codex: the address, the token by its variable's name, the tools approved.
  const mcp = `{url=${JSON.stringify(conf.url)},bearer_token_env_var="PITWALL_CLI_TOKEN",default_tools_approval_mode="approve"}`
  const { stdout } = await run('codex', ['exec', '--skip-git-repo-check', '-c', `mcp_servers.pitwall-browser=${mcp}`, task('red gizmo', 3)],
    { cwd: e.repo.root, env: { ...realEnv(), PITWALL_CLI_TOKEN: vars.PITWALL_CLI_TOKEN }, timeout: 240_000, maxBuffer: 10 * 1024 * 1024 })
  writeFileSync(join(SCREENS, '..', 'browser-real-codex.txt'), stdout)
  expect(orders).toContain('red gizmo x3')
  expect(stdout).toMatch(/ZX-\d41/)
})
