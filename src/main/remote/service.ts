import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  b64, deviceIdOf, exportContentKey, exportPrivate, exportPublic, generateSigningKey, importContentKey, importSigningPrivate, newContentKey,
  randomBytes, seal, sign, trustCode, trustCommit, unseal, verify, wrapContentKey, type DeviceCard
} from '@shared/remote/crypto'
import { questionKeys, type KeyStep } from '@shared/remote/answers'
import {
  commandContext, commandFields, COMMAND_TTL_MS, computerAuthFields, FIRST_UPLOAD, keyContext, OLDER_BATCH, keyGrantFields, messageContext, notifyContext, REMOTE_KEYS,
  resultContext, SEND_MAX, sessionContext, stripControl, TYPE_MAX,
  type ComputerToDevice, type ComputerToServer, type DeviceToComputer, type KeyGrant, type LinkPoll, type LinkStarted,
  type RemoteCommand, type RemoteMessage, type RemoteNotice, type RemoteResult, type RemoteSession, type SealedMessage, type ServerToComputer
} from '@shared/remote/protocol'
import { AUTO_OFF_MS, type AutoOff, type RemoteActivity, type RemoteView } from '@shared/remote/view'
import { AGENT_NAME, agentOf, type AppSnapshot, type DisplayStatus, type SessionView } from '@shared/types'
import { readNew, type ReadMark } from './transcript'

/**
 * Pitwall Remote on this computer: links it to a Remote server, and while Remote is on keeps one outbound connection
 * over which it uploads the session list and each session's chat, sealed with a key the server never has. A device
 * gets that key only when the person at this computer approves it here.
 *
 * While Remote is off there is no connection, nothing is read for upload and nothing can arrive.
 */

/** Keeps a secret readable only on this computer (Electron's safeStorage: Keychain on macOS, DPAPI on Windows). */
export interface Secrets { protect(text: string): string; reveal(text: string): string }

export interface RemoteDeps {
  /** Where the service keeps its state (the server, this computer's keys, trusted devices). */
  file: string
  secrets: Secrets
  snapshot: () => AppSnapshot
  onSnapshot: (cb: () => void) => () => void
  /** A session's agent did something: its transcript has probably grown. */
  onSessionActivity?: (cb: (sessionId: string) => void) => () => void
  /** The transcript of the session's current conversation, if it has one yet. */
  transcriptOf: (session: SessionView) => Promise<string | null>
  /**
   * What a trusted device may do in a session. Each refuses (throws a sentence for the person) when the session isn't
   * in the state for it: `send` unless the agent is idle at its prompt, `press` unless it is waiting for the person.
   */
  actions?: {
    send(sessionId: string, text: string): Promise<void>
    press(sessionId: string, steps: KeyStep[]): Promise<void>
    screen(sessionId: string): Promise<string>
    /** Starts a session in that folder; resolves to its id. Never in bypass mode: that is chosen at the computer. */
    start?(folderId: string, title: string, prompt: string | undefined, agent: 'claude' | 'codex' | undefined): Promise<string>
    codexAvailable?(): Promise<boolean>
    /** Interrupts the session's agent; refuses unless it is working. */
    stop?(sessionId: string): Promise<void>
  }
  /** The person is at this computer now (keyboard or mouse used in the last minute): their phone is left in peace. */
  atComputer?: () => boolean
  openExternal: (url: string) => void
  hostName: string
  log?: (line: string) => void
  /** Test seams. */
  now?: () => number
  pollMs?: number
  flushMs?: number
}

interface TrustedDevice { id: string; signPublic: string; agreementPublic: string; label: string; addedAt: number; expiresAt?: number }
/** `first`: the order number of the oldest message uploaded; `before`: how many messages the transcript has before it. */
interface Upload extends ReadMark { seq: number; first?: number; before?: number }
interface Computer { id: string; name: string; publicKey: string; privateKey: string; contentKey: string }
interface RemoteFile {
  version: 1
  serverUrl: string
  computer?: Computer
  devices: TrustedDevice[]
  on: boolean
  onUntil: number | null
  autoOff: AutoOff
  deleteOnOff: boolean
  /** The server still holds chats that must go (Remote was turned off, or the content key changed, while offline). */
  pendingWipe?: boolean
  /** How far each session's transcript has been uploaded, and the next order number. */
  uploads: Record<string, Upload>
  /**
   * No order number below this is used again, also after everything was deleted from the server: a device that was
   * asleep through that still holds old messages under their numbers, and must never see new ones under the same.
   */
  seqFloor?: number
  /** Which sessions are shared: all (also absent), or only the ones in `picked`. */
  share?: 'all' | 'picked'
  picked?: string[]
  /** What trusted devices may do besides reading (absent: allowed). */
  allowWrite?: boolean
  allowStart?: boolean
  /** What trusted devices did here, newest last. */
  activity?: RemoteActivity[]
}

const EMPTY: RemoteFile = { version: 1, serverUrl: '', devices: [], on: false, onUntil: null, autoOff: '8h', deleteOnOff: true, uploads: {} }
const BATCH_BYTES = 300 * 1024
const BATCH_ITEMS = 50
const TRUST_WAIT_MS = 3 * 60_000
const LABEL_MAX = 60
const HELLO_MAX = 10
/** Sessions a device may start in ten minutes. */
const STARTS_MAX = 6
const ACTIVITY_KEPT = 50
const SCREEN_LINES = 60

const oneLine = (s: string | undefined, max: number): string | undefined => {
  if (!s) return undefined
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line || undefined
}

