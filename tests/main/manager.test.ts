import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { exec } from '../../src/main/exec'
import { GitClient } from '../../src/main/git'
import { claudeProjectDirName } from '../../src/main/conversations'
import { appendEvent } from '../../src/main/hooks/events'
import { eventsFile, sessionDir } from '../../src/main/paths'
import { SessionManager } from '../../src/main/sessions/manager'
import { PortAllocator } from '../../src/main/ports'
import { KeyedMutex } from '../../src/main/sessions/mutex'
import { Store } from '../../src/main/store'
import { claudeTmuxName, serverTmuxName, shellTmuxName } from '../../src/main/tmux'
import type { Notifier } from '../../src/main/notifier'
import type { HookEvent, Project, Session, SubProject } from '../../src/shared/types'
import { makeTestEnv } from '../helpers/env'
import { WINDOWS } from '../helpers/processes'
import { waitFor } from '../helpers/wait'

/** A program that just runs (Windows has no `sleep` to start directly). */
const INERT = WINDOWS ? [process.execPath, '-e', 'setInterval(() => {}, 1e5)'] : ['sleep', '600']

let t: Awaited<ReturnType<typeof makeTestEnv>>
let store: Store
let managers: SessionManager[]
let notes: { sessionId: string; title: string; body: string }[]
let badges: number[]
let notifier: Notifier

const project: Project = {
  id: 'p_1', name: 'Proj', createdAt: 0, extraEnv: [],
  identity: { sshKeyPath: '', ghAccount: 'dev-work', gitName: 'Jane', gitEmail: 'm@x.io' }
}

beforeEach(async () => {
  t = await makeTestEnv()
  managers = []
  notes = []
  badges = []
  notifier = { notify: (n) => notes.push(n), setBadge: (c) => badges.push(c) }
  await mkdir(t.paths.sshDir, { recursive: true })
  project.identity.sshKeyPath = join(t.paths.sshDir, 'id_test')
  await writeFile(project.identity.sshKeyPath, 'fake')
  store = await Store.open(t.paths.stateFile)
  const folder = join(t.tmp, 'folder')
  await mkdir(folder)
  const sp: SubProject = { id: 'sp_1', projectId: 'p_1', name: 'Folder', kind: 'folder', path: folder, createdAt: 0 }
  await store.update((d) => {
    d.projects.push(structuredClone(project))
    d.subProjects.push(sp)
  })
})
afterEach(async () => {
  for (const m of managers) m.dispose()
  await t.cleanup()
})

function mkManager(firstEventTimeoutMs = 8000): SessionManager {
  const m = new SessionManager({
    store, paths: t.paths, git: new GitClient(exec, t.env), backend: t.backend, exec, env: t.env, home: t.tmp,
    mutex: new KeyedMutex(), firstEventTimeoutMs, notifier
  })
  managers.push(m)
  return m
}

async function addSession(id: string, o: Partial<Session> = {}, events: Partial<HookEvent>[] = []): Promise<Session> {
  const s: Session = {
    id, subProjectId: 'sp_1', title: `Title ${id}`, slug: id, claudeSessionId: `claude-${id}`, cwd: join(t.tmp, 'folder'),
    branchCreatedByPitwall: false, createdAt: 0, lastViewedAt: 1000, ...o
  }
  await store.update((d) => {
    d.sessions.push(s)
  })
  // An inert tmux session so reconcile leaves it alone (a relaunched stub would race the events these tests append).
  // (Windows can't start a program in a folder that doesn't exist; tmux starts it anyway.)
  const cwd = WINDOWS && !existsSync(s.cwd) ? t.tmp : s.cwd
  if (o.archivedAt === undefined) await t.backend.newSession({ name: claudeTmuxName(id), cwd, argv: INERT })
  for (const e of events) await ev(id, e)
  return s
}
const ev = (id: string, e: Partial<HookEvent>) =>
  appendEvent(eventsFile(t.paths, id), { c: id, t: Date.now(), e: 'Notification', ...e })
const status = (m: SessionManager, id: string) => m.snapshot().sessions.find((s) => s.id === id)?.status
const waitStatus = (m: SessionManager, id: string, want: string) =>
  waitFor(async () => status(m, id) === want, 8000, `status ${want} (now ${status(m, id)})`)
async function ready(firstEventTimeoutMs?: number): Promise<SessionManager> {
  const m = mkManager(firstEventTimeoutMs)
  await m.init()
  return m
}

