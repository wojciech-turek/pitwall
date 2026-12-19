import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { AgentSwitcher } from '../../src/main/sessions/switcher'
import { Store } from '../../src/main/store'
import type { AppSnapshot, DisplayStatus, Project, Session, SessionView, SubProject } from '../../src/shared/types'

let tmp: string
let home: string
let store: Store
let switcher: AgentSwitcher
let status: Map<string, DisplayStatus>
let limitHit: Set<string>
let restarts: Array<{ id: string; agent?: string; claudeSessionId: string; account?: string }>
let restartFails: boolean
let cancelled: string[]
let restarted: string[]
let snapCbs: Array<(s: AppSnapshot) => void>
let codex: boolean
let now: number

const CLAUDE_ID = '0f1e2d3c-4b5a-4968-8776-655443322110'
const CODEX_ID = '019b2f6e-1111-7222-8333-944455566677'
const project = (id: string): Project =>
  ({ id, name: id, createdAt: 0, extraEnv: [], identity: { sshKeyPath: '', ghAccount: '', gitName: '', gitEmail: '' } })
const sub = (id: string, projectId: string): SubProject => ({ id, projectId, name: id, kind: 'folder', path: '/w', createdAt: 0 })
const mkSession = (id: string, o: Partial<Session> = {}): Session => ({
  id, subProjectId: 'sp', title: 'Dry run', slug: id, claudeSessionId: CLAUDE_ID, cwd: '/w/dry', branch: 'pitwall/dry',
  branchCreatedByPitwall: true, createdAt: 0, lastViewedAt: 0, ...o
})
const get = (id: string): Session => store.state.sessions.find((s) => s.id === id)!
const dirOf = (id: string): string => join(tmp, 'data', 'sessions', id)
const file = (id: string, f: string): string => join(dirOf(id), f)
const read = (id: string, f: string): string => readFileSync(file(id, f), 'utf8')

function snapshot(): AppSnapshot {
  const st = store.state
  const sessions = st.sessions.filter((s) => s.archivedAt === undefined).map((s): SessionView => ({
    ...s, status: status.get(s.id) ?? 'read', ...(limitHit.has(s.id) ? { limitHit: true } : {})
  }))
  return { projects: st.projects, subProjects: st.subProjects, sessions, archived: [], settings: st.settings }
}
const publish = (): void => { for (const cb of [...snapCbs]) cb(snapshot()) }
const setStatus = (id: string, s: DisplayStatus): void => { status.set(id, s); publish() }
const settle = (): Promise<void> => switcher.idle()

/** Claude's transcript of a conversation in the default account, with a request and a reply at these minutes. */
function claudeTranscript(id: string, lines: Array<[number, 'user' | 'assistant', string]>, configDir = join(home, '.claude')): void {
  const dir = join(configDir, 'projects', '-w-dry')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), lines.map(([min, type, text]) => JSON.stringify({
    type, timestamp: new Date(min * 60_000).toISOString(),
    message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] }
  })).join('\n') + '\n')
}
/** Codex's rollout of a conversation in this CODEX_HOME. */
function codexRollout(codexHome: string, id: string, lines: Array<[number, 'UserMessage' | 'AgentMessage', string]>): void {
  const dir = join(codexHome, 'sessions', '2026', '12', '19')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `rollout-2026-12-19T00-00-00-${id}.jsonl`), lines.map(([min, type, text]) => JSON.stringify({
    timestamp: new Date(min * 60_000).toISOString(), type: 'event_msg',
    payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } }
  })).join('\n') + '\n')
}

async function add(...sessions: Session[]): Promise<void> {
  await store.update((d) => { d.sessions.push(...sessions) })
  for (const s of sessions) mkdirSync(dirOf(s.id), { recursive: true })
}

