import { createReadStream, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentKind } from '@shared/types'

/**
 * The handoff when a session switches agent ("Continue in Codex", "Continue in Claude"). A conversation can't move
 * from one agent to the other, so the agent taking over is given a Markdown file made from the other one's record
 * (Claude's transcript, Codex's rollout): the user's requests, the agent's replies, the commands it ran and the files
 * it changed, never their output. The worktree itself (the files, git) carries the actual work.
 */

/** One step of a conversation, oldest first. */
export type HandoffEntry =
  | { kind: 'user'; text: string; at?: number }
  | { kind: 'agent'; text: string; at?: number }
  | { kind: 'tool'; text: string; at?: number }

export interface Conversation {
  entries: HandoffEntry[]
  /** Files the agent edited or wrote, in the order first touched. */
  files: string[]
  /** The agent's last to-do list (Claude's TodoWrite, Codex's update_plan). */
  todos?: Array<{ text: string; done: boolean; active: boolean }>
}

/** Per message: longer ones keep their start and end. */
const MAX_ENTRY = 4_000
/** The conversation section: its start (the task) and, mostly, its most recent part. */
const MAX_HEAD = 12_000
const MAX_TAIL = 60_000
const MAX_FILES = 200
/** A line longer than this (a huge tool result) isn't parsed: it's never a request or a reply worth handing over. */
const MAX_LINE = 2 * 1024 * 1024

