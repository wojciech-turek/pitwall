import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { AllAccounts } from '../../src/main/all-accounts'
import { normalizeDir } from '../../src/main/accounts'
import type { CodexAccountInfo } from '../../src/main/codex-app-server'
import { CodexAccounts, isCodexAccountId } from '../../src/main/codex-accounts'
import type { Exec } from '../../src/main/exec'
import { resolvePaths } from '../../src/main/paths'
import { Store } from '../../src/main/store'
import type { Session } from '../../src/shared/types'

const WINDOWS = process.platform === 'win32'
let tmp: string
let store: Store
let answers: Map<string, CodexAccountInfo | null>
let asked: string[]
let execs: Array<{ file: string; args: string[]; env?: Record<string, string> }>
let installed: boolean
let terms: Array<{ name: string; argv: string[]; env?: Record<string, string> }>
let killed: string[]

const exec: Exec = async (file, args, o) => {
  execs.push({ file, args, env: o?.env })
  if (args[0] === '--version') return installed ? { code: 0, stdout: 'codex-cli 0.177.4\n', stderr: '' } : { code: 127, stdout: '', stderr: 'nope' }
  return { code: 0, stdout: '', stderr: '' }
}

function service(): CodexAccounts {
  const paths = resolvePaths({ PITWALL_DATA_DIR: join(tmp, 'data') }, tmp)
  return new CodexAccounts({
    store, home: tmp, env: {}, paths, exec,
    backend: {
      hasSession: async () => false,
      newSession: async (o) => { terms.push({ name: o.name, argv: o.argv, env: o.env }) },
      killSession: async (n) => { killed.push(n) }
    },
    query: async (dir) => { asked.push(dir); return answers.has(dir) ? answers.get(dir)! : { signedIn: false } },
    now: () => 1000
  })
}
const defaultHome = () => normalizeDir(join(tmp, '.codex'), tmp)

beforeEach(async () => {
  tmp = normalizeDir(await mkdtemp(join(tmpdir(), 'pitwall-codex-accts-')), '/')
  await mkdir(join(tmp, 'data'), { recursive: true })
  store = await Store.open(join(tmp, 'data', 'state.json'))
  answers = new Map()
  asked = []
  execs = []
  installed = true
  terms = []
  killed = []
})
afterEach(async () => { await rm(tmp, { recursive: true, force: true }) })