beforeEach(async () => {
  tmp = realpathSync(await mkdtemp(join(tmpdir(), 'pitwall-switch-')))
  home = join(tmp, 'home')
  mkdirSync(join(home, '.claude'), { recursive: true })
  store = await Store.open(join(tmp, 'state.json'))
  await store.update((d) => {
    d.projects.push(project('p'))
    d.subProjects.push(sub('sp', 'p'))
    d.settings.codexAccounts = [{ id: 'cdx_aaaaaaaa', dir: join(tmp, 'codex-accts', 'cdx_aaaaaaaa'), addedAt: 1 }]
    d.settings.claudeAccounts = [{ id: 'acct_b', dir: join(tmp, 'claude-accts', 'b'), addedAt: 1 }]
  })
  status = new Map(); limitHit = new Set(); restarts = []; restartFails = false; cancelled = []; restarted = []
  snapCbs = []; codex = true; now = 10 * 60_000
  switcher = new AgentSwitcher({
    store, home, env: {}, sessionDir: dirOf,
    manager: {
      snapshot,
      onSnapshot: (cb) => { snapCbs.push(cb); return () => { snapCbs = snapCbs.filter((x) => x !== cb) } },
      restartClaude: async (id) => {
        const s = get(id)
        restarts.push({ id, agent: s.agent, claudeSessionId: s.claudeSessionId, account: s.account })
        if (restartFails) throw new Error('no tmux')
      }
    },
    continueAt: { cancel: async (id) => { cancelled.push(id) } },
    codexAvailable: async () => codex,
    onRestarted: (id) => { restarted.push(id) },
    now: () => now
  })
  switcher.start()
})
afterEach(async () => { switcher.stop(); await rm(tmp, { recursive: true, force: true }) })

