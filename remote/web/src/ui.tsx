import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import type { ComputerInfo, RemoteFolder, RemoteSession } from '@shared/remote/protocol'
import Markdown from '../../../src/renderer/src/components/Markdown'
import { askTrust, closeTrust, command, confirmTrust, loadOlder, openChat, signOut, start, useRemote, type ChatItem } from './client'
import { chatKey } from './device'
import { Dock } from './dock'
import { call } from './http'
import { disablePush, enablePush, refreshPush, setWhenDone, startPush, usePush } from './push'

// ---- Small things ----

const listeners = new Set<() => void>()
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb)
  window.addEventListener('popstate', cb)
  return () => { listeners.delete(cb); window.removeEventListener('popstate', cb) }
}
/** How many pages deep this visit is: Back leaves a page the way the edge swipe does, without piling up history. */
let depth = 0
export function go(to: string, replace = false): void {
  if (replace) history.replaceState(null, '', to)
  else { history.pushState(null, '', to); depth++ }
  for (const cb of [...listeners]) cb()
}
window.addEventListener('popstate', () => { depth = Math.max(0, depth - 1) })
/** To the list: back if that is where the person came from, else in place of this page. */
export function goHome(): void {
  if (depth > 0) history.back()
  else go('/', true)
}
const usePath = (): string => useSyncExternalStore(subscribe, () => location.pathname)

function useWide(): boolean {
  const q = useMemo(() => window.matchMedia('(min-width: 860px)'), [])
  return useSyncExternalStore((cb) => { q.addEventListener('change', cb); return () => q.removeEventListener('change', cb) }, () => q.matches)
}

/** Re-renders every half minute, so "2 min ago" stays true. */
function useNow(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t) }, [])
  return now
}

function ago(at: number | undefined, now: number): string {
  if (!at) return ''
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return 'now'
  if (min < 60) return `${min} min`
  if (min < 60 * 24) return `${Math.floor(min / 60)} h`
  return `${Math.floor(min / (60 * 24))} d`
}

const STATUS: Record<RemoteSession['status'], { label: string; tone: string; order: number }> = {
  needs_you: { label: 'Needs you', tone: 'needs', order: 0 },
  working: { label: 'Working', tone: 'working', order: 1 },
  starting: { label: 'Starting', tone: 'working', order: 1 },
  unread: { label: 'Unread', tone: 'unread', order: 2 },
  read: { label: '', tone: 'read', order: 3 },
  exited: { label: 'Stopped', tone: 'exited', order: 4 }
}

const errorText = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e)
  // The browser's own wording when the person closes the passkey sheet.
  return /NotAllowedError|not allowed|cancel/i.test(m) ? 'The passkey sheet was closed. Try again.' : m
}

const isIos = /iPhone|iPad/.test(navigator.userAgent)
const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true

function ShieldIcon(): React.JSX.Element {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6l8-3z" /><path d="M9 12l2 2 4-4" /></svg>
}
function BackIcon(): React.JSX.Element {
  return <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 5l-7 7 7 7" /></svg>
}

// ---- Signing in ----

function Card({ title, children }: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="center">
      <div className="card">
        <img src="/icon-192.png" alt="" width="56" height="56" className="card-icon" />
        <h1>{title}</h1>
        {children}
      </div>
    </div>
  )
}

function HomeScreenTip(): React.JSX.Element | null {
  if (!isIos || standalone) return null
  return (
    <p className="tip">
      On an iPhone, add this site to your Home Screen first (Share, then Add to Home Screen) and open it from there. The Home
      Screen app keeps its own sign-in and its own trust, and it is what notifications need.
    </p>
  )
}

