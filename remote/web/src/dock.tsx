import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SEND_MAX, type QuestionAnswer, type RemoteKey, type RemoteQuestion, type RemoteSession } from '@shared/remote/protocol'
import { command, type ChatItem } from './client'

/**
 * The bottom of a chat, where the thumb is: the box to write a message in, or, while the session waits for the
 * person, the question it asked (as buttons) or the prompt its terminal shows (with the keys to answer it).
 */

const drafts = new Map<string, string>()

const SendIcon = (): React.JSX.Element => (
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 16V4M4.5 9.5 10 4l5.5 5.5" /></svg>
)

function Composer({ id, computer, session, info, onSent }: { id: string; computer: string; session: string; info: RemoteSession; onSent: (text: string) => void }): React.JSX.Element {
  const [text, setText] = useState(drafts.get(id) ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { setText(drafts.get(id) ?? ''); setError('') }, [id])
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`
  }, [text])
  const working = info.status === 'working' || info.status === 'starting'
  const agent = info.agent === 'codex' ? 'Codex' : 'Claude'
  const send = async (): Promise<void> => {
    const message = text.trim()
    if (!message || busy) return
    setBusy(true)
    setError('')
    const r = await command(computer, { kind: 'send', session, text: message })
    setBusy(false)
    if (!r.ok) { setError(r.error ?? 'It could not be sent.'); return }
    drafts.delete(id)
    setText('')
    onSent(message)
  }
  return (
    <div className="dock">
      {error && <p className="dock-error" role="alert">{error}</p>}
      {working && <p className="dock-note">{agent} is working. You can send when it is done.</p>}
      <div className="composer">
        <textarea
          ref={box} rows={1} value={text} maxLength={SEND_MAX} placeholder={`Message ${agent}`} aria-label={`Message ${agent}`} enterKeyHint="enter"
          onChange={(e) => { setText(e.target.value); drafts.set(id, e.target.value) }}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send() } }}
        />
        <button className="send" aria-label="Send" disabled={busy || working || !text.trim()} onClick={() => void send()}><SendIcon /></button>
      </div>
    </div>
  )
}

function QuestionCard({ computer, session, question, onTerminal }: { computer: string; session: string; question: RemoteQuestion; onTerminal: () => void }): React.JSX.Element {
  const many = question.questions.length > 1
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => question.questions.map(() => ({ picks: [] })))
  const [typing, setTyping] = useState<boolean[]>(() => question.questions.map(() => false))
  const [step, setStep] = useState(0)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState('')
  const q = question.questions[step]
  const a = answers[step]
  const change = (next: QuestionAnswer): void => setAnswers(answers.map((x, i) => (i === step ? next : x)))
  const setOther = (on: boolean): void => {
    setTyping(typing.map((x, i) => (i === step ? on : x)))
    if (!on) change({ picks: a.picks })
    else if (!q.multi) change({ picks: [], other: a.other ?? '' })
  }
  const pick = (i: number): void => {
    if (q.multi) change({ ...a, picks: a.picks.includes(i) ? a.picks.filter((x) => x !== i) : [...a.picks, i] })
    else { setTyping(typing.map((x, n) => (n === step ? false : x))); change({ picks: [i] }) }
  }
  const answered = (x: QuestionAnswer): boolean => x.picks.length > 0 || !!x.other?.trim()
  const last = step === question.questions.length - 1
  const submit = async (): Promise<void> => {
    setBusy(true)
    setError('')
    const r = await command(computer, { kind: 'answer', session, question, answers: answers.map((x) => ({ picks: x.picks, ...(x.other?.trim() ? { other: x.other.trim() } : {}) })) })
    setBusy(false)
    if (r.ok) setSent(true)
    else setError(r.error ?? 'It could not be answered.')
  }
  if (sent) return <div className="dock"><p className="dock-note">Answered. Waiting for the session to carry on…</p></div>
  return (
    <div className="dock question" role="group" aria-label="A question from the session">
      {many && <p className="question-step">Question {step + 1} of {question.questions.length}{q.header ? ` · ${q.header}` : ''}</p>}
      <p className="question-text">{q.question}</p>
      {q.multi && <p className="dock-note">Pick any that apply.</p>}
      <div className="options">
        {q.options.map((o, i) => {
          const on = a.picks.includes(i)
          return (
            <button key={i} className={`option${on ? ' on' : ''}`} role={q.multi ? 'checkbox' : 'radio'} aria-checked={on} onClick={() => pick(i)}>
              <span className={`mark${q.multi ? ' box' : ''}`} aria-hidden="true" />
              <span className="option-text"><span className="option-label">{o.label}</span>{o.description && o.description !== o.label && <span className="option-more">{o.description}</span>}</span>
            </button>
          )
        })}
        <button className={`option${typing[step] ? ' on' : ''}`} role={q.multi ? 'checkbox' : 'radio'} aria-checked={typing[step]} onClick={() => setOther(!typing[step])}>
          <span className={`mark${q.multi ? ' box' : ''}`} aria-hidden="true" />
          <span className="option-text"><span className="option-label">Something else</span></span>
        </button>
        {typing[step] && (
          <input className="other" autoFocus value={a.other ?? ''} maxLength={500} placeholder="Type your answer" aria-label="Your answer" onChange={(e) => change({ ...a, other: e.target.value })} />
        )}
      </div>
      {error && <p className="dock-error" role="alert">{error}</p>}
      <div className="question-actions">
        {many && step > 0 && <button onClick={() => setStep(step - 1)}>Back</button>}
        <button className="link" onClick={onTerminal}>Show the terminal</button>
        <span className="spacer" />
        {last
          ? <button className="primary" disabled={busy || !answers.every(answered)} onClick={() => void submit()}>{busy ? 'Sending…' : 'Send answer'}</button>
          : <button className="primary" disabled={!answered(a)} onClick={() => setStep(step + 1)}>Next</button>}
      </div>
    </div>
  )
}

const KEYS: [RemoteKey, string, string][] = [
  ['1', '1', 'Press 1'], ['2', '2', 'Press 2'], ['3', '3', 'Press 3'], ['Up', '↑', 'Up'], ['Down', '↓', 'Down'], ['Enter', 'Enter', 'Enter'], ['Escape', 'Esc', 'Escape']
]

/** What the session's terminal shows, and the keys that answer a prompt there. */
const CODEX_KEYS: [RemoteKey, string, string][] = [
  ['y', 'y', 'Press y'], ['n', 'n', 'Press n'], ['1', '1', 'Press 1'], ['2', '2', 'Press 2'], ['Up', '↑', 'Up'], ['Down', '↓', 'Down'], ['Enter', 'Enter', 'Enter'], ['Escape', 'Esc', 'Escape']
]

function TerminalPrompt({ computer, session, why, codex, onQuestion }: { computer: string; session: string; why: string; codex: boolean; onQuestion?: () => void }): React.JSX.Element {
  const [screen, setScreen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const view = useRef<HTMLPreElement>(null)
  const run = async (keys?: RemoteKey[]): Promise<void> => {
    setBusy(true)
    setError('')
    const r = await command(computer, keys ? { kind: 'keys', session, keys } : { kind: 'screen', session })
    setBusy(false)
    if (r.screen !== undefined) setScreen(r.screen)
    if (!r.ok) setError(r.error ?? 'It could not be done.')
  }
  useEffect(() => { void run() }, [computer, session]) // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { if (view.current) view.current.scrollTop = view.current.scrollHeight }, [screen])
  return (
    <div className="dock terminal" role="group" aria-label="The session's terminal">
      <div className="terminal-head">
        <p className="question-text">{why}</p>
        <button className="link" disabled={busy} onClick={() => void run()}>Refresh</button>
      </div>
      <pre ref={view} className="screen" tabIndex={0} aria-label="What the terminal shows">{screen ?? (error ? '' : 'Loading…')}</pre>
      {error && <p className="dock-error" role="alert">{error}</p>}
      <div className="keys">
        {(codex ? CODEX_KEYS : KEYS).map(([key, label, name]) => <button key={key} className="key" aria-label={name} disabled={busy} onClick={() => void run([key])}>{label}</button>)}
      </div>
      {onQuestion && <button className="link" onClick={onQuestion}>Show the question as buttons</button>}
    </div>
  )
}

export function Dock({ id, computer, session, info, items, online, onSent }: {
  id: string; computer: string; session: string; info: RemoteSession | undefined; items: ChatItem[]; online: boolean; onSent: (text: string) => void
}): React.JSX.Element | null {
  const [terminal, setTerminal] = useState(false)
  useEffect(() => setTerminal(false), [id, info?.status])
  if (!info) return null
  if (!online) return <div className="dock"><p className="dock-note">That computer is offline. This is what it left here.</p></div>
  if (info.status === 'exited') return <div className="dock"><p className="dock-note">This session has ended.</p></div>
  if (info.status === 'needs_you') {
    let question: RemoteQuestion | undefined
    if (info.needsInput === 'question') for (let i = items.length - 1; i >= 0 && i >= items.length - 40 && !question; i--) question = items[i].question
    if (question && !terminal) return <QuestionCard key={question.id} computer={computer} session={session} question={question} onTerminal={() => setTerminal(true)} />
    const why = info.needsInput === 'permission' ? 'It is asking for permission.' : info.needsInput === 'question' ? 'It asked a question.' : 'It is waiting for you.'
    return <TerminalPrompt computer={computer} session={session} why={why} codex={info.agent === 'codex'} onQuestion={question ? () => setTerminal(false) : undefined} />
  }
  return <Composer id={id} computer={computer} session={session} info={info} onSent={onSent} />
}