const clip = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.floor(max * 0.6))}\n[…]\n${s.slice(s.length - Math.floor(max * 0.4))}`

const oneLine = (s: string, max = 240): string => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : line.slice(0, max - 1) + '…'
}

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const timeOf = (v: unknown): number | undefined => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : undefined
}

async function* lines(file: string): AsyncGenerator<string> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  try {
    for await (const line of rl) if (line && line.length <= MAX_LINE) yield line
  } finally {
    rl.close()
  }
}

const parse = (line: string): Record<string, unknown> | null => {
  try {
    return obj(JSON.parse(line))
  } catch {
    return null
  }
}

class Builder {
  readonly c: Conversation = { entries: [], files: [] }
  constructor(private readonly since?: number) {}
  add(e: HandoffEntry): void {
    if (this.since !== undefined && e.at !== undefined && e.at < this.since) return
    if (!e.text.trim()) return
    this.c.entries.push(e)
  }
  file(path: string | undefined, at?: number): void {
    if (!path || (this.since !== undefined && at !== undefined && at < this.since)) return
    if (!this.c.files.includes(path) && this.c.files.length < MAX_FILES) this.c.files.push(path)
  }
  todos(list: Conversation['todos'], at?: number): void {
    if (this.since !== undefined && at !== undefined && at < this.since) return
    this.c.todos = list
  }
}

// ---- Claude Code's transcript ---------------------------------------------------------

/** Claude Code wraps slash commands, their output and its own notices like this: not the user's words. */
const CLAUDE_WRAPPED = /^\s*<(command-[a-z]+|local-command-[a-z]+|bash-std(out|err)|bash-input|task-notification|system-reminder|user-memory-input)>/

const CLAUDE_EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const CLAUDE_QUIET = new Set(['Read', 'Grep', 'Glob', 'LS', 'TodoRead', 'ToolSearch', 'BashOutput', 'KillShell', 'KillBash'])

function claudeTool(name: string, input: Record<string, unknown>): string | null {
  const path = str(input.file_path) ?? str(input.notebook_path)
  if (CLAUDE_EDITS.has(name)) return `${name === 'Write' ? 'Wrote' : 'Edited'} ${path ?? '(a file)'}`
  if (CLAUDE_QUIET.has(name) || name === 'TodoWrite') return null
  if (name === 'Bash') return `Ran: ${oneLine(str(input.command) ?? '')}`
  if (name === 'Agent' || name === 'Task') return `Started a subagent: ${oneLine(str(input.description) ?? str(input.prompt) ?? '')}`
  if (name === 'WebFetch') return `Fetched ${oneLine(str(input.url) ?? '')}`
  if (name === 'WebSearch') return `Searched the web: ${oneLine(str(input.query) ?? '')}`
  if (name === 'AskUserQuestion') return 'Asked the user a question'
  return `Used ${name}`
}

/** The conversation in a Claude Code transcript (its main thread: not subagents'), from `since` (ms) if given. */
export async function readClaudeTranscript(file: string, since?: number): Promise<Conversation> {
  const b = new Builder(since)
  for await (const line of lines(file)) {
    if (!line.includes('"user"') && !line.includes('"assistant"')) continue
    const r = parse(line)
    if (!r || r.isSidechain === true || r.isMeta === true || r.isCompactSummary === true) continue
    const at = timeOf(r.timestamp)
    const content = obj(r.message)?.content
    if (r.type === 'user') {
      if (Array.isArray(content) && content.some((x) => obj(x)?.type === 'tool_result')) continue
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content) ? content.map((x) => (obj(x)?.type === 'text' ? str(obj(x)?.text) ?? '' : '')).filter(Boolean).join('\n') : ''
      if (text && !CLAUDE_WRAPPED.test(text)) b.add({ kind: 'user', text, at })
    } else if (r.type === 'assistant' && Array.isArray(content)) {
      for (const x of content) {
        const block = obj(x)
        if (block?.type === 'text' && str(block.text)) b.add({ kind: 'agent', text: str(block.text)!, at })
        if (block?.type !== 'tool_use') continue
        const name = str(block.name) ?? ''
        const input = obj(block.input) ?? {}
        if (CLAUDE_EDITS.has(name)) b.file(str(input.file_path) ?? str(input.notebook_path), at)
        if (name === 'TodoWrite' && Array.isArray(input.todos)) {
          b.todos(input.todos.map(obj).filter((t): t is Record<string, unknown> => !!t).map((t) => ({
            text: str(t.content) ?? '', done: t.status === 'completed', active: t.status === 'in_progress'
          })), at)
        }
        const said = claudeTool(name, input)
        if (said) b.add({ kind: 'tool', text: said, at })
      }
    }
  }
  return b.c
}

/** Where Claude keeps conversation `id`'s transcript in this config folder: projects/<any folder>/<id>.jsonl. */
export function findClaudeTranscript(configDir: string, id: string): string | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const projects = join(configDir, 'projects')
  let dirs: string[] = []
  try { dirs = readdirSync(projects) } catch { return null }
  for (const d of dirs) {
    const f = join(projects, d, `${id}.jsonl`)
    if (existsSync(f)) return f
  }
  return null
}

// ---- Codex's rollout ------------------------------------------------------------------

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((x) => str(obj(x)?.text) ?? '').filter(Boolean).join('\n') : str(content) ?? ''

/** The shell command Codex ran: its argv's script (`zsh -lc "<script>"`), else the argv joined. */
function commandOf(v: unknown): string {
  if (typeof v === 'string') return v
  if (!Array.isArray(v)) return ''
  const argv = v.map((x) => String(x))
  const c = argv.findIndex((a) => a === '-lc' || a === '-c' || a === '/c' || a === '-Command')
  return c >= 0 && c + 1 < argv.length ? argv[c + 1] : argv.join(' ')
}

/** The paths in a FileChange item's `changes` (a list of paths, of changes with a path, or a map by path). */
function changedPaths(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : str(obj(x)?.path) ?? '')).filter(Boolean)
  const o = obj(v)
  return o ? Object.keys(o) : []
}

/** The files an apply_patch names ("*** Update File: path", "*** Add File: …"). */
const patchedPaths = (patch: string): string[] =>
  [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim())

function planOf(args: unknown): Conversation['todos'] | undefined {
  let a: unknown = args
  if (typeof a === 'string') { try { a = JSON.parse(a) } catch { return undefined } }
  const plan = obj(a)?.plan
  if (!Array.isArray(plan)) return undefined
  return plan.map(obj).filter((t): t is Record<string, unknown> => !!t).map((t) => ({
    text: str(t.step) ?? '', done: t.status === 'completed', active: t.status === 'in_progress'
  }))
}

/**
 * The conversation in a Codex rollout, from `since` (ms) if given. Codex 0.170 and later record each finished item
 * (`item_completed`: UserMessage, AgentMessage, CommandExecution, FileChange…); older ones, its messages and tool
 * calls (`user_message`/`agent_message` events, `function_call`/`custom_tool_call` items), which are read instead
 * when there are no items.
 */
export async function readCodexRollout(file: string, since?: number): Promise<Conversation> {
  const items = new Builder(since)
  const old = new Builder(since)
  let hasItems = false
  for await (const line of lines(file)) {
    const r = parse(line)
    const p = obj(r?.payload)
    if (!r || !p) continue
    const at = timeOf(r.timestamp)
    if (r.type === 'event_msg' && p.type === 'item_completed') {
      hasItems = true
      const item = obj(p.item)
      switch (item?.type) {
        case 'UserMessage': items.add({ kind: 'user', text: textOf(item.content), at }); break
        case 'AgentMessage': items.add({ kind: 'agent', text: textOf(item.content), at }); break
        case 'CommandExecution': {
          const code = typeof item.exit_code === 'number' && item.exit_code !== 0 ? ` (exit ${item.exit_code})` : ''
          items.add({ kind: 'tool', text: `Ran: ${oneLine(commandOf(item.command))}${code}`, at })
          break
        }
        case 'FileChange':
          for (const f of changedPaths(item.changes)) {
            items.file(f, at)
            items.add({ kind: 'tool', text: `Edited ${f}`, at })
          }
          break
        case 'McpToolCall': items.add({ kind: 'tool', text: `Used ${[str(item.server), str(item.tool)].filter(Boolean).join('.')}`, at }); break
        case 'WebSearch': items.add({ kind: 'tool', text: `Searched the web: ${oneLine(str(item.query) ?? '')}`, at }); break
        default: break
      }
      continue
    }
    if (r.type === 'response_item' && p.type === 'function_call' && p.name === 'update_plan') {
      const todos = planOf(p.arguments)
      if (todos) { items.todos(todos, at); old.todos(todos, at) }
      continue
    }
    // Before items: what older Codex recorded.
    if (r.type === 'event_msg' && p.type === 'user_message') old.add({ kind: 'user', text: str(p.message) ?? '', at })
    else if (r.type === 'event_msg' && p.type === 'agent_message') old.add({ kind: 'agent', text: str(p.message) ?? '', at })
    else if (r.type === 'response_item' && p.type === 'function_call' && (p.name === 'shell' || p.name === 'exec_command' || p.name === 'container.exec')) {
      let a: unknown = p.arguments
      if (typeof a === 'string') { try { a = JSON.parse(a) } catch { a = null } }
      const cmd = commandOf(obj(a)?.command ?? obj(a)?.cmd)
      if (cmd) old.add({ kind: 'tool', text: `Ran: ${oneLine(cmd)}`, at })
    } else if (r.type === 'response_item' && p.type === 'custom_tool_call' && p.name === 'apply_patch') {
      for (const f of patchedPaths(str(p.input) ?? '')) {
        old.file(f, at)
        old.add({ kind: 'tool', text: `Edited ${f}`, at })
      }
    }
  }
  return hasItems ? items.c : old.c
}

/**
 * Where Codex keeps conversation `id`'s rollout in this CODEX_HOME (sessions/YYYY/MM/DD, newest first, or archived):
 * the plain .jsonl only (a compressed one can't be read here). Null when there is none.
 */
export function findCodexRollout(codexHome: string, id: string): string | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const match = (name: string): boolean => name.startsWith('rollout-') && name.endsWith(`-${id}.jsonl`)
  const list = (dir: string): string[] => {
    try { return readdirSync(dir) } catch { return [] }
  }
  const archived = join(codexHome, 'archived_sessions')
  const sessions = join(codexHome, 'sessions')
  for (const y of list(sessions).sort().reverse()) {
    for (const m of list(join(sessions, y)).sort().reverse()) {
      for (const d of list(join(sessions, y, m)).sort().reverse()) {
        const hit = list(join(sessions, y, m, d)).find(match)
        if (hit) return join(sessions, y, m, d, hit)
      }
    }
  }
  const hit = list(archived).find(match)
  return hit ? join(archived, hit) : null
}

// ---- the handoff ----------------------------------------------------------------------

export type HandoffReason = 'limit' | 'user'

export interface HandoffInput {
  from: AgentKind
  to: AgentKind
  conversation: Conversation
  /** Why: the agent stopped at its usage limit, or the user switched. */
  reason: HandoffReason
  /** The agent taking over goes back to a conversation it had in this session (only what happened since is here). */
  resumed: boolean
  title: string
  cwd: string
  branch?: string
  /** The record it was made from, for anything left out. */
  source?: string
  now: number
}

const LONG_NAME: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' }

const stamp = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** The conversation as Markdown, its start and its most recent part kept when it's long. */
function renderEntries(entries: HandoffEntry[], from: AgentKind): string {
  const parts: string[] = []
  let tools: string[] = []
  const flush = (): void => {
    if (tools.length) parts.push(tools.map((t) => `- ${t}`).join('\n'))
    tools = []
  }
  for (const e of entries) {
    if (e.kind === 'tool') {
      tools.push(e.text)
      continue
    }
    flush()
    const who = e.kind === 'user' ? 'User' : LONG_NAME[from]
    parts.push(`### ${who}${e.at !== undefined ? ` · ${stamp(e.at)}` : ''}\n\n${clip(e.text.trim(), MAX_ENTRY)}`)
  }
  flush()
  const all = parts.join('\n\n')
  if (all.length <= MAX_HEAD + MAX_TAIL) return all
  // Whole parts only: the start (the task as first asked), a gap, and as much of the end as fits.
  let head = ''
  let i = 0
  while (i < parts.length && head.length + parts[i].length + 2 <= MAX_HEAD) head += (head ? '\n\n' : '') + parts[i++]
  let tail = ''
  let j = parts.length
  while (j > i && tail.length + parts[j - 1].length + 2 <= MAX_TAIL) tail = parts[--j] + (tail ? '\n\n' + tail : '')
  const left = j - i
  return [head, `*[… ${left} earlier part${left === 1 ? '' : 's'} of the conversation left out …]*`, tail].filter(Boolean).join('\n\n')
}

