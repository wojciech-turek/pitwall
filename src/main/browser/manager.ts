import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { app, BrowserWindow, session as electronSession, WebContentsView } from 'electron'
import {
  EMPTY_BROWSER, MAX_BROWSER_PAGES, type BrowserAction, type BrowserActionResult, type BrowserBounds, type BrowserState, type BrowserToolReply
} from '@shared/browser'
import { writeFileAtomic } from '../atomic'
import { BrowserPage, type NetEntry } from './page'
import { checkUrl } from './urls'

export interface BrowserDeps {
  window(): BrowserWindow | null
  /** A live (not archived) session's folder, or undefined. */
  session(id: string): { cwd: string; worktreePath?: string } | undefined
  /** The session's dev server address, when it is listening. */
  devUrl(id: string): string | undefined
  /** True when the profile of this session id may be deleted (unknown session, or archived long ago). */
  profileExpired(id: string): boolean
  dataDir: string
  send(sessionId: string, state: BrowserState): void
  /** "Browser tools for agents" in Settings. */
  toolsEnabled(): boolean
  /** A browser nobody looks at or uses is closed after this long (its address kept). */
  idleMs?: number
}

interface Saved { urls: string[]; current: number }

interface SessionBrowser {
  id: string
  partition: string
  pages: BrowserPage[]
  current: number
  /** Where the tab is on screen (app CSS pixels), or null when it isn't. */
  bounds: BrowserBounds | null
  /** The size pages have when off screen: the tab's last size. */
  size: { width: number; height: number }
  lastUsed: number
  agentUntil: number
  agentTimer?: NodeJS.Timeout
  pump?: NodeJS.Timeout
  notice?: string
  /** Things to tell the agent with its next reply: dialogs, downloads, a reopened browser. */
  notes: string[]
  /** The dev server was opened for the user once already (or they closed the browser): it isn't opened by itself again. */
  devOpened?: boolean
  queue: Promise<unknown>
  emitTimer?: NodeJS.Timeout
}

const AGENT_ACTIVE_MS = 3000
const PUMP_MS = 50
const DEFAULT_IDLE_MS = 15 * 60_000
const TEXT_MAX = 50_000
const SHOT_MAX_SIDE = 1568
const FULL_PAGE_MAX_HEIGHT = 8000
const DEFAULT_SIZE = { width: 1280, height: 800 }
const PARTITION_PREFIX = 'browser-'

