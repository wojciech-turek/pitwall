import { existsSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { waitFor } from '../helpers/wait'
import { launchApp, makeE2eEnv, paneText, type E2eEnv } from './helpers'

test.describe.configure({ mode: 'serial' })

let e: E2eEnv
let app: ElectronApplication | undefined
let page: Page
let server: Server
let base = ''
let aId = ''
let bId = ''

const PAGE = `<!doctype html><html><head><title>Fixture shop</title></head><body>
<h1>Fixture shop</h1>
<button id="press" onclick="this.textContent='Pressed!'">Press me</button>
<label>Name <input id="name" placeholder="Your name"></label>
<select id="size" aria-label="Size"><option value="s">Small</option><option value="l">Large</option></select>
<button id="ask" onclick="document.getElementById('answer').textContent = confirm('Delete everything?') ? 'confirmed' : 'cancelled'">Delete</button>
<p id="answer">not asked</p>
<a id="pop" href="/second" target="_blank">Open second</a>
<p id="cookie"></p>
<div style="height:3000px"></div><p id="deep">Deep text</p>
<script>
  console.error('fixture error 42')
  if (!document.cookie.includes('visit=')) document.cookie = 'visit=' + Math.random().toString(36).slice(2) + '; path=/'
  document.getElementById('cookie').textContent = document.cookie
  fetch('/api/data').then((r) => r.json()).then((d) => { document.body.dataset.api = d.magic })
</script></body></html>`

/** 6000px of bands, 100px each, whose colour says which band it is (see bandsIn), with a red button far down and one taller than the window at the right edge. */
const BANDS = `<!doctype html><title>Bands</title><body style="margin:0;background:#000;position:relative">
${Array.from({ length: 60 }, (_, i) => `<div style="height:100px;background:rgb(${(i % 8) * 32},${Math.floor(i / 8) * 32},255)"></div>`).join('')}
<button aria-label="Far" style="position:absolute;top:4720px;left:40px;width:120px;height:60px;border:0;background:#f00"></button>
<button aria-label="Tall" style="position:absolute;top:2500px;right:0;width:50px;height:1400px;border:0;background:#f00"></button></body>`

/** What a page reads to tell which browser it is in. */
const WHO = "navigator.userAgent + ' | ' + navigator.userAgentData.brands.map((b) => b.brand).join(',')"

test.beforeAll(async () => {
  e = await makeE2eEnv()
  server = createServer((req, res) => {
    if (req.url === '/api/data') { res.setHeader('content-type', 'application/json'); res.end('{"magic":"api-magic-7"}'); return }
    if (req.url === '/who') { res.setHeader('content-type', 'text/html'); res.end(`<!doctype html><script>parent.postMessage(${WHO}, '*')</script>`); return }
    if (req.url === '/second') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>Second page</title><h1>Second page</h1>'); return }
    if (req.url === '/bands') { res.setHeader('content-type', 'text/html'); res.end(BANDS); return }
    res.setHeader('content-type', 'text/html')
    res.end(PAGE)
  })
  await new Promise<void>((r) => server.listen(0, () => r()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(async () => {
  await app?.close().catch(() => undefined)
  await new Promise((r) => server.close(() => r(undefined)))
  await e?.cleanup()
})

interface ToolResult { text: string; image?: string; isError: boolean }

/** One tool call the way an agent makes it: a POST to the MCP endpoint its mcp.json names, with the token there. */
async function mcp(sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const conf = JSON.parse(readFileSync(join(e.dataDir, 'sessions', sessionId, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }
  const { url, headers } = conf.mcpServers['pitwall-browser']
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) })
  if (res.status !== 200) throw new Error(`The endpoint answered ${res.status}`)
  const msg = await res.json() as { result?: { content?: { type: string; text?: string; data?: string }[]; isError?: boolean }; error?: { message: string } }
  if (msg.error) throw new Error(msg.error.message)
  const c = msg.result?.content ?? []
  return { text: c.filter((x) => x.type === 'text').map((x) => x.text).join('\n'), image: c.find((x) => x.type === 'image')?.data, isError: msg.result?.isError === true }
}

/** The ref of the first snapshot line that matches. */
function refOf(snapshot: string, re: RegExp): string {
  const line = snapshot.split('\n').find((l) => re.test(l))
  const ref = line && /\[ref=(e\d+)\]/.exec(line)?.[1]
  if (!ref) throw new Error(`No line matching ${re} with a ref in:\n${snapshot}`)
  return ref
}

/** Pages (web contents) alive besides the app's own window. */
const browserPages = (): Promise<number> => app!.evaluate(({ webContents, BrowserWindow }) => {
  const own = new Set(BrowserWindow.getAllWindows().map((w) => w.webContents.id))
  return webContents.getAllWebContents().filter((w) => !own.has(w.id) && !w.getURL().startsWith('devtools:')).length
})
/** Native views drawn in the window right now. */
const viewsOnScreen = (): Promise<number> => app!.evaluate(({ BrowserWindow }) =>
  // The app's own window: the one showing its page (an invisible helper window for off-screen screenshots shows none).
  BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() !== '')!.contentView.children.length)

/** Clicks the app menu's item with this accelerator (a real key press never reaches a quiet test window's menu). */
const menu = (accel: string): Promise<void> => app!.evaluate(({ Menu }, a) => {
  type Item = { accelerator?: string; click(): void; submenu?: { items: Item[] } }
  const walk = (items: Item[]): Item | undefined => {
    for (const i of items) {
      if (i.accelerator === a) return i
      const f = i.submenu ? walk(i.submenu.items) : undefined
      if (f) return f
    }
    return undefined
  }
  walk(Menu.getApplicationMenu()!.items as unknown as Item[])!.click()
}, accel)

async function startSession(title: string): Promise<string> {
  await page.getByTestId('subproject-row').hover()
  await page.getByTestId('new-session').click()
  await page.getByTestId('session-title-input').fill(title)
  await page.getByTestId('start-session').click()
  await expect(page.getByTestId('new-session-dialog')).toHaveCount(0, { timeout: 30_000 })
  const id = (await page.getByTestId('session-row').filter({ hasText: title }).getAttribute('data-session-id'))!
  await waitFor(async () => (await paneText(e, id)).includes('STUB CLAUDE READY'), 15_000, 'ready')
  return id
}

test('every session has a Browser tab; nothing runs until it is used; the agent gets the tools', async () => {
  ;({ app, page } = await launchApp({ ...e.env, SHELL: '/bin/sh' }))
  await page.getByTestId('create-first-project').click()
  await page.getByTestId('project-name-input').fill('Acme')
  await page.getByTestId('git-name-input').fill('Jane Doe')
  await page.getByTestId('git-email-input').fill('jane@acme.test')
  await page.getByTestId('save-project').click()
  await page.getByTestId('project-row').hover()
  await page.getByTestId('add-folder').click()
  aId = await startSession('Alpha')

  // The agent was started with the browser's MCP server, allowed without prompts.
  const dir = join(e.dataDir, 'sessions', aId)
  const mcpJson = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { type: string; url: string }> }
  expect(mcpJson.mcpServers['pitwall-browser'].type).toBe('http')
  expect(mcpJson.mcpServers['pitwall-browser'].url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/${aId}$`))
  // No helper process per session: the tools are served from inside the app.
  expect(existsSync(join(process.cwd(), 'out/mcp'))).toBe(false)
  expect((JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8')) as { permissions: { allow: string[] } }).permissions.allow).toContain('mcp__pitwall-browser')
  expect(readFileSync(e.env.STUB_CLAUDE_LOG, 'utf8')).toContain('--mcp-config')

  await page.getByTestId('tab-browser').click()
  await expect(page.getByTestId('browser-empty')).toBeVisible()
  expect(await browserPages()).toBe(0)
  await page.getByTestId('tab-claude').click()
})

test('the agent drives the browser while the user looks at another tab', async () => {
  const nav = await mcp(aId, 'browser_navigate', { url: base + '/' })
  expect(nav.text).toContain('Page: Fixture shop')
  expect(nav.isError).toBe(false)
  expect(await browserPages()).toBe(1)
  expect(await viewsOnScreen()).toBe(0) // not drawn anywhere: the Claude tab is showing
  await expect(page.getByTestId('browser-dot')).toBeVisible()

  let snap = (await mcp(aId, 'browser_snapshot')).text
  expect(snap).toContain('heading "Fixture shop"')
  await mcp(aId, 'browser_click', { ref: refOf(snap, /button "Press me"/) })
  snap = (await mcp(aId, 'browser_snapshot')).text
  expect(snap).toContain('button "Pressed!"')

  await mcp(aId, 'browser_type', { ref: refOf(snap, /textbox/), text: 'Ada Lovelace' })
  expect((await mcp(aId, 'browser_evaluate', { function: "() => document.getElementById('name').value" })).text).toContain('Ada Lovelace')
  // It says what it is, the same in the user agent and the brand list, in the page and in a frame from another site.
  // Calling itself Chrome in either is what Google's sign-in and Cloudflare's check refuse.
  const honest = /Chrome\/[\d.]+ Electron\/[\d.]+ Safari\/537\.36 \| (?!.*Google Chrome).*Chromium/
  expect((await mcp(aId, 'browser_evaluate', { function: `() => ${WHO}` })).text).toMatch(honest)
  // (An async function's result is waited for.)
  expect((await mcp(aId, 'browser_evaluate', { function: `() => new Promise((done) => {
    addEventListener('message', (m) => { if (typeof m.data === 'string') done(m.data) })
    const f = document.createElement('iframe'); f.src = '${base.replace('127.0.0.1', 'localhost')}/who'; document.body.append(f)
  })` })).text).toMatch(honest)

  await mcp(aId, 'browser_type', { ref: refOf(snap, /textbox/), text: 'Grace' })
  expect((await mcp(aId, 'browser_evaluate', { function: "() => document.getElementById('name').value" })).text).toMatch(/^Grace/)

  await mcp(aId, 'browser_select_option', { ref: refOf(snap, /combobox/), values: ['Large'] })
  expect((await mcp(aId, 'browser_evaluate', { function: "() => document.getElementById('size').value" })).text).toMatch(/^l\b/)

  const shot = await mcp(aId, 'browser_take_screenshot')
  expect(shot.text).toContain('Screenshot of')
  expect(shot.image).toBeTruthy()
  // A painted page: light, with the dark of its text on it (a page that painted nothing would be one colour).
  const seen = await app!.evaluate(({ nativeImage }, b64) => {
    const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'))
    const px = img.toBitmap()
    let dark = 0, light = 0
    for (let i = 0; i < px.length; i += 4) {
      const v = px[i] + px[i + 1] + px[i + 2]
      if (v < 240) dark++
      else if (v > 660) light++
    }
    return { ...img.getSize(), dark, light }
  }, shot.image!)
  expect(seen.width).toBeGreaterThan(200)
  expect(seen.dark).toBeGreaterThan(100)
  expect(seen.light).toBeGreaterThan(seen.dark)

  expect((await mcp(aId, 'browser_console_messages', { onlyErrors: true })).text).toContain('fixture error 42')
  const reqs = (await mcp(aId, 'browser_network_requests', { filter: '/api/data' })).text
  const reqId = /^(r\d+)\s+GET 200/m.exec(reqs)?.[1]
  expect(reqId).toBeTruthy()
  expect((await mcp(aId, 'browser_network_request', { id: reqId })).text).toContain('api-magic-7')
  expect((await mcp(aId, 'browser_get_text')).text).toContain('Deep text')

  // A confirm never opens a window: it is answered OK and reported; browser_handle_dialog changes the next answer.
  const del = await mcp(aId, 'browser_click', { ref: refOf(snap, /button "Delete"/) })
  expect(del.text).toContain('Delete everything?')
  expect((await mcp(aId, 'browser_evaluate', { function: "() => document.getElementById('answer').textContent" })).text).toMatch(/^confirmed/)
  await mcp(aId, 'browser_handle_dialog', { accept: false })
  await mcp(aId, 'browser_click', { ref: refOf(snap, /button "Delete"/) })
  expect((await mcp(aId, 'browser_evaluate', { function: "() => document.getElementById('answer').textContent" })).text).toMatch(/^cancelled/)

  // Scrolling, waiting, a stale ref.
  expect((await mcp(aId, 'browser_scroll', { direction: 'down', amount: 500 })).text).toMatch(/\[0, ?500\]/)
  expect((await mcp(aId, 'browser_wait_for', { text: 'Deep text', time: 3 })).isError).toBe(false)
  expect((await mcp(aId, 'browser_wait_for', { text: 'never there', time: 1 })).isError).toBe(true)
  const stale = await mcp(aId, 'browser_click', { ref: 'e9999' })
  expect(stale.isError).toBe(true)
  expect(stale.text).toContain('browser_snapshot')

  // Addresses it won't open.
  expect((await mcp(aId, 'browser_navigate', { url: 'file:///etc/passwd' })).isError).toBe(true)
  expect((await mcp(aId, 'browser_navigate', { url: 'http://127.0.0.1:9/' })).text).toMatch(/Couldn't load|ERR_/)
  await mcp(aId, 'browser_navigate', { url: base + '/' })
})

test('a screenshot shows what is on screen wherever the page is scrolled, the whole page, or one element', async () => {
  /** The colours down the middle of an image, as document positions: the band each of `n` evenly spaced rows shows (-1: no band, e.g. black; 99: the red button). */
  const bandsIn = (b64: string, n: number): Promise<number[]> => app!.evaluate(({ nativeImage }, [b, rows]) => {
    const img = nativeImage.createFromBuffer(Buffer.from(b as string, 'base64'))
    const { width, height } = img.getSize(), px = img.toBitmap()
    return Array.from({ length: rows as number }, (_, k) => {
      const i = (Math.floor(((k + 0.5) * height) / (rows as number)) * width + (width >> 1)) * 4
      const [blue, green, red] = [px[i], px[i + 1], px[i + 2]]
      if (blue < 150) return red > 200 ? 99 : -1
      return Math.round(green / 32) * 8 + Math.round(red / 32)
    })
  }, [b64, n] as const)
  // The display's colour profile shifts the first row's green, so only bands from 16 on (scrolled past 1600px) are read as exact numbers.
  const scrollTo = (y: number): Promise<ToolResult> => mcp(aId, 'browser_evaluate', { function: `() => { scrollTo(0, ${y}); return innerHeight }` })

  for (const where of ['off screen', 'on screen']) {
    if (where === 'on screen') {
      await page.getByTestId('tab-browser').click()
      await waitFor(async () => (await viewsOnScreen()) === 1, 5000, 'the page is drawn in the window')
    }
    await mcp(aId, 'browser_navigate', { url: base + '/bands' })
    for (const y of [0, 800, 1800, 3300]) {
      const height = parseInt((await scrollTo(y)).text, 10)
      const rows = 9
      const seen = await bandsIn((await mcp(aId, 'browser_take_screenshot')).image!, rows)
      expect(seen, `${where}, at ${y}`).not.toContain(-1)
      const want = Array.from({ length: rows }, (_, k) => Math.floor((y + ((k + 0.5) * height) / rows) / 100))
      if (y >= 1600) expect(seen, `${where}, at ${y}`).toEqual(want)
    }
    // The whole page, again and again at uneven moments: the frames forced for an off-screen page (every 50 ms) must never
    // get into the picture. When they could, about one in nine did.
    for (let i = 0; i < (where === 'off screen' ? 60 : 5); i++) {
      await new Promise((r) => setTimeout(r, (i * 7) % 60))
      const seen = await bandsIn((await mcp(aId, 'browser_take_screenshot', { fullPage: true })).image!, 60)
      expect(seen, `${where}, whole page, try ${i}`).not.toContain(-1)
      expect(seen.slice(16, 40), `${where}, whole page, try ${i}`).toEqual(Array.from({ length: 24 }, (_, k) => k + 16))
    }
    for (const y of [0, 4600]) {
      await scrollTo(y)
      const snap = (await mcp(aId, 'browser_snapshot')).text
      const far = await mcp(aId, 'browser_take_screenshot', { ref: refOf(snap, /button "Far"/) })
      expect(far.text).toContain('120×60')
      expect(await bandsIn(far.image!, 5), `${where}, element, from ${y}`).toEqual([99, 99, 99, 99, 99])
    }
    // An element taller than the window comes out whole.
    await scrollTo(3000)
    const tall = await mcp(aId, 'browser_take_screenshot', { ref: refOf((await mcp(aId, 'browser_snapshot')).text, /"Tall"/) })
    expect(tall.text).toContain('50×1400')
    expect(await bandsIn(tall.image!, 5), `${where}, tall element`).toEqual([99, 99, 99, 99, 99])
  }
  await page.getByTestId('tab-claude').click()
  await waitFor(async () => (await viewsOnScreen()) === 0, 5000, 'off screen again')
  await mcp(aId, 'browser_navigate', { url: base + '/' })
})

test('the user sees the page in the Browser tab; it steps aside for the palette', async () => {
  await page.getByTestId('tab-browser').click()
  await expect(page.getByTestId('browser-address')).toHaveValue(base + '/')
  await waitFor(async () => (await viewsOnScreen()) === 1, 5000, 'the page is drawn in the window')
  await menu('CmdOrCtrl+K')
  await expect(page.getByTestId('palette-input')).toBeVisible()
  await waitFor(async () => (await viewsOnScreen()) === 0, 5000, 'the page leaves while the palette is open')
  await page.keyboard.press('Escape')
  await waitFor(async () => (await viewsOnScreen()) === 1, 5000, 'the page is back')

  await page.getByTestId('browser-address').fill(base.replace('http://', '') + '/second')
  await page.getByTestId('browser-address').press('Enter')
  await expect(page.getByTestId('browser-address')).toHaveValue(base + '/second')
  await page.getByTestId('browser-back').click()
  await expect(page.getByTestId('browser-address')).toHaveValue(base + '/')
  await page.getByTestId('tab-claude').click()
  await waitFor(async () => (await viewsOnScreen()) === 0, 5000, 'off screen with another tab showing')
})

test('a link that opens a new window becomes a second tab', async () => {
  const snap = (await mcp(aId, 'browser_snapshot')).text
  const click = await mcp(aId, 'browser_click', { ref: refOf(snap, /link "Open second"/) })
  expect(click.text).toContain('new tab')
  const tabs = (await mcp(aId, 'browser_tabs', { action: 'list' })).text
  expect(tabs).toMatch(/1: \(current\) Second page/)
  await page.getByTestId('tab-browser').click()
  await expect(page.getByTestId('browser-page')).toHaveCount(2)
  await page.getByTestId('tab-claude').click()
  await mcp(aId, 'browser_tabs', { action: 'close', index: 1 })
  expect((await mcp(aId, 'browser_tabs', { action: 'list' })).text).not.toContain('Second page')
})

test("sessions don't share cookies; close frees the pages; clear data wipes the profile", async () => {
  const cookieA = (await mcp(aId, 'browser_evaluate', { function: '() => document.cookie' })).text.split('\n')[0]
  expect(cookieA).toContain('visit=')
  bId = await startSession('Beta')
  await mcp(bId, 'browser_navigate', { url: base + '/' })
  const cookieB = (await mcp(bId, 'browser_evaluate', { function: '() => document.cookie' })).text.split('\n')[0]
  expect(cookieB).toContain('visit=')
  expect(cookieB).not.toBe(cookieA)
  expect(await browserPages()).toBe(2)

  // Close: the pages are gone, the logins stay.
  expect((await mcp(bId, 'browser_close')).text).toContain('Closed')
  await waitFor(async () => (await browserPages()) === 1, 5000, "Beta's page is gone")
  await mcp(bId, 'browser_navigate', { url: base + '/' })
  expect((await mcp(bId, 'browser_evaluate', { function: '() => document.cookie' })).text.split('\n')[0]).toBe(cookieB)

  // Clear data: a new visitor.
  expect((await mcp(bId, 'browser_clear_data')).text).toContain('Deleted')
  await waitFor(async () => (await browserPages()) === 1, 5000, "Beta's page is gone again")
  await mcp(bId, 'browser_navigate', { url: base + '/' })
  const fresh = (await mcp(bId, 'browser_evaluate', { function: '() => document.cookie' })).text.split('\n')[0]
  expect(fresh).toContain('visit=')
  expect(fresh).not.toBe(cookieB)
  // Alpha never noticed.
  expect((await mcp(aId, 'browser_evaluate', { function: '() => document.cookie' })).text.split('\n')[0]).toBe(cookieA)
})

test('a session can only reach its own browser, and Settings can turn the tools off', async () => {
  // Alpha's address with Beta's token: refused.
  const conf = (id: string): { url: string; headers: Record<string, string> } =>
    (JSON.parse(readFileSync(join(e.dataDir, 'sessions', id, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }).mcpServers['pitwall-browser']
  const a = conf(aId), b = conf(bId)
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot', arguments: {} } })
  expect((await fetch(a.url, { method: 'POST', headers: { 'content-type': 'application/json', ...b.headers }, body })).status).toBe(401)
  expect((await fetch(a.url, { method: 'POST', headers: { 'content-type': 'application/json', ...a.headers, origin: base }, body })).status).toBe(403)

  type Api = { pitwall: { getSnapshot(): Promise<{ settings: Record<string, unknown> }>; setSettings(s: Record<string, unknown>): Promise<void> } }
  const setTools = (on: boolean): Promise<void> => page.evaluate(async (v) => {
    const api = (globalThis as unknown as Api).pitwall
    await api.setSettings({ ...(await api.getSnapshot()).settings, browserTools: v })
  }, on)
  await setTools(false)
  // An agent still running with the old config is told so; new launches get no config at all.
  const off = await fetch(a.url, { method: 'POST', headers: { 'content-type': 'application/json', ...a.headers }, body })
  const offMsg = await off.json() as { result: { content: { text: string }[]; isError: boolean } }
  expect(offMsg.result.isError).toBe(true)
  expect(offMsg.result.content[0].text).toContain('off in Pitwall')
  await waitFor(async () => !existsSync(join(e.dataDir, 'sessions', aId, 'mcp.json')), 5000, 'mcp.json is removed')
  await setTools(true)
  await waitFor(async () => existsSync(join(e.dataDir, 'sessions', aId, 'mcp.json')), 5000, 'mcp.json is back')
  expect((await mcp(aId, 'browser_snapshot')).isError).toBe(false)
})

test('an unused browser is closed to save memory and comes back where it was', async () => {
  const urlOf = (): string => (JSON.parse(readFileSync(join(e.dataDir, 'sessions', aId, 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { url: string }> }).mcpServers['pitwall-browser'].url
  const before = urlOf()
  await app!.close()
  ;({ app, page } = await launchApp({ ...e.env, SHELL: '/bin/sh', PITWALL_BROWSER_IDLE_MS: '1500' }))
  await expect(page.getByTestId('session-row')).toHaveCount(2, { timeout: 30_000 })
  // The same address after a restart: an agent that was already running still reaches its browser.
  expect(urlOf()).toBe(before)
  expect(await browserPages()).toBe(0) // nothing is reopened at start
  const nav = await mcp(aId, 'browser_navigate', { url: base + '/second' })
  expect(nav.text).toContain('Second page')
  expect(await browserPages()).toBe(1)
  await waitFor(async () => (await browserPages()) === 0, 15_000, 'the idle browser is closed')
  const again = await mcp(aId, 'browser_snapshot')
  expect(again.text).toContain('had been closed')
  expect(again.text).toContain('Second page')
  expect(await browserPages()).toBe(1)
})
