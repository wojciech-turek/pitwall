import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, statSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { Launcher, MESSAGES, SCRIPT_TROUBLE, WARNINGS, type FetchToken, type LauncherOptions, type ProbeRun, type PtyLike, type RunProbe } from '../../src/host/launcher'
import { windowsCommand } from '../../src/host/win-command'

class FakePty implements PtyLike {
  static next = 1000
  readonly pid = FakePty.next++
  written: string[] = []
  size: [number, number]
  killed: string[] = []
  private dataCb: (d: string) => void = () => {}
  private exitCb: (e: { exitCode: number; signal?: number }) => void = () => {}
  constructor(readonly file: string, readonly args: string[] | string, readonly env: Record<string, string>, cols: number, rows: number) {
    this.size = [cols, rows]
  }
  onData(cb: (d: string) => void): void { this.dataCb = cb }
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void { this.exitCb = cb }
  write(d: string | Buffer): void { this.written.push(d.toString()) }
  resize(c: number, r: number): void { this.size = [c, r] }
  out(d: string): void { this.dataCb(d) }
  exit(exitCode: number, signal?: number): void { this.exitCb({ exitCode, signal }) }
}

const tick = () => new Promise((r) => setTimeout(r, 5))
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await tick()
  }
  throw new Error(`timed out: ${what}`)
}

const ID = 'uuid-1'
const TITLE = "Fix 'tax' $ rounding 🧾"
let dir: string
let sd: string
let events: string
let spawned: FakePty[]
let screen: string
let exits: number[]
let tokens: Array<{ account: string; env: Record<string, string> }>
let fetchToken: FetchToken

function writeEnv(vars: Record<string, string>): void {
  writeFileSync(join(sd, 'env.json'), JSON.stringify(vars))
}

const baseVars = (): Record<string, string> => ({
  GIT_AUTHOR_EMAIL: 'm@x.io', PITWALL_GH_ACCOUNT: 'dev-work', PITWALL_GH_BIN: '/bin/gh', PITWALL_SESSION_ID: 's_1',
  PITWALL_TITLE: TITLE, PITWALL_SESSION_DIR: sd, PITWALL_EVENTS_FILE: events, PITWALL_CLAUDE_BIN: '/bin/claude'
})

function launcher(o: Partial<LauncherOptions> = {}): Launcher {
  const l = new Launcher({
    spec: { kind: 'claude', sessionDir: sd }, cwd: dir, argv: [], cols: 80, rows: 24, platform: 'darwin',
    env: { PATH: '/usr/bin', HOME: dir, GH_TOKEN: 'inherited', GITHUB_TOKEN: 'inherited2' },
    spawn: (file, args, so) => {
      const p = new FakePty(file, args, so.env, so.cols, so.rows)
      spawned.push(p)
      return p
    },
    kill: (p, sig) => { (p as FakePty).killed.push(sig) },
    fetchToken: (bin, account, env) => fetchToken(bin, account, env),
    now: () => 42,
    ...o
  })
  l.onData((d) => { screen += d })
  l.onExit((c) => { exits.push(c) })
  return l
}

