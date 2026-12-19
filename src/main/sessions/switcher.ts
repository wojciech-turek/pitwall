import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../atomic'
import { codexHasRollout } from '../codex'
import { activeAccountOf, sessionAccountId, sessionConfigDir, DEFAULT_ACCOUNT_ID, type AccountCtx } from '../accounts'
import {
  findClaudeTranscript, findCodexRollout, handoffPrompt, hasConversation, readClaudeTranscript, readCodexRollout,
  renderHandoff, type Conversation, type HandoffReason
} from '../handoff'
import type { Store } from '../store'
import { STATUSLINE_FILE } from '../usage'
import type { ContinueScheduler } from './continue-at'
import type { SessionManager } from './manager'
import { MOVED_FROM_FILE, ready } from './mover'
import { agentOf, type AgentKind, type AppSnapshot, type Project, type Session, type SessionView } from '@shared/types'

/**
 * The handoff's folder in the session's folder. Both agents read it there without asking, outside the worktree (seen
 * with Claude Code 2.1.353 in manual mode and Codex 0.177.4 in its sandbox); --add-dir would make Claude ask to trust it.
 */
export const HANDOFF_DIR = 'handoff'
export const HANDOFF_FILE = 'handoff.md'

const NOT_FOUND = 'Session not found.'
/** What a switch changes on the session (put back as it was if the agent can't be restarted). */
const SWITCHED = ['agent', 'agentIds', 'pastClaudeIds', 'claudeSessionId', 'account', 'switchedAt', 'moveTo'] as const

interface Deps {
  store: Pick<Store, 'state' | 'update'>
  home: string
  env: Record<string, string>
  /** A session's folder of files. */
  sessionDir: (sessionId: string) => string
  manager: Pick<SessionManager, 'snapshot' | 'onSnapshot' | 'restartClaude'>
  continueAt: Pick<ContinueScheduler, 'cancel'>
  /** Whether `codex` answers (a switch to Codex needs it). */
  codexAvailable: () => Promise<boolean>
  /** The agent was restarted in this session: its terminal should attach again. */
  onRestarted?: (sessionId: string) => void
  now?: () => number
}

/**
 * "Continue in Codex" and "Continue in Claude": a session switches the agent it runs, in the same worktree, on that
 * agent's active account. A conversation can't move between the two, so the agent taking over gets a handoff (see
 * handoff.ts) as its first prompt: the other one's conversation, or what it did since the last switch when the agent
 * taking over goes back to the conversation it had here (kept in `agentIds`), which it resumes.
 *
 * A session that is working switches once it is idle (`switchTo`, saved so it survives a restart of Pitwall); one
 * stopped at a usage limit switches at once. A pending move to another account of the agent it leaves is dropped.
 */
