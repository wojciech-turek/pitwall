import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { parseChord } from '../../src/main/browser/keys'
import { renderSnapshot, type AXNode } from '../../src/main/browser/snapshot'
import { checkUrl } from '../../src/main/browser/urls'
import { chromeUserAgent, identity } from '../../src/main/browser/identity'
import { BrowserHttp } from '../../src/main/browser/http'
import { cliToken } from '../../src/main/cli/auth'
import { handleMcp, TOOLS } from '../../src/shared/browser-mcp'

describe('checkUrl (what the browser will open)', () => {
  const root = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo'
  const ok = (input: string): string => {
    const r = checkUrl(input, [root])
    if (!r.ok) throw new Error(r.error)
    return r.url
  }
  const bad = (input: string): string => {
    const r = checkUrl(input, [root])
    if (r.ok) throw new Error(`opened ${r.url}`)
    return r.error
  }
  test('http and https go anywhere', () => {
    expect(ok('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    expect(ok(' http://localhost:3000 ')).toBe('http://localhost:3000/')
    expect(ok('about:blank')).toBe('about:blank')
  })
  test('no scheme: http for a local host, https for anything else', () => {
    expect(ok('localhost:5173/app')).toBe('http://localhost:5173/app')
    expect(ok('127.0.0.1:8080')).toBe('http://127.0.0.1:8080/')
    expect(ok('192.168.1.20')).toBe('http://192.168.1.20/')
    expect(ok('myapp.test')).toBe('http://myapp.test/')
    expect(ok('example.com')).toBe('https://example.com/')
    expect(ok('docs.example.com/guide')).toBe('https://docs.example.com/guide')
  })
  test('words and phrases are not addresses (nothing is sent to a search engine)', () => {
    expect(bad('how to centre a div')).toContain('not an address')
    expect(bad('hello')).toContain('not an address')
    expect(bad('')).toContain('No address')
  })
  test('other schemes are refused', () => {
    expect(bad('javascript:alert(1)')).toContain("doesn't")
    expect(bad('chrome://settings')).toContain("doesn't")
    expect(bad('about:config')).toContain('about:blank')
    expect(bad('data:text/html,hi')).toContain("doesn't")
  })
  test('file: only inside the session folder', () => {
    const inside = join(root, 'dist', 'index.html')
    expect(ok(pathToFileURL(inside).href)).toBe(pathToFileURL(inside).href)
    expect(ok(inside)).toBe(pathToFileURL(inside).href)
    const outside = process.platform === 'win32' ? 'C:\\Users\\me\\secret.txt' : '/etc/passwd'
    expect(bad(pathToFileURL(outside).href)).toContain("session's folder")
    expect(bad(pathToFileURL(join(root, '..', 'other', 'x.html')).href)).toContain("session's folder")
    expect(bad(pathToFileURL(root + '-evil/x.html').href)).toContain("session's folder")
  })
})

describe('identity (what the browser tells sites it is)', () => {
  const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Pitwall/0.8.0 Chrome/156.0.8078.49 Electron/45.1.0 Safari/537.36'
  test("the user agent is Chrome's own: no app name, no Electron, the major version only", () => {
    expect(chromeUserAgent(UA)).toBe('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36')
    expect(chromeUserAgent('something else')).toBe('something else')
  })
  test('the brand list says Google Chrome with the same version as the user agent', () => {
    const id = identity(UA, '156.0.8078.49', 'darwin', 'arm64', '15.6.1')
    expect(id.userAgent).toContain('Chrome/156.0.0.0')
    expect(id.userAgentMetadata.brands).toContainEqual({ brand: 'Google Chrome', version: '156' })
    expect(id.userAgentMetadata.fullVersionList).toContainEqual({ brand: 'Google Chrome', version: '156.0.8078.49' })
    expect(id.userAgentMetadata).toMatchObject({ platform: 'macOS', platformVersion: '15.6.1', architecture: 'arm', bitness: '64', mobile: false })
  })
  test('Windows 11 is 15.0.0 and Windows 10 is 10.0.0, as Chrome reports them', () => {
    expect(identity(UA, '156.0.8078.49', 'win32', 'x64', '10.0.22631').userAgentMetadata).toMatchObject({ platform: 'Windows', platformVersion: '15.0.0', architecture: 'x86' })
    expect(identity(UA, '156.0.8078.49', 'win32', 'arm64', '10.0.19045').userAgentMetadata).toMatchObject({ platform: 'Windows', platformVersion: '10.0.0', architecture: 'arm' })
    expect(identity(UA, '156.0.8078.49', 'linux', 'x64', '6.8.0').userAgentMetadata).toMatchObject({ platform: 'Linux', platformVersion: '' })
  })
})

describe('parseChord', () => {
  const chord = (s: string, mac = true): Exclude<ReturnType<typeof parseChord>, string> => {
    const c = parseChord(s, mac)
    if (typeof c === 'string') throw new Error(c)
    return c
  }
  test('named keys and characters', () => {
    expect(chord('Enter').spec).toMatchObject({ key: 'Enter', keyCode: 13, text: '\r' })
    expect(chord('ArrowDown').spec).toMatchObject({ key: 'ArrowDown', keyCode: 40 })
    expect(chord('F5').spec).toMatchObject({ key: 'F5', keyCode: 116 })
    expect(chord('a').spec).toMatchObject({ key: 'a', code: 'KeyA', keyCode: 65, text: 'a' })
    expect(chord('+').spec.key).toBe('+')
  })
  test('modifiers make a mask; a modified key types nothing', () => {
    expect(chord('Control+A')).toMatchObject({ modifiers: 2 })
    expect(chord('Control+A').spec.text).toBeUndefined()
    expect(chord('Shift+a').spec).toMatchObject({ key: 'A', text: 'A' })
    expect(chord('Meta+Shift+Z')).toMatchObject({ modifiers: 12, commands: ['redo'] })
    expect(chord('ControlOrMeta+A', true)).toMatchObject({ modifiers: 4, commands: ['selectAll'] })
    expect(chord('ControlOrMeta+A', false).modifiers).toBe(2)
    expect(chord('ControlOrMeta+A', false).commands).toBeUndefined()
  })
  test('what is not a key says so', () => {
    expect(parseChord('Hyper+A', true)).toContain('not a modifier')
    expect(parseChord('Banana', true)).toContain('not a key')
  })
})

describe('renderSnapshot', () => {
  const node = (nodeId: string, role: string, name: string, o: Partial<AXNode> & { kids?: string[] } = {}): AXNode => ({
    nodeId, role: { value: role }, name: { value: name }, childIds: o.kids ?? [], backendDOMNodeId: Number(nodeId) + 100, ...o
  })
  const page: AXNode[] = [
    node('1', 'RootWebArea', 'Shop', { kids: ['2', '3', '6', '8', '9'] }),
    node('2', 'heading', 'Shop', { kids: ['20'], properties: [{ name: 'level', value: { value: 1 } }] }),
    node('20', 'StaticText', 'Shop', { parentId: '2' }),
    node('3', 'generic', '', { kids: ['4', '5'] }),
    node('4', 'StaticText', 'Loose text', { kids: ['40'] }),
    node('40', 'InlineTextBox', 'Loose text'),
    node('5', 'button', 'Buy', { kids: ['50'], properties: [{ name: 'disabled', value: { value: true } }] }),
    node('50', 'StaticText', 'Buy'),
    node('6', 'link', 'Docs', { properties: [{ name: 'url', value: { value: 'https://docs.test/' } }] }),
    node('7', 'button', 'Hidden', { ignored: true }),
    node('8', 'textbox', 'Name', { value: { value: 'Ada' }, properties: [{ name: 'focused', value: { value: true } }] }),
    node('9', 'list', '', { kids: ['90'] }),
    node('90', 'listitem', '', { kids: ['91'] }),
    node('91', 'StaticText', 'One')
  ]
  test('one line per node, refs on everything with a DOM node, text of a named node not repeated', () => {
    const s = renderSnapshot([{ nodes: page }])
    expect(s.text.split('\n')).toEqual([
      '- document "Shop":',
      '  - heading "Shop" [level=1] [ref=e1]',
      '  - text: "Loose text" [ref=e2]',
      '  - button "Buy" [disabled] [ref=e3]',
      '  - link "Docs" [url=https://docs.test/] [ref=e4]',
      '  - textbox "Name" [focused] [value="Ada"] [ref=e5]',
      '  - list [ref=e6]:',
      '    - listitem [ref=e7]:',
      '      - text: "One" [ref=e8]'
    ])
    expect(s.refs.get('e3')).toBe(105)
    expect(s.refs.get('e2')).toBe(104)
    expect(s.truncated).toBe(false)
  })
  test('child frames follow, under their address; a long page is cut with a note', () => {
    const frame: AXNode[] = [node('1', 'RootWebArea', 'Inner', { kids: ['2'] }), node('2', 'button', 'In frame')]
    const s = renderSnapshot([{ nodes: page }, { nodes: frame, frameUrl: 'https://pay.test/frame' }])
    expect(s.text).toContain('- iframe https://pay.test/frame:\n  - button "In frame" [ref=e9]')
    const cut = renderSnapshot([{ nodes: page }], 120)
    expect(cut.truncated).toBe(true)
    expect(cut.text).toContain('cut at 120 characters')
    expect(cut.text.length).toBeLessThan(400)
  })
})

describe('the MCP protocol (handleMcp)', () => {
  const none = async (): Promise<never> => { throw new Error('not called') }
  test('initialize answers with the tools capability and the asked protocol version', async () => {
    const r = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, none) as { result: { protocolVersion: string; serverInfo: { name: string }; instructions: string } }
    expect(r.result.protocolVersion).toBe('2025-11-25')
    expect(r.result.serverInfo.name).toBe('pitwall-browser')
    expect(r.result.instructions).toContain('Browser tab')
    const other = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, none) as { result: { protocolVersion: string } }
    expect(other.result.protocolVersion).toBe('2025-06-18')
    expect(await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, none)).toBeNull()
  })

  test('tools/list names every tool with a schema; reading tools say they only read', async () => {
    const r = await handleMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, none) as { result: { tools: { name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }[] } }
    const names = r.result.tools.map((t) => t.name)
    expect(names).toEqual(TOOLS.map((t) => t.name))
    for (const n of ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot', 'browser_evaluate', 'browser_tabs', 'browser_close', 'browser_clear_data']) expect(names).toContain(n)
    expect(new Set(names).size).toBe(names.length)
    expect(r.result.tools.every((t) => t.inputSchema.type === 'object' && /^browser_[a-z_]+$/.test(t.name))).toBe(true)
    expect(r.result.tools.find((t) => t.name === 'browser_snapshot')!.annotations.readOnlyHint).toBe(true)
    expect(r.result.tools.find((t) => t.name === 'browser_click')!.annotations.readOnlyHint).toBe(false)
  })

  test('a tool call runs the tool; an image comes back as an image, a thrown error as a tool error', async () => {
    const calls: unknown[] = []
    const r = await handleMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_take_screenshot', arguments: { fullPage: true } } },
      async (name, args) => { calls.push({ name, args }); return { text: 'Screenshot.', image: { data: 'QUJD', mimeType: 'image/png' } } }) as { result: { content: unknown[]; isError: boolean } }
    expect(calls).toEqual([{ name: 'browser_take_screenshot', args: { fullPage: true } }])
    expect(r.result.content).toEqual([{ type: 'image', data: 'QUJD', mimeType: 'image/png' }, { type: 'text', text: 'Screenshot.' }])
    expect(r.result.isError).toBe(false)
    const thrown = await handleMcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_snapshot', arguments: 'junk' } }, async () => { throw new Error('boom') }) as { result: { content: { text: string }[]; isError: boolean } }
    expect(thrown.result).toEqual({ content: [{ type: 'text', text: 'boom' }], isError: true })
  })

  test('an unknown tool or method is a protocol error', async () => {
    expect(await handleMcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'rm_rf' } }, none)).toMatchObject({ error: { code: -32602 } })
    expect(await handleMcp({ jsonrpc: '2.0', id: 8, method: 'nope' }, none)).toMatchObject({ error: { code: -32601 } })
    expect(await handleMcp({ jsonrpc: '2.0', id: 9, method: 'ping' }, none)).toMatchObject({ result: {} })
  })
})

