/**
 * The `pitwall` command as a session runs it: the wrapper found on PATH, the client run by it with "the app's Node"
 * (here Node itself, which runs src/cli/index.ts as it is), the real server on this OS's transport (a unix socket; on
 * Windows a named pipe). Each shell a session can have gets its turn: sh on macOS; on Windows cmd.exe and PowerShell
 * (pitwall.cmd) and Git Bash (the sh script).
 */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { cliSocketPath, cliToken } from '../../src/main/cli/auth'
import { CliServer, type CliManager } from '../../src/main/cli/server'
import { exec, isFile, type ExecResult } from '../../src/main/exec'
import { resolvePaths, type AppPaths } from '../../src/main/paths'
import { findGitBash, windowsPowerShell } from '../../src/main/platform'
import { installResources } from '../../src/main/resources'
import type { AppSnapshot, NewSessionInput, SessionView, StartResult } from '../../src/shared/types'
import { WINDOWS } from '../helpers/processes'

const KEY = Buffer.alloc(32, 9)
const GIT_BASH = WINDOWS ? findGitBash(process.env, isFile) : null

const view = (id: string, o: Partial<SessionView> = {}): SessionView => ({
  id, subProjectId: 'sp_1', title: `Title ${id}`, slug: id, claudeSessionId: `c-${id}`, cwd: '/w', branchCreatedByPitwall: true,
  createdAt: 0, lastViewedAt: 0, status: 'read', branch: `br-${id}`, worktreePath: `/wt/${id}`, ...o
} as SessionView)

let dir: string
let paths: AppPaths
let server: CliServer
let started: NewSessionInput[]
let sent: Array<{ id: string; text: string }>
let sessions: SessionView[]

const manager: CliManager = {
  snapshot: () => ({ sessions, archived: [], projects: [], subProjects: [], settings: {} }) as unknown as AppSnapshot,
  onSnapshot: () => () => {},
  start: async (input: NewSessionInput): Promise<StartResult> => {
    started.push(input)
    sessions.push(view('s_new', { title: input.title }))
    return { ok: true, sessionId: 's_new' }
  },
  sendText: async (id, text) => { sent.push({ id, text }) },
  lastReply: async () => undefined
}

/** The environment of a session's shell: the wrapper's folder first on PATH, and the command's variables. */
function sessionEnv(inSession = true): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    // Not vitest's own (the client doesn't run under it), nor those of a Pitwall session these tests may run in.
    if (v === undefined || /^(VITEST|PITWALL_|ELECTRON_RUN_AS_NODE$)/i.test(k) || k.toUpperCase() === 'PATH') continue
    env[k] = v
  }
  env.PATH = `${paths.cliBinDir}${delimiter}${process.env.PATH ?? process.env.Path ?? ''}`
  if (!inSession) return env
  return {
    ...env,
    PITWALL_SESSION_ID: 'me',
    PITWALL_CLI_SOCKET: cliSocketPath(paths.dataDir),
    PITWALL_CLI_TOKEN: cliToken(KEY, 'me'),
    PITWALL_NODE: process.execPath,
    PITWALL_CLI_JS: resolve('src/cli/index.ts'),
    PITWALL_CLI_DIR: paths.cliBinDir
  }
}

/** One shell a session can have: how it runs a command line typed as its user would. */
interface Shell { name: string; run(line: string, env: Record<string, string>): Promise<ExecResult>; quote(s: string): string }

const sh: Shell = {
  name: 'sh',
  run: (line, env) => exec('/bin/sh', ['-c', line], { env, cwd: dir }),
  quote: (s) => `'${s.replace(/'/g, `'\\''`)}'`
}
const cmd: Shell = {
  name: 'cmd.exe (pitwall.cmd)',
  // As a line of a batch file, which cmd.exe reads as it reads a typed one.
  run: async (line, env) => {
    const file = join(dir, 'typed.cmd')
    await writeFile(file, `@echo off\r\ncall ${line}\r\nexit /b %ERRORLEVEL%\r\n`)
    return exec(file, [], { env, cwd: dir })
  },
  quote: (s) => `"${s}"`
}
const powershell: Shell = {
  name: 'PowerShell (pitwall.cmd)',
  run: (line, env) => exec(windowsPowerShell(process.env), ['-NoProfile', '-NonInteractive', '-Command', `${line}; exit $LASTEXITCODE`], { env, cwd: dir }),
  quote: (s) => `'${s.replace(/'/g, "''")}'`
}
const gitBash: Shell = {
  name: 'Git Bash (the sh script)',
  run: (line, env) => exec(GIT_BASH!, ['-c', line], { env, cwd: dir }),
  quote: sh.quote
}
const SHELLS: Shell[] = WINDOWS ? [cmd, powershell, ...(GIT_BASH ? [gitBash] : [])] : [sh]

