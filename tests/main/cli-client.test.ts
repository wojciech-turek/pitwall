import { afterEach, describe, expect, test, vi } from 'vitest'
import { exitCodeFor, parseArgs, promptPath, run, USAGE } from '../../src/cli/index'

describe('pitwall client: parseArgs', () => {
  test('new: title, prompt, branch, base, json', () => {
    expect(parseArgs(['new', 'Fix login', '--prompt', 'Do it', '--branch', 'b', '--base', 'main', '--json'])).toEqual({
      cmd: 'new', json: true, request: { cmd: 'new', args: { title: 'Fix login', prompt: 'Do it', branch: 'b', base: 'main' } }
    })
  })
  test('new: --prompt-file is read by the caller, so it comes back as a path', () => {
    expect(parseArgs(['new', 'T', '--prompt-file', '/tmp/p.txt'])).toMatchObject({ promptFile: '/tmp/p.txt' })
  })
  test('new needs a title; prompt and prompt-file are exclusive', () => {
    expect(parseArgs(['new'])).toMatchObject({ error: expect.stringContaining('title') })
    expect(parseArgs(['new', 'T', '--prompt', 'a', '--prompt-file', 'b'])).toMatchObject({ error: expect.stringContaining('--prompt') })
  })
  test('wait takes seconds', () => {
    expect(parseArgs(['wait', 's_1', '--timeout', '30'])).toMatchObject({ request: { cmd: 'wait', args: { id: 's_1', timeoutSec: 30 } } })
    expect(parseArgs(['wait', 's_1', '--timeout', 'x'])).toMatchObject({ error: expect.any(String) })
    expect(parseArgs(['wait'])).toMatchObject({ error: expect.any(String) })
  })
  test('send joins the rest as text', () => {
    expect(parseArgs(['send', 's_1', 'keep', 'going'])).toMatchObject({ request: { cmd: 'send', args: { id: 's_1', text: 'keep going' } } })
    expect(parseArgs(['send', 's_1'])).toMatchObject({ error: expect.any(String) })
  })
  test('list, status, help, unknown, unknown flag', () => {
    expect(parseArgs(['list', '--json'])).toMatchObject({ json: true, request: { cmd: 'list', args: {} } })
    expect(parseArgs(['status', 's_1'])).toMatchObject({ request: { cmd: 'status', args: { id: 's_1' } } })
    expect(parseArgs(['--help'])).toEqual({ help: true })
    expect(parseArgs([])).toEqual({ help: true })
    expect(parseArgs(['nope'])).toMatchObject({ error: expect.stringContaining('nope') })
    expect(parseArgs(['list', '--wat'])).toMatchObject({ error: expect.stringContaining('--wat') })
  })
  test('--help says how to wait without hitting the caller\'s own command timeout', () => {
    expect(USAGE.replace(/\s+/g, ' ')).toContain('`pitwall wait` blocks until the session finishes; give it a `--timeout` shorter than your command timeout and run it again if it times out (exit 124).')
  })
})

describe('pitwall client: promptPath', () => {
  const none = (): string => { throw new Error('no cygpath') }
  test('macOS: every path as given, and nothing is run', () => {
    const ran: string[] = []
    expect(promptPath('/tmp/p.txt', 'darwin', (p) => { ran.push(p); return 'x' })).toBe('/tmp/p.txt')
    expect(promptPath('p.txt', 'darwin', none)).toBe('p.txt')
    expect(ran).toEqual([])
  })
  test('Windows: a Windows or relative path as given, without asking cygpath', () => {
    for (const p of ['C:\\Users\\me\\p.txt', 'C:/Users/me/p.txt', 'notes\\p.txt', 'p.txt', '//server/share/p.txt']) {
      expect(promptPath(p, 'win32', none)).toBe(p)
    }
  })
  test('Windows, Git Bash: a path as bash writes it is translated by cygpath', () => {
    expect(promptPath('/tmp/p.txt', 'win32', (p) => (p === '/tmp/p.txt' ? 'C:\\Users\\me\\AppData\\Local\\Temp\\p.txt\n' : '')))
      .toBe('C:\\Users\\me\\AppData\\Local\\Temp\\p.txt')
  })
  test('Windows without cygpath: a drive path is still told; anything else is left for the error to name', () => {
    expect(promptPath('/c/Users/me/my prompt.txt', 'win32', none)).toBe('C:\\Users\\me\\my prompt.txt')
    expect(promptPath('/d', 'win32', none)).toBe('D:\\')
    expect(promptPath('/tmp/p.txt', 'win32', none)).toBe('/tmp/p.txt')
    expect(promptPath('/c/p.txt', 'win32', () => '')).toBe('C:\\p.txt')
  })
})

describe('pitwall client: exitCodeFor', () => {
  test('wait: needs_you 3, exited 4, finished 0', () => {
    expect(exitCodeFor('wait', { ok: true, status: 'needs_you' })).toBe(3)
    expect(exitCodeFor('wait', { ok: true, status: 'exited' })).toBe(4)
    expect(exitCodeFor('wait', { ok: true, status: 'unread' })).toBe(0)
  })
  test('errors: a timeout is 124, anything else 1', () => {
    expect(exitCodeFor('wait', { ok: false, error: 'Fix login is still working' })).toBe(124)
    expect(exitCodeFor('wait', { ok: false, error: 'Fix login was archived.' })).toBe(1)
    expect(exitCodeFor('new', { ok: false, error: 'x' })).toBe(1)
  })
  test('other commands: ok is 0, even with a status field', () => {
    expect(exitCodeFor('status', { ok: true, status: 'exited' })).toBe(0)
    expect(exitCodeFor('new', { ok: true })).toBe(0)
  })
})

describe('pitwall client: run', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined })

  // process.exit() right after a big write can cut a piped reply short; setting exitCode lets Node flush first
  test('ends by setting process.exitCode, never by calling process.exit', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never)
    await run(['--help'])
    expect(out).toHaveBeenCalledWith(USAGE)
    expect(process.exitCode).toBe(0)
    vi.stubEnv('PITWALL_SESSION_ID', '')
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
    await run(['list'])
    expect(process.exitCode).toBe(2)
    expect(exit).not.toHaveBeenCalled()
  })
})