describe('Continue in Codex', () => {
  test("a Claude session stopped at its limit: Codex takes over in the same worktree, with Claude's conversation handed over", async () => {
    // On an added Claude account (which shares the default's transcripts; here, has its own).
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'Add a --dry-run flag'], [2, 'assistant', 'On it: parsing the flag.']], join(tmp, 'claude-accts', 'b'))
    await add(mkSession('s1', { continueAt: 123, account: 'acct_b', moveTo: 'default' }))
    limitHit.add('s1')
    writeFileSync(file('s1', 'started'), '')
    writeFileSync(file('s1', 'statusline.json'), '{}')
    await switcher.request('s1', 'codex')
    await settle()

    const s = get('s1')
    expect(s.agent).toBe('codex')
    expect(s.claudeSessionId).toBe('') // Codex says which conversation it began
    expect(s.agentIds).toEqual({ claude: CLAUDE_ID })
    expect(s.pastClaudeIds).toEqual([CLAUDE_ID]) // still searchable
    expect(s.account).toBeUndefined() // Codex's active account: the default one
    expect(s.switchedAt).toBe(now)
    expect(s.switchTo).toBeUndefined()
    expect(s.moveTo).toBeUndefined() // a move between Claude accounts makes no sense now
    expect(cancelled).toEqual(['s1']) // no "continue" typed at the reset
    expect(restarts).toEqual([{ id: 's1', agent: 'codex', claudeSessionId: '', account: undefined }])
    expect(restarted).toEqual(['s1'])
    expect(existsSync(file('s1', 'statusline.json'))).toBe(false) // Claude's account's usage

    const handoff = join(dirOf('s1'), 'handoff', 'handoff.md')
    const md = readFileSync(handoff, 'utf8')
    expect(md).toContain('# Handoff from Claude Code to Codex')
    expect(md).toContain('Claude Code stopped at its usage limit')
    expect(md).toContain('Add a --dry-run flag')
    expect(md).toContain('On it: parsing the flag.')
    const prompt = read('s1', 'initial-prompt.txt')
    expect(prompt).toContain(`Read the handoff first: ${handoff}`)
    expect(prompt).toContain('(Claude Code stopped at its usage limit)')
  })

  test("on Codex's active account", async () => {
    await store.update((d) => { d.settings.activeCodexAccount = 'cdx_aaaaaaaa' })
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'hi']])
    await add(mkSession('s1'))
    await switcher.request('s1', 'codex')
    await settle()
    expect(get('s1').account).toBe('cdx_aaaaaaaa')
  })

  test('a working session switches once its turn ends; Cancel before then keeps it on Claude', async () => {
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'hi']])
    await add(mkSession('s1'), mkSession('s2', { claudeSessionId: 'e1b2c3d4-0000-4000-8000-000000000000' }))
    status.set('s1', 'working')
    status.set('s2', 'working')
    await switcher.request('s1', 'codex')
    await switcher.request('s2', 'codex')
    await settle()
    expect(get('s1').switchTo).toBe('codex')
    expect(get('s1').agent).toBeUndefined()
    expect(restarts).toEqual([])
    await switcher.cancel('s2')
    setStatus('s1', 'unread')
    setStatus('s2', 'unread')
    await settle()
    expect(get('s1').agent).toBe('codex')
    expect(get('s2').agent).toBeUndefined()
    expect(get('s2').switchTo).toBeUndefined()
    expect(restarts.map((r) => r.id)).toEqual(['s1'])
  })

  test('a switch still waiting when Pitwall quit happens after a restart, once the session is idle', async () => {
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'hi']])
    await add(mkSession('s1', { switchTo: 'codex' }))
    switcher.stop()
    switcher = new AgentSwitcher({
      store, home, env: {}, sessionDir: dirOf, now: () => now, codexAvailable: async () => true,
      manager: {
        snapshot, onSnapshot: (cb) => { snapCbs.push(cb); return () => undefined },
        restartClaude: async (id) => { restarts.push({ id, agent: get(id).agent, claudeSessionId: get(id).claudeSessionId }) }
      },
      continueAt: { cancel: async () => undefined }
    })
    switcher.start()
    await settle()
    expect(get('s1').agent).toBe('codex')
  })

  test('without Codex installed: refused, nothing changes', async () => {
    codex = false
    await add(mkSession('s1'))
    await expect(switcher.request('s1', 'codex')).rejects.toThrow("Codex isn't installed")
    expect(get('s1').switchTo).toBeUndefined()
    expect(restarts).toEqual([])
  })

  test('a conversation with nothing said yet: no handoff, no prompt; the agent just starts', async () => {
    await add(mkSession('s1')) // no transcript: Claude never got a prompt
    writeFileSync(file('s1', 'initial-prompt.txt'), 'stale')
    await switcher.request('s1', 'codex')
    await settle()
    expect(get('s1').agent).toBe('codex')
    expect(existsSync(file('s1', 'initial-prompt.txt'))).toBe(false)
    expect(existsSync(join(dirOf('s1'), 'handoff', 'handoff.md'))).toBe(false)
  })

  test("a session being moved to another account switches only once the move is done", async () => {
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'hi']])
    await add(mkSession('s1', { movedFrom: 'default', account: 'acct_b' }))
    await switcher.request('s1', 'codex')
    await settle()
    expect(get('s1').switchTo).toBe('codex')
    expect(restarts).toEqual([])
    await store.update((d) => { delete d.sessions[0].movedFrom })
    publish()
    await settle()
    expect(get('s1').agent).toBe('codex')
  })

  test('the restart failing puts the session back as it was, with no handoff left for the agent it keeps', async () => {
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'hi']])
    await add(mkSession('s1', { account: 'acct_b', lastMessage: 'old' }))
    writeFileSync(file('s1', 'started'), '')
    restartFails = true
    await expect(switcher.request('s1', 'codex')).rejects.toThrow('no tmux')
    const s = get('s1')
    expect(s.agent).toBeUndefined()
    expect(s.claudeSessionId).toBe(CLAUDE_ID)
    expect(s.account).toBe('acct_b')
    expect(s.agentIds).toBeUndefined()
    expect(s.pastClaudeIds).toBeUndefined()
    expect(s.switchedAt).toBeUndefined()
    expect(s.switchTo).toBeUndefined()
    expect(s.lastMessage).toBe('old')
    expect(existsSync(file('s1', 'initial-prompt.txt'))).toBe(false)
    expect(existsSync(file('s1', 'started'))).toBe(true)
  })

  test('asking for the agent it runs: nothing happens (and a waiting switch is dropped)', async () => {
    await add(mkSession('s1', { switchTo: 'codex' }))
    status.set('s1', 'working')
    await switcher.request('s1', 'claude')
    await settle()
    expect(get('s1').switchTo).toBeUndefined()
    expect(restarts).toEqual([])
  })
})