const reply = (text: string): BrowserToolReply => ({ text })
const fail = (text: string): BrowserToolReply => ({ text, isError: true })
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const cut = (s: string, max = TEXT_MAX): string => (s.length > max ? s.slice(0, max) + `\n… (cut at ${max} characters of ${s.length})` : s)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * Every session's built-in browser. A session has none until its Browser tab is used or its agent calls a tool: then
 * it gets pages (WebContentsViews on the session's own profile), drawn in the window only while the tab is on
 * screen and otherwise detached (a detached view keeps its size and answers the DevTools protocol; a hidden one
 * doesn't). Closed again when idle, on request, or when the session is archived.
 */
export class BrowserManager {
  private readonly browsers = new Map<string, SessionBrowser>()
  private readonly configured = new Set<string>()
  private saved: Record<string, Saved> = {}
  private readonly stateFile: string
  private saveTimer?: NodeJS.Timeout
  private readonly idleTimer: NodeJS.Timeout
  private readonly idleMs: number
  private disposed = false
  /**
   * Where pages nobody sees live. macOS: nowhere (a view in no window still paints for a screenshot and takes
   * input). Windows and Linux: in the "stage", an invisible window, because there a view in no window paints
   * nothing at all: screenshots and wheel events never complete. (The variable: tests, to try the stage on a Mac.)
   */
  private readonly staging = process.platform !== 'darwin' || process.env.PITWALL_BROWSER_STAGE === '1'
  private stage: BrowserWindow | null = null
  private readonly staged = new Set<BrowserPage>()
  /** False once the app's window is gone, until a tab is shown again: the stage must never be the app's last window. */
  private stageAllowed = true

  constructor(private readonly deps: BrowserDeps) {
    this.stateFile = join(deps.dataDir, 'browser.json')
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { sessions?: Record<string, Saved> }
      for (const [id, s] of Object.entries(raw.sessions ?? {})) {
        if (Array.isArray(s?.urls) && s.urls.every((u) => typeof u === 'string') && s.urls.length) this.saved[id] = { urls: s.urls.slice(0, MAX_BROWSER_PAGES), current: Number.isInteger(s.current) ? s.current : 0 }
      }
    } catch { /* none yet */ }
    this.idleTimer = setInterval(() => this.closeIdle(), Math.min(60_000, Math.max(1000, this.idleMs / 4)))
    this.idleTimer.unref?.()
  }

  // ---- profiles ----

  private partition(id: string): string { return `persist:${PARTITION_PREFIX}${id}` }
  private downloads(id: string): string { return join(this.deps.dataDir, 'browser-downloads', id) }

  private fileRoots(id: string): string[] {
    const s = this.deps.session(id)
    return [...(s ? [s.worktreePath ?? s.cwd] : []), this.downloads(id)]
  }

  private configure(sb: SessionBrowser): void {
    if (this.configured.has(sb.partition)) return
    this.configured.add(sb.partition)
    const ses = electronSession.fromPartition(sb.partition)
    // The user agent is left as it is (Chromium's, with Pitwall and Electron named). Calling itself Chrome gets the
    // browser refused: Google's sign-in and Cloudflare's check both tell that it isn't, and both let the honest one in.
    const allowed = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock'])
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)))
    ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission))
    ses.on('will-download', (_e, item) => {
      const dir = this.downloads(sb.id)
      mkdirSync(dir, { recursive: true })
      const name = basename(item.getFilename()) || 'download'
      let file = join(dir, name)
      for (let i = 1; existsSync(file); i++) file = join(dir, `${basename(name, extname(name))} (${i})${extname(name)}`)
      item.setSavePath(file)
      item.once('done', (_ev, state) => {
        const live = this.browsers.get(sb.id)
        const text = state === 'completed' ? `Downloaded ${file}` : `A download didn't finish (${state}): ${name}`
        if (live) { live.notes.push(text); live.notice = text; this.emit(live) }
      })
    })
  }

  /** Deletes profiles and downloads of sessions that are gone or were archived long ago. Call once at start. */
  async sweep(): Promise<void> {
    const partitions = join(app.getPath('userData'), 'Partitions')
    const ids = new Set<string>()
    try { for (const d of readdirSync(partitions)) if (d.startsWith(PARTITION_PREFIX)) ids.add(d.slice(PARTITION_PREFIX.length)) } catch { /* none */ }
    try { for (const d of readdirSync(join(this.deps.dataDir, 'browser-downloads'))) ids.add(d) } catch { /* none */ }
    for (const id of Object.keys(this.saved)) ids.add(id)
    for (const id of ids) {
      if (!this.deps.profileExpired(id) || this.browsers.has(id)) continue
      await rm(join(partitions, PARTITION_PREFIX + id), { recursive: true, force: true }).catch(() => undefined)
      await rm(this.downloads(id), { recursive: true, force: true }).catch(() => undefined)
      if (this.saved[id]) { delete this.saved[id]; this.save() }
    }
  }

  // ---- pages ----

  private get(id: string): SessionBrowser {
    let sb = this.browsers.get(id)
    if (!sb) {
      sb = { id, partition: this.partition(id), pages: [], current: 0, bounds: null, size: { ...DEFAULT_SIZE }, lastUsed: Date.now(), agentUntil: 0, notes: [], queue: Promise.resolve() }
      this.browsers.set(id, sb)
    }
    return sb
  }

  private cur(sb: SessionBrowser): BrowserPage | undefined { return sb.pages[sb.current] }

  private async openPage(sb: SessionBrowser, select = true): Promise<BrowserPage> {
    this.configure(sb)
    const view = new WebContentsView({
      webPreferences: { partition: sb.partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, disableDialogs: true, spellcheck: false }
    })
    const page = this.adopt(sb, view, select)
    // A view that has loaded nothing has no page for the debugger to talk to (Page.enable never answers).
    await view.webContents.loadURL('about:blank').catch(() => undefined)
    await page.init()
    return page
  }

  private adopt(sb: SessionBrowser, view: WebContentsView, select: boolean): BrowserPage {
    view.setBounds({ x: 0, y: 0, ...sb.size })
    const page: BrowserPage = new BrowserPage(view, {
      changed: () => { this.remember(sb); this.emit(sb) },
      closed: () => this.dropPage(sb, page),
      dialog: (d) => {
        const text = `The page showed ${d.type === 'alert' ? 'an alert' : `a ${d.type}`}: ${JSON.stringify(d.message)}${d.type === 'alert' ? '' : ` (answered ${d.answer})`}`
        sb.notes.push(text)
        sb.notice = text
        this.emit(sb)
      }
    })
    page.wc.setWindowOpenHandler((details) => {
      if (!/^(https?:|about:blank)/i.test(details.url)) return { action: 'deny' }
      if (sb.pages.length >= MAX_BROWSER_PAGES) {
        // No room for another page: the link opens here instead.
        void page.load(details.url)
        return { action: 'deny' }
      }
      return {
        action: 'allow',
        createWindow: (options) => {
          const child = new WebContentsView({ webContents: (options as { webContents?: Electron.WebContents }).webContents })
          const p = this.adopt(sb, child, true)
          void p.init().catch(() => undefined)
          sb.notes.push('The page opened a new tab, which is now the current one (browser_tabs lists them).')
          return child.webContents
        }
      }
    })
    sb.pages.push(page)
    if (select || sb.pages.length === 1) sb.current = sb.pages.length - 1
    this.place(sb)
    this.emit(sb)
    return page
  }

  private dropPage(sb: SessionBrowser, page: BrowserPage): void {
    const i = sb.pages.indexOf(page)
    if (i < 0) return
    this.detach(page)
    this.unstage(page)
    sb.pages.splice(i, 1)
    if (sb.current > i || sb.current >= sb.pages.length) sb.current = Math.max(0, sb.current - 1)
    this.remember(sb)
    this.place(sb)
    this.emit(sb)
  }

  private readonly attached = new Map<BrowserPage, BrowserWindow>()

  /** Takes the page out of the app's window. */
  private detach(page: BrowserPage): void {
    const win = this.attached.get(page)
    if (!win) return
    this.attached.delete(page)
    try { if (!win.isDestroyed()) win.contentView.removeChildView(page.view) } catch { /* window gone */ }
  }

  /** Takes the page off the stage; the stage goes when it is empty. */
  private unstage(page: BrowserPage): void {
    if (!this.staged.delete(page)) return
    const w = this.stage
    try { if (w && !w.isDestroyed()) w.contentView.removeChildView(page.view) } catch { /* window gone */ }
    if (!this.staged.size) this.closeStage()
  }

  private closeStage(): void {
    const w = this.stage
    this.stage = null
    this.staged.clear()
    if (w && !w.isDestroyed()) w.destroy()
  }

  /** Puts a page nobody sees on the stage (where the platform needs one), at its own size. */
  private toStage(page: BrowserPage, size: { width: number; height: number }): void {
    if (!this.staging || !this.stageAllowed || !page.alive) return
    if (!this.stage || this.stage.isDestroyed()) {
      // Shown (so its contents are painted) but never seen, focused, clicked or listed: fully transparent.
      const w = new BrowserWindow({
        width: size.width, height: size.height, show: false, frame: false, opacity: 0, skipTaskbar: true, focusable: false,
        resizable: false, minimizable: false, maximizable: false, hasShadow: false, title: '',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
      })
      w.setIgnoreMouseEvents(true)
      w.showInactive()
      this.stage = w
      this.staged.clear()
    }
    const [w, h] = this.stage.getContentSize()
    if (size.width > w || size.height > h) this.stage.setContentSize(Math.max(w, size.width), Math.max(h, size.height))
    if (!this.staged.has(page)) {
      this.stage.contentView.addChildView(page.view)
      this.staged.add(page)
    }
    page.view.setBounds({ x: 0, y: 0, ...size })
  }

  /** Draws the current page where the tab is, and takes every other page out of the window. */
  private place(sb: SessionBrowser): void {
    const win = this.deps.window()
    const cur = this.cur(sb)
    for (const p of sb.pages) {
      if (p !== cur || !sb.bounds || !win || win.isDestroyed()) {
        this.detach(p)
        if (p.alive) p.view.setBounds({ x: 0, y: 0, ...sb.size })
        this.toStage(p, sb.size)
      }
    }
    if (cur?.alive && sb.bounds && win && !win.isDestroyed()) {
      this.unstage(cur)
      const zoom = win.webContents.getZoomFactor()
      const b = sb.bounds
      const rect = { x: Math.round(b.x * zoom), y: Math.round(b.y * zoom), width: Math.max(1, Math.round(b.width * zoom)), height: Math.max(1, Math.round(b.height * zoom)) }
      if (this.attached.get(cur) !== win) {
        this.detach(cur)
        win.contentView.addChildView(cur.view)
        this.attached.set(cur, win)
      }
      cur.view.setBounds(rect)
    }
    this.pumpIf(sb)
  }

  /** Reopens the pages a closed browser had. True if it did. */
  private async restore(sb: SessionBrowser): Promise<boolean> {
    const saved = this.saved[sb.id]
    if (sb.pages.length || !saved) return false
    const roots = this.fileRoots(sb.id)
    for (const u of saved.urls) {
      const ok = checkUrl(u, roots)
      if (!ok.ok) continue
      const page = await this.openPage(sb, false)
      void page.load(ok.url)
    }
    if (!sb.pages.length) return false
    sb.current = Math.min(Math.max(0, saved.current), sb.pages.length - 1)
    this.place(sb)
    this.emit(sb)
    return true
  }

  private closeAll(sb: SessionBrowser, forget: boolean): void {
    if (forget) { delete this.saved[sb.id]; this.save() } else this.remember(sb)
    const pages = sb.pages.splice(0)
    sb.current = 0
    for (const p of pages) { this.detach(p); this.unstage(p); p.destroy() }
    this.pumpIf(sb)
    this.emit(sb)
  }

  private closeIdle(): void {
    const now = Date.now()
    for (const sb of this.browsers.values()) {
      if (sb.pages.length && !sb.bounds && now - sb.lastUsed > this.idleMs && now > sb.agentUntil) {
        this.closeAll(sb, false)
      }
    }
  }

  /** Sessions that are no longer live lose their pages (the profile stays until it expires). */
  sessionsChanged(liveIds: Set<string>): void {
    for (const sb of [...this.browsers.values()]) {
      if (liveIds.has(sb.id)) continue
      this.closeAll(sb, false)
      clearTimeout(sb.agentTimer)
      clearTimeout(sb.emitTimer)
      this.browsers.delete(sb.id)
    }
  }

  /** The window is going away: nothing is on screen any more. */
  hideAll(): void {
    this.stageAllowed = false
    for (const sb of this.browsers.values()) { sb.bounds = null; this.place(sb) }
    this.closeStage()
  }

  dispose(): void {
    this.disposed = true
    clearInterval(this.idleTimer)
    for (const sb of this.browsers.values()) {
      this.remember(sb)
      clearInterval(sb.pump)
      clearTimeout(sb.agentTimer)
      clearTimeout(sb.emitTimer)
      for (const p of sb.pages.splice(0)) { this.detach(p); this.unstage(p); p.destroy() }
    }
    clearTimeout(this.saveTimer)
    this.saveNow()
    this.closeStage()
  }

  // ---- what is remembered across closes and restarts ----

  private remember(sb: SessionBrowser): void {
    if (this.disposed && !sb.pages.length) return
    const urls = sb.pages.filter((p) => p.alive).map((p) => p.wc.getURL()).filter((u) => u && u !== 'about:blank')
    if (!sb.pages.length) return // closed: what was saved at close stands
    const next: Saved | undefined = urls.length ? { urls, current: Math.min(sb.current, urls.length - 1) } : undefined
    if (JSON.stringify(next) === JSON.stringify(this.saved[sb.id])) return
    if (next) this.saved[sb.id] = next
    else delete this.saved[sb.id]
    this.save()
  }

  private save(): void {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.saveNow(), 1000)
  }

  private saveNow(): void {
    void writeFileAtomic(this.stateFile, JSON.stringify({ sessions: this.saved }, null, 2) + '\n').catch(() => undefined)
  }

  // ---- state for the renderer ----

  state(id: string): BrowserState {
    const sb = this.browsers.get(id)
    const saved = this.saved[id]
    if (!sb || !sb.pages.length) {
      return { ...EMPTY_BROWSER, ...(saved ? { suspended: saved.urls[Math.min(saved.current, saved.urls.length - 1)] } : {}), ...(sb?.notice ? { notice: sb.notice } : {}), agentActive: !!sb && Date.now() < sb.agentUntil }
    }
    const cur = this.cur(sb)
    const nav = cur?.alive ? cur.wc.navigationHistory : undefined
    const pids = new Set(sb.pages.filter((p) => p.alive).map((p) => p.wc.getOSProcessId()))
    let kb = 0
    for (const m of app.getAppMetrics()) if (pids.has(m.pid)) kb += m.memory.workingSetSize
    return {
      pages: sb.pages.filter((p) => p.alive).map((p) => ({ id: p.id, url: p.wc.getURL(), title: p.wc.getTitle(), loading: p.wc.isLoadingMainFrame() })),
      current: cur?.id ?? null,
      canGoBack: !!nav?.canGoBack(), canGoForward: !!nav?.canGoForward(),
      agentActive: Date.now() < sb.agentUntil,
      ...(sb.notice ? { notice: sb.notice } : {}),
      memoryMB: Math.round(kb / 1024)
    }
  }

  states(): Record<string, BrowserState> {
    const out: Record<string, BrowserState> = {}
    for (const id of new Set([...this.browsers.keys(), ...Object.keys(this.saved)])) if (this.deps.session(id)) out[id] = this.state(id)
    return out
  }

  private emit(sb: SessionBrowser): void {
    if (this.disposed || sb.emitTimer) return
    sb.emitTimer = setTimeout(() => {
      sb.emitTimer = undefined
      if (!this.disposed) this.deps.send(sb.id, this.state(sb.id))
    }, 40)
  }

  private touchAgent(sb: SessionBrowser): void {
    const was = Date.now() < sb.agentUntil
    sb.lastUsed = Date.now()
    sb.agentUntil = Date.now() + AGENT_ACTIVE_MS
    clearTimeout(sb.agentTimer)
    sb.agentTimer = setTimeout(() => { this.pumpIf(sb); this.emit(sb) }, AGENT_ACTIVE_MS + 20)
    if (!was) this.emit(sb)
    this.pumpIf(sb)
  }

  /** While the agent works on a page that is in no window (macOS), frames are forced so the page's animations move on. */
  private pumpIf(sb: SessionBrowser): void {
    const cur = this.cur(sb)
    const unseen = (p: BrowserPage | undefined): p is BrowserPage => !!p && !this.attached.has(p) && !this.staged.has(p)
    const want = !this.disposed && unseen(cur) && Date.now() < sb.agentUntil
    if (want && !sb.pump) sb.pump = setInterval(() => { const p = this.cur(sb); if (unseen(p)) void p.pump() }, PUMP_MS)
    else if (!want && sb.pump) { clearInterval(sb.pump); sb.pump = undefined }
  }

  // ---- the user's side (the Browser tab) ----

  async action(id: string, a: BrowserAction): Promise<BrowserActionResult> {
    if (!this.deps.session(id)) return { ok: false, error: 'No such session.' }
    const sb = this.get(id)
    sb.lastUsed = Date.now()
    try {
      switch (a.type) {
        case 'show': {
          const b = a.bounds
          if (![b.x, b.y, b.width, b.height].every((n) => Number.isFinite(n)) || b.width < 1 || b.height < 1) return { ok: false, error: 'Bad bounds.' }
          this.stageAllowed = true
          sb.bounds = b
          sb.size = { width: Math.max(200, Math.round(b.width)), height: Math.max(150, Math.round(b.height)) }
          if (!sb.pages.length && !(await this.restore(sb)) && !sb.devOpened) {
            // The first time the tab is shown with nothing in it: the session's own dev server, if it is up.
            const dev = this.deps.devUrl(id)
            if (dev) { sb.devOpened = true; await this.navigate(sb, dev, true) }
          }
          this.place(sb)
          this.emit(sb)
          return { ok: true }
        }
        case 'hide':
          sb.bounds = null
          this.place(sb)
          return { ok: true }
        case 'still': {
          const cur = this.cur(sb)
          if (!cur?.alive) return { ok: true }
          const img = await cur.wc.capturePage().catch(() => null)
          return { ok: true, ...(img && !img.isEmpty() ? { still: img.toDataURL() } : {}) }
        }
        case 'navigate': {
          const err = await this.navigate(sb, a.url, true)
          return err ? { ok: false, error: err } : { ok: true }
        }
        case 'back': this.cur(sb)?.wc.navigationHistory.goBack(); return { ok: true }
        case 'forward': this.cur(sb)?.wc.navigationHistory.goForward(); return { ok: true }
        case 'reload': this.cur(sb)?.wc.reload(); return { ok: true }
        case 'stop': this.cur(sb)?.wc.stop(); return { ok: true }
        case 'newPage': {
          if (sb.pages.length >= MAX_BROWSER_PAGES) return { ok: false, error: `At most ${MAX_BROWSER_PAGES} pages per session.` }
          await this.openPage(sb)
          if (a.url) { const err = await this.navigate(sb, a.url, true); if (err) return { ok: false, error: err } }
          return { ok: true }
        }
        case 'selectPage': {
          const i = sb.pages.findIndex((p) => p.id === a.pageId)
          if (i >= 0) { sb.current = i; this.remember(sb); this.place(sb); this.emit(sb) }
          return { ok: true }
        }
        case 'closePage': {
          const p = sb.pages.find((x) => x.id === a.pageId)
          if (p) { if (sb.pages.length === 1) this.closeAll(sb, true); else p.destroy() }
          return { ok: true }
        }
        case 'devtools': this.cur(sb)?.wc.openDevTools({ mode: 'detach' }); return { ok: true }
        case 'focus': this.cur(sb)?.wc.focus(); return { ok: true }
        case 'close': sb.devOpened = true; this.closeAll(sb, true); return { ok: true }
        case 'clearData': await this.clearData(sb); return { ok: true }
        case 'dismissNotice': sb.notice = undefined; this.emit(sb); return { ok: true }
      }
    } catch (e) {
      return { ok: false, error: errText(e) }
    }
  }

  /** Loads an address in the current page (opening one if there is none). `quick`: don't wait for the load to end. */
  private async navigate(sb: SessionBrowser, input: string, quick = false): Promise<string | null> {
    const ok = checkUrl(input, this.fileRoots(sb.id))
    if (!ok.ok) return ok.error
    const page = this.cur(sb) ?? await this.openPage(sb)
    if (page.crashed) { page.crashed = false; await page.init().catch(() => undefined) }
    this.place(sb)
    if (quick) {
      void page.load(ok.url).then((err) => { if (err && /Couldn't load/.test(err)) { sb.notice = err; this.emit(sb) } })
      return null
    }
    return page.load(ok.url)
  }

  private async clearData(sb: SessionBrowser): Promise<void> {
    sb.devOpened = true
    this.closeAll(sb, true)
    const ses = electronSession.fromPartition(sb.partition)
    await ses.clearStorageData()
    await ses.clearCache()
    await ses.clearAuthCache().catch(() => undefined)
    await rm(this.downloads(sb.id), { recursive: true, force: true }).catch(() => undefined)
    sb.notice = undefined
    sb.notes = []
    this.emit(sb)
  }

  // ---- the agent's side (the browser_* tools) ----

  /** Runs one tool for the session's agent. One at a time per session, in the order asked. */
  call(id: string, tool: string, args: Record<string, unknown>): Promise<BrowserToolReply> {
    if (!this.deps.session(id)) return Promise.resolve(fail('This session has no browser (it is archived).'))
    if (!this.deps.toolsEnabled()) return Promise.resolve(fail("Browser tools are off in Pitwall's Settings."))
    const sb = this.get(id)
    const run = async (): Promise<BrowserToolReply> => {
      this.touchAgent(sb)
      const beat = setInterval(() => this.touchAgent(sb), 1000)
      try {
        return await this.tool(sb, tool, args)
      } catch (e) {
        return fail(errText(e))
      } finally {
        clearInterval(beat)
        this.touchAgent(sb)
      }
    }
    const next = sb.queue.then(run, run)
    sb.queue = next.catch(() => undefined)
    return next
  }

  /** What every reply ends with: where the browser is, and anything that happened since the last reply. */
  private footer(sb: SessionBrowser): string {
    const cur = this.cur(sb)
    const lines: string[] = []
    for (const n of sb.notes.splice(0)) lines.push(`Note: ${n}`)
    if (cur?.alive) {
      if (cur.newErrors) { lines.push(`Note: ${cur.newErrors} new console error${cur.newErrors === 1 ? '' : 's'} (browser_console_messages shows them).`); cur.newErrors = 0 }
      const tabs = sb.pages.length > 1 ? ` (tab ${sb.current + 1} of ${sb.pages.length})` : ''
      lines.push(`Page: ${cur.wc.getTitle() || '(no title)'} — ${cur.wc.getURL() || 'about:blank'}${tabs}`)
    } else lines.push('The browser is closed.')
    return lines.join('\n')
  }

  /** After an action on `page`: its navigation, if it started one, and the load of a tab the action opened. */
  private async settle(sb: SessionBrowser, page: BrowserPage): Promise<void> {
    await page.settle()
    const cur = this.cur(sb)
    if (cur && cur !== page) await cur.settleNew()
  }

  private done(sb: SessionBrowser, text: string, image?: BrowserToolReply['image']): BrowserToolReply {
    return { text: [text, this.footer(sb)].filter(Boolean).join('\n\n'), ...(image ? { image } : {}) }
  }

  private async tool(sb: SessionBrowser, tool: string, args: Record<string, unknown>): Promise<BrowserToolReply> {
    // Tools that work without a page.
    switch (tool) {
      case 'browser_navigate': {
        const url = str(args.url)
        if (!url) return fail('browser_navigate needs a url.')
        const err = await this.navigate(sb, url)
        this.remember(sb)
        // (Still loading after the wait isn't a failure: the page may well be usable.)
        return err && !err.startsWith('Still loading') ? { ...this.done(sb, err), isError: true } : this.done(sb, err ?? 'Loaded.')
      }
      case 'browser_close':
        this.closeAll(sb, true)
        sb.notes = []
        return reply("Closed the session's browser: its pages are gone and their memory is freed. Logins and cookies are kept (browser_clear_data deletes them). browser_navigate opens it again.")
      case 'browser_clear_data':
        await this.clearData(sb)
        return reply("Deleted this session's browsing data (cookies, logins, storage, cache, downloads) and closed its browser.")
      case 'browser_tabs': return this.tabs(sb, args)
    }
    if (!sb.pages.length && await this.restore(sb)) {
      sb.notes.push('The browser had been closed (unused for a while, to save memory); its last page was loaded again, so anything typed into it is gone.')
      await this.cur(sb)?.settle()
    }
    const page = this.cur(sb)
    if (!page?.alive) return fail('No page is open in this session\'s browser. Use browser_navigate first.')
    if (page.crashed) {
      page.crashed = false
      page.wc.reload()
      await page.init().catch(() => undefined)
      await page.settle()
      sb.notes.push('The page had crashed and was loaded again.')
    }
    switch (tool) {
      case 'browser_navigate_back': page.wc.navigationHistory.goBack(); await page.settle(); return this.done(sb, 'Went back.')
      case 'browser_navigate_forward': page.wc.navigationHistory.goForward(); await page.settle(); return this.done(sb, 'Went forward.')
      case 'browser_reload': page.wc.reload(); await page.settle(); return this.done(sb, 'Reloaded.')
      case 'browser_snapshot': {
        const snap = await page.snapshot()
        return this.done(sb, snap.text || '(the page is empty)')
      }
      case 'browser_get_text': {
        const r = await page.evaluate("document.body ? document.body.innerText : ''")
        return this.done(sb, cut(typeof r.value === 'string' ? r.value : '') || '(no text)')
      }
      case 'browser_click': {
        const ref = str(args.ref)
        if (!ref) return fail('browser_click needs a ref from browser_snapshot.')
        const p = await page.point(ref)
        await page.clickAt(p.x, p.y, { button: str(args.button), double: args.doubleClick === true })
        await this.settle(sb, page)
        return this.done(sb, `Clicked ${ref}.`)
      }
      case 'browser_mouse_click_xy': {
        const x = num(args.x), y = num(args.y)
        if (x === undefined || y === undefined) return fail('browser_mouse_click_xy needs x and y (CSS pixels in the viewport).')
        await page.clickAt(x, y, { button: str(args.button), double: args.doubleClick === true })
        await this.settle(sb, page)
        return this.done(sb, `Clicked at ${x}, ${y}.`)
      }
      case 'browser_hover': {
        const ref = str(args.ref)
        if (!ref) return fail('browser_hover needs a ref.')
        const p = await page.point(ref)
        await page.mouse('mouseMoved', p.x, p.y)
        await sleep(100)
        return this.done(sb, `Hovering over ${ref}.`)
      }
      case 'browser_drag': {
        const from = str(args.startRef), to = str(args.endRef)
        if (!from || !to) return fail('browser_drag needs startRef and endRef.')
        const a = await page.point(from)
        await page.mouse('mouseMoved', a.x, a.y)
        await page.mouse('mousePressed', a.x, a.y)
        const b = await page.point(to)
        for (let i = 1; i <= 8; i++) { await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x + ((b.x - a.x) * i) / 8, y: a.y + ((b.y - a.y) * i) / 8, button: 'left', buttons: 1 }); await sleep(15) }
        await page.mouse('mouseReleased', b.x, b.y)
        await this.settle(sb, page)
        return this.done(sb, `Dragged ${from} to ${to}.`)
      }
      case 'browser_type': {
        const ref = str(args.ref), text = str(args.text)
        if (!ref || text === undefined) return fail('browser_type needs a ref and text.')
        const p = await page.point(ref)
        await page.clickAt(p.x, p.y)
        // Replace what is there (unless asked to add to it): select it, so the typed text takes its place.
        if (args.append !== true) {
          await page.onElement(ref, `function () {
            const el = this.nodeType === 1 ? this : this.parentElement
            if (!el) return
            if (typeof el.select === 'function' && 'value' in el) { el.focus(); el.select() }
            else if (el.isContentEditable) { el.focus(); const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r) }
          }`)
          if (!text) await page.press('Backspace')
        }
        if (text) { if (args.slowly === true) await page.typeSlowly(text); else await page.insertText(text) }
        if (args.submit === true) { await page.press('Enter'); await this.settle(sb, page) }
        return this.done(sb, `Typed into ${ref}.`)
      }
      case 'browser_press_key': {
        const key = str(args.key)
        if (!key) return fail('browser_press_key needs a key.')
        await page.press(key)
        await this.settle(sb, page)
        return this.done(sb, `Pressed ${key}.`)
      }
      case 'browser_select_option': {
        const ref = str(args.ref)
        const values = Array.isArray(args.values) ? args.values.map(String) : str(args.values) !== undefined ? [String(args.values)] : null
        if (!ref || !values) return fail('browser_select_option needs a ref and values.')
        const picked = await page.onElement<string[] | string>(ref, `function (values) {
          const el = this.nodeType === 1 ? this.closest('select') || this : this.parentElement && this.parentElement.closest('select')
          if (!el || el.tagName !== 'SELECT') return 'not a select'
          const picked = []
          for (const o of el.options) {
            const hit = values.includes(o.value) || values.includes(o.label) || values.includes(o.textContent.trim())
            if (el.multiple) o.selected = hit
            else if (hit) el.value = o.value
            if (hit) picked.push(o.label || o.value)
          }
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
          return picked
        }`, [values])
        if (picked === 'not a select') return fail(`${ref} is not a <select>. For a custom dropdown, click it and then click the option.`)
        if (!picked.length) return fail(`No option matches ${JSON.stringify(values)} in ${ref}.`)
        return this.done(sb, `Selected ${(picked as string[]).join(', ')}.`)
      }
      case 'browser_file_upload': {
        const ref = str(args.ref)
        const paths = Array.isArray(args.paths) ? args.paths.map(String) : null
        if (!ref || !paths?.length) return fail('browser_file_upload needs a ref (the file input) and paths.')
        for (const p of paths) {
          if (!isAbsolute(p)) return fail(`${p} is not an absolute path.`)
          if (!existsSync(p) || !statSync(p).isFile()) return fail(`${p} is not a file.`)
        }
        const backendNodeId = page.refs.get(ref)
        if (backendNodeId === undefined) return fail(`No element ${ref} in the last snapshot. Take a new browser_snapshot.`)
        await page.cdp('DOM.setFileInputFiles', { files: paths, backendNodeId }).catch((e) => { throw new Error(`${ref} doesn't take files (${errText(e)}). Use the ref of the file input itself.`) })
        return this.done(sb, `Set ${paths.length} file${paths.length === 1 ? '' : 's'} on ${ref}.`)
      }
      case 'browser_scroll': {
        const dir = str(args.direction) ?? 'down'
        const ref = str(args.ref)
        const vp = await page.viewport()
        if (ref && args.direction === undefined) { await page.point(ref); return this.done(sb, `Scrolled ${ref} into view.`) }
        const at = ref ? await page.point(ref) : { x: vp.width / 2, y: vp.height / 2 }
        const amount = num(args.amount) ?? Math.round((dir === 'left' || dir === 'right' ? vp.width : vp.height) * 0.8)
        const d = dir === 'up' ? [0, -amount] : dir === 'left' ? [-amount, 0] : dir === 'right' ? [amount, 0] : dir === 'down' ? [0, amount] : null
        if (!d) return fail('direction is up, down, left or right.')
        await page.wheel(at.x, at.y, d[0], d[1])
        await sleep(250)
        const pos = await page.evaluate('JSON.stringify([Math.round(scrollX), Math.round(scrollY)])')
        return this.done(sb, `Scrolled ${dir} ${amount}px. Scroll position: ${typeof pos.value === 'string' ? pos.value : '?'} of a ${vp.contentWidth}×${vp.contentHeight} page.`)
      }
      case 'browser_handle_dialog': {
        const accept = args.accept !== false
        const promptText = str(args.promptText)
        await page.evaluate(`window.__pitwallDialogNext = ${JSON.stringify({ accept, ...(promptText !== undefined ? { promptText } : {}) })}; undefined`)
        return this.done(sb, `The next confirm or prompt this page shows will be answered ${accept ? (promptText !== undefined ? `with ${JSON.stringify(promptText)}` : 'OK') : 'Cancel'}. (Without this, dialogs are answered OK. Do the action that opens it now.)`)
      }
      case 'browser_take_screenshot': return this.screenshot(sb, page, args)
      case 'browser_evaluate': {
        const fn = str(args.function) ?? str(args.expression)
        if (!fn) return fail('browser_evaluate needs a function, e.g. "() => document.title".')
        const ref = str(args.ref)
        let out: string
        if (ref) {
          const v = await page.onElement<unknown>(ref, `function () { const el = this.nodeType === 1 ? this : this.parentElement; return (${fn})(el) }`)
          out = v === undefined ? 'undefined' : JSON.stringify(v, null, 2)
        } else {
          const isFn = /^\s*(async\s+)?(function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(fn)
          // (Top-level await: in the console's mode a promise is only waited for when the expression awaits it.)
          const r = await page.evaluate(isFn ? `await (${fn})()` : fn)
          if (r.error) return { ...this.done(sb, `The page threw: ${cut(r.error, 4000)}`), isError: true }
          out = r.value !== undefined ? (typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2)) : r.description ?? String(r.type ?? 'undefined')
        }
        await this.settle(sb, page)
        return this.done(sb, cut(out ?? 'undefined'))
      }
      case 'browser_console_messages': {
        const only = args.onlyErrors === true
        const list = page.console.filter((c) => !only || c.level === 'error')
        page.newErrors = 0
        if (!list.length) return this.done(sb, only ? 'No console errors since the page loaded.' : 'No console messages since the page loaded.')
        return this.done(sb, cut(list.map((c) => `[${c.level}] ${c.text}${c.where ? `  (${c.where})` : ''}`).join('\n')))
      }
      case 'browser_network_requests': {
        const filter = str(args.filter)?.toLowerCase()
        const failedOnly = args.onlyFailed === true
        const list = page.requests.filter((r) => (!filter || r.url.toLowerCase().includes(filter)) && (!failedOnly || r.failed || (r.status ?? 0) >= 400))
        if (!list.length) return this.done(sb, 'No matching requests since the page loaded.')
        const line = (r: NetEntry): string => `${r.id}  ${r.method} ${r.failed ? `FAILED ${r.failed}` : r.status ?? '(pending)'}  ${r.url.length > 300 ? r.url.slice(0, 300) + '…' : r.url}${r.type ? `  [${r.type}]` : ''}`
        return this.done(sb, cut(list.map(line).join('\n')) + '\n\nbrowser_network_request with an id shows one in full (headers and bodies).')
      }
      case 'browser_network_request': {
        const idArg = str(args.id)
        const r = page.requests.find((x) => x.id === idArg)
        if (!r) return fail(`No request ${String(idArg)}. browser_network_requests lists them.`)
        const headers = (h?: Record<string, string>): string => Object.entries(h ?? {}).map(([k, v]) => `  ${k}: ${v}`).join('\n') || '  (none)'
        const post = await page.postData(r)
        const body = r.done && !r.failed ? await page.body(r) : { note: r.failed ? `(failed: ${r.failed})` : '(still loading)' }
        return this.done(sb, [
          `${r.method} ${r.url}`,
          `Status: ${r.failed ? `failed (${r.failed})` : `${r.status ?? 'pending'} ${r.statusText ?? ''}`.trim()}${r.mimeType ? `  ${r.mimeType}` : ''}`,
          `Request headers:\n${headers(r.requestHeaders)}`,
          ...(post !== undefined ? [`Request body:\n${cut(post)}`] : []),
          `Response headers:\n${headers(r.responseHeaders)}`,
          `Response body:\n${body.text !== undefined ? cut(body.text) : body.note}`
        ].join('\n\n'))
      }
      case 'browser_wait_for': {
        const text = str(args.text), gone = str(args.textGone)
        const time = Math.min(30, Math.max(0, num(args.time) ?? (text || gone ? 10 : 1)))
        if (!text && !gone) { await sleep(time * 1000); return this.done(sb, `Waited ${time} s.`) }
        const until = Date.now() + time * 1000
        const has = async (t: string): Promise<boolean> => (await page.evaluate(`!!document.body && document.body.innerText.includes(${JSON.stringify(t)})`)).value === true
        for (;;) {
          const ok = (!text || await has(text)) && (!gone || !(await has(gone)))
          if (ok) return this.done(sb, text ? `"${text}" is on the page.` : `"${gone}" is gone.`)
          if (Date.now() >= until) return { ...this.done(sb, text ? `"${text}" didn't appear within ${time} s.` : `"${gone}" was still there after ${time} s.`), isError: true }
          await sleep(200)
        }
      }
      case 'browser_resize': {
        const w = num(args.width), h = num(args.height)
        if (!w || !h) {
          await page.cdp('Emulation.clearDeviceMetricsOverride')
          return this.done(sb, 'The page is back to the size of the Browser tab.')
        }
        if (w < 200 || h < 200 || w > 4000 || h > 4000) return fail('width and height are between 200 and 4000.')
        await page.cdp('Emulation.setDeviceMetricsOverride', { width: Math.round(w), height: Math.round(h), deviceScaleFactor: 0, mobile: args.mobile === true })
        await sleep(150)
        return this.done(sb, `The page now lays out at ${Math.round(w)}×${Math.round(h)}${args.mobile === true ? ' as a mobile device' : ''} (browser_resize with no size undoes it).`)
      }
      default: return fail(`Unknown tool ${tool}.`)
    }
  }

  private async tabs(sb: SessionBrowser, args: Record<string, unknown>): Promise<BrowserToolReply> {
    const action = str(args.action) ?? 'list'
    const index = num(args.index)
    const list = (): string => sb.pages.length
      ? sb.pages.map((p, i) => `${i}: ${i === sb.current ? '(current) ' : ''}${p.wc.getTitle() || '(no title)'} — ${p.wc.getURL() || 'about:blank'}`).join('\n')
      : 'No tabs: the browser is closed.'
    switch (action) {
      case 'list': return reply(list())
      case 'new': {
        if (sb.pages.length >= MAX_BROWSER_PAGES) return fail(`At most ${MAX_BROWSER_PAGES} tabs per session. Close one first.`)
        await this.openPage(sb)
        const url = str(args.url)
        const err = url ? await this.navigate(sb, url) : null
        return this.done(sb, [err, list()].filter(Boolean).join('\n\n'))
      }
      case 'select': {
        if (index === undefined || !sb.pages[index]) return fail(`No tab ${String(args.index)}.\n${list()}`)
        sb.current = index
        this.remember(sb)
        this.place(sb)
        this.emit(sb)
        return this.done(sb, list())
      }
      case 'close': {
        const i = index ?? sb.current
        const p = sb.pages[i]
        if (!p) return fail(`No tab ${String(args.index)}.\n${list()}`)
        if (sb.pages.length === 1) this.closeAll(sb, true)
        else { p.destroy(); this.dropPage(sb, p) }
        return this.done(sb, list())
      }
      default: return fail('action is list, new, select or close.')
    }
  }

  private async screenshot(sb: SessionBrowser, page: BrowserPage, args: Record<string, unknown>): Promise<BrowserToolReply> {
    let vp = await page.viewport()
    const ref = str(args.ref)
    // In document coordinates, as the capture wants it.
    let clip: { x: number; y: number; width: number; height: number }
    let beyond = false
    let what = 'the visible part of the page'
    if (ref) {
      const backendNodeId = page.refs.get(ref)
      if (backendNodeId === undefined) return fail(`No element ${ref} in the last snapshot. Take a new browser_snapshot.`)
      await page.cdp('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined)
      const { model } = await page.cdp<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId }).catch(() => { throw new Error(`Element ${ref} isn't visible. Take a new browser_snapshot.`) })
      const xs = [model.border[0], model.border[2], model.border[4], model.border[6]], ys = [model.border[1], model.border[3], model.border[5], model.border[7]]
      // The box is relative to the viewport, which may just have scrolled.
      vp = await page.viewport()
      const x = Math.max(0, vp.x + Math.min(...xs)), y = Math.max(0, vp.y + Math.min(...ys))
      clip = { x, y, width: Math.max(1, vp.x + Math.max(...xs) - x), height: Math.max(1, vp.y + Math.max(...ys) - y) }
      beyond = x < vp.x || y < vp.y || x + clip.width > vp.x + vp.width || y + clip.height > vp.y + vp.height
      what = `element ${ref}`
    } else if (args.fullPage === true) {
      clip = { x: 0, y: 0, width: Math.max(vp.width, vp.contentWidth), height: Math.min(FULL_PAGE_MAX_HEIGHT, Math.max(vp.height, vp.contentHeight)) }
      beyond = true
      what = vp.contentHeight > FULL_PAGE_MAX_HEIGHT ? `the first ${FULL_PAGE_MAX_HEIGHT}px of the page` : 'the whole page'
    } else clip = { x: vp.x, y: vp.y, width: vp.width, height: vp.height }
    if (clip.width < 1 || clip.height < 1) return fail('The page has no size yet.')
    const scale = Math.min(1, SHOT_MAX_SIDE / Math.max(clip.width, clip.height))
    const data = await page.screenshot(clip, scale, beyond)
    const w = Math.round(clip.width * scale), h = Math.round(clip.height * scale)
    const coords = ref || beyond ? '' : scale === 1
      ? ' Image pixels are viewport CSS pixels (as browser_mouse_click_xy takes).'
      : ` The image is scaled by ${scale.toFixed(3)}: divide image coordinates by that for browser_mouse_click_xy.`
    return this.done(sb, `Screenshot of ${what}, ${w}×${h}.${coords}`, { data, mimeType: 'image/png' })
  }
}
