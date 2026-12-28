import { useState } from 'react'
import Dialog from './Dialog'
import { useSnapshot } from '../../state/snapshot'
import { useUi } from '../../state/ui'
import { useToast } from '../../state/toast'
import { cleanIpcError } from '../../state/errors'
import { useAppInfo } from '../../state/appInfo'
import { checkForUpdatesNow } from '../../state/updates'
import { platform } from '../../platform'

export default function SettingsDialog(): React.JSX.Element | null {
  const snap = useSnapshot()
  const closeDialog = useUi((s) => s.closeDialog)
  const openDialog = useUi((s) => s.openDialog)
  const toast = useToast((s) => s.show)
  const info = useAppInfo()
  const [font, setFont] = useState(snap?.settings.monoFont ?? '')
  const [size, setSize] = useState(String(snap?.settings.monoFontSize ?? 13))
  const [checkUpdates, setCheckUpdates] = useState(snap?.settings.checkForUpdates !== false)
  const [agentCli, setAgentCli] = useState(snap?.settings.agentCli !== false)
  const [browserTools, setBrowserTools] = useState(snap?.settings.browserTools !== false)
  const [checking, setChecking] = useState(false)
  const [checkResult, setCheckResult] = useState('')
  if (!snap) return null
  const save = async (): Promise<void> => {
    const n = Number(size)
    try {
      await window.pitwall.setSettings({
        monoFont: font.trim() || snap.settings.monoFont,
        monoFontSize: Number.isFinite(n) && n > 0 ? n : snap.settings.monoFontSize,
        checkForUpdates: checkUpdates,
        agentCli,
        browserTools
      })
      closeDialog()
    } catch (e) {
      toast(cleanIpcError(e))
    }
  }
  const checkNow = async (): Promise<void> => {
    setChecking(true)
    setCheckResult('')
    setCheckResult(await checkForUpdatesNow(info))
    setChecking(false)
  }
  return (
    <Dialog title="Settings" testId="settings-dialog" onClose={closeDialog}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); void save() }}>
        <div className="form-row">
          <label>
            Terminal and editor font
            <input data-autofocus data-testid="setting-font" value={font} spellCheck={false} onChange={(e) => setFont(e.target.value)} />
          </label>
          <label style={{ flex: '0 0 80px' }}>
            Size
            <input data-testid="setting-size" type="number" min={8} max={32} value={size} onChange={(e) => setSize(e.target.value)} />
          </label>
        </div>
        <p className="muted-text help">Applies to terminals, the file editor and diffs.</p>
        <div className="settings-updates">
          <label className="check-row">
            <input type="checkbox" data-testid="setting-check-updates" checked={checkUpdates}
              onChange={(e) => setCheckUpdates(e.target.checked)} />
            Check for updates on GitHub
          </label>
          <p className="settings-note">About once a day, Pitwall asks GitHub for the list of Pitwall releases. It sends nothing about you or your work.</p>
          <div className="check-now-row">
            <button type="button" className="btn small" data-testid="check-updates-now" disabled={checking}
              onClick={() => { void checkNow() }}>
              Check now
            </button>
            <span className="check-now-result" data-testid="check-updates-result" role="status">
              {checking ? 'Checking…' : checkResult}
            </span>
          </div>
        </div>
        <div className="settings-updates">
          <label className="check-row">
            <input type="checkbox" data-testid="setting-agent-cli" checked={agentCli}
              onChange={(e) => setAgentCli(e.target.checked)} />
            Let agents start sessions with the pitwall command
          </label>
          <p className="settings-note">Agents are told they can run <code>pitwall new</code> to hand work to a parallel session, which appears in the sidebar. Applies the next time a session's agent starts.</p>
        </div>
        <div className="settings-updates">
          <label className="check-row">
            <input type="checkbox" data-testid="setting-browser-tools" checked={browserTools}
              onChange={(e) => setBrowserTools(e.target.checked)} />
            Let agents use the built-in browser
          </label>
          <p className="settings-note">Each session's agent gets tools to open, read and click through pages in its Browser tab (its own cookies and logins, nothing to install). Off: the tab is yours alone. Applies the next time a session's agent starts.</p>
        </div>
        <div className="settings-updates">
          <div className="check-now-row" style={{ marginLeft: 0 }}>
            <button type="button" className="btn small" data-testid="open-remote" onClick={() => openDialog({ type: 'remote' })}>Remote…</button>
            <span className="check-now-result">See your sessions from your phone, on devices you approve.</span>
          </div>
        </div>
        {info && (
          <p className="muted-text help" data-testid="settings-version" style={{ marginTop: 12 }}>
            Pitwall {info.version}{info.dev ? ' (dev build)' : ''}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={closeDialog}>Cancel</button>
          <button type="submit" className="btn primary" data-testid="settings-save">Save</button>
        </div>
      </form>
    </Dialog>
  )
}