beforeEach(async () => {
  // A space in the path, as in "Application Support" and many Windows profiles. (Windows: the long names.)
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pitwall cli-')))
  paths = resolvePaths({ PITWALL_DATA_DIR: join(dir, 'data dir'), PITWALL_WORKTREES_DIR: join(dir, 'wt'), PITWALL_SSH_DIR: join(dir, 'ssh') }, dir)
  await installResources(paths)
  started = []
  sent = []
  sessions = [view('me'), view('kid', { createdBy: 'me', lastMessage: 'done it' }), view('needy', { status: 'needs_you', lastMessage: 'May I?' })]
  server = new CliServer({ key: KEY, socketPath: cliSocketPath(paths.dataDir), manager })
  await server.start()
})
afterEach(async () => {
  await server.stop()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

test.runIf(WINDOWS && process.env.GITHUB_ACTIONS)('CI has Git Bash, so its tests below run', () => {
  expect(GIT_BASH).not.toBeNull()
})

describe.each(SHELLS)('the pitwall command in $name', (shell) => {
  const q = shell.quote

  test('list: found on PATH, reaches Pitwall, prints the sessions of this folder', async () => {
    const r = await shell.run('pitwall list', sessionEnv())
    expect(r.stderr).not.toMatch(/pitwall:/)
    expect(r.code).toBe(0)
    expect(r.stdout.split(/\r?\n/).filter(Boolean)).toEqual([
      'me  Title me  read  br-me', 'kid  Title kid  read  br-kid', 'needy  Title needy  needs_you  br-needy'
    ])
  })

  test('new: a title and a prompt of several words arrive whole', async () => {
    const r = await shell.run(`pitwall new ${q('Fix the login page')} --prompt ${q('Find out why it is slow')}`, sessionEnv())
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('Started "Fix the login page" (s_new)')
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({ title: 'Fix the login page', initialPrompt: 'Find out why it is slow', createdBy: 'me', subProjectId: 'sp_1' })
  })

  test('new --prompt-file: a prompt with line breaks, quotes and the characters cmd.exe reads arrives byte for byte', async () => {
    const prompt = 'Line one: "quoted" & more | less < > ^ 50% !x!\nLine two: `tick` $HOME %PATH%\n\tZoë Łukasz\n'
    await writeFile(join(dir, 'my prompt.txt'), prompt)
    const r = await shell.run(`pitwall new Helper --prompt-file ${q('my prompt.txt')}`, sessionEnv())
    expect(r.stderr).not.toMatch(/pitwall:/)
    expect(r.code).toBe(0)
    expect(started[0]?.initialPrompt).toBe(prompt)
  })

  test("the client's exit code is the command's: wait is 3 for a session that needs the user, and prints its reply", async () => {
    const r = await shell.run('pitwall wait needy --timeout 5', sessionEnv())
    expect(r.code).toBe(3)
    expect(r.stdout.trim()).toBe('May I?')
    expect(r.stderr).toContain('pitwall: The session is waiting for the user.')
    const bad = await shell.run('pitwall status nobody', sessionEnv())
    expect(bad.code).toBe(1)
    expect(bad.stderr).toContain("pitwall: nobody isn't in this project.")
  })

  test('send: the words after the id are the text', async () => {
    const r = await shell.run('pitwall send kid keep going', sessionEnv())
    expect(r.code).toBe(0)
    expect(r.stdout.trim()).toBe('Sent.')
    expect(sent).toEqual([{ id: 'kid', text: 'keep going' }])
  })

  test('outside a session: exit 2 and a word about it, and Pitwall is never asked', async () => {
    const r = await shell.run('pitwall list', sessionEnv(false))
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('pitwall: run this inside a Pitwall session.')
    expect(r.stdout).toBe('')
  })

  test('Pitwall not running: an error that says so, exit 1', async () => {
    await server.stop()
    const r = await shell.run('pitwall list', sessionEnv())
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("pitwall: Couldn't reach Pitwall")
  })
})

describe.runIf(WINDOWS && GIT_BASH)('Git Bash on Windows', () => {
  test('a prompt or message that begins with a slash is not rewritten into a path', async () => {
    const env = sessionEnv()
    expect((await gitBash.run("pitwall send kid '/review the changes'", env)).code).toBe(0)
    expect((await gitBash.run('pitwall send kid /clear', env)).code).toBe(0)
    expect((await gitBash.run("pitwall new Reviewer --prompt '/review'", env)).code).toBe(0)
    expect(sent).toEqual([{ id: 'kid', text: '/review the changes' }, { id: 'kid', text: '/clear' }])
    expect(started[0]?.initialPrompt).toBe('/review')
  })

  test('--prompt-file takes a path as bash writes it (/c/Users/…, /tmp/…)', async () => {
    const env = sessionEnv()
    await writeFile(join(dir, 'p.txt'), 'from a drive path\n')
    const posix = '/' + dir[0].toLowerCase() + dir.slice(2).replace(/\\/g, '/') + '/p.txt'
    const a = await gitBash.run(`pitwall new One --prompt-file '${posix}'`, env)
    expect(a.stderr).not.toMatch(/pitwall:/)
    expect(a.code).toBe(0)
    expect(started[0]?.initialPrompt).toBe('from a drive path\n')
    const b = await gitBash.run("printf 'from tmp\\n' > /tmp/pitwall-cli-test-$$.txt && pitwall new Two --prompt-file /tmp/pitwall-cli-test-$$.txt; rc=$?; rm -f /tmp/pitwall-cli-test-$$.txt; exit $rc", env)
    expect(b.stderr).not.toMatch(/pitwall:/)
    expect(b.code).toBe(0)
    expect(started[1]?.initialPrompt).toBe('from tmp\n')
  })
})

describe.runIf(WINDOWS)('PowerShell and cmd on Windows', () => {
  test('PowerShell runs pitwall.cmd, never the sh script beside it', async () => {
    const r = await powershell.run('(Get-Command pitwall).Source', sessionEnv())
    expect(r.stdout.trim().toLowerCase()).toBe(join(paths.cliBinDir, 'pitwall.cmd').toLowerCase())
  })

  test('a quoted prompt with spaces and an ampersand arrives whole from PowerShell', async () => {
    const r = await powershell.run("pitwall new Helper --prompt 'build & test it'", sessionEnv())
    expect(r.code).toBe(0)
    expect(started[0]?.initialPrompt).toBe('build & test it')
  })
})