describe.skipIf(WINDOWS)('CodexAccounts', () => {
  test('the default account: who is signed in, the plan and usage, as Codex says; kept for the next start', async () => {
    answers.set(defaultHome(), {
      signedIn: true, email: 'me@x.io', plan: 'team', usage: { fiveHour: { usedPercentage: 29, resetsAt: 5 }, updatedAt: 1000 }
    })
    const c = service()
    expect(c.list()).toMatchObject([{ id: 'default', agent: 'codex', active: true, signedIn: true }]) // before asking: not "signed out"
    await c.refreshAll()
    expect(c.list()).toEqual([{
      id: 'default', account: defaultHome(), label: 'me@x.io', plan: 'Team', active: true, sessions: 0, agent: 'codex', signedIn: true,
      usage: { fiveHour: { usedPercentage: 29, resetsAt: 5 }, updatedAt: 1000 }
    }])
    const again = service()
    await again.load()
    expect(again.list()[0]).toMatchObject({ label: 'me@x.io', usage: { fiveHour: { usedPercentage: 29 } } })
  })

  test('signed out: says so, and keeps the last usage it had', async () => {
    answers.set(defaultHome(), { signedIn: true, email: 'me@x.io', usage: { sevenDay: { usedPercentage: 3, resetsAt: 9 }, updatedAt: 1 } })
    const c = service()
    await c.refreshAll()
    answers.set(defaultHome(), { signedIn: false })
    await c.refresh(defaultHome())
    expect(c.list()[0]).toMatchObject({ signedIn: false, usage: { sevenDay: { usedPercentage: 3 } } })
  })

  test('Codex not installed: no accounts at all (the tab says so)', async () => {
    installed = false
    const c = service()
    await c.refreshAll()
    expect(c.list()).toEqual([])
    expect(asked).toEqual([])
  })

  test('adding: a sign-in terminal runs `codex login` in the new folder; listed once someone signed in, with the default\'s settings linked', async () => {
    await mkdir(join(tmp, '.codex', 'sessions'), { recursive: true })
    await writeFile(join(tmp, '.codex', 'config.toml'), 'model = "x"\n')
    const c = service()
    const { addId, dir } = await c.beginAdd()
    expect(isCodexAccountId(addId)).toBe(true)
    await c.ensureLogin(`login-${addId}`)
    expect(terms).toEqual([{ name: expect.stringContaining(addId), argv: [expect.any(String), 'login'], env: { CODEX_HOME: dir } }])
    answers.set(dir, { signedIn: true, email: 'work@x.io', plan: 'plus' })
    expect(await c.finishAdd(addId)).toEqual({ ok: true, id: addId })
    expect(store.state.settings.codexAccounts).toEqual([{ id: addId, dir, addedAt: 1000 }])
    expect(await readlink(join(dir, 'sessions'))).toBe(join(tmp, '.codex', 'sessions'))
    expect(await readlink(join(dir, 'config.toml'))).toBe(join(tmp, '.codex', 'config.toml'))
    expect(c.list().map((a) => [a.id, a.label, a.active])).toEqual([['default', '~/.codex', true], [addId, 'work@x.io', false]])
  })

  test('adding: nobody signed in, or the same account twice, adds nothing and deletes the folder', async () => {
    answers.set(defaultHome(), { signedIn: true, email: 'Me@x.io' })
    const c = service()
    await c.refreshAll()
    const first = await c.beginAdd()
    expect(await c.finishAdd(first.addId)).toEqual({ ok: false, message: "Sign-in didn't finish, so nothing was added." })
    const second = await c.beginAdd()
    answers.set(second.dir, { signedIn: true, email: 'me@x.io' })
    expect(await c.finishAdd(second.addId)).toEqual({ ok: false, message: 'me@x.io is already added.' })
    expect(store.state.settings.codexAccounts ?? []).toEqual([])
    await expect(readFile(join(second.dir, 'x'))).rejects.toThrow()
  })

  test('Switch, remove (signing out with its own CODEX_HOME), and sessions counted per Codex account', async () => {
    const c = service()
    const { addId, dir } = await c.beginAdd()
    answers.set(dir, { signedIn: true, email: 'two@x.io' })
    await c.finishAdd(addId)
    await c.setActive(addId)
    expect(store.state.settings.activeCodexAccount).toBe(addId)
    expect(c.list()[0]).toMatchObject({ id: addId, active: true })
    // A Codex session on it blocks Remove; a Claude session naming the same id doesn't count.
    const s: Session = {
      id: 's_1', subProjectId: 'sp', title: 'T', slug: 't', claudeSessionId: '', cwd: tmp, branchCreatedByPitwall: false,
      createdAt: 0, lastViewedAt: 0, agent: 'codex', account: addId
    }
    await store.update((d) => {
      d.projects.push({ id: 'p', name: 'P', createdAt: 0, extraEnv: [], identity: { sshKeyPath: '', ghAccount: '', gitName: '', gitEmail: '' } })
      d.subProjects.push({ id: 'sp', projectId: 'p', name: 'R', kind: 'folder', path: tmp, createdAt: 0 })
      d.sessions.push(s)
    })
    expect(c.list().find((a) => a.id === addId)?.sessions).toBe(1)
    await expect(c.remove(addId)).rejects.toThrow('Move or archive the sessions using this account first.')
    await store.update((d) => { d.sessions[0].archivedAt = 1 })
    await c.remove(addId)
    expect(execs.find((e) => e.args[0] === 'logout')?.env?.CODEX_HOME).toBe(dir)
    expect(store.state.settings.codexAccounts).toEqual([])
    expect(store.state.settings.activeCodexAccount).toBeUndefined()
  })

  test('a Codex session\'s reply asks its account again a little later, once per burst', async () => {
    const c = new CodexAccounts({
      store, home: tmp, env: {}, paths: resolvePaths({ PITWALL_DATA_DIR: join(tmp, 'data') }, tmp), exec,
      backend: { hasSession: async () => false, newSession: async () => {}, killSession: async () => {} },
      query: async (dir) => { asked.push(dir); return { signedIn: true } }, afterReplyMs: 20
    })
    await store.update((d) => {
      d.projects.push({ id: 'p', name: 'P', createdAt: 0, extraEnv: [], identity: { sshKeyPath: '', ghAccount: '', gitName: '', gitEmail: '' } })
      d.subProjects.push({ id: 'sp', projectId: 'p', name: 'R', kind: 'folder', path: tmp, createdAt: 0 })
      d.sessions.push({ id: 's_c', subProjectId: 'sp', title: 'C', slug: 'c', claudeSessionId: '', cwd: tmp, branchCreatedByPitwall: false, createdAt: 0, lastViewedAt: 0, agent: 'codex' })
      d.sessions.push({ id: 's_k', subProjectId: 'sp', title: 'K', slug: 'k', claudeSessionId: 'x', cwd: tmp, branchCreatedByPitwall: false, createdAt: 0, lastViewedAt: 0 })
    })
    c.onSessionEvent('s_k', { c: 's_k', t: 1, e: 'Stop' }) // a Claude session: nothing
    c.onSessionEvent('s_c', { c: 's_c', t: 1, e: 'Stop' })
    c.onSessionEvent('s_c', { c: 's_c', t: 2, e: 'Stop' })
    c.onSessionEvent('s_c', { c: 's_c', t: 3, e: 'UserPromptSubmit' })
    await new Promise((r) => setTimeout(r, 80))
    expect(asked).toEqual([defaultHome()])
    c.stop()
  })
})

