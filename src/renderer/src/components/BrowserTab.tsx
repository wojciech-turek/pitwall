import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { BrowserAction, BrowserBounds } from '@shared/browser'
import { MAX_BROWSER_PAGES } from '@shared/browser'
import { pageLabel, shownAddress, useBrowser } from '../state/browser'
import { useToast } from '../state/toast'
import Menu from './Menu'

/** Things drawn above the panes. The browser's page is a native view on top of everything, so it steps aside for them. */
const OVERLAYS = '.backdrop, .palette-backdrop, .menu-pop, .hover-card, .toast, .drop-layer, .drop-preview'

const intersects = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/** True when something of the app's own covers part of `el` (a dialog, the palette, a menu, a drag in progress). */
function isCovered(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  if (r.width < 1 || r.height < 1) return false
  // A divider or the sidebar's edge is being dragged: the pointer must not land in the page, and a still image resizes smoothly.
  if (document.querySelector('.pane-resizing-row, .pane-resizing-column, .resizing-sidebar')) return true
  for (const o of document.querySelectorAll<HTMLElement>(OVERLAYS)) {
    if (!el.contains(o) && intersects(r, o.getBoundingClientRect())) return true
  }
  // Anything else on top (a popover this list doesn't know): look at what is actually there.
  for (let i = 1; i <= 3; i++) {
    for (let j = 1; j <= 3; j++) {
      const top = document.elementFromPoint(r.left + (r.width * i) / 4, r.top + (r.height * j) / 4)
      if (top && top !== el && !el.contains(top)) return true
    }
  }
  return false
}

const send = (sessionId: string, action: BrowserAction): ReturnType<typeof window.pitwall.browser> => window.pitwall.browser(sessionId, action)

/**
 * A session's built-in browser: the toolbar and the rectangle its page is drawn in. The page itself is a native view
 * main places over that rectangle; this component says where it is, and takes it off screen whenever the tab isn't
 * showing or something covers it (a still image stands in meanwhile).
 */