function Setup(): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const token = location.hash.slice(1)
  const create = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const { flow, options } = await call<{ flow: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>('/api/passkey/options', { token })
      const response = await startRegistration({ optionsJSON: options })
      await call('/api/passkey/verify', { token, flow, response })
      go('/', true)
      await start()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Set up Pitwall Remote">
      {token ? (
        <>
          <p>This server has no owner yet. Create a passkey and it is yours: nobody else can register after this.</p>
          <button className="primary" disabled={busy} onClick={() => void create()}>{busy ? 'Waiting for the passkey…' : 'Create my passkey'}</button>
        </>
      ) : (
        <p>This server has no owner yet. Open the setup link it printed when it started.</p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </Card>
  )
}

function SignIn(): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const signIn = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const { flow, options } = await call<{ flow: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>('/api/login/options', {})
      const response = await startAuthentication({ optionsJSON: options })
      await call('/api/login/verify', { flow, response })
      await start()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card title="Pitwall Remote">
      <p>Your Pitwall sessions, from any device you trust.</p>
      <HomeScreenTip />
      <button className="primary" disabled={busy} onClick={() => void signIn()}>{busy ? 'Waiting for the passkey…' : 'Sign in with a passkey'}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </Card>
  )
}

// ---- Sessions ----

type Filter = 'needs_you' | 'working' | 'unread' | null

function computerState(c: ComputerInfo, trusted: boolean): { text: string; tone: string } {
  if (trusted) return c.online ? { text: 'Sharing', tone: 'unread' } : { text: 'Offline', tone: 'read' }
  return c.online ? { text: 'Not trusted yet', tone: 'needs' } : { text: 'Remote is off there', tone: 'read' }
}

/** The sign beside a session's name: what it is doing, at a glance. */
function StatusGlyph({ status }: { status: RemoteSession['status'] }): React.JSX.Element {
  const p = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
  if (status === 'needs_you') return <svg {...p}><path d="M12 6v7M12 17.5v.5" /></svg>
  if (status === 'working' || status === 'starting') return <svg {...p}><path d="M8 12h.01M12 12h.01M16 12h.01" /></svg>
  if (status === 'unread') return <svg {...p}><path d="M5 7h14v9H10l-4 3v-3H5z" /></svg>
  if (status === 'exited') return <svg {...p}><path d="M8 8l8 8M16 8l-8 8" /></svg>
  return <svg {...p}><path d="M6 12.5l4 4 8-9" /></svg>
}

function SessionRow({ computer, s, selected, now }: { computer: string; s: RemoteSession; selected: boolean; now: number }): React.JSX.Element {
  const st = STATUS[s.status] ?? STATUS.read
  const to = `/c/${computer}/${s.id}`
  const pr = s.pr ? ` · PR #${s.pr.number} ${s.pr.state.toLowerCase()}` : ''
  return (
    <a href={to} className={`session tone-${st.tone}${selected ? ' selected' : ''}`} onClick={(e) => { e.preventDefault(); go(to) }}>
      <span className={`glyph tone-${st.tone}`} aria-hidden="true"><StatusGlyph status={s.status} /></span>
      <span className="session-body">
        <span className="session-top">
          <span className="session-title">{s.title}</span>
          {s.lastActivityAt ? <span className="session-time">{ago(s.lastActivityAt, now)}</span> : null}
        </span>
        {s.lastMessage && <span className="session-last">{s.lastMessage}</span>}
        <span className="session-foot">
          <span className="session-meta">{s.project}{s.branch ? ` · ${s.branch}` : ''}{pr}</span>
          {s.agent === 'codex' && <span className="tag">Codex</span>}
          {st.label && <span className={`status pill tone-${st.tone}`}><span className="dot" />{st.label}</span>}
        </span>
      </span>
    </a>
  )
}

