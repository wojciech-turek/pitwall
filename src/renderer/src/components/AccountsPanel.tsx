import { useEffect, useRef, useState } from 'react'
import { AGENT_NAME, type AgentKind, type UsageWindow } from '@shared/types'
import Menu, { type MenuItem } from './Menu'
import { __pushAccounts, accountsOf, panelMode, panelRows, switchAccount, useAccounts, type AccountRow } from '../state/accounts'
import { cleanIpcError } from '../state/errors'
import { useSnapStore } from '../state/snapshot'
import { useToast } from '../state/toast'
import { useUi } from '../state/ui'
import { relativeTime } from '../state/time'
import { usageRow } from '../state/usage'

function Row({ label, name, testId, window: w, now }: {
  label: string; name: string; testId: string; window: UsageWindow | undefined; now: number
}): React.JSX.Element {
  const r = usageRow(w, now)
  return (
    <div className="usage-row" data-testid={testId} data-level={r.level}>
      <span className="usage-label">{label}</span>
      <span className="usage-bar" role="meter" aria-label={`${name} usage`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={r.percent}>
        <span className="usage-fill" style={{ width: `${r.percent}%` }} />
      </span>
      <span className="usage-pct">{r.pct}</span>
      <span className="usage-reset">{r.reset}</span>
    </div>
  )
}

const report = (e: unknown): void => useToast.getState().show(cleanIpcError(e))

/** Starts adding an account of the agent: a folder for it, then the dialog whose terminal signs in there. */
function addAccount(agent: AgentKind): void {
  void window.pitwall.beginAddAccount(agent)
    .then(({ addId, termId }) => useUi.getState().openDialog({ type: 'account-login', termId, addId, agent }), report)
}

function menuFor(row: AccountRow, i: number, agent: AgentKind): MenuItem[] {
  const id = row.id!
  const items: MenuItem[] = [
    { label: 'Sign in again', testId: `account-signin-${i}`, onClick: () => useUi.getState().openDialog({ type: 'account-login', termId: `login-${id}`, accountId: id, label: row.label, agent }) },
    { label: 'Copy settings from Default', testId: `account-copy-${i}`, onClick: () => { void window.pitwall.copyAccountSettings(id).then(() => useToast.getState().show(`Copied to ${row.label}.`), report) } }
  ]
  // Remove is always listed; while sessions use the account it says why it can't, rather than doing it.
  items.push({
    label: 'Remove', danger: true, testId: `account-remove-${i}`,
    onClick: () => {
      if (!row.canRemove) { useToast.getState().show(row.removeWhy ?? ''); return }
      void window.pitwall.removeAccount(id).catch(report)
    }
  })
  return items
}

const TAB_KEY = 'pitwall.usageTab'
const savedTab = (): AgentKind => {
  try { return localStorage.getItem(TAB_KEY) === 'codex' ? 'codex' : 'claude' } catch { return 'claude' }
}

/**
 * Subscription usage (5-hour and weekly windows) per account, at the bottom of the right panel, with a tab per agent:
 * Claude's from the status line of Pitwall's sessions, Codex's from Codex itself. Each agent's active account (the one
 * its new sessions start on) comes first; Switch on another makes it the active one and offers to move that agent's
 * running sessions too.
 */
export default function AccountsPanel(): React.JSX.Element {
  const all = useAccounts()
  const [tab, setTab] = useState<AgentKind>(savedTab)
  const pick = (t: AgentKind): void => {
    setTab(t)
    try { localStorage.setItem(TAB_KEY, t) } catch { /* not kept: fine */ }
  }
  const agent: AgentKind = tab
  const accounts = accountsOf(all, agent)
  // Codex's numbers are asked for when its tab is opened (unless fresh), and every 5 minutes while it stays shown.
  const shown = useRef(agent)
  shown.current = agent
  useEffect(() => { if (agent === 'codex') window.pitwall.codexUsageShown(true) }, [agent])
  // Re-render each minute: reset times pass and "updated … ago" ages without new data.
  const [, setTick] = useState(0)
  useEffect(() => {
    // And ask again who is signed in where: a login changed outside Pitwall (`/login` in a terminal) changes no state of ours.
    const t = setInterval(() => {
      setTick((n) => n + 1)
      void window.pitwall.getAccounts().then(__pushAccounts, () => undefined)
      if (shown.current === 'codex') window.pitwall.codexUsageShown(false)
    }, 60_000)
    return () => clearInterval(t)
  }, [])
  const selectedId = useUi((s) => s.selectedSessionId)
  const selected = useSnapStore((s) => s.snap?.sessions.find((x) => x.id === selectedId))
  const openDialog = useUi((s) => s.openDialog)
  const [busy, setBusy] = useState(false)
  const now = Date.now()
  const mode = panelMode(accounts)
  const name = AGENT_NAME[agent]
  const reported = accounts.flatMap((a) => (a.usage ? [a.usage.updatedAt] : []))
  const title = reported.length ? `${name} usage · updated ${relativeTime(Math.max(...reported), now)}` : `${name} usage`
  const add = (
    <button className="account-add" data-testid="account-add" onClick={() => addAccount(agent)}>+ Add account…</button>
  )
  const tabRow = (
    <div className="usage-tabs seg" role="tablist" aria-label="Usage of">
      {(['claude', 'codex'] as const).map((t) => (
        <button key={t} type="button" role="tab" aria-selected={agent === t} className={agent === t ? 'on' : ''}
          data-testid={`usage-tab-${t}`} onClick={() => pick(t)}>{AGENT_NAME[t]}</button>
      ))}
    </div>
  )

  if (agent === 'codex' && accounts.length === 0) {
    return (
      <div className="usage-meter" data-testid="usage-meter" data-agent="codex" title={title}>
        {tabRow}
        <div className="usage-empty" data-testid="codex-missing">Codex isn't installed. Install the Codex CLI to run Codex sessions.</div>
      </div>
    )
  }

  if (mode !== 'multi') {
    const a = accounts[0]
    const u = a?.usage
    const empty = agent === 'codex'
      ? (a && !a.signedIn ? 'Sign in to Codex (codex login) to see its usage' : 'Usage shows once Codex reports it')
      : "Usage shows after Claude's next reply"
    return (
      <div className="usage-meter" data-testid="usage-meter" data-agent={agent} title={a?.plan ? `${title} · ${a.plan}` : title}>
        {tabRow}
        {u ? (
          <>
            <Row label="5h" name="5-hour" testId="usage-5h" window={u.fiveHour} now={now} />
            <Row label="Week" name="Weekly" testId="usage-week" window={u.sevenDay} now={now} />
          </>
        ) : <div className="usage-empty" data-testid="usage-empty">{empty}</div>}
        {add}
      </div>
    )
  }

  const doSwitch = (row: AccountRow): void => {
    setBusy(true)
    void switchAccount(window.pitwall, { id: row.id!, label: row.label, agent }, openDialog).catch(report).finally(() => setBusy(false))
  }
  return (
    <div className="usage-meter" data-testid="usage-meter" data-agent={agent} title={title}>
      {tabRow}
      {panelRows(accounts, selected, now).map((row, i) => (
        <div key={row.account} className={row.active ? 'usage-account' : 'usage-account other'} data-active={row.active}>
          <div className="usage-account-head">
            <span className={row.active ? 'account-dot on' : 'account-dot'} aria-hidden="true" />
            <span className="usage-account-label" data-testid="usage-account" title={row.active ? `${row.label} · new ${name} sessions start here` : row.label}>{row.label}</span>
            {row.plan && <span className="account-note" data-testid={`account-plan-${i}`}>{row.plan}</span>}
            {row.signedOut && <span className="account-note warn" data-testid={`account-signedout-${i}`}>Signed out</span>}
            {row.note && <span className="account-note" data-testid={`account-note-${i}`}>{row.note}</span>}
            {row.canSwitch && (
              <button className="btn small" data-testid={`account-switch-${i}`} disabled={busy} onClick={() => doSwitch(row)}>Switch</button>
            )}
            {row.menu && <Menu items={menuFor(row, i, agent)} testId={`account-menu-${i}`} label={`${row.label}: more actions`} />}
          </div>
          {row.usage ? (
            <>
              <Row label="5h" name="5-hour" testId={i === 0 ? 'usage-5h' : `usage-5h-${i}`} window={row.usage.fiveHour} now={now} />
              <Row label="Week" name="Weekly" testId={i === 0 ? 'usage-week' : `usage-week-${i}`} window={row.usage.sevenDay} now={now} />
              {row.stale && <div className="account-stale">{row.stale}</div>}
            </>
          ) : <div className="usage-empty" data-testid={`account-nousage-${i}`}>No usage yet</div>}
        </div>
      ))}
      {add}
    </div>
  )
}
