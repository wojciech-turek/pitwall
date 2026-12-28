import { create } from 'zustand'
import { b64, randomBytes, seal, sign, trustCode, trustCommit, unseal, unwrapContentKey, verify, type DeviceCard } from '@shared/remote/crypto'
import {
  commandContext, commandFields, deviceAuthFields, keyContext, keyGrantFields, messageContext, PAGE, resultContext, sessionContext,
  type BrowserToServer, type ComputerInfo, type ComputerToDevice, type KeyGrant, type RemoteCommand, type RemoteMessage, type RemoteResult, type RemoteSession,
  type SealedMessage, type SealedSession, type ServerState, type ServerToBrowser
} from '@shared/remote/protocol'
import { cachedMessages, cacheMessages, chatKey, createDevice, deviceLabel, dropCache, loadDevice, saveDevice, type Device } from './device'
import { call } from './http'

export interface ChatItem extends RemoteMessage { seq: number }
export interface Chat {
  items: ChatItem[]
  /** Older messages may exist on the server. */
  more: boolean
  /** The newest page has been asked for since this connection opened. */
  fresh: boolean
  loadingOlder: boolean
}
export interface TrustFlow {
  computer: string
  /** `confirm`: the computer's answer is in; the person says here that they approved it there, and only then is it kept. */
  step: 'asking' | 'code' | 'confirm' | 'done' | 'failed'
  /** This device knew that computer under another key before: say so. */
  changed?: boolean
  code?: string
  error?: string
}

interface State {
  phase: 'loading' | 'setup' | 'signin' | 'ready'
  /** The live connection to the server is open. */
  connected: boolean
  computers: ComputerInfo[]
  /** This browser has keys (it has asked to be trusted at least once). */
  deviceId: string | null
  /** The server took this device's proof of its key on this connection. */
  deviceProved: boolean
  /** The server's public key for web push. */
  pushKey: string | null
  /** Computers that trust this device. */
  trustedBy: Record<string, true>
  sessions: Record<string, RemoteSession[]>
  chats: Record<string, Chat>
  trust: TrustFlow | null
}

export const useRemote = create<State>(() => ({
  phase: 'loading', connected: false, computers: [], deviceId: null, deviceProved: false, pushKey: null, trustedBy: {}, sessions: {}, chats: {}, trust: null
}))
const set = useRemote.setState
const get = useRemote.getState

let device: Device | null = null
const keys = new Map<string, CryptoKey>() // computer -> its content key
let ws: WebSocket | null = null
let nonce = ''
let retry = 0
let nextReq = 1
const waiting = new Map<number, (m: Extract<ServerToBrowser, { t: 'messages' }> | null) => void>()
let trustSecret: { computer: string; card: DeviceCard; nonce: string; computerPublic?: string; grant?: KeyGrant } | null = null

const send = (m: BrowserToServer): void => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)) }
export const sendToServer = send

/** Finds out whether there is an owner and whether this browser is signed in, then connects. */
export async function start(): Promise<void> {
  try {
    const s = await call<ServerState>('/api/state')
    device = await loadDevice().catch(() => null)
    set({ deviceId: device?.id ?? null })
    if (s.signedIn) { set({ phase: 'ready' }); connect() } else set({ phase: s.ownerExists ? 'signin' : 'setup' })
  } catch {
    setTimeout(() => void start(), 3000)
  }
}

/** Signs this browser out; `everywhere`: every browser that is signed in (a lost device's login stops working). */
export async function signOut(everywhere = false): Promise<void> {
  await call('/api/logout', { everywhere }).catch(() => undefined)
  ws?.close()
  location.assign('/')
}

