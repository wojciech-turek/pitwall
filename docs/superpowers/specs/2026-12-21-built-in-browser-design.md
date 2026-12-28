# A built-in browser per session — design

2026-12-21

## Intent

Every session gets a **Browser** tab (Claude | Shell | Browser | …): a real browser inside Pitwall that the
session's agent can open, read, click and type in, and that the user can use and watch too. The point is that
nobody has to install Chrome, Claude in Chrome, Playwright or any extension: Pitwall ships Chromium already
(Electron), so the browser comes with the app.

## Goals

- A Browser tab in every session, with an address bar, back, forward and reload. The user can browse in it.
- The session's agent (Claude Code or Codex) gets browser tools without any setup: open a URL, read the page,
  click, type, press keys, take a screenshot it can see, run JavaScript, read console messages and network requests.
- The agent can use the browser while the user is looking at another tab or another session.
- Each session has its own browser profile (cookies, logins, storage). It stays through archive (a resumed session
  keeps its logins) and is deleted 30 days after the session was archived.
- The user sees what the agent does, live, when the tab is open.

## Non-goals (v1)

- Extensions, a password manager, bookmarks, a history view, importing cookies from Chrome.
- Recording, tracing, PDF export.

## Anti-goals

- The agent must never be able to reach Pitwall's own window or another session's browser.
- No debug port open on the machine.
- The agent using the browser must never pull the user to the tab or take keyboard focus.

## Constraints and what was tested

A throwaway test (Electron 45, macOS, 2026-12-21) showed:

- A `WebContentsView` that is **not attached to the window** keeps its size and works fully through the Chrome
  DevTools Protocol (`webContents.debugger`): navigation, the accessibility tree, mouse clicks, text input,
  `Page.captureScreenshot` and `capturePage()` all worked.
- A `WebContentsView` attached with `setVisible(false)` reported a 0×0 viewport, so clicks by coordinate missed.
- A `<webview>` tag took clicks and typing when hidden, but screenshots (`Page.captureScreenshot` and
  `capturePage()`) hung in every arrangement, visible too.

So: **one `WebContentsView` per session, owned by the main process; attached to the window only while its tab is
on screen, detached (not hidden) otherwise.** Not `<webview>`.

Other constraints:

- A native view paints above the app's DOM. Dialogs, the command palette, menus and hover cards would be covered
  by it, so the view is detached while any of them is open (see Showing the view).
- Tested (Electron 45): Electron's DevTools and Pitwall's own debugger connection work on the same page at the
  same time, in either order of opening. So the user can open DevTools on a page the agent is driving.
- Sessions run in tmux (or the host process on Windows) and outlive the app. The browser lives in the app. With
  Pitwall closed the tools answer "Pitwall isn't open; the browser needs it."
- Tested: in a detached view with `setBackgroundThrottling(false)`, timers run at full speed and the page
  reports itself visible (without it: timers drop to about one a second and the page reports hidden). But
  **`requestAnimationFrame` does not fire at all** while nothing paints the page: 0 frames in 2 s, also in a
  hidden window, under another view, or in a window that is in the background. A screenshot forces a frame:
  a 1×1 `Page.captureScreenshot` every 50 ms gave about 3–4 frames a second. Electron's offscreen rendering
  gave 30 a second, but such a page can't be shown as a native view.
- Tested: a pop-up made with `setWindowOpenHandler` → `createWindow` returning
  `new WebContentsView({ webContents: options.webContents })` keeps `window.opener`, can `postMessage` to it,
  shares the profile and can close itself. (Making the view without `options.webContents` throws.)
- Not tested: any of this on Windows; real sites (only local test pages); Claude Code and Codex actually
  loading the server (see Left to the builder).

## Approaches

How the agent controls the browser:

1. **Browser tools Pitwall adds to every session (MCP) — chosen.** The tools are first-class for Claude and Codex,
   shaped like Playwright MCP's (which both models use well), and a screenshot comes back as an image the agent
   sees at once. Cost: a small MCP server to write, and one launch flag per agent.
2. `pitwall browser …` shell commands. Cheaper (the channel exists), but every step is a shell command (more
   permission prompts in manual mode) and a screenshot has to go through a file.
