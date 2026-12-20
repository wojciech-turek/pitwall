import { randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import type { BrowserToolReply } from '@shared/browser'
import type { AppSnapshot, DisplayStatus, SessionView } from '@shared/types'
import type { SessionManager } from '../sessions/manager'
import { cliToken, isNamedPipe } from './auth'

export type CliManager = Pick<SessionManager, 'snapshot' | 'onSnapshot' | 'start'> & {
  sendText(id: string, text: string): Promise<void>
  /** The whole of the session's last reply, when it answers the latest prompt. */
  lastReply(id: string): Promise<string | undefined>
}

type Reply = { ok: true; [k: string]: unknown } | { ok: false; error: string }

const MAX_REQUEST = 1024 * 1024
const DEFAULT_WAIT_SEC = 1800
const MAX_WAIT_SEC = 7200
const DONE: ReadonlySet<DisplayStatus> = new Set(['unread', 'read', 'needs_you', 'exited'])
/** How much of a reply the hook keeps in the event itself. */
const EVENT_MSG_CHARS = 300
const OFF = "The pitwall command is off in Pitwall's Settings."

const fail = (error: string): Reply => ({ ok: false, error })
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/**
 * Lets a session ask Pitwall to start, list, watch and message other sessions, over a unix socket in the data dir
 * (on Windows a named pipe: see cliSocketPath).
 * One JSON line in, one JSON line out, then the connection ends. A session proves itself with an HMAC token only
 * Pitwall (and the session it was given to) can make, and can only reach its own folder's sessions.
 */
export class CliServer {
  private server: Server | null = null
  private readonly sockets = new Set<Socket>()
  private readonly idleMs: number

  constructor(private readonly deps: {
    key: Buffer; socketPath: string; manager: CliManager; now?: () => number; idleMs?: number
    /** The built-in browser: runs one of a session's browser tools (the MCP server's calls arrive here). */
    browser?: { call(sessionId: string, tool: string, args: Record<string, unknown>): Promise<BrowserToolReply> }
  }) {
    this.idleMs = deps.idleMs ?? 10_000
  }

  async start(): Promise<void> {
    // A named pipe (Windows) is gone with the process that made it: nothing to clear, and no file mode to set.
    const pipe = isNamedPipe(this.deps.socketPath)
    // Clear only an old socket (left by a crash); never delete some other file that happens to be there.
    const old = pipe ? null : await lstat(this.deps.socketPath).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null
      throw e
    })
    if (old) {
      if (!old.isSocket()) throw new Error(`Something that isn't a socket is in the way at ${this.deps.socketPath}.`)
      await rm(this.deps.socketPath, { force: true })
    }
    const server = createServer((c) => this.connection(c))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.deps.socketPath, () => {
        server.off('error', reject)
        server.on('error', () => {}) // a later socket error must never crash main
        resolve()
      })
    })
    if (!pipe && process.platform !== 'win32') await chmod(this.deps.socketPath, 0o600)
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    for (const c of this.sockets) c.destroy()
    this.sockets.clear()
    if (!server) return // never started: the path may hold someone else's file
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (!isNamedPipe(this.deps.socketPath)) await rm(this.deps.socketPath, { force: true }).catch(() => {})
  }

  private connection(c: Socket): void {
    this.sockets.add(c)
    let buf = ''
    let got = false
    let cleanup: (() => void) | null = null
    c.setEncoding('utf8')
    const idle = setTimeout(() => c.destroy(), this.idleMs)
    const reply = (r: Reply): void => {
      if (!c.destroyed) c.end(JSON.stringify(r) + '\n')
    }
    c.on('error', () => {})
    c.on('close', () => {
      clearTimeout(idle)
      cleanup?.()
      this.sockets.delete(c)
    })
    c.on('data', (chunk: string) => {
      if (got) return
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0 && buf.length <= MAX_REQUEST) return
      got = true
      clearTimeout(idle)
      if ((nl < 0 ? buf.length : nl) > MAX_REQUEST) {
        reply(fail('Request too large.'))
        return
      }
      const line = buf.slice(0, nl)
      buf = ''
      void this.handle(line, reply, (fn) => { cleanup = fn }, c).catch((e) => reply(fail(e instanceof Error ? e.message : String(e))))
    })
  }

  private authorised(session: unknown, token: unknown): SessionView | null {
    if (typeof session !== 'string' || typeof token !== 'string') return null
    const want = Buffer.from(cliToken(this.deps.key, session))
    const got = Buffer.from(token)
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null
    return this.deps.manager.snapshot().sessions.find((s) => s.id === session) ?? null
  }

  private async handle(line: string, reply: (r: Reply) => void, onCleanup: (fn: () => void) => void, c: Socket): Promise<void> {
    let req: { v?: unknown; session?: unknown; token?: unknown; cmd?: unknown; args?: unknown }
    try {
      req = JSON.parse(line)
    } catch {
      return reply(fail('Bad request.'))
    }
    if (!req || typeof req !== 'object' || req.v !== 1) return reply(fail('Bad request.'))
    const caller = this.authorised(req.session, req.token)
    if (!caller) return reply(fail('Not a Pitwall session.'))
    const args = (req.args && typeof req.args === 'object' ? req.args : {}) as Record<string, unknown>
    const m = this.deps.manager
    // Off in Settings: nothing new is started or typed; reading what is there is still fine.
    if ((req.cmd === 'new' || req.cmd === 'send') && m.snapshot().settings.agentCli === false) return reply(fail(OFF))
    switch (req.cmd) {
      case 'new': return reply(await this.newSession(caller, args))
      case 'list': {
        const sessions = m.snapshot().sessions.filter((s) => s.subProjectId === caller.subProjectId)
          .map((s) => ({ id: s.id, title: s.title, status: s.status, branch: s.branch, createdBy: s.createdBy }))
        return reply({ ok: true, sessions })
      }
      case 'status': {
        const t = this.target(caller, args)
        if (typeof t === 'string') return reply(fail(t))
        return reply({ ok: true, id: t.id, title: t.title, status: t.status, lastMessage: await this.replyOf(t) })
      }
      case 'send': {
        const id = str(args.id)
        const t = m.snapshot().sessions.find((s) => s.id === id)
        if (!t || t.createdBy !== caller.id) return reply(fail('You can only send to sessions you started.'))
        if (t.status !== 'read' && t.status !== 'unread') return reply(fail(`${t.title} is busy (${t.status}); wait for it first.`))
        const text = str(args.text)
        if (!text) return reply(fail('Nothing to send.'))
        await m.sendText(t.id, text)
        return reply({ ok: true })
      }
      case 'wait': return this.wait(caller, args, reply, onCleanup, c)
      case 'browser': {
        // Only ever the caller's own browser: the session is the one its token proved.
        if (!this.deps.browser) return reply(fail('This Pitwall has no built-in browser.'))
        const tool = str(args.tool)
        if (!tool) return reply(fail('No tool named.'))
        const toolArgs = (args.args && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {}) as Record<string, unknown>
        const r = await this.deps.browser.call(caller.id, tool, toolArgs)
        return reply({ ok: true, text: r.text, ...(r.image ? { image: r.image } : {}), ...(r.isError ? { isError: true } : {}) })
      }
      default: return reply(fail(`Unknown command ${String(req.cmd)}.`))
    }
  }

  /** The session's whole last reply if the hook kept one for this turn; else the event's text, marked when cut. */
  private async replyOf(s: SessionView): Promise<string | undefined> {
    const full = await this.deps.manager.lastReply(s.id).catch(() => undefined)
    if (full !== undefined) return full
    const m = s.lastMessage
    return m !== undefined && [...m].length >= EVENT_MSG_CHARS ? m + '…' : m
  }

  /** The target of status/wait: in the caller's folder, or the error text. */
  private target(caller: SessionView, args: Record<string, unknown>): SessionView | string {
    const id = str(args.id)
    const t = this.deps.manager.snapshot().sessions.find((s) => s.id === id)
    if (!t || t.subProjectId !== caller.subProjectId) return `${String(id)} isn't in this project.`
    return t
  }

  private async newSession(caller: SessionView, args: Record<string, unknown>): Promise<Reply> {
    const title = args.title
    if (typeof title !== 'string' || !title.trim() || title.length > 200) return fail('A title (1 to 200 characters) is required.')
    // Without --agent, the helper runs its parent's agent (the starter decides). Codex only where it's installed.
    const agent = args.agent === 'claude' || args.agent === 'codex' ? args.agent : undefined
    const res = await this.deps.manager.start({
      requestId: randomUUID(), subProjectId: caller.subProjectId, title, branchMode: 'new',
      branch: str(args.branch) ?? '', baseBranch: str(args.base), createdBy: caller.id, initialPrompt: str(args.prompt),
      ...(agent ? { agent } : {})
    }, () => {})
    if (!res.ok) return fail(res.error)
    const s = this.deps.manager.snapshot().sessions.find((x) => x.id === res.sessionId)
    return { ok: true, id: res.sessionId, title: s?.title ?? title, branch: s?.branch, worktree: s?.worktreePath }
  }

  private wait(
    caller: SessionView, args: Record<string, unknown>, reply: (r: Reply) => void, onCleanup: (fn: () => void) => void, c: Socket
  ): void {
    const t0 = this.target(caller, args)
    if (typeof t0 === 'string') return reply(fail(t0))
    const id = t0.id
    const m = this.deps.manager
    const asked = typeof args.timeoutSec === 'number' && args.timeoutSec > 0 ? args.timeoutSec : DEFAULT_WAIT_SEC
    const sec = Math.min(asked, MAX_WAIT_SEC)
    let last: SessionView = t0
    let unsub: (() => void) | null = null
    let timer: NodeJS.Timeout | null = null
    let done = false
    const finish = (r: Reply | Promise<Reply> | null): void => {
      if (done) return
      done = true
      unsub?.()
      if (timer) clearTimeout(timer)
      if (r) void Promise.resolve(r).then((x) => { if (!c.destroyed) reply(x) })
    }
    const check = (snap: AppSnapshot): boolean => {
      const s = snap.sessions.find((x) => x.id === id)
      if (!s) {
        const gone = snap.archived.find((x) => x.id === id)
        finish(fail(`${gone?.title ?? last.title} was archived.`))
        return true
      }
      last = s
      if (DONE.has(s.status)) {
        const status = s.status
        finish(this.replyOf(s).then((lastMessage): Reply => ({ ok: true, status, lastMessage })))
        return true
      }
      return false
    }
    if (check(m.snapshot())) return
    unsub = m.onSnapshot((snap) => { check(snap) })
    onCleanup(() => finish(null))
    timer = setTimeout(() => {
      const hint = last.status === 'starting' ? ' (it may be asking whether to trust the folder; the user can answer in Pitwall)' : ''
      finish(fail(`${last.title} is still ${last.status}${hint}`))
    }, sec * 1000)
  }
}
