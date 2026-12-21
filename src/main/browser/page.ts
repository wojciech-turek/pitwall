import { randomUUID } from 'node:crypto'
import { release } from 'node:os'
import { app, WebContentsView, type WebContents } from 'electron'
import { identity, type Identity } from './identity'
import { parseChord, type Chord } from './keys'
import { renderSnapshot, type AXNode, type Snapshot } from './snapshot'

export interface ConsoleEntry { level: string; text: string; where?: string }
export interface NetEntry {
  id: string; requestId: string; loaderId?: string; method: string; url: string; type?: string
  status?: number; statusText?: string; mimeType?: string; failed?: string; done: boolean
  requestHeaders?: Record<string, string>; responseHeaders?: Record<string, string>; postData?: string; hasPostData?: boolean
}
export interface DialogNote { type: string; message: string; answer: string }

const KEEP = 200
const CDP_TIMEOUT_MS = 15_000
const DIALOG_BINDING = '__pitwallDialog'
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }

/**
 * Runs in every document before its own scripts. alert/confirm/prompt never open a window (a native box would
 * block the page and land on top of Pitwall): they answer at once and are reported. confirm says OK and prompt
 * gives its default, unless `__pitwallDialogNext` (set by browser_handle_dialog) says otherwise for the next one.
 */
const DIALOG_SCRIPT = `(() => {
  const report = (type, message, answer) => { try { window.${DIALOG_BINDING}(JSON.stringify({ type, message: String(message ?? ''), answer: String(answer) })) } catch {} }
  const next = () => { let top = window; try { top = window.top.__pitwallDialogNext !== undefined ? window.top : window } catch {} const p = top.__pitwallDialogNext; delete top.__pitwallDialogNext; return p }
  window.alert = (m) => { next(); report('alert', m, 'OK') }
  window.confirm = (m) => { const p = next(); const ok = p ? !!p.accept : true; report('confirm', m, ok ? 'OK' : 'Cancel'); return ok }
  window.prompt = (m, d) => { const p = next(); const ok = p ? !!p.accept : true; const v = ok ? (p && typeof p.promptText === 'string' ? p.promptText : (d === undefined ? '' : String(d))) : null; report('prompt', m, v === null ? 'Cancel' : JSON.stringify(v)); return v }
})()`

export interface PageHooks {
  /** Address, title, loading or history changed. */
  changed(): void
  /** The page is gone (closed itself, or was destroyed). */
  closed(): void
  dialog(note: DialogNote): void
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** One page of a session's browser: a WebContentsView driven through the DevTools protocol. */
export class BrowserPage {
  readonly id = randomUUID().slice(0, 8)
  readonly wc: WebContents
  console: ConsoleEntry[] = []
  requests: NetEntry[] = []
  /** ref → backend DOM node id, from the last snapshot. */
  refs = new Map<string, number>()
  /** Console errors not yet mentioned to the agent. */
  newErrors = 0
  crashed = false
  private seq = 0
  private closedSaid = false
  private pumping = false
  private identity: Identity | null = null

  constructor(readonly view: WebContentsView, private readonly hooks: PageHooks) {
    this.wc = view.webContents
    const wc = this.wc
    wc.setBackgroundThrottling(false)
    for (const e of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated'] as const) {
      wc.on(e as 'did-stop-loading', () => hooks.changed())
    }
    wc.on('destroyed', () => this.saidClosed())
    wc.on('render-process-gone', () => { this.crashed = true; hooks.changed() })
    // Leaving a page that asks "are you sure?" never opens a box: it leaves.
    wc.on('will-prevent-unload', (e) => e.preventDefault())
    wc.debugger.on('message', (_e, method, params, sessionId) => {
      if (method === 'Target.attachedToTarget') void this.child(String((params as { sessionId?: string }).sessionId ?? ''))
      else if (!sessionId) this.event(method, params as Record<string, unknown>) // a frame's own session reports nothing we read
    })
  }

