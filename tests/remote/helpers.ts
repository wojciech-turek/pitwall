import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import { createRemoteServer, type RemoteServer } from '../../remote/server/src/app'
import {
  b64, deviceIdOf, exportPublic, generateAgreementKey, generateSigningKey, randomBytes, seal, sign, trustCode, trustCommit, unseal, unwrapContentKey, verify,
  type DeviceCard, type KeyPair
} from '@shared/remote/crypto'
import {
  commandContext, commandFields, deviceAuthFields, keyContext, keyGrantFields, messageContext, resultContext, sessionContext,
  type BrowserToServer, type ComputerToDevice, type DeviceToComputer, type KeyGrant, type PushPayload, type RemoteCommand, type RemoteMessage, type RemoteResult,
  type RemoteSession, type ServerToBrowser
} from '@shared/remote/protocol'

export const ORIGIN = 'http://remote.test'
export const LOGIN = 'test-login-token'

export async function until<T>(what: string, fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 20))
  }
}

/** A socket whose messages can be awaited one kind at a time. */
export class Peer<In extends { t: string }, Out> {
  got: In[] = []
  private waiting: (() => void)[] = []
  closed: Promise<number>
  constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => { this.got.push(JSON.parse(String(d)) as In); for (const w of this.waiting.splice(0)) w() })
    this.closed = new Promise((done) => ws.on('close', (code) => done(code)))
  }
  send(m: Out): void { this.ws.send(JSON.stringify(m)) }
  async next<T extends In['t']>(t: T, timeoutMs = 4000): Promise<Extract<In, { t: T }>> {
    const end = Date.now() + timeoutMs
    for (;;) {
      const i = this.got.findIndex((m) => m.t === t)
      if (i >= 0) return this.got.splice(i, 1)[0] as Extract<In, { t: T }>
      if (Date.now() > end) throw new Error(`no '${t}' message; have: ${this.got.map((m) => m.t).join(', ')}`)
      await new Promise<void>((done) => { this.waiting.push(done); setTimeout(done, 50) })
    }
  }
  /** True when no message of that kind arrives for a moment. */
  async none(t: In['t'], ms = 150): Promise<boolean> {
    await new Promise((done) => setTimeout(done, ms))
    return !this.got.some((m) => m.t === t)
  }
}

/** A server with an owner who is signed in with the LOGIN cookie. */
/** Every web push the server sent (in place of the real push services). `pushStatus` is what they answer. */
export const pushes: { endpoint: string; payload: PushPayload }[] = []
export const pushAnswer = { status: 201 }

export async function startServer(dbFile: string): Promise<{ remote: RemoteServer; base: string; url: string }> {
  pushes.length = 0
  pushAnswer.status = 201
  const remote = createRemoteServer({ dbFile, origin: ORIGIN, pushSend: async (sub, payload) => { pushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) as PushPayload }); return pushAnswer.status } })
  await new Promise<void>((done) => remote.server.listen(0, '127.0.0.1', done))
  const base = `127.0.0.1:${(remote.server.address() as AddressInfo).port}`
  remote.db.addPasskey({ id: 'k', publicKey: new Uint8Array([1]), counter: 0, transports: [] })
  remote.db.addLogin(createHash('sha256').update(LOGIN).digest('hex'), Date.now() + 600_000)
  return { remote, base, url: `http://${base}` }
}

