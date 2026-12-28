import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC, type PitwallApi } from '../shared/api'

// Sandboxed preloads can only require 'electron'; shared code is bundled in (type imports are erased).
function subscribe<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: unknown, ...args: unknown[]): void => cb(...(args as A))
  ipcRenderer.on(channel, listener)
  return () => { ipcRenderer.removeListener(channel, listener) }
}

// A focus request can arrive before the app has subscribed (the window was just created for a notification click):
// keep the latest one until someone listens.
const focusListeners = new Set<(id: string) => void>()
let pendingFocus: string | null = null
ipcRenderer.on(IPC.focusSession, (_e, id: string) => {
  if (focusListeners.size === 0) pendingFocus = id
  for (const cb of [...focusListeners]) cb(id)
})
function onFocusSession(cb: (id: string) => void): () => void {
  focusListeners.add(cb)
  if (pendingFocus !== null) {
    const id = pendingFocus
    pendingFocus = null
    cb(id)
  }
  return () => { focusListeners.delete(cb) }
}

const api: PitwallApi = {
  getSnapshot: () => ipcRenderer.invoke(IPC.getSnapshot),
  onSnapshot: (cb) => subscribe(IPC.snapshot, cb),
  listSshKeys: () => ipcRenderer.invoke(IPC.listSshKeys),
  listGhAccounts: () => ipcRenderer.invoke(IPC.listGhAccounts),
  createProject: (i) => ipcRenderer.invoke(IPC.createProject, i),
  updateProject: (id, i) => ipcRenderer.invoke(IPC.updateProject, id, i),
  removeProject: (id) => ipcRenderer.invoke(IPC.removeProject, id),
  addFolder: (projectId) => ipcRenderer.invoke(IPC.addFolder, projectId),
  confirmAddFolder: (projectId, path, overwrite) => ipcRenderer.invoke(IPC.confirmAddFolder, projectId, path, overwrite),
  removeSubProject: (id) => ipcRenderer.invoke(IPC.removeSubProject, id),
  updateSubProject: (id, patch) => ipcRenderer.invoke(IPC.updateSubProject, id, patch),
  prepareNewSession: (id) => ipcRenderer.invoke(IPC.prepareNewSession, id),
  startSession: (i) => ipcRenderer.invoke(IPC.startSession, i),
  onStartProgress: (cb) => subscribe(IPC.startProgress, cb),
  renameSession: (id, title) => ipcRenderer.invoke(IPC.renameSession, id, title),
  setProjectMuted: (id, muted) => ipcRenderer.invoke(IPC.setProjectMuted, id, muted),
  markSessionUnread: (id) => ipcRenderer.invoke(IPC.markSessionUnread, id),
  setSessionPinned: (id, pinned) => ipcRenderer.invoke(IPC.setSessionPinned, id, pinned),
  sessionOpened: (id) => ipcRenderer.send(IPC.sessionOpened, id),
  codexUsageShown: (opened) => ipcRenderer.send(IPC.codexUsageShown, opened),
  setViewing: (ids) => ipcRenderer.send(IPC.setViewing, ids),
  termOpen: (id, kind, cols, rows) => ipcRenderer.invoke(IPC.termOpen, id, kind, cols, rows),
  termWrite: (id, kind, data) => ipcRenderer.send(IPC.termWrite, id, kind, data),
  termResize: (id, kind, cols, rows) => ipcRenderer.send(IPC.termResize, id, kind, cols, rows),
  termClose: (id, kind) => ipcRenderer.send(IPC.termClose, id, kind),
  onTermData: (cb) => subscribe(IPC.termData, cb),
  onTermExit: (cb) => subscribe(IPC.termExit, cb),
  listFiles: (id) => ipcRenderer.invoke(IPC.listFiles, id),
  readFile: (id, rel) => ipcRenderer.invoke(IPC.readFile, id, rel),
  writeFile: (id, rel, content, mtime) => ipcRenderer.invoke(IPC.writeFile, id, rel, content, mtime),
  sendToAgent: (id, text) => ipcRenderer.invoke(IPC.sendToAgent, id, text),
  scheduleContinue: (id) => ipcRenderer.invoke(IPC.scheduleContinue, id),
  cancelContinue: (id) => ipcRenderer.invoke(IPC.cancelContinue, id),
  sendPrFeedback: (id, what) => ipcRenderer.invoke(IPC.sendPrFeedback, id, what),
  listChanges: (id) => ipcRenderer.invoke(IPC.listChanges, id),
  readDiff: (id, rel) => ipcRenderer.invoke(IPC.readDiff, id, rel),
  checkArchive: (id) => ipcRenderer.invoke(IPC.checkArchive, id),
  archiveSession: (id, confirmed, skip) => ipcRenderer.invoke(IPC.archiveSession, id, confirmed, skip),
  searchSessions: (query) => ipcRenderer.invoke(IPC.searchSessions, query),
  resumeSession: (id, requestId) => ipcRenderer.invoke(IPC.resumeSession, id, requestId),
  listConversations: (id) => ipcRenderer.invoke(IPC.listConversations, id),
  searchConversations: (id, query) => ipcRenderer.invoke(IPC.searchConversations, id, query),
  forgetConversationText: () => ipcRenderer.invoke(IPC.forgetConversationText),
  continueConversation: (id, claudeId, requestId) => ipcRenderer.invoke(IPC.continueConversation, id, claudeId, requestId),
  listStrayWorktrees: (id) => ipcRenderer.invoke(IPC.listStrayWorktrees, id),
  worktreeSize: (id, path) => ipcRenderer.invoke(IPC.worktreeSize, id, path),
  removeStrayWorktrees: (id, paths, deleteBranches) => ipcRenderer.invoke(IPC.removeStrayWorktrees, id, paths, deleteBranches),
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
  openInCursor: (id) => ipcRenderer.invoke(IPC.openInCursor, id),
  setSettings: (s) => ipcRenderer.invoke(IPC.setSettings, s),
  onFocusSession,
  getUsage: () => ipcRenderer.invoke(IPC.getUsage),
  getAccounts: () => ipcRenderer.invoke(IPC.getAccounts),
  onAccounts: (cb) => subscribe(IPC.accounts, cb),
  beginAddAccount: (agent) => ipcRenderer.invoke(IPC.beginAddAccount, agent),
  finishAddAccount: (addId) => ipcRenderer.invoke(IPC.finishAddAccount, addId),
  cancelAddAccount: (addId) => ipcRenderer.invoke(IPC.cancelAddAccount, addId),
  removeAccount: (id) => ipcRenderer.invoke(IPC.removeAccount, id),
  copyAccountSettings: (id) => ipcRenderer.invoke(IPC.copyAccountSettings, id),
  endAccountLogin: (id) => ipcRenderer.invoke(IPC.endAccountLogin, id),
  setActiveAccount: (id, moveRunning, agent) => ipcRenderer.invoke(IPC.setActiveAccount, id, moveRunning, agent),
  countMovable: (id, agent) => ipcRenderer.invoke(IPC.countMovable, id, agent),
  moveSession: (sessionId, accountId) => ipcRenderer.invoke(IPC.moveSession, sessionId, accountId),
  cancelMove: (sessionId) => ipcRenderer.invoke(IPC.cancelMove, sessionId),
  moveBack: (sessionId) => ipcRenderer.invoke(IPC.moveBack, sessionId),
  switchAgent: (sessionId, agent) => ipcRenderer.invoke(IPC.switchAgent, sessionId, agent),
  cancelSwitch: (sessionId) => ipcRenderer.invoke(IPC.cancelSwitch, sessionId),
  onTermRestart: (cb) => subscribe(IPC.termRestart, cb),
  getSystemStats: () => ipcRenderer.invoke(IPC.getSystemStats),
  onSystemStats: (cb) => subscribe(IPC.systemStats, cb),
  appInfo: () => ipcRenderer.invoke(IPC.appInfo),
  onUsage: (cb) => subscribe(IPC.usage, cb),
  getUpdateState: () => ipcRenderer.invoke(IPC.getUpdateState),
  checkForUpdates: () => ipcRenderer.invoke(IPC.checkForUpdates),
  onUpdateState: (cb) => subscribe(IPC.updateState, cb),
  browser: (id, action) => ipcRenderer.invoke(IPC.browser, id, action),
  getBrowserStates: () => ipcRenderer.invoke(IPC.getBrowserStates),
  onBrowserState: (cb) => subscribe(IPC.browserState, cb),
  onMenuCommand: (cb) => subscribe(IPC.menuCommand, cb),
  getRemote: () => ipcRenderer.invoke(IPC.getRemote),
  onRemote: (cb) => subscribe(IPC.remote, cb),
  remoteLink: (serverUrl, name) => ipcRenderer.invoke(IPC.remoteLink, serverUrl, name),
  remoteCancelLink: () => ipcRenderer.invoke(IPC.remoteCancelLink),
  remoteUnlink: () => ipcRenderer.invoke(IPC.remoteUnlink),
  remoteSetOn: (on, autoOff) => ipcRenderer.invoke(IPC.remoteSetOn, on, autoOff),
  remoteSetDeleteOnOff: (v) => ipcRenderer.invoke(IPC.remoteSetDeleteOnOff, v),
  remoteAnswerTrust: (requestId, approve, days) => ipcRenderer.invoke(IPC.remoteAnswerTrust, requestId, approve, days),
  remoteSetShare: (mode) => ipcRenderer.invoke(IPC.remoteSetShare, mode),
  remoteSetPicked: (sessionId, on) => ipcRenderer.invoke(IPC.remoteSetPicked, sessionId, on),
  remoteSetAllow: (what, on) => ipcRenderer.invoke(IPC.remoteSetAllow, what, on),
  remoteRemoveDevice: (id) => ipcRenderer.invoke(IPC.remoteRemoveDevice, id),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  platform: process.platform
}

contextBridge.exposeInMainWorld('pitwall', api)