  private saidClosed(): void {
    if (this.closedSaid) return
    this.closedSaid = true
    this.hooks.closed()
  }

  /** Attaches the debugger and turns on what the tools read. Safe to call again after a crash. */
  async init(): Promise<void> {
    const d = this.wc.debugger
    if (!d.isAttached()) d.attach('1.3')
    await this.cdp('Page.enable')
    await this.cdp('Runtime.enable')
    await this.cdp('Network.enable', { maxPostDataSize: 65536 })
    await this.cdp('Log.enable').catch(() => undefined)
    // The page believes it has the keyboard even when nobody is looking at it, so typing and focus handlers work.
    await this.cdp('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)
    // Says "Chrome" in the brand list too (see identity.ts), here and in every frame from another site.
    this.identity = identity(app.userAgentFallback, process.versions.chrome, process.platform, process.arch, process.platform === 'darwin' ? process.getSystemVersion() : release())
    await this.cdp('Emulation.setUserAgentOverride', { ...this.identity }).catch(() => undefined)
    await this.cdp('Target.setAutoAttach', AUTO_ATTACH).catch(() => undefined)
    await this.cdp('Runtime.addBinding', { name: DIALOG_BINDING })
    await this.cdp('Page.addScriptToEvaluateOnNewDocument', { source: DIALOG_SCRIPT })
    // The document already there (a pop-up's first one) gets it too.
    await this.cdp('Runtime.evaluate', { expression: DIALOG_SCRIPT }).catch(() => undefined)
  }

  /**
   * A frame from another site (or a worker) is a target of its own, which the page's identity doesn't reach: it gets
   * the same one before its first script runs. It waits for us, so it is always let go, whatever fails.
   */
  private async child(sessionId: string): Promise<void> {
    if (!sessionId || this.wc.isDestroyed()) return
    const send = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      this.wc.debugger.sendCommand(method, params, sessionId).catch(() => undefined)
    if (this.identity) await send('Emulation.setUserAgentOverride', { ...this.identity })
    await send('Target.setAutoAttach', AUTO_ATTACH)
    await send('Runtime.runIfWaitingForDebugger', {})
  }

  get alive(): boolean { return !this.wc.isDestroyed() }

  destroy(): void {
    if (this.wc.isDestroyed()) return
    try { if (this.wc.debugger.isAttached()) this.wc.debugger.detach() } catch { /* already gone */ }
    this.wc.close({ waitForBeforeUnload: false })
  }

  cdp<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs = CDP_TIMEOUT_MS): Promise<T> {
    if (this.wc.isDestroyed()) return Promise.reject(new Error('The page is closed.'))
    let timer: NodeJS.Timeout
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`The page didn't answer (${method}).`)), timeoutMs) })
    return Promise.race([this.wc.debugger.sendCommand(method, params) as Promise<T>, timeout]).finally(() => clearTimeout(timer))
  }

  private event(method: string, p: Record<string, unknown>): void {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const args = (p.args as { type?: string; value?: unknown; description?: string }[] | undefined) ?? []
        const text = args.map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description ?? a.type ?? '')).join(' ')
        const frame = (p.stackTrace as { callFrames?: { url: string; lineNumber: number }[] } | undefined)?.callFrames?.[0]
        const type = String(p.type)
        this.addConsole({ level: type === 'warning' ? 'warn' : type, text, where: frame?.url ? `${frame.url}:${frame.lineNumber + 1}` : undefined })
        break
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails as { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } } | undefined
        this.addConsole({ level: 'error', text: d?.exception?.description ?? d?.text ?? 'Uncaught error', where: d?.url ? `${d.url}:${(d.lineNumber ?? 0) + 1}` : undefined })
        break
      }
      case 'Log.entryAdded': {
        const e = p.entry as { level?: string; text?: string; url?: string; source?: string } | undefined
        if (e?.text && (e.level === 'error' || e.level === 'warning')) this.addConsole({ level: e.level === 'warning' ? 'warn' : 'error', text: e.text, where: e.url })
        break
      }
      case 'Runtime.bindingCalled':
        if (p.name === DIALOG_BINDING) {
          try {
            const d = JSON.parse(String(p.payload)) as DialogNote
            this.hooks.dialog({ type: String(d.type), message: String(d.message).slice(0, 500), answer: String(d.answer).slice(0, 200) })
          } catch { /* a page calling the binding with junk */ }
        }
        break
      case 'Page.frameNavigated': {
        const f = p.frame as { parentId?: string; loaderId?: string } | undefined
        if (f && !f.parentId) {
          // A new document: what the old one logged and asked for is history. Its own requests (same loader) stay.
          this.console = []
          this.newErrors = 0
          this.refs.clear()
          this.requests = this.requests.filter((r) => r.loaderId === f.loaderId)
        }
        break
      }
      case 'Network.requestWillBeSent': {
        const r = p.request as { url: string; method: string; headers?: Record<string, string>; postData?: string; hasPostData?: boolean }
        if (r.url.startsWith('data:')) break
        const requestId = String(p.requestId)
        // A redirect reuses the id: the earlier hop is finished.
        const prev = this.requests.find((x) => x.requestId === requestId && !x.done)
        if (prev) {
          const red = p.redirectResponse as { status?: number; statusText?: string; headers?: Record<string, string> } | undefined
          prev.done = true
          if (red) { prev.status = red.status; prev.statusText = red.statusText; prev.responseHeaders = red.headers }
        }
        this.requests.push({
          id: `r${++this.seq}`, requestId, loaderId: p.loaderId as string | undefined, method: r.method, url: r.url, type: p.type as string | undefined,
          requestHeaders: r.headers, postData: r.postData, hasPostData: r.hasPostData, done: false
        })
        if (this.requests.length > KEEP) this.requests.splice(0, this.requests.length - KEEP)
        break
      }
      case 'Network.responseReceived': {
        const e = this.findReq(p.requestId)
        const r = p.response as { status: number; statusText?: string; mimeType?: string; headers?: Record<string, string> }
        if (e) { e.status = r.status; e.statusText = r.statusText; e.mimeType = r.mimeType; e.responseHeaders = r.headers }
        break
      }
      case 'Network.loadingFinished': {
        const e = this.findReq(p.requestId)
        if (e) e.done = true
        break
      }
      case 'Network.loadingFailed': {
        const e = this.findReq(p.requestId)
        if (e) { e.done = true; e.failed = p.canceled ? 'cancelled' : String(p.errorText ?? 'failed') }
        break
      }
    }
  }

  private findReq(requestId: unknown): NetEntry | undefined {
    for (let i = this.requests.length - 1; i >= 0; i--) if (this.requests[i].requestId === requestId) return this.requests[i]
    return undefined
  }

  private addConsole(e: ConsoleEntry): void {
    this.console.push({ ...e, text: e.text.length > 2000 ? e.text.slice(0, 2000) + '…' : e.text })
    if (this.console.length > KEEP) this.console.splice(0, this.console.length - KEEP)
    if (e.level === 'error') this.newErrors++
  }

  /** Loads an address; resolves with an error text if it didn't load. */
  async load(url: string, timeoutMs = 30_000): Promise<string | null> {
    let timer: NodeJS.Timeout
    const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`Still loading after ${timeoutMs / 1000} s; the page may be usable.`), timeoutMs) })
    const load = this.wc.loadURL(url).then(() => null, (e: Error & { code?: string; errno?: number }) => {
      // A redirect by script, or a download, stops the first load: not a failure.
      if (e.code === 'ERR_ABORTED') return null
      return `Couldn't load ${url}: ${e.code ?? e.message}${e.errno ? ` (${e.errno})` : ''}.`
    })
    return Promise.race([load, timeout]).finally(() => clearTimeout(timer))
  }

  /** After an action: gives a navigation it started time to begin, then waits for the load (10 s at most). */
  async settle(): Promise<void> {
    await sleep(120)
    if (this.wc.isDestroyed() || !this.wc.isLoadingMainFrame()) return
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(t); this.wc.off('did-stop-loading', done); resolve() }
      const t = setTimeout(done, 10_000)
      this.wc.once('did-stop-loading', done)
    })
    await sleep(50)
  }

  /** A page that was just opened (a pop-up, a new tab): waits until it has an address and has loaded (10 s at most). */
  async settleNew(): Promise<void> {
    const until = Date.now() + 10_000
    while (Date.now() < until && !this.wc.isDestroyed() && (this.wc.getURL() === '' || this.wc.isLoadingMainFrame())) await sleep(50)
    await sleep(50)
  }

  async snapshot(): Promise<Snapshot> {
    const main = await this.cdp<{ nodes: AXNode[] }>('Accessibility.getFullAXTree')
    const trees: { nodes: AXNode[]; frameUrl?: string }[] = [{ nodes: main.nodes }]
    type Frame = { frame: { id: string; url: string }; childFrames?: Frame[] }
    const tree = await this.cdp<{ frameTree: Frame }>('Page.getFrameTree').catch(() => null)
    const frames: { id: string; url: string }[] = []
    const walk = (f: Frame): void => { for (const c of f.childFrames ?? []) { frames.push(c.frame); walk(c) } }
    if (tree) walk(tree.frameTree)
    for (const f of frames.slice(0, 20)) {
      const sub = await this.cdp<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', { frameId: f.id }).catch(() => null)
      if (sub?.nodes.length) trees.push({ nodes: sub.nodes, frameUrl: f.url })
    }
    const snap = renderSnapshot(trees)
    this.refs = snap.refs
    return snap
  }

  private node(ref: string): number {
    const id = this.refs.get(ref.replace(/^\[?ref=|\]$/g, ''))
    if (id === undefined) throw new Error(`No element ${ref} in the last snapshot of this page. Take a new browser_snapshot and use a ref from it.`)
    return id
  }

  /** The centre of the element, in viewport CSS pixels, after scrolling it into view. */
  async point(ref: string): Promise<{ x: number; y: number }> {
    const backendNodeId = this.node(ref)
    try {
      await this.cdp('DOM.scrollIntoViewIfNeeded', { backendNodeId })
      const { quads } = await this.cdp<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId })
      const q = quads.find((x) => x.length === 8)
      if (!q) throw new Error('not visible')
      return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 }
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e)
      if (/No node|Could not find|does not belong/i.test(m)) throw new Error(`Element ${ref} is no longer on the page. Take a new browser_snapshot.`)
      throw new Error(`Element ${ref} isn't visible on the page (${m}). Take a new browser_snapshot, or use browser_evaluate.`)
    }
  }

  /** Runs a function with the element as `this` (and first argument). */
  async onElement<T>(ref: string, fn: string, args: unknown[] = []): Promise<T> {
    const { object } = await this.cdp<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId: this.node(ref) })
      .catch(() => { throw new Error(`Element ${ref} is no longer on the page. Take a new browser_snapshot.`) })
    const r = await this.cdp<{ result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true, userGesture: true
    })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'The page threw an error.')
    return r.result.value as T
  }

  async mouse(type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', x: number, y: number, o: { button?: string; clickCount?: number; modifiers?: number } = {}): Promise<void> {
    const button = o.button ?? (type === 'mouseMoved' ? 'none' : 'left')
    await this.cdp('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mousePressed' ? (button === 'right' ? 2 : button === 'middle' ? 4 : 1) : 0, clickCount: o.clickCount ?? (type === 'mouseMoved' ? 0 : 1), modifiers: o.modifiers ?? 0 })
  }

  async clickAt(x: number, y: number, o: { button?: string; double?: boolean; modifiers?: number } = {}): Promise<void> {
    const button = o.button ?? 'left'
    await this.mouse('mouseMoved', x, y, { modifiers: o.modifiers })
    for (let i = 1; i <= (o.double ? 2 : 1); i++) {
      await this.mouse('mousePressed', x, y, { button, clickCount: i, modifiers: o.modifiers })
      await this.mouse('mouseReleased', x, y, { button, clickCount: i, modifiers: o.modifiers })
    }
  }

  async wheel(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY })
  }

  async key(chord: Chord): Promise<void> {
    const { spec, modifiers, commands } = chord
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers }
    await this.cdp('Input.dispatchKeyEvent', { type: spec.text ? 'keyDown' : 'rawKeyDown', ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}), ...(commands ? { commands } : {}) })
    await this.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  async press(key: string): Promise<void> {
    const chord = parseChord(key, process.platform === 'darwin')
    if (typeof chord === 'string') throw new Error(chord)
    await this.key(chord)
  }

  async insertText(text: string): Promise<void> {
    await this.cdp('Input.insertText', { text })
  }

  /** Key by key, for pages that listen to each keystroke. */
  async typeSlowly(text: string): Promise<void> {
    for (const ch of text) {
      if (ch === '\n') await this.press('Enter')
      else {
        const chord = parseChord(ch, false)
        if (typeof chord === 'string' || !chord.spec.text) await this.insertText(ch)
        else await this.key(chord)
      }
      await sleep(15)
    }
  }

  async evaluate(expression: string, timeoutMs = 30_000): Promise<{ value?: unknown; description?: string; type?: string; error?: string }> {
    const r = await this.cdp<{ result: { type?: string; value?: unknown; description?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, replMode: true }, timeoutMs)
    if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'The page threw an error.' }
    return { value: r.result.value, description: r.result.description, type: r.result.type }
  }

  async viewport(): Promise<{ width: number; height: number; contentWidth: number; contentHeight: number }> {
    const m = await this.cdp<{ cssVisualViewport: { clientWidth: number; clientHeight: number }; cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics')
    return { width: Math.round(m.cssVisualViewport.clientWidth), height: Math.round(m.cssVisualViewport.clientHeight), contentWidth: Math.ceil(m.cssContentSize.width), contentHeight: Math.ceil(m.cssContentSize.height) }
  }

  /** A PNG (base64) of the viewport, the whole page, or one rectangle; `scale` makes the image smaller than the CSS pixels. */
  async screenshot(
    clip: { x: number; y: number; width: number; height: number } | null, scale: number, beyondViewport = false, timeoutMs = 20_000, fromSurface = true
  ): Promise<string> {
    const r = await this.cdp<{ data: string }>('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: beyondViewport, ...(fromSurface ? {} : { fromSurface: false }), ...(clip ? { clip: { ...clip, scale } } : {})
    }, timeoutMs)
    return r.data
  }

  /** Forces a frame, so a page nobody is looking at still animates a little. Never overlaps itself. */
  async pump(): Promise<void> {
    if (this.pumping || this.wc.isDestroyed() || !this.wc.debugger.isAttached()) return
    this.pumping = true
    try {
      await this.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }, 2000)
    } catch { /* a page mid-navigation: next tick */ } finally {
      this.pumping = false
    }
  }

  async body(e: NetEntry): Promise<{ text?: string; note?: string }> {
    try {
      const r = await this.cdp<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: e.requestId })
      if (r.base64Encoded) return { note: `(binary, ${Math.round(r.body.length * 0.75)} bytes)` }
      return { text: r.body }
    } catch {
      return { note: '(the body is no longer kept by the browser)' }
    }
  }

  async postData(e: NetEntry): Promise<string | undefined> {
    if (e.postData !== undefined) return e.postData
    if (!e.hasPostData) return undefined
    return this.cdp<{ postData: string }>('Network.getRequestPostData', { requestId: e.requestId }).then((r) => r.postData, () => undefined)
  }
}
