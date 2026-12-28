import { dirname } from 'node:path'
import { ipcMain, shell } from 'electron'
import { IPC } from '@shared/api'
import type { AgentKind, NewSessionInput, StartResult, TermKind } from '@shared/types'
import type { BrowserAction } from '@shared/browser'
import type { BrowserManager } from './browser/manager'
import type { LauncherChoice, SessionBackend } from './backend'
import type { ChangesService } from './changes'
import type { Exec } from './exec'
import { formatAgentReference, listSessionFiles, readForEditor, writeFromEditor } from './files'
import type { GitClient } from './git'
import { settingsFrom, type Store } from './store'
import { findStrayWorktrees, knownLiveWorktrees, removeStrayWorktrees, strayCandidates, worktreeSize } from './stray-worktrees'
import { claudeTmuxName } from './tmux'
import type { SessionHistory } from './history'
import { listGhAccounts, listSshKeys } from './identity'
import type { AppPaths } from './paths'
import { openInCursorCommand } from './platform'
import type { ProjectService } from './projects'
import type { PtyBridge } from './pty-bridge'
import { archiveSession, checkArchive } from './sessions/archive'
import type { SessionManager } from './sessions/manager'
import type { KeyedMutex } from './sessions/mutex'
import { APP_VERSION } from '@shared/version'
import { PARK_AFTER_MS } from '@shared/parking'
import type { UpdateChecker } from './updates'
import { loginTermId } from './accounts-service'
import type { AllAccounts } from './all-accounts'
import type { CodexAccounts } from './codex-accounts'
import type { UsageTracker } from './usage'
import type { SystemMonitor } from './system-monitor'
import type { PrPoller } from './pr'
import type { ContinueScheduler } from './sessions/continue-at'
import type { AccountMover } from './sessions/mover'
import type { AgentSwitcher } from './sessions/switcher'
import { checksMessage, fetchReviewThreads, reviewsMessage } from './pr-feedback'
import type { RemoteService } from './remote/service'

export interface IpcDeps {
  manager: SessionManager
  changes: ChangesService
  store: Store
  git: GitClient
  backend: SessionBackend
  projects: ProjectService
  bridge: PtyBridge
  paths: AppPaths
  exec: Exec
  env: Record<string, string>
  home: string
  mutex: KeyedMutex
  history: Pick<SessionHistory, 'search' | 'forgetFiles'>
  usage: Pick<UsageTracker, 'current' | 'onChange'>
  accounts: Pick<AllAccounts, 'list' | 'onChange' | 'beginAdd' | 'finishAdd' | 'cancelAdd' | 'remove' | 'copyFromDefault' | 'endLogin' | 'setActive'>
  /** Codex's usage, asked for when its tab is shown (absent on Windows). */
  codexUsage?: Pick<CodexAccounts, 'looked'> | null
  mover: Pick<AccountMover, 'request' | 'requestAll' | 'cancel' | 'moveBack' | 'countMovable' | 'settleOn'>
  /** Switching a session's agent ("Continue in …"). */
  switcher?: Pick<AgentSwitcher, 'request' | 'cancel'>
  systemStats: Pick<SystemMonitor, 'current' | 'onChange'>
  updates: Pick<UpdateChecker, 'state' | 'checkNow' | 'onChange' | 'hasFeed'>
  pr: Pick<PrPoller, 'feedbackContext'>
  remote: Pick<RemoteService, 'view' | 'onChange' | 'link' | 'cancelLink' | 'unlink' | 'setOn' | 'setDeleteOnOff' | 'answerTrust' | 'removeDevice' | 'setShare' | 'setPicked' | 'setAllow'>
  continueAt: Pick<ContinueScheduler, 'schedule' | 'cancel'>
  /** Every session's built-in browser. */
  browser?: Pick<BrowserManager, 'action' | 'states'>
  /** True for an unpackaged (dev) run. */
  dev: boolean
  /** What starts Claude (archiving relaunches it when the worktree can't be removed). */
  launcher?: LauncherChoice
  /** Sends to the renderer; a no-op when there is no window. */
  send: (channel: string, ...args: unknown[]) => void
  /** The sessions visible in the renderer's panes; main combines them with window focus. */
  onViewing: (sessionIds: string[]) => void
}

/** A paste while Claude asks a question (or for permission) would land in the answer. */
const ANSWER_FIRST = 'Claude is waiting for your answer. Answer it first, then send this.'

