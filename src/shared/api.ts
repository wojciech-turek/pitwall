import type {
  AccountView, AgentKind, AppSettings, AppSnapshot, ArchiveCheck, ArchiveResult, ChangedFile, AccountUsage, SystemStats, ConversationList, ConversationMatch, EnvVar, FileContent, FileEntry, GhAccount, GitIdentity, HistoryHit, NewSessionDefaults, NewSessionInput, Project, RepoIdentity,
  StartProgress, StartResult, StrayWorktree, SubProject, TermKind, UpdateState
} from './types'
import type { AutoOff, RemoteView } from './remote/view'

import type { BrowserAction, BrowserActionResult, BrowserState } from './browser'

export interface ProjectInput { name: string; identity: GitIdentity; extraEnv: EnvVar[] }

export type AddFolderResult =
  | { status: 'added'; subProject: SubProject }
  | { status: 'cancelled' }
  | { status: 'error'; message: string }
  | { status: 'needs_identity_confirm'; path: string; current: RepoIdentity; proposed: RepoIdentity }

export type MenuCommand =
  | { type: 'new-session' } | { type: 'next-attention' } | { type: 'select-index'; index: number }
  | { type: 'close-tab' } | { type: 'save' } | { type: 'settings' }
  | { type: 'command-palette' } | { type: 'quick-open' }