function SessionList({ selected }: { selected?: string }): React.JSX.Element {
  const { computers, sessions, trustedBy, connected } = useRemote()
  const [filter, setFilter] = useState<Filter>(null)
  const now = useNow()
  const all = Object.values(sessions).flat()
  const count = (f: Exclude<Filter, null>): number => all.filter((s) => s.status === f || (f === 'working' && s.status === 'starting')).length
  const shown = (list: RemoteSession[]): RemoteSession[] =>
    list.filter((s) => !filter || s.status === filter || (filter === 'working' && s.status === 'starting'))
      .sort((a, b) => (STATUS[a.status]?.order ?? 9) - (STATUS[b.status]?.order ?? 9) || (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt))
  const chips: [Exclude<Filter, null>, string][] = [['needs_you', 'Needs you'], ['working', 'Working'], ['unread', 'Unread']]
  return (
    <div className="list">
      <header className="list-head">
        <div className="list-title">
          <h1>Sessions</h1>
          {!connected && <span className="offline-note">Reconnecting…</span>}
          <a href="/devices" className="icon-button plain" aria-label="Settings" onClick={(e) => { e.preventDefault(); go('/devices') }}><GearIcon /></a>
        </div>
        <div className="chips">
          {chips.map(([f, label]) => (
            <button key={f} className={`chip tone-${STATUS[f].tone}${filter === f ? ' on' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(filter === f ? null : f)}>
              {label} <span className="count">{count(f)}</span>
            </button>
          ))}
        </div>
      </header>
      <div className="list-scroll">
        <NotifyPrompt />
        {!computers.length && (
          <div className="empty">
            <div className="empty-art" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="12" rx="2" /><path d="M8 21h8M12 17v4" /></svg></div>
            <p><strong>No computer is linked yet.</strong></p>
            <p>In Pitwall on your computer, open Settings, then Remote, enter this site's address and choose Link this computer.</p>
          </div>
        )}
        {computers.map((c) => {
          const trusted = !!trustedBy[c.id]
          const state = computerState(c, trusted)
          const list = shown(sessions[c.id] ?? [])
          return (
            <section key={c.id} className="computer">
              <div className="computer-head">
                <span className="computer-name">{c.name}</span>
                <span className={`status tone-${state.tone}`}><span className="dot" />{state.text}</span>
                {trusted && c.online && (
                  <a href={`/new/${c.id}`} className="icon-button plain" aria-label={`New session on ${c.name}`} onClick={(e) => { e.preventDefault(); go(`/new/${c.id}`) }}><PlusIcon /></a>
                )}
              </div>
              {!trusted && c.online && (
                <div className="notice accent">
                  <p>This device isn't trusted by {c.name} yet, so it can't read its sessions.</p>
                  <button className="primary" onClick={() => void askTrust(c.id)}>Trust this device</button>
                </div>
              )}
              {!trusted && !c.online && <div className="notice muted"><p>Turn Remote on in Pitwall there to see its sessions.</p></div>}
              {trusted && !list.length && <div className="notice muted"><p>{filter ? 'Nothing here.' : c.online ? 'No sessions are shared.' : 'No saved chats.'}</p></div>}
              {list.length > 0 && <div className="group">{list.map((s) => <SessionRow key={s.id} computer={c.id} s={s} selected={selected === chatKey(c.id, s.id)} now={now} />)}</div>}
            </section>
          )
        })}
      </div>
    </div>
  )
}

// ---- One chat ----

function MessageView({ m }: { m: ChatItem }): React.JSX.Element {
  if (m.role === 'tool') return <div className="msg tool"><span className="tool-chip"><span className="tool-dot" /><span>{m.text}</span></span></div>
  if (m.role === 'user') return <div className="msg user"><div className="bubble">{m.text}{m.cut && <span className="cut"> … cut</span>}</div></div>
  return (
    <div className="msg assistant">
      <Markdown text={m.text} onOpenLink={(url) => window.open(url, '_blank', 'noopener,noreferrer')} />
      {m.cut && <div className="cut">The rest of this reply was too long to send.</div>}
    </div>
  )
}

/** A big number the list counts down from as older messages are added above, which is how it keeps its place. */
const START = 1_000_000

function Chat({ computer, session, wide }: { computer: string; session: string; wide: boolean }): React.JSX.Element {
  const k = chatKey(computer, session)
  const chat = useRemote((s) => s.chats[k])
  const info = useRemote((s) => s.sessions[computer]?.find((x) => x.id === session))
  const computerName = useRemote((s) => s.computers.find((c) => c.id === computer)?.name)
  const trusted = useRemote((s) => !!s.trustedBy[computer])
  const connected = useRemote((s) => s.connected)
  const list = useRef<VirtuosoHandle>(null)
  const [atBottom, setAtBottom] = useState(true)
  const [unseen, setUnseen] = useState(false)
  const anchor = useRef<number | null>(null)
  const online = useRemote((s) => !!s.computers.find((c) => c.id === computer)?.online)
  /** A message sent from here that the computer has not yet shown in the chat. */
  const [pending, setPending] = useState<{ text: string; after: number; late?: boolean } | null>(null)

  useEffect(() => { if (trusted && connected) void openChat(computer, session) }, [computer, session, trusted, connected])
  useEffect(() => { anchor.current = null; setUnseen(false); setPending(null) }, [k])

  const items = chat?.items ?? []
  if (anchor.current === null && items.length) anchor.current = items[0].seq
  const firstItemIndex = START - items.filter((m) => m.seq < (anchor.current ?? 0)).length
  const lastSeq = items.length ? items[items.length - 1].seq : -1
  const seenLast = useRef(lastSeq)
  useEffect(() => {
    if (lastSeq > seenLast.current && !atBottom && seenLast.current >= 0) setUnseen(true)
    seenLast.current = lastSeq
  }, [lastSeq, atBottom])

  useEffect(() => {
    if (!pending) return
    if (items.some((m) => m.seq > pending.after && m.role === 'user')) { setPending(null); return }
    if (pending.late) return
    const t = setTimeout(() => setPending((p) => p && { ...p, late: true }), 30_000)
    return () => clearTimeout(t)
  }, [pending, items])
  const sent = useCallback((text: string) => {
    setPending({ text, after: lastSeq })
    setTimeout(() => list.current?.scrollToIndex({ index: 'LAST', align: 'end' }), 50)
  }, [lastSeq])
  const footer = useCallback(() => (pending ? <div className="msg user pending"><div className="bubble">{pending.text}</div><span className="pending-note" role="status">{pending.late ? 'The computer took it, but it has not shown up in the chat yet.' : 'Sending…'}</span>{pending.late && <button className="link" onClick={() => setPending(null)}>Hide</button>}</div> : <div className="chat-end" />), [pending])

  const older = useCallback(() => void loadOlder(computer, session), [computer, session])
  const st = info ? STATUS[info.status] ?? STATUS.read : null
  return (
    <div className="chat">
      <header className="chat-head">
        {!wide && <a href="/" className="icon-button plain" aria-label="All sessions" onClick={(e) => { e.preventDefault(); goHome() }}><BackIcon /></a>}
        <div className="chat-title">
          <h2>{info?.title ?? 'Session'}</h2>
          <span className="session-meta">{[computerName, info?.project, info?.branch].filter(Boolean).join(' · ')}</span>
        </div>
        {st?.label && <span className={`status pill tone-${st.tone}`}><span className="dot" />{st.label}</span>}
      </header>
      {!trusted ? (
        <div className="empty"><p>This device isn't trusted by that computer.</p></div>
      ) : !chat ? (
        <div className="empty"><p>Loading…</p></div>
      ) : !items.length ? (
        <div className="empty grow"><p>{chat.fresh ? 'No messages yet.' : 'Loading…'}</p>{pending && <p className="muted">Sending…</p>}</div>
      ) : (
        <div className="chat-body">
          <Virtuoso
            key={k} ref={list} className="chat-scroll" data={items} firstItemIndex={firstItemIndex} initialTopMostItemIndex={items.length - 1}
            alignToBottom followOutput={(bottom) => (bottom ? 'auto' : false)} startReached={older} increaseViewportBy={600}
            atBottomThreshold={60} atBottomStateChange={(b) => { setAtBottom(b); if (b) setUnseen(false) }}
            computeItemKey={(_i, m) => m.seq} itemContent={(_i, m) => <MessageView m={m} />}
            components={{ Header: () => <div className="chat-top">{chat.loadingOlder ? 'Loading older messages…' : chat.more ? '' : 'This is where the chat starts.'}</div>, Footer: footer }}
          />
          {unseen && (
            <button className="new-messages" onClick={() => { list.current?.scrollToIndex({ index: 'LAST', behavior: 'smooth' }); setUnseen(false) }}>New messages</button>
          )}
        </div>
      )}
      {trusted && chat && <Dock id={k} computer={computer} session={session} info={info} items={items} online={online} connected={connected} onSent={sent} />}
    </div>
  )
}

// ---- This device ----

function Devices({ wide }: { wide: boolean }): React.JSX.Element {
  const { computers, trustedBy, deviceId } = useRemote()
  const [added, setAdded] = useState('')
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState('')
  const [removeError, setRemoveError] = useState('')
  /** Forgets a computer on the server: what it stored here is deleted, and Pitwall there has to be linked again. */
  const removeComputer = async (id: string): Promise<void> => {
    setRemoveError('')
    try { await call('/api/computers/remove', { computer: id }) } catch (e) { setRemoveError(errorText(e)) }
    setRemoving('')
  }
  const addPasskey = async (): Promise<void> => {
    setError('')
    setAdded('')
    try {
      const { flow, options } = await call<{ flow: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>('/api/passkey/options', {})
      const response = await startRegistration({ optionsJSON: options })
      await call('/api/passkey/verify', { flow, response })
      setAdded('Passkey added.')
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <div className="page">
      <header className="chat-head">
        {!wide && <a href="/" className="icon-button plain" aria-label="All sessions" onClick={(e) => { e.preventDefault(); goHome() }}><BackIcon /></a>}
        <div className="chat-title"><h2>Settings</h2></div>
      </header>
      <div className="page-scroll">
        <section className="block">
          <h3>Trusted by</h3>
          <p className="muted">Signing in shows only the names of your computers. A computer shares its sessions with this device once you approve it in Pitwall there.</p>
          {!computers.length && <p className="muted">No computer is linked yet.</p>}
          {computers.map((c) => (
            <div key={c.id} className="line">
              <span className="line-main">{c.name}</span>
              {trustedBy[c.id] ? <span className="status tone-unread">Trusted</span>
                : c.online ? <button onClick={() => void askTrust(c.id)}>Trust this device</button>
                  : <span className="status tone-read">Remote is off there</span>}
            </div>
          ))}
          {deviceId && <p className="muted small">This device's id: {deviceId}. To remove it, use Settings, Remote in Pitwall on the computer.</p>}
        </section>
        <HomeScreenTip />
        <Notifications />
        {computers.length > 0 && (
          <section className="block">
            <h3>Computers</h3>
            <p className="muted">Removing a computer deletes it and its saved chats from the server, for every device. Pitwall there has to be linked again.</p>
            {computers.map((c) => (
              <div key={c.id} className="line">
                <span className="line-main">{c.name}</span>
                {removing === c.id ? (
                  <>
                    <button className="danger" onClick={() => void removeComputer(c.id)}>Delete {c.name}</button>
                    <button onClick={() => setRemoving('')}>Keep</button>
                  </>
                ) : <button aria-label={`Remove ${c.name}`} onClick={() => setRemoving(c.id)}>Remove…</button>}
              </div>
            ))}
            {removeError && <p className="error" role="alert">{removeError}</p>}
          </section>
        )}
        <section className="block">
          <h3>Sign-in</h3>
          <p className="muted">A passkey kept in iCloud Keychain or a password manager works on all your devices. Add another one for a device that can't use it.</p>
          <div className="line">
            <button onClick={() => void addPasskey()}>Add a passkey on this device</button>
            <button onClick={() => void signOut()}>Sign out</button>
            <button onClick={() => void signOut(true)}>Sign out everywhere</button>
          </div>
          {added && <p className="ok">{added}</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </section>
        <section className="block">
          <h3>How this stays private</h3>
          <p className="muted">Chats are sealed on your computer with a key that only devices you approved there hold. The server stores and passes on text it can't read.</p>
        </section>
      </div>
    </div>
  )
}

const GearIcon = (): React.JSX.Element => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" />
  </svg>
)

/** Once, on the list: notifications exist and are off. Hidden for good when dismissed. */
function NotifyPrompt(): React.JSX.Element | null {
  const { state, busy } = usePush()
  const trusted = useRemote((s) => Object.keys(s.trustedBy).length > 0)
  const [hidden, setHidden] = useState(() => localStorage.getItem('pitwall-remote-notify-asked') === '1')
  if (state !== 'off' || !trusted || hidden) return null
  const hide = (): void => { localStorage.setItem('pitwall-remote-notify-asked', '1'); setHidden(true) }
  return (
    <div className="notice accent">
      <p>Hear on this device when a session needs you?</p>
      <div className="notice-actions">
        <button className="primary" disabled={busy} onClick={() => { void enablePush().then(hide) }}>Turn on notifications</button>
        <button onClick={hide}>Not now</button>
      </div>
    </div>
  )
}

// ---- Start a session ----

const PlusIcon = (): React.JSX.Element => (
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
)

function NewSession({ computer, wide }: { computer: string; wide: boolean }): React.JSX.Element {
  const name = useRemote((s) => s.computers.find((c) => c.id === computer)?.name ?? 'that computer')
  const ready = useRemote((s) => s.connected && !!s.trustedBy[computer])
  const [folders, setFolders] = useState<RemoteFolder[] | null>(null)
  const [codex, setCodex] = useState(false)
  const [folder, setFolder] = useState('')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [agent, setAgent] = useState<'claude' | 'codex'>('claude')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!ready) return
    let live = true
    void command(computer, { kind: 'folders' }).then((r) => {
      if (!live) return
      if (!r.ok || !r.folders) { setError(r.error ?? 'The folders could not be listed.'); setFolders([]); return }
      setFolders(r.folders)
      setCodex(r.codex === true)
      setFolder((f) => f || r.folders![0]?.id || '')
    })
    return () => { live = false }
  }, [computer, ready])
  const start = async (): Promise<void> => {
    setBusy(true)
    setError('')
    const r = await command(computer, { kind: 'start', folder, title, prompt: prompt.trim() || undefined, agent }, 90_000)
    setBusy(false)
    if (r.ok && r.session) go(`/c/${computer}/${r.session}`, true)
    else setError(r.error ?? 'The session could not be started.')
  }
  const projects = [...new Set((folders ?? []).map((f) => f.project))]
  return (
    <div className="page">
      <header className="chat-head">
        {!wide && <a href="/" className="icon-button plain" aria-label="All sessions" onClick={(e) => { e.preventDefault(); goHome() }}><BackIcon /></a>}
        <div className="chat-title"><h2>New session</h2><span className="session-meta">on {name}</span></div>
      </header>
      <div className="page-scroll">
        <section className="block form">
          {folders === null ? <p className="muted">Loading the folders…</p> : !folders.length ? <p className="muted">There is no folder to start a session in. Add one in Pitwall on the computer.</p> : (
            <>
              <label className="field">Folder
                <select value={folder} onChange={(e) => setFolder(e.target.value)}>
                  {projects.map((p) => (
                    <optgroup key={p} label={p || 'Folders'}>
                      {folders.filter((f) => f.project === p).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </optgroup>
                  ))}
                </select>
              </label>
              <label className="field">Title
                <input value={title} maxLength={200} placeholder="What is it about?" onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label className="field">First message
                <textarea rows={5} value={prompt} placeholder="What should it do? You can also write this later." onChange={(e) => setPrompt(e.target.value)} />
              </label>
              {codex && (
                <div className="segments" role="radiogroup" aria-label="Agent">
                  {(['claude', 'codex'] as const).map((a) => <button key={a} role="radio" aria-checked={agent === a} className={agent === a ? 'on' : ''} onClick={() => setAgent(a)}>{a === 'claude' ? 'Claude' : 'Codex'}</button>)}
                </div>
              )}
              <p className="muted small">It starts on a new branch named after the title, in its own worktree, as New session does in Pitwall.</p>
            </>
          )}
          {error && <p className="error" role="alert">{error}</p>}
        </section>
      </div>
      <div className="dock">
        <button className="primary" disabled={busy || !folder || !title.trim()} onClick={() => void start()}>{busy ? 'Starting…' : 'Start session'}</button>
      </div>
    </div>
  )
}

function Notifications(): React.JSX.Element {
  const { state, whenDone, busy, error } = usePush()
  useEffect(() => { void refreshPush() }, [])
  return (
    <section className="block">
      <h3>Notifications</h3>
      {state === 'needs-home-screen' && <p className="muted">On an iPhone, notifications work once this site is on your Home Screen: tap Share, then Add to Home Screen, and open it from there.</p>}
      {state === 'unsupported' && <p className="muted">This browser can't show notifications from this site.</p>}
      {state === 'denied' && <p className="muted">Notifications from this site are turned off in this device's settings. Allow them there, then come back.</p>}
      {state === 'off' && (
        <>
          <p className="muted">Hear on this device when a session needs you. What a notification says is sealed on your computer, like the chats.</p>
          <div className="line"><button className="primary" disabled={busy} onClick={() => void enablePush()}>Turn on notifications</button></div>
        </>
      )}
      {state === 'on' && (
        <>
          <p className="muted">This device is told when a session needs you, unless you are at that computer.</p>
          <label className="check"><input type="checkbox" checked={whenDone} onChange={(e) => setWhenDone(e.target.checked)} /> Also when a session finishes</label>
          <div className="line"><button disabled={busy} onClick={() => void disablePush()}>Turn off notifications</button></div>
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  )
}

function LinkPage(): React.JSX.Element {
  const [code, setCode] = useState(new URLSearchParams(location.search).get('code') ?? '')
  const [name, setName] = useState('')
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  const look = async (): Promise<void> => {
    setError('')
    try { setName((await call<{ name: string }>('/api/link/info', { code })).name) } catch (e) { setError(errorText(e)) }
  }
  const confirm = async (): Promise<void> => {
    setError('')
    try { await call('/api/link/confirm', { code }); setDone(true) } catch (e) { setError(errorText(e)) }
  }
  useEffect(() => { if (code.replace(/[^a-z0-9]/gi, '').length === 8) void look() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Card title="Link a computer">
      {done ? (
        <>
          <p><strong>{name}</strong> is linked. Go back to Pitwall there and turn Remote on.</p>
          <button className="primary" onClick={() => go('/')}>Done</button>
        </>
      ) : name ? (
        <>
          <p>Pitwall on <strong>{name}</strong> is asking to be linked to your account with the code <strong className="code-inline">{code.toUpperCase()}</strong>.</p>
          <p className="muted">Only confirm if Pitwall on that computer shows the same code right now.</p>
          <button className="primary" onClick={() => void confirm()}>Link {name}</button>
          <button onClick={() => { setName(''); setCode('') }}>Not mine</button>
        </>
      ) : (
        <>
          <p>Enter the code Pitwall shows under Settings, Remote.</p>
          <input className="code-input" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD-EFGH" autoCapitalize="characters" autoCorrect="off" spellCheck={false} aria-label="Link code" />
          <button className="primary" disabled={code.replace(/[^a-z0-9]/gi, '').length !== 8} onClick={() => void look()}>Continue</button>
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </Card>
  )
}

function TrustDialog(): React.JSX.Element | null {
  const trust = useRemote((s) => s.trust)
  const name = useRemote((s) => s.computers.find((c) => c.id === s.trust?.computer)?.name ?? 'the computer')
  if (!trust) return null
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Trust this device">
      <div className="card">
        {trust.step === 'asking' && <><h1>Asking {name}…</h1><p className="muted">Pitwall must be open there with Remote on.</p></>}
        {trust.step === 'code' && (
          <>
            <h1>Check the code</h1>
            <p>Pitwall on <strong>{name}</strong> is now showing a code. If it is the same as this one, approve there.</p>
            <div className="code" role="img" aria-label={`Code ${trust.code?.split('').join(' ')}`}>{trust.code?.slice(0, 3)} {trust.code?.slice(3)}</div>
            <p className="muted">If the codes differ, refuse: something between this device and your computer is not right.</p>
          </>
        )}
        {trust.step === 'confirm' && (
          <>
            <h1>Did you approve it there?</h1>
            <div className="code" role="img" aria-label={`Code ${trust.code?.split('').join(' ')}`}>{trust.code?.slice(0, 3)} {trust.code?.slice(3)}</div>
            <p>Continue only if Pitwall on <strong>{name}</strong> showed this same code and you chose to trust it there.</p>
            {trust.changed && <p className="error" role="alert">This device knew {name} under a different key before. That is expected only if you unlinked and linked it again.</p>}
            <button className="primary" autoFocus onClick={() => void confirmTrust()}>Yes, I approved it there</button>
          </>
        )}
        {trust.step === 'done' && <><h1>Trusted</h1><p>{name} now shares its sessions with this device.</p></>}
        {trust.step === 'failed' && <><h1>Not trusted</h1><p className="error">{trust.error ?? 'It did not work.'}</p></>}
        <button className={trust.step === 'done' ? 'primary' : ''} onClick={closeTrust}>{trust.step === 'done' ? 'Done' : trust.step === 'failed' ? 'Close' : trust.step === 'confirm' ? "No, I didn't" : 'Cancel'}</button>
      </div>
    </div>
  )
}

// ---- The whole page ----

export default function App(): React.JSX.Element {
  const phase = useRemote((s) => s.phase)
  const path = usePath()
  const wide = useWide()
  useEffect(() => { void start(); void startPush((url) => go(url)) }, [])

  if (phase === 'loading') return <div className="center"><p className="muted">Loading…</p></div>
  if (phase === 'setup') return <Setup />
  if (phase === 'signin') return <SignIn />

  const chat = /^\/c\/([^/]+)\/([^/]+)$/.exec(path)
  const fresh = /^\/new\/([^/]+)$/.exec(path)
  const main = path === '/link' ? <LinkPage />
    : path === '/devices' ? <Devices wide={wide} />
      : fresh ? <NewSession key={fresh[1]} computer={fresh[1]} wide={wide} />
      : chat ? <Chat key={chatKey(chat[1], chat[2])} computer={chat[1]} session={chat[2]} wide={wide} />
        : null
  return (
    <>
      {wide ? (
        <div className="shell">
          <aside className="side"><SessionList selected={chat ? chatKey(chat[1], chat[2]) : undefined} /></aside>
          <main className="main">{main ?? <div className="empty"><p><strong>Pick a session</strong></p><p>Its chat opens here.</p></div>}</main>
        </div>
      ) : (
        <div className="shell narrow">{main ?? <SessionList />}</div>
      )}
      <TrustDialog />
    </>
  )
}
