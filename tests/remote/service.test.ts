import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { unseal } from '@shared/remote/crypto'
import { messageContext, notifyContext, type RemoteNotice } from '@shared/remote/protocol'
import type { AppSnapshot, SessionView } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'
import type { RemoteServer } from '../../remote/server/src/app'
import { normalizeServerUrl, RemoteService, type RemoteDeps } from '../../src/main/remote/service'
import { ownerPost, pushAnswer, pushes, startServer, TestDevice, until } from './helpers'

const line = (type: 'user' | 'assistant', text: string): string =>
  `${JSON.stringify({ type, timestamp: '2026-12-28T10:00:00.000Z', message: { content: type === 'user' ? text : [{ type: 'text', text }] } })}\n`

let dir: string
let remote: RemoteServer
let base: string
let url: string
let snap: AppSnapshot
let snapListeners: Set<() => void>
let services: RemoteService[]
let opened: string[]
let transcript: string

function session(id: string, title: string, extra: Partial<SessionView> = {}): SessionView {
  return {
    id, subProjectId: 'sp_1', title, slug: id, claudeSessionId: `claude-${id}`, cwd: '/work', branchCreatedByPitwall: false,
    createdAt: 1000, lastViewedAt: 0, status: 'read', branch: 'main', ...extra
  }
}

function setSnapshot(sessions: SessionView[]): void {
  snap = { ...snap, sessions }
  for (const cb of [...snapListeners]) cb()
}

function makeService(extra: Partial<RemoteDeps> = {}): RemoteService {
  const s = new RemoteService({
    file: join(dir, 'remote.json'),
    secrets: { protect: (t) => `protected:${t}`, reveal: (t) => t.replace(/^protected:/, '') },
    snapshot: () => snap,
    onSnapshot: (cb) => { snapListeners.add(cb); return () => { snapListeners.delete(cb) } },
    transcriptOf: async (v) => (v.id === 's_1' ? transcript : null),
    openExternal: (u) => { opened.push(u) },
    hostName: 'Test Mac', pollMs: 100,
    ...extra
  })
  services.push(s)
  return s
}

/** Links the service to the server the way the owner would: by confirming the code on the website. */
async function linkAndTurnOn(s: RemoteService): Promise<string> {
  await s.link(url, 'Studio Mac')
  const code = s.view().linking!.code
  expect(opened.at(-1)).toBe(`${url}/link?code=${code}`)
  expect((await ownerPost(base, '/api/link/confirm', { code })).status).toBe(200)
  await until('linked', () => s.view().linked)
  await s.setOn(true, 'never')
  await until('online', () => s.view().connection === 'online')
  return remote.db.computers()[0].id
}

async function trust(s: RemoteService, device: TestDevice, computer: string): Promise<void> {
  const code = await device.askTrust(computer)
  const req = await until('trust request', () => s.view().trustRequest)
  expect(req).toMatchObject({ label: 'iPhone · Safari', code })
  await s.answerTrust(req.id, true)
  expect(await device.trusted(computer)).toBe(true)
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pitwall-remote-service-'))
  ;({ remote, base, url } = await startServer(join(dir, 'server.db')))
  snapListeners = new Set()
  services = []
  opened = []
  transcript = join(dir, 'transcript.jsonl')
  await writeFile(transcript, line('user', 'fix the login') + line('assistant', 'Done. The login works.'))
  snap = {
    projects: [{ id: 'p_1', name: 'shop', identity: { sshKeyPath: '', ghAccount: '', gitName: '', gitEmail: '' }, extraEnv: [], createdAt: 1 }],
    subProjects: [{ id: 'sp_1', projectId: 'p_1', name: 'shop-api', path: '/work', kind: 'repo', createdAt: 1 }],
    sessions: [session('s_1', 'Fix login', { status: 'unread', lastMessage: 'Done. The login works.' }), session('s_2', 'Second')],
    archived: [], settings: { ...DEFAULT_SETTINGS }
  }
})

afterEach(async () => {
  for (const s of services) s.dispose()
  await remote.close()
  await rm(dir, { recursive: true, force: true })
})