const lastPty = () => spawned.at(-1)!
const eventList = () => (existsSync(events) ? readFileSync(events, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pitwall-launcher-'))
  sd = join(dir, 'sessions', 's_1')
  mkdirSync(sd, { recursive: true })
  events = join(sd, 'events.jsonl')
  writeEnv(baseVars())
  writeFileSync(join(sd, 'claude-id'), `${ID}\n`)
  // As writeSessionFiles leaves it on macOS (sh hooks: nothing to try first).
  writeFileSync(join(sd, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: "'/b/pitwall-hook' 'e' 's_1'", timeout: 10 }] }] } }))
  spawned = []
  screen = ''
  exits = []
  tokens = []
  fetchToken = async (_bin, account, env) => {
    tokens.push({ account, env })
    return account === 'dev-work' || account === 'dev-personal' ? `token-for-${account}` : null
  }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the host launcher', () => {
  describe('Claude credentials inherited from the environment', () => {
    const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    const inherited = (): Record<string, string> =>
      ({ PATH: '/usr/bin', HOME: dir, ...Object.fromEntries(KEYS.map((k) => [k, `inherited-${k}`])) })
    const claudeEnv = async (): Promise<Record<string, string>> => {
      launcher({ env: inherited() }).start()
      await until(() => spawned.length === 1, 'claude started')
      return lastPty().env
    }

    test('on an added account they are dropped, so the account shown is the one used', async () => {
      writeEnv({ ...baseVars(), CLAUDE_CONFIG_DIR: '/data/acct', PITWALL_CLAUDE_ACCOUNT: '1' })
      const env = await claudeEnv()
      expect(env.CLAUDE_CONFIG_DIR).toBe('/data/acct')
      for (const k of KEYS) expect(k in env).toBe(false)
    })

    test('on an added account, one the project set itself stays', async () => {
      writeEnv({ ...baseVars(), CLAUDE_CONFIG_DIR: '/data/acct', PITWALL_CLAUDE_ACCOUNT: '1', ANTHROPIC_API_KEY: 'from-project' })
      const env = await claudeEnv()
      expect(env.ANTHROPIC_API_KEY).toBe('from-project')
      expect('ANTHROPIC_AUTH_TOKEN' in env).toBe(false)
    })

    test('with no GitHub account either, they are still dropped', async () => {
      writeEnv({ ...baseVars(), PITWALL_GH_ACCOUNT: '', CLAUDE_CONFIG_DIR: '/data/acct', PITWALL_CLAUDE_ACCOUNT: '1' })
      const env = await claudeEnv()
      for (const k of KEYS) expect(k in env).toBe(false)
    })

    test('on the default account they pass through, as before', async () => {
      const env = await claudeEnv()
      for (const k of KEYS) expect(env[k]).toBe(`inherited-${k}`)
    })
  })

  test('first launch: session id, settings and name; the token only in the environment; inherited tokens never used', async () => {
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude started')
    const p = lastPty()
    expect(p.file).toBe('/bin/claude')
    expect(p.args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE])
    expect(p.env).toMatchObject({ GH_TOKEN: 'token-for-dev-work', GIT_AUTHOR_EMAIL: 'm@x.io', PATH: '/usr/bin' })
    expect(p.env.GITHUB_TOKEN).toBeUndefined() // inherited: dropped, never stands in
    expect(JSON.stringify(p.args)).not.toContain('token-for')
    // gh was asked without any token variable in its environment.
    expect(tokens).toHaveLength(1)
    expect(tokens[0].account).toBe('dev-work')
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) expect(tokens[0].env[k]).toBeUndefined()
    expect(existsSync(join(sd, 'started'))).toBe(true)
    expect(eventList()).toEqual([{ c: 's_1', t: 42, e: 'pitwall:launch', mode: 'new' }])
    expect(l.pid).toBe(p.pid)
    // Output, input and size go to and from Claude.
    p.out('STUB READY\r\n')
    expect(screen).toBe('STUB READY\r\n')
    l.write('hi\r')
    l.resize(120, 40)
    expect(p.written).toEqual(['hi\r'])
    expect(p.size).toEqual([120, 40])
  })

  test('Claude exits: the prompt, then Enter resumes with the same id and settings (no name), the size kept', async () => {
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude started')
    l.resize(100, 30)
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    expect(screen).toBe(`${MESSAGES.exited(0)}\r\n`)
    expect(l.pid).toBeNull()
    l.write('\x1b[I') // a terminal report is not an answer
    await tick()
    expect(spawned).toHaveLength(1)
    l.write('\r')
    await until(() => spawned.length === 2, 'resumed')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json')])
    expect(lastPty().size).toEqual([100, 30])
    expect(eventList().map((e) => [e.e, e.mode ?? e.code])).toEqual([
      ['pitwall:launch', 'new'], ['pitwall:exited', 0], ['pitwall:launch', 'resume']
    ])
    expect(tokens).toHaveLength(2) // fetched again for the new launch
    expect(exits).toEqual([])
  })

  test('a session just moved, with nothing in its conversation yet: a failed resume starts a new one on the new account', async () => {
    writeFileSync(join(sd, 'started'), '')
    writeFileSync(join(sd, 'moved-from'), 'default\n')
    launcher().start()
    await until(() => spawned.length === 1, 'resume started')
    lastPty().exit(1)
    await until(() => spawned.length === 2, 'fresh launch')
    expect(lastPty().args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE])
    expect(eventList().some((e) => e.e === 'pitwall:move-failed')).toBe(false)
  })

  test('a session just moved to another account: a resume that fails says so and never starts a new conversation', async () => {
    mkdirSync(join(dir, '.claude', 'projects', '-some-folder'), { recursive: true })
    writeFileSync(join(dir, '.claude', 'projects', '-some-folder', `${ID}.jsonl`), '{}\n')
    writeFileSync(join(sd, 'started'), '')
    writeFileSync(join(sd, 'moved-from'), 'default\n')
    launcher().start()
    await until(() => spawned.length === 1, 'resume started')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json')])
    lastPty().exit(1)
    await until(() => screen.includes(MESSAGES.exited(1)), 'exit message')
    expect(spawned).toHaveLength(1) // no fresh conversation
    expect(screen).not.toContain(MESSAGES.resumeFailed())
    const evs = eventList().map((e) => ({ e: e.e, code: e.code }))
    expect(evs.slice(-2)).toEqual([{ e: 'pitwall:move-failed', code: 1 }, { e: 'pitwall:exited', code: 1 }])
    expect(readFileSync(join(sd, 'moved-from'), 'utf8')).toBe('default\n') // the app's to remove, never the launcher's
  })

  test('a session just moved: a resume that started and then failed is an ordinary exit', async () => {
    writeFileSync(join(sd, 'started'), '')
    writeFileSync(join(sd, 'moved-from'), 'default\n')
    launcher().start()
    await until(() => spawned.length === 1, 'resume started')
    appendFileSync(events, JSON.stringify({ c: 's_1', t: 1, e: 'SessionStart' }) + '\n')
    lastPty().exit(1)
    await until(() => screen.includes(MESSAGES.exited(1)), 'exit message')
    expect(eventList().some((e) => e.e === 'pitwall:move-failed')).toBe(false)
    expect(spawned).toHaveLength(1)
  })

  describe('bypass permissions (PITWALL_BYPASS_PERMISSIONS)', () => {
    const bypass = ['--permission-mode', 'bypassPermissions']
    test("the flag on a first launch, a resume after Enter, and a failed resume's new conversation", async () => {
      writeEnv({ ...baseVars(), PITWALL_BYPASS_PERMISSIONS: '1' })
      const l = launcher()
      l.start()
      await until(() => spawned.length === 1, 'claude started')
      expect(lastPty().args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, ...bypass])
      lastPty().exit(0)
      await until(() => screen.includes('Press Enter'), 'prompt')
      l.write('\r')
      await until(() => spawned.length === 2, 'resumed')
      expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json'), ...bypass])
      lastPty().exit(1) // no SessionStart: a new conversation
      await until(() => spawned.length === 3, 'fresh launch')
      expect(lastPty().args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, ...bypass])
    })

    test('only the session file says so: one inherited from the environment (a Pitwall started inside a bypass session) is ignored', async () => {
      launcher({ env: { PATH: '/usr/bin', HOME: dir, PITWALL_BYPASS_PERMISSIONS: '1' } }).start()
      await until(() => spawned.length === 1, 'claude started')
      expect(lastPty().args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE])
    })

    test('Windows: no other spelling turns it on, inherited or a project variable', async () => {
      writeEnv({ ...baseVars(), Pitwall_Bypass_Permissions: '1', PITWALL_CLAUDE_BIN: 'claude', PATH: 'C:\\stub' })
      const isFile = (p: string) => p.toLowerCase() === 'c:\\stub\\claude.cmd'
      const env = { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', pitwall_bypass_permissions: '1' }
      launcher({ platform: 'win32', env, isFile }).start()
      await until(() => spawned.length === 1, 'claude')
      const args = ['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE]
      expect(lastPty().args).toBe(windowsCommand('claude', args, { PATH: 'C:\\stub', ComSpec: env.ComSpec }, isFile).commandLine)
    })

    test('Windows: the two words reach Claude through cmd.exe as arguments of their own', async () => {
      writeEnv({ ...baseVars(), PITWALL_BYPASS_PERMISSIONS: '1', PITWALL_CLAUDE_BIN: 'claude', PATH: 'C:\\stub' })
      const isFile = (p: string) => p.toLowerCase() === 'c:\\stub\\claude.cmd'
      const env = { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }
      launcher({ platform: 'win32', env, isFile }).start()
      await until(() => spawned.length === 1, 'claude')
      const args = ['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, ...bypass]
      expect(lastPty().args).toBe(windowsCommand('claude', args, { PATH: 'C:\\stub', ComSpec: env.ComSpec }, isFile).commandLine)
    })
  })

  test('a failed resume with no SessionStart falls back to a new conversation; one that started does not', async () => {
    writeFileSync(join(sd, 'started'), '')
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'resume')
    lastPty().exit(1)
    await until(() => spawned.length === 2, 'fresh launch')
    expect(screen).toContain(MESSAGES.resumeFailed())
    expect(lastPty().args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE])
    expect(eventList().filter((e) => e.e !== 'pitwall:warning').map((e) => [e.e, e.mode ?? e.code])).toEqual([
      ['pitwall:launch', 'resume'], ['pitwall:exited', 1], ['pitwall:launch', 'new']
    ])
    lastPty().exit(0)
    await until(() => screen.includes(MESSAGES.exited(0)), 'prompt')
    l.write('\r')
    await until(() => spawned.length === 3, 'resume again')
    // This time Claude reported in before failing: its error stands, no new conversation.
    appendFileSync(events, JSON.stringify({ c: 's_1', t: 1, e: 'SessionStart', sid: ID }) + '\n')
    lastPty().exit(2)
    await until(() => screen.includes(MESSAGES.exited(2)), 'prompt after a real failure')
    expect(spawned).toHaveLength(3)
  })

  test('every launch reads env.json again: an edited identity applies after exit + Enter', async () => {
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude')
    writeEnv({ ...baseVars(), GIT_AUTHOR_EMAIL: 'new@x.io', PITWALL_GH_ACCOUNT: 'dev-personal' })
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    l.write('\r')
    await until(() => spawned.length === 2, 'relaunch')
    expect(lastPty().env).toMatchObject({ GIT_AUTHOR_EMAIL: 'new@x.io', GH_TOKEN: 'token-for-dev-personal' })
  })

  test('no token: fails closed (no token of any kind, an empty gh config dir) and says so', async () => {
    writeEnv({ ...baseVars(), PITWALL_GH_ACCOUNT: 'nobody' })
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude')
    expect(screen).toContain(MESSAGES.noToken('nobody'))
    const env = lastPty().env
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) expect(env[k]).toBeUndefined()
    expect(env.GH_CONFIG_DIR).toBe(join(sd, 'gh-unauthenticated'))
    expect(statSync(env.GH_CONFIG_DIR).isDirectory()).toBe(true)
  })

  test("a project's own token variables stay when the account's token is found; no account: nothing fetched", async () => {
    writeEnv({ ...baseVars(), GITHUB_TOKEN: 'project-own' })
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude')
    expect(lastPty().env).toMatchObject({ GH_TOKEN: 'token-for-dev-work', GITHUB_TOKEN: 'project-own' })
    expect(tokens[0].env.GITHUB_TOKEN).toBeUndefined()

    spawned = []
    tokens = []
    writeEnv({ ...baseVars(), PITWALL_GH_ACCOUNT: '' })
    rmSync(join(sd, 'started'))
    launcher().start()
    await until(() => spawned.length === 1, 'claude without an account')
    expect(tokens).toEqual([])
    expect(lastPty().env.GH_TOKEN).toBe('inherited') // no account: the user's environment as it is
  })

  test('the setup command runs once, before Claude, in sh; a failure is reported and Claude starts anyway', async () => {
    writeEnv({ ...baseVars(), PITWALL_SETUP_COMMAND: 'pnpm install' })
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'setup')
    expect([lastPty().file, lastPty().args]).toEqual(['/bin/sh', ['-c', 'pnpm install']])
    expect(lastPty().env.GH_TOKEN).toBe('token-for-dev-work')
    expect(screen).toBe(`${MESSAGES.setup('pnpm install')}\r\n`)
    lastPty().exit(7)
    await until(() => spawned.length === 2, 'claude after setup')
    expect(screen).toContain(MESSAGES.setupFailed(7))
    expect(lastPty().file).toBe('/bin/claude')
    expect(existsSync(join(sd, 'setup-done'))).toBe(true)
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    l.write('\r')
    await until(() => spawned.length === 3, 'relaunch')
    expect(lastPty().file).toBe('/bin/claude') // no second setup
  })

  test('at the prompt, end of input (Ctrl+D) or Ctrl+C ends the terminal, as they end the script\'s read', async () => {
    for (const [key, code] of [['\x04', 0], ['\x03', 130]] as const) {
      spawned = []
      exits = []
      screen = ''
      const l = launcher()
      l.start()
      await until(() => spawned.length === 1, 'claude')
      lastPty().exit(0)
      await until(() => exits.length === 0 && screen.endsWith('resume.\r\n'), 'prompt')
      l.write(key)
      await until(() => exits.length === 1, 'ended')
      expect(exits).toEqual([code])
      expect(spawned).toHaveLength(1)
    }
  })

  test('killed while Claude runs: Claude is hung up, nothing relaunches and nothing more is logged', async () => {
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude')
    l.signal('SIGHUP')
    expect(lastPty().killed).toEqual(['SIGHUP'])
    l.signal('SIGKILL')
    expect(lastPty().killed).toEqual(['SIGHUP', 'SIGKILL'])
    lastPty().exit(0, 1)
    await until(() => exits.length === 1, 'ended')
    expect(exits).toEqual([129])
    expect(eventList().map((e) => e.e)).toEqual(['pitwall:launch'])
    expect(screen).not.toContain('Press Enter')
  })

  test('killed at the prompt: ends at once', async () => {
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude')
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    l.signal('SIGHUP')
    await until(() => exits.length === 1, 'ended')
    expect(spawned).toHaveLength(1)
  })

  test('killed while the token is fetched: nothing starts', async () => {
    let release!: (t: string | null) => void
    fetchToken = () => new Promise((r) => { release = r })
    const l = launcher()
    l.start()
    await until(() => !!release, 'fetching')
    l.signal('SIGHUP')
    release('token')
    await until(() => exits.length === 1, 'ended')
    expect(spawned).toHaveLength(0)
    expect(existsSync(join(sd, 'started'))).toBe(false)
  })

  test('keys typed while nothing runs reach the next program; keys typed before the prompt don\'t answer it', async () => {
    let release!: (t: string | null) => void
    fetchToken = () => new Promise((r) => { release = r })
    const l = launcher()
    l.start()
    await until(() => !!release, 'fetching')
    l.write('early')
    release('t')
    await until(() => spawned.length === 1, 'claude')
    expect(lastPty().written).toEqual(['early'])
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    await tick()
    expect(spawned).toHaveLength(1)
  })

  test("a program that can't start is reported, and the prompt follows", async () => {
    const l = launcher({ spawn: () => { throw new Error('File not found: claude') } })
    l.start()
    await until(() => screen.includes('Press Enter'), 'prompt')
    expect(screen).toBe(`pitwall: couldn't start /bin/claude: File not found: claude\r\n${MESSAGES.exited(127)}\r\n`)
  })

  test('a broken session folder is reported and ends the terminal', async () => {
    rmSync(join(sd, 'env.json'))
    launcher().start()
    await until(() => exits.length === 1, 'ended')
    expect(exits).toEqual([1])
    expect(screen).toMatch(/^pitwall: .*env\.json/)
  })

  test('the Shell tab: the same identity, then the shell once; its exit ends the terminal', async () => {
    writeEnv({ ...baseVars(), PITWALL_GH_ACCOUNT: 'nobody' })
    const l = launcher({ spec: { kind: 'shell', sessionDir: sd }, argv: ['/bin/zsh', '-l'] })
    l.start()
    await until(() => spawned.length === 1, 'shell')
    expect([lastPty().file, lastPty().args]).toEqual(['/bin/zsh', ['-l']])
    expect(lastPty().env).toMatchObject({ GH_CONFIG_DIR: join(sd, 'gh-unauthenticated'), GIT_AUTHOR_EMAIL: 'm@x.io' })
    expect(lastPty().env.GH_TOKEN).toBeUndefined()
    expect(screen).toContain(MESSAGES.noToken('nobody'))
    lastPty().exit(3)
    await until(() => exits.length === 1, 'ended')
    expect(exits).toEqual([3])
    expect(existsSync(join(sd, 'started'))).toBe(false)
    expect(eventList()).toEqual([])
  })

  describe('the pitwall command on PATH', () => {
    test("its folder goes first on PATH, for Claude and for the Shell tab; a relaunch doesn't add it twice", async () => {
      writeEnv({ ...baseVars(), PITWALL_CLI_DIR: '/data/cli-bin' })
      const l = launcher()
      l.start()
      await until(() => spawned.length === 1, 'claude started')
      expect(lastPty().env.PATH).toBe('/data/cli-bin:/usr/bin')
      lastPty().exit(0)
      await until(() => screen.includes(MESSAGES.exited(0)), 'exited')
      l.write('\r')
      await until(() => spawned.length === 2, 'claude started again')
      expect(lastPty().env.PATH).toBe('/data/cli-bin:/usr/bin')
      spawned = []
      launcher({ spec: { kind: 'shell', sessionDir: sd }, argv: ['/bin/zsh', '-l'] }).start()
      await until(() => spawned.length === 1, 'shell started')
      expect(lastPty().file).toBe('/bin/zsh')
      expect(lastPty().env.PATH).toBe('/data/cli-bin:/usr/bin')
    })

    test('a PATH the project set is the one it goes in front of; without the variable PATH is left alone', async () => {
      writeEnv({ ...baseVars(), PITWALL_CLI_DIR: '/data/cli-bin', PATH: '/proj/bin:/usr/bin' })
      launcher().start()
      await until(() => spawned.length === 1, 'claude started')
      expect(lastPty().env.PATH).toBe('/data/cli-bin:/proj/bin:/usr/bin')
      spawned = []
      writeEnv(baseVars())
      launcher().start()
      await until(() => spawned.length === 1, 'claude started')
      expect(lastPty().env.PATH).toBe('/usr/bin')
    })

    test('Windows: joined with ";", in front of the one Path there is, whatever its case', async () => {
      const dir2 = 'C:\\Users\\Zoë\\AppData\\Roaming\\pitwall\\cli-bin'
      writeEnv({ ...baseVars(), PITWALL_CLAUDE_BIN: 'C:\\stub\\claude.exe', Pitwall_Cli_Dir: dir2 })
      launcher({ platform: 'win32', env: { Path: 'C:\\Windows;C:\\stub', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, isFile: () => true }).start()
      await until(() => spawned.length === 1, 'claude started')
      const env = lastPty().env
      expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['PATH'])
      expect(env.PATH).toBe(`${dir2};C:\\Windows;C:\\stub`)
    })
  })

  test('Windows: Claude found on PATH (a .cmd through cmd.exe), setup in cmd.exe, variables matched whatever their case', async () => {
    const vars = { ...baseVars(), PITWALL_CLAUDE_BIN: 'claude', PITWALL_SETUP_COMMAND: 'pnpm install', PATH: 'C:\\stub' }
    writeEnv(vars)
    const l = launcher({
      platform: 'win32',
      env: { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', Gh_Token: 'inherited' },
      isFile: (p) => p.toLowerCase() === 'c:\\stub\\claude.cmd'
    })
    l.start()
    await until(() => spawned.length === 1, 'setup')
    expect([lastPty().file, lastPty().args]).toEqual(['C:\\Windows\\system32\\cmd.exe', '/d /s /c "pnpm install"'])
    expect(lastPty().env.Gh_Token).toBeUndefined()
    // The project's PATH replaced the host's Path (one variable on Windows), and Claude is looked up on it.
    expect(lastPty().env.Path).toBeUndefined()
    expect(lastPty().env.PATH).toBe('C:\\stub')
    lastPty().exit(0)
    await until(() => spawned.length === 2, 'claude')
    const p = lastPty()
    expect(p.file).toBe('C:\\Windows\\system32\\cmd.exe')
    expect(typeof p.args).toBe('string')
    expect(p.args).toMatch(/^\/d \/s \/c "C:\\stub\\claude\.cmd \^\^\^"--session-id\^\^\^" /)
    expect(p.env.GH_TOKEN).toBe('token-for-dev-work')
  })
})