/** https://host (no path); http only for this machine, where tests and a local server run. */
export function normalizeServerUrl(input: string): string {
  const text = input.trim()
  let url: URL
  try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`) } catch { throw new Error('That is not a web address.') }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('The address must start with https://')
  return url.origin
}

/** One session as the website lists it. */
export function remoteSession(s: SessionView, snap: AppSnapshot): RemoteSession {
  const sp = snap.subProjects.find((x) => x.id === s.subProjectId)
  const project = sp && snap.projects.find((p) => p.id === sp.projectId)
  return {
    id: s.id, title: s.title, project: project?.name ?? '', folder: sp?.name ?? '', branch: s.liveBranch ?? s.branch,
    status: s.status, needsInput: s.needsInput, agent: agentOf(s),
    pr: s.pr && { number: s.pr.number, state: s.pr.state, checks: s.pr.checks, url: s.pr.url },
    diff: s.diffStat, createdAt: s.createdAt, lastActivityAt: s.lastActivityAt, lastMessage: oneLine(s.lastMessage, 200),
    bypass: s.bypassPermissions || undefined, limitHit: s.limitHit || undefined, pinned: s.pinned || undefined
  }
}

export class RemoteService {
  private state: RemoteFile = structuredClone(EMPTY)
  private signKey: CryptoKey | null = null
  private contentKey: CryptoKey | null = null
  private ws: WebSocket | null = null
  private ready = false
  private connection: RemoteView['connection'] = 'off'
  private error: string | undefined
  private linking: (RemoteView['linking'] & { link: string; secret: string; cancelled?: boolean }) | null = null
  private trust: { conn: string; commit: string; nonce: string; id?: string; card?: DeviceCard; code?: string; timer: NodeJS.Timeout } | null = null
  /** Trust requests since Remote was turned on or a device was last approved. Each is one guess at the code for a server in the middle, so they are few. */
  private hellos = 0
  private startedAt = 0
  private starts: number[] = []
  private listeners = new Set<(v: RemoteView) => void>()
  private retry = 0
  /** When the server was last heard from (ms). */
  private heard = 0
  /** List updates run one after another: a slow one never overwrites what a later one sent. */
  private flushing: Promise<unknown> = Promise.resolve()
  private retryTimer: NodeJS.Timeout | null = null
  private offTimer: NodeJS.Timeout | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private pingTimer: NodeJS.Timeout | null = null
  private flushTimer: NodeJS.Timeout | null = null
  private expiryTimer: NodeJS.Timeout | null = null
  private saveChain: Promise<unknown> = Promise.resolve()
  /** Uploads run one at a time, in order. */
  private work: Promise<unknown> = Promise.resolve()
  private sent = new Map<string, string>() // session id -> what the server has of it (as JSON, before sealing)
  private dirty = new Set<string>()
  private unsubs: (() => void)[] = []
  private disposed = false
  private unlinking = false
  /** Each session's status when the list was last sent: a change from it is what a notification is about. */
  private statuses = new Map<string, DisplayStatus>()
  private noticeN = 0
  /** Commands already run (id -> when it can be forgotten): the same one is never run twice. */
  private seen = new Map<string, number>()

  constructor(private readonly d: RemoteDeps) {}

  private now(): number { return this.d.now?.() ?? Date.now() }
  private log(line: string): void { this.d.log?.(`[remote] ${line}`) }

  // ---- State ----

  async start(): Promise<void> {
    this.startedAt = this.now()
    try {
      const raw = JSON.parse(await readFile(this.d.file, 'utf8')) as Partial<RemoteFile>
      this.state = { ...structuredClone(EMPTY), ...raw, devices: raw.devices ?? [], uploads: raw.uploads ?? {} }
    } catch { /* no file yet */ }
    const c = this.state.computer
    if (c) {
      try {
        this.signKey = await importSigningPrivate(this.d.secrets.reveal(c.privateKey))
        this.contentKey = await importContentKey(this.d.secrets.reveal(c.contentKey))
      } catch (e) {
        // The keychain no longer opens them (the data folder was copied to another computer): link again.
        this.log(`keys unreadable: ${String(e)}`)
        this.state.computer = undefined
        this.state.devices = []
        this.state.on = false
      }
    }
    this.unsubs.push(this.d.onSnapshot(() => this.scheduleFlush()))
    if (this.d.onSessionActivity) this.unsubs.push(this.d.onSessionActivity((id) => this.poke(id)))
    // Agents write between hook events too: look at working sessions' transcripts every few seconds.
    await this.dropExpired()
    this.expiryTimer = setInterval(() => { void this.dropExpired() }, 5 * 60_000)
    this.pollTimer = setInterval(() => {
      // A timer doesn't count the time a computer sleeps: the clock is looked at as well.
      if (this.state.on && this.state.onUntil !== null && this.state.onUntil <= this.now()) { void this.turnOff().catch((e: unknown) => this.log(`error: ${String(e)}`)); return }
      if (!this.ready) return
      for (const s of this.d.snapshot().sessions) if (s.status === 'working') this.poke(s.id)
    }, this.d.pollMs ?? 3000)
    if (this.state.on && this.state.onUntil !== null && this.state.onUntil <= this.now()) await this.turnOff()
    else if (this.state.on) { this.armOffTimer(); this.connect() }
    else if (this.state.pendingWipe) this.connect()
  }

  dispose(): void {
    this.disposed = true
    for (const u of this.unsubs.splice(0)) u()
    for (const t of [this.retryTimer, this.offTimer, this.pollTimer, this.pingTimer, this.flushTimer, this.expiryTimer, this.trust?.timer]) if (t) clearTimeout(t)
    if (this.linking) this.linking.cancelled = true
    this.closeSocket()
  }

  private save(): Promise<void> {
    const text = JSON.stringify(this.state, null, 2)
    const run = async (): Promise<void> => {
      await mkdir(dirname(this.d.file), { recursive: true })
      await writeFile(`${this.d.file}.tmp`, text, { mode: 0o600 })
      await rename(`${this.d.file}.tmp`, this.d.file)
    }
    const r = this.saveChain.then(run)
    this.saveChain = r.catch((e: unknown) => this.log(`couldn't save: ${String(e)}`))
    return r
  }

  view(): RemoteView {
    const s = this.state
    return {
      serverUrl: s.serverUrl, linked: !!s.computer, computerName: s.computer?.name ?? this.d.hostName,
      linking: this.linking && { code: this.linking.code, url: this.linking.url, expiresAt: this.linking.expiresAt },
      on: s.on, onUntil: s.onUntil, autoOff: s.autoOff, deleteOnOff: s.deleteOnOff,
      connection: this.connection, error: this.error,
      devices: s.devices.map((d) => ({ id: d.id, label: d.label, addedAt: d.addedAt, expiresAt: d.expiresAt })),
      share: s.share ?? 'all', picked: [...(s.picked ?? [])], allowWrite: s.allowWrite !== false, allowStart: s.allowStart !== false,
      activity: [...(s.activity ?? [])].reverse(),
      trustRequest: this.trust?.card && this.trust.code && this.trust.id ? { id: this.trust.id, label: this.trust.card.label, code: this.trust.code } : null
    }
  }

  onChange(cb: (v: RemoteView) => void): () => void {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  private changed(): void {
    const v = this.view()
    for (const cb of [...this.listeners]) { try { cb(v) } catch { /* a listener's error is its own */ } }
  }

  // ---- Linking ----

  /** Starts linking this computer to the server at `serverUrl`: shows a code and opens the website to confirm it. */
  async link(serverUrl: string, name: string): Promise<void> {
    if (this.state.computer) throw new Error('This computer is already linked. Unlink it first.')
    const origin = normalizeServerUrl(serverUrl)
    const computerName = name.trim().slice(0, 80) || this.d.hostName
    if (this.linking) this.linking.cancelled = true
    const keys = await generateSigningKey(true)
    const publicKey = await exportPublic(keys.publicKey)
    let started: LinkStarted
    try {
      const r = await fetch(`${origin}/api/link/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: computerName, publicKey }) })
      const json = await r.json() as LinkStarted & { error?: string }
      if (!r.ok) throw new Error(json.error ?? `The server answered ${r.status}.`)
      started = json
    } catch (e) {
      throw new Error(e instanceof TypeError ? `Couldn't reach ${origin}. Check the address.` : (e as Error).message)
    }
    const mine = { code: started.code, url: `${origin}/link?code=${encodeURIComponent(started.code)}`, expiresAt: started.expiresAt, link: started.link, secret: started.secret, cancelled: false as boolean }
    this.linking = mine
    this.state.serverUrl = origin
    this.error = undefined
    this.changed()
    this.d.openExternal(mine.url)
    void (async () => {
      while (!mine.cancelled && !this.disposed && this.now() < mine.expiresAt) {
        await new Promise((done) => setTimeout(done, this.d.pollMs ? Math.min(this.d.pollMs, 1500) : 1500))
        if (mine.cancelled || this.disposed) return
        let poll: LinkPoll
        try {
          poll = await (await fetch(`${origin}/api/link/poll?link=${mine.link}&secret=${mine.secret}`)).json() as LinkPoll
        } catch {
          continue // the server is unreachable for a moment
        }
        if (poll.status === 'waiting') continue
        if (poll.status === 'linked') {
          const content = await newContentKey()
          this.signKey = await importSigningPrivate(await exportPrivate(keys.privateKey))
          this.contentKey = content
          this.state.computer = {
            id: poll.computer, name: computerName, publicKey,
            privateKey: this.d.secrets.protect(await exportPrivate(keys.privateKey)),
            contentKey: this.d.secrets.protect(await exportContentKey(content))
          }
          this.state.devices = []
          this.state.uploads = {}
          await this.save()
        }
        break
      }
      if (this.linking === mine) {
        this.linking = null
        if (!this.state.computer && !mine.cancelled) this.error = 'The code ran out before it was confirmed. Try again.'
        this.changed()
      }
    })()
  }

  cancelLink(): void {
    if (!this.linking) return
    this.linking.cancelled = true
    this.linking = null
    this.changed()
  }

  /** Forgets the link: the server deletes this computer and everything it stored; the keys here are deleted. */
  async unlink(): Promise<void> {
    if (!this.state.computer) return
    // Tell the server, connecting for that if need be. If it can't be reached in 5 s, the link is forgotten here all
    // the same; what the server still holds is sealed, and can be removed on the website.
    this.unlinking = true
    if (this.ready) this.send({ t: 'unlink' })
    else this.connect()
    const until = Date.now() + 5000
    while (this.ws && Date.now() < until) await new Promise((done) => setTimeout(done, 50))
    this.closeSocket()
    this.unlinking = false
    this.state = { ...structuredClone(EMPTY), serverUrl: this.state.serverUrl, autoOff: this.state.autoOff, deleteOnOff: this.state.deleteOnOff }
    this.signKey = this.contentKey = null
    this.sent.clear()
    this.connection = 'off'
    this.error = undefined
    await this.save()
    this.changed()
  }

  // ---- The switch ----

  async setOn(on: boolean, autoOff?: AutoOff): Promise<void> {
    if (autoOff && autoOff in AUTO_OFF_MS) this.state.autoOff = autoOff
    if (!on) return this.turnOff()
    if (!this.state.computer) throw new Error('Link this computer first.')
    const ms = AUTO_OFF_MS[this.state.autoOff]
    this.state.on = true
    this.state.onUntil = ms === null ? null : this.now() + ms
    this.hellos = 0
    this.error = undefined
    await this.save()
    this.armOffTimer()
    this.retry = 0
    this.connect()
    this.changed()
  }

  async setDeleteOnOff(v: boolean): Promise<void> {
    this.state.deleteOnOff = v
    await this.save()
    this.changed()
  }

  private armOffTimer(): void {
    if (this.offTimer) clearTimeout(this.offTimer)
    this.offTimer = null
    if (!this.state.on || this.state.onUntil === null) return
    // setTimeout can't wait longer than 24.8 days; this is at most a day.
    this.offTimer = setTimeout(() => { void this.turnOff().catch((e: unknown) => this.log(`error: ${String(e)}`)) }, Math.max(0, this.state.onUntil - this.now()))
  }

  private async turnOff(): Promise<void> {
    if (this.offTimer) clearTimeout(this.offTimer)
    this.offTimer = null
    const wasOn = this.state.on
    this.state.on = false
    this.state.onUntil = null
    this.dropTrustRequest('Remote was turned off on the computer.')
    if (wasOn && this.state.deleteOnOff && this.state.computer) {
      this.state.pendingWipe = true
      this.state.uploads = {}
    }
    await this.save()
    if (this.state.pendingWipe) {
      if (this.ready) this.wipeNow()
      else if (!this.ws) this.connect() // a short connection, only to delete
    }
    if (!this.state.pendingWipe) this.closeSocket()
    if (!this.ws) this.connection = 'off'
    this.changed()
  }

  private wipeNow(): void {
    this.send({ t: 'wipe' })
    this.sent.clear()
    this.state.pendingWipe = false
    void this.save()
  }

  // ---- The connection ----

  private send(m: ComputerToServer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(m))
    return true
  }

  /** Drops a connection that has gone quiet and starts another. */
  private reconnect(): void {
    this.closeSocket()
    this.dropTrustRequest()
    if (!(this.state.on || this.state.pendingWipe)) { this.connection = 'off'; this.changed(); return }
    this.connection = 'retrying'
    this.changed()
    this.retryTimer = setTimeout(() => this.connect(), 500)
  }

  private closeSocket(): void {
    const ws = this.ws
    this.ws = null
    this.ready = false
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.retryTimer = this.pingTimer = null
    try { ws?.close(1000) } catch { /* already closed */ }
  }

  private connect(): void {
    const c = this.state.computer
    if (this.disposed || this.ws || !c || !this.signKey || !(this.state.on || this.state.pendingWipe || this.unlinking)) return
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.connection = this.retry ? 'retrying' : 'connecting'
    this.changed()
    const ws = new WebSocket(`${this.state.serverUrl.replace(/^http/, 'ws')}/ws/computer`)
    this.ws = ws
    ws.addEventListener('message', (e) => {
      if (this.ws !== ws) return
      this.heard = Date.now()
      let m: ServerToComputer
      try { m = JSON.parse(String(e.data)) as ServerToComputer } catch { return }
      void this.onServer(m).catch((err: unknown) => this.log(`error: ${String(err)}`))
    })
    ws.addEventListener('close', (e) => {
      if (this.ws !== ws) return
      this.ws = null
      this.ready = false
      if (this.pingTimer) clearInterval(this.pingTimer)
      this.pingTimer = null
      this.dropTrustRequest()
      if (this.unlinking) {
        this.connection = 'off'
      } else if (e.code === 4003 || e.code === 4001) {
        // The server no longer knows this computer (it was removed on the website, or the server was set up anew).
        this.error = 'The server no longer has this computer. Unlink it here, then link it again.'
        this.state.on = false
        this.state.onUntil = null
        this.state.pendingWipe = false
        void this.save()
        this.connection = 'off'
      } else if (this.state.on || this.state.pendingWipe) {
        // Another Pitwall is connected as this computer (a copied data folder): don't fight it for the connection.
        if (e.code === 4002) { this.retry = 5; this.error = 'Another Pitwall is connected as this computer.' }
        this.connection = 'retrying'
        this.retryTimer = setTimeout(() => this.connect(), Math.min(30_000, 1000 * 2 ** Math.min(this.retry++, 5)))
      } else {
        this.connection = 'off'
      }
      this.changed()
    })
    ws.addEventListener('error', () => { /* a close follows */ })
  }

  private async onServer(m: ServerToComputer): Promise<void> {
    const c = this.state.computer
    if (!c || !this.signKey) return
    switch (m.t) {
      case 'challenge':
        this.send({ t: 'auth', computer: c.id, signature: await sign(this.signKey, computerAuthFields(c.id, m.nonce)) })
        break
      case 'ready': {
        this.ready = true
        this.retry = 0
        this.error = undefined
        this.heard = Date.now()
        this.pingTimer = setInterval(() => {
          // Nothing heard for two pings: the connection is dead without having said so (sleep, a changed network).
          if (Date.now() - this.heard > 60_000) { this.reconnect(); return }
          this.send({ t: 'ping' })
        }, 25_000)
        if (this.unlinking) { this.send({ t: 'unlink' }); return }
        const wiped = !!this.state.pendingWipe
        if (wiped) this.wipeNow()
        // Also on a connection made only to delete: the server must learn at once whom this computer still trusts.
        if (!this.state.on) { await this.publishGrants(); this.closeSocket(); this.connection = 'off'; this.changed(); return }
        this.connection = 'online'
        this.changed()
        const stored = wiped ? {} : m.stored
        await this.publishGrants()
        this.sent.clear()
        // What changed while there was no connection is old news: nothing is notified for it.
        this.statuses = new Map(this.shared().map((x) => [x.id, x.status]))
        await this.flushSessions(true)
        for (const s of this.shared()) this.queueUpload(s.id, stored[s.id] ?? -1)
        break
      }
      case 'from-device':
        await this.onDevice(m.conn, m.msg)
        break
      case 'error':
        this.error = m.message
        this.changed()
        break
      case 'pong':
    }
  }

  // ---- Sessions and chats ----

  private shared(): SessionView[] {
    const all = this.d.snapshot().sessions
    if (this.state.share !== 'picked') return all
    const picked = new Set(this.state.picked ?? [])
    return all.filter((s) => picked.has(s.id))
  }

  /** Shares every session, or only the ones picked. What is no longer shared is deleted from the server at once. */
  async setShare(mode: 'all' | 'picked'): Promise<void> {
    this.state.share = mode
    await this.save()
    await this.flushSessions()
    this.changed()
  }

  async setPicked(sessionId: string, on: boolean): Promise<void> {
    const picked = new Set(this.state.picked ?? [])
    if (on) picked.add(sessionId)
    else picked.delete(sessionId)
    // Sessions that are gone drop out of the list.
    const live = new Set(this.d.snapshot().sessions.map((s) => s.id))
    this.state.picked = [...picked].filter((id) => live.has(id))
    await this.save()
    await this.flushSessions()
    this.changed()
  }

  private scheduleFlush(): void {
    if (!this.ready || this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushSessions().catch((e: unknown) => this.log(`error: ${String(e)}`))
    }, this.d.flushMs ?? 1000)
  }

  /** Sends what changed in the session list: the whole list when sessions came or went, else the ones that differ. */
  private flushSessions(connecting = false): Promise<void> {
    const run = this.flushing.then(() => this.flushNow(connecting))
    this.flushing = run.catch((e: unknown) => this.log(`error: ${String(e)}`))
    return run
  }

  private async flushNow(connecting: boolean): Promise<void> {
    const c = this.state.computer
    const key = this.contentKey
    if (!this.ready || !c || !key) return
    const snap = this.d.snapshot()
    await this.notifyChanges()
    const now = new Map(this.shared().map((s) => [s.id, JSON.stringify(remoteSession(s, snap))]))
    const sealOne = async (id: string, json: string): Promise<{ id: string; sealed: string }> => ({ id, sealed: await seal(key, sessionContext(c.id, id), json) })
    const sameSet = now.size === this.sent.size && [...now.keys()].every((id) => this.sent.has(id))
    if (!sameSet) {
      if (!this.send({ t: 'sessions', sessions: await Promise.all([...now].map(([id, json]) => sealOne(id, json))) })) return
      for (const id of Object.keys(this.state.uploads)) if (!now.has(id)) delete this.state.uploads[id]
      // (On connecting, the caller starts every session's upload itself, from what the server says it holds.)
      if (!connecting) for (const id of now.keys()) if (!this.sent.has(id)) this.poke(id)
    } else {
      for (const [id, json] of now) {
        if (this.sent.get(id) === json) continue
        if (!this.send({ t: 'session', session: await sealOne(id, json) })) return
        this.poke(id)
      }
    }
    this.sent = now
  }

  /**
   * Sends a notification for each session that began to need the person, or whose agent finished, since the list was
   * last looked at. The text is sealed; the server learns only that there is something, and of which kind.
   */
  private async notifyChanges(): Promise<void> {
    const c = this.state.computer
    const key = this.contentKey
    if (!c || !key) return
    const before = this.statuses
    this.statuses = new Map()
    for (const s of this.shared()) {
      const was = before.get(s.id)
      this.statuses.set(s.id, s.status)
      if (was === undefined || was === s.status) continue
      let notice: RemoteNotice | null = null
      if (s.status === 'needs_you') {
        const text = s.needsInput === 'question' ? 'Asked you a question' : s.needsInput === 'permission' ? 'Is asking for permission' : 'Is waiting for you'
        notice = { session: s.id, title: s.title, text, kind: 'needs' }
      } else if (s.status === 'unread' && (was === 'working' || was === 'starting')) {
        notice = { session: s.id, title: s.title, text: oneLine(s.lastMessage, 140) ?? `${AGENT_NAME[agentOf(s)]} is done`, kind: 'done' }
      }
      if (!notice || this.d.atComputer?.()) continue
      const n = Math.max(this.now(), this.noticeN + 1)
      this.noticeN = n
      this.send({ t: 'notify', kind: notice.kind, n, sealed: await seal(key, notifyContext(c.id, n), JSON.stringify(notice)) })
    }
  }

  /** A session's transcript may have grown: upload what is new, shortly. */
  private poke(sessionId: string): void {
    if (!this.ready || this.dirty.has(sessionId)) return
    this.dirty.add(sessionId)
    setTimeout(() => {
      this.dirty.delete(sessionId)
      this.queueUpload(sessionId, 'live')
    }, 300)
  }

  private queueUpload(sessionId: string, stored: number | 'live'): void {
    this.work = this.work.then(() => this.upload(sessionId, stored)).catch((e: unknown) => this.log(`upload failed: ${String(e)}`))
  }

  /**
   * Uploads a session's new messages. `stored` is the last order number the server said it holds (on connecting), or
   * 'live' while connected. When what the server holds doesn't follow on from what was uploaded, the session's last
   * FIRST_UPLOAD messages are sent again in place of it.
   */
  private async upload(sessionId: string, stored: number | 'live'): Promise<void> {
    const c = this.state.computer
    const key = this.contentKey
    const s = this.shared().find((x) => x.id === sessionId)
    if (!this.ready || !c || !key || !s) return
    const file = await this.d.transcriptOf(s)
    if (!file) return
    const had = this.state.uploads[sessionId]
    const follows = !!had && (stored === 'live' || stored === had.seq - 1)
    const sameFile = follows && had.file === file
    let read: Awaited<ReturnType<typeof readNew>>
    try {
      read = await readNew(file, sameFile ? had : undefined, agentOf(s))
    } catch {
      return // the transcript isn't there yet
    }
    // Anything but more of the same file starts from its recent end: a first upload, a new conversation, a rewritten file.
    const fresh = !sameFile || read.restarted
    const messages: RemoteMessage[] = fresh ? read.messages.slice(-FIRST_UPLOAD) : read.messages
    // (A session whose transcript moved, to another account's folder say, is the same chat under a new path.)
    const reset = !sameFile || read.restarted
    let seq = Math.max(had?.seq ?? 0, stored === 'live' ? 0 : stored + 1, this.state.seqFloor ?? 0)
    // Only the end of the chat goes up at first. Order numbers are left free below it for the messages before,
    // which are uploaded when a device scrolls up to them (older()).
    const before = fresh ? read.messages.length - messages.length : had?.before ?? 0
    if (fresh) seq += before
    const firstSeq = fresh ? seq : had?.first ?? seq
    if (!messages.length && !reset) { this.state.uploads[sessionId] = { ...read.mark, seq, first: firstSeq, before }; return }
    let batch: SealedMessage[] = []
    let bytes = 0
    let first = true
    const flush = (): boolean => {
      if (!batch.length && !(first && reset)) return true
      const ok = this.send({ t: 'messages', session: sessionId, items: batch, ...(first && reset ? { reset: true } : {}) })
      batch = []
      bytes = 0
      first = false
      return ok
    }
    for (const m of messages) {
      // The key was replaced meanwhile (a device was removed): what is left is uploaded again with the new one.
      if (this.contentKey !== key) return
      const sealed = await seal(key, messageContext(c.id, sessionId, seq), JSON.stringify(m))
      batch.push({ seq, at: m.at || this.now(), sealed })
      seq++
      bytes += sealed.length
      if ((bytes > BATCH_BYTES || batch.length >= BATCH_ITEMS) && !flush()) return
    }
    this.state.seqFloor = Math.max(this.state.seqFloor ?? 0, seq)
    if (this.contentKey !== key || !flush()) return // the key or the connection went: this session is started again
    this.state.uploads[sessionId] = { ...read.mark, seq, first: firstSeq, before }
    void this.save()
  }

  /** Uploads the messages before the oldest one the server holds, a batch at a time. Resolves to how many. */
  private older(sessionId: string): Promise<number> {
    const run = this.work.then(async (): Promise<number> => {
      const c = this.state.computer
      const key = this.contentKey
      const s = this.shared().find((x) => x.id === sessionId)
      const u = this.state.uploads[sessionId]
      if (!this.ready || !c || !key || !s || !u?.before || u.first === undefined) return 0
      const file = await this.d.transcriptOf(s)
      if (file !== u.file) return 0 // a new conversation: its upload starts afresh
      const all = (await readNew(file, undefined, agentOf(s))).messages
      const from = Math.max(0, u.before - OLDER_BATCH)
      const messages = all.slice(from, u.before)
      const items: SealedMessage[] = []
      let seq = u.first - messages.length
      for (const m of messages) {
        items.push({ seq, at: m.at || this.now(), sealed: await seal(key, messageContext(c.id, sessionId, seq), JSON.stringify(m)) })
        seq++
      }
      if (this.contentKey !== key || this.state.uploads[sessionId] !== u || !items.length || !this.send({ t: 'messages', session: sessionId, items })) return 0
      this.state.uploads[sessionId] = { ...u, first: u.first - items.length, before: from }
      void this.save()
      return items.length
    })
    this.work = run.catch((e: unknown) => this.log(`upload failed: ${String(e)}`))
    return run
  }

  // ---- Trusted devices ----

  private async grantFor(d: TrustedDevice): Promise<KeyGrant> {
    const c = this.state.computer!
    const wrapped = await wrapContentKey(this.contentKey!, d.agreementPublic, keyContext(c.id, d.id))
    return { device: d.id, wrapped, signature: await sign(this.signKey!, keyGrantFields(c.id, d.id, wrapped)) }
  }

  private async publishGrants(): Promise<void> {
    if (!this.state.computer || !this.contentKey || !this.signKey) return
    this.send({ t: 'grants', grants: await Promise.all(this.state.devices.map((d) => this.grantFor(d))) })
  }

  private toDevice(conn: string, msg: ComputerToDevice): void {
    this.send({ t: 'to-device', conn, msg })
  }

  private dropTrustRequest(reason?: string): void {
    if (!this.trust) return
    clearTimeout(this.trust.timer)
    if (reason) this.toDevice(this.trust.conn, { t: 'trust-done', ok: false, reason })
    this.trust = null
    this.changed()
  }

  private async onDevice(conn: string, msg: DeviceToComputer): Promise<void> {
    const c = this.state.computer
    if (!c || !this.state.on || !msg || typeof msg !== 'object') return
    if (msg.t === 'trust-hello') {
      if (typeof msg.commit !== 'string' || msg.commit.length > 100) return
      // One request at a time. Once a code is on the screen nothing may take that request's place, from the same
      // connection either: the person would approve a code they had compared for another device.
      if (this.trust?.card) {
        this.toDevice(conn, { t: 'trust-done', ok: false, reason: 'Another device is being approved on that computer. Try again in a moment.' })
        return
      }
      if (++this.hellos > HELLO_MAX) {
        this.error = 'Devices asked to be trusted too many times. Turn Remote off and on again to allow more requests.'
        this.toDevice(conn, { t: 'trust-done', ok: false, reason: 'That computer has had too many trust requests. Turn Remote off and on there, then try again.' })
        this.changed()
        return
      }
      if (this.trust) clearTimeout(this.trust.timer)
      const nonce = b64(randomBytes(24))
      this.trust = { conn, commit: msg.commit, nonce, timer: setTimeout(() => this.dropTrustRequest('Nobody approved it on the computer in time.'), TRUST_WAIT_MS) }
      this.toDevice(conn, { t: 'trust-reply', computerPublic: c.publicKey, nonce })
    } else if (msg.t === 'trust-reveal') {
      const t = this.trust
      if (!t || t.conn !== conn || t.card) return
      const card = msg.card
      const valid = card && typeof card === 'object' && [card.signPublic, card.agreementPublic, card.label, msg.nonce].every((v) => typeof v === 'string' && v.length <= 200)
      if (!valid || (await trustCommit(card, msg.nonce)) !== t.commit) {
        this.dropTrustRequest('The request could not be checked.')
        return
      }
      t.card = { signPublic: card.signPublic, agreementPublic: card.agreementPublic, label: card.label.replace(/[^\x20-\x7e·]/g, '').trim().slice(0, LABEL_MAX) || 'A device' }
      // The promise was made over the card as sent; the code is worked out over the same one.
      t.code = await trustCode(c.publicKey, card, t.nonce, msg.nonce)
      t.id = b64(randomBytes(12))
      this.changed()
    } else if (msg.t === 'trust-cancel') {
      if (this.trust?.conn === conn) this.dropTrustRequest()
    } else if (msg.t === 'command') {
      await this.onCommand(conn, msg)
    }
  }

  // ---- Commands from trusted devices ----

  /**
   * A device asks for something to be done. It is done only if the device is one this computer trusts, the request
   * carries that device's signature, is fresh, has not been run before, and opens with the content key.
   */
  private async onCommand(conn: string, msg: Extract<DeviceToComputer, { t: 'command' }>): Promise<void> {
    const c = this.state.computer
    const key = this.contentKey
    if (!c || !key) return
    const strings = [msg.device, msg.id, msg.sealed, msg.signature]
    if (!strings.every((v) => typeof v === 'string') || msg.id.length > 64 || msg.sealed.length > 400_000 || !Number.isSafeInteger(msg.at)) return
    const refuse = (refused: string): void => this.toDevice(conn, { t: 'command-done', id: msg.id, refused })
    const device = this.state.devices.find((d) => d.id === msg.device && (d.expiresAt === undefined || d.expiresAt > this.now()))
    if (!device) return refuse('This device is not trusted by that computer.')
    if (!(await verify(device.signPublic, commandFields(c.id, device.id, msg.id, msg.at, msg.sealed), msg.signature))) return refuse('The request could not be checked.')
    const now = this.now()
    if (Math.abs(now - msg.at) > COMMAND_TTL_MS) return refuse("The request was too old. Check that your phone's clock is right.")
    // What was run before a restart is not remembered: nothing made before this start is run (it may be a repeat).
    if (msg.at < this.startedAt) return refuse('Pitwall on that computer has just started. Try again.')
    for (const [id, until] of this.seen) if (until < now) this.seen.delete(id)
    if (this.seen.has(msg.id)) return
    this.seen.set(msg.id, now + 2 * COMMAND_TTL_MS)
    let command: RemoteCommand
    try {
      command = JSON.parse(await unseal(key, commandContext(c.id, device.id, msg.id), msg.sealed)) as RemoteCommand
    } catch {
      return refuse('The request could not be opened. Reload the page and try again.')
    }
    let result: RemoteResult
    try {
      result = await this.run(command, device)
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : 'It could not be done.' }
    }
    this.toDevice(conn, { t: 'command-done', id: msg.id, sealed: await seal(key, resultContext(c.id, device.id, msg.id), JSON.stringify(result)) })
  }

  private async run(cmd: RemoteCommand, device: TrustedDevice): Promise<RemoteResult> {
    const actions = this.d.actions
    if (!actions || !cmd || typeof cmd !== 'object') throw new Error('This computer can not do that.')
    if (cmd.kind === 'folders') {
      const snap = this.d.snapshot()
      const folders = snap.subProjects.map((sp) => ({ id: sp.id, project: snap.projects.find((p) => p.id === sp.projectId)?.name ?? '', name: sp.name }))
      return { ok: true, folders, codex: (await actions.codexAvailable?.().catch(() => false)) === true }
    }
    if (cmd.kind === 'start') {
      const title = typeof cmd.title === 'string' ? cmd.title.replace(/\s+/g, ' ').trim() : ''
      const prompt = typeof cmd.prompt === 'string' && cmd.prompt.trim() ? cmd.prompt.trim() : undefined
      if (!title || title.length > 200) throw new Error('Give the session a title (up to 200 characters).')
      if (prompt && prompt.length > SEND_MAX) throw new Error('That message is too long.')
      if (!this.d.snapshot().subProjects.some((sp) => sp.id === cmd.folder)) throw new Error('That folder is no longer there.')
      if (!actions.start || this.state.allowStart === false) throw new Error('Starting sessions from a device is turned off on that computer.')
      const recent = this.starts.filter((t) => t > this.now() - 600_000)
      if (recent.length >= STARTS_MAX) throw new Error('Too many sessions were started from devices. Wait a few minutes.')
      this.starts = [...recent, this.now()]
      const id = await actions.start(cmd.folder, title, prompt, cmd.agent === 'codex' ? 'codex' : cmd.agent === 'claude' ? 'claude' : undefined)
      // What was started from a device is shared with it, also when only picked sessions are.
      if (this.state.share === 'picked') this.state.picked = [...new Set([...(this.state.picked ?? []), id])]
      this.note(device, `Started ${title}`)
      this.scheduleFlush()
      return { ok: true, session: id }
    }
    if (typeof cmd.session !== 'string') throw new Error('This computer can not do that.')
    const s = this.shared().find((x) => x.id === cmd.session)
    if (!s) throw new Error('That session is no longer there.')
    const waiting = (): SessionView => {
      const now = this.shared().find((x) => x.id === s.id)
      if (now?.status !== 'needs_you') throw new Error(`${s.title} isn't waiting for an answer.`)
      return now
    }
    /** The prompt on the terminal, and its mark: keys are pressed only for the screen the person read. */
    const screen = async (): Promise<{ screen: string; seen: string }> => {
      const text = (await actions.screen(s.id)).replace(/[ \t]+$/gm, '').replace(/\s+$/, '').split('\n').slice(-SCREEN_LINES).join('\n')
      return { screen: text, seen: createHash('sha256').update(text).digest('base64').slice(0, 16) }
    }
    const sameScreen = async (seen: unknown): Promise<RemoteResult | null> => {
      const now = await screen()
      return now.seen === seen ? null : { ok: false, error: 'The terminal shows something else now. Read it, then answer.', ...now }
    }
    if (cmd.kind === 'older') return { ok: true, added: await this.older(s.id) }
    if (cmd.kind === 'screen') {
      // Only a prompt is shown: at other times the terminal holds tool output the chat leaves out on purpose.
      waiting()
      return { ok: true, ...(await screen()) }
    }
    if (this.state.allowWrite === false) throw new Error('Writing to sessions from a device is turned off on that computer.')
    switch (cmd.kind) {
      case 'send': {
        const text = typeof cmd.text === 'string' ? cmd.text.trim() : ''
        if (!text) throw new Error('There is nothing to send.')
        if (text.length > SEND_MAX) throw new Error('That message is too long.')
        await actions.send(s.id, text)
        this.note(device, `Sent a message to ${s.title}`)
        this.poke(s.id)
        return { ok: true }
      }
      case 'answer':
        if (waiting().needsInput !== 'question') throw new Error(`${s.title} isn't asking a question now.`)
        await actions.press(s.id, questionKeys(cmd.question, cmd.answers))
        this.note(device, `Answered a question in ${s.title}`)
        return { ok: true }
      case 'keys': {
        const keys = Array.isArray(cmd.keys) ? cmd.keys : []
        if (!keys.length || keys.length > 3 || !keys.every((k) => (REMOTE_KEYS as readonly string[]).includes(k))) throw new Error('Those keys can not be pressed from here.')
        waiting()
        const changed = await sameScreen(cmd.seen)
        if (changed) return changed
        await actions.press(s.id, [{ keys }])
        this.note(device, `Pressed ${keys.join(' ')} in ${s.title}`)
        await new Promise((done) => setTimeout(done, 400))
        return { ok: true, ...(await screen()) }
      }
      case 'type': {
        const text = typeof cmd.text === 'string' ? stripControl(cmd.text).trim() : ''
        if (!text || text.length > TYPE_MAX) throw new Error(text ? 'That is too long.' : 'There is nothing to type.')
        waiting()
        const changed = await sameScreen(cmd.seen)
        if (changed) return changed
        await actions.press(s.id, [{ text }, { keys: ['Enter'] }])
        this.note(device, `Typed a reply in ${s.title}`)
        await new Promise((done) => setTimeout(done, 400))
        return { ok: true, ...(await screen()) }
      }
      case 'stop':
        if (!actions.stop) throw new Error('This computer can not do that.')
        await actions.stop(s.id)
        this.note(device, `Stopped ${s.title}`)
        return { ok: true }
      default:
        throw new Error('This computer can not do that yet. Update Pitwall on it.')
    }
  }

  /** What trusted devices may do besides reading: write to sessions (and answer, press, stop), and start sessions. */
  async setAllow(what: 'write' | 'start', on: boolean): Promise<void> {
    if (what === 'write') this.state.allowWrite = on
    else this.state.allowStart = on
    await this.save()
    this.changed()
  }

  /** Records what a device did, for the person to see in Pitwall. */
  private note(device: TrustedDevice, text: string): void {
    this.state.activity = [...(this.state.activity ?? []), { at: this.now(), device: device.label, text }].slice(-ACTIVITY_KEPT)
    void this.save()
    this.changed()
  }

  /** The person at this computer compared the codes and approved the device, or refused it. */
  async answerTrust(requestId: string, approve: boolean, days?: number): Promise<void> {
    const t = this.trust
    // The answer is for the request the person saw: its id is made when its code is shown.
    if (!t || !t.id || t.id !== requestId || !t.card) return
    if (!approve) return this.dropTrustRequest('It was refused on the computer.')
    clearTimeout(t.timer)
    this.trust = null
    this.hellos = 0
    const id = await deviceIdOf(t.card.signPublic, t.card.agreementPublic)
    const device: TrustedDevice = { id, signPublic: t.card.signPublic, agreementPublic: t.card.agreementPublic, label: t.card.label, addedAt: this.now(), ...(days ? { expiresAt: this.now() + days * 86_400_000 } : {}) }
    this.state.devices = [...this.state.devices.filter((d) => d.id !== id), device]
    await this.save()
    await this.publishGrants()
    this.toDevice(t.conn, { t: 'trust-done', ok: true, grant: await this.grantFor(device) })
    this.changed()
  }

  /**
   * Stops trusting a device, at once. The content key is replaced and everything on the server is sealed again with
   * the new one, so the removed device can read nothing sent from now on, nor what it had not yet fetched.
   */
  async removeDevice(id: string): Promise<void> {
    const c = this.state.computer
    if (!c || !this.state.devices.some((d) => d.id === id)) return
    this.state.devices = this.state.devices.filter((d) => d.id !== id)
    const content = await newContentKey()
    this.contentKey = content
    c.contentKey = this.d.secrets.protect(await exportContentKey(content))
    this.state.pendingWipe = true
    this.state.uploads = {}
    await this.save()
    if (this.ready) {
      this.wipeNow()
      await this.publishGrants()
      await this.flushSessions()
      for (const s of this.shared()) this.queueUpload(s.id, -1)
    } else {
      // Remote is off, or the connection is down: connect for this (pendingWipe says why), so the server stops
      // serving the removed device now and not when Remote is next turned on.
      this.connect()
    }
    this.changed()
  }

  /** Stops trusting devices whose time is up (they were trusted for a number of days). */
  private async dropExpired(): Promise<void> {
    const now = this.now()
    for (const d of this.state.devices.filter((x) => x.expiresAt !== undefined && x.expiresAt <= now)) await this.removeDevice(d.id)
  }

  /** Resolves once every upload queued so far is done (tests). */
  idle(): Promise<void> {
    return this.work.then(() => undefined)
  }
}