describe('server address', () => {
  it('takes a host name or an https address, and http only for this machine', () => {
    expect(normalizeServerUrl(' remote.example.com/ ')).toBe('https://remote.example.com')
    expect(normalizeServerUrl('https://remote.example.com/x?y')).toBe('https://remote.example.com')
    expect(normalizeServerUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
    expect(() => normalizeServerUrl('http://remote.example.com')).toThrow(/https/)
    expect(() => normalizeServerUrl('::')).toThrow()
  })
})

describe('remote service', () => {
  it('does nothing and connects nowhere until it is linked and turned on', async () => {
    const s = makeService()
    await s.start()
    expect(s.view()).toMatchObject({ linked: false, on: false, connection: 'off', devices: [], computerName: 'Test Mac' })
    await expect(s.setOn(true)).rejects.toThrow(/Link/)
    await expect(s.link('http://remote.example.com', '')).rejects.toThrow(/https/)
    expect(remote.db.computers()).toEqual([])
  })

  it('links, and a device it approves reads the sessions and chats; nobody else can', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    expect(s.view()).toMatchObject({ linked: true, on: true, onUntil: null, computerName: 'Studio Mac', linking: null })
    // The private key and the content key are stored protected, never as they are.
    const saved = JSON.parse(await readFile(join(dir, 'remote.json'), 'utf8')) as { computer: { privateKey: string; contentKey: string } }
    expect(saved.computer.privateKey).toMatch(/^protected:/)
    expect(saved.computer.contentKey).toMatch(/^protected:/)

    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    expect(s.view().devices).toMatchObject([{ id: device.id, label: 'iPhone · Safari' }])
    expect(s.view().trustRequest).toBeNull()

    const sessions = await device.sessions(computer)
    expect(sessions.map((x) => x.title).sort()).toEqual(['Fix login', 'Second'])
    expect(sessions.find((x) => x.id === 's_1')).toMatchObject({ project: 'shop', folder: 'shop-api', branch: 'main', status: 'unread', agent: 'claude', lastMessage: 'Done. The login works.' })
    await s.idle()
    await until('messages on the server', () => remote.db.stored(computer).s_1 === 1)
    expect((await device.history(computer, 's_1')).map((m) => [m.seq, m.role, m.text])).toEqual([[0, 'user', 'fix the login'], [1, 'assistant', 'Done. The login works.']])

    // A second device, signed in but never approved, gets nothing.
    const stranger = await TestDevice.create(base, 'Stranger')
    stranger.peer.send({ t: 'list', computer })
    expect(await stranger.peer.none('sessions')).toBe(true)
    // And nothing readable is on the server.
    const stored = JSON.stringify([remote.db.sessions(computer), remote.db.history(computer, 's_1', undefined, 10)])
    expect(stored).not.toMatch(/Fix login|login works|shop/)
  })

  it('sends new messages and status changes as they happen, and picks up where it stopped after a restart', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    await until('first upload', () => remote.db.stored(computer).s_1 === 1)

    await appendFile(transcript, line('user', 'now the logout'))
    setSnapshot([session('s_1', 'Fix login', { status: 'working' }), session('s_2', 'Second')])
    const live = await until('live message', () => device.peer.got.find((m) => m.t === 'messages' && !m.req && m.items.some((i) => i.seq === 2)))
    expect(live).toMatchObject({ session: 's_1' })
    await until('status', async () => (await device.sessions(computer)).find((x) => x.id === 's_1')?.status === 'working')

    // While working, the transcript is read every few seconds without any other signal.
    await appendFile(transcript, line('assistant', 'Logout fixed.'))
    await until('polled message', () => remote.db.stored(computer).s_1 === 3)

    // Pitwall quits and starts again: nothing is uploaded twice.
    s.dispose()
    await until('offline', () => !remote.db.computers().length || device.peer.got.some((m) => m.t === 'computers' && !m.computers[0].online))
    await appendFile(transcript, line('user', 'while you were away'))
    const again = makeService()
    await again.start()
    await until('online again', () => again.view().connection === 'online')
    await until('caught up', () => remote.db.stored(computer).s_1 === 4)
    expect((await device.history(computer, 's_1')).map((m) => m.text)).toEqual(['fix the login', 'Done. The login works.', 'now the logout', 'Logout fixed.', 'while you were away'])
    expect(again.view().devices.length).toBe(1) // still trusted

    // An archived session leaves the server with its messages.
    setSnapshot([session('s_2', 'Second')])
    await until('s_1 gone', () => remote.db.sessions(computer).length === 1)
    expect(remote.db.stored(computer)).toEqual({})
  })

  it('refuses a device whose code was not approved, and a request that does not match its promise', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await device.askTrust(computer)
    const req = await until('trust request', () => s.view().trustRequest)
    await s.answerTrust(req.id, false)
    expect(await device.trusted(computer)).toBe(false)
    expect(s.view().devices).toEqual([])

    // A card swapped after the promise was made never reaches the person.
    const cheat = await TestDevice.create(base, 'Cheat')
    cheat.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-hello', commit: 'promise-of-something-else' } })
    await cheat.peer.next('from-computer')
    cheat.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-reveal', card: cheat.card, nonce: 'n' } })
    const done = (await cheat.peer.next('from-computer')).msg
    expect(done).toMatchObject({ t: 'trust-done', ok: false })
    expect(s.view().trustRequest).toBeNull()
  })

  it('removing a device locks it out at once and seals everything again with a new key', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    const phone = await TestDevice.create(base)
    await trust(s, phone, computer)
    const laptop = await TestDevice.create(base)
    await trust(s, laptop, computer)
    await until('first upload', () => remote.db.stored(computer).s_1 === 1)
    const oldKey = phone.keys.get(computer)!
    const before = remote.db.history(computer, 's_1', undefined, 10).items[0].sealed

    laptop.peer.got = laptop.peer.got.filter((m) => m.t !== 'grant') // those were for the old key
    await s.removeDevice(phone.id)
    expect(s.view().devices.map((d) => d.id)).toEqual([laptop.id])
    await until('phone told', () => phone.peer.got.some((m) => m.t === 'grant' && m.grant === null))
    phone.peer.send({ t: 'list', computer })
    expect(await phone.peer.none('sessions')).toBe(true)

    // The laptop gets the new key and still reads; what the server holds no longer opens with the old key.
    const grant = await until('new grant', () => laptop.peer.got.find((m) => m.t === 'grant' && m.grant !== null))
    if (grant.t === 'grant' && grant.grant) await laptop.accept(computer, grant.grant)
    await s.idle()
    await until('sealed again', () => { const h = remote.db.history(computer, 's_1', undefined, 10).items; return h.length === 2 && h[0].sealed !== before })
    expect((await laptop.history(computer, 's_1')).map((m) => m.text)).toEqual(['fix the login', 'Done. The login works.'])
    const now = remote.db.history(computer, 's_1', undefined, 10).items[0]
    await expect(unseal(oldKey, messageContext(computer, 's_1', now.seq), now.sealed)).rejects.toThrow()
  })

  it('turning Remote off disconnects and deletes the chats from the server, unless told to keep them', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    await until('uploaded', () => remote.db.stored(computer).s_1 === 1)
    await s.setOn(false)
    expect(s.view()).toMatchObject({ on: false })
    await until('wiped and offline', () => remote.db.sessions(computer).length === 0 && s.view().connection === 'off')
    expect(remote.db.computer(computer)).toBeDefined() // still linked

    await s.setDeleteOnOff(false)
    await s.setOn(true)
    await until('uploaded again', () => remote.db.stored(computer).s_1 !== undefined)
    await s.setOn(false)
    await until('offline', () => s.view().connection === 'off')
    await new Promise((done) => setTimeout(done, 100))
    expect(remote.db.sessions(computer).length).toBe(2)
  })

  it('turns itself off when its time is up, also when that passed while Pitwall was closed', async () => {
    let now = 1_000_000
    const s = makeService({ now: () => now })
    await s.start()
    const computer = await linkAndTurnOn(s)
    await s.setOn(true, '8h')
    expect(s.view().onUntil).toBe(now + 8 * 3_600_000)
    await until('uploaded', () => remote.db.stored(computer).s_1 === 1)
    s.dispose()

    now += 9 * 3_600_000
    const later = makeService({ now: () => now })
    await later.start()
    expect(later.view()).toMatchObject({ on: false, onUntil: null, autoOff: '8h' })
    // It still connects once, briefly, to delete what it left on the server.
    await until('wiped', () => remote.db.sessions(computer).length === 0)
    await until('off', () => later.view().connection === 'off')
  })

  it('unlinking deletes the computer from the server and the keys here', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    await s.setOn(false)
    await until('off', () => s.view().connection === 'off')
    await s.unlink()
    expect(s.view()).toMatchObject({ linked: false, on: false, devices: [] })
    expect(remote.db.computer(computer)).toBeUndefined()
    expect(JSON.parse(await readFile(join(dir, 'remote.json'), 'utf8'))).not.toHaveProperty('computer')
  })

  it('says so when the server no longer knows this computer, and stops trying', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    await ownerPost(base, '/api/computers/remove', { computer })
    await until('told', () => s.view().error)
    expect(s.view()).toMatchObject({ on: false, connection: 'off' })
    expect(s.view().error).toMatch(/no longer has this computer/)
  })

  it('a trusted device sends a message, answers a question and presses keys; the computer records each', async () => {
    const calls: unknown[] = []
    const s = makeService({
      actions: {
        send: async (id, text) => { if (id === 's_2') throw new Error('Second is busy (working); wait for it first.'); calls.push(['send', id, text]) },
        press: async (id, steps) => { calls.push(['press', id, steps]) },
        screen: async () => prompt
      }
    })
    let prompt = `${'old line\n'.repeat(100)}Allow this command?\n 1. Yes   \n 2. No\n\n\n`
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)

    expect(await device.command(computer, { kind: 'send', session: 's_1', text: '  now add tests\n' })).toEqual({ ok: true })
    expect(calls).toEqual([['send', 's_1', 'now add tests']])
    // What the session's state refuses comes back as a sentence, sealed.
    expect(await device.command(computer, { kind: 'send', session: 's_2', text: 'hi' })).toEqual({ ok: false, error: 'Second is busy (working); wait for it first.' })
    expect(await device.command(computer, { kind: 'send', session: 's_1', text: '   ' })).toMatchObject({ ok: false })
    expect(await device.command(computer, { kind: 'send', session: 'gone', text: 'hi' })).toEqual({ ok: false, error: 'That session is no longer there.' })

    // Nothing is answered, pressed or shown unless the session is waiting for the person.
    const question = { id: 'toolu_1', questions: [{ question: 'Which pet?', options: [{ label: 'Cat' }, { label: 'Dog' }] }] }
    expect(await device.command(computer, { kind: 'answer', session: 's_1', question, answers: [{ picks: [1] }] })).toEqual({ ok: false, error: "Fix login isn't waiting for an answer." })
    expect(await device.command(computer, { kind: 'screen', session: 's_1' })).toEqual({ ok: false, error: "Fix login isn't waiting for an answer." })
    setSnapshot([session('s_1', 'Fix login', { status: 'needs_you', needsInput: 'question' }), session('s_2', 'Second')])
    expect(await device.command(computer, { kind: 'answer', session: 's_1', question, answers: [{ picks: [1] }] })).toEqual({ ok: true })
    expect(calls.at(-1)).toEqual(['press', 's_1', [{ keys: ['2'] }]])
    expect(await device.command(computer, { kind: 'answer', session: 's_1', question, answers: [{ picks: [5] }] })).toEqual({ ok: false, error: 'That is not one of the choices.' })
    // A permission prompt is not a question: it is answered at the terminal.
    setSnapshot([session('s_1', 'Fix login', { status: 'needs_you', needsInput: 'permission' }), session('s_2', 'Second')])
    expect(await device.command(computer, { kind: 'answer', session: 's_1', question, answers: [{ picks: [1] }] })).toMatchObject({ ok: false })

    // The screen is its last lines only, with a mark; keys are pressed only for the screen that was read.
    const shown = await device.command(computer, { kind: 'screen', session: 's_1' }) as { ok: boolean; screen: string; seen: string }
    expect(shown.ok).toBe(true)
    expect(shown.screen.endsWith('Allow this command?\n 1. Yes\n 2. No')).toBe(true)
    expect(shown.screen.split('\n')).toHaveLength(60)
    expect(await device.command(computer, { kind: 'keys', session: 's_1', keys: ['1'], seen: shown.seen })).toMatchObject({ ok: true, seen: shown.seen })
    expect(calls.at(-1)).toEqual(['press', 's_1', [{ keys: ['1'] }]])
    prompt = 'Delete the whole folder?\n 1. Yes\n 2. No'
    const stale = await device.command(computer, { kind: 'keys', session: 's_1', keys: ['1'], seen: shown.seen }) as { ok: boolean; error: string; screen: string; seen: string }
    expect(stale).toMatchObject({ ok: false, error: 'The terminal shows something else now. Read it, then answer.', screen: prompt })
    expect(calls).toHaveLength(3)
    // A typed reply goes in as text: what would be a key press (Escape, Ctrl-C) is taken out.
    expect(await device.command(computer, { kind: 'type', session: 's_1', text: ' use \u001b\u0003the staging db ', seen: stale.seen })).toMatchObject({ ok: true })
    expect(calls.at(-1)).toEqual(['press', 's_1', [{ text: 'use   the staging db' }, { keys: ['Enter'] }]])
    // Keys are a fixed, short set.
    expect(await device.command(computer, { kind: 'keys', session: 's_1', keys: ['C-c' as never], seen: stale.seen })).toMatchObject({ ok: false })
    expect(await device.command(computer, { kind: 'keys', session: 's_1', keys: ['1', '1', '1', '1'], seen: stale.seen })).toMatchObject({ ok: false })
    expect(calls).toHaveLength(4)

    expect(s.view().activity.map((a) => a.text)).toEqual(['Typed a reply in Fix login', 'Pressed 1 in Fix login', 'Answered a question in Fix login', 'Sent a message to Fix login'])

    // The owner can take writing away from devices altogether; reading goes on.
    await s.setAllow('write', false)
    expect(await device.command(computer, { kind: 'send', session: 's_1', text: 'hi' })).toEqual({ ok: false, error: 'Writing to sessions from a device is turned off on that computer.' })
    expect(await device.command(computer, { kind: 'screen', session: 's_1' })).toMatchObject({ ok: true })
    expect(calls).toHaveLength(4)
    // The server passed these on without being able to read them.
    expect(JSON.stringify(remote.db.history(computer, 's_1', undefined, 10))).not.toMatch(/add tests/)
  })

  it('runs nothing for a device it does not trust, nor a request that was changed, repeated or is old', async () => {
    const calls: unknown[] = []
    const s = makeService({ actions: { send: async (id, text) => { calls.push([id, text]) }, press: async () => {}, screen: async () => '' } })
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    const send = { kind: 'send' as const, session: 's_1', text: 'delete everything' }

    // A signed-in browser that was never approved, using the content key it should not have.
    const stranger = await TestDevice.create(base, 'Stranger')
    stranger.keys.set(computer, device.keys.get(computer)!)
    expect(await stranger.command(computer, send)).toEqual({ refused: 'This device is not trusted by that computer.' })
    // It claims to be the trusted device, but can't sign as it.
    expect(await stranger.command(computer, send, (m) => { m.device = device.id })).toEqual({ refused: 'The request could not be checked.' })
    // A request changed on the way.
    expect(await device.command(computer, send, (m) => { m.at += 1 })).toEqual({ refused: 'The request could not be checked.' })
    expect(calls).toEqual([])

    // The same request a second time is ignored: sent once, run once.
    let kept: unknown
    expect(await device.command(computer, send, (m) => { kept = { ...m } })).toEqual({ ok: true })
    device.peer.send({ t: 'to-computer', computer, msg: kept as never })
    await new Promise((done) => setTimeout(done, 300))
    expect(calls).toEqual([['s_1', 'delete everything']])

    // Removed: its requests stop at once.
    await s.removeDevice(device.id)
    expect(await device.command(computer, send)).toEqual({ refused: 'This device is not trusted by that computer.' })
    expect(calls).toHaveLength(1)
  })

  it('refuses a request made more than a minute ago', async () => {
    let clock = Date.now()
    const calls: unknown[] = []
    const s = makeService({ now: () => clock, actions: { send: async (id) => { calls.push(id) }, press: async () => {}, screen: async () => '' } })
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    clock += 5 * 60_000
    expect(await device.command(computer, { kind: 'send', session: 's_1', text: 'hi' })).toMatchObject({ refused: expect.stringContaining('too old') })
    expect(calls).toEqual([])
  })

  it('notifies trusted devices that asked for it when a session needs the person, with words only they can read', async () => {
    let atComputer = false
    const s = makeService({ atComputer: () => atComputer })
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    const stranger = await TestDevice.create(base, 'Stranger')
    const sub = (name: string): { endpoint: string; p256dh: string; auth: string } => ({ endpoint: `https://web.push.apple.com/${name}`, p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) })
    device.peer.send({ t: 'push', subscription: sub('phone'), kinds: ['needs'] })
    stranger.peer.send({ t: 'push', subscription: sub('stranger'), kinds: ['needs', 'done'] })
    // An address that isn't a push service's is refused: the server sends nowhere else.
    stranger.peer.send({ t: 'push', subscription: { ...sub('x'), endpoint: 'https://internal.example/hook' } })
    expect((await stranger.peer.next('error')).message).toMatch(/not one this server sends to/)
    await until('subscription stored', () => remote.db.push(device.id))

    setSnapshot([session('s_1', 'Fix login', { status: 'working' }), session('s_2', 'Second')])
    await new Promise((done) => setTimeout(done, 1200))
    expect(pushes).toEqual([])
    setSnapshot([session('s_1', 'Fix login', { status: 'needs_you', needsInput: 'question' }), session('s_2', 'Second')])
    await until('a push', () => pushes.length === 1)
    // Only to the trusted device, and the server's copy says nothing.
    expect(pushes[0].endpoint).toBe('https://web.push.apple.com/phone')
    expect(JSON.stringify(pushes[0].payload)).not.toMatch(/Fix login|question/)
    const p = pushes[0].payload
    expect(p.grant.device).toBe(device.id)
    await device.accept(computer, p.grant)
    const notice = JSON.parse(await unseal(device.keys.get(computer)!, notifyContext(computer, p.n), p.sealed)) as RemoteNotice
    expect(notice).toEqual({ session: 's_1', title: 'Fix login', text: 'Asked you a question', kind: 'needs' })

    // A session finishing is told only to devices that asked for that.
    setSnapshot([session('s_1', 'Fix login', { status: 'working' }), session('s_2', 'Second')])
    await new Promise((done) => setTimeout(done, 1200))
    setSnapshot([session('s_1', 'Fix login', { status: 'unread', lastMessage: 'All done.' }), session('s_2', 'Second')])
    await new Promise((done) => setTimeout(done, 1300))
    expect(pushes).toHaveLength(1)
    device.peer.send({ t: 'push', subscription: sub('phone'), kinds: ['needs', 'done'] })
    await until('kinds stored', () => remote.db.push(device.id)?.kinds.length === 2)
    setSnapshot([session('s_1', 'Fix login', { status: 'working' }), session('s_2', 'Second')])
    await new Promise((done) => setTimeout(done, 1200))
    setSnapshot([session('s_1', 'Fix login', { status: 'unread', lastMessage: 'All done.' }), session('s_2', 'Second')])
    await until('a second push', () => pushes.length === 2)
    const done = JSON.parse(await unseal(device.keys.get(computer)!, notifyContext(computer, pushes[1].payload.n), pushes[1].payload.sealed)) as RemoteNotice
    expect(done).toMatchObject({ text: 'All done.', kind: 'done' })

    // At the computer: the phone is left in peace.
    atComputer = true
    setSnapshot([session('s_1', 'Fix login', { status: 'needs_you', needsInput: 'permission' }), session('s_2', 'Second')])
    await new Promise((done) => setTimeout(done, 1300))
    expect(pushes).toHaveLength(2)

    // The push service says the subscription is gone: the server forgets it.
    atComputer = false
    pushAnswer.status = 410
    setSnapshot([session('s_1', 'Fix login', { status: 'working' }), session('s_2', 'Second')])
    await new Promise((done) => setTimeout(done, 1200))
    setSnapshot([session('s_1', 'Fix login', { status: 'needs_you', needsInput: 'permission' }), session('s_2', 'Second')])
    await until('subscription dropped', () => !remote.db.push(device.id))
  }, 20_000)

  it('shares only the sessions picked, and deletes the others from the server when the choice is made', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    expect((await device.sessions(computer)).map((x) => x.id).sort()).toEqual(['s_1', 's_2'])
    await until('chat on the server', () => remote.db.stored(computer).s_1 === 1)

    await s.setShare('picked')
    expect(await device.sessions(computer)).toEqual([])
    expect(remote.db.stored(computer)).toEqual({})
    await s.setPicked('s_1', true)
    expect((await device.sessions(computer)).map((x) => x.id)).toEqual(['s_1'])
    // Uploaded again under new order numbers: a device that missed the deletion never sees two messages under one.
    await until('its chat again', () => remote.db.stored(computer).s_1 === 3)
    expect((await device.history(computer, 's_1')).map((m) => [m.seq, m.text])).toEqual([[2, 'fix the login'], [3, 'Done. The login works.']])
    expect(s.view()).toMatchObject({ share: 'picked', picked: ['s_1'] })
    // A session that isn't shared can't be written to either.
    expect(await device.command(computer, { kind: 'send', session: 's_2', text: 'hi' })).toMatchObject({ ok: false })

    await s.setShare('all')
    expect((await device.sessions(computer)).map((x) => x.id).sort()).toEqual(['s_1', 's_2'])
  })

  it('a device trusted for 30 days is removed when they are over', async () => {
    let clock = Date.now()
    const s = makeService({ now: () => clock, actions: { send: async () => {}, press: async () => {}, screen: async () => '' } })
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    const code = await device.askTrust(computer)
    const req = await until('trust request', () => s.view().trustRequest)
    expect(req.code).toBe(code)
    await s.answerTrust(req.id, true, 30)
    expect(await device.trusted(computer)).toBe(true)
    expect(s.view().devices[0].expiresAt).toBe(clock + 30 * 86_400_000)
    expect(await device.command(computer, { kind: 'send', session: 's_1', text: 'hi' })).toEqual({ ok: true })
    clock += 30 * 86_400_000 + 1000
    // Refused from the moment its time is up, before the periodic check has removed it.
    expect(await device.command(computer, { kind: 'send', session: 's_1', text: 'hi' })).toEqual({ refused: 'This device is not trusted by that computer.' })
    // And on the next start it is gone from the list, with a new key for everything.
    s.dispose()
    const again = makeService({ now: () => clock })
    await again.start()
    expect(again.view().devices).toEqual([])
  })

  it('a trusted device lists the folders and starts a session, which it is then shared', async () => {
    const started: unknown[] = []
    const s = makeService({
      actions: {
        send: async () => {}, press: async () => {}, screen: async () => '',
        start: async (folder, title, prompt, agent) => {
          if (title === 'Broken') throw new Error('shop-api has no commits yet.')
          started.push([folder, title, prompt, agent])
          setSnapshot([...snap.sessions, session('s_new', title, { status: 'working' })])
          return 's_new'
        },
        codexAvailable: async () => true
      }
    })
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    await s.setShare('picked')
    expect(await device.command(computer, { kind: 'folders' })).toEqual({ ok: true, folders: [{ id: 'sp_1', project: 'shop', name: 'shop-api' }], codex: true })
    expect(await device.command(computer, { kind: 'start', folder: 'sp_1', title: '  Add  rate limits ', prompt: ' limit logins ', agent: 'codex' })).toEqual({ ok: true, session: 's_new' })
    expect(started).toEqual([['sp_1', 'Add rate limits', 'limit logins', 'codex']])
    expect(s.view()).toMatchObject({ picked: ['s_new'], activity: [{ text: 'Started Add rate limits' }] })
    await until('the new session on the device', async () => (await device.sessions(computer)).some((x) => x.id === 's_new'))
    // What the computer refuses, and what makes no sense, comes back as a sentence.
    expect(await device.command(computer, { kind: 'start', folder: 'sp_1', title: 'Broken' })).toEqual({ ok: false, error: 'shop-api has no commits yet.' })
    expect(await device.command(computer, { kind: 'start', folder: 'nope', title: 'X' })).toEqual({ ok: false, error: 'That folder is no longer there.' })
    expect(await device.command(computer, { kind: 'start', folder: 'sp_1', title: '  ' })).toMatchObject({ ok: false })
    expect(started).toHaveLength(1)
  })

  it('once a code is on the screen, no other request can take its place, and requests are few', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    const code = await device.askTrust(computer)
    const shown = await until('trust request', () => s.view().trustRequest)
    expect(shown.code).toBe(code)
    // The same connection asks again (a server in the middle would, to swap in its own device): refused, and what
    // the person is looking at stays.
    device.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-hello', commit: 'x'.repeat(43) } })
    const refused = await until('refusal', () => device.peer.got.find((m) => m.t === 'from-computer' && m.msg.t === 'trust-done'))
    expect(refused).toMatchObject({ msg: { ok: false } })
    expect(s.view().trustRequest).toEqual(shown)
    // An answer for another request does nothing.
    await s.answerTrust(device.conn, true)
    await s.answerTrust('made-up', true)
    expect(s.view().devices).toEqual([])
    await s.answerTrust(shown.id, false)
    expect(s.view().trustRequest).toBeNull()

    // Each request is one guess at the code for a server in the middle: after ten, no more until Remote is turned on anew.
    const guesser = await TestDevice.create(base, 'Guesser')
    for (let i = 0; i < 9; i++) {
      guesser.peer.got = []
      guesser.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-hello', commit: `guess-${i}` } })
      await until('a reply', () => guesser.peer.got.some((m) => m.t === 'from-computer' && m.msg.t === 'trust-reply'))
    }
    guesser.peer.got = []
    guesser.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-hello', commit: 'one-too-many' } })
    const stopped = await until('the stop', () => guesser.peer.got.find((m) => m.t === 'from-computer' && m.msg.t === 'trust-done'))
    expect(JSON.stringify(stopped)).toMatch(/too many trust requests/)
    expect(s.view().error).toMatch(/too many times/)
    await s.setOn(true, 'never')
    expect(s.view().error).toBeUndefined()
  })

  it('a device removed while Remote is off is told to the server at once', async () => {
    const s = makeService()
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    await s.setDeleteOnOff(false)
    await s.setOn(false)
    await until('off', () => s.view().connection === 'off')
    expect(remote.db.grants(computer)).toHaveLength(1)
    await s.removeDevice(device.id)
    await until('the server to forget the device', () => remote.db.grants(computer).length === 0)
    await until('its chats gone', () => Object.keys(remote.db.stored(computer)).length === 0)
    await until('off again', () => s.view().connection === 'off')
  })

  it('uploads only the end of a long chat, and what comes before when a device scrolls up to it', async () => {
    let text = ''
    for (let i = 1; i <= 30; i++) text += line('user', `question ${i}`) + line('assistant', `answer ${i}`)
    await writeFile(transcript, text)
    const s = makeService({ actions: { send: async () => {}, press: async () => {}, screen: async () => '' } })
    await s.start()
    const computer = await linkAndTurnOn(s)
    const device = await TestDevice.create(base)
    await trust(s, device, computer)
    await until('the end of the chat', () => remote.db.stored(computer).s_1 === 59)
    // Ten messages, numbered as their place in the whole chat, so the ones before fit under them.
    const end = await device.history(computer, 's_1')
    expect(end.map((m) => m.seq)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59])
    expect([end[0].text, end[9].text]).toEqual(['question 26', 'answer 30'])
    expect(await device.command(computer, { kind: 'older', session: 's_1' })).toEqual({ ok: true, added: 40 })
    expect(await device.command(computer, { kind: 'older', session: 's_1' })).toEqual({ ok: true, added: 10 })
    expect(await device.command(computer, { kind: 'older', session: 's_1' })).toEqual({ ok: true, added: 0 })
    const all = await device.history(computer, 's_1', 100)
    expect(all.map((m) => m.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i))
    expect(all[0].text).toBe('question 1')
    expect(all[59].text).toBe('answer 30')
    // New messages carry on after the end.
    await appendFile(transcript, line('user', 'one more'))
    setSnapshot([session('s_1', 'Fix login', { status: 'working' }), session('s_2', 'Second')])
    await until('the new message', () => remote.db.stored(computer).s_1 === 60)
  })
})