describe('a conversation continued from outside Pitwall (continue-note.txt)', () => {
  const note = () => join(sd, 'continue-note.txt')
  /** Claude rebuilds its system prompt for this folder, with the note, rather than reuse the recorded one. */
  const flags = () => ['--system-prompt-snapshot', 'off', '--append-system-prompt-file', note()]

  /** The session's own Claude config dir (env.json), as a project's CLAUDE_CONFIG_DIR sets it (Windows allows no `"` in names). */
  const config = () => join(dir, process.platform === 'win32' ? `it's a 'claude' config` : `it's a "claude" config`)
  /** A transcript as Claude keeps it: `<config dir>/projects/<folder>/<id>.jsonl` (only ever listed, never read). */
  const transcript = (configDir: string, id: string) => {
    mkdirSync(join(configDir, 'projects', '-x-repo'), { recursive: true })
    writeFileSync(join(configDir, 'projects', '-x-repo', `${id}.jsonl`), '{}\n')
  }

  test("every launch gets --system-prompt-snapshot off and the note; its transcript exists, so a failed resume never starts a new conversation over it: Claude's error stands and Enter resumes again", async () => {
    writeFileSync(note(), 'Work only here.\n')
    writeEnv({ ...baseVars(), CLAUDE_CONFIG_DIR: config() })
    transcript(config(), ID)
    const settings = join(sd, 'hooks.json')
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'claude started')
    expect(lastPty().args).toEqual(['--session-id', ID, '--settings', settings, '--name', TITLE, ...flags()])
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    l.write('\r')
    await until(() => spawned.length === 2, 'resumed')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', settings, ...flags()])
    lastPty().exit(1) // before any SessionStart
    await until(() => screen.includes(MESSAGES.exited(1)), 'prompt after the failed resume')
    expect(spawned).toHaveLength(2)
    expect(screen).not.toContain(MESSAGES.resumeFailed())
    expect(eventList().map((e) => [e.e, e.mode ?? e.code])).toEqual([
      ['pitwall:launch', 'new'], ['pitwall:exited', 0], ['pitwall:launch', 'resume'], ['pitwall:exited', 1]
    ])
    l.write('\r')
    await until(() => spawned.length === 3, 'resumed again')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', settings, ...flags()])
  })

  test('no transcript of its id (after a /clear, say): a failed resume still starts a new conversation, with the note', async () => {
    writeFileSync(note(), 'Work only here.\n')
    writeEnv({ ...baseVars(), CLAUDE_CONFIG_DIR: config() })
    transcript(config(), 'the-id-before-clear')
    transcript(join(dir, '.claude'), ID) // in HOME's config dir, not the session's: doesn't count
    writeFileSync(join(sd, 'started'), '')
    launcher().start()
    await until(() => spawned.length === 1, 'resume')
    lastPty().exit(1)
    await until(() => spawned.length === 2, 'fresh launch')
    expect(screen).toContain(MESSAGES.resumeFailed())
    expect(lastPty().args).toEqual(['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, ...flags()])
  })

  test('the note file (system-note.txt) is what Claude appends; snapshot off only with continue-note.txt as the marker', async () => {
    const sn = join(sd, 'system-note.txt')
    writeFileSync(sn, 'You are in Pitwall.\n')
    writeFileSync(join(sd, 'started'), '')
    const l = launcher()
    l.start()
    await until(() => spawned.length === 1, 'resume')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json'), '--append-system-prompt-file', sn])
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    writeFileSync(note(), 'Work only here.\n')
    writeFileSync(sn, 'Work only here.\n\nYou are in Pitwall.\n')
    l.write('\r')
    await until(() => spawned.length === 2, 'resumed again')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json'), '--system-prompt-snapshot', 'off', '--append-system-prompt-file', sn])
  })

  test('a session that already started resumes with them too', async () => {
    writeFileSync(note(), 'Work only here.\n')
    writeFileSync(join(sd, 'started'), '')
    launcher().start()
    await until(() => spawned.length === 1, 'resume')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json'), ...flags()])
  })

  test("Windows: the flags and the note's path reach Claude through cmd.exe as arguments of their own", async () => {
    writeFileSync(note(), 'Work only here.\n')
    writeEnv({ ...baseVars(), PITWALL_CLAUDE_BIN: 'claude', PATH: 'C:\\stub' })
    const isFile = (p: string) => p.toLowerCase() === 'c:\\stub\\claude.cmd'
    const env = { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }
    launcher({ platform: 'win32', env, isFile }).start()
    await until(() => spawned.length === 1, 'claude')
    const args = ['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, ...flags()]
    expect(lastPty().args).toBe(windowsCommand('claude', args, { PATH: 'C:\\stub', ComSpec: env.ComSpec }, isFile).commandLine)
  })
})

describe('warnings as banners (pitwall:warning, logged after each launch)', () => {
  const kinds = () => eventList().map((e) => (e.e === 'pitwall:warning' ? `warning:${e.kind}` : e.e === 'pitwall:launch' ? `launch:${e.mode}` : e.e))

  test('signed out and a failed setup: printed, and logged right after the launch', async () => {
    writeEnv({ ...baseVars(), PITWALL_GH_ACCOUNT: 'nobody', PITWALL_SETUP_COMMAND: 'false' })
    launcher().start()
    await until(() => spawned.length === 1, 'setup')
    lastPty().exit(1)
    await until(() => spawned.length === 2, 'claude')
    expect(kinds()).toEqual(['launch:new', 'warning:gh', 'warning:setup'])
    expect(eventList().filter((e) => e.e === 'pitwall:warning').map((e) => e.msg)).toEqual([WARNINGS.gh('nobody'), WARNINGS.setup(1)])
  })

  test("a resume that falls back says so after the new conversation's launch too", async () => {
    writeFileSync(join(sd, 'started'), '')
    launcher().start()
    await until(() => spawned.length === 1, 'resume')
    lastPty().exit(1)
    await until(() => spawned.length === 2, 'fresh launch')
    expect(kinds()).toEqual(['launch:resume', 'pitwall:exited', 'warning:resume', 'launch:new', 'warning:resume'])
  })

  test('the Shell tab logs nothing', async () => {
    writeEnv({ ...baseVars(), PITWALL_GH_ACCOUNT: 'nobody' })
    launcher({ spec: { kind: 'shell', sessionDir: sd }, argv: ['/bin/sh'] }).start()
    await until(() => spawned.length === 1, 'shell')
    expect(eventList()).toEqual([])
  })
})

describe('the PowerShell scripts are tried before each start of Claude (exec-form hooks: Windows)', () => {
  const PS = 'C:/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe'
  const FLAGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']
  let probes: Array<{ file: string; args: string[]; input: string; env: Record<string, string> }>
  let bin: string
  const ran = (rc: number): ProbeRun => ({ rc })

  function writeHooks(o: { statusLine?: boolean; hookScript?: string } = {}): void {
    const hook = { type: 'command', command: PS, args: [...FLAGS, o.hookScript ?? join(bin, 'pitwall-hook.ps1'), events, 's_1'], timeout: 10 }
    writeFileSync(join(sd, 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [hook] }], Stop: [{ hooks: [hook] }] },
      ...(o.statusLine === false ? {} : { statusLine: { type: 'command', command: 'powershell -File x', padding: 0 } })
    }))
  }
  /** A fake PowerShell: the hook and status line work, unless blocked. */
  const probe = (blocked: { hook?: boolean | 'silent'; statusLine?: boolean } = {}): RunProbe => async (file, args, input, env) => {
    probes.push({ file, args, input, env })
    const script = args[FLAGS.length]
    if (script.endsWith('pitwall-hook.ps1')) {
      if (blocked.hook === true) return ran(1)
      if (blocked.hook !== 'silent') appendFileSync(args[FLAGS.length + 1], `{"c":"probe","t":1,"e":"${JSON.parse(input).hook_event_name}"}\n`)
      return ran(0)
    }
    if (blocked.statusLine) return ran(1)
    writeFileSync(join(args[FLAGS.length + 1], 'statusline.json'), input)
    return ran(0)
  }
  const settingsArg = () => { const a = lastPty().args as string[]; return a[a.indexOf('--settings') + 1] }

  beforeEach(() => {
    probes = []
    bin = join(dir, 'bin')
    mkdirSync(bin)
    for (const f of ['pitwall-hook.ps1', 'pitwall-statusline.ps1']) writeFileSync(join(bin, f), '')
  })

  test('both run: Claude gets hooks.json; each script was tried with the same flags, outside the real files', async () => {
    writeHooks()
    writeEnv({ ...baseVars(), PITWALL_USER_STATUSLINE: 'my-line' })
    launcher({ runProbe: probe() }).start()
    await until(() => spawned.length === 1, 'claude')
    expect(settingsArg()).toBe(join(sd, 'hooks.json'))
    expect(probes.map((p) => [p.file, p.args.slice(0, FLAGS.length + 1)])).toEqual([
      [PS, [...FLAGS, join(bin, 'pitwall-hook.ps1')]], [PS, [...FLAGS, join(bin, 'pitwall-statusline.ps1')]]
    ])
    const scratch = dirname(probes[0].args[FLAGS.length + 1])
    expect(dirname(scratch)).toBe(sd)
    expect(probes[0].args.slice(FLAGS.length + 1)).toEqual([join(scratch, 'events.jsonl'), 'probe'])
    expect(probes[1].args[FLAGS.length + 1]).toBe(scratch)
    expect(probes[1].env.PITWALL_USER_STATUSLINE).toBeUndefined() // the user's line isn't run by the check
    expect(existsSync(scratch)).toBe(false)
    expect(existsSync(events)).toBe(true)
    expect(readFileSync(events, 'utf8')).not.toContain('PitwallProbe') // never in the session's own log
    expect(eventList().some((e) => e.e === 'pitwall:warning')).toBe(false)
  })

  test("blocked: Claude starts without the hooks and status line; it's printed and shown; checked again at each launch", async () => {
    writeHooks()
    const l = launcher({ runProbe: probe({ hook: true, statusLine: true }) })
    l.start()
    await until(() => spawned.length === 1, 'claude')
    expect(settingsArg()).toBe(join(sd, 'hooks-without-scripts.json'))
    expect(JSON.parse(readFileSync(join(sd, 'hooks-without-scripts.json'), 'utf8'))).toEqual({})
    expect(screen).toContain(`pitwall: ${WARNINGS.scripts()}`)
    expect(eventList().filter((e) => e.e === 'pitwall:warning')).toEqual([{ c: 's_1', t: 42, e: 'pitwall:warning', kind: 'scripts', msg: WARNINGS.scripts() }])
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    l.write('\r')
    await until(() => spawned.length === 2, 'relaunch')
    expect(settingsArg()).toBe(join(sd, 'hooks-without-scripts.json'))
    expect(probes).toHaveLength(4) // hook + status line, at each launch (a policy may change between runs)
    expect(eventList().filter((e) => e.e === 'pitwall:warning')).toHaveLength(2) // again after the relaunch
  })

  test('a policy lifted between runs is noticed at the next launch', async () => {
    writeHooks()
    let blocked = true
    const l = launcher({ runProbe: (...a) => probe(blocked ? { hook: true, statusLine: true } : {})(...a) })
    l.start()
    await until(() => spawned.length === 1, 'claude')
    expect(settingsArg()).toBe(join(sd, 'hooks-without-scripts.json'))
    blocked = false
    lastPty().exit(0)
    await until(() => screen.includes('Press Enter'), 'prompt')
    l.write('\r')
    await until(() => spawned.length === 2, 'relaunch')
    expect(settingsArg()).toBe(join(sd, 'hooks.json'))
  })

  test('anything unexpected while trying counts as blocked (fail closed)', async () => {
    writeHooks()
    launcher({ runProbe: async () => { throw new Error('EPERM: spawn') } }).start()
    await until(() => spawned.length === 1, 'claude')
    expect(settingsArg()).toBe(join(sd, 'hooks-without-scripts.json'))
    expect(JSON.parse(readFileSync(settingsArg(), 'utf8'))).toEqual({})
    expect(eventList().filter((e) => e.e === 'pitwall:warning').map((e) => e.kind)).toEqual(['scripts'])
  })

  test("a scratch folder that can't be removed (a scanner holding it) changes nothing either way", async () => {
    for (const blocked of [true, false]) {
      spawned = []
      probes = []
      rmSync(join(sd, 'started'), { force: true })
      writeHooks()
      const run = probe(blocked ? { hook: true, statusLine: true } : {})
      // Leave something in the scratch folder and take away the right to delete it, as a scanner's lock would.
      launcher({ runProbe: async (file, args, input, env) => {
        const r = await run(file, args, input, env)
        if (args[FLAGS.length].endsWith('pitwall-statusline.ps1')) {
          writeFileSync(join(args[FLAGS.length + 1], 'locked'), '')
          chmodSync(args[FLAGS.length + 1], 0o500)
        }
        return r
      } }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(settingsArg()).toBe(join(sd, blocked ? 'hooks-without-scripts.json' : 'hooks.json'))
      for (const d of readdirSync(sd).filter((n) => n.startsWith('probe-'))) {
        chmodSync(join(sd, d), 0o700)
        rmSync(join(sd, d), { recursive: true, force: true })
      }
    }
  })

  test("a slow script check is noted in the host's log (it held up Claude's start); a quick one isn't", async () => {
    writeHooks()
    for (const [step, expected] of [[6000, ['PowerShell scripts checked in 6.0 s before Claude started (slow)']], [1000, []]] as const) {
      const logged: string[] = []
      let t = 0
      launcher({ log: (m) => { logged.push(m) }, now: () => (t += step), runProbe: probe() }).start()
      await until(() => spawned.length > 0 && spawned.at(-1)?.file !== undefined, 'claude')
      expect(logged).toEqual(expected)
      spawned.length = 0
    }
  })

  test("why the scripts failed goes to the host's log (the scripts write it only when the check asks)", async () => {
    writeHooks()
    const logged: string[] = []
    launcher({
      log: (m) => { logged.push(m) },
      runProbe: async (file, args, input, env) => {
        probes.push({ file, args, input, env })
        if (args[FLAGS.length].endsWith('pitwall-hook.ps1')) {
          appendFileSync(env.PITWALL_SCRIPT_ERRORS, 'Cannot find an overload for "Contains"')
          return ran(0) // as a hook that swallowed its error does
        }
        writeFileSync(join(args[FLAGS.length + 1], 'statusline.json'), input)
        return ran(0)
      }
    }).start()
    await until(() => spawned.length === 1, 'claude')
    expect(logged).toEqual(['PowerShell scripts blocked (hook exit 0, status line ok): Cannot find an overload for "Contains"'])
    expect(probes.every((p) => dirname(p.env.PITWALL_SCRIPT_ERRORS) === dirname(probes[0].args[FLAGS.length + 1]))).toBe(true)
    expect(lastPty().env.PITWALL_SCRIPT_ERRORS).toBeUndefined() // never in Claude's (or the real hooks') environment
    expect(eventList().find((e) => e.e === 'pitwall:warning')?.msg).toBe(WARNINGS.scripts()) // no known reason: see host.log
  })

  describe('the banner says why, when that is known', () => {
    const POLICY_ERROR = [
      'File C:\\pw\\pitwall-hook.ps1 cannot be loaded because running scripts is disabled on this system. For more information, see',
      'about_Execution_Policies at https:/go.microsoft.com/fwlink/?LinkID=135170.',
      '    + CategoryInfo          : SecurityError: (:) [], ParentContainsErrorRecordException',
      '    + FullyQualifiedErrorId : UnauthorizedAccess'
    ].join('\r\n')
    const banner = () => eventList().filter((e) => e.e === 'pitwall:warning').map((e) => e.msg)

    test('an execution policy (from what PowerShell said, which also goes to the log)', async () => {
      writeHooks()
      const logged: string[] = []
      launcher({ log: (m) => { logged.push(m) }, runProbe: async (...a) => { probes.push({ file: a[0], args: a[1], input: a[2], env: a[3] }); return { rc: 1, stderr: POLICY_ERROR } } }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(banner()).toEqual([WARNINGS.scripts(SCRIPT_TROUBLE.policy)])
      expect(screen).toContain(`pitwall: ${WARNINGS.scripts(SCRIPT_TROUBLE.policy)}`)
      expect(WARNINGS.scripts(SCRIPT_TROUBLE.policy)).toContain('execution policy')
      expect(logged).toHaveLength(1)
      expect(logged[0]).toContain('FullyQualifiedErrorId : UnauthorizedAccess')
      expect(settingsArg()).toBe(join(sd, 'hooks-without-scripts.json'))
    })

    test('the same, translated: the error id is not', async () => {
      writeHooks()
      launcher({ runProbe: async () => ({ rc: 1, stderr: 'Die Datei kann nicht geladen werden.\r\n    + FullyQualifiedErrorId : UnauthorizedAccess' }) }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(banner()).toEqual([WARNINGS.scripts(SCRIPT_TROUBLE.policy)])
    })

    test('the probe never gets a token, so its logged stderr cannot hold one', async () => {
      writeHooks()
      launcher({ env: { PATH: '/usr/bin', HOME: dir, GH_TOKEN: 'secret1', GITHUB_TOKEN: 'secret2', GH_ENTERPRISE_TOKEN: 'secret3', GITHUB_ENTERPRISE_TOKEN: 'secret4' }, runProbe: probe() }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(probes.length).toBeGreaterThan(0)
      for (const p of probes) {
        for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) expect(p.env[k]).toBeUndefined()
        expect(JSON.stringify(p.env)).not.toContain('secret')
      }
    })

    test.each([
      ['UnauthorizedAccessException: Access to the path is denied.', undefined],
      ['    + FullyQualifiedErrorId : UnauthorizedAccessException', undefined],
      ['    + FullyQualifiedErrorId : UnauthorizedAccess', SCRIPT_TROUBLE.policy]
    ])('the error id %j: banner reason %j', async (stderr, why) => {
      writeHooks()
      launcher({ runProbe: async () => ({ rc: 1, stderr }) }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(banner()).toEqual([WARNINGS.scripts(why)])
    })

    test('a try that times out is made once more; one that works then keeps the scripts', async () => {
      writeHooks()
      const run = probe()
      let first = true
      launcher({ runProbe: async (...a) => {
        if (first) { first = false; probes.push({ file: a[0], args: a[1], input: a[2], env: a[3] }); return { rc: 1, timedOut: true } }
        return run(...a)
      } }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(settingsArg()).toBe(join(sd, 'hooks.json'))
      expect(probes.map((p) => basename(p.args[FLAGS.length]))).toEqual(['pitwall-hook.ps1', 'pitwall-hook.ps1', 'pitwall-statusline.ps1'])
      expect(banner()).toEqual([])
    })

    test('timing out twice: both go, the status line is not tried too, and the banner says so', async () => {
      writeHooks()
      const logged: string[] = []
      launcher({ log: (m) => { logged.push(m) }, runProbe: async (...a) => { probes.push({ file: a[0], args: a[1], input: a[2], env: a[3] }); return { rc: 1, timedOut: true } } }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(probes).toHaveLength(2)
      expect(JSON.parse(readFileSync(settingsArg(), 'utf8'))).toEqual({})
      expect(banner()).toEqual([WARNINGS.scripts(SCRIPT_TROUBLE.slow)])
      expect(logged).toEqual(['PowerShell scripts blocked (hook timed out twice, status line not tried)'])
    })

    test("PowerShell that can't be started", async () => {
      writeHooks()
      launcher({ runProbe: async () => ({ rc: 127, stderr: 'spawn powershell.exe ENOENT' }) }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(banner()).toEqual([WARNINGS.scripts(SCRIPT_TROUBLE.noPowerShell)])
    })

    test('a script file that is missing', async () => {
      writeHooks({ hookScript: join(bin, 'gone', 'pitwall-hook.ps1') })
      launcher({ runProbe: async () => ({ rc: -196608, stderr: "The argument '...' to the -File parameter does not exist." }) }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(banner()).toEqual([WARNINGS.scripts(SCRIPT_TROUBLE.missing)])
    })

    test('only the status line, timed out twice: its own banner says so', async () => {
      writeHooks()
      const run = probe()
      launcher({ runProbe: async (...a) => (a[1][FLAGS.length].endsWith('pitwall-statusline.ps1') ? { rc: 1, timedOut: true } : run(...a)) }).start()
      await until(() => spawned.length === 1, 'claude')
      expect(banner()).toEqual([WARNINGS.statusLine(SCRIPT_TROUBLE.slow)])
    })
  })

  describe('with the hooks off, a failed resume is told apart by whether Claude has a transcript (no SessionStart comes)', () => {
    const blockedResume = async (vars: Record<string, string> = {}): Promise<void> => {
      writeHooks()
      writeEnv({ ...baseVars(), ...vars })
      writeFileSync(join(sd, 'started'), '')
      launcher({ runProbe: probe({ hook: true, statusLine: true }) }).start()
      await until(() => spawned.length === 1, 'resume')
      expect(lastPty().args.slice(0, 2)).toEqual(['--resume', ID])
      lastPty().exit(1)
    }
    const transcript = (configDir: string) => {
      mkdirSync(join(configDir, 'projects', '-work-repo'), { recursive: true })
      writeFileSync(join(configDir, 'projects', '-work-repo', `${ID}.jsonl`), '{}\n')
    }

    test('no transcript: the conversation never started, so a new one does', async () => {
      mkdirSync(join(dir, '.claude', 'projects', '-work-repo'), { recursive: true }) // others' transcripts, not this one
      writeFileSync(join(dir, '.claude', 'projects', '-work-repo', 'other-id.jsonl'), '{}\n')
      await blockedResume()
      await until(() => spawned.length === 2, 'fresh launch')
      expect(lastPty().args.slice(0, 2)).toEqual(['--session-id', ID])
      expect(screen).toContain(MESSAGES.resumeFailed())
    })

    test("a transcript (in HOME's .claude): Claude's error stands, no new conversation over the same id", async () => {
      transcript(join(dir, '.claude'))
      await blockedResume()
      await until(() => screen.includes(MESSAGES.exited(1)), 'prompt')
      expect(spawned).toHaveLength(1)
      expect(screen).not.toContain(MESSAGES.resumeFailed())
    })

    test("the project's CLAUDE_CONFIG_DIR is where the transcript is looked for", async () => {
      transcript(join(dir, 'work-claude'))
      await blockedResume({ CLAUDE_CONFIG_DIR: join(dir, 'work-claude') })
      await until(() => screen.includes(MESSAGES.exited(1)), 'prompt')
      expect(spawned).toHaveLength(1)
    })
  })

  test('a hook that exits 0 but writes nothing counts as blocked', async () => {
    writeHooks({ statusLine: false })
    launcher({ runProbe: probe({ hook: 'silent' }) }).start()
    await until(() => spawned.length === 1, 'claude')
    expect(settingsArg()).toBe(join(sd, 'hooks-without-scripts.json'))
    expect(probes).toHaveLength(1) // no status line to try
  })

  test('only the status line blocked: the hooks stay, the status line goes, and that is what the banner says', async () => {
    writeHooks()
    launcher({ runProbe: probe({ statusLine: true }) }).start()
    await until(() => spawned.length === 1, 'claude')
    const settings = JSON.parse(readFileSync(settingsArg(), 'utf8'))
    expect(Object.keys(settings.hooks)).toEqual(['SessionStart', 'Stop'])
    expect(settings.statusLine).toBeUndefined()
    expect(eventList().filter((e) => e.e === 'pitwall:warning').map((e) => e.kind)).toEqual(['statusline'])
  })

  test('sh hooks (macOS) are not tried', async () => {
    writeFileSync(join(sd, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: "'/b/pitwall-hook' 'e' 's'" }] }] } }))
    launcher({ runProbe: probe({ hook: true }) }).start()
    await until(() => spawned.length === 1, 'claude')
    expect(probes).toEqual([])
    expect(settingsArg()).toBe(join(sd, 'hooks.json'))
  })
})