/** How long a hidden terminal waits before parking; PITWALL_PARK_AFTER_MS (an integer of at least 100) overrides, for tests. */
function parkAfterMs(): number {
  const n = Number(process.env.PITWALL_PARK_AFTER_MS)
  return Number.isInteger(n) && n >= 100 ? n : PARK_AFTER_MS
}

/** Registers every IPC handler and wires manager snapshots to the renderer. Returns a disposer. */
export function registerIpc(d: IpcDeps): () => void {
  const { manager, projects, bridge, paths, exec, env, send, store, git, backend } = d
  const handle = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown): void => {
    ipcMain.handle(channel, (_e, ...args) => fn(...(args as A)))
  }
  const on = <A extends unknown[]>(channel: string, fn: (...args: A) => void): void => {
    ipcMain.on(channel, (_e, ...args) => fn(...(args as A)))
  }

  handle(IPC.getSnapshot, () => manager.snapshot())
  handle(IPC.getUsage, () => d.usage.current())
  const accountId = (id: unknown): string => {
    if (typeof id !== 'string' || !id) throw new Error('Invalid account.')
    return id
  }
  handle(IPC.getAccounts, () => d.accounts.list())
  // The renderer gets the terminal to show, not the folder.
  const agentArg = (a: unknown): AgentKind => (a === 'codex' ? 'codex' : 'claude')
  handle(IPC.beginAddAccount, async (agent: unknown) => {
    const { addId } = await d.accounts.beginAdd(agentArg(agent))
    return { addId, termId: loginTermId(addId) }
  })
  handle(IPC.finishAddAccount, (id: unknown) => d.accounts.finishAdd(accountId(id)))
  handle(IPC.cancelAddAccount, (id: unknown) => d.accounts.cancelAdd(accountId(id)))
  handle(IPC.removeAccount, (id: unknown) => d.accounts.remove(accountId(id)))
  handle(IPC.copyAccountSettings, (id: unknown) => d.accounts.copyFromDefault(accountId(id)))
  handle(IPC.endAccountLogin, (id: unknown) => d.accounts.endLogin(accountId(id)))
  handle(IPC.countMovable, (id: unknown, agent: unknown) => d.mover.countMovable(accountId(id), agentArg(agent)))
  handle(IPC.setActiveAccount, async (id: unknown, moveRunning: unknown, agent: unknown) => {
    const target = accountId(id)
    const a = agentArg(agent)
    await d.accounts.setActive(target, a)
    // Sessions already on it stop waiting to move away: switching back cancels.
    await d.mover.settleOn(target, a)
    return moveRunning === true ? d.mover.requestAll(target, a) : { now: 0, later: 0 }
  })
  handle(IPC.getSystemStats, () => d.systemStats.current())
  handle(IPC.appInfo, () => ({ version: APP_VERSION, dev: d.dev, updateFeed: d.updates.hasFeed(), parkAfterMs: parkAfterMs() }))
  handle(IPC.getUpdateState, () => d.updates.state())
  handle(IPC.checkForUpdates, () => d.updates.checkNow())
  // Pitwall Remote. Everything here is done by the person at this computer; nothing in it can be asked for from the website.
  handle(IPC.getRemote, () => d.remote.view())
  handle(IPC.remoteLink, (serverUrl: unknown, name: unknown) => {
    if (typeof serverUrl !== 'string' || typeof name !== 'string') throw new Error('Invalid request.')
    return d.remote.link(serverUrl.slice(0, 300), name)
  })
  handle(IPC.remoteCancelLink, () => d.remote.cancelLink())
  handle(IPC.remoteUnlink, () => d.remote.unlink())
  handle(IPC.remoteSetOn, (on: unknown, autoOff: unknown) =>
    d.remote.setOn(on === true, autoOff === '8h' || autoOff === '24h' || autoOff === 'never' ? autoOff : undefined))
  handle(IPC.remoteSetDeleteOnOff, (v: unknown) => d.remote.setDeleteOnOff(v === true))
  handle(IPC.remoteAnswerTrust, (id: unknown, approve: unknown, days: unknown) =>
    (typeof id === 'string' ? d.remote.answerTrust(id, approve === true, days === 30 ? 30 : undefined) : undefined))
  handle(IPC.remoteSetShare, (mode: unknown) => d.remote.setShare(mode === 'picked' ? 'picked' : 'all'))
  handle(IPC.remoteSetAllow, (what: unknown, on: unknown) => (what === 'write' || what === 'start' ? d.remote.setAllow(what, on === true) : undefined))
  handle(IPC.remoteSetPicked, (id: unknown, on: unknown) => (typeof id === 'string' ? d.remote.setPicked(id, on === true) : undefined))
  handle(IPC.remoteRemoveDevice, (id: unknown) => (typeof id === 'string' ? d.remote.removeDevice(id) : undefined))
  handle(IPC.listSshKeys, () => listSshKeys(paths.sshDir))
  handle(IPC.listGhAccounts, () => listGhAccounts(paths.ghBin, exec, env))
  handle(IPC.createProject, (i: Parameters<ProjectService['createProject']>[0]) => projects.createProject(i))
  handle(IPC.updateProject, (id: string, i: Parameters<ProjectService['updateProject']>[1]) => projects.updateProject(id, i))
  handle(IPC.removeProject, (id: string) => projects.removeProject(id))
  handle(IPC.addFolder, (projectId: string) => projects.addFolder(projectId))
  handle(IPC.confirmAddFolder, (projectId: string, path: string, overwrite: boolean) =>
    projects.confirmAddFolder(projectId, path, overwrite))
  handle(IPC.removeSubProject, (id: string) => projects.removeSubProject(id))
  handle(IPC.updateSubProject, (id: string, patch: { setupCommand?: string; teardownCommand?: string; devCommand?: string }) => projects.updateSubProject(id, patch))
  handle(IPC.prepareNewSession, (id: string) => manager.prepareNew(id))
  // Only continueConversation continues an outside conversation: it checks it and keeps Claude to the worktree.
  // Only the pitwall command (over its socket) says who started a session or gives it a first prompt.
  // Bypass permissions only on a literal true; Codex only when asked for by name (anything else is Claude).
  handle(IPC.startSession, (i: NewSessionInput) => {
    const { bypassPermissions, agent, ...rest } = i
    return manager.start({
      ...rest, continueClaudeId: undefined, continuedFrom: undefined, createdBy: undefined, initialPrompt: undefined,
      ...(bypassPermissions === true ? { bypassPermissions: true } : {}),
      agent: agent === 'codex' ? 'codex' : 'claude'
    }, (p) => send(IPC.startProgress, p))
  })
  handle(IPC.renameSession, (id: string, title: string) => manager.rename(id, title))
  handle(IPC.setProjectMuted, (id: string, muted: boolean) => projects.setProjectMuted(id, muted === true))
  handle(IPC.markSessionUnread, (id: string) => manager.markUnread(id))
  handle(IPC.setSessionPinned, (id: string, pinned: boolean) => manager.setPinned(id, pinned === true))
  on(IPC.sessionOpened, (id: unknown) => { if (typeof id === 'string') manager.sessionOpened(id) })
  on(IPC.codexUsageShown, (opened: unknown) => { d.codexUsage?.looked(opened === true) })
  handle(IPC.termOpen, (id: string, kind: TermKind, cols: number, rows: number) => bridge.open(id, kind, cols, rows))
  const sessionFolder = (id: string): { cwd: string; kind: 'repo' | 'folder' } => {
    const s = store.state.sessions.find((x) => x.id === id && x.archivedAt === undefined)
    if (!s) throw new Error('Session not found')
    const sp = store.state.subProjects.find((x) => x.id === s.subProjectId)
    return { cwd: s.cwd, kind: sp?.kind ?? 'folder' }
  }
  handle(IPC.listFiles, (id: string) => {
    const f = sessionFolder(id)
    return listSessionFiles(f.cwd, f.kind, git)
  })
  handle(IPC.readFile, (id: string, rel: string) => readForEditor(sessionFolder(id).cwd, rel))
  handle(IPC.writeFile, (id: string, rel: string, content: string, mtime?: number) =>
    writeFromEditor(sessionFolder(id).cwd, rel, content, mtime))
  const needsYou = (id: string): boolean => manager.snapshot().sessions.find((x) => x.id === id)?.status === 'needs_you'
  handle(IPC.sendToAgent, async (id: string, text: string) => {
    sessionFolder(id)
    if (needsYou(id)) throw new Error(ANSWER_FIRST)
    await backend.pasteText(claudeTmuxName(id), text) // bracketed paste, never Enter
  })
  const liveSession = (id: unknown): string => {
    if (typeof id !== 'string' || !store.state.sessions.some((x) => x.id === id && x.archivedAt === undefined)) throw new Error('Session not found')
    return id
  }
  handle(IPC.moveSession, (id: unknown, account: unknown) => d.mover.request(liveSession(id), accountId(account)))
  handle(IPC.cancelMove, (id: unknown) => d.mover.cancel(liveSession(id)))
  handle(IPC.moveBack, (id: unknown) => d.mover.moveBack(liveSession(id)))
  handle(IPC.switchAgent, (id: unknown, agent: unknown) => {
    if (!d.switcher) throw new Error('Switching agent isn\'t available.')
    return d.switcher.request(liveSession(id), agentArg(agent))
  })
  handle(IPC.cancelSwitch, (id: unknown) => d.switcher?.cancel(liveSession(id)))
  handle(IPC.scheduleContinue, async (id: unknown) => ({ at: await d.continueAt.schedule(liveSession(id)) }))
  handle(IPC.cancelContinue, (id: unknown) => d.continueAt.cancel(liveSession(id)))
  handle(IPC.sendPrFeedback, async (id: unknown, what: unknown): Promise<{ ok: true; count: number } | { ok: false; message: string }> => {
    if (typeof id !== 'string' || (what !== 'checks' && what !== 'reviews')) return { ok: false, message: 'Invalid request.' }
    if (needsYou(id)) return { ok: false, message: ANSWER_FIRST }
    const c = await d.pr.feedbackContext(id)
    if (!c.ok) return c
    let text: string
    let count: number
    if (what === 'checks') {
      count = c.pr.failing?.length ?? 0
      if (!count) return { ok: false, message: 'No failing checks on this PR.' }
      text = checksMessage(c.pr)
    } else {
      const threads = await fetchReviewThreads({
        ghBin: paths.ghBin, cwd: c.dir, token: c.token, owner: c.owner, repo: c.repo, number: c.pr.number, exec, env
      })
      if (!threads) return { ok: false, message: "Couldn't read the review comments from GitHub." }
      if (!threads.length) return { ok: false, message: 'No unresolved review comments.' }
      count = threads.length
      text = reviewsMessage(c.pr, threads)
    }
    // Again right before pasting: fetching the comments takes a moment.
    if (needsYou(id)) return { ok: false, message: ANSWER_FIRST }
    await backend.pasteText(claudeTmuxName(id), text) // bracketed paste, never Enter
    return { ok: true, count }
  })
  handle(IPC.listChanges, (id: string) => d.changes.list(id))
  handle(IPC.readDiff, (id: string, rel: string) => d.changes.readDiff(id, rel))
  const archiveDeps = () => ({
    store, paths, git, backend, exec, env, home: d.home, mutex: d.mutex, manager, ptyBridge: bridge, launcher: d.launcher
  })
  handle(IPC.checkArchive, (id: string) => checkArchive(id, archiveDeps()))
  handle(IPC.archiveSession, (id: string, confirmed: boolean, skipTeardown?: boolean) =>
    archiveSession(id, { confirmedDataLoss: confirmed, skipTeardown: !!skipTeardown }, archiveDeps()))
  handle(IPC.searchSessions, (query: unknown) => (typeof query === 'string' ? d.history.search(query.slice(0, 256)) : []))
  handle(IPC.resumeSession, (id: unknown, requestId: unknown): Promise<StartResult> | StartResult =>
    typeof id === 'string' && typeof requestId === 'string'
      ? manager.resume(id, requestId, (p) => send(IPC.startProgress, p))
      : { ok: false, step: 'identity', error: 'Invalid request.' })
  handle(IPC.listConversations, (id: unknown) =>
    typeof id === 'string' ? manager.listConversations(id) : { items: [], truncated: false })
  handle(IPC.searchConversations, (id: unknown, query: unknown) =>
    typeof id === 'string' && typeof query === 'string' ? manager.searchConversations(id, query) : [])
  handle(IPC.forgetConversationText, () => d.history.forgetFiles())
  handle(IPC.continueConversation, (id: unknown, claudeId: unknown, requestId: unknown): Promise<StartResult> | StartResult =>
    typeof id === 'string' && typeof claudeId === 'string' && typeof requestId === 'string'
      ? manager.continueConversation(id, claudeId, requestId, (p) => send(IPC.startProgress, p))
      : { ok: false, step: 'identity', error: 'Invalid request.' })
  // A repo folder's worktrees no session owns. Sessions of this app and of the sibling Pitwall data dirs are protected.
  const strayOptions = async (subProjectId: unknown) => {
    const sp = typeof subProjectId === 'string' ? store.state.subProjects.find((x) => x.id === subProjectId) : undefined
    if (!sp || sp.kind !== 'repo' || !sp.repoRoot) return null
    return { repoRoot: sp.repoRoot, liveWorktrees: await knownLiveWorktrees(store, dirname(paths.dataDir)), git, exec, env }
  }
  handle(IPC.listStrayWorktrees, async (id: unknown) => {
    const o = await strayOptions(id)
    return o ? findStrayWorktrees(o) : []
  })
  handle(IPC.worktreeSize, async (id: unknown, path: unknown): Promise<number | null> => {
    const o = await strayOptions(id)
    // Only a worktree of this folder that could be a stray: never `du` a path the renderer made up.
    if (!o || typeof path !== 'string' || !(await strayCandidates(o)).includes(path)) return null
    return worktreeSize(exec, path, env)
  })
  handle(IPC.removeStrayWorktrees, async (id: unknown, wanted: unknown, deleteBranches: unknown) => {
    const o = await strayOptions(id)
    if (!o || !Array.isArray(wanted) || !wanted.every((p) => typeof p === 'string')) return []
    return removeStrayWorktrees({ ...o, paths: wanted as string[], deleteBranches: deleteBranches === true })
  })
  handle(IPC.openExternal, async (url: string) => {
    // Only web links; never let the renderer open file: or custom-scheme URLs.
    if (/^https?:\/\//i.test(url)) await shell.openExternal(url)
  })

  handle(IPC.browser, async (id: unknown, action: unknown) => {
    if (!d.browser) return { ok: false, error: 'No built-in browser.' }
    if (typeof id !== 'string' || !action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') return { ok: false, error: 'Bad request.' }
    return d.browser.action(id, action as BrowserAction)
  })
  handle(IPC.getBrowserStates, () => d.browser?.states() ?? {})

  handle(IPC.openInCursor, async (id: string) => {
    const { cwd } = sessionFolder(id)
    try {
      const c = openInCursorCommand(cwd, process.platform)
      const r = await exec(c.file, c.args, { env })
      return r.code === 0 ? { ok: true } : { ok: false, message: "Cursor isn't installed." }
    } catch {
      return { ok: false, message: "Cursor isn't installed." }
    }
  })
  handle(IPC.setSettings, async (s: unknown) => {
    const wasOn = store.state.settings.checkForUpdates !== false
    const agentWas = store.state.settings.agentCli !== false
    const browserWas = store.state.settings.browserTools !== false
    const r = await store.update((d) => { d.settings = settingsFrom(s, d.settings) })
    // Turned back on: check now rather than up to a day later.
    if (!wasOn && store.state.settings.checkForUpdates !== false) void d.updates.checkNow()
    // The agent note is in each session's files: rewrite them, so the change applies at their next launch.
    if (agentWas !== (store.state.settings.agentCli !== false) || browserWas !== (store.state.settings.browserTools !== false)) {
      for (const p of store.state.projects) void manager.rewriteProjectSessionFiles(p.id)
    }
    return r
  })

  on(IPC.setViewing, (ids: unknown) =>
    d.onViewing(Array.isArray(ids) && ids.every((x) => typeof x === 'string') ? (ids as string[]) : [])
  )
  on(IPC.termWrite, (id: string, kind: TermKind, data: string) => bridge.write(id, kind, data))
  on(IPC.termResize, (id: string, kind: TermKind, cols: number, rows: number) => bridge.resize(id, kind, cols, rows))
  on(IPC.termClose, (id: string, kind: TermKind) => bridge.close(id, kind))

  const unsub = manager.onSnapshot((s) => send(IPC.snapshot, s))
  const unsubUsage = d.usage.onChange((u) => send(IPC.usage, u))
  const unsubAccounts = d.accounts.onChange((a) => send(IPC.accounts, a))
  const unsubStats = d.systemStats.onChange((s) => send(IPC.systemStats, s))
  const unsubUpdates = d.updates.onChange((u) => send(IPC.updateState, u))
  const unsubRemote = d.remote.onChange((v) => send(IPC.remote, v))
  return () => {
    unsub()
    unsubUsage()
    unsubAccounts()
    unsubStats()
    unsubUpdates()
    unsubRemote()
    for (const ch of Object.values(IPC)) {
      ipcMain.removeHandler(ch)
      ipcMain.removeAllListeners(ch)
    }
  }
}