describe('Continue in Claude (back from Codex)', () => {
  test("Claude resumes its own conversation, told what Codex did since; Codex's is kept to go back to", async () => {
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'Add a --dry-run flag'], [2, 'assistant', 'Parsing it.']])
    codexRollout(join(home, '.codex'), CODEX_ID, [[3, 'UserMessage', 'old codex chat'], [6, 'UserMessage', 'Finish the upload list'], [7, 'AgentMessage', 'Done: the list prints.']])
    // Claude → Codex at minute 5; Codex worked; now back.
    await add(mkSession('s1', { agent: 'codex', claudeSessionId: CODEX_ID, agentIds: { claude: CLAUDE_ID }, pastClaudeIds: [CLAUDE_ID], switchedAt: 5 * 60_000 }))
    await switcher.request('s1', 'claude')
    await settle()
    const s = get('s1')
    expect(s.agent).toBeUndefined()
    expect(s.claudeSessionId).toBe(CLAUDE_ID)
    expect(s.agentIds).toEqual({ codex: CODEX_ID })
    expect(s.pastClaudeIds).toBeUndefined() // current again
    expect(existsSync(file('s1', 'started'))).toBe(true) // Claude resumes (--resume), never --session-id over it
    const md = readFileSync(join(dirOf('s1'), 'handoff', 'handoff.md'), 'utf8')
    expect(md).toContain('# Handoff from Codex to Claude Code')
    expect(md).toContain('You worked on this session before Codex took over')
    expect(md).toContain('Finish the upload list')
    expect(md).toContain('Done: the list prints.')
    expect(md).not.toContain('old codex chat') // before the switch
    expect(read('s1', 'initial-prompt.txt')).toContain("You're back on this session's work: since you last worked on it, Codex did.")
  })

  test("Claude's conversation gone from its account: a new one (its own id, no `started`), with the whole of Codex's", async () => {
    codexRollout(join(home, '.codex'), CODEX_ID, [[3, 'UserMessage', 'early'], [6, 'UserMessage', 'late']])
    await add(mkSession('s1', { agent: 'codex', claudeSessionId: CODEX_ID, agentIds: { claude: CLAUDE_ID }, switchedAt: 5 * 60_000 }))
    writeFileSync(file('s1', 'started'), '')
    await switcher.request('s1', 'claude')
    await settle()
    const s = get('s1')
    expect(s.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(s.claudeSessionId).not.toBe(CLAUDE_ID)
    expect(existsSync(file('s1', 'started'))).toBe(false)
    const md = readFileSync(join(dirOf('s1'), 'handoff', 'handoff.md'), 'utf8')
    expect(md).toContain('early')
    expect(md).toContain('late')
    expect(read('s1', 'initial-prompt.txt')).toContain("You're taking over this session's work from Codex.")
  })

  test('to Codex again: it resumes its conversation (when its account still has it), told what Claude did since', async () => {
    claudeTranscript(CLAUDE_ID, [[1, 'user', 'the first request'], [12, 'user', 'after the switch back']])
    codexRollout(join(home, '.codex'), CODEX_ID, [[6, 'UserMessage', 'codex work']])
    await add(mkSession('s1', { agentIds: { codex: CODEX_ID }, switchedAt: 10 * 60_000 }))
    await switcher.request('s1', 'codex')
    await settle()
    expect(get('s1')).toMatchObject({ agent: 'codex', claudeSessionId: CODEX_ID, agentIds: { claude: CLAUDE_ID } })
    const md = readFileSync(join(dirOf('s1'), 'handoff', 'handoff.md'), 'utf8')
    expect(md).toContain('after the switch back')
    expect(md).not.toContain('the first request')
  })
})
