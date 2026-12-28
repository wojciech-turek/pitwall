import { createHash, randomBytes, randomInt } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransport, type RegistrationResponseJSON
} from '@simplewebauthn/server'
import { WebSocketServer, type WebSocket } from 'ws'
import { deviceIdOf, verify } from '../../../src/shared/remote/crypto'
import {
  computerAuthFields, deviceAuthFields, HISTORY_LIMIT,
  type BrowserToServer, type ComputerInfo, type ComputerToServer, type KeyGrant, type LinkPoll, type LinkStarted,
  type PushPayload, type PushSubscriptionInfo, type SealedMessage, type SealedSession, type ServerState, type ServerToBrowser, type ServerToComputer
} from '../../../src/shared/remote/protocol'
import * as webPushModule from 'web-push'
import { computerInfo, Db } from './db'

export interface RemoteServerConfig {
  dbFile: string
  /** The website's address, e.g. https://remote.example.com: passkeys are tied to its host name. */
  origin: string
  /** The built website's folder; absent in tests that only use the API. */
  webDir?: string
  /** Behind a reverse proxy on this machine: take the caller's address from X-Forwarded-For. */
  behindProxy?: boolean
  log?: (line: string) => void
  /** Sends one web push (tests put their own here). Resolves to the push service's status code. */
  pushSend?: (sub: PushSubscriptionInfo, payload: string, vapid: { subject: string; publicKey: string; privateKey: string }) => Promise<number>
}

// web-push is a CommonJS module: bundled it arrives as the module itself, run from source as its default export.
const webpush = ((webPushModule as { default?: typeof webPushModule }).default ?? webPushModule)

/** The services browsers hand out push addresses for. Nothing else is ever sent to. */
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/
const validPush = (v: unknown): v is PushSubscriptionInfo => {
  const x = v as PushSubscriptionInfo
  if (!x || typeof x !== 'object' || !isText(x.endpoint, 1000) || !isText(x.p256dh, 200) || !isText(x.auth, 100)) return false
  try { const u = new URL(x.endpoint); return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname) } catch { return false }
}
const realPush: NonNullable<RemoteServerConfig['pushSend']> = async (sub, payload, vapid) => {
  try {
    const r = await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 3600, urgency: 'high', vapidDetails: vapid })
    return r.statusCode
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? 0
  }
}

export interface RemoteServer {
  server: Server
  db: Db
  /** The one-time link that registers the owner's passkey; null once there is an owner. */
  setupLink(): string | null
  close(): Promise<void>
}

const LOGIN_COOKIE = 'pr_login'
const LOGIN_DAYS = 60
const LINK_TTL_MS = 10 * 60_000
const FLOW_TTL_MS = 5 * 60_000
const MAX_BODY = 64 * 1024
/** A sealed message of MESSAGE_CAP bytes is about 88 KB of text; a batch from a computer stays under this. */
const MAX_COMPUTER_FRAME = 1024 * 1024
const MAX_BROWSER_FRAME = 160 * 1024
const MAX_SEALED_MESSAGE = 120 * 1024
const MAX_SEALED_SESSION = 16 * 1024
const MAX_SESSIONS = 1000
const MAX_GRANTS = 50
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2'
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
const token = (bytes = 32): string => randomBytes(bytes).toString('base64url')
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max

/** Counts calls per key in a time window; `hit` is false once a key is over its limit. */
class RateLimit {
  private hits = new Map<string, { n: number; until: number }>()
  constructor(private readonly max: number, private readonly windowMs: number) {}
  hit(key: string): boolean {
    const now = Date.now()
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.until < now) this.hits.delete(k)
    const h = this.hits.get(key)
    if (!h || h.until < now) { this.hits.set(key, { n: 1, until: now + this.windowMs }); return true }
    return ++h.n <= this.max
  }
}

interface BrowserConn { id: string; ws: WebSocket; nonce: string; device?: string; relays: RateLimit }
interface Link { secret: string; code: string; name: string; publicKey: string; expiresAt: number; computer?: string }