describe("the agents' endpoint (BrowserHttp)", () => {
  const KEY = Buffer.alloc(32, 5)
  let dir: string
  let http: BrowserHttp | undefined
  const calls: { id: string; tool: string; args: Record<string, unknown> }[] = []
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pwhttp-')); calls.length = 0 })
  afterEach(async () => {
    await http?.stop()
    http = undefined
    await rm(dir, { recursive: true, force: true })
  })
  const boot = async (): Promise<BrowserHttp> => {
    http = new BrowserHttp({ key: KEY, portFile: join(dir, 'browser-port'), call: async (id, tool, args) => { calls.push({ id, tool, args }); return { text: `ran ${tool}` } } })
    await http.start()
    return http
  }
  const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } })
  const auth = (id: string): Record<string, string> => ({ authorization: `Bearer ${cliToken(KEY, id)}` })
  const callMsg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot', arguments: { a: 1 } } }

  test("a session's token reaches that session's browser, and only it", async () => {
    const h = await boot()
    const url = h.url('s_a')!
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s_a$/)
    const ok = await post(url, callMsg, auth('s_a'))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ id: 1, result: { content: [{ type: 'text', text: 'ran browser_snapshot' }], isError: false } })
    expect(calls).toEqual([{ id: 's_a', tool: 'browser_snapshot', args: { a: 1 } }])
    // Another session's token, no token, a made-up one: never the browser.
    expect((await post(url, callMsg, auth('s_b'))).status).toBe(401)
    expect((await post(url, callMsg)).status).toBe(401)
    expect((await post(url, callMsg, { authorization: 'Bearer ' + 'f'.repeat(64) })).status).toBe(401)
    expect((await post(h.url('../x')!, callMsg, auth('s_a'))).status).toBe(404)
    expect(calls).toHaveLength(1)
  })

  test('a request a web page could make is refused, token or not', async () => {
    const h = await boot()
    const url = h.url('s_a')!
    expect((await post(url, callMsg, { ...auth('s_a'), origin: 'https://evil.test' })).status).toBe(403)
    expect((await post(url, callMsg, { ...auth('s_a'), origin: 'null' })).status).toBe(403)
    expect(calls).toHaveLength(0)
  })

  test('notifications get 202, a stream or a delete 405, junk 400; a batch is answered as one', async () => {
    const h = await boot()
    const url = h.url('s_a')!
    expect((await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, auth('s_a'))).status).toBe(202)
    expect((await fetch(url, { headers: auth('s_a') })).status).toBe(405)
    expect((await fetch(url, { method: 'DELETE', headers: auth('s_a') })).status).toBe(405)
    const junk = await post(url, '{not json', auth('s_a'))
    expect(junk.status).toBe(400)
    expect(await junk.json()).toMatchObject({ error: { code: -32700 } })
    const batch = await post(url, [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }, 7], auth('s_a'))
    expect(await batch.json()).toMatchObject([{ id: 1, result: {} }, { error: { code: -32600 } }])
    expect((await post(url, 'x'.repeat(1024 * 1024 + 10), auth('s_a'))).status).toBe(413)
  })

  test('the port is kept, so agents find the endpoint again after a restart', async () => {
    const h = await boot()
    const url = h.url('s_a')!
    const port = (await readFile(join(dir, 'browser-port'), 'utf8')).trim()
    expect(url).toContain(`:${port}/`)
    await h.stop()
    expect(h.url('s_a')).toBeUndefined()
    const again = await boot()
    expect(again.url('s_a')).toBe(url)
    expect((await post(url, callMsg, auth('s_a'))).status).toBe(200)
    // The port taken by something else: another one, and the file follows.
    const second = new BrowserHttp({ key: KEY, portFile: join(dir, 'browser-port'), call: async () => ({ text: '' }) })
    await second.start()
    try {
      expect(second.url('s_a')).not.toBe(url)
      expect(second.url('s_a')).toContain(`:${(await readFile(join(dir, 'browser-port'), 'utf8')).trim()}/`)
    } finally {
      await second.stop()
    }
    await writeFile(join(dir, 'browser-port'), 'rubbish')
  })
})
