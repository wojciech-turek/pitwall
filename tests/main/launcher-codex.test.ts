import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { codexHooksToml, tomlString } from '../../src/main/codex'
import { buildSessionEnv, renderEnvFile } from '../../src/main/identity'
import { buildHookSettings, hookCommandFor } from '../../src/main/hooks/settings'
import { parseEventLine } from '../../src/main/hooks/events'
import { eventsFile, sessionDir } from '../../src/main/paths'
import type { Project } from '../../src/shared/types'
import { makeTestEnv } from '../helpers/env'
import { waitFor } from '../helpers/wait'

const ID = 's_codex'
let t: Awaited<ReturnType<typeof makeTestEnv>>
let sd: string
let cwd: string
let codexLog: string

const project: Project = {
  id: 'p', name: 'P', createdAt: 0, extraEnv: [],
  identity: { sshKeyPath: '', ghAccount: '', gitName: 'Jane', gitEmail: 'm@x.io' }
}

/** A Codex session's folder as writeSessionFiles leaves it (the agent note and a first prompt when asked). */
async function setup(o: { note?: string; prompt?: string; bypass?: boolean; claudeId?: string; agent?: 'codex' | 'claude' } = {}): Promise<void> {
  sd = sessionDir(t.paths, ID)
  cwd = join(t.tmp, 'work dir')
  await mkdir(sd, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const agent = o.agent ?? 'codex'
  const env = buildSessionEnv({
    project, session: { id: ID, title: 'Codex task', bypassPermissions: o.bypass, agent: agent === 'codex' ? 'codex' : undefined },
    rootPath: cwd, sessionDir: sd, eventsFile: eventsFile(t.paths, ID), claudeBin: t.paths.claudeBin, codexBin: t.paths.codexBin,
    ghBin: t.paths.ghBin, home: t.tmp
  })
  await writeFile(join(sd, 'env.sh'), renderEnvFile(env), { mode: 0o600 })
  const hook = hookCommandFor(join(t.paths.binDir, 'pitwall-hook'), eventsFile(t.paths, ID), ID, agent)
  if (agent === 'codex') await writeFile(join(sd, 'codex-hooks.toml'), codexHooksToml(hook) + '\n')
  else await writeFile(join(sd, 'hooks.json'), JSON.stringify(buildHookSettings(hook)))
  await writeFile(join(sd, 'claude-id'), (o.claudeId ?? (agent === 'codex' ? '' : 'claude-uuid')) + '\n')
  if (o.note) await writeFile(join(sd, 'codex-note.toml'), tomlString(o.note) + '\n')
  if (o.prompt) await writeFile(join(sd, 'initial-prompt.txt'), o.prompt)
  codexLog = join(t.tmp, 'codex.log')
  t.env.STUB_CODEX_LOG = codexLog
  t.env.STUB_CLAUDE_LOG = join(t.tmp, 'claude.log')
}

const start = () => t.tmux.newSession({ name: 'pw-c', cwd, argv: [join(t.paths.binDir, 'pitwall-launch'), sd] })
const capture = () => t.tmux.capturePane('pw-c')
const waitCapture = (s: string) => waitFor(async () => (await capture()).includes(s), 8000, `"${s}" in pane`)
const events = async () => {
  const txt = await readFile(eventsFile(t.paths, ID), 'utf8').catch(() => '')
  return txt.split('\n').filter(Boolean).map((l) => parseEventLine(l)!).filter(Boolean)
}
const waitEvent = (pred: (e: { e: string; [k: string]: unknown }) => boolean, what: string) =>
  waitFor(async () => (await events()).some((e) => pred(e as never)), 8000, what)
const logLines = async () => (await readFile(codexLog, 'utf8').catch(() => '')).split('\n').filter(Boolean)
const send = (text: string) => t.tmux.sendKeys('pw-c', [text, 'Enter'])

beforeEach(async () => { t = await makeTestEnv() })
afterEach(async () => { await t.cleanup() })

describe.skipIf(process.platform === 'win32')('pitwall-launch running Codex', () => {
  test('a new conversation: Pitwall\'s hooks on the command line, no shared server, no update prompt; the id comes with the first prompt', async () => {
    await setup()
    await start()
    await waitCapture('STUB CODEX READY')
    const first = (await logLines())[0]
    expect(first.startsWith('--no-daemon -c hooks={SessionStart=')).toBe(true)
    expect(first).toContain('-c check_for_update_on_startup=false')
    expect(first).not.toContain('resume')
    expect(first).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(first).not.toContain('developer_instructions')
    const launch = (await events()).find((e) => e.e === 'pitwall:launch')
    expect(launch).toMatchObject({ mode: 'new', agent: 'codex' })
    expect(launch?.prompt).toBeUndefined()
    // Nothing about the conversation until it takes a prompt.
    expect((await events()).some((e) => e.e === 'SessionStart')).toBe(false)
    await send('hello')
    await waitEvent((e) => e.e === 'Stop', 'Stop')
    const evs = await events()
    const ss = evs.find((e) => e.e === 'SessionStart')
    expect(ss?.sid).toMatch(/^[0-9a-f-]{36}$/)
    expect(evs.find((e) => e.e === 'Stop')?.msg).toBe('echo: hello')
    expect(await readFile(join(sd, 'last-reply.txt'), 'utf8')).toBe('echo: hello')
  })

  test('a first prompt (even one starting with a dash), the agent note and bypass, at every start', async () => {
    await setup({ prompt: '- fix the bug', note: 'You are running inside Pitwall.', bypass: true })
    await start()
    await waitEvent((e) => e.e === 'Stop', 'the first prompt answered')
    const first = (await logLines())[0]
    expect(first).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(first.endsWith('-- - fix the bug')).toBe(true)
    expect(await logLines()).toContain('NOTE="You are running inside Pitwall."')
    const evs = await events()
    expect(evs.find((e) => e.e === 'pitwall:launch')).toMatchObject({ mode: 'new', agent: 'codex', prompt: true })
    expect(evs.map((e) => e.e)).toContain('pitwall:prompt-pending')
    expect(evs.find((e) => e.e === 'Stop')?.msg).toBe('echo: - fix the bug')
  })

  test('after Codex exits, Enter resumes the conversation the app recorded (claude-id), with bypass again', async () => {
    await setup({ bypass: true })
    await start()
    await waitCapture('STUB CODEX READY')
    await send('hello')
    await waitEvent((e) => e.e === 'Stop', 'Stop')
    const sid = (await events()).find((e) => e.e === 'SessionStart')!.sid!
    await writeFile(join(sd, 'claude-id'), sid + '\n') // what the app does when it reads that SessionStart
    await send('exit')
    await waitCapture('Codex exited (code 0). Press Enter to resume.')
    await t.tmux.sendKeys('pw-c', ['Enter'])
    await waitFor(async () => (await logLines()).some((l) => l.startsWith('resume ')), 8000, 'resume')
    const resume = (await logLines()).find((l) => l.startsWith('resume '))!
    expect(resume.startsWith('resume --no-daemon -c hooks=')).toBe(true)
    expect(resume).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(resume.endsWith(` ${sid}`)).toBe(true)
    await waitEvent((e) => e.e === 'pitwall:launch' && e.mode === 'resume', 'resume launch')
    await send('again')
    await waitFor(async () => (await events()).filter((e) => e.e === 'SessionStart').length === 2, 8000, 'SessionStart(resume)')
    const resumed = (await events()).filter((e) => e.e === 'SessionStart')[1]
    expect(resumed).toMatchObject({ sid, src: 'resume' })
  })

  test('an id Codex has no conversation for: a new one, saying so', async () => {
    await setup({ claudeId: '01a28657-a57e-7ea3-bd9f-b3b7a679d437' })
    await start()
    await waitCapture('STUB CODEX READY')
    expect(await capture()).toContain("Couldn't resume the previous conversation — starting a new one.")
    expect((await logLines())[0].startsWith('--no-daemon')).toBe(true)
    expect((await events()).find((e) => e.e === 'pitwall:launch')).toMatchObject({ mode: 'new', agent: 'codex' })
  })

  test('just moved to an account that can\'t see the conversation: move-failed, and Codex never starts a new one', async () => {
    await setup({ claudeId: '01a28657-a57e-7ea3-bd9f-b3b7a679d437' })
    await writeFile(join(sd, 'moved-from'), 'default\n')
    await start()
    await waitCapture('Codex exited (code 1). Press Enter to resume.')
    expect(await logLines()).toEqual([])
    const names = (await events()).map((e) => e.e)
    expect(names).toEqual(['pitwall:move-failed', 'pitwall:exited'])
  })

  test("Codex's events say they're Codex's (a session that switched agent tells them apart)", async () => {
    await setup()
    await start()
    await waitCapture('STUB CODEX READY')
    await send('hello')
    await waitEvent((e) => e.e === 'Stop', 'Stop')
    const hooks = (await events()).filter((e) => !e.e.startsWith('pitwall:'))
    expect(hooks.length).toBeGreaterThan(0)
    for (const e of hooks) expect(e.agent).toBe('codex')
  })

  test('a switch back to Codex: its conversation resumed with the handoff as the prompt (after "--", then the id)', async () => {
    await setup()
    await start()
    await waitCapture('STUB CODEX READY')
    await send('hello')
    await waitEvent((e) => e.e === 'Stop', 'Stop')
    const sid = (await events()).find((e) => e.e === 'SessionStart')!.sid!
    await writeFile(join(sd, 'claude-id'), sid + '\n')
    await send('exit')
    await waitCapture('Codex exited (code 0). Press Enter to resume.')
    // What the app leaves for the next start when the session switches back to Codex.
    await writeFile(join(sd, 'initial-prompt.txt'), "You're back on this session's work. Read the handoff first: /x/handoff.md")
    await t.tmux.sendKeys('pw-c', ['Enter'])
    await waitFor(async () => (await logLines()).some((l) => l.startsWith('resume ')), 8000, 'resume')
    const resume = (await logLines()).find((l) => l.startsWith('resume '))!
    expect(resume.endsWith(` -- ${sid} You're back on this session's work. Read the handoff first: /x/handoff.md`)).toBe(true)
    await waitFor(async () => (await events()).filter((e) => e.e === 'Stop').length === 2, 8000, 'the handoff answered')
    const evs = await events()
    expect(evs.filter((e) => e.e === 'pitwall:launch').at(-1)).toMatchObject({ mode: 'resume', agent: 'codex', prompt: true })
    expect(evs.filter((e) => e.e === 'SessionStart').at(-1)).toMatchObject({ sid, src: 'resume' })
    expect(evs.filter((e) => e.e === 'Stop').at(-1)?.msg).toBe("echo: You're back on this session's work. Read the handoff first: /x/handoff.md")
    // Given once.
    expect(await readFile(join(sd, 'initial-prompt.sent'), 'utf8')).toContain('handoff')
  })

  test('no hooks file (Windows could not run them): Codex starts without -c hooks', async () => {
    await setup()
    const { rm } = await import('node:fs/promises')
    await rm(join(sd, 'codex-hooks.toml'))
    await start()
    await waitCapture('STUB CODEX READY')
    expect((await logLines())[0].startsWith('--no-daemon -c check_for_update_on_startup=false')).toBe(true)
  })

  test('Claude after a switch: resumes its conversation with the handoff as the prompt (no --add-dir: Claude would ask to trust it)', async () => {
    await setup({ agent: 'claude', claudeId: 'c-uuid' })
    await writeFile(join(sd, 'started'), '')
    await mkdir(join(sd, 'handoff'))
    await writeFile(join(sd, 'initial-prompt.txt'), '- read the handoff')
    await start()
    await waitEvent((e) => e.e === 'Stop', 'the handoff answered')
    const claudeLog = (await readFile(t.env.STUB_CLAUDE_LOG, 'utf8')).split('\n')
    const argv = claudeLog[0]
    expect(argv.startsWith('--resume c-uuid --settings ')).toBe(true)
    expect(argv).not.toContain('--add-dir')
    expect(argv.endsWith('-- - read the handoff')).toBe(true)
    const evs = await events()
    expect(evs.find((e) => e.e === 'pitwall:launch')).toMatchObject({ mode: 'resume', prompt: true })
    expect(evs.map((e) => e.e)).toContain('pitwall:prompt-pending')
    expect(evs.find((e) => e.e === 'Stop')?.msg).toBe('echo: - read the handoff')
  })

  test('the agent is the session\'s own: PITWALL_AGENT inherited from a Codex session never turns a Claude session into Codex', async () => {
    t.env.PITWALL_AGENT = 'codex'
    await setup({ agent: 'claude' })
    await start()
    await waitCapture('STUB CLAUDE READY')
    expect(await logLines()).toEqual([])
  })
})
