import { useEffect } from 'react'
import { create } from 'zustand'
import type { PitwallApi } from '@shared/api'
import { agentOf, AGENT_NAME, type AccountView, type AgentKind, type ClaudeUsage, type SessionView } from '@shared/types'
import { relativeTime } from './time'
import type { DialogState } from './ui'

const useAccountsStore = create<{ accounts: AccountView[] }>()(() => ({ accounts: [] }))
let started = false
let pushed = false // a push is newer than the initial fetch
const api = (): PitwallApi => (globalThis as unknown as { pitwall: PitwallApi }).pitwall

export function __pushAccounts(accounts: AccountView[]): void {
  pushed = true
  useAccountsStore.setState({ accounts })
}
export const __accountsStore = useAccountsStore

function start(): void {
  if (started) return
  started = true
  api().onAccounts(__pushAccounts)
  void api().getAccounts().then((accounts) => {
    if (!pushed) useAccountsStore.setState({ accounts })
  })
}

/** Every account of both agents (each agent's active one first); one IPC subscription for the whole renderer. */
export function useAccounts(): AccountView[] {
  useEffect(start, [])
  return useAccountsStore((s) => s.accounts)
}

/** Whose an account is (rows from before Codex support say nothing: Claude's). */
export const accountAgent = (a: Pick<AccountView, 'agent'>): AgentKind => a.agent ?? 'claude'

/** One agent's accounts, in the order given. */
export function accountsOf(accounts: AccountView[], agent: AgentKind): AccountView[] {
  return accounts.filter((a) => accountAgent(a) === agent)
}

// ---- the panel beside the usage meters ---------------------------------------------------

const STALE_AFTER = 10 * 60_000

/** An account reports only while a session runs on it: numbers older than 10 minutes say how old they are. */
export function staleNote(updatedAt: number, now: number): string {
  return now - updatedAt < STALE_AFTER ? '' : `updated ${relativeTime(updatedAt, now)}`
}

/**
 * 'empty': one account that has reported nothing yet. 'single': one account, shown as two bare rows (as before
 * accounts could be added). 'multi': a block per account, with the switch.
 */
export function panelMode(accounts: AccountView[]): 'empty' | 'single' | 'multi' {
  if (accounts.length > 1) return 'multi'
  return accounts[0]?.usage ? 'single' : 'empty'
}

export interface AccountRow {
  account: string; id?: string; label: string; active: boolean; usage?: ClaudeUsage
  /** Codex: the plan ("Plus", "Team"…). */
  plan?: string
  /** "updated 3h ago", or '' when the numbers are fresh (or there are none). */
  stale: string
  /** Another account that can be made the active one. */
  canSwitch: boolean
  /** Has the ⋯ menu: an account added in Pitwall (never the default one, never a folder a project set). */
  menu: boolean
  canRemove: boolean
  /** Why Remove is off. */
  removeWhy?: string
  /** How the selected session relates to this row, when that isn't simply "it runs on the active account". */
  note?: string
  /** Nobody is signed in to this account's folder (sessions on it would stop at Claude's sign-in). */
  signedOut: boolean
}

/** One row per account, in the order given (the active one first). `selected` is the session shown, if any. */
export function panelRows(
  accounts: AccountView[], selected: Pick<SessionView, 'account' | 'accountId' | 'accountPinned' | 'agent'> | undefined, now: number
): AccountRow[] {
  return accounts.map((a) => {
    // The selected session says nothing about another agent's accounts.
    const mine = selected !== undefined && agentOf(selected) === accountAgent(a)
    const added = a.id !== undefined && a.id !== 'default'
    const row: AccountRow = {
      account: a.account, label: a.label, active: a.active, stale: a.usage ? staleNote(a.usage.updatedAt, now) : '',
      canSwitch: a.id !== undefined && !a.active, menu: added, canRemove: added && a.sessions === 0,
      signedOut: a.id !== undefined && !a.signedIn
    }
    if (a.id !== undefined) row.id = a.id
    if (a.usage) row.usage = a.usage
    if (a.plan) row.plan = a.plan
    if (added && a.sessions > 0) {
      row.removeWhy = `Move or archive the ${a.sessions === 1 ? 'session' : `${a.sessions} sessions`} using this account first.`
    }
    if (mine && selected.accountPinned && selected.account === a.account) row.note = "Set by this session's project"
    else if (mine && selected.accountId !== undefined && selected.accountId === a.id && !a.active) row.note = 'This session'
    return row
  })
}