export interface PitwallApi {
  getSnapshot(): Promise<AppSnapshot>
  onSnapshot(cb: (s: AppSnapshot) => void): () => void
  listSshKeys(): Promise<string[]>
  listGhAccounts(): Promise<GhAccount[]>
  createProject(i: ProjectInput): Promise<Project>
  updateProject(id: string, i: ProjectInput): Promise<Project>
  removeProject(id: string): Promise<{ ok: boolean; message?: string }>
  addFolder(projectId: string): Promise<AddFolderResult>
  confirmAddFolder(projectId: string, path: string, overwriteIdentity: boolean): Promise<AddFolderResult>
  removeSubProject(id: string): Promise<{ ok: boolean; message?: string }>
  updateSubProject(id: string, patch: { setupCommand?: string; teardownCommand?: string; devCommand?: string }): Promise<void>
  prepareNewSession(subProjectId: string): Promise<NewSessionDefaults>
  startSession(i: NewSessionInput): Promise<StartResult>
  onStartProgress(cb: (p: StartProgress) => void): () => void
  renameSession(id: string, title: string): Promise<void>
  setProjectMuted(projectId: string, muted: boolean): Promise<void>
  /** Shows a read session as unread until the user opens it. No-op for any other status. */
  markSessionUnread(sessionId: string): Promise<void>
  /** Pins a session to the top of its folder, or unpins it. */
  setSessionPinned(sessionId: string, pinned: boolean): Promise<void>
  /** The user opened the session (sidebar, pane click); clears "marked as unread". */
  sessionOpened(sessionId: string): void
  /**
   * The usage panel's Codex tab is shown (`opened`: just now): Codex's numbers keep being asked for, every 5 minutes,
   * for a while; just opened, at once unless they are fresh.
   */
  codexUsageShown(opened: boolean): void
  setViewing(sessionIds: string[]): void
  termOpen(sessionId: string, kind: TermKind, cols: number, rows: number): Promise<void>
  termWrite(sessionId: string, kind: TermKind, data: string): void
  termResize(sessionId: string, kind: TermKind, cols: number, rows: number): void
  termClose(sessionId: string, kind: TermKind): void
  onTermData(cb: (sessionId: string, kind: TermKind, data: string) => void): () => void
  onTermExit(cb: (sessionId: string, kind: TermKind, code: number) => void): () => void
  listFiles(sessionId: string): Promise<{ files: FileEntry[]; truncated: boolean }>
  readFile(sessionId: string, rel: string): Promise<FileContent>
  writeFile(sessionId: string, rel: string, content: string, expectedMtimeMs?: number):
    Promise<{ ok: true; mtimeMs: number } | { ok: false; reason: 'changed_on_disk' }>
  sendToAgent(sessionId: string, text: string): Promise<void>
  /** Pastes the PR's failing checks or open review comments into the session's prompt (no Enter). */
  /** Types "continue" into the session when the limit it stopped at resets; resolves with that time (ms). */
  scheduleContinue(sessionId: string): Promise<{ at: number }>
  cancelContinue(sessionId: string): Promise<void>
  sendPrFeedback(sessionId: string, what: 'checks' | 'reviews'): Promise<{ ok: true; count: number } | { ok: false; message: string }>
  listChanges(sessionId: string): Promise<{ base: string; baseLabel: string; files: ChangedFile[] }>
  readDiff(sessionId: string, rel: string): Promise<{ original: string; modified: string; binary: boolean; tooLarge: boolean }>
  checkArchive(sessionId: string): Promise<ArchiveCheck>
  archiveSession(sessionId: string, confirmedDataLoss: boolean, skipTeardown?: boolean): Promise<ArchiveResult>
  /**
   * Running and archived sessions whose title or Claude conversation has every word of the query; at most 50, title
   * matches first, then the most recent. An empty query returns [] and starts reading transcripts in the background.
   */
  searchSessions(query: string): Promise<HistoryHit[]>
  /** Brings an archived session back and continues its conversation; progress arrives on onStartProgress. */
  resumeSession(sessionId: string, requestId: string): Promise<StartResult>
  /**
   * A folder's archived sessions and the Claude conversations run there outside Pitwall (the 200 most recent), newest
   * first; sessions open now aren't listed.
   */
  listConversations(subProjectId: string): Promise<ConversationList>
  /** Those of them whose title or conversation has every word of the query: title matches first, then the newest. */
  searchConversations(subProjectId: string, query: string): Promise<ConversationMatch[]>
  /** The dialog closed: drop the conversation text its searches kept in memory (and stop one still reading). */
  forgetConversationText(): Promise<void>
  /**
   * Starts a session in the folder that continues a conversation run there outside Pitwall (an `outside` item's id);
   * progress arrives on onStartProgress.
   */
  continueConversation(subProjectId: string, claudeId: string, requestId: string): Promise<StartResult>
  /**
   * A repo folder's worktrees that no session owns (agents made them with `git worktree add`), never the main checkout,
   * a session's, or one whose folder is gone.
   */
  listStrayWorktrees(subProjectId: string): Promise<StrayWorktree[]>
  /** A stray worktree's size in bytes (`du`), or null. Only for a path listStrayWorktrees can return. */
  worktreeSize(subProjectId: string, path: string): Promise<number | null>
  /**
   * Removes stray worktrees (never with force), and with deleteBranches their merged branches. Each is checked again
   * first; one with changes, in use, unmerged or no longer a stray is refused, with a message.
   */
  removeStrayWorktrees(subProjectId: string, paths: string[], deleteBranches: boolean): Promise<{ path: string; ok: boolean; message?: string }[]>
  openExternal(url: string): Promise<void>
  openInCursor(sessionId: string): Promise<{ ok: boolean; message?: string }>
  setSettings(s: AppSettings): Promise<void>
  onFocusSession(cb: (sessionId: string) => void): () => void
  /** Claude subscription usage, one entry per account that has reported any. */
  getUsage(): Promise<AccountUsage[]>
  /**
   * Every account of both agents, each saying whose it is: Claude's (the default one, those added here, and folders
   * projects set for themselves), then Codex's (the default one and those added here, with their usage).
   */
  getAccounts(): Promise<AccountView[]>
  onAccounts(cb: (a: AccountView[]) => void): () => void
  /** Starts adding an account of the agent (default Claude): `termId` is the terminal (kind 'claude') the sign-in runs in. */
  beginAddAccount(agent?: AgentKind): Promise<{ addId: string; termId: string }>
  /** Lists the account if someone signed in. Never makes it the active one. */
  finishAddAccount(addId: string): Promise<{ ok: true; id: string } | { ok: false; message: string }>
  cancelAddAccount(addId: string): Promise<void>
  /** Signs the account out and deletes its folder; refused while a session uses it. */
  removeAccount(id: string): Promise<void>
  /** The default account's MCP servers again, and anything it has started sharing since. */
  copyAccountSettings(id: string): Promise<void>
  /**
   * Makes `id` the account new sessions start on. With `moveRunning`, every running session on another account is
   * asked to move too (idle ones at once, busy ones when they finish); the counts say how many of each.
   */
  setActiveAccount(id: string, moveRunning: boolean, agent?: AgentKind): Promise<{ now: number; later: number }>
  /** How many running sessions of the agent a Switch to `id` would move now, and how many when they finish. */
  countMovable(id: string, agent?: AgentKind): Promise<{ now: number; later: number }>
  /** Moves one session to another account: now if it is idle, else when it next is. */
  moveSession(sessionId: string, accountId: string): Promise<void>
  cancelMove(sessionId: string): Promise<void>
  /** Returns a session that hasn't started on its new account to the one it came from. */
  moveBack(sessionId: string): Promise<void>
  /**
   * "Continue in Codex" / "Continue in Claude": the session switches agent in its worktree, with a handoff of the
   * conversation so far. Now if it is idle (or stopped at a limit), else once it is; its own agent cancels.
   */
  switchAgent(sessionId: string, agent: AgentKind): Promise<void>
  /** Drops a switch of agent that waits for the session to be idle. */
  cancelSwitch(sessionId: string): Promise<void>
  /** Claude was restarted in a session (its account changed): its terminal attaches again. */
  onTermRestart(cb: (sessionId: string) => void): () => void
  /** Ends a sign-in terminal opened to sign in again (terminal id `login-<id>`). */
  endAccountLogin(id: string): Promise<void>
  /** The latest CPU, memory and disk figures, or null before the first sample (and always on Windows). */
  getSystemStats(): Promise<SystemStats | null>
  onSystemStats(cb: (s: SystemStats) => void): () => void
  /**
   * Build version, whether this is a dev (unpackaged) run, and whether it looks for updates at all (a dev build only
   * when pointed at a feed with PITWALL_RELEASES_URL).
   */
  appInfo(): Promise<{ version: string; dev: boolean; updateFeed: boolean; parkAfterMs: number }>
  onUsage(cb: (u: AccountUsage[]) => void): () => void
  /** What the last update check found (nothing until one succeeds). */
  getUpdateState(): Promise<UpdateState>
  /** Checks GitHub now, even with automatic checks off; never fails (a failed check leaves checkedAt as it was). */
  checkForUpdates(): Promise<UpdateState>
  onUpdateState(cb: (s: UpdateState) => void): () => void
  onMenuCommand(cb: (c: MenuCommand) => void): () => void
  /** Pitwall Remote on this computer: the server it is linked to, the switch, and the devices it trusts. */
  getRemote(): Promise<RemoteView>
  onRemote(cb: (v: RemoteView) => void): () => void
  /** Starts linking to the Remote server at `serverUrl`; the code to confirm on the website arrives in the view. */
  remoteLink(serverUrl: string, name: string): Promise<void>
  remoteCancelLink(): Promise<void>
  /** Deletes this computer from the server, and its keys and trusted devices here. */
  remoteUnlink(): Promise<void>
  /** Turns Remote on (for `autoOff`, else as long as last time) or off. */
  remoteSetOn(on: boolean, autoOff?: AutoOff): Promise<void>
  remoteSetDeleteOnOff(v: boolean): Promise<void>
  /** The answer to "Trust this device?", for the request with that id. */
  remoteAnswerTrust(requestId: string, approve: boolean, days?: number): Promise<void>
  /** Share every session with trusted devices, or only the ones picked. */
  remoteSetShare(mode: 'all' | 'picked'): Promise<void>
  remoteSetPicked(sessionId: string, on: boolean): Promise<void>
  /** What trusted devices may do besides reading: write to sessions, start sessions. */
  remoteSetAllow(what: 'write' | 'start', on: boolean): Promise<void>
  remoteRemoveDevice(id: string): Promise<void>
  /** The built-in browser of a session: show or hide it, load an address, close it, … */
  browser(sessionId: string, action: BrowserAction): Promise<BrowserActionResult>
  /** Every session's browser as it is now (sessions without one are left out). */
  getBrowserStates(): Promise<Record<string, BrowserState>>
  onBrowserState(cb: (sessionId: string, state: BrowserState) => void): () => void
  /** Absolute path of a dropped file ('' if it has none). Synchronous, preload-only. */
  pathForFile(file: File): string
  /** The OS (process.platform): shortcut labels, paths and the title bar differ on Windows. */
  readonly platform: string
}

