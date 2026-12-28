import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createRemoteServer, type RemoteServer } from '../../remote/server/src/app'
import {
  deviceIdOf, exportPublic, generateAgreementKey, generateSigningKey, newContentKey, seal, sign, unseal, unwrapContentKey, wrapContentKey,
  type KeyPair
} from '@shared/remote/crypto'
import {
  computerAuthFields, deviceAuthFields, keyContext, keyGrantFields, messageContext, sessionContext,
  type BrowserToServer, type ComputerToServer, type KeyGrant, type LinkPoll, type LinkStarted, type ServerToBrowser, type ServerToComputer
} from '@shared/remote/protocol'

const ORIGIN = 'http://remote.test'
const LOGIN = 'test-login-token'

/** A socket whose messages can be awaited one kind at a time. */
class Peer<In extends { t: string }, Out> {
  private got: In[] = []
  private waiting: (() => void)[] = []
  closed: Promise<number>
  constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => { this.got.push(JSON.parse(String(d)) as In); for (const w of this.waiting.splice(0)) w() })
    this.closed = new Promise((done) => ws.on('close', (code) => done(code)))
  }
  send(m: Out): void { this.ws.send(JSON.stringify(m)) }
  async next<T extends In['t']>(t: T, timeoutMs = 3000): Promise<Extract<In, { t: T }>> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const i = this.got.findIndex((m) => m.t === t)
      if (i >= 0) return this.got.splice(i, 1)[0] as Extract<In, { t: T }>
      if (Date.now() > until) throw new Error(`no '${t}' message; have: ${this.got.map((m) => m.t).join(', ')}`)
      await new Promise<void>((done) => { this.waiting.push(done); setTimeout(done, 50) })
    }
  }
  /** True when no message of that kind arrives for a moment. */
  async none(t: In['t'], ms = 150): Promise<boolean> {
    await new Promise((done) => setTimeout(done, ms))
    return !this.got.some((m) => m.t === t)
  }
}

let dir: string
let remote: RemoteServer
let base: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pitwall-remote-'))
  remote = createRemoteServer({ dbFile: join(dir, 'remote.db'), origin: ORIGIN })
  await new Promise<void>((done) => remote.server.listen(0, '127.0.0.1', done))
  base = `127.0.0.1:${(remote.server.address() as AddressInfo).port}`
  // The owner exists and is signed in (passkeys need a browser; the website's own tests cover them).
  remote.db.addPasskey({ id: 'k', publicKey: new Uint8Array([1]), counter: 0, transports: [] })
  remote.db.addLogin(createHash('sha256').update(LOGIN).digest('hex'), Date.now() + 60_000)
})

afterEach(async () => {
  await remote.close()
  await rm(dir, { recursive: true, force: true })
})