function connect(): void {
  if (ws && ws.readyState <= WebSocket.OPEN) return
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/browser`)
  ws = socket
  socket.onopen = () => { retry = 0 }
  socket.onmessage = (e) => {
    heard = Date.now()
    let m: ServerToBrowser
    try { m = JSON.parse(String(e.data)) as ServerToBrowser } catch { return }
    void onMessage(m).catch((err: unknown) => console.error(err))
  }
  socket.onclose = () => {
    if (ws !== socket) return
    ws = null
    for (const done of waiting.values()) done(null)
    waiting.clear()
    // Whether the computer did it is not known: say so, and don't leave the page waiting.
    for (const c of commands.values()) c.done({ ok: false, error: 'The connection dropped before the computer answered. Check the session before trying again.' })
    commands.clear()
    // Chats shown stay; each is brought up to date when the connection is back.
    set((s) => ({ connected: false, deviceProved: false, chats: Object.fromEntries(Object.entries(s.chats).map(([k, c]) => [k, { ...c, fresh: false, loadingOlder: false }])) }))
    // Signed out elsewhere, or the login ran out: the server refuses the connection. Ask it which.
    void call<ServerState>('/api/state').then((s) => { if (!s.signedIn) set({ phase: s.ownerExists ? 'signin' : 'setup' }) }).catch(() => undefined)
      .finally(() => { if (get().phase === 'ready') setTimeout(connect, Math.min(15_000, 500 * 2 ** retry++)) })
  }
}

/** When the server was last heard from (ms). */
let heard = 0

/** Asks the server for a sign of life; a connection that gives none within `ms` is dead, and is replaced. */
function check(ms: number): void {
  const socket = ws
  if (!socket || socket.readyState !== WebSocket.OPEN) { connect(); return }
  const asked = Date.now()
  send({ t: 'ping' })
  setTimeout(() => {
    if (ws !== socket || heard >= asked) return
    // Closing a dead connection can take minutes to be noticed: let go of it now.
    socket.onclose?.(new CloseEvent('close'))
    try { socket.close() } catch { /* already gone */ }
  }, ms)
}

// The phone wakes the page with its connection long dead, though it still looks open: find out at once.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && get().phase === 'ready') { retry = 0; check(3000) }
})
window.addEventListener('online', () => { if (get().phase === 'ready') { retry = 0; check(3000) } })
setInterval(() => { if (get().phase === 'ready' && ws?.readyState === WebSocket.OPEN) check(10_000) }, 25_000)

async function proveDevice(): Promise<void> {
  if (!device || !nonce) return
  send({ t: 'device', signPublic: device.signPublic, agreementPublic: device.agreementPublic, signature: await sign(device.sign.privateKey, deviceAuthFields(nonce)) })
}

/** Takes a computer's grant if it is signed by the key this device saw when the codes were compared. */
async function accept(computer: string, grant: KeyGrant): Promise<boolean> {
  const pin = device?.pins[computer]
  if (!device || !pin || grant.device !== device.id) return false
  if (!(await verify(pin, keyGrantFields(computer, device.id, grant.wrapped), grant.signature))) return false
  try {
    keys.set(computer, await unwrapContentKey(device.agree.privateKey, grant.wrapped, keyContext(computer, device.id)))
  } catch {
    return false
  }
  set((s) => ({ trustedBy: { ...s.trustedBy, [computer]: true } }))
  send({ t: 'list', computer })
  // A new key (another device was removed there): open chats are read again with it.
  for (const k of Object.keys(get().chats)) { const [c, s] = k.split('/'); if (c === computer) void refresh(c, s) }
  return true
}

function forget(computer: string, andKey: boolean): void {
  if (andKey) keys.delete(computer)
  void dropCache(computer)
  set((s) => {
    const trustedBy = { ...s.trustedBy }
    if (andKey) delete trustedBy[computer]
    const sessions = { ...s.sessions }
    delete sessions[computer]
    // An open chat stays open, empty: what the computer uploads again arrives into it. (Not when trust is gone.)
    const chats = Object.fromEntries(Object.entries(s.chats).flatMap(([k, c]): [string, Chat][] =>
      (!k.startsWith(`${computer}/`) ? [[k, c]] : andKey ? [] : [[k, { items: [], more: false, fresh: false, loadingOlder: false }]])))
    return { trustedBy, sessions, chats }
  })
}

async function openSession(computer: string, s: SealedSession): Promise<RemoteSession | null> {
  const key = keys.get(computer)
  if (!key) return null
  try {
    const v = JSON.parse(await unseal(key, sessionContext(computer, s.id), s.sealed)) as RemoteSession
    return v && typeof v === 'object' && v.id === s.id ? v : null
  } catch {
    return null
  }
}

async function openMessages(computer: string, session: string, items: SealedMessage[]): Promise<ChatItem[]> {
  const key = keys.get(computer)
  if (!key) return []
  const out = await Promise.all(items.map(async (m): Promise<ChatItem | null> => {
    try {
      const v = JSON.parse(await unseal(key, messageContext(computer, session, m.seq), m.sealed)) as RemoteMessage
      // The time is the one sealed with the message; the server's copy only orders its storage.
      return { seq: m.seq, at: Number(v.at) || m.at, role: v.role, text: String(v.text ?? ''), cut: v.cut, question: v.question }
    } catch {
      return null // sealed with a key this device no longer has
    }
  }))
  return out.filter((x): x is ChatItem => !!x)
}

/** Adds messages to a chat. A run that doesn't join up with what is held (a gap) replaces it. */
function merge(chat: Chat | undefined, got: ChatItem[], more: boolean | undefined): Chat {
  const base: Chat = chat ?? { items: [], more: true, fresh: false, loadingOlder: false }
  if (!got.length) return more === false && !base.items.length ? { ...base, more: false } : base
  const first = got[0].seq
  const last = got[got.length - 1].seq
  const held = base.items
  if (!held.length || first > held[held.length - 1].seq + 1 || last < held[0].seq - 1) {
    return { ...base, items: got, more: more ?? true }
  }
  const bySeq = new Map(held.map((m) => [m.seq, m]))
  for (const m of got) bySeq.set(m.seq, m)
  const items = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  return { ...base, items, more: first <= held[0].seq && more !== undefined ? more : base.more }
}

async function onMessage(m: ServerToBrowser): Promise<void> {
  switch (m.t) {
    case 'hello':
      nonce = m.nonce
      set({ connected: true, computers: m.computers, pushKey: typeof m.pushKey === 'string' ? m.pushKey : null })
      await proveDevice()
      break
    case 'computers':
      set({ computers: m.computers })
      break
    case 'device':
      set({ deviceProved: true })
      for (const [computer, grant] of Object.entries(m.grants)) await accept(computer, grant)
      // Trusted before, by a computer that has since removed this device.
      for (const computer of Object.keys(get().trustedBy)) if (!m.grants[computer]) forget(computer, true)
      for (const k of Object.keys(get().chats)) { const [c, s] = k.split('/'); void refresh(c, s) }
      break
    case 'grant':
      if (!m.grant) forget(m.computer, true)
      else await accept(m.computer, m.grant)
      break
    case 'sessions': {
      const list = (await Promise.all(m.sessions.map((s) => openSession(m.computer, s)))).filter((s): s is RemoteSession => !!s)
      set((s) => ({ sessions: { ...s.sessions, [m.computer]: list } }))
      break
    }
    case 'session': {
      const one = await openSession(m.computer, m.session)
      if (one) set((s) => ({ sessions: { ...s.sessions, [m.computer]: [...(s.sessions[m.computer] ?? []).filter((x) => x.id !== one.id), one] } }))
      break
    }
    case 'messages': {
      if (m.req !== undefined) { waiting.get(m.req)?.(m); waiting.delete(m.req); break }
      const k = chatKey(m.computer, m.session)
      if (!get().chats[k]) { if (m.reset) void dropCache(m.computer, m.session); break } // not open: it is fetched when opened
      const items = await openMessages(m.computer, m.session, m.items)
      if (m.reset) await dropCache(m.computer, m.session)
      void cacheMessages(m.computer, m.session, m.items)
      set((s) => (s.chats[k] ? { chats: { ...s.chats, [k]: merge(m.reset ? { ...s.chats[k], items: [], more: false } : s.chats[k], items, undefined) } } : s))
      break
    }
    case 'wiped':
      forget(m.computer, false)
      break
    case 'from-computer':
      if (m.msg.t === 'command-done') await onCommandDone(m.computer, m.msg)
      else await onTrustMessage(m.computer, m.msg)
      break
    case 'error':
      if (m.req !== undefined) { waiting.get(m.req)?.(null); waiting.delete(m.req) }
      else if (get().trust?.step === 'asking') set((s) => ({ trust: s.trust && { ...s.trust, step: 'failed', error: m.message } }))
      break
    case 'pong':
  }
}

function history(computer: string, session: string, before?: number): Promise<Extract<ServerToBrowser, { t: 'messages' }> | null> {
  return new Promise((done) => {
    const req = nextReq++
    waiting.set(req, done)
    send({ t: 'history', req, computer, session, before, limit: PAGE })
    setTimeout(() => { if (waiting.delete(req)) done(null) }, 15_000)
  })
}

/** Fetches a chat's newest messages and joins them to what is held. */
async function refresh(computer: string, session: string): Promise<void> {
  const k = chatKey(computer, session)
  const got = await history(computer, session)
  if (!got) return
  const items = await openMessages(computer, session, got.items)
  let before = get().chats[k]
  const newest = items.length ? items[items.length - 1].seq : -1
  // The newest page says where the chat ends. Anything held beyond it is from before the computer deleted and
  // uploaded again (this device missed that): it goes, with the cache.
  if (before?.items.length && (before.items[before.items.length - 1].seq > newest || (items.length && items[0].seq > before.items[before.items.length - 1].seq + 1))) {
    await dropCache(computer, session)
    before = { ...before, items: [], more: true }
  }
  // The server holds only the end of a chat; whether the computer has more is found out on scrolling up.
  const after = merge(before, items, got.more || items.length > 0)
  void cacheMessages(computer, session, got.items)
  set((s) => ({ chats: { ...s.chats, [k]: { ...after, fresh: true } } }))
}

/** Shows a chat: at once from this browser's cache if it has one, then brought up to date from the server. */
export async function openChat(computer: string, session: string): Promise<void> {
  const k = chatKey(computer, session)
  const held = get().chats[k]
  if (held?.fresh) return
  if (!held) {
    const cached = await openMessages(computer, session, await cachedMessages(computer, session))
    if (!get().chats[k]) set((s) => ({ chats: { ...s.chats, [k]: merge(undefined, cached.sort((a, b) => a.seq - b.seq), undefined) } }))
  }
  await refresh(computer, session)
}

/** Fetches the page before the oldest message held. */
export async function loadOlder(computer: string, session: string): Promise<void> {
  const k = chatKey(computer, session)
  const chat = get().chats[k]
  if (!chat || chat.loadingOlder || !chat.more || !chat.items.length) return
  set((s) => ({ chats: { ...s.chats, [k]: { ...s.chats[k], loadingOlder: true } } }))
  let got = await history(computer, session, chat.items[0].seq)
  let items = got ? await openMessages(computer, session, got.items) : []
  // The server holds only the end of a chat. What comes before is on the computer: ask it to upload more.
  if (got && !items.length) {
    const r = await command(computer, { kind: 'older', session })
    if (r.ok && r.added) {
      // They arrive as they are uploaded too; asking again from the same place covers a page of them either way.
      got = await history(computer, session, chat.items[0].seq)
      items = got ? await openMessages(computer, session, got.items) : []
      if (got && items.length) got = { ...got, more: true }
    }
  } else if (got && !got.more) {
    got = { ...got, more: true } // the computer may have more: the next scroll asks it
  }
  if (got) void cacheMessages(computer, session, got.items)
  set((s) => {
    const now = s.chats[k]
    if (!now) return s
    const merged = got ? merge(now, items, got.more) : now
    return { chats: { ...s.chats, [k]: { ...merged, more: got ? !!got.more && items.length > 0 : now.more, loadingOlder: false } } }
  })
}

// ---- Doing things on a computer ----

const commands = new Map<string, { computer: string; done: (r: RemoteResult) => void }>()

/**
 * Asks a computer that trusts this device to do something in a session. The request is sealed with that computer's
 * key and signed by this device, so the server can neither read it nor make one up. Always answers; `ok: false`
 * comes with a sentence saying why.
 */
export async function command(computer: string, cmd: RemoteCommand, waitMs = 20_000): Promise<RemoteResult> {
  const key = keys.get(computer)
  if (!device || !key) return { ok: false, error: "This device isn't trusted by that computer." }
  if (ws?.readyState !== WebSocket.OPEN) return { ok: false, error: 'Not connected. Try again in a moment.' }
  if (!get().computers.find((c) => c.id === computer)?.online) return { ok: false, error: 'That computer is offline.' }
  const id = b64(randomBytes(12))
  const at = Date.now()
  const sealed = await seal(key, commandContext(computer, device.id, id), JSON.stringify(cmd))
  const signature = await sign(device.sign.privateKey, commandFields(computer, device.id, id, at, sealed))
  return new Promise((done) => {
    commands.set(id, { computer, done })
    send({ t: 'to-computer', computer, msg: { t: 'command', device: device!.id, id, at, sealed, signature } })
    setTimeout(() => { if (commands.delete(id)) done({ ok: false, error: "The computer didn't answer. Check there that it was done before trying again." }) }, waitMs)
  })
}

async function onCommandDone(computer: string, msg: Extract<ComputerToDevice, { t: 'command-done' }>): Promise<void> {
  const waiting = commands.get(msg.id)
  if (!waiting || waiting.computer !== computer) return
  commands.delete(msg.id)
  if ('refused' in msg) { waiting.done({ ok: false, error: String(msg.refused).slice(0, 300) }); return }
  const key = keys.get(computer)
  try {
    const r = JSON.parse(await unseal(key!, resultContext(computer, device!.id, msg.id), msg.sealed)) as RemoteResult
    waiting.done({
      ok: r.ok === true, added: typeof r.added === 'number' ? r.added : undefined, error: typeof r.error === 'string' ? r.error : undefined, screen: typeof r.screen === 'string' ? r.screen : undefined, seen: typeof r.seen === 'string' ? r.seen : undefined,
      session: typeof r.session === 'string' ? r.session : undefined, codex: r.codex === true,
      folders: Array.isArray(r.folders) ? r.folders.filter((f) => f && typeof f.id === 'string').map((f) => ({ id: f.id, project: String(f.project ?? ''), name: String(f.name ?? '') })) : undefined
    })
  } catch {
    waiting.done({ ok: false, error: "The computer's answer could not be read." })
  }
}

// ---- Being trusted ----

/** Asks a computer to trust this browser. Pitwall there shows a code; so does this page; the person compares. */
export async function askTrust(computer: string): Promise<void> {
  set({ trust: { computer, step: 'asking' } })
  try {
    if (!device) {
      device = await createDevice()
      set({ deviceId: device.id })
      await proveDevice()
    }
    const card: DeviceCard = { signPublic: device.signPublic, agreementPublic: device.agreementPublic, label: deviceLabel() }
    trustSecret = { computer, card, nonce: b64(randomBytes(24)) }
    send({ t: 'to-computer', computer, msg: { t: 'trust-hello', commit: await trustCommit(card, trustSecret.nonce) } })
  } catch (e) {
    set({ trust: { computer, step: 'failed', error: e instanceof Error ? e.message : 'This browser could not make its keys.' } })
  }
}

export function closeTrust(): void {
  const t = get().trust
  if (t && (t.step === 'asking' || t.step === 'code' || t.step === 'confirm')) send({ t: 'to-computer', computer: t.computer, msg: { t: 'trust-cancel' } })
  trustSecret = null
  set({ trust: null })
}

async function onTrustMessage(computer: string, msg: Exclude<ComputerToDevice, { t: 'command-done' }>): Promise<void> {
  const t = trustSecret
  if (!t || t.computer !== computer || !device) return
  if (msg.t === 'trust-reply') {
    if (t.computerPublic) return // one reply per request: a second one could swap the key after the code was shown
    t.computerPublic = msg.computerPublic
    const code = await trustCode(msg.computerPublic, t.card, msg.nonce, t.nonce)
    set({ trust: { computer, step: 'code', code } })
    send({ t: 'to-computer', computer, msg: { t: 'trust-reveal', card: t.card, nonce: t.nonce } })
  } else if (msg.t === 'trust-done') {
    if (!t.computerPublic || t.grant) return
    if (!msg.ok) { trustSecret = null; set({ trust: { computer, step: 'failed', error: msg.reason } }); return }
    // "Approved" arrives through the server, which could say so by itself. The key is kept only once the person
    // says here that they approved this code on the computer (confirmTrust).
    t.grant = msg.grant
    const before = device.pins[computer]
    set((s) => ({ trust: { computer, step: 'confirm', code: s.trust?.code, changed: !!before && before !== t.computerPublic } }))
  }
}

/** The person says they approved the code in Pitwall on the computer: its key is kept from now on. */
export async function confirmTrust(): Promise<void> {
  const t = trustSecret
  if (!t?.computerPublic || !t.grant || !device) return
  trustSecret = null
  const computer = t.computer
  device = { ...device, pins: { ...device.pins, [computer]: t.computerPublic } }
  await saveDevice(device)
  const ok = await accept(computer, t.grant)
  set({ trust: ok ? { computer, step: 'done' } : { computer, step: 'failed', error: "The computer's answer could not be checked." } })
}