/** Whether there is anything to hand over: something was asked or said. */
export const hasConversation = (c: Conversation): boolean => c.entries.some((e) => e.kind !== 'tool')

export function renderHandoff(h: HandoffInput): string {
  const from = LONG_NAME[h.from]
  const to = LONG_NAME[h.to]
  const c = h.conversation
  const why = h.reason === 'limit'
    ? `${from} stopped at its usage limit, and the user moved the work to ${to}.`
    : `The user moved the work to ${to}.`
  const lines: string[] = [
    `# Handoff from ${from} to ${to}`,
    '',
    `Session "${h.title}", in ${h.cwd}${h.branch ? ` (branch ${h.branch})` : ''}. ${why} (${stamp(h.now)})`,
    '',
    h.resumed
      ? `You worked on this session before ${from} took over. Below is what ${from} did since: the user's requests, its replies, the commands it ran and the files it changed (not their output).`
      : `Below is the conversation so far: the user's requests, ${from}'s replies, the commands it ran and the files it changed (not their output).`,
    `It's what ${from} knew. Check the worktree's current state yourself (git status, git diff) before carrying on.`
  ]
  const users = c.entries.filter((e) => e.kind === 'user')
  const replies = c.entries.filter((e) => e.kind === 'agent')
  lines.push('', '## Where it stopped', '')
  if (users.length) lines.push(`**The user's last request:**`, '', quote(clip(users[users.length - 1].text.trim(), MAX_ENTRY)), '')
  if (replies.length) lines.push(`**${from}'s last reply:**`, '', quote(clip(replies[replies.length - 1].text.trim(), MAX_ENTRY)), '')
  if (c.todos?.length) {
    lines.push(`**${from}'s to-do list:**`, '')
    for (const t of c.todos) lines.push(`- [${t.done ? 'x' : ' '}] ${oneLine(t.text, 400)}${t.active ? ' (in progress)' : ''}`)
    lines.push('')
  }
  if (c.files.length) {
    lines.push(`## Files ${from} changed`, '', ...c.files.map((f) => `- ${f}`), '')
  }
  lines.push('## The conversation', '', renderEntries(c.entries, h.from) || '*(nothing)*', '')
  if (h.source) lines.push('---', '', `${from}'s full record of it (JSON lines): ${h.source}`, '')
  return lines.join('\n')
}

const quote = (s: string): string => s.split('\n').map((l) => `> ${l}`).join('\n')

/**
 * What the agent taking over is told first (one line: a Windows command line can't carry a line break). `file` is the
 * handoff.
 */
export function handoffPrompt(o: { from: AgentKind; to: AgentKind; reason: HandoffReason; resumed: boolean; file: string }): string {
  const from = LONG_NAME[o.from]
  const why = o.reason === 'limit' ? ` (${from} stopped at its usage limit)` : ''
  const start = o.resumed
    ? `You're back on this session's work: since you last worked on it, ${from} did${why}.`
    : `You're taking over this session's work from ${from}${why}.`
  return `${start} Read the handoff first: ${o.file} - the user's requests, ${from}'s replies, the commands it ran and ` +
    `the files it changed. Then check the worktree (git status, git diff) and carry on where ${from} left off. If the ` +
    'work was finished, say so briefly and wait for the next request.'
}
