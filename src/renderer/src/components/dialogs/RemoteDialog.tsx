import { useState } from 'react'
import type { AutoOff, RemoteView } from '@shared/remote/view'
import Dialog from './Dialog'
import { cleanIpcError } from '../../state/errors'
import { useRemoteView } from '../../state/remote'
import { useSnapshot } from '../../state/snapshot'
import { useUi } from '../../state/ui'

const AUTO_OFF: [AutoOff, string][] = [['8h', '8 hours'], ['24h', '24 hours'], ['never', 'Until I turn it off']]

function statusText(v: RemoteView): string {
  if (!v.on) return 'Off. This computer sends nothing and nothing can reach it.'
  const until = v.onUntil === null ? 'until you turn it off' : `until ${new Date(v.onUntil).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
  if (v.connection === 'online') return `On ${until}. Connected.`
  return `On ${until}. ${v.connection === 'retrying' ? "Can't reach the server; trying again." : 'Connecting…'}`
}

/** Filled in until this computer is linked: the server Pitwall's author runs. Anyone else runs their own (remote/README.md)
 *  and types its address over this. */
const DEFAULT_SERVER = 'pitwallremote.party'

/** Settings → Remote: link this computer to a Remote server, switch Remote on and off, and see which devices it trusts. */
export default function RemoteDialog(): React.JSX.Element | null {
  const v = useRemoteView()
  const closeDialog = useUi((s) => s.closeDialog)
  const sessions = useSnapshot()?.sessions ?? []
  const [server, setServer] = useState<string | null>(null)
  const [name, setName] = useState<string | null>(null)
  const [autoOff, setAutoOff] = useState<AutoOff | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmUnlink, setConfirmUnlink] = useState(false)
  if (!v) return null
  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try { await fn() } catch (e) { setError(cleanIpcError(e)) } finally { setBusy(false) }
  }
  const chosen = autoOff ?? v.autoOff
  return (
    <Dialog title="Remote" testId="remote-dialog" onClose={closeDialog} width={520}>
      <div className="form remote">
        <p className="muted-text help">
          See this computer's sessions from a website, read their chats, send them messages and answer their questions, on
          devices you approve here. Chats are sealed on this computer before they leave it; the server can't read them.
        </p>
        {!v.linked && !v.linking && (
          <form className="form" onSubmit={(e) => { e.preventDefault(); void run(() => window.pitwall.remoteLink(server ?? (v.serverUrl || DEFAULT_SERVER), name ?? v.computerName)) }}>
            <label>
              Remote server address
              <input data-autofocus data-testid="remote-server" value={server ?? (v.serverUrl || DEFAULT_SERVER)} placeholder="remote.example.com" spellCheck={false}
                onChange={(e) => setServer(e.target.value)} />
            </label>
            <label>
              This computer's name on the website
              <input data-testid="remote-name" value={name ?? v.computerName} maxLength={80} onChange={(e) => setName(e.target.value)} />
            </label>
            <button type="submit" className="btn primary small" data-testid="remote-link" disabled={busy || !(server ?? (v.serverUrl || DEFAULT_SERVER)).trim()}>Link this computer</button>
          </form>
        )}
        {v.linking && (
          <div className="remote-box" data-testid="remote-linking">
            <p>Confirm this code on the website, signed in as the owner:</p>
            <div className="remote-code" data-testid="remote-link-code">{v.linking.code}</div>
            <p className="settings-note plain">The website opened in your browser. The code works for 10 minutes.</p>
            <div className="remote-row">
              <button type="button" className="btn small" onClick={() => { void window.pitwall.openExternal(v.linking!.url) }}>Open the website again</button>
              <button type="button" className="btn small" onClick={() => { void window.pitwall.remoteCancelLink() }}>Cancel</button>
            </div>
          </div>
        )}
        {v.linked && (
          <>
            <div className="remote-box">
              <p data-testid="remote-status" data-on={v.on} data-connection={v.connection}><strong>{v.computerName}</strong> on {v.serverUrl.replace(/^https?:\/\//, '')}</p>
              <p className="settings-note plain" role="status">{statusText(v)}</p>
              {v.on ? (
                <div className="remote-row">
                  <button type="button" className="btn small" data-testid="remote-off" disabled={busy} onClick={() => { void run(() => window.pitwall.remoteSetOn(false)) }}>Turn Remote off</button>
                </div>
              ) : (
                <div className="remote-row">
                  <label className="remote-inline">
                    Keep it on for
                    <select data-testid="remote-auto-off" value={chosen} onChange={(e) => setAutoOff(e.target.value as AutoOff)}>
                      {AUTO_OFF.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                    </select>
                  </label>
                  <button type="button" className="btn primary small" data-testid="remote-on" disabled={busy} onClick={() => { void run(() => window.pitwall.remoteSetOn(true, chosen)) }}>Turn Remote on</button>
                </div>
              )}
              <label className="check-row">
                <input type="checkbox" data-testid="remote-delete-on-off" checked={v.deleteOnOff}
                  onChange={(e) => { void run(() => window.pitwall.remoteSetDeleteOnOff(e.target.checked)) }} />
                Delete this computer's chats from the server when Remote is turned off
              </label>
            </div>
            <div className="settings-updates">
              <strong className="remote-heading">Trusted devices may</strong>
              <label className="check-row">
                <input type="checkbox" data-testid="remote-allow-write" checked={v.allowWrite} onChange={(e) => { void run(() => window.pitwall.remoteSetAllow('write', e.target.checked)) }} />
                Write to sessions: send messages, answer prompts, stop an agent
              </label>
              <label className="check-row">
                <input type="checkbox" data-testid="remote-allow-start" checked={v.allowStart} onChange={(e) => { void run(() => window.pitwall.remoteSetAllow('start', e.target.checked)) }} />
                Start new sessions
              </label>
              <p className="settings-note plain">Reading is always allowed. Whoever can write to an agent can have it run commands on this computer.</p>
            </div>
            <div className="settings-updates">
              <label className="remote-inline">
                <strong className="remote-heading">Share</strong>
                <select data-testid="remote-share" value={v.share} disabled={busy} onChange={(e) => { void run(() => window.pitwall.remoteSetShare(e.target.value === 'picked' ? 'picked' : 'all')) }}>
                  <option value="all">Every session on this computer</option>
                  <option value="picked">Only the sessions I pick</option>
                </select>
              </label>
              {v.share === 'picked' && (
                <div className="remote-activity" data-testid="remote-picked">
                  {!sessions.length && <p className="settings-note plain">There are no sessions yet.</p>}
                  {sessions.map((s) => (
                    <label key={s.id} className="check-row">
                      <input type="checkbox" checked={v.picked.includes(s.id)} onChange={(e) => { void run(() => window.pitwall.remoteSetPicked(s.id, e.target.checked)) }} />
                      {s.title}
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="settings-updates">
              <strong className="remote-heading">Trusted devices</strong>
              {!v.devices.length && (
                <p className="settings-note plain">None yet. With Remote on, open the website on the device and choose Trust this device; a code to compare appears here.</p>
              )}
              {v.devices.map((d) => (
                <div key={d.id} className="remote-device" data-testid="remote-device">
                  <span className="remote-device-name">{d.label}</span>
                  <span className="settings-note plain">{d.expiresAt ? `until ${new Date(d.expiresAt).toLocaleDateString()}` : `since ${new Date(d.addedAt).toLocaleDateString()}`}</span>
                  <button type="button" className="btn small" disabled={busy} title="This device can read nothing more from this computer, at once"
                    onClick={() => { void run(() => window.pitwall.remoteRemoveDevice(d.id)) }}>Remove</button>
                </div>
              ))}
            </div>
            {v.activity.length > 0 && (
              <div className="settings-updates">
                <strong className="remote-heading">Activity from your devices</strong>
                <div className="remote-activity" data-testid="remote-activity">
                  {v.activity.slice(0, 20).map((a, i) => (
                    <div key={`${a.at}-${i}`} className="remote-device">
                      <span className="remote-device-name">{a.text}</span>
                      <span className="settings-note plain">{a.device} · {new Date(a.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="settings-updates">
              {confirmUnlink ? (
                <div className="remote-row">
                  <span className="settings-note plain">Deletes this computer and its chats from the server, and its keys and trusted devices here.</span>
                  <button type="button" className="btn small" data-testid="remote-unlink-confirm" disabled={busy} onClick={() => { void run(async () => { await window.pitwall.remoteUnlink(); setConfirmUnlink(false) }) }}>Unlink</button>
                  <button type="button" className="btn small" onClick={() => setConfirmUnlink(false)}>Keep</button>
                </div>
              ) : (
                <button type="button" className="btn small" data-testid="remote-unlink" onClick={() => setConfirmUnlink(true)}>Unlink this computer…</button>
              )}
            </div>
          </>
        )}
        {(error || v.error) && <div className="form-error" role="alert" data-testid="remote-error">{error || v.error}</div>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={closeDialog}>Close</button>
        </div>
      </div>
    </Dialog>
  )
}

/** "Trust this device?": shown over everything while a device waits for an answer. The person compares the two codes. */
export function TrustDeviceDialog(): React.JSX.Element | null {
  const req = useRemoteView()?.trustRequest
  if (!req) return null
  const answer = (approve: boolean, days?: number): void => { void window.pitwall.remoteAnswerTrust(req.id, approve, days) }
  return (
    <Dialog title="Trust this device?" testId="trust-dialog" onClose={() => answer(false)} width={440}>
      <div className="form remote">
        <p><strong data-testid="trust-label">{req.label}</strong> is asking to read this computer's sessions and chats, send them messages and answer their prompts.</p>
        <div className="remote-code big" data-testid="trust-code">{req.code.slice(0, 3)} {req.code.slice(3)}</div>
        <p className="muted-text help">
          Trust it only if you started this yourself just now and the device shows the same code. If the codes differ, or you
          didn't ask for this, refuse. Thirty days is for a device that isn't yours to keep: it is removed by itself.
        </p>
        <div className="dialog-actions">
          <button type="button" className="btn" data-autofocus data-testid="trust-refuse" onClick={() => answer(false)}>Refuse</button>
          <button type="button" className="btn" data-testid="trust-approve-30" onClick={() => answer(true, 30)}>Trust for 30 days</button>
          <button type="button" className="btn primary" data-testid="trust-approve" onClick={() => answer(true)}>Trust until I remove it</button>
        </div>
      </div>
    </Dialog>
  )
}