describe('SessionManager', () => {
  test('restartClaude ends the running Claude and starts it again from freshly written files', async () => {
    const acct = { id: 'a1', dir: join(t.tmp, 'claude-accounts', 'a1'), addedAt: 1 }
    await store.update((d) => { d.settings.claudeAccounts = [acct] })
    await addSession('a')
    const m = await ready()
    const envSh = join(sessionDir(t.paths, 'a'), 'env.sh')
    expect(await readFile(envSh, 'utf8')).not.toContain('CLAUDE_CONFIG_DIR')
    await store.update((d) => { d.sessions.find((x) => x.id === 'a')!.account = 'a1' })
    await m.restartClaude('a')
    expect(await readFile(envSh, 'utf8')).toContain(`export CLAUDE_CONFIG_DIR='${acct.dir}'`)
    expect(await t.backend.hasSession(claudeTmuxName('a'))).toBe(true)
    // What runs now is the launcher, not the program that ran before.
    await waitFor(async () => existsSync(join(sessionDir(t.paths, 'a'), 'started')), 8000, 'the launcher started Claude')
    await expect(m.restartClaude('ghost')).rejects.toThrow('Session not found.')
  })

  test("a failed move's message and a waiting move show on the session, and outlive its next event; a pending move passes through", async () => {
    await addSession('a', { moveTo: 'a1' })
    const m = await ready()
    m.updateSessionExtras('a', { moveWaiting: true, moveError: "Couldn't continue this conversation on b@x.com." })
    const want = { moveError: "Couldn't continue this conversation on b@x.com.", moveWaiting: true, moveTo: 'a1' }
    expect(m.snapshot().sessions[0]).toMatchObject(want)
    await ev('a', { e: 'SessionStart' })
    await waitStatus(m, 'a', 'read')
    expect(m.snapshot().sessions[0]).toMatchObject(want)
  })

  test("a session shows the account it runs on: its own, its project's pinned one, or the default when its own is gone", async () => {
    const acct = { id: 'a1', dir: join(t.tmp, 'claude-accounts', 'a1'), addedAt: 1 }
    await store.update((d) => {
      d.settings.claudeAccounts = [acct]
      d.projects.push({ ...structuredClone(project), id: 'p_pin', extraEnv: [{ key: 'CLAUDE_CONFIG_DIR', value: join(t.tmp, 'pinned') }] })
      d.subProjects.push({ id: 'sp_pin', projectId: 'p_pin', name: 'Pinned', kind: 'folder', path: join(t.tmp, 'folder'), createdAt: 0 })
    })
    await addSession('own', { account: 'a1' })
    await addSession('plain')
    await addSession('pin', { subProjectId: 'sp_pin', account: 'a1' })
    await addSession('gone', { account: 'nope' })
    const m = await ready()
    const view = (id: string) => m.snapshot().sessions.find((s) => s.id === id)!
    expect(view('own')).toMatchObject({ accountId: 'a1', account: acct.dir })
    expect(view('own').accountPinned).toBeUndefined()
    expect(view('plain')).toMatchObject({ accountId: 'default', account: join(t.tmp, '.claude') })
    expect(view('pin')).toMatchObject({ accountPinned: true, account: join(t.tmp, 'pinned') })
    expect(view('pin').accountId).toBeUndefined()
    expect(view('gone')).toMatchObject({ accountId: 'default', account: join(t.tmp, '.claude') })
    expect(view('gone').startWarning).toBe("This session's Claude account was removed. It runs on the default account.")
    expect(view('plain').startWarning).toBeUndefined()
  })

  test('init gives a live session without a port block one, and leaves another its own', async () => {
    await addSession('a')
    await addSession('b', { portBase: 40000 })
    const m = new SessionManager({
      store, paths: t.paths, git: new GitClient(exec, t.env), backend: t.backend, exec, env: t.env, home: t.tmp,
      mutex: new KeyedMutex(), firstEventTimeoutMs: 8000, notifier,
      ports: new PortAllocator({ isFree: async () => true })
    })
    managers.push(m)
    await m.init()
    const a = store.state.sessions.find((x) => x.id === 'a')!
    expect(a.portBase).toBe(40010) // 40000 is b's
    expect(store.state.sessions.find((x) => x.id === 'b')!.portBase).toBe(40000)
    expect(await readFile(join(sessionDir(t.paths, 'a'), 'env.sh'), 'utf8')).toContain("export PITWALL_PORT='40010'")
    expect(await readFile(join(sessionDir(t.paths, 'b'), 'env.sh'), 'utf8')).toContain("export PITWALL_PORT='40000'")
  })

  test('after a reboot (no tmux session), a session given its port block at init is relaunched with that port', async () => {
    await addSession('a')
    await t.backend.killSession(claudeTmuxName('a'))
    const m = new SessionManager({
      store, paths: t.paths, git: new GitClient(exec, t.env), backend: t.backend, exec, env: t.env, home: t.tmp,
      mutex: new KeyedMutex(), firstEventTimeoutMs: 8000, notifier,
      ports: new PortAllocator({ isFree: async () => true })
    })
    managers.push(m)
    await m.init()
    expect(await t.backend.hasSession(claudeTmuxName('a'))).toBe(true)
    expect(store.state.sessions[0].portBase).toBe(40000)
    // The relaunch wrote env.sh again: from the session as it is now, port and all.
    expect(await readFile(join(sessionDir(t.paths, 'a'), 'env.sh'), 'utf8')).toContain("export PITWALL_PORT='40000'")
  })

  test('replay derives status without notifying', async () => {
    await addSession('a', {}, [{ e: 'UserPromptSubmit', t: 2000 }, { e: 'Stop', t: 3000, msg: 'done' }])
    const m = await ready()
    expect(status(m, 'a')).toBe('unread')
    expect(notes).toEqual([])
    expect(badges.at(-1)).toBe(1)
  })

  test('live permission request notifies once', async () => {
    const s = await addSession('a')
    const m = await ready()
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await waitStatus(m, 'a', 'needs_you')
    await ev('a', { e: 'Notification', nt: 'permission_prompt' })
    await waitFor(async () => m.snapshot().sessions[0].lastError === undefined && badges.at(-1) === 1)
    await new Promise((r) => setTimeout(r, 300))
    expect(notes).toEqual([{ sessionId: 'a', title: `${s.title} · Proj`, body: 'Needs your permission' }])
    expect(badges.at(-1)).toBe(1)
  })

  test('needing you asks for attention (the Windows taskbar flash); finishing a reply does not', async () => {
    await addSession('a')
    let attention = 0
    notifier = { ...notifier, attention: () => { attention++ } }
    const m = await ready()
    await ev('a', { e: 'UserPromptSubmit' })
    await waitStatus(m, 'a', 'working')
    await new Promise((r) => setTimeout(r, 5))
    await ev('a', { e: 'Stop', msg: 'done' })
    await waitFor(async () => notes.length === 1)
    expect(attention).toBe(0)
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await waitFor(async () => notes.length === 2)
    expect(attention).toBe(1)
  })

  test('question and other bodies', async () => {
    await addSession('a')
    await addSession('b')
    const m = await ready()
    await ev('a', { e: 'PermissionRequest', tool: 'AskUserQuestion' })
    await ev('b', { e: 'Notification', nt: 'elicitation_dialog' })
    await waitFor(async () => notes.length === 2)
    expect(notes.find((n) => n.sessionId === 'a')?.body).toBe('Has a question for you')
    expect(notes.find((n) => n.sessionId === 'b')?.body).toBe('Needs you')
    expect(m).toBeTruthy()
  })

  test('finish notifies with truncated last message', async () => {
    await addSession('a')
    const m = await ready()
    await ev('a', { e: 'UserPromptSubmit' })
    await waitStatus(m, 'a', 'working')
    await new Promise((r) => setTimeout(r, 5))
    await ev('a', { e: 'Stop', msg: 'x'.repeat(300) })
    await waitStatus(m, 'a', 'unread')
    expect(notes).toHaveLength(1)
    expect(notes[0].body).toBe('x'.repeat(120))
    await waitFor(async () => store.state.sessions[0].lastMessage === 'x'.repeat(300), 8000, 'lastMessage persisted')
  })

  test('viewing + focused: finish is read, no notification', async () => {
    await addSession('a')
    const m = await ready()
    m.setViewing(['a'], true)
    await ev('a', { e: 'UserPromptSubmit' })
    await waitStatus(m, 'a', 'working')
    await ev('a', { e: 'Stop', msg: 'ok' })
    await waitFor(async () => store.state.sessions[0].lastMessage === 'ok', 8000, 'Stop processed')
    expect(status(m, 'a')).toBe('read')
    expect(notes).toEqual([])
  })

  test('viewing but window unfocused: finish is unread and notifies', async () => {
    await addSession('a')
    const m = await ready()
    m.setViewing(['a'], false)
    await ev('a', { e: 'UserPromptSubmit' })
    await waitStatus(m, 'a', 'working')
    await ev('a', { e: 'Stop', msg: 'ok' })
    await waitStatus(m, 'a', 'unread')
    expect(notes).toHaveLength(1)
    expect(notes[0].body).toBe('ok')
  })

  test('multiple visible sessions + focused: both finish read, no notifications', async () => {
    await addSession('a')
    await addSession('b')
    const m = await ready()
    m.setViewing(['a', 'b'], true)
    for (const id of ['a', 'b']) {
      await ev(id, { e: 'UserPromptSubmit' })
      await waitStatus(m, id, 'working')
      await ev(id, { e: 'Stop', msg: 'ok' })
    }
    await waitFor(async () => store.state.sessions.every((x) => x.lastMessage === 'ok'), 8000, 'Stops processed')
    expect(status(m, 'a')).toBe('read')
    expect(status(m, 'b')).toBe('read')
    expect(notes).toEqual([])
  })

  test('multiple visible sessions but unfocused: both unread, two notifications', async () => {
    await addSession('a')
    await addSession('b')
    const m = await ready()
    m.setViewing(['a', 'b'], false)
    for (const id of ['a', 'b']) {
      await ev(id, { e: 'UserPromptSubmit' })
      await waitStatus(m, id, 'working')
      await ev(id, { e: 'Stop', msg: 'ok' })
      await waitStatus(m, id, 'unread')
    }
    expect(notes).toHaveLength(2)
  })

  test('nothing visible: finish is unread and notifies', async () => {
    await addSession('a')
    const m = await ready()
    m.setViewing([], true)
    await ev('a', { e: 'UserPromptSubmit' })
    await waitStatus(m, 'a', 'working')
    await ev('a', { e: 'Stop', msg: 'ok' })
    await waitStatus(m, 'a', 'unread')
    expect(notes).toHaveLength(1)
  })

  test('Esc while working stops showing Working', async () => {
    await addSession('a')
    const m = await ready()
    await ev('a', { e: 'UserPromptSubmit' })
    await waitStatus(m, 'a', 'working')
    m.userInput('a', 'claude', '\x1b')
    await waitFor(async () => status(m, 'a') !== 'working')
    expect(await readFile(eventsFile(t.paths, 'a'), 'utf8')).toContain('pitwall:user-esc')
  })

  test('answering a prompt shows Working, once per episode; shell input ignored', async () => {
    await addSession('a')
    const m = await ready()
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await waitStatus(m, 'a', 'needs_you')
    m.userInput('a', 'shell', '1')
    m.userInput('a', 'claude', '1')
    m.userInput('a', 'claude', '2')
    await waitStatus(m, 'a', 'working')
    const text = await readFile(eventsFile(t.paths, 'a'), 'utf8')
    expect(text.match(/pitwall:user-input/g)).toHaveLength(1)
  })

  test('terminal-generated input does not count as answering', async () => {
    await addSession('a')
    const m = await ready()
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await waitStatus(m, 'a', 'needs_you')
    m.userInput('a', 'claude', '\x1b[I')
    await new Promise((r) => setTimeout(r, 500))
    expect(status(m, 'a')).toBe('needs_you')
    expect(await readFile(eventsFile(t.paths, 'a'), 'utf8')).not.toContain('pitwall:user-input')
  })

  test('/clear updates claude session id and claude-id file', async () => {
    const m = await ready()
    const res = await m.start(
      { requestId: 'r', subProjectId: 'sp_1', title: 'Clearing', branchMode: 'new', branch: '' },
      () => {}
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const s = store.state.sessions[0]
    await t.backend.sendKeys(claudeTmuxName(s.id), ['clear', 'Enter'])
    const want = `${s.claudeSessionId}-cleared`
    await waitFor(async () => store.state.sessions[0].claudeSessionId === want, 8000, 'sid update')
    await waitFor(async () => (await readFile(join(sessionDir(t.paths, s.id), 'claude-id'), 'utf8')).trim() === want)
    // The earlier conversation stays searchable.
    expect(store.state.sessions[0].pastClaudeIds).toEqual([s.claudeSessionId])
  })

  test('earlier conversation ids: oldest first, no duplicates, never the current one', async () => {
    await addSession('a', { pastClaudeIds: ['c-0'] }, [
      { e: 'SessionStart', sid: 'c-1' }, { e: 'SessionStart', sid: 'c-2' }, { e: 'SessionStart', sid: 'c-1' }
    ])
    await ready()
    await waitFor(async () => store.state.sessions[0].claudeSessionId === 'c-1', 8000, 'sid')
    expect(store.state.sessions[0].pastClaudeIds).toEqual(['c-0', 'claude-a', 'c-2'])
  })

  test("a session that switched agent: only its own agent's conversation ids count (the other's late events never do)", async () => {
    // Claude, then Codex (after a switch, saved in agentIds), whose events say they're Codex's; then Claude's goodbye.
    await addSession('a', { agent: 'codex', claudeSessionId: '', agentIds: { claude: 'claude-1' }, pastClaudeIds: ['claude-1'] }, [
      { e: 'SessionStart', sid: 'claude-1' }, { e: 'pitwall:launch', mode: 'new', agent: 'codex', prompt: true },
      { e: 'SessionStart', sid: 'codex-1', agent: 'codex' }, { e: 'SessionEnd', sid: 'claude-1', reason: 'other' }
    ])
    const m = await ready()
    await waitFor(async () => store.state.sessions[0].claudeSessionId === 'codex-1', 8000, 'codex sid')
    // Live too: a late Claude event doesn't take the session back.
    await ev('a', { e: 'Stop', sid: 'claude-1', msg: 'late claude' })
    await ev('a', { e: 'Stop', sid: 'codex-1', msg: 'codex reply', agent: 'codex' })
    await waitFor(async () => store.state.sessions[0].lastMessage === 'codex reply', 8000, 'codex reply')
    expect(store.state.sessions[0].claudeSessionId).toBe('codex-1')
    expect(store.state.sessions[0].pastClaudeIds).toEqual(['claude-1']) // Codex's ids are never "Claude's earlier ones"
    expect(m.snapshot().sessions[0].status).toBe('unread')
    expect((await readFile(join(sessionDir(t.paths, 'a'), 'claude-id'), 'utf8')).trim()).toBe('codex-1')
  })

  test('start tracks the session live and clears the warning after the first event', async () => {
    const m = await ready()
    const res = await m.start(
      { requestId: 'r', subProjectId: 'sp_1', title: 'Live', branchMode: 'new', branch: '' }, () => {}
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    await t.backend.sendKeys(claudeTmuxName(res.sessionId), ['hello', 'Enter'])
    await waitFor(async () => store.state.sessions[0].lastMessage === 'echo: hello', 8000, 'live message')
    expect(m.snapshot().sessions[0].startWarning).toBeUndefined()
  })

  test("the launcher's warnings show as banners until Claude's next launch; blocked scripts aren't a trust prompt", async () => {
    t.env.STUB_CLAUDE_SILENT = '1'
    // Long enough for the warning to be read first, even on a busy machine.
    const m = await ready(5000)
    const t0 = Date.now()
    const res = await m.start({ requestId: 'r', subProjectId: 'sp_1', title: 'Blocked', branchMode: 'new', branch: '' }, () => {})
    if (!res.ok) throw new Error(res.error)
    const id = res.sessionId
    // After the launcher's own pitwall:launch (which clears banners), as the host's launcher logs them.
    await waitFor(async () => (await readFile(eventsFile(t.paths, id), 'utf8').catch(() => '')).includes('pitwall:launch'), 8000, 'launch')
    await ev(id, { e: 'pitwall:warning', kind: 'scripts', msg: 'Windows blocked the scripts' })
    await ev(id, { e: 'pitwall:warning', kind: 'gh', msg: 'Signed out' })
    await waitFor(async () => m.snapshot().sessions[0].launchWarnings?.length === 2, 8000, 'banners')
    expect(m.snapshot().sessions[0].launchWarnings).toEqual(['Windows blocked the scripts', 'Signed out'])
    await new Promise((r) => setTimeout(r, Math.max(0, t0 + 5800 - Date.now()))) // past the first-event timeout
    expect(m.snapshot().sessions[0].startWarning).toBeUndefined()
    await ev(id, { e: 'pitwall:launch', mode: 'resume' })
    await waitFor(async () => m.snapshot().sessions[0].launchWarnings === undefined, 8000, 'banners cleared')
  })

  test('silent claude: start returns at once; the trust-prompt warning shows after the timeout and clears on the first event', async () => {
    t.env.STUB_CLAUDE_SILENT = '1'
    const m = await ready(500)
    const t0 = Date.now()
    const res = await m.start(
      { requestId: 'r', subProjectId: 'sp_1', title: 'Quiet', branchMode: 'new', branch: '' }, () => {}
    )
    expect(Date.now() - t0).toBeLessThan(5000)
    if (!res.ok) throw new Error(res.error)
    expect(res).toEqual({ ok: true, sessionId: res.sessionId })
    expect(m.snapshot().sessions[0].startWarning).toBeUndefined()
    const warning = 'Claude hasn\'t reported in yet. If it\'s asking whether to trust this folder, ' +
      'choose "Yes, I trust this folder" — the default is "No, exit".'
    await waitFor(async () => m.snapshot().sessions[0].startWarning === warning, 8000, 'start warning')
    await ev(res.sessionId, { e: 'SessionStart', sid: 'x' })
    await waitFor(async () => m.snapshot().sessions[0].startWarning === undefined, 8000, 'warning cleared')
  })

  test('no warning when Claude reports in before the timeout', async () => {
    // Claude's first event is written here as soon as start returns, so it is in before the timeout on any machine.
    // (The stub's own comes after the whole launch: on Windows gh, the two PowerShell script checks, then Claude and
    // its PowerShell hook. That took longer than a 1.5 s timeout on a busy ARM CI runner.)
    t.env.STUB_CLAUDE_SILENT = '1'
    const timeoutMs = 3000
    const m = await ready(timeoutMs)
    const res = await m.start(
      { requestId: 'r', subProjectId: 'sp_1', title: 'Loud', branchMode: 'new', branch: '' }, () => {}
    )
    if (!res.ok) throw new Error(res.error)
    const t0 = Date.now() // the timeout runs from here
    await ev(res.sessionId, { e: 'SessionStart', sid: 'x' })
    expect(await m.waitForFirstEvent(res.sessionId, timeoutMs)).toBe(true)
    expect(Date.now() - t0).toBeLessThan(timeoutMs) // seen before the timeout, or this test proves nothing
    await new Promise((r) => setTimeout(r, Math.max(0, t0 + timeoutMs + 1000 - Date.now()))) // past it
    expect(m.snapshot().sessions[0].startWarning).toBeUndefined()
  })

  test('reconcile relaunches a missing tmux session with resume', async () => {
    t.env.STUB_CLAUDE_LOG = join(t.tmp, 'claude.log')
    const m1 = await ready()
    const res = await m1.start(
      { requestId: 'r', subProjectId: 'sp_1', title: 'Resume me', branchMode: 'new', branch: '' }, () => {}
    )
    expect(res.ok).toBe(true)
    if (!res.ok) return
    // start no longer waits for Claude; let the first launch happen before pulling the rug.
    await waitFor(async () => (await readFile(t.env.STUB_CLAUDE_LOG, 'utf8').catch(() => '')).includes('--session-id'), 8000, 'first launch')
    m1.dispose()
    await t.backend.killSession(claudeTmuxName(res.sessionId))
    expect(await t.backend.hasSession(claudeTmuxName(res.sessionId))).toBe(false)
    const m2 = await ready()
    expect(await t.backend.hasSession(claudeTmuxName(res.sessionId))).toBe(true)
    await waitFor(async () => (await readFile(t.env.STUB_CLAUDE_LOG, 'utf8')).includes('--resume'), 8000, '--resume')
    expect(m2.snapshot().sessions).toHaveLength(1)
  })

  // Windows: the host launcher has no Server tab yet (it refuses; the message is checked in the launcher tests).
  test.skipIf(WINDOWS)('ensureTerminalTarget creates the server session only for a folder with a dev command', async () => {
    await addSession('a')
    const m = await ready()
    await expect(m.ensureTerminalTarget('a', 'server')).rejects.toThrow('No dev server command is set for this folder.')
    expect(await t.backend.hasSession(serverTmuxName('a'))).toBe(false)
    await store.update((d) => { d.subProjects[0].devCommand = 'echo dev' })
    await m.ensureTerminalTarget('a', 'server')
    expect(await t.backend.hasSession(serverTmuxName('a'))).toBe(true)
    await m.ensureTerminalTarget('a', 'server')
  })

  test('ensureTerminalTarget creates shell session lazily', async () => {
    await addSession('a')
    const m = await ready()
    expect(await t.backend.hasSession(shellTmuxName('a'))).toBe(false)
    await m.ensureTerminalTarget('a', 'shell')
    expect(await t.backend.hasSession(shellTmuxName('a'))).toBe(true)
    await m.ensureTerminalTarget('a', 'shell')
    await t.backend.killSession(claudeTmuxName('a'))
    expect(await t.backend.hasSession(claudeTmuxName('a'))).toBe(false)
    await m.ensureTerminalTarget('a', 'claude')
    expect(await t.backend.hasSession(claudeTmuxName('a'))).toBe(true)
  })

  test('rewriteProjectSessionFiles rewrites env.sh for that project\'s active sessions only', async () => {
    await store.update((d) => {
      d.projects.push({ ...structuredClone(project), id: 'p_2', name: 'Other' })
      d.subProjects.push({ id: 'sp_2', projectId: 'p_2', name: 'F2', kind: 'folder', path: join(t.tmp, 'folder'), createdAt: 0 })
    })
    await addSession('a')
    await addSession('b', { subProjectId: 'sp_2' })
    await addSession('c', { archivedAt: 5 })
    const m = await ready()
    await mkdir(sessionDir(t.paths, 'b'), { recursive: true })
    await writeFile(join(sessionDir(t.paths, 'b'), 'env.sh'), 'untouched')
    await store.update((d) => { d.projects[0].identity.gitEmail = 'new@x.io' })
    await m.rewriteProjectSessionFiles('p_1')
    expect(await readFile(join(sessionDir(t.paths, 'a'), 'env.sh'), 'utf8')).toContain("GIT_AUTHOR_EMAIL='new@x.io'")
    expect(await readFile(join(sessionDir(t.paths, 'b'), 'env.sh'), 'utf8')).toBe('untouched')
    await expect(readFile(join(sessionDir(t.paths, 'c'), 'env.sh'), 'utf8')).rejects.toThrow()
  })

  test('rename persists', async () => {
    await addSession('a')
    const m = await ready()
    await m.rename('a', 'New name')
    expect(store.state.sessions[0].title).toBe('New name')
    expect(m.snapshot().sessions[0].title).toBe('New name')
  })

  test('snapshot separates archived sessions; extras and subscriptions', async () => {
    await addSession('a')
    await addSession('b', { archivedAt: 5 })
    const m = await ready()
    const snaps: number[] = []
    const off = m.onSnapshot((s) => snaps.push(s.sessions.length))
    expect(m.snapshot().sessions.map((s) => s.id)).toEqual(['a'])
    expect(m.snapshot().archived.map((s) => s.id)).toEqual(['b'])
    m.updateSessionExtras('a', { diffStat: { additions: 1, deletions: 2 }, liveBranch: 'x' })
    expect(m.snapshot().sessions[0]).toMatchObject({ diffStat: { additions: 1, deletions: 2 }, liveBranch: 'x' })
    await waitFor(async () => snaps.length > 0)
    off()
    m.dropSession('a')
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await new Promise((r) => setTimeout(r, 700))
    expect(notes).toEqual([])
  })

  test("init refreshes running sessions' files (e.g. hooks.json from an older pitwall) without relaunching them", async () => {
    await addSession('a', {}, [{ e: 'SessionStart', sid: 'claude-a-cleared' }])
    await addSession('b')
    await store.update((d) => { d.sessions.find((x) => x.id === 'b')!.subProjectId = 'sp_missing' })
    const dir = sessionDir(t.paths, 'a')
    await writeFile(join(dir, 'hooks.json'), '{"hooks":{}}')
    await writeFile(join(dir, 'claude-id'), 'claude-a\n')
    const m = await ready()
    const settings = JSON.parse(await readFile(join(dir, 'hooks.json'), 'utf8'))
    expect(settings.statusLine.command).toContain('pitwall-statusline')
    expect(await readFile(join(dir, 'env.sh'), 'utf8')).toContain("PITWALL_SESSION_ID='a'")
    // the conversation id replayed from events wins over the stale one
    expect((await readFile(join(dir, 'claude-id'), 'utf8')).trim()).toBe('claude-a-cleared')
    expect(await t.backend.hasSession(claudeTmuxName('a'))).toBe(true)
    // a session whose files can't be written is left alone: it's running, so no error is shown
    expect(m.snapshot().sessions.find((x) => x.id === 'b')?.lastError).toBeUndefined()
  })

  test('ensureTerminalTarget rejects when relaunch fails; init records the error and continues', async () => {
    await addSession('a')
    await addSession('b')
    await addSession('c')
    await t.backend.killSession(claudeTmuxName('b'))
    await t.backend.killSession(claudeTmuxName('c'))
    // 'b' points at a sub-project that does not exist, so writeSessionFiles throws.
    await store.update((d) => {
      d.sessions.find((x) => x.id === 'b')!.subProjectId = 'sp_missing'
    })
    const m = await ready()
    expect(await t.backend.hasSession(claudeTmuxName('c'))).toBe(true)
    expect(m.snapshot().sessions.find((x) => x.id === 'b')?.lastError).toMatch(/Sub-project not found/)
    expect(m.snapshot().sessions.find((x) => x.id === 'c')?.lastError).toBeUndefined()
    await expect(m.ensureTerminalTarget('b', 'claude')).rejects.toThrow(/Sub-project not found/)
  })

  test('a session whose folder is gone: reconcile records the error, the shell tab refuses', async () => {
    const gone = join(t.tmp, 'gone')
    await addSession('a', { cwd: gone })
    await t.backend.killSession(claudeTmuxName('a'))
    const m = await ready()
    expect(m.snapshot().sessions[0].lastError).toBe(`Session folder not found: ${gone}`)
    expect(await t.backend.hasSession(claudeTmuxName('a'))).toBe(false)
    await expect(m.ensureTerminalTarget('a', 'shell')).rejects.toThrow(`Session folder not found: ${gone}`)
    expect(await t.backend.hasSession(shellTmuxName('a'))).toBe(false)
  })

  test('replay folds the last message into the snapshot', async () => {
    await addSession('a', {}, [{ e: 'UserPromptSubmit', t: 2000 }, { e: 'Stop', t: 3000, msg: 'done X' }])
    const m = await ready()
    expect(m.snapshot().sessions[0].lastMessage).toBe('done X')
  })

  // (Windows opens a folder as if it were a file, which reads as empty: nothing goes wrong there to record.)
  test.skipIf(WINDOWS)('an unreadable events file does not block other sessions, and tracking retries', async () => {
    await addSession('a')
    await addSession('b', {}, [{ e: 'Stop', t: 3000, msg: 'ok' }])
    await rm(eventsFile(t.paths, 'a'), { force: true })
    await mkdir(eventsFile(t.paths, 'a'), { recursive: true }) // a directory where the file should be
    const m = await ready()
    expect(m.snapshot().sessions.find((x) => x.id === 'a')?.lastError).toBeTruthy()
    expect(status(m, 'b')).toBe('unread')
    await rm(eventsFile(t.paths, 'a'), { recursive: true })
    await ev('a', { e: 'Stop', t: 4000, msg: 'later' })
    await m.waitForFirstEvent('a', 3000)
    expect(status(m, 'a')).toBe('unread')
  })

  test('track before the session exists is retried once it does', async () => {
    const m = await ready()
    expect(await m.waitForFirstEvent('late', 50)).toBe(false)
    await addSession('late', {}, [{ e: 'Stop', t: 3000, msg: 'hi' }])
    expect(await m.waitForFirstEvent('late', 3000)).toBe(true)
  })
})

describe('muted projects and mark as unread', () => {
  const mute = (muted: boolean) => store.update((d) => { d.projects[0].muted = muted })
  const readSession = (id: string) =>
    addSession(id, {}, [{ e: 'UserPromptSubmit', t: 2000 }, { e: 'Stop', t: 3000, msg: 'done' }])

  test('a muted project sends no notification and adds nothing to the badge', async () => {
    await addSession('a')
    const m = await ready()
    await mute(true)
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await waitStatus(m, 'a', 'needs_you')
    await new Promise((r) => setTimeout(r, 300))
    expect(notes).toEqual([])
    expect(badges.at(-1)).toBe(0)
    expect(status(m, 'a')).toBe('needs_you') // the sidebar and title-bar counts still show it
  })

  test('unmuting brings the badge back', async () => {
    await addSession('a')
    await mute(true)
    const m = await ready()
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
    await waitStatus(m, 'a', 'needs_you')
    expect(badges.at(-1)).toBe(0)
    await mute(false)
    await waitFor(async () => badges.at(-1) === 1)
    await ev('a', { e: 'PermissionRequest', tool: 'Bash' })
  })

  test('mark as unread: unread, counted, stays while merely visible, clears when opened', async () => {
    await readSession('a')
    const m = await ready()
    expect(status(m, 'a')).toBe('unread') // lastViewedAt 1000 < finished
    m.setViewing(['a'], true)
    expect(status(m, 'a')).toBe('read')
    await m.markUnread('a')
    expect(status(m, 'a')).toBe('unread')
    expect(badges.at(-1)).toBe(1)
    m.setViewing(['a'], true)
    expect(status(m, 'a')).toBe('unread')
    m.sessionOpened('a')
    await waitStatus(m, 'a', 'read')
    expect(badges.at(-1)).toBe(0)
    expect(store.state.sessions[0].markedUnread).toBeFalsy()
  })

  test('typing into the Claude terminal clears it; shell input does not', async () => {
    await readSession('a')
    const m = await ready()
    m.setViewing(['a'], true)
    await m.markUnread('a')
    m.userInput('a', 'shell', 'ls')
    expect(status(m, 'a')).toBe('unread')
    m.userInput('a', 'claude', 'h')
    await waitStatus(m, 'a', 'read')
  })

  test('a muted project does not count a marked session in the badge', async () => {
    await readSession('a')
    await mute(true)
    const m = await ready()
    m.setViewing(['a'], true)
    await m.markUnread('a')
    expect(status(m, 'a')).toBe('unread')
    expect(badges.at(-1)).toBe(0)
  })

  test('a finished helper stays quiet while its parent is live, and still tells you when it needs you', async () => {
    await addSession('parent')
    await addSession('kid', { createdBy: 'parent' }, [{ e: 'UserPromptSubmit', t: 2000 }, { e: 'Stop', t: 3000, msg: 'done' }])
    const m = await ready()
    expect(status(m, 'kid')).toBe('unread')
    await ev('kid', { e: 'UserPromptSubmit', t: Date.now() })
    await ev('kid', { e: 'Stop', t: Date.now() + 1, msg: 'done again' })
    await new Promise((r) => setTimeout(r, 400))
    expect(notes).toEqual([])
    expect(badges.at(-1)).toBe(0)
    await ev('kid', { e: 'PermissionRequest', tool: 'Bash' })
    await waitStatus(m, 'kid', 'needs_you')
    expect(notes.map((n) => n.sessionId)).toEqual(['kid'])
    expect(badges.at(-1)).toBe(1)
  })

  test('a finished helper whose parent is archived counts as any session', async () => {
    await addSession('parent', { archivedAt: 5 })
    await addSession('kid', { createdBy: 'parent' }, [{ e: 'UserPromptSubmit', t: 2000 }, { e: 'Stop', t: 3000, msg: 'done' }])
    await ready()
    expect(badges.at(-1)).toBe(1)
  })

  test('an exited session carries its exit code in the snapshot', async () => {
    await addSession('a', {}, [{ e: 'SessionStart', t: 1500 }, { e: 'pitwall:exited', code: 0, t: 2000 }])
    await addSession('b', {}, [{ e: 'SessionStart', t: 1500 }, { e: 'pitwall:exited', code: 137, t: 2000 }])
    await addSession('c', {}, [{ e: 'SessionStart', t: 1500 }])
    const m = await ready()
    await waitStatus(m, 'a', 'exited')
    await waitStatus(m, 'b', 'exited')
    const byId = (id: string) => m.snapshot().sessions.find((s) => s.id === id)!
    expect(byId('a').exitCode).toBe(0)
    expect(byId('b').exitCode).toBe(137)
    expect('exitCode' in byId('c')).toBe(false)
  })

  test('pin and unpin: saved on the session and shown in the snapshot; archived or unknown sessions are left alone', async () => {
    await addSession('a')
    await addSession('b', { archivedAt: 5 })
    const m = await ready()
    await m.setPinned('a', true)
    expect(store.state.sessions[0].pinned).toBe(true)
    expect(m.snapshot().sessions[0].pinned).toBe(true)
    await m.setPinned('a', false)
    expect('pinned' in store.state.sessions[0]).toBe(false)
    await m.setPinned('b', true)
    expect(store.state.sessions[1].pinned).toBeUndefined()
    await m.setPinned('nope', true) // no throw
  })

  test('marking a session that is not read is a no-op', async () => {
    await addSession('a', {}, [{ e: 'UserPromptSubmit', t: 2000 }])
    const m = await ready()
    await m.markUnread('a')
    expect(status(m, 'a')).toBe('working')
    expect(store.state.sessions[0].markedUnread).toBeFalsy()
  })

  test('state without the new fields loads', async () => {
    await addSession('a')
    const m = await ready()
    expect(m.snapshot().projects[0].muted).toBeUndefined()
    expect(status(m, 'a')).toBe('starting')
  })

  test('sendText pastes the text, then presses Enter; the session is working before it returns', async () => {
    await addSession('a', {}, [{ e: 'SessionStart', src: 'startup' }])
    const m = await ready()
    expect(status(m, 'a')).toBe('read')
    const calls: string[] = []
    t.backend.pasteText = async (n, x) => { calls.push(`paste ${n} ${x}`) }
    t.backend.sendKeys = async (n, k) => { calls.push(`keys ${n} ${k.join(',')}`) }
    await m.sendText('a', 'hello\nthere')
    expect(calls).toEqual([`paste ${claudeTmuxName('a')} hello\nthere`, `keys ${claudeTmuxName('a')} Enter`])
    expect(status(m, 'a')).toBe('working')
  })

  test('sendText: a paste that fails after "sent" was logged puts the session back to read, and rethrows', async () => {
    await addSession('a', {}, [{ e: 'SessionStart', src: 'startup' }])
    const m = await ready()
    t.backend.pasteText = async () => { throw new Error('no such pane') }
    await expect(m.sendText('a', 'hi')).rejects.toThrow('no such pane')
    expect(status(m, 'a')).toBe('read')
    t.backend.pasteText = async () => {}
    t.backend.sendKeys = async () => { throw new Error('keys failed') }
    await expect(m.sendText('a', 'hi')).rejects.toThrow('keys failed')
    expect(status(m, 'a')).toBe('read')
  })

  test('sendText checks again right before typing: a busy session, or one with a subagent at work, is refused', async () => {
    await addSession('busy', {}, [{ e: 'SessionStart', src: 'startup' }, { e: 'UserPromptSubmit' }])
    await addSession('asks', {}, [{ e: 'SessionStart', src: 'startup' }, { e: 'PermissionRequest', tool: 'Bash' }])
    await addSession('helper', {}, [
      { e: 'SessionStart', src: 'startup' }, { e: 'UserPromptSubmit' }, { e: 'SubagentStart', aid: 'x', at: 'Explore' }, { e: 'Stop', msg: 'done' }
    ])
    await addSession('gone', { archivedAt: 5 })
    const m = await ready()
    const calls: string[] = []
    t.backend.pasteText = async (n, x) => { calls.push(`paste ${n} ${x}`) }
    t.backend.sendKeys = async (n, k) => { calls.push(`keys ${n} ${k.join(',')}`) }
    await expect(m.sendText('busy', 'x')).rejects.toThrow('Title busy is busy (working); wait for it first.')
    await expect(m.sendText('asks', 'x')).rejects.toThrow('Title asks is busy (needs_you); wait for it first.')
    expect(status(m, 'helper')).toBe('unread') // its reply is in, but a subagent is still at work
    await expect(m.sendText('helper', 'x')).rejects.toThrow('Title helper has a subagent still at work; wait for it first.')
    await expect(m.sendText('gone', 'x')).rejects.toThrow('Session not found.')
    await expect(m.sendText('nope', 'x')).rejects.toThrow('Session not found.')
    expect(calls).toEqual([])
    // Once the subagent is done, the message goes.
    await ev('helper', { e: 'SubagentStop', aid: 'x' })
    await waitFor(async () => !m.snapshot().sessions.find((x) => x.id === 'helper')!.subagents!.some((r) => r.state === 'running'), 8000, 'subagent done')
    await m.sendText('helper', 'go on')
    expect(calls).toEqual([`paste ${claudeTmuxName('helper')} go on`, `keys ${claudeTmuxName('helper')} Enter`])
  })
  test('a subagent Claude stopped without a SubagentStop (its transcript ends interrupted) stops showing as running', async () => {
    await addSession('a', {}, [
      { e: 'SessionStart', src: 'startup', sid: 'claude-a' }, { e: 'UserPromptSubmit' },
      { e: 'SubagentStart', aid: 'killed', at: 'workflow-subagent', t: 1000 }, { e: 'SubagentStart', aid: 'busy', at: 'workflow-subagent', t: 1000 },
      { e: 'SubagentStart', aid: 'resumed', at: 'workflow-subagent', t: 9000 }
    ])
    const m = mkManager()
    m.sweepMs = 100
    await m.init()
    const runs = () => Object.fromEntries((m.snapshot().sessions.find((x) => x.id === 'a')!.subagents ?? []).map((r) => [r.id, r]))
    expect(runs().killed.state).toBe('running')
    const dir = join(m.snapshot().sessions[0].account!, 'projects', claudeProjectDirName(join(t.tmp, 'folder')), 'claude-a', 'subagents', 'workflows', 'wf_1')
    await mkdir(dir, { recursive: true })
    const says = (text: string, at: number) => JSON.stringify({
      isSidechain: true, type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, timestamp: new Date(at).toISOString()
    }) + '\n'
    await writeFile(join(dir, 'agent-killed.jsonl'), says('do it', 1000) + says('[Request interrupted by user]', 5000))
    await writeFile(join(dir, 'agent-busy.jsonl'), says('do it', 1000))
    // Interrupted earlier, then started again: the old interruption isn't this run's end.
    await writeFile(join(dir, 'agent-resumed.jsonl'), says('do it', 1000) + says('[Request interrupted by user]', 5000))
    await waitFor(async () => runs().killed.state === 'done', 8000, 'the stopped subagent is done')
    expect(runs().killed.endedAt).toBe(5000)
    expect(runs().busy.state).toBe('running')
    expect(runs().resumed.state).toBe('running')
    // Said once, in the session's events, so a restart of Pitwall knows it too.
    await new Promise((r) => setTimeout(r, 400))
    const gone = (await readFile(eventsFile(t.paths, 'a'), 'utf8')).split('\n').filter((l) => l.includes('pitwall:subagent-gone'))
    expect(gone.map((l) => JSON.parse(l).aid)).toEqual(['killed'])
  })
})