export async function ownerPost(base: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`http://${base}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Cookie: `pr_login=${LOGIN}`, Origin: ORIGIN } })
  return { status: r.status, json: await r.json() as Record<string, unknown> }
}

/** What the website does, without a browser: holds device keys, asks to be trusted, opens what it is given. */
export class TestDevice {
  peer!: Peer<ServerToBrowser, BrowserToServer>
  conn = ''
  keys = new Map<string, CryptoKey>()
  pins = new Map<string, string>()
  private req = 1
  private constructor(readonly base: string, readonly sign: KeyPair, readonly agree: KeyPair, readonly card: DeviceCard, readonly id: string) {}

  static async create(base: string, label = 'iPhone · Safari'): Promise<TestDevice> {
    const s = await generateSigningKey(false)
    const a = await generateAgreementKey(false)
    const card = { signPublic: await exportPublic(s.publicKey), agreementPublic: await exportPublic(a.publicKey), label }
    const d = new TestDevice(base, s, a, card, await deviceIdOf(card.signPublic, card.agreementPublic))
    await d.connect()
    return d
  }

  async connect(): Promise<Record<string, KeyGrant>> {
    this.peer = new Peer(new WebSocket(`ws://${this.base}/ws/browser`, { headers: { Cookie: `pr_login=${LOGIN}`, Origin: ORIGIN } }))
    const hello = await this.peer.next('hello')
    this.conn = hello.conn
    this.peer.send({ t: 'device', signPublic: this.card.signPublic, agreementPublic: this.card.agreementPublic, signature: await sign(this.sign.privateKey, deviceAuthFields(hello.nonce)) })
    const { grants } = await this.peer.next('device')
    for (const [computer, g] of Object.entries(grants)) await this.accept(computer, g)
    return grants
  }

  async accept(computer: string, g: KeyGrant): Promise<void> {
    const pin = this.pins.get(computer)
    if (!pin || !(await verify(pin, keyGrantFields(computer, this.id, g.wrapped), g.signature))) throw new Error('grant not signed by the pinned computer key')
    this.keys.set(computer, await unwrapContentKey(this.agree.privateKey, g.wrapped, keyContext(computer, this.id)))
  }

  /** Asks to be trusted; returns the code this device would show. Finish with `trusted()` once the computer answered. */
  async askTrust(computer: string): Promise<string> {
    const nonce = b64(randomBytes(24))
    this.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-hello', commit: await trustCommit(this.card, nonce) } })
    const reply = (await this.peer.next('from-computer')).msg
    if (reply.t !== 'trust-reply') throw new Error(`expected trust-reply, got ${JSON.stringify(reply)}`)
    this.pins.set(computer, reply.computerPublic)
    this.peer.send({ t: 'to-computer', computer, msg: { t: 'trust-reveal', card: this.card, nonce } })
    return trustCode(reply.computerPublic, this.card, reply.nonce, nonce)
  }

  async trusted(computer: string): Promise<boolean> {
    const done = (await this.peer.next('from-computer')).msg
    if (done.t !== 'trust-done') throw new Error('expected trust-done')
    if (done.ok) await this.accept(computer, done.grant)
    return done.ok
  }

  async sessions(computer: string): Promise<RemoteSession[]> {
    this.peer.got = this.peer.got.filter((m) => m.t !== 'sessions')
    this.peer.send({ t: 'list', computer })
    const { sessions } = await this.peer.next('sessions')
    return Promise.all(sessions.map(async (s) => JSON.parse(await unseal(this.keys.get(computer)!, sessionContext(computer, s.id), s.sealed)) as RemoteSession))
  }

  async history(computer: string, session: string, limit = 100): Promise<(RemoteMessage & { seq: number })[]> {
    const req = this.req++
    this.peer.send({ t: 'history', req, computer, session, limit })
    const got = await until('history', () => {
      const i = this.peer.got.findIndex((m) => m.t === 'messages' && m.req === req)
      return i >= 0 ? this.peer.got.splice(i, 1)[0] as Extract<ServerToBrowser, { t: 'messages' }> : null
    })
    return Promise.all(got.items.map(async (m) => ({ seq: m.seq, ...JSON.parse(await unseal(this.keys.get(computer)!, messageContext(computer, session, m.seq), m.sealed)) as RemoteMessage })))
  }

  /** Sends a command the way the website does: sealed for the computer, signed by this device. `tamper` changes what is sent. */
  async command(computer: string, command: RemoteCommand, tamper: (m: Extract<DeviceToComputer, { t: 'command' }>) => void = () => {}): Promise<RemoteResult | { refused: string }> {
    const id = b64(randomBytes(12))
    const at = Date.now()
    const sealed = await seal(this.keys.get(computer)!, commandContext(computer, this.id, id), JSON.stringify(command))
    const msg = { t: 'command' as const, device: this.id, id, at, sealed, signature: await sign(this.sign.privateKey, commandFields(computer, this.id, id, at, sealed)) }
    tamper(msg)
    this.peer.send({ t: 'to-computer', computer, msg })
    const done = await until('command result', () => {
      const i = this.peer.got.findIndex((m) => m.t === 'from-computer' && m.msg.t === 'command-done' && m.msg.id === msg.id)
      return i >= 0 ? (this.peer.got.splice(i, 1)[0] as Extract<ServerToBrowser, { t: 'from-computer' }>).msg as Extract<ComputerToDevice, { t: 'command-done' }> : null
    })
    if ('refused' in done) return { refused: done.refused }
    return JSON.parse(await unseal(this.keys.get(computer)!, resultContext(computer, this.id, id), done.sealed)) as RemoteResult
  }
}