export default function BrowserTab({ sessionId, devPort }: { sessionId: string; devPort?: number }): React.JSX.Element {
  const st = useBrowser(sessionId)
  const toast = useToast((s) => s.show)
  const view = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [covered, setCovered] = useState(false)
  const [still, setStill] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const current = st.pages.find((p) => p.id === st.current)
  const address = editing ?? shownAddress(current?.url)
  const hasPage = st.pages.length > 0

  const act = useCallback(async (action: BrowserAction): Promise<boolean> => {
    const r = await send(sessionId, action)
    if (!r.ok) toast(r.error)
    return r.ok
  }, [sessionId, toast])

  // Watch for anything of the app's that comes to lie over the page.
  useEffect(() => {
    const el = view.current
    if (!el) return
    let frame = 0
    const check = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setCovered(isCovered(el)))
    }
    const mo = new MutationObserver(check)
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'open'] })
    check()
    return () => { mo.disconnect(); cancelAnimationFrame(frame) }
  }, [])

  // Tell main where the page goes; again whenever the rectangle moves or changes size.
  const last = useRef('')
  useLayoutEffect(() => {
    const el = view.current
    if (!el) return
    if (covered) return
    let gone = false
    const place = (): void => {
      if (gone) return
      const r = el.getBoundingClientRect()
      if (r.width < 1 || r.height < 1) return
      const bounds: BrowserBounds = { x: r.left, y: r.top, width: r.width, height: r.height }
      const key = JSON.stringify(bounds)
      if (key === last.current) return
      last.current = key
      void send(sessionId, { type: 'show', bounds }).then(() => { if (!gone) setStill(null) })
    }
    const ro = new ResizeObserver(place)
    ro.observe(el)
    window.addEventListener('resize', place)
    // A move with no change of size (a divider elsewhere, the page row appearing) fires no ResizeObserver.
    const poll = setInterval(place, 400)
    place()
    return () => {
      gone = true
      ro.disconnect()
      window.removeEventListener('resize', place)
      clearInterval(poll)
      last.current = ''
    }
  }, [sessionId, covered])

  // Covered: a still image takes the page's place, then the page leaves the window.
  useEffect(() => {
    if (!covered) return
    let gone = false
    void send(sessionId, { type: 'still' }).then((r) => {
      if (gone) return
      if (r.ok && r.still) setStill(r.still)
      void send(sessionId, { type: 'hide' })
    })
    return () => { gone = true }
  }, [sessionId, covered])

  // The tab is going away (another tab, another session in this pane).
  useEffect(() => () => { void send(sessionId, { type: 'hide' }) }, [sessionId])

  const go = (): void => {
    const url = (editing ?? '').trim()
    setEditing(null)
    input.current?.blur()
    if (!url) return
    void act({ type: 'navigate', url }).then((ok) => { if (ok) void send(sessionId, { type: 'focus' }) })
  }

  const menu = [
    ...(st.pages.length < MAX_BROWSER_PAGES ? [{ label: 'New tab', testId: 'browser-new-page', onClick: () => { void act({ type: 'newPage' }).then(() => input.current?.focus()) } }] : []),
    ...(hasPage ? [{ label: 'Open DevTools', testId: 'browser-devtools', onClick: () => { void act({ type: 'devtools' }) } }] : []),
    ...(current && /^https?:/i.test(current.url) ? [{ label: 'Open in default browser', testId: 'browser-external', onClick: () => { void window.pitwall.openExternal(current.url) } }] : []),
    ...(hasPage || st.suspended ? [{ label: `Close browser${st.memoryMB ? ` (frees ${st.memoryMB} MB)` : ''}`, testId: 'browser-close', onClick: () => { void act({ type: 'close' }) } }] : []),
    { label: 'Clear browsing data…', testId: 'browser-clear', danger: true, onClick: () => {
      if (window.confirm("Delete this session's cookies, logins, storage, cache and downloads, and close its browser?")) void act({ type: 'clearData' })
    } }
  ]

  return (
    <div className="browser-pane" data-testid="browser-pane">
      {st.pages.length > 1 && (
        <div className="browser-pages" role="tablist" aria-label="Browser tabs">
          {st.pages.map((p) => (
            <div key={p.id} role="tab" aria-selected={p.id === st.current} className={`browser-page${p.id === st.current ? ' active' : ''}`}
              data-testid="browser-page" title={p.url} onClick={() => { void act({ type: 'selectPage', pageId: p.id }) }}>
              <span className="browser-page-label">{pageLabel(p)}</span>
              <button className="tab-close" aria-label={`Close ${pageLabel(p)}`}
                onClick={(e) => { e.stopPropagation(); void act({ type: 'closePage', pageId: p.id }) }}>✕</button>
            </div>
          ))}
        </div>
      )}
      <div className="browser-bar">
        <button className="icon-btn" data-testid="browser-back" title="Back" aria-label="Back" disabled={!st.canGoBack} onClick={() => { void act({ type: 'back' }) }}>←</button>
        <button className="icon-btn" data-testid="browser-forward" title="Forward" aria-label="Forward" disabled={!st.canGoForward} onClick={() => { void act({ type: 'forward' }) }}>→</button>
        {current?.loading
          ? <button className="icon-btn" data-testid="browser-stop" title="Stop" aria-label="Stop" onClick={() => { void act({ type: 'stop' }) }}>✕</button>
          : <button className="icon-btn" data-testid="browser-reload" title="Reload" aria-label="Reload" disabled={!hasPage} onClick={() => { void act({ type: 'reload' }) }}>↻</button>}
        <form className="browser-address" onSubmit={(e) => { e.preventDefault(); go() }}>
          <input ref={input} data-testid="browser-address" value={address} spellCheck={false} autoCapitalize="off" autoCorrect="off"
            placeholder="Type an address: localhost:3000, example.com" aria-label="Address"
            onFocus={(e) => { setEditing(shownAddress(current?.url)); e.target.select() }}
            onChange={(e) => setEditing(e.target.value)}
            onBlur={() => setEditing(null)}
            onKeyDown={(e) => { if (e.key === 'Escape') { setEditing(null); e.currentTarget.blur() } }} />
        </form>
        {st.agentActive && <span className="browser-agent" data-testid="browser-agent" role="status">Agent is using it</span>}
        <Menu items={menu} testId="browser-menu" label="Browser actions" />
      </div>
      {st.notice && (
        <div className="browser-notice" data-testid="browser-notice" role="status">
          <span>{st.notice}</span>
          <button className="tab-close" aria-label="Dismiss" onClick={() => { void send(sessionId, { type: 'dismissNotice' }) }}>✕</button>
        </div>
      )}
      <div className="browser-view" ref={view} data-testid="browser-view">
        {still && hasPage && <img className="browser-still" src={still} alt="" draggable={false} />}
        {!hasPage && (
          <div className="main-hint browser-empty" data-testid="browser-empty">
            <p>No page is open. Type an address above, or ask the agent to open one.</p>
            {devPort !== undefined && (
              <button className="btn" data-testid="browser-open-dev" onClick={() => { void act({ type: 'navigate', url: `http://localhost:${devPort}` }) }}>
                Open localhost:{devPort}
              </button>
            )}
            <p className="muted-text">Nothing runs, and no memory is used, until a page is opened. This session has its own cookies and logins.</p>
          </div>
        )}
      </div>
    </div>
  )
}