3. Letting Playwright MCP or chrome-devtools-mcp attach over a debug port. Dropped: those have to be downloaded,
   and a debug port lets any local program drive Pitwall itself.

The user chose 1 (2026-12-20).

How the page is shown: `WebContentsView` (chosen, by the test above) over `<webview>` (screenshots hang) and
offscreen rendering piped to a canvas (laggy for the user, more code).

## Design

### Parts

```
agent (claude / codex)
  └─ stdio ─ pitwall-browser MCP server      resources + src/cli-like bundle, runs on the app's Node
        └─ unix socket (named pipe on Windows), session token ─ CliServer  cmd "browser"
              └─ BrowserManager (main)  ── one BrowserPage per session: WebContentsView + CDP
                    └─ IPC ── renderer: BrowserTab (toolbar + the rectangle the view sits in)
```

**BrowserManager** (`src/main/browser/`), main process:

- `page(sessionId)` makes the session's page on first use (the user opens the tab, or the agent's first tool
  call): a `WebContentsView` with `partition: persist:browser-<sessionId>`, `sandbox: true`,
  `contextIsolation: true`, no preload, no Node. The debugger is attached at once. A plain Chrome user agent
  (no "Electron", no "Pitwall").
- It answers only for the session it is asked about; the CLI server passes the session id it took from the token.
- Detached size: the last size the tab had, else 1280×800.
- **Several pages per session.** A session's browser holds a list of pages, each its own `WebContentsView` on the
  session's one profile, one of them current. `window.open` and `target=_blank` open a new page that keeps its
  opener (so sign-in pop-ups such as "Sign in with Google" work and can close themselves); it becomes current.
  At most 8 pages per session; past that a new window loads in place. Only the current page is ever attached to
  the window. Permission requests (camera, location,
  notifications, …) are denied. Downloads go, without a dialog, to `<data dir>/browser-downloads/<sessionId>/`
  (not the session's private folder, which holds its token and settings); the path is reported to the agent.
- JavaScript dialogs (alert/confirm/prompt) never open as a native window. They are always caught through CDP
  (`Page.javascriptDialogOpening`), reported to the agent (see Tools), and shown to the user as a bar inside the
  Browser tab with OK/Cancel (and a text field for prompt). Whoever answers first, the agent's
  `browser_handle_dialog` or the user's click, wins.
- URLs the agent or the address bar may open: `http:`, `https:`, `about:blank`, and `file:` inside the session's
  worktree (its cwd when it has no worktree) or its downloads folder. Anything else is refused with a message.
- The page's last URL is saved on the session, so the tab comes back where it was after a restart (loaded when
  the tab is first shown or the agent first calls a tool, not at app start).
