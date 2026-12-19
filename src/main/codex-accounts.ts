import { randomInt } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { activeAccountOf, defaultCodexHome, normalizeDir, sessionAccountId, DEFAULT_ACCOUNT_ID, type AccountCtx } from './accounts'
import { createAccountFolder, linkSharedCodex, removeAccountFolder } from './account-folders'
import type { SessionBackend } from './backend'
import { planLabel, queryCodexAccount, type CodexAccountInfo, type SpawnAppServer } from './codex-app-server'
import type { Exec } from './exec'
import type { AppPaths } from './paths'
import type { Store } from './store'
import { claudeTmuxName } from './tmux'
import { agentOf, type AccountView, type ClaudeUsage, type CodexAccount, type HookEvent } from '@shared/types'

const NOT_FOUND = 'Account not found.'
const NOT_FINISHED = "Sign-in didn't finish, so nothing was added."
/** How often every Codex account is asked for its usage, while Codex sessions are open or the Codex tab was looked at. */
export const CODEX_POLL_MS = 5 * 60_000
/** How long a look at the Codex tab keeps the usage being asked for. */
export const CODEX_LOOK_MS = 15 * 60_000
/** A look at the Codex tab asks again only when the last answer is older than this. */
export const CODEX_FRESH_MS = 60_000
/** How long after a Codex session's reply its account is asked again (its usage has just moved). */
export const CODEX_AFTER_REPLY_MS = 20_000

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'
/** A Codex account's id: `cdx_` and 8 characters (Claude's start with `acct_`). */
export function newCodexAccountId(): string {
  let out = ''
  for (let i = 0; i < 8; i++) out += ID_CHARS[randomInt(ID_CHARS.length)]
  return `cdx_${out}`
}
export const isCodexAccountId = (id: string): boolean => id.startsWith('cdx_')

/** What was last heard from an account, kept in codex-usage.json so the panel shows it again after a restart. */
interface Known { email?: string; plan?: string; workspace?: string; signedIn: boolean; usage?: ClaudeUsage; checkedAt: number }

interface Deps {
  store: Pick<Store, 'state' | 'update'>
  home: string
  env: Record<string, string>
  paths: Pick<AppPaths, 'codexAccountsDir' | 'codexBin' | 'codexUsageFile'>
  backend: Pick<SessionBackend, 'hasSession' | 'newSession' | 'killSession'>
  exec: Exec
  /** Codex's answer for one account (a test seam). Default: `codex app-server`. */
  query?: (codexHome: string) => Promise<CodexAccountInfo | null>
  spawn?: SpawnAppServer
  /** Default: this machine's. */
  platform?: NodeJS.Platform
  now?: () => number
  pollMs?: number
  afterReplyMs?: number
}

const folderLabel = (key: string, home: string): string => {
  const h = normalizeDir(home, home)
  return key === h || key.startsWith(h + sep) ? join('~', key.slice(h.length)) : key
}

/**
 * Pitwall's Codex accounts: the default one ($CODEX_HOME, else ~/.codex) and those added here, each a CODEX_HOME of its
 * own that Codex keeps the login for. Who is signed in and the usage come from Codex itself (codex app-server), asked
 * when Pitwall starts, every 5 minutes, and soon after a Codex session replies. Pitwall never reads or stores a login.
 */
export class CodexAccounts {
  /** Accounts being added: signed in to (or not yet), not listed until finished. */
  private adding = new Map<string, string>()
  /** By account folder. */
  private known = new Map<string, Known>()
  private asking = new Map<string, Promise<void>>()
  private listeners = new Set<() => void>()
  private timer?: NodeJS.Timeout
  private soon = new Map<string, NodeJS.Timeout>()
  /** Whether `codex` answers at all: null until first asked. With no Codex there are no Codex accounts to list. */
  private installed: boolean | null = null
  /** Until when the Codex tab's last look keeps the usage being asked for (ms). */
  private lookedUntil = 0
  private lastAll = 0
  private readonly now: () => number

  constructor(private deps: Deps) {
    this.now = deps.now ?? Date.now
  }

  private ctx(): AccountCtx {
    return { settings: this.deps.store.state.settings, home: this.deps.home, env: this.deps.env }
  }

  private added(): CodexAccount[] {
    return this.deps.store.state.settings.codexAccounts ?? []
  }