declare global {
  interface Window { pitwall: PitwallApi }
}

/** IPC channel names shared by the preload and the main process. */
export const IPC = {
  getSnapshot: 'pitwall:getSnapshot',
  listSshKeys: 'pitwall:listSshKeys',
  listGhAccounts: 'pitwall:listGhAccounts',
  createProject: 'pitwall:createProject',
  updateProject: 'pitwall:updateProject',
  removeProject: 'pitwall:removeProject',
  addFolder: 'pitwall:addFolder',
  confirmAddFolder: 'pitwall:confirmAddFolder',
  removeSubProject: 'pitwall:removeSubProject',
  updateSubProject: 'pitwall:updateSubProject',
  prepareNewSession: 'pitwall:prepareNewSession',
  startSession: 'pitwall:startSession',
  renameSession: 'pitwall:renameSession',
  setProjectMuted: 'pitwall:setProjectMuted',
  markSessionUnread: 'pitwall:markSessionUnread',
  setSessionPinned: 'pitwall:setSessionPinned',
  sessionOpened: 'pitwall:sessionOpened',
  codexUsageShown: 'pitwall:codexUsageShown',
  setViewing: 'pitwall:setViewing',
  termOpen: 'pitwall:termOpen',
  termWrite: 'pitwall:termWrite',
  termResize: 'pitwall:termResize',
  termClose: 'pitwall:termClose',
  listFiles: 'pitwall:listFiles',
  readFile: 'pitwall:readFile',
  writeFile: 'pitwall:writeFile',
  sendToAgent: 'pitwall:sendToAgent',
  sendPrFeedback: 'pitwall:sendPrFeedback',
  scheduleContinue: 'pitwall:scheduleContinue',
  cancelContinue: 'pitwall:cancelContinue',
  listChanges: 'pitwall:listChanges',
  readDiff: 'pitwall:readDiff',
  checkArchive: 'pitwall:checkArchive',
  archiveSession: 'pitwall:archiveSession',
  searchSessions: 'pitwall:searchSessions',
  resumeSession: 'pitwall:resumeSession',
  listConversations: 'pitwall:listConversations',
  searchConversations: 'pitwall:searchConversations',
  forgetConversationText: 'pitwall:forgetConversationText',
  continueConversation: 'pitwall:continueConversation',
  listStrayWorktrees: 'pitwall:listStrayWorktrees',
  worktreeSize: 'pitwall:worktreeSize',
  removeStrayWorktrees: 'pitwall:removeStrayWorktrees',
  openExternal: 'pitwall:openExternal',
  openInCursor: 'pitwall:openInCursor',
  setSettings: 'pitwall:setSettings',
  getUsage: 'pitwall:getUsage',
  getAccounts: 'pitwall:getAccounts',
  beginAddAccount: 'pitwall:beginAddAccount',
  finishAddAccount: 'pitwall:finishAddAccount',
  cancelAddAccount: 'pitwall:cancelAddAccount',
  removeAccount: 'pitwall:removeAccount',
  copyAccountSettings: 'pitwall:copyAccountSettings',
  endAccountLogin: 'pitwall:endAccountLogin',
  setActiveAccount: 'pitwall:setActiveAccount',
  countMovable: 'pitwall:countMovable',
  moveSession: 'pitwall:moveSession',
  cancelMove: 'pitwall:cancelMove',
  moveBack: 'pitwall:moveBack',
  switchAgent: 'pitwall:switchAgent',
  cancelSwitch: 'pitwall:cancelSwitch',
  getSystemStats: 'pitwall:getSystemStats',
  appInfo: 'pitwall:appInfo',
  getUpdateState: 'pitwall:getUpdateState',
  checkForUpdates: 'pitwall:checkForUpdates',
  getRemote: 'pitwall:getRemote',
  remoteLink: 'pitwall:remoteLink',
  remoteCancelLink: 'pitwall:remoteCancelLink',
  remoteUnlink: 'pitwall:remoteUnlink',
  remoteSetOn: 'pitwall:remoteSetOn',
  remoteSetDeleteOnOff: 'pitwall:remoteSetDeleteOnOff',
  remoteAnswerTrust: 'pitwall:remoteAnswerTrust',
  remoteSetShare: 'pitwall:remoteSetShare',
  remoteSetPicked: 'pitwall:remoteSetPicked',
  remoteSetAllow: 'pitwall:remoteSetAllow',
  remoteRemoveDevice: 'pitwall:remoteRemoveDevice',
  browser: 'pitwall:browser',
  getBrowserStates: 'pitwall:getBrowserStates',
  // main -> renderer
  snapshot: 'pitwall:snapshot',
  startProgress: 'pitwall:startProgress',
  termData: 'pitwall:termData',
  termExit: 'pitwall:termExit',
  focusSession: 'pitwall:focusSession',
  menuCommand: 'pitwall:menuCommand',
  usage: 'pitwall:usage',
  accounts: 'pitwall:accounts',
  termRestart: 'pitwall:termRestart',
  systemStats: 'pitwall:systemStats',
  updateState: 'pitwall:updateState',
  remote: 'pitwall:remote',
  browserState: 'pitwall:browserState'
} as const