- Archive: the pages are destroyed; the profile, downloads and last URL stay, so a resumed session comes back
  signed in. Pitwall has no "delete an archived session", so: the profile (`session.clearStorageData()` and the
  partition's folder) and the downloads folder of a session archived more than 30 days ago are deleted at app
  start. The tab's ⋯ menu has "Clear browsing data" for the session. App quit: pages are destroyed, profiles stay.
- **Frames for pages nobody is looking at.** Every page gets `setBackgroundThrottling(false)`. While a page is
  detached and the agent is using it (from a tool call until 3 s after the last), Pitwall forces frames with a
  1×1 screenshot every 50 ms, so animations and code waiting on `requestAnimationFrame` move on, slowly (a few
  frames a second). Known limit: an off-screen page animates slowly and only while the agent is using it; it is
  smooth whenever its tab is on screen. `browser_wait_for` and the action tools don't depend on animation frames.
- It reports to the renderer, per session: url, title, loading, canGoBack/Forward, and "the agent is using it"
  (true from a tool call until 3 s after the last one).

**Showing the view.** `BrowserTab` (renderer) draws the toolbar and an empty rectangle, and tells main the
rectangle's place and size (a `ResizeObserver`, plus layout changes). Main attaches the view to the window with
those bounds. Main detaches it when: another tab is active, the session isn't in a pane, or a dialog, the
palette, a menu or a hover card is open. While detached-but-tab-active (an overlay is open), the rectangle shows
the page's last frame as a still image, so nothing flashes. Several panes can each show their own session's
browser.

**The tab.** `{ id: 'browser' }` joins `MainTab`, always present, after Shell and before Server. Under it, a row
of the session's pages (title, ✕, and + for a new one) shown when there is more than one page. Toolbar: back,
forward, reload/stop, a DevTools button (opens Electron's DevTools for the current page in its own window),
address bar (Enter loads; a bare word or phrase isn't searched, it gets `https://` or an
error), "open in default browser". A dot on the tab while the agent is using it (like the Server tab's dot). The
first time the tab is shown with no page: the session's dev server (`http://localhost:<first port>`) when it is
listening, else an empty page with the address bar focused. The Server tab's "Open localhost:PORT" opens the
Browser tab on that address; the external browser stays reachable from the Browser tab's own button.

**The MCP server** (`pitwall-browser`): one bundled JS file, built like `src/cli` (Node built-ins only, no SDK;
JSON-RPC over stdio by hand: `initialize`, `tools/list`, `tools/call`, `ping`). It runs on the app's Node
(`ELECTRON_RUN_AS_NODE=1`), reads the socket path and token from the environment it inherits from the session
(`PITWALL_CLI_SOCKET`, `PITWALL_CLI_TOKEN`: the token is never written into `mcp.json` or onto a command line), and for every `tools/call`
opens the socket, sends `{ cmd: 'browser', args: { tool, args } }`, and turns the reply into MCP content (text,
and an image for screenshots). It connects per call, so it survives Pitwall restarting. If the socket isn't
there: an error result saying Pitwall isn't open.

**Wiring into the agents** (`writeSessionFiles` and both launchers, `resources/bin/pitwall-launch` and
`src/host/launcher.ts`):

- Claude: `<session dir>/mcp.json` naming the server (command: the app's Node, args: the bundle, env:
  `ELECTRON_RUN_AS_NODE` only), passed with `--mcp-config`. The user's own MCP servers stay (no
  `--strict-mcp-config`). The session's settings file allows `mcp__pitwall-browser` so the tools don't prompt.
- Codex: the same server through `-c mcp_servers.pitwall-browser.…` on its command line, beside the hooks. The
  builder looks for Codex's own way to pre-approve one server's tools and uses it; if Codex has none, Codex asks
  as it does for any MCP tool, and that is accepted.
- A setting, "Browser tools for agents" (on by default), separate from the `pitwall` command's: either can be on
  without the other, and the agent note is put together from the parts that are on. (A Codex user with their own
  `developer_instructions` gets the tools without the note, as today with the `pitwall` note.) Off: no MCP config is
  written; the tab stays for the user.
- A line in the agent note: the session has a built-in browser, use its `browser_*` tools for web pages and for
  checking the app you're building; the user can see it.

**Windows: the same as macOS, in the same release** (the user's requirement). The tab and the agent's tools both
work there. The tools need the socket, which Windows gets from the "pitwall command on Windows" work (session
`s_eq4s75nj`, a named pipe behind `cliSocketPath`). Order: the browser is built first where it doesn't touch
that work (BrowserManager, the tab, the tools, the MCP server, macOS wiring); the Windows wiring
(`src/host/launcher.ts`, the `!windows` guards in `starter.ts`) is built on top of that branch once it is merged,
and the feature isn't done until the Windows CI jobs run the browser e2e (tab, socket command, MCP server) green.
The only difference left: no Server tab on Windows today, so the Browser tab starts on an empty page there.

### Tools

Named and shaped after Playwright MCP, so the models' habits carry over:

| Tool | Does |
|------|------|
| `browser_navigate(url)` | Loads a URL; waits for load (or 30 s). |
| `browser_navigate_back()` / `browser_navigate_forward()` / `browser_reload()` | History. |
| `browser_snapshot()` | The page as an accessibility tree in text, each interactive node with a `ref`. |
| `browser_click(ref, [doubleClick], [button])` | Scrolls the node into view, clicks its centre. |
| `browser_hover(ref)` | Moves the mouse over it. |
| `browser_type(ref, text, [submit], [clear])` | Focuses, types; `submit` presses Enter. |
| `browser_press_key(key)` | A key or chord (`Enter`, `Escape`, `Control+A`). |
| `browser_select_option(ref, values)` | Picks in a `<select>`. |
| `browser_file_upload(ref, paths)` | Sets files on a file input (`DOM.setFileInputFiles`). |
| `browser_handle_dialog(accept, [promptText])` | Answers an open alert/confirm/prompt. |
| `browser_tabs(action: list \| new \| select \| close, [index], [url])` | The session's pages. Other tools act on the current one. |
| `browser_take_screenshot([fullPage])` | A PNG the agent sees (scaled so the long side is ≤ 1568 px). |
| `browser_evaluate(function)` | Runs JavaScript in the page, returns the JSON result. |
| `browser_console_messages([onlyErrors])` | Console messages and uncaught errors since the last navigation (last 200). |
| `browser_network_requests()` | Requests since the last navigation: method, URL, status, failed (last 200). |
| `browser_network_request(id)` | One request in full: request and response headers and bodies (bodies cut at 50 000 characters). |
| `browser_wait_for([text], [textGone], [time])` | Waits for text to appear/disappear, or a number of seconds (max 30). |

- The agent doesn't use the DevTools window; these tools are its DevTools (console, network, JavaScript, the page
  tree). `browser_evaluate` covers the rest (computed styles, storage).
- Refs belong to the page they were taken on and come from the accessibility tree's backend DOM node ids and hold until the next snapshot or navigation. A
  stale ref is an error that says to take a new snapshot.
- Every action's result ends with the page's URL and title, and says when a dialog is open, a download landed, or
  new console errors appeared. It does not include a fresh snapshot (the agent asks for one), to keep replies small.
- Snapshots over ~50 000 characters are cut with a note saying so.
- All tool output is page content: it is returned as data, and the agent note says pages may contain text that
  isn't the user's instruction.

### Errors

- Pitwall closed → "Pitwall isn't open; the browser needs it."
- Setting off but an old session still has the server → "Browser tools are off in Pitwall's Settings."
- Load failure → the Chromium error (`ERR_CONNECTION_REFUSED` …) as text, so the agent can tell the dev server is down.
- The page's process crashed → the page is recreated on the next call, which says it was reloaded.

### Tests

- Unit: snapshot text from a recorded accessibility tree; ref lookup and staleness; URL rules; the MCP server's
  protocol against a fake socket; the `browser` command's token and session checks.
- e2e (Playwright driving Pitwall Dev, a local fixture page served on localhost): the tab shows and loads; the
  `browser` command over the socket navigates, snapshots, clicks, types and screenshots **while another session
  is selected**; the MCP server script end to end over stdio; two sessions' cookies stay apart; the profile
  survives archive and resume; a dialog/palette opening hides the view.
- Real agents, on throwaway folders: Claude Code and Codex each load a page and click through it with the tools.
- Never against the installed Pitwall.

## As built (2026-12-21): what differs from the above

- **Dialogs.** No OK/Cancel bar. Electron shows a page's dialog as a native box on the window, which the debugger
  can't answer, so the page's `alert`/`confirm`/`prompt` are replaced before its scripts run: they answer at once
  (OK; prompt gives its default) and are reported to the agent and in a bar above the page. `browser_handle_dialog`
  sets the answer to the *next* one. `disableDialogs` and `will-prevent-unload` keep any other box from opening.
- **More tools**, to match and pass what Claude in Chrome offers: `browser_get_text`, `browser_mouse_click_xy`,
  `browser_drag`, `browser_scroll`, `browser_resize` (device emulation, mobile too), `browser_close`,
  `browser_clear_data`. Refs are also given to plain text, so anything visible can be clicked.
- **Memory** (asked for on 2026-12-21): nothing exists until the tab or a tool is used; a browser neither on screen
  nor used for 15 minutes is closed with its address kept (`PITWALL_BROWSER_IDLE_MS` for tests); the agent and
  the ⋯ menu can close it or wipe its data; the menu shows the memory closing frees.
- **No helper process: the MCP server is inside Pitwall, over HTTP.** The stdio server described above was built
  first and measured: one idle helper (Electron as Node) per session is about 49 MB, used or not, which breaks the
  memory rule. So the tools are served by the main process at `http://127.0.0.1:<port>/mcp/<session id>`
  (`src/main/browser/http.ts`): one JSON-RPC message per POST, answered as JSON, nothing kept between requests.
  A request needs the session's token (`Authorization: Bearer …`, the `pitwall` command's token) and is refused
  if it carries an `Origin` or another `Host` (so no web page can make it). The port is saved and reused, so a
  running agent finds the endpoint again after Pitwall restarts. Claude gets it in `mcp.json` (owner-only, it
  holds the token); Codex gets the address and the *name* of the variable the token is in
  (`bearer_token_env_var="PITWALL_CLI_TOKEN"`), so the token is never on a command line. This is a listening port
  on the loopback interface, which the design above avoided; unlike a debug port it gives nothing without a
  session's token and reaches only that session's browser. Verified with real Claude Code 2.1 and Codex 0.179:
  both connect, neither asks before a tool (Claude by the allow rule, Codex by
  `default_tools_approval_mode="approve"`), both see screenshots. If Pitwall is closed, the agent's tool calls
  fail to connect, and an agent started while Pitwall is closed has no browser tools until it is restarted.
- **A new page loads `about:blank` before the debugger's first command**: on a view that has loaded nothing,
  `Page.enable` never answers.
- **Windows** is in the same change, and its CI jobs run the whole browser test (dev build and packaged app).
  What CI taught: on Windows a view in no window paints nothing at all, so a screenshot and a mouse-wheel event
  never complete there (clicks, typing and reading the page do). So on Windows and Linux a page nobody sees is
  kept in the **stage**: one invisible window (opacity 0, no taskbar entry, not focusable, mouse passes through)
  that exists only while such pages do, and is closed with the app's window so it is never the last one. In it a
  page paints as if on screen. macOS keeps such pages in no window, with the frame pump
  (`PITWALL_BROWSER_STAGE=1` tries the stage on a Mac). Tried on Windows only by CI, with stub agents: never on a
  real Windows PC, and never with real Claude Code or Codex there.
- **A tab an action opens is waited for**: a click that opens a new tab answers once that tab has loaded.
- **DevTools** is in the ⋯ menu, not a toolbar button.
- Not built: keyboard shortcuts inside the tab (⌘L, ⌘R); the text tree of frames from another site.

## Calls made here (not decided by the user)

- `WebContentsView` detached when off screen (from the test).
- Own profile per session (localhost cookies aren't separated by port, so a shared profile would mix parallel
  sessions' logins). The user saw this as a default and didn't object. Changed after review: the profile is kept
  through archive (archived sessions can be resumed) and deleted 30 days after it.
- The frame pump for off-screen pages, and accepting slow animation there.
- JavaScript dialogs as a bar in the tab, never a native window.
- Tools pre-allowed (no permission prompts), with a setting to turn them off.
- Up to 8 pages per session; pop-ups open as pages.
- `file:` only inside the worktree and the downloads folder; downloads to their own folder per session; permissions denied.
- Action results carry URL/title, not a snapshot.
- Plain Chrome user agent.

## Left to the builder

- First, before anything else is built, with real CLIs on throwaway folders: Claude Code loads the server from
  `--mcp-config`, the allow rule stops the prompts, and the server sees `PITWALL_CLI_SOCKET`/`PITWALL_CLI_TOKEN`
  in its environment; the same for Codex (0.177: whether `-c mcp_servers.…` still works beside the hooks, how its
  server gets the two variables, since Codex may pass MCP servers only a short list of variables, and whether it
  shows a screenshot returned as an image). If the environment isn't inherited, the launcher passes the two
  variables by name in the config; the token still never goes on a command line.
- Then: a real app with transitions (a React app with a modal and a route change) driven off screen, to see that
  the frame pump is enough. If it isn't, come back to the user: the fallback is offscreen rendering, which
  changes how the page is shown.
- That the still-image swap under overlays looks right; drop to a blank rectangle if it doesn't.
- The exact place overlays are detected (one "something is covering the panes" signal from the renderer).
- Keyboard shortcuts in the tab (⌘L, ⌘R, ⌘[ / ⌘]) without breaking the terminals' keys.
- How much memory a page takes and whether idle pages of exited sessions should be destroyed earlier.