export function createRemoteServer(cfg: RemoteServerConfig): RemoteServer {
  const db = new Db(cfg.dbFile)
  const log = cfg.log ?? (() => {})
  const origin = new URL(cfg.origin)
  const rpID = origin.hostname
  const secure = origin.protocol === 'https:'

  if (!db.meta('owner_handle')) db.setMeta('owner_handle', token(16))
  // The setup link stays the same across restarts until it is used.
  let setupToken: string | null = db.passkeys().length ? null : (db.meta('setup_token') || token(24))
  if (setupToken) db.setMeta('setup_token', setupToken)

  const flows = new Map<string, { challenge: string; expiresAt: number }>()
  const links = new Map<string, Link>()
  const computers = new Map<string, WebSocket>() // online computers
  const browsers = new Map<string, BrowserConn>()
  const trusted = new Map<string, Set<string>>() // computer -> the devices it trusts
  const authLimit = new RateLimit(20, 60_000)
  const linkLimit = new RateLimit(10, 60_000)

  for (const c of db.computers()) trusted.set(c.id, new Set(db.grants(c.id).map((g) => g.device)))

  const computerList = (): ComputerInfo[] => db.computers().map((c) => computerInfo(c, computers.has(c.id)))
  const toBrowser = (b: BrowserConn, m: ServerToBrowser): void => { if (b.ws.readyState === b.ws.OPEN) b.ws.send(JSON.stringify(m)) }
  const toComputer = (ws: WebSocket, m: ServerToComputer): void => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)) }
  const trusts = (computer: string, b: BrowserConn): boolean => !!b.device && !!trusted.get(computer)?.has(b.device)
  /** To every connected device the computer trusts. */
  const fanOut = (computer: string, m: ServerToBrowser): void => {
    for (const b of browsers.values()) if (trusts(computer, b)) toBrowser(b, m)
  }
  const announceComputers = (): void => {
    const list = computerList()
    for (const b of browsers.values()) toBrowser(b, { t: 'computers', computers: list })
  }

  // ---- HTTP ----

  const caller = (req: IncomingMessage): string => {
    const fwd = cfg.behindProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim() : ''
    return fwd || req.socket.remoteAddress || '?'
  }

  const cookie = (req: IncomingMessage, name: string): string | undefined => {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [k, ...v] = part.trim().split('=')
      if (k === name) return v.join('=')
    }
    return undefined
  }

  const signedIn = (req: IncomingMessage): boolean => {
    const t = cookie(req, LOGIN_COOKIE)
    return !!t && db.loginValid(sha(t))
  }

  const requireLogin = (req: IncomingMessage): void => {
    if (!signedIn(req)) throw new HttpError(401, 'Sign in first.')
  }

  const startLogin = (res: ServerResponse): void => {
    const t = token()
    db.addLogin(sha(t), Date.now() + LOGIN_DAYS * 86_400_000)
    res.setHeader('Set-Cookie', `${LOGIN_COOKIE}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${LOGIN_DAYS * 86_400}${secure ? '; Secure' : ''}`)
  }

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > MAX_BODY) throw new HttpError(413, 'Too large.')
      chunks.push(c as Buffer)
    }
    if (!size) return {}
    try {
      const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    } catch { /* below */ }
    throw new HttpError(400, 'Not JSON.')
  }

  const newFlow = (challenge: string): string => {
    const now = Date.now()
    for (const [k, f] of flows) if (f.expiresAt < now) flows.delete(k)
    const id = token(16)
    flows.set(id, { challenge, expiresAt: now + FLOW_TTL_MS })
    return id
  }

  const takeFlow = (id: unknown): string => {
    const f = typeof id === 'string' ? flows.get(id) : undefined
    if (typeof id === 'string') flows.delete(id)
    if (!f || f.expiresAt < Date.now()) throw new HttpError(400, 'That took too long. Try again.')
    return f.challenge
  }

  /** Registering a passkey: with the one-time setup token (the first), or signed in (another device's). */
  const mayRegister = (req: IncomingMessage, body: Record<string, unknown>): void => {
    if (setupToken && !db.passkeys().length && typeof body.token === 'string' && sha(body.token) === sha(setupToken)) return
    if (db.passkeys().length && signedIn(req)) return
    throw new HttpError(403, db.passkeys().length ? 'Sign in first.' : 'This setup link is not valid.')
  }

  const linkByCode = (code: unknown): Link => {
    const want = typeof code === 'string' ? code.toUpperCase().replace(/[^A-Z0-9]/g, '') : ''
    const now = Date.now()
    for (const l of links.values()) if (l.code === want && l.expiresAt > now && !l.computer) return l
    throw new HttpError(404, 'No computer is waiting with that code. Codes last 10 minutes.')
  }

  const api = async (req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<unknown> => {
    const post = req.method === 'POST'
    // A page on another site can't post here: the browser says where a request comes from. Pitwall sends no Origin.
    if (post && req.headers.origin && req.headers.origin !== origin.origin) throw new HttpError(403, 'Wrong origin.')
    const body = post ? await readJson(req) : {}

    if (path === '/api/state' && !post) {
      return { ownerExists: db.passkeys().length > 0, signedIn: signedIn(req) } satisfies ServerState
    }

    if (path === '/api/passkey/options' && post) {
      if (!authLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      mayRegister(req, body)
      const options = await generateRegistrationOptions({
        rpName: 'Pitwall Remote', rpID, userName: 'owner', userDisplayName: 'Pitwall owner',
        userID: new Uint8Array(Buffer.from(db.meta('owner_handle')!, 'base64url')),
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: db.passkeys().map((p) => ({ id: p.id, transports: p.transports as AuthenticatorTransport[] }))
      })
      return { flow: newFlow(options.challenge), options }
    }
    if (path === '/api/passkey/verify' && post) {
      if (!authLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      mayRegister(req, body)
      const v = await verifyRegistrationResponse({
        response: body.response as RegistrationResponseJSON, expectedChallenge: takeFlow(body.flow),
        expectedOrigin: origin.origin, expectedRPID: rpID, requireUserVerification: true
      }).catch((e: Error) => { throw new HttpError(400, e.message) })
      if (!v.verified) throw new HttpError(400, 'The passkey could not be checked.')
      const c = v.registrationInfo.credential
      db.addPasskey({ id: c.id, publicKey: new Uint8Array(c.publicKey), counter: c.counter, transports: c.transports ?? [] })
      // The setup link works once. After this there is no way to register without being signed in.
      if (setupToken) { setupToken = null; db.setMeta('setup_token', ''); log('The owner is registered. The setup link no longer works.') }
      startLogin(res)
      return { ok: true }
    }

    if (path === '/api/login/options' && post) {
      if (!authLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' })
      return { flow: newFlow(options.challenge), options }
    }
    if (path === '/api/login/verify' && post) {
      if (!authLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      const response = body.response as AuthenticationResponseJSON
      const key = db.passkeys().find((p) => p.id === response?.id)
      const challenge = takeFlow(body.flow)
      if (!key) throw new HttpError(401, 'That passkey is not registered here.')
      const v = await verifyAuthenticationResponse({
        response, expectedChallenge: challenge, expectedOrigin: origin.origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: key.id, publicKey: key.publicKey, counter: key.counter, transports: key.transports as AuthenticatorTransport[] }
      }).catch((e: Error) => { throw new HttpError(401, e.message) })
      if (!v.verified) throw new HttpError(401, 'The passkey could not be checked.')
      db.setPasskeyCounter(key.id, v.authenticationInfo.newCounter)
      startLogin(res)
      return { ok: true }
    }
    if (path === '/api/logout' && post) {
      const t = cookie(req, LOGIN_COOKIE)
      if (body.everywhere === true) {
        // Every browser's login, for when a device is lost: they must all sign in with the passkey again.
        requireLogin(req)
        db.removeAllLogins()
        for (const b of browsers.values()) b.ws.close(4401, 'signed out')
      } else if (t) db.removeLogin(sha(t))
      res.setHeader('Set-Cookie', `${LOGIN_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`)
      return { ok: true }
    }

    // Linking. Pitwall starts it and waits; the owner, signed in on the website, confirms the code Pitwall shows.
    if (path === '/api/link/start' && post) {
      if (!linkLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      if (!db.passkeys().length) throw new HttpError(409, 'This server has no owner yet. Open its setup link first.')
      if (!isText(body.name, 80) || !isText(body.publicKey, 200)) throw new HttpError(400, 'Bad request.')
      const now = Date.now()
      for (const [k, l] of links) if (l.expiresAt < now) links.delete(k)
      if (links.size >= 20) throw new HttpError(429, 'Too many computers are waiting to be linked.')
      let code = ''
      for (let i = 0; i < 8; i++) code += CODE_CHARS[randomInt(CODE_CHARS.length)]
      const link = token(16)
      const l: Link = { secret: token(), code, name: body.name, publicKey: body.publicKey, expiresAt: now + LINK_TTL_MS }
      links.set(link, l)
      return { link, secret: l.secret, code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: l.expiresAt } satisfies LinkStarted
    }
    if (path === '/api/link/poll' && !post) {
      const l = links.get(url.searchParams.get('link') ?? '')
      if (!l || sha(l.secret) !== sha(url.searchParams.get('secret') ?? '')) return { status: 'expired' } satisfies LinkPoll
      if (l.computer) return { status: 'linked', computer: l.computer } satisfies LinkPoll
      return (l.expiresAt < Date.now() ? { status: 'expired' } : { status: 'waiting' }) satisfies LinkPoll
    }
    if (path === '/api/link/info' && post) {
      requireLogin(req)
      if (!linkLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      return { name: linkByCode(body.code).name }
    }
    if (path === '/api/link/confirm' && post) {
      requireLogin(req)
      if (!linkLimit.hit(caller(req))) throw new HttpError(429, 'Too many tries. Wait a minute.')
      const l = linkByCode(body.code)
      l.computer = db.addComputer(`c_${token(9)}`, l.name, l.publicKey)
      if (!trusted.has(l.computer)) trusted.set(l.computer, new Set())
      log(`Linked a computer: ${l.name}`)
      announceComputers()
      return { ok: true, name: l.name }
    }
    if (path === '/api/computers/remove' && post) {
      requireLogin(req)
      if (!isId(body.computer) || !db.computer(body.computer)) throw new HttpError(404, 'No such computer.')
      removeComputer(body.computer)
      return { ok: true }
    }
    throw new HttpError(404, 'Not found.')
  }

  const removeComputer = (id: string): void => {
    db.removeComputer(id)
    trusted.delete(id)
    computers.get(id)?.close(4001, 'unlinked')
    computers.delete(id)
    for (const b of browsers.values()) toBrowser(b, { t: 'wiped', computer: id })
    announceComputers()
  }

  const securityHeaders = (res: ServerResponse): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    // No inline or outside script can run, whatever an agent's reply contains.
    res.setHeader('Content-Security-Policy',
      `default-src 'self'; connect-src 'self' ${secure ? 'wss' : 'ws'}://${origin.host}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; ` +
      `object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`)
  }

  const serveFile = async (res: ServerResponse, path: string): Promise<void> => {
    if (!cfg.webDir) throw new HttpError(404, 'Not found.')
    const rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, '')
    let file = join(cfg.webDir, rel)
    if (rel.split(sep).includes('..') || !file.startsWith(cfg.webDir)) throw new HttpError(404, 'Not found.')
    let info = await stat(file).catch(() => null)
    // Any other address is a page of the web app.
    if (!info?.isFile()) {
      if (extname(rel)) throw new HttpError(404, 'Not found.')
      file = join(cfg.webDir, 'index.html')
      info = await stat(file).catch(() => null)
      if (!info) throw new HttpError(404, 'Not found.')
    }
    const hashed = file.includes(`${sep}assets${sep}`)
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Content-Length': info.size,
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache'
    })
    // A file replaced while it is being sent (a deploy) ends that answer, not the server.
    createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', origin)
    securityHeaders(res)
    const run = async (): Promise<void> => {
      if (url.pathname.startsWith('/api/')) {
        const out = await api(req, res, url.pathname, url)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(out))
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        await serveFile(res, url.pathname)
      } else {
        throw new HttpError(405, 'Not allowed.')
      }
    }
    run().catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500
      if (status === 500) log(`error: ${req.method} ${url.pathname}: ${e instanceof Error ? e.stack : String(e)}`)
      if (res.headersSent) { res.end(); return }
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ error: e instanceof HttpError ? e.message : 'Something went wrong on the server.' }))
    })
  })

  // ---- Live connections ----

  const computerWss = new WebSocketServer({ noServer: true, maxPayload: MAX_COMPUTER_FRAME })
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BROWSER_FRAME })
  const alive = new WeakSet<WebSocket>()
  let closing = false
  const pushSend = cfg.pushSend ?? realPush
  const notifyLimit = new RateLimit(30, 60_000)
  // The server's own key pair for web push, made once. Push services want a contact address: the site's own.
  let saved = db.meta('vapid')
  if (!saved) { saved = JSON.stringify(webpush.generateVAPIDKeys()); db.setMeta('vapid', saved) }
  const vapid = { subject: origin.protocol === 'https:' ? origin.origin : 'https://localhost', ...(JSON.parse(saved) as { publicKey: string; privateKey: string }) }

  const parse = <T>(data: unknown): T | null => {
    try {
      const v: unknown = JSON.parse(String(data))
      return v && typeof v === 'object' && typeof (v as { t?: unknown }).t === 'string' ? (v as T) : null
    } catch {
      return null
    }
  }

  const validSession = (s: unknown): s is SealedSession =>
    !!s && typeof s === 'object' && isId((s as SealedSession).id) && isText((s as SealedSession).sealed, MAX_SEALED_SESSION)
  const validMessage = (m: unknown): m is SealedMessage =>
    !!m && typeof m === 'object' && Number.isSafeInteger((m as SealedMessage).seq) && (m as SealedMessage).seq >= 0 &&
    Number.isSafeInteger((m as SealedMessage).at) && isText((m as SealedMessage).sealed, MAX_SEALED_MESSAGE)
  const validGrant = (g: unknown): g is KeyGrant => {
    const x = g as KeyGrant
    return !!x && typeof x === 'object' && isId(x.device) && isText(x.signature, 200) && !!x.wrapped &&
      isText(x.wrapped.epk, 200) && isText(x.wrapped.iv, 64) && isText(x.wrapped.ct, 200)
  }

  /** Connections that have not yet proved which computer they are: few, and they may say little. */
  let unproved = 0
  const onComputer = (ws: WebSocket): void => {
    if (unproved >= 20) { ws.close(4008, 'busy'); return }
    unproved++
    let counted = true
    const proved = (): void => { if (counted) { counted = false; unproved-- } }
    ws.on('close', proved)
    const nonce = token()
    let id: string | null = null
    toComputer(ws, { t: 'challenge', nonce })
    const authTimer = setTimeout(() => { if (!id) ws.close(4000, 'no auth') }, 10_000)

    ws.on('message', (data) => {
      // Before it has signed in, a connection sends one short message: its signature.
      if (!id && (data as Buffer).length > 2048) { ws.close(4009, 'too long'); return }
      const m = parse<ComputerToServer>(data)
      if (!m) return
      void (async () => {
        if (!id) {
          if (m.t !== 'auth' || !isId(m.computer)) return
          const c = db.computer(m.computer)
          if (!c || !(await verify(c.publicKey, computerAuthFields(c.id, nonce), String(m.signature)))) {
            toComputer(ws, { t: 'error', message: 'This computer is not linked to this server.' })
            ws.close(4003, 'not linked')
            return
          }
          id = c.id
          proved()
          computers.get(id)?.close(4002, 'replaced') // one connection per computer: the newest
          computers.set(id, ws)
          db.touchComputer(id)
          toComputer(ws, { t: 'ready', stored: db.stored(id) })
          announceComputers()
          return
        }
        const computer = id
        switch (m.t) {
          case 'sessions':
            if (!Array.isArray(m.sessions) || m.sessions.length > MAX_SESSIONS || !m.sessions.every(validSession)) return
            db.setSessions(computer, m.sessions.map((s) => ({ id: s.id, sealed: s.sealed })))
            fanOut(computer, { t: 'sessions', computer, sessions: db.sessions(computer) })
            break
          case 'session':
            if (!validSession(m.session)) return
            db.putSession(computer, { id: m.session.id, sealed: m.session.sealed })
            fanOut(computer, { t: 'session', computer, session: { id: m.session.id, sealed: m.session.sealed } })
            break
          case 'messages': {
            if (!isId(m.session) || !Array.isArray(m.items) || m.items.length > HISTORY_LIMIT || !m.items.every(validMessage)) return
            if (!db.hasSession(computer, m.session)) return
            const items = m.items.map((x) => ({ seq: x.seq, at: x.at, sealed: x.sealed }))
            db.addMessages(computer, m.session, items, m.reset === true)
            fanOut(computer, { t: 'messages', computer, session: m.session, items, ...(m.reset === true ? { reset: true } : {}) })
            break
          }
          case 'grants': {
            if (!Array.isArray(m.grants) || m.grants.length > MAX_GRANTS || !m.grants.every(validGrant)) return
            const grants = m.grants.map((g) => ({ device: g.device, wrapped: { epk: g.wrapped.epk, iv: g.wrapped.iv, ct: g.wrapped.ct }, signature: g.signature }))
            db.setGrants(computer, grants)
            trusted.set(computer, new Set(grants.map((g) => g.device)))
            for (const b of browsers.values()) {
              if (b.device) toBrowser(b, { t: 'grant', computer, grant: grants.find((g) => g.device === b.device) ?? null })
            }
            break
          }
          case 'to-device': {
            const b = isId(m.conn) ? browsers.get(m.conn) : undefined
            if (b && m.msg && typeof m.msg === 'object') toBrowser(b, { t: 'from-computer', computer, msg: m.msg })
            break
          }
          case 'notify': {
            if ((m.kind !== 'needs' && m.kind !== 'done') || !Number.isSafeInteger(m.n) || !isText(m.sealed, 3000) || !notifyLimit.hit(computer)) return
            for (const g of db.grants(computer)) {
              const sub = db.push(g.device)
              if (!sub || !sub.kinds.includes(m.kind)) continue
              const payload: PushPayload = { computer, n: m.n, sealed: m.sealed, grant: g }
              void pushSend(sub, JSON.stringify(payload), vapid).catch(() => 0).then((status) => {
                // Gone: the browser dropped the subscription (the app was removed, or notifications turned off).
                if (status === 404 || status === 410) db.removePush(g.device)
                else if (status < 200 || status >= 300) log(`A push was not taken (${status}).`)
              })
            }
            break
          }
          case 'wipe':
            db.wipe(computer)
            fanOut(computer, { t: 'wiped', computer })
            break
          case 'ping':
            toComputer(ws, { t: 'pong' })
            break
          case 'unlink':
            log(`A computer unlinked itself: ${db.computer(computer)?.name}`)
            removeComputer(computer)
        }
      })().catch((e: unknown) => log(`error: computer message: ${e instanceof Error ? e.stack : String(e)}`))
    })
    ws.on('close', () => {
      clearTimeout(authTimer)
      if (closing) return
      if (id && computers.get(id) === ws) {
        computers.delete(id)
        if (db.computer(id)) db.touchComputer(id)
        announceComputers()
      }
    })
    ws.on('error', () => ws.close())
  }

  const onBrowser = (ws: WebSocket): void => {
    const b: BrowserConn = { id: token(12), ws, nonce: token(), relays: new RateLimit(60, 60_000) }
    browsers.set(b.id, b)
    toBrowser(b, { t: 'hello', conn: b.id, nonce: b.nonce, computers: computerList(), pushKey: vapid.publicKey })
    ws.on('message', (data) => {
      const m = parse<BrowserToServer>(data)
      if (!m) return
      void (async () => {
        switch (m.t) {
          case 'device': {
            if (!isText(m.signPublic, 200) || !isText(m.agreementPublic, 200)) return
            if (!(await verify(m.signPublic, deviceAuthFields(b.nonce), String(m.signature)))) {
              toBrowser(b, { t: 'error', message: "This device's key could not be checked." })
              return
            }
            b.device = await deviceIdOf(m.signPublic, m.agreementPublic)
            toBrowser(b, { t: 'device', device: b.device, grants: db.grantsFor(b.device) })
            break
          }
          case 'push': {
            // Only a device that proved its key sets its own subscription.
            if (!b.device) return
            if (m.subscription === null) { db.removePush(b.device); return }
            if (!validPush(m.subscription)) { toBrowser(b, { t: 'error', message: 'That push address is not one this server sends to.' }); return }
            const kinds = (Array.isArray(m.kinds) ? m.kinds : ['needs']).filter((k) => k === 'needs' || k === 'done')
            db.setPush(b.device, { endpoint: m.subscription.endpoint, p256dh: m.subscription.p256dh, auth: m.subscription.auth }, kinds)
            break
          }
          case 'list':
            if (!isId(m.computer) || !trusts(m.computer, b)) return
            toBrowser(b, { t: 'sessions', computer: m.computer, sessions: db.sessions(m.computer) })
            break
          case 'history': {
            if (!isId(m.computer) || !isId(m.session) || !Number.isSafeInteger(m.req)) return
            if (!trusts(m.computer, b)) { toBrowser(b, { t: 'error', message: 'This device is not trusted by that computer.', req: m.req }); return }
            const limit = Math.min(100, Math.max(1, Number(m.limit) || 30))
            const before = Number.isSafeInteger(m.before) ? m.before : undefined
            const h = db.history(m.computer, m.session, before, limit)
            toBrowser(b, { t: 'messages', computer: m.computer, session: m.session, items: h.items, req: m.req, more: h.more })
            break
          }
          case 'to-computer': {
            // Asking to be trusted comes from a device that isn't yet, so any signed-in browser may pass a note on.
            // The computer decides what to do with it.
            const c = isId(m.computer) ? computers.get(m.computer) : undefined
            if (!c || !m.msg || typeof m.msg !== 'object') { toBrowser(b, { t: 'error', message: 'That computer is not online.' }); return }
            if (!b.relays.hit('relay')) return
            toComputer(c, { t: 'from-device', conn: b.id, msg: m.msg })
            break
          }
          case 'ping':
            toBrowser(b, { t: 'pong' })
        }
      })().catch((e: unknown) => log(`error: browser message: ${e instanceof Error ? e.stack : String(e)}`))
    })
    ws.on('close', () => browsers.delete(b.id))
    ws.on('error', () => ws.close())
  }

  for (const wss of [computerWss, browserWss]) {
    wss.on('connection', (ws) => {
      alive.add(ws)
      ws.on('pong', () => alive.add(ws))
    })
  }
  computerWss.on('connection', onComputer)
  browserWss.on('connection', onBrowser)

  // A connection that stops answering (a closed laptop, a lost network) is dropped within a minute.
  const heartbeat = setInterval(() => {
    for (const wss of [computerWss, browserWss]) {
      for (const ws of wss.clients) {
        if (!alive.has(ws)) { ws.terminate(); continue }
        alive.delete(ws)
        ws.ping()
      }
    }
  }, 30_000)

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? '/', origin).pathname
    const refuse = (status: string): void => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy() }
    if (path === '/ws/computer') {
      computerWss.handleUpgrade(req, socket, head, (ws) => computerWss.emit('connection', ws, req))
    } else if (path === '/ws/browser') {
      // Only the website itself, signed in.
      if (req.headers.origin !== origin.origin) return refuse('403 Forbidden')
      if (!signedIn(req)) return refuse('401 Unauthorized')
      browserWss.handleUpgrade(req, socket, head, (ws) => browserWss.emit('connection', ws, req))
    } else {
      refuse('404 Not Found')
    }
  })

  return {
    server,
    db,
    setupLink: () => (setupToken && !db.passkeys().length ? `${origin.origin}/setup#${setupToken}` : null),
    close: async () => {
      closing = true
      clearInterval(heartbeat)
      for (const wss of [computerWss, browserWss]) for (const ws of wss.clients) ws.terminate()
      const closed = new Promise<void>((done) => server.close(() => done()))
      server.closeAllConnections()
      await closed
      db.close()
    }
  }
}