describe.skipIf(WINDOWS)('when Codex is asked about usage', () => {
  let clock: number
  const make = (): CodexAccounts => new CodexAccounts({
    store, home: tmp, env: {}, paths: resolvePaths({ PITWALL_DATA_DIR: join(tmp, 'data') }, tmp), exec,
    backend: { hasSession: async () => false, newSession: async () => {}, killSession: async () => {} },
    query: async (dir) => { asked.push(dir); return { signedIn: true } }, now: () => clock, pollMs: 30
  })
  beforeEach(() => { clock = 1_000_000 })

  test('once at start; then only while a Codex session is open or the Codex tab was looked at lately', async () => {
    const c = make()
    c.start()
    await new Promise((r) => setTimeout(r, 100))
    expect(asked).toHaveLength(1) // nobody uses Codex here: asked once, not every 5 minutes
    c.looked(false) // the tab is still shown: the polling goes on
    await new Promise((r) => setTimeout(r, 100))
    expect(asked.length).toBeGreaterThan(1)
    clock += 16 * 60_000 // not looked at for a while
    const before = asked.length
    await new Promise((r) => setTimeout(r, 100))
    expect(asked.length).toBe(before)
    c.stop()
  })

  test('opening the tab asks at once, unless the numbers are under a minute old', async () => {
    const c = make()
    await c.refreshAll()
    expect(asked).toHaveLength(1)
    c.looked(true)
    await new Promise((r) => setTimeout(r, 20))
    expect(asked).toHaveLength(1) // fresh
    clock += 61_000
    c.looked(true)
    await new Promise((r) => setTimeout(r, 20))
    expect(asked).toHaveLength(2)
    c.looked(false) // only keeps it going
    clock += 61_000
    await new Promise((r) => setTimeout(r, 20))
    expect(asked).toHaveLength(2)
  })
})

describe('AllAccounts', () => {
  test('both agents\' rows; calls go to the agent by id, and "default" by the agent named', async () => {
    const calls: string[] = []
    const fake = (name: string, rows: Array<{ id: string }>) => ({
      list: async () => rows.map((r) => ({ ...r, account: `/${r.id}`, label: r.id, active: false, sessions: 0, signedIn: true })),
      onChange: () => () => {},
      beginAdd: async () => { calls.push(`${name}.beginAdd`); return { addId: 'x', dir: '/x' } },
      finishAdd: async (id: string) => { calls.push(`${name}.finishAdd ${id}`); return { ok: true as const, id } },
      cancelAdd: async (id: string) => { calls.push(`${name}.cancelAdd ${id}`) },
      remove: async (id: string) => { calls.push(`${name}.remove ${id}`) },
      copyFromDefault: async (id: string) => { calls.push(`${name}.copy ${id}`) },
      endLogin: async (id: string) => { calls.push(`${name}.endLogin ${id}`) },
      setActive: async (id: string) => { calls.push(`${name}.setActive ${id}`) },
      ensureLogin: async (term: string) => { calls.push(`${name}.ensureLogin ${term}`) }
    })
    const claude = fake('claude', [{ id: 'default' }, { id: 'acct_1' }])
    const codexRows = [{ id: 'default', account: '/c', label: 'c', active: true, sessions: 0, signedIn: true, agent: 'codex' as const }]
    const codex = { ...fake('codex', []), list: () => codexRows }
    const all = new AllAccounts({ claude, codex, store: { onChange: () => () => {} } })
    expect((await all.list()).map((a) => [a.id, a.agent])).toEqual([['default', 'claude'], ['acct_1', 'claude'], ['default', 'codex']])
    await all.beginAdd('codex')
    await all.beginAdd()
    await all.finishAdd('cdx_abc')
    await all.remove('acct_1')
    await all.ensureLogin('login-cdx_abc')
    await all.setActive('default', 'codex')
    await all.setActive('default')
    expect(calls).toEqual([
      'codex.beginAdd', 'claude.beginAdd', 'codex.finishAdd cdx_abc', 'claude.remove acct_1', 'codex.ensureLogin login-cdx_abc',
      'codex.setActive default', 'claude.setActive default'
    ])
    const noCodex = new AllAccounts({ claude, codex: null, store: { onChange: () => () => {} } })
    await expect(noCodex.beginAdd('codex')).rejects.toThrow("Codex accounts aren't available here.")
  })
})
