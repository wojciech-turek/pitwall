import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { parseChord } from '../../src/main/browser/keys'
import { renderSnapshot, type AXNode } from '../../src/main/browser/snapshot'
import { checkUrl } from '../../src/main/browser/urls'
import { cliSocketPath } from '../../src/main/cli/auth'
import { handle, readSession, TOOLS } from '../../src/mcp/index'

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

describe('the MCP server', () => {
  let dir: string
  let server: Server | undefined
  const seen: Record<string, unknown>[] = []
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pwmcp-')); seen.length = 0 })
  afterEach(async () => {
    await new Promise((r) => (server ? server.close(() => r(undefined)) : r(undefined)))
    server = undefined
    await rm(dir, { recursive: true, force: true })
  })
  const listen = async (answer: object): Promise<void> => {
    const sock = cliSocketPath(dir)
    await writeFile(join(dir, 'env.json'), JSON.stringify({ PITWALL_CLI_SOCKET: sock, PITWALL_CLI_TOKEN: 'tok', PITWALL_SESSION_ID: 's_1' }))
    server = createServer((c) => {
      let buf = ''
      c.on('data', (d) => {
        buf += d.toString()
        if (!buf.includes('\n')) return
        seen.push(JSON.parse(buf.split('\n')[0]) as Record<string, unknown>)
        c.end(JSON.stringify(answer) + '\n')
      })
    })
    await new Promise<void>((r) => server!.listen(sock, () => r()))
  }

  test('initialize answers with the tools capability and the asked protocol version', async () => {
    const r = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, dir) as { result: { protocolVersion: string; serverInfo: { name: string }; instructions: string } }
    expect(r.result.protocolVersion).toBe('2025-03-26')
    expect(r.result.serverInfo.name).toBe('pitwall-browser')
    expect(r.result.instructions).toContain('Browser tab')
    const other = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, dir) as { result: { protocolVersion: string } }
    expect(other.result.protocolVersion).toBe('2025-06-18')
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, dir)).toBeNull()
  })

  test('tools/list names every tool with a schema; reading tools say they only read', async () => {
    const r = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, dir) as { result: { tools: { name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }[] } }
    const names = r.result.tools.map((t) => t.name)
    expect(names).toEqual(TOOLS.map((t) => t.name))
    for (const n of ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot', 'browser_evaluate', 'browser_tabs', 'browser_close', 'browser_clear_data']) expect(names).toContain(n)
    expect(new Set(names).size).toBe(names.length)
    expect(r.result.tools.every((t) => t.inputSchema.type === 'object' && /^browser_[a-z_]+$/.test(t.name))).toBe(true)
    expect(r.result.tools.find((t) => t.name === 'browser_snapshot')!.annotations.readOnlyHint).toBe(true)
    expect(r.result.tools.find((t) => t.name === 'browser_click')!.annotations.readOnlyHint).toBe(false)
  })

  test("a tool call goes to Pitwall with the session's token; an image comes back as an image", async () => {
    await listen({ ok: true, text: 'Screenshot.', image: { data: 'QUJD', mimeType: 'image/png' } })
    expect(readSession(dir)).toMatchObject({ token: 'tok', session: 's_1' })
    const r = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_take_screenshot', arguments: { fullPage: true } } }, dir) as { result: { content: { type: string; text?: string; data?: string }[]; isError: boolean } }
    expect(seen[0]).toMatchObject({ v: 1, session: 's_1', token: 'tok', cmd: 'browser', args: { tool: 'browser_take_screenshot', args: { fullPage: true } } })
    expect(r.result.content).toEqual([{ type: 'image', data: 'QUJD', mimeType: 'image/png' }, { type: 'text', text: 'Screenshot.' }])
    expect(r.result.isError).toBe(false)
  })

  test("Pitwall's refusals and a closed Pitwall are tool errors the agent can read", async () => {
    await listen({ ok: false, error: 'Not a Pitwall session.' })
    const refused = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_snapshot' } }, dir) as { result: { content: { text: string }[]; isError: boolean } }
    expect(refused.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Not a Pitwall session.' }] })
    await new Promise((r) => server!.close(() => r(undefined)))
    server = undefined
    const closed = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_snapshot' } }, dir) as { result: { content: { text: string }[]; isError: boolean } }
    expect(closed.result.isError).toBe(true)
    expect(closed.result.content[0].text).toContain("Pitwall isn't open")
    const none = await handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'browser_snapshot' } }, join(dir, 'missing')) as { result: { content: { text: string }[]; isError: boolean } }
    expect(none.result.content[0].text).toContain('files are missing')
  })

  test('an unknown tool or method is a protocol error', async () => {
    expect(await handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'rm_rf' } }, dir)).toMatchObject({ error: { code: -32602 } })
    expect(await handle({ jsonrpc: '2.0', id: 8, method: 'nope' }, dir)).toMatchObject({ error: { code: -32601 } })
    expect(await handle({ jsonrpc: '2.0', id: 9, method: 'ping' }, dir)).toMatchObject({ result: {} })
  })
})