const post = async (path: string, body: unknown, signedIn = false): Promise<{ status: number; json: Record<string, unknown> }> => {
  const r = await fetch(`http://${base}${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(signedIn ? { Cookie: `pr_login=${LOGIN}`, Origin: ORIGIN } : {}) }
  })
  return { status: r.status, json: await r.json() as Record<string, unknown> }
}

async function linkComputer(name = 'Studio Mac'): Promise<{ id: string; keys: KeyPair; publicKey: string }> {
  const keys = await generateSigningKey(true)
  const publicKey = await exportPublic(keys.publicKey)
  const started = (await post('/api/link/start', { name, publicKey })).json as unknown as LinkStarted
  expect(started.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  const poll = async (): Promise<LinkPoll> => (await fetch(`http://${base}/api/link/poll?link=${started.link}&secret=${started.secret}`)).json() as Promise<LinkPoll>
  expect(await poll()).toEqual({ status: 'waiting' })
  expect((await post('/api/link/info', { code: started.code.toLowerCase() }, true)).json).toEqual({ name })
  expect((await post('/api/link/confirm', { code: started.code }, true)).status).toBe(200)
  const done = await poll()
  if (done.status !== 'linked') throw new Error('not linked')
  return { id: done.computer, keys, publicKey }
}

async function connectComputer(c: { id: string; keys: KeyPair }): Promise<Peer<ServerToComputer, ComputerToServer>> {
  const peer = new Peer<ServerToComputer, ComputerToServer>(new WebSocket(`ws://${base}/ws/computer`))
  const { nonce } = await peer.next('challenge')
  peer.send({ t: 'auth', computer: c.id, signature: await sign(c.keys.privateKey, computerAuthFields(c.id, nonce)) })
  return peer
}

interface Device { sign: KeyPair; agree: KeyPair; signPublic: string; agreementPublic: string; id: string }
async function newDevice(): Promise<Device> {
  const s = await generateSigningKey(false)
  const a = await generateAgreementKey(false)
  const signPublic = await exportPublic(s.publicKey)
  const agreementPublic = await exportPublic(a.publicKey)
  return { sign: s, agree: a, signPublic, agreementPublic, id: await deviceIdOf(signPublic, agreementPublic) }
}

async function connectBrowser(device?: Device): Promise<{ peer: Peer<ServerToBrowser, BrowserToServer>; conn: string }> {
  const peer = new Peer<ServerToBrowser, BrowserToServer>(new WebSocket(`ws://${base}/ws/browser`, { headers: { Cookie: `pr_login=${LOGIN}`, Origin: ORIGIN } }))
  const hello = await peer.next('hello')
  if (device) {
    peer.send({ t: 'device', signPublic: device.signPublic, agreementPublic: device.agreementPublic, signature: await sign(device.sign.privateKey, deviceAuthFields(hello.nonce)) })
  }
  return { peer, conn: hello.conn }
}

async function grantFor(c: { id: string; keys: KeyPair }, d: Device, key: CryptoKey): Promise<KeyGrant> {
  const wrapped = await wrapContentKey(key, d.agreementPublic, keyContext(c.id, d.id))
  return { device: d.id, wrapped, signature: await sign(c.keys.privateKey, keyGrantFields(c.id, d.id, wrapped)) }
}

describe('remote server', () => {
  it('says whether there is an owner and whether the caller is signed in', async () => {
    const get = async (cookie?: string): Promise<unknown> => (await fetch(`http://${base}/api/state`, { headers: cookie ? { Cookie: cookie } : {} })).json()
    expect(await get()).toEqual({ ownerExists: true, signedIn: false })
    expect(await get(`pr_login=${LOGIN}`)).toEqual({ ownerExists: true, signedIn: true })
    expect(await get('pr_login=wrong')).toEqual({ ownerExists: true, signedIn: false })
  })

  it('offers the setup link only while there is no owner, and registers nobody without it', async () => {
    expect(remote.setupLink()).toBeNull() // beforeEach added the owner after the server started
    const fresh = createRemoteServer({ dbFile: join(dir, 'fresh.db'), origin: ORIGIN })
    await new Promise<void>((done) => fresh.server.listen(0, '127.0.0.1', done))
    const at = `http://127.0.0.1:${(fresh.server.address() as AddressInfo).port}`
    try {
      const link = fresh.setupLink()!
      expect(link).toMatch(/^http:\/\/remote\.test\/setup#.{20,}$/)
      const ask = async (token: string): Promise<number> =>
        (await fetch(`${at}/api/passkey/options`, { method: 'POST', body: JSON.stringify({ token }) })).status
      expect(await ask('guess')).toBe(403)
      expect(await ask(link.split('#')[1])).toBe(200)
      // No owner: no computer can link.
      expect((await fetch(`${at}/api/link/start`, { method: 'POST', body: JSON.stringify({ name: 'x', publicKey: 'y' }) })).status).toBe(409)
    } finally {
      await fresh.close()
    }
  })

  it('refuses to confirm a link or open the live connection unless signed in from the website', async () => {
    expect((await post('/api/link/confirm', { code: 'AAAA-AAAA' })).status).toBe(401)
    const status = (headers: Record<string, string>): Promise<number> => new Promise((done) => {
      const ws = new WebSocket(`ws://${base}/ws/browser`, { headers })
      ws.on('unexpected-response', (_q, res) => done(res.statusCode ?? 0))
      ws.on('open', () => { ws.close(); done(101) })
      ws.on('error', () => undefined)
    })
    expect(await status({ Origin: ORIGIN })).toBe(401)
    expect(await status({ Cookie: `pr_login=${LOGIN}`, Origin: 'http://evil.test' })).toBe(403)
    expect(await status({ Cookie: `pr_login=${LOGIN}`, Origin: ORIGIN })).toBe(101)
  })

  it('lets in only a computer that signs with its linked key', async () => {
    const c = await linkComputer()
    const impostor = await generateSigningKey(true)
    const bad = await connectComputer({ id: c.id, keys: impostor })
    expect((await bad.next('error')).message).toMatch(/not linked/)
    expect(await bad.closed).toBe(4003)
    const good = await connectComputer(c)
    expect(await good.next('ready')).toEqual({ t: 'ready', stored: {} })
  })

  it('gives sealed sessions and messages only to a device the computer trusts, and keeps them unreadable itself', async () => {
    const c = await linkComputer()
    const computer = await connectComputer(c)
    await computer.next('ready')
    const key = await newContentKey()
    computer.send({ t: 'sessions', sessions: [{ id: 's_1', sealed: await seal(key, sessionContext(c.id, 's_1'), JSON.stringify({ title: 'Fix login' })) }] })
    const items = await Promise.all([0, 1, 2, 3, 4].map(async (seq) => ({ seq, at: 1000 + seq, sealed: await seal(key, messageContext(c.id, 's_1', seq), `message ${seq}`) })))
    computer.send({ t: 'messages', session: 's_1', items })

    const device = await newDevice()
    const { peer } = await connectBrowser(device)
    expect((await peer.next('device')).grants).toEqual({})
    // Signed in, key proven, but not trusted: nothing comes back.
    peer.send({ t: 'list', computer: c.id })
    expect(await peer.none('sessions')).toBe(true)
    peer.send({ t: 'history', req: 1, computer: c.id, session: 's_1', limit: 30 })
    expect((await peer.next('error')).req).toBe(1)

    computer.send({ t: 'grants', grants: [await grantFor(c, device, key)] })
    const { grant } = await peer.next('grant')
    const mine = await unwrapContentKey(device.agree.privateKey, grant!.wrapped, keyContext(c.id, device.id))

    peer.send({ t: 'list', computer: c.id })
    const { sessions } = await peer.next('sessions')
    expect(JSON.parse(await unseal(mine, sessionContext(c.id, 's_1'), sessions[0].sealed))).toEqual({ title: 'Fix login' })

    // Paging: the newest two, then the two before them.
    peer.send({ t: 'history', req: 2, computer: c.id, session: 's_1', limit: 2 })
    const newest = await peer.next('messages')
    expect(newest.items.map((m) => m.seq)).toEqual([3, 4])
    expect(newest.more).toBe(true)
    peer.send({ t: 'history', req: 3, computer: c.id, session: 's_1', limit: 3, before: 3 })
    const older = await peer.next('messages')
    expect(older.items.map((m) => m.seq)).toEqual([0, 1, 2])
    expect(older.more).toBe(false)
    expect(await unseal(mine, messageContext(c.id, 's_1', 1), older.items[1].sealed)).toBe('message 1')

    // New messages arrive live.
    computer.send({ t: 'messages', session: 's_1', items: [{ seq: 5, at: 2000, sealed: await seal(key, messageContext(c.id, 's_1', 5), 'live') }] })
    const live = await peer.next('messages')
    expect(live.req).toBeUndefined()
    expect(await unseal(mine, messageContext(c.id, 's_1', 5), live.items[0].sealed)).toBe('live')

    // Nothing readable is stored.
    const stored = JSON.stringify([remote.db.sessions(c.id), remote.db.history(c.id, 's_1', undefined, 100)])
    expect(stored).not.toMatch(/Fix login|message 1|live/)

    // Trust removed: told at once, and nothing more is handed out.
    computer.send({ t: 'grants', grants: [] })
    expect((await peer.next('grant')).grant).toBeNull()
    peer.send({ t: 'list', computer: c.id })
    expect(await peer.none('sessions')).toBe(true)
  })

  it('passes notes between a device and a computer both ways, for trusting', async () => {
    const c = await linkComputer()
    const computer = await connectComputer(c)
    await computer.next('ready')
    const { peer, conn } = await connectBrowser()
    peer.send({ t: 'to-computer', computer: c.id, msg: { t: 'trust-hello', commit: 'abc' } })
    const got = await computer.next('from-device')
    expect(got).toEqual({ t: 'from-device', conn, msg: { t: 'trust-hello', commit: 'abc' } })
    computer.send({ t: 'to-device', conn, msg: { t: 'trust-reply', computerPublic: c.publicKey, nonce: 'n' } })
    expect((await peer.next('from-computer')).msg).toEqual({ t: 'trust-reply', computerPublic: c.publicKey, nonce: 'n' })
    peer.send({ t: 'to-computer', computer: 'c_missing', msg: { t: 'trust-cancel' } })
    expect((await peer.next('error')).message).toMatch(/not online/)
  })

  it('shows computers going online and offline, and tells a returning computer what it already holds', async () => {
    const c = await linkComputer('Windows PC')
    const { peer } = await connectBrowser()
    const computer = await connectComputer(c)
    await computer.next('ready')
    const online = await peer.next('computers')
    expect(online.computers).toMatchObject([{ id: c.id, name: 'Windows PC', online: true }])
    const key = await newContentKey()
    computer.send({ t: 'sessions', sessions: [{ id: 's_1', sealed: 'x' }, { id: 's_2', sealed: 'y' }] })
    computer.send({ t: 'messages', session: 's_1', items: [{ seq: 7, at: 1, sealed: await seal(key, ['m'], 'a') }] })
    computer.send({ t: 'ping' })
    await computer.next('pong')
    computer.ws.close()
    expect((await peer.next('computers')).computers).toMatchObject([{ id: c.id, online: false }])
    const again = await connectComputer(c)
    expect((await again.next('ready')).stored).toEqual({ s_1: 7 })
    // A session left out of the list is deleted with its messages.
    again.send({ t: 'sessions', sessions: [{ id: 's_2', sealed: 'y' }] })
    again.send({ t: 'ping' })
    await again.next('pong')
    expect(remote.db.stored(c.id)).toEqual({})
    expect(remote.db.sessions(c.id).map((s) => s.id)).toEqual(['s_2'])
  })

  it('keeps only the newest 500 messages of a session, and forgets everything on wipe and unlink', async () => {
    const c = await linkComputer()
    const computer = await connectComputer(c)
    await computer.next('ready')
    computer.send({ t: 'sessions', sessions: [{ id: 's_1', sealed: 'x' }] })
    for (let from = 0; from < 510; from += 255) {
      computer.send({ t: 'messages', session: 's_1', items: Array.from({ length: 255 }, (_, i) => ({ seq: from + i, at: 1, sealed: 'm' })) })
    }
    computer.send({ t: 'messages', session: 's_unknown', items: [{ seq: 1, at: 1, sealed: 'm' }] })
    computer.send({ t: 'ping' })
    await computer.next('pong')
    const all = remote.db.history(c.id, 's_1', undefined, 1000).items
    expect([all.length, all[0].seq, all.at(-1)!.seq]).toEqual([500, 10, 509])
    expect(remote.db.history(c.id, 's_unknown', undefined, 10).items).toEqual([])

    computer.send({ t: 'wipe' })
    computer.send({ t: 'ping' })
    await computer.next('pong')
    expect(remote.db.sessions(c.id)).toEqual([])
    expect(remote.db.computer(c.id)).toBeDefined()

    computer.send({ t: 'unlink' })
    expect(await computer.closed).toBe(4001)
    expect(remote.db.computer(c.id)).toBeUndefined()
  })
})