/** What the dialog after Switch asks, when sessions are running on another account. */
export function switchPrompt(
  label: string, n: { now: number; later: number }, agent: AgentKind = 'claude'
): { title: string; body: string; warning: string } {
  const total = n.now + n.later
  const one = total === 1
  let body: string
  if (n.later === 0) body = one ? 'It moves now.' : 'They move now.'
  else if (n.now === 0) body = one ? 'It moves when it finishes.' : 'They move when they finish.'
  else body = `${n.now} ${n.now === 1 ? 'moves' : 'move'} now. ${n.later} ${n.later === 1 ? 'moves when it finishes' : 'move when they finish'}.`
  return {
    title: `Move ${total} running ${one ? 'session' : 'sessions'} to ${label} too?`,
    body,
    warning: `Moving restarts ${AGENT_NAME[agent]} in each session. Anything it was running in the background stops.`
  }
}

/**
 * Switch on an account's row (and in the limit banner): the account becomes the active one at once. If sessions are
 * running on another account, a dialog then asks whether to move them too.
 */
export async function switchAccount(
  pitwall: Pick<PitwallApi, 'countMovable' | 'setActiveAccount'>, to: { id: string; label: string; agent?: AgentKind },
  openDialog: (d: DialogState) => void
): Promise<void> {
  const agent = to.agent ?? 'claude'
  const n = await pitwall.countMovable(to.id, agent)
  await pitwall.setActiveAccount(to.id, false, agent)
  if (n.now + n.later === 0) return
  openDialog({ type: 'switch-account', accountId: to.id, label: to.label, now: n.now, later: n.later, agent })
}

// ---- a session's own account controls ----------------------------------------------------

type SessionAccount = Pick<SessionView, 'accountId' | 'accountPinned' | 'moveTo' | 'moveWaiting' | 'moveError'> & Partial<Pick<SessionView, 'agent'>>

/** The accounts a session can be moved to: every other one of its agent's with an id. None when its project sets its own. */
export function moveTargets(accounts: AccountView[], session: SessionAccount): AccountView[] {
  if (session.accountPinned || session.accountId === undefined) return []
  return accountsOf(accounts, agentOf(session)).filter((a) => a.id !== undefined && a.id !== session.accountId)
}

/** What a session's header says about a move: it failed, it is waiting to happen, or it was made and hasn't started on the new account. */
export function moveNotice(session: SessionAccount, accounts: AccountView[]): { kind: 'pending' | 'waiting' | 'failed'; text: string } | null {
  if (session.moveError) return { kind: 'failed', text: session.moveError }
  const own = accountsOf(accounts, agentOf(session))
  const label = (id: string | undefined): string => own.find((a) => a.id !== undefined && a.id === id)?.label ?? 'another account'
  if (session.moveWaiting) return { kind: 'waiting', text: `Waiting on ${label(session.accountId)}: check the terminal.` }
  if (session.moveTo !== undefined) return { kind: 'pending', text: `Moves to ${label(session.moveTo)} when it finishes.` }
  return null
}

/** For the limit banner: among the other accounts, the one with the most room in its 5-hour window (ties by label). */
export function bestOther(accounts: AccountView[], currentId: string | undefined, now: number): AccountView | undefined {
  const used = (a: AccountView): number => {
    const w = a.usage?.fiveHour
    return w && w.resetsAt > now ? w.usedPercentage : 0 // reset since, or never reported: empty
  }
  return accountsOf(accounts, 'claude')
    .filter((a) => a.id !== undefined && a.id !== currentId)
    .sort((a, b) => used(a) - used(b) || a.label.localeCompare(b.label))[0]
}

// ---- switching a session's agent ("Continue in …") ----------------------------------------

/** Codex is installed: its accounts are listed (Pitwall lists none without `codex`). */
export const codexInstalled = (accounts: AccountView[]): boolean => accounts.some((a) => accountAgent(a) === 'codex')

/**
 * The agent the session could continue in: the other one, when it's there (Codex needs installing; Claude always is).
 * None while a switch waits, or while the session is being moved to another account.
 */
export function switchTarget(session: Pick<SessionView, 'agent' | 'switchTo' | 'movedFrom'>, codex: boolean): AgentKind | null {
  if (session.switchTo !== undefined || session.movedFrom !== undefined) return null
  const to: AgentKind = agentOf(session) === 'codex' ? 'claude' : 'codex'
  return to === 'codex' && !codex ? null : to
}

/** "Continue in Codex", "Continue in Claude". */
export const continueInLabel = (to: AgentKind): string => `Continue in ${AGENT_NAME[to]}`

/** What a switch that waits for the session to be idle says. */
export const switchPendingText = (session: Pick<SessionView, 'agent' | 'switchTo'>): string =>
  `Will continue in ${AGENT_NAME[session.switchTo ?? 'codex']} when ${AGENT_NAME[agentOf(session)]} finishes its turn.`
