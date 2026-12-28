/** The built-in browser: what the renderer knows about a session's browser, and what it can ask of it. */

export interface BrowserPageState { id: string; url: string; title: string; loading: boolean }

export interface BrowserState {
  /** Open pages (each a real Chromium page using memory). Empty: the browser is closed. */
  pages: BrowserPageState[]
  /** The page shown, and the one the agent's tools act on. */
  current: string | null
  canGoBack: boolean
  canGoForward: boolean
  /** The agent used the browser in the last few seconds. */
  agentActive: boolean
  /** Closed to save memory, with this address to reopen when it is next shown or used. */
  suspended?: string
  /** The last thing worth telling the user: a dialog the page raised, a download, a refused address. */
  notice?: string
  /** Memory of the browser's page processes, MB (0 when closed). */
  memoryMB: number
}

export const EMPTY_BROWSER: BrowserState = { pages: [], current: null, canGoBack: false, canGoForward: false, agentActive: false, memoryMB: 0 }

/** A rectangle in the window, in CSS pixels of the app's own page. */
export interface BrowserBounds { x: number; y: number; width: number; height: number }

export type BrowserAction =
  /** The tab is on screen at these bounds: the current page is drawn there (a closed browser with an address reopens). */
  | { type: 'show'; bounds: BrowserBounds }
  /** The tab is no longer on screen (or something covers it). */
  | { type: 'hide' }
  /** A still image of the current page (a data URL), to show while something covers the tab. */
  | { type: 'still' }
  | { type: 'navigate'; url: string }
  | { type: 'back' } | { type: 'forward' } | { type: 'reload' } | { type: 'stop' }
  | { type: 'newPage'; url?: string }
  | { type: 'selectPage'; pageId: string }
  | { type: 'closePage'; pageId: string }
  | { type: 'devtools' }
  | { type: 'focus' }
  /** Closes every page: the memory is freed, logins stay. */
  | { type: 'close' }
  /** Closes every page and deletes the session's cookies, storage, cache and downloads. */
  | { type: 'clearData' }
  | { type: 'dismissNotice' }

export type BrowserActionResult = { ok: true; still?: string } | { ok: false; error: string }

/** What a browser tool answers the agent: text, perhaps an image (base64). */
export interface BrowserToolReply { text: string; image?: { data: string; mimeType: string }; isError?: boolean }

/** At most this many pages per session. */
export const MAX_BROWSER_PAGES = 8
