import { useEffect, useRef, useState } from 'react'
import type { SessionView } from '@shared/types'
import { LineCounts } from './ChangesTab'
import PrBadge from './PrBadge'
import StatusIcon from './StatusIcon'
import { ChevronIcon, PinIcon } from './Icons'
import Menu from './Menu'
import HoverCard, { useHoverCard } from './HoverCard'
import { useUi } from '../state/ui'
import { SESSION_MIME } from '../state/dropZone'
import { setSubagentsOpen, subagentSummary, useSubagentsOpen } from '../state/subagentsOpen'
import { useHeavyLabel } from '../state/system'
import { rowFaded, rowLineCounts } from '../state/badges'
import { codexInstalled, continueInLabel, switchTarget, useAccounts } from '../state/accounts'
import { continueIn } from './SessionHeader'

/** The chip under the cursor while a row is dragged (drawn behind the app; the drag image is taken from it). */
function setGhost(e: React.DragEvent<HTMLElement>, session: SessionView): void {
  const r = e.currentTarget.getBoundingClientRect()
  const ghost = document.createElement('div')
  ghost.className = 'drag-ghost'
  ghost.style.left = `${r.left}px`
  ghost.style.top = `${r.top}px`
  const icon = e.currentTarget.querySelector('.status-icon')?.cloneNode(true)
  const title = document.createElement('span')
  title.className = 'drag-ghost-title'
  title.textContent = session.title
  if (icon) ghost.append(icon)
  ghost.append(title)
  document.body.appendChild(ghost)
  const x = Math.min(Math.max(e.clientX - r.left, 0), ghost.offsetWidth)
  e.dataTransfer.setDragImage(ghost, x, Math.max(e.clientY - r.top, 0))
  setTimeout(() => ghost.remove(), 0)
}

export default function SessionRow({ session, onSelect, projectName, subProjectName, depth = 0, startedBy }: {
  session: SessionView; onSelect: (id: string) => void; projectName?: string; subProjectName?: string
  /** How many sessions above it started it (0 for a top-level session). */
  depth?: number; startedBy?: string
}): React.JSX.Element {
  const selected = useUi((s) => s.selectedSessionId === session.id)
  const visible = useUi((s) => s.visibleSessionIds.includes(session.id))
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(session.title)
  const input = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  const openDialog = useUi((s) => s.openDialog)
  // "Continue in Codex" / "Continue in Claude", when the other agent is there.
  const switchTo = switchTarget(session, codexInstalled(useAccounts()))
  const dragging = useUi((s) => s.draggingSessionId === session.id)
  const setDraggingSession = useUi((s) => s.setDraggingSession)
  const paletteOpen = useUi((s) => s.palette !== null)
  const hover = useHoverCard(editing || dragging || paletteOpen)
  const subsOpen = useSubagentsOpen(session.id)

  useEffect(() => {
    if (editing) { done.current = false; input.current?.select() }
  }, [editing])

  const commit = (): void => {
    if (done.current) return
    done.current = true
    setEditing(false)
    const t = draft.trim()
    if (t && t !== session.title) void window.pitwall.renameSession(session.id, t)
  }
  const cancel = (): void => {
    done.current = true
    setEditing(false)
  }

  const counts = rowLineCounts(session)
  const heavy = useHeavyLabel(session.id)
  return (
    <div className={`row session-row${selected ? ' selected' : visible ? ' visible' : ''}${dragging ? ' dragging' : ''}${rowFaded(session) ? ' faded' : ''}`}
      data-testid="session-row" data-status={session.status} data-session-id={session.id} data-depth={depth} {...hover.bind}
      draggable={!editing}
      onDragStart={(e) => {
        e.dataTransfer.setData(SESSION_MIME, session.id)
        e.dataTransfer.effectAllowed = 'move'
        setGhost(e, session)
        setDraggingSession(session.id)
      }}
      onDragEnd={() => setDraggingSession(null)}
      onClick={() => onSelect(session.id)}
      onDoubleClick={() => { setDraft(session.title); setEditing(true) }}>
      <StatusIcon status={session.status} exitCode={session.exitCode} />
      {editing ? (
        <input ref={input} className="rename-input" data-testid="rename-input" value={draft} autoFocus
          onChange={(e) => setDraft(e.target.value)} onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            else if (e.key === 'Escape') { e.stopPropagation(); cancel() }
          }}
          onBlur={commit} />
      ) : (
        <span className="row-title">{session.title}</span>
      )}
      {!editing && session.agent === 'codex' && <span className="agent-mark" data-testid="agent-mark" title="Runs Codex">Codex</span>}
      {!editing && !!session.subagents?.length && (
        <>
          <button className={`subagents-toggle${subsOpen ? ' open' : ''}`} data-testid="subagents-toggle"
            title={subsOpen ? 'Hide subagents' : 'Show subagents'} aria-label={subsOpen ? 'Hide subagents' : 'Show subagents'}
            aria-expanded={subsOpen}
            onClick={(e) => { e.stopPropagation(); setSubagentsOpen(session.id, !subsOpen) }}
            onDoubleClick={(e) => e.stopPropagation()}>
            <ChevronIcon />
          </button>
          <span className="subagents-summary" data-testid="subagents-summary">{subagentSummary(session.subagents)}</span>
        </>
      )}
      {!editing && session.pinned && <span className="pin-mark" data-testid="pin-mark" title="Pinned"><PinIcon /></span>}
      {!editing && heavy && <span className="heavy-chip" data-testid="heavy-chip" title="Using a lot of memory or CPU">{heavy}</span>}
      {!editing && session.pr && <PrBadge pr={session.pr} />}
      {!editing && counts && <LineCounts additions={counts.additions} deletions={counts.deletions} />}
      {!editing && (
        <span className="row-actions">
          <Menu testId="session-menu" items={[
            {
              label: session.pinned ? 'Unpin' : 'Pin to top', testId: 'session-pin',
              onClick: () => void window.pitwall.setSessionPinned(session.id, !session.pinned)
            },
            ...(session.status === 'read'
              ? [{ label: 'Mark as unread', testId: 'session-mark-unread', onClick: () => void window.pitwall.markSessionUnread(session.id) }]
              : []),
            ...(switchTo
              ? [{ label: continueInLabel(switchTo), testId: 'session-continue-in', onClick: () => void continueIn(session.id, switchTo) }]
              : []),
            { label: 'Archive…', testId: 'session-archive', onClick: () => openDialog({ type: 'archive', sessionId: session.id }) }
          ]} />
        </span>
      )}
      {hover.rect && <HoverCard session={session} rect={hover.rect} projectName={projectName} subProjectName={subProjectName} startedBy={startedBy} />}
    </div>
  )
}