test('the words match the shell launcher (resources/bin/pitwall-launch), so both platforms say the same', () => {
  const script = readFileSync(resolve(__dirname, '../../resources/bin/pitwall-launch'), 'utf8')
  expect(script).toContain(`echo "${MESSAGES.setup('$PITWALL_SETUP_COMMAND')}"`)
  // (The script names the session's agent with $(agent_name): Claude or Codex.)
  expect(script).toContain(`echo "${MESSAGES.setupFailed('$rc' as unknown as number, '$(agent_name)')}"`)
  expect(script).toContain(`echo "${MESSAGES.resumeFailed()}"`)
  expect(script).toContain(`echo "${MESSAGES.exited('$rc' as unknown as number, '$(agent_name)')}"`)
  expect(script).toContain(`echo "${MESSAGES.noToken('$PITWALL_GH_ACCOUNT').replace(/`/g, '\\`')}"`)
})

describe('the host launcher running Codex (Windows, and macOS without tmux)', () => {
  const CID = '01a2866b-af94-74b3-8121-4f5ca421caf8'
  const codexVars = (): Record<string, string> => ({
    ...baseVars(), PITWALL_GH_ACCOUNT: '', PITWALL_AGENT: 'codex', PITWALL_CODEX_BIN: '/bin/codex', CODEX_HOME: join(dir, 'codex-home')
  })
  const rollout = (): void => {
    mkdirSync(join(dir, 'codex-home', 'sessions', '2026', '12', '18'), { recursive: true })
    writeFileSync(join(dir, 'codex-home', 'sessions', '2026', '12', '18', `rollout-2026-12-18T00-52-11-${CID}.jsonl`), '')
  }
  beforeEach(() => {
    writeEnv(codexVars())
    writeFileSync(join(sd, 'claude-id'), '\n')
    writeFileSync(join(sd, 'codex-hooks.toml'), '{SessionStart=[]}\n')
  })

  test('a new conversation: the hooks, no shared server, no update prompt; nothing else unless asked', async () => {
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    const p = lastPty()
    expect(p.file).toBe('/bin/codex')
    expect(p.args).toEqual(['--no-daemon', '-c', 'hooks={SessionStart=[]}', '-c', 'check_for_update_on_startup=false'])
    expect(eventList()[0]).toMatchObject({ e: 'pitwall:launch', mode: 'new', agent: 'codex' })
    p.exit(0)
    await until(() => screen.includes(MESSAGES.exited(0, 'Codex')), 'Codex exited')
    expect(screen).toContain('Codex exited (code 0). Press Enter to resume.')
  })

  test('the agent note and bypass are passed at every start', async () => {
    writeEnv({ ...codexVars(), PITWALL_BYPASS_PERMISSIONS: '1' })
    writeFileSync(join(sd, 'codex-note.toml'), '"Use pitwall new."\n')
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    expect(lastPty().args).toEqual([
      '--no-daemon', '-c', 'hooks={SessionStart=[]}', '-c', 'check_for_update_on_startup=false',
      '-c', 'developer_instructions="Use pitwall new."', '--dangerously-bypass-approvals-and-sandbox'
    ])
  })

  test('the recorded conversation is resumed when its rollout exists', async () => {
    rollout()
    writeFileSync(join(sd, 'claude-id'), `${CID}\n`)
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    const args = lastPty().args as string[]
    expect(args[0]).toBe('resume')
    expect(args.at(-1)).toBe(CID)
    expect(eventList()[0]).toMatchObject({ e: 'pitwall:launch', mode: 'resume', agent: 'codex' })
  })

  test('an id with no rollout: a new conversation, saying so', async () => {
    writeFileSync(join(sd, 'claude-id'), `${CID}\n`)
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    expect((lastPty().args as string[])[0]).toBe('--no-daemon')
    expect(screen).toContain(MESSAGES.resumeFailed())
  })

  test('just moved to an account that can\'t see the conversation: move-failed, and no Codex starts', async () => {
    writeFileSync(join(sd, 'claude-id'), `${CID}\n`)
    writeFileSync(join(sd, 'moved-from'), 'default\n')
    launcher().start()
    await until(() => screen.includes(MESSAGES.exited(1, 'Codex')), 'exit message')
    expect(spawned).toHaveLength(0)
    expect(eventList().map((e) => e.e)).toEqual(['pitwall:move-failed', 'pitwall:exited'])
  })

  test('a first prompt (the handoff of a switch): after "--", given once, said in the launch', async () => {
    writeFileSync(join(sd, 'initial-prompt.txt'), "- You're taking over. Read the handoff first.\n")
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    expect(lastPty().args).toEqual([
      '--no-daemon', '-c', 'hooks={SessionStart=[]}', '-c', 'check_for_update_on_startup=false', '--', "- You're taking over. Read the handoff first."
    ])
    expect(eventList().slice(0, 2)).toMatchObject([{ e: 'pitwall:launch', mode: 'new', agent: 'codex', prompt: true }, { e: 'pitwall:prompt-pending' }])
    expect(existsSync(join(sd, 'initial-prompt.txt'))).toBe(false)
    // Codex took it (SessionStart came with it): not given again.
    appendFileSync(events, JSON.stringify({ c: 's_1', t: 50, e: 'SessionStart', sid: CID, agent: 'codex' }) + '\n')
    lastPty().exit(0)
    await until(() => screen.includes(MESSAGES.exited(0, 'Codex')), 'Codex exited')
    expect(existsSync(join(sd, 'initial-prompt.sent'))).toBe(true)
    expect(existsSync(join(sd, 'initial-prompt.txt'))).toBe(false)
  })

  test('a first prompt Codex never took (it exited before its SessionStart) is kept for the next start', async () => {
    writeFileSync(join(sd, 'initial-prompt.txt'), 'the handoff')
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    lastPty().exit(1)
    await until(() => screen.includes(MESSAGES.exited(1, 'Codex')), 'Codex exited')
    expect(readFileSync(join(sd, 'initial-prompt.txt'), 'utf8')).toBe('the handoff')
  })

  test('back to its conversation with a prompt: `resume <flags> -- <id> <prompt>`', async () => {
    rollout()
    writeFileSync(join(sd, 'claude-id'), `${CID}\n`)
    writeFileSync(join(sd, 'initial-prompt.txt'), "You're back on this session's work.")
    launcher().start()
    await until(() => spawned.length === 1, 'codex started')
    expect(lastPty().args).toEqual([
      'resume', '--no-daemon', '-c', 'hooks={SessionStart=[]}', '-c', 'check_for_update_on_startup=false', '--', CID, "You're back on this session's work."
    ])
    expect(eventList()[0]).toMatchObject({ e: 'pitwall:launch', mode: 'resume', agent: 'codex', prompt: true })
  })

  describe('Windows: the hook is tried first, as Claude\'s is', () => {
    const PS = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    const winVars = () => ({
      ...codexVars(), PITWALL_CODEX_BIN: 'codex', PATH: 'C:\\stub',
      PITWALL_CODEX_HOOK: `"${PS}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Pitwall\\bin\\pitwall-hook.ps1" "${events}" s_1 codex`
    })
    const isFile = (p: string) => p.toLowerCase() === 'c:\\stub\\codex.cmd'
    const env = { Path: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }

    test('it runs: Codex gets the hooks; the hook was tried with its own PowerShell and script, "codex" left out', async () => {
      writeEnv(winVars())
      const probes: Array<{ file: string; args: string[] }> = []
      launcher({ platform: 'win32', env, isFile, runProbe: async (file, args, input) => {
        probes.push({ file, args })
        appendFileSync(args[6], `{"c":"probe","t":1,"e":"${JSON.parse(input).hook_event_name}"}\n`)
        return { rc: 0 }
      } }).start()
      await until(() => spawned.length === 1, 'codex')
      expect(probes).toHaveLength(1)
      expect(probes[0].file).toBe(PS)
      expect(probes[0].args.slice(0, 6)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Pitwall\\bin\\pitwall-hook.ps1'])
      expect(lastPty().args).toContain('hooks=')
      expect(eventList().some((e) => e.e === 'pitwall:warning')).toBe(false)
    })

    test("Codex's conversations are looked for in the user's profile folder (as Codex keeps them), whatever HOME says", async () => {
      const profile = join(dir, 'profile')
      mkdirSync(join(profile, '.codex', 'sessions', '2026', '12', '18'), { recursive: true })
      writeFileSync(join(profile, '.codex', 'sessions', '2026', '12', '18', `rollout-2026-12-18T00-52-11-${CID}.jsonl`), '')
      const vars: Record<string, string> = { ...winVars() }
      delete vars.CODEX_HOME
      writeEnv({ ...vars, PITWALL_CODEX_HOOK: '' })
      writeFileSync(join(sd, 'claude-id'), `${CID}\n`)
      launcher({ platform: 'win32', env: { ...env, HOME: join(dir, 'elsewhere'), USERPROFILE: profile }, isFile }).start()
      await until(() => spawned.length === 1, 'codex')
      // (Through cmd.exe: the first argument after codex.cmd, escaped.)
      expect(String(lastPty().args)).toMatch(/codex\.cmd \S*resume\S* /)
      expect(String(lastPty().args)).toContain(CID)
      expect(screen).not.toContain(MESSAGES.resumeFailed())
    })

    test("it doesn't (an execution policy): Codex starts without Pitwall's hooks, and says so", async () => {
      const script = join(dir, 'pitwall-hook.ps1')
      writeFileSync(script, '')
      writeEnv({ ...winVars(), PITWALL_CODEX_HOOK: `"${PS}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}" "${events}" s_1 codex` })
      launcher({ platform: 'win32', env, isFile, runProbe: async () => ({ rc: 1, stderr: 'about_Execution_Policies' }) }).start()
      await until(() => spawned.length === 1, 'codex')
      expect(lastPty().args).not.toContain('hooks=')
      expect(lastPty().args).toContain('check_for_update_on_startup=false')
      expect(screen).toContain(WARNINGS.scripts(SCRIPT_TROUBLE.policy))
      expect(eventList().find((e) => e.e === 'pitwall:warning')).toMatchObject({ kind: 'scripts', msg: WARNINGS.scripts(SCRIPT_TROUBLE.policy) })
    })
  })

  test('PITWALL_AGENT inherited from the host never makes a Claude session run Codex', async () => {
    writeEnv(baseVars())
    writeFileSync(join(sd, 'claude-id'), `${ID}\n`)
    launcher({ env: { PATH: '/usr/bin', HOME: dir, PITWALL_AGENT: 'codex' } }).start()
    await until(() => spawned.length === 1, 'claude started')
    expect(lastPty().file).toBe('/bin/claude')
  })
})

describe('Claude after a switch of agent (a handoff)', () => {
  test('a new conversation: the prompt last after "--" (no --add-dir for the handoff: Claude would ask to trust it)', async () => {
    mkdirSync(join(sd, 'handoff'))
    writeFileSync(join(sd, 'initial-prompt.txt'), "You're taking over from Codex.")
    launcher().start()
    await until(() => spawned.length === 1, 'claude started')
    expect(lastPty().args).toEqual([
      '--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, '--', "You're taking over from Codex."
    ])
    expect(eventList().slice(0, 2)).toMatchObject([{ e: 'pitwall:launch', mode: 'new', prompt: true }, { e: 'pitwall:prompt-pending' }])
  })

  test('back to its conversation: --resume with the prompt', async () => {
    writeFileSync(join(sd, 'started'), '')
    writeFileSync(join(sd, 'initial-prompt.txt'), "You're back on this session's work.")
    launcher().start()
    await until(() => spawned.length === 1, 'claude started')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json'), '--', "You're back on this session's work."])
    expect(eventList()[0]).toMatchObject({ e: 'pitwall:launch', mode: 'resume', prompt: true })
  })

  test('no prompt waiting: nothing extra (as before switching existed)', async () => {
    writeFileSync(join(sd, 'started'), '')
    launcher().start()
    await until(() => spawned.length === 1, 'claude started')
    expect(lastPty().args).toEqual(['--resume', ID, '--settings', join(sd, 'hooks.json')])
    expect(eventList()[0].prompt).toBeUndefined()
  })
})