  /** Every account's folder: the default one, then those added, oldest first. */
  private folders(): Array<{ id: string; dir: string }> {
    return [{ id: DEFAULT_ACCOUNT_ID, dir: defaultCodexHome(this.ctx()) }, ...this.added().map((a) => ({ id: a.id, dir: normalizeDir(a.dir, this.deps.home) }))]
  }

  private dirOf(id: string): string | undefined {
    return this.adding.get(id) ?? this.folders().find((f) => f.id === id)?.dir
  }

  // ---- what is known -----------------------------------------------------------------

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.deps.paths.codexUsageFile, 'utf8')) as { v?: unknown; accounts?: Record<string, Known> }
      if (raw.v !== 1 || !raw.accounts || typeof raw.accounts !== 'object') return
      for (const [dir, k] of Object.entries(raw.accounts)) {
        if (k && typeof k === 'object' && typeof k.checkedAt === 'number') this.known.set(dir, { ...k, signedIn: k.signedIn !== false })
      }
    } catch {
      // none yet, or unreadable: asked again soon
    }
  }

  private async save(): Promise<void> {
    try {
      const file = this.deps.paths.codexUsageFile
      await writeFile(`${file}.tmp`, JSON.stringify({ v: 1, accounts: Object.fromEntries(this.known) }))
      await rename(`${file}.tmp`, file)
    } catch {
      // best effort: only what shows after a restart is affected
    }
  }

  /** Asks Codex about one account (one question at a time per account); never throws. */
  refresh(dir: string): Promise<void> {
    const running = this.asking.get(dir)
    if (running) return running
    const p = (async () => {
      const query = this.deps.query ?? ((home: string) => queryCodexAccount({
        bin: this.deps.paths.codexBin, codexHome: home, env: this.deps.env, cwd: this.deps.home, spawn: this.deps.spawn, now: this.now
      }))
      const info = await query(dir).catch(() => null)
      if (info === null) return // Codex couldn't be asked: what is known stands
      const before = this.known.get(dir)
      const next: Known = { signedIn: info.signedIn, checkedAt: this.now() }
      if (info.email) next.email = info.email
      if (info.plan) next.plan = info.plan
      if (info.workspace) next.workspace = info.workspace
      // Signed out: the last usage is kept (it shows how old it is); signed in with none reported, too.
      const usage = info.usage ?? before?.usage
      if (usage) next.usage = usage
      this.known.set(dir, next)
      await this.save()
      this.emit()
    })().finally(() => { this.asking.delete(dir) })
    this.asking.set(dir, p)
    return p
  }

  /** Every account, asked at once (after checking Codex is there at all: it may have been installed or removed since). */
  async refreshAll(): Promise<void> {
    this.lastAll = this.now()
    const r = await this.deps.exec(this.deps.paths.codexBin, ['--version'], { env: this.deps.env, timeoutMs: 15_000 }).catch(() => null)
    const installed = r !== null && r.code === 0
    if (installed !== this.installed) {
      this.installed = installed
      this.emit()
    }
    if (!installed) return
    await Promise.all(this.folders().map((f) => this.refresh(f.dir)))
  }

  /**
   * Asked once at start, then every 5 minutes only while it's wanted: a Codex session is open, or the Codex tab was
   * looked at lately. Someone who never uses Codex in Pitwall has Codex asked once per start, not all day.
   */
  start(): void {
    this.stop()
    void this.refreshAll()
    this.timer = setInterval(() => { if (this.wanted()) void this.refreshAll() }, this.deps.pollMs ?? CODEX_POLL_MS)
  }

  private wanted(): boolean {
    if (this.now() < this.lookedUntil) return true
    return this.deps.store.state.sessions.some((s) => s.archivedAt === undefined && agentOf(s) === 'codex')
  }

  /**
   * The Codex tab is shown: the 5-minute asking goes on for a while. Just opened (`opened`), its numbers are asked for
   * at once unless they are fresh.
   */
  looked(opened: boolean): void {
    this.lookedUntil = this.now() + CODEX_LOOK_MS
    if (opened && this.now() - this.lastAll >= CODEX_FRESH_MS) void this.refreshAll()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    for (const t of this.soon.values()) clearTimeout(t)
    this.soon.clear()
  }

  /** A Codex session replied: its account's usage has moved, so it is asked again shortly (once per burst). */
  onSessionEvent(sessionId: string, e: HookEvent): void {
    if (e.e !== 'Stop') return
    const st = this.deps.store.state
    const s = st.sessions.find((x) => x.id === sessionId)
    if (!s || agentOf(s) !== 'codex') return
    const project = st.projects.find((p) => p.id === st.subProjects.find((x) => x.id === s.subProjectId)?.projectId)
    if (!project) return
    const id = sessionAccountId(project, s, this.ctx())
    const dir = id === null ? undefined : this.folders().find((f) => f.id === id)?.dir
    if (!dir || this.soon.has(dir)) return
    this.soon.set(dir, setTimeout(() => {
      this.soon.delete(dir)
      void this.refresh(dir)
    }, this.deps.afterReplyMs ?? CODEX_AFTER_REPLY_MS))
  }

  private emit(): void {
    for (const cb of [...this.listeners]) {
      try { cb() } catch { /* a listener must not break the others */ }
    }
  }

  /** Calls back whenever what is known about an account changes. */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  /** The default account, then every added one; the active one first. None when Codex isn't installed. */
  list(): AccountView[] {
    if (this.installed === false) return []
    const st = this.deps.store.state
    const ctx = this.ctx()
    const active = this.added().find((a) => a.id === activeAccountOf('codex', st.settings))?.id ?? DEFAULT_ACCOUNT_ID
    // Each live Codex session counts for the account it runs on, and for the one it is waiting to move to.
    const count = new Map<string, number>()
    const bump = (k: string): void => { count.set(k, (count.get(k) ?? 0) + 1) }
    for (const s of st.sessions) {
      if (s.archivedAt !== undefined || agentOf(s) !== 'codex') continue
      const project = st.projects.find((p) => p.id === st.subProjects.find((x) => x.id === s.subProjectId)?.projectId)
      if (!project) continue
      const id = sessionAccountId(project, s, ctx)
      if (id === null) continue
      bump(id)
      if (s.moveTo !== undefined && s.moveTo !== id) bump(s.moveTo)
    }
    // Two rows with one email (a personal plan and a workspace seat): the workspace (or plan) tells them apart.
    const emails = new Map<string, number>()
    for (const f of this.folders()) {
      const e = this.known.get(f.dir)?.email?.toLowerCase()
      if (e) emails.set(e, (emails.get(e) ?? 0) + 1)
    }
    const views = this.folders().map(({ id, dir }): AccountView => {
      const k = this.known.get(dir)
      const plan = planLabel(k?.plan)
      let label = k?.email ?? folderLabel(dir, this.deps.home)
      if (k?.email && (emails.get(k.email.toLowerCase()) ?? 0) > 1) label = `${k.email} · ${k.workspace ?? plan ?? 'Personal'}`
      const v: AccountView = {
        id, account: dir, label, active: id === active, sessions: count.get(id) ?? 0, agent: 'codex',
        // Until Codex has been asked, an account isn't shown as signed out.
        signedIn: k?.signedIn ?? true
      }
      if (plan) v.plan = plan
      if (k?.usage) v.usage = k.usage
      return v
    })
    return [...views.filter((v) => v.active), ...views.filter((v) => !v.active)]
  }

  // ---- adding and removing -------------------------------------------------------------

  /** A folder for a new account, to sign in to. Listed only once finishAdd finds someone signed in there. */
  async beginAdd(): Promise<{ addId: string; dir: string }> {
    const r = await this.deps.exec(this.deps.paths.codexBin, ['--version'], { env: this.deps.env, timeoutMs: 15_000 }).catch(() => null)
    if (!r || r.code !== 0) throw new Error("Codex isn't installed (no `codex` command found).")
    const addId = newCodexAccountId()
    const dir = await createAccountFolder(this.deps.paths.codexAccountsDir, addId)
    this.adding.set(addId, dir)
    return { addId, dir }
  }

  /** Starts `codex login` in the account's folder (one being added, or an added one to sign in to again), unless it runs already. */
  async ensureLogin(termId: string): Promise<void> {
    const id = termId.startsWith('login-') ? termId.slice('login-'.length) : ''
    const dir = isCodexAccountId(id) ? this.dirOf(id) : undefined
    if (!dir) throw new Error(NOT_FOUND)
    const name = claudeTmuxName(termId)
    if (await this.deps.backend.hasSession(name)) return
    await this.deps.backend.newSession({ name, cwd: this.deps.home, argv: [this.deps.paths.codexBin, 'login'], env: { CODEX_HOME: dir } })
  }

  endLogin(accountId: string): Promise<void> {
    return this.deps.backend.killSession(claudeTmuxName(`login-${accountId}`)).catch(() => undefined)
  }

  private async discard(addId: string, dir: string): Promise<void> {
    this.adding.delete(addId)
    this.known.delete(dir)
    await removeAccountFolder(dir, this.deps.paths.codexAccountsDir).catch(() => undefined)
  }

  /** Lists the account if someone signed in to its folder and it isn't one already there. Never makes it active. */
  async finishAdd(addId: string): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
    const dir = this.adding.get(addId)
    if (!dir) return { ok: false, message: NOT_FINISHED }
    await this.endLogin(addId)
    await this.refresh(dir)
    const who = this.known.get(dir)
    if (!who?.signedIn) {
      await this.discard(addId, dir)
      return { ok: false, message: NOT_FINISHED }
    }
    for (const other of this.folders()) {
      const theirs = this.known.get(other.dir)
      if (theirs?.email && who.email && theirs.email.toLowerCase() === who.email.toLowerCase() && theirs.workspace === who.workspace) {
        await this.discard(addId, dir)
        return { ok: false, message: `${who.email} is already added.` }
      }
    }
    await linkSharedCodex(dir, defaultCodexHome(this.ctx()), this.platform()).catch(() => undefined)
    this.adding.delete(addId)
    await this.deps.store.update((d) => {
      d.settings.codexAccounts = [...(d.settings.codexAccounts ?? []), { id: addId, dir, addedAt: this.now() }]
    })
    this.emit()
    return { ok: true, id: addId }
  }

  async cancelAdd(addId: string): Promise<void> {
    const dir = this.adding.get(addId)
    if (!dir) return
    await this.endLogin(addId)
    await this.discard(addId, dir)
  }

  /** Signs the account out (Codex removes its own login) and deletes its folder. Only when no session uses it. */
  async remove(id: string): Promise<void> {
    const acct = this.added().find((a) => a.id === id)
    if (!acct) throw new Error(NOT_FOUND)
    if ((this.list().find((a) => a.id === id)?.sessions ?? 0) > 0) throw new Error('Move or archive the sessions using this account first.')
    await this.endLogin(id)
    // Always with the account's own folder: a logout without one would sign the default account out.
    await this.deps.exec(this.deps.paths.codexBin, ['logout'], { env: { ...this.deps.env, CODEX_HOME: acct.dir }, timeoutMs: 30_000 })
      .catch(() => undefined)
    await removeAccountFolder(acct.dir, this.deps.paths.codexAccountsDir)
    this.known.delete(normalizeDir(acct.dir, this.deps.home))
    await this.save()
    await this.deps.store.update((d) => {
      d.settings.codexAccounts = (d.settings.codexAccounts ?? []).filter((a) => a.id !== id)
      if (d.settings.activeCodexAccount === id) delete d.settings.activeCodexAccount
    })
  }

  /**
   * Anything the default account has started sharing since (its links are made again where missing). On Windows,
   * where the files are copies, they are copied again.
   */
  async copyFromDefault(id: string): Promise<void> {
    const acct = this.added().find((a) => a.id === id)
    if (!acct) throw new Error(NOT_FOUND)
    await linkSharedCodex(acct.dir, defaultCodexHome(this.ctx()), this.platform(), undefined, { refreshCopies: true })
  }

  private platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform
  }

  /** The account Codex sessions started from now on run on. */
  async setActive(id: string): Promise<void> {
    if (id !== DEFAULT_ACCOUNT_ID && !this.added().some((a) => a.id === id)) throw new Error(NOT_FOUND)
    await this.deps.store.update((d) => {
      if (id === DEFAULT_ACCOUNT_ID) delete d.settings.activeCodexAccount
      else d.settings.activeCodexAccount = id
    })
  }

  /** An account's label (its email, else its folder), for messages. */
  labelOf(id: string): string {
    return this.list().find((a) => a.id === id)?.label ?? id
  }

  /** Whether someone is signed in to the account, as last heard (true until Codex has been asked). */
  signedIn(id: string): boolean {
    const dir = this.dirOf(id)
    return dir === undefined ? false : (this.known.get(dir)?.signedIn ?? true)
  }
}