export class AgentSwitcher {
  private readonly now: () => number
  private readonly chains = new Map<string, Promise<unknown>>()
  private off: (() => void) | null = null

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now
  }

  /** Switches still waiting from before happen when their sessions are idle. */
  start(): void {
    this.off = this.deps.manager.onSnapshot((snap) => this.onSnapshot(snap))
    for (const s of this.deps.store.state.sessions) {
      if (s.archivedAt === undefined && s.switchTo !== undefined) void this.chain(s.id, () => this.trySwitch(s.id)).catch(() => undefined)
    }
  }

  stop(): void {
    this.off?.()
    this.off = null
  }

  /** Resolves once nothing is in flight (tests wait on this rather than on time). */
  async idle(): Promise<void> {
    while (this.chains.size > 0) await Promise.all([...this.chains.values()])
  }

  /** Switches the session to `to` now if it is idle, else once it is. Its own agent cancels a pending switch. */
  request(sessionId: string, to: AgentKind): Promise<void> {
    return this.chain(sessionId, async () => {
      const s = this.session(sessionId)
      if (!s) throw new Error(NOT_FOUND)
      if (agentOf(s) === to) return this.setSwitchTo(sessionId, undefined)
      if (to === 'codex' && !(await this.deps.codexAvailable())) throw new Error("Codex isn't installed (no `codex` command found).")
      await this.setSwitchTo(sessionId, to)
      await this.trySwitch(sessionId)
    })
  }

  /** Drops a pending switch. */
  cancel(sessionId: string): Promise<void> {
    return this.chain(sessionId, () => this.setSwitchTo(sessionId, undefined))
  }

  // ---- queries -----------------------------------------------------------------------

  private ctx(): AccountCtx {
    return { settings: this.deps.store.state.settings, home: this.deps.home, env: this.deps.env }
  }

  private session(id: string): Session | undefined {
    return this.deps.store.state.sessions.find((s) => s.id === id && s.archivedAt === undefined)
  }

  private projectOf(s: Session): Project | undefined {
    const st = this.deps.store.state
    return st.projects.find((p) => p.id === st.subProjects.find((x) => x.id === s.subProjectId)?.projectId)
  }

  private view(id: string): SessionView | undefined {
    return this.deps.manager.snapshot().sessions.find((s) => s.id === id)
  }

  // ---- the switch --------------------------------------------------------------------

  private chain<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(id) ?? Promise.resolve()).then(fn, fn)
    const tail = next.catch(() => undefined)
    this.chains.set(id, tail)
    void tail.then(() => { if (this.chains.get(id) === tail) this.chains.delete(id) })
    return next
  }

  private async patch(id: string, fn: (s: Session) => void): Promise<void> {
    await this.deps.store.update((d) => {
      const s = d.sessions.find((x) => x.id === id)
      if (s) fn(s)
    })
  }

  private async setSwitchTo(id: string, to: AgentKind | undefined): Promise<void> {
    if (this.session(id)?.switchTo === to) return
    await this.patch(id, (s) => {
      if (to === undefined) delete s.switchTo
      else s.switchTo = to
    })
  }

  /** Switches if a switch is pending and the session is idle. One already on that agent drops it. */
  private async trySwitch(id: string): Promise<void> {
    const s = this.session(id)
    if (!s || s.switchTo === undefined) return
    if (agentOf(s) === s.switchTo) return this.setSwitchTo(id, undefined)
    // Restarted on another account and not yet seen to start there: the move finishes (or fails) first.
    if (s.movedFrom !== undefined) return
    const view = this.view(id)
    if (!ready(view)) return
    await this.switchNow(s, s.switchTo, view?.limitHit ? 'limit' : 'user')
  }

  private async switchNow(s: Session, to: AgentKind, reason: HandoffReason): Promise<void> {
    const project = this.projectOf(s)
    if (!project) throw new Error(NOT_FOUND)
    const from = agentOf(s)
    const ctx = this.ctx()
    const dir = this.deps.sessionDir(s.id)
    await this.deps.continueAt.cancel(s.id).catch(() => undefined)

    // Where the session goes: the agent's active account, and its conversation there if it still has one.
    const active = sessionAccountId(project, { account: activeAccountOf(to, ctx.settings), agent: to }, ctx)
    const account = active === null || active === DEFAULT_ACCOUNT_ID ? undefined : active
    const target = { account, agent: to }
    const earlier = s.agentIds?.[to]
    // (As the launchers decide: Codex's rollout may be compressed by now, and it still resumes.)
    const resumable = !!earlier && (to === 'codex'
      ? codexHasRollout(sessionConfigDir(project, target, ctx), earlier)
      : findClaudeTranscript(sessionConfigDir(project, target, ctx), earlier) !== null)

    // What the agent it leaves did: since the switch that started it here, when the one taking over resumes.
    const conversation = await this.conversationOf(s, project, resumable ? s.switchedAt : undefined)
    const handoff = join(dir, HANDOFF_DIR, HANDOFF_FILE)
    const prompt = conversation && hasConversation(conversation.c)
      ? handoffPrompt({ from, to, reason, resumed: resumable, file: handoff })
      : null
    if (conversation && prompt) {
      await mkdir(join(dir, HANDOFF_DIR), { recursive: true })
      await writeFileAtomic(handoff, renderHandoff({
        from, to, reason, resumed: resumable, conversation: conversation.c, source: conversation.file,
        title: s.title, cwd: s.cwd, branch: s.branch, now: this.now()
      }))
    }

    const leaving = s.claudeSessionId
    const next = resumable ? earlier! : to === 'codex' ? '' : randomUUID()
    // What the switch changes, as it was (read in the same update, so nothing in between is undone on a failure).
    let prev: Partial<Session> | null = null
    await this.patch(s.id, (x) => {
      prev = Object.fromEntries(SWITCHED.map((k) => [k, x[k]])) as Partial<Session>
      x.agentIds = { ...x.agentIds, ...(leaving ? { [from]: leaving } : {}) }
      delete x.agentIds[to]
      if (Object.keys(x.agentIds).length === 0) delete x.agentIds
      // A Claude conversation stays searchable (as one before a /clear is), and isn't "past" once resumed.
      if (from === 'claude' && leaving && !(x.pastClaudeIds ?? []).includes(leaving)) x.pastClaudeIds = [...(x.pastClaudeIds ?? []), leaving]
      if (to === 'claude' && x.pastClaudeIds) {
        x.pastClaudeIds = x.pastClaudeIds.filter((p) => p !== next)
        if (x.pastClaudeIds.length === 0) delete x.pastClaudeIds
      }
      if (to === 'claude') delete x.agent
      else x.agent = to
      x.claudeSessionId = next
      if (account === undefined) delete x.account
      else x.account = account
      x.switchedAt = this.now()
      delete x.switchTo
      delete x.moveTo
    })
    const started = join(dir, 'started')
    const hadStarted = existsSync(started)
    try {
      // Claude starts a new conversation (--session-id) without `started`, resumes one with it. Codex decides by its rollout.
      if (to === 'claude' && !resumable) await rm(started, { force: true })
      if (to === 'claude' && resumable) await writeFile(started, '')
      if (prompt) await writeFileAtomic(join(dir, 'initial-prompt.txt'), prompt)
      else await rm(join(dir, 'initial-prompt.txt'), { force: true })
      await rm(join(dir, 'initial-prompt.sent'), { force: true })
      await rm(join(dir, MOVED_FROM_FILE), { force: true })
      // The usage report belongs to the Claude account it ran on.
      await rm(join(dir, STATUSLINE_FILE), { force: true })
      await this.deps.manager.restartClaude(s.id)
    } catch (e) {
      // Back as it was: what the switch changed, and no handoff waiting for the agent it keeps. (Its other files are
      // written again, for that agent, at its next start.)
      const was = prev as Partial<Session> | null
      await this.patch(s.id, (x) => {
        delete x.switchTo
        if (!was) return
        const put = <K extends keyof Session>(k: K): void => {
          if (was[k] === undefined) delete x[k]
          else x[k] = was[k] as Session[K]
        }
        for (const k of SWITCHED) put(k)
      })
      await rm(join(dir, 'initial-prompt.txt'), { force: true }).catch(() => undefined)
      await (hadStarted ? writeFile(started, '') : rm(started, { force: true })).catch(() => undefined)
      throw e
    }
    this.deps.onRestarted?.(s.id)
  }

  /** The conversation the session's current agent had (from `since`, ms), and the record it was read from. */
  private async conversationOf(s: Session, project: Project, since?: number): Promise<{ c: Conversation; file: string } | null> {
    const id = s.claudeSessionId
    if (!id) return null
    const home = sessionConfigDir(project, s, this.ctx())
    const file = agentOf(s) === 'codex' ? findCodexRollout(home, id) : findClaudeTranscript(home, id)
    if (!file) return null
    const c = await (agentOf(s) === 'codex' ? readCodexRollout(file, since) : readClaudeTranscript(file, since)).catch(() => null)
    return c ? { c, file } : null
  }

  private onSnapshot(snap: AppSnapshot): void {
    for (const v of snap.sessions) {
      if (v.switchTo !== undefined) void this.chain(v.id, () => this.trySwitch(v.id)).catch(() => undefined)
    }
  }
}
