import { open, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { MESSAGE_CAP, type RemoteMessage, type RemoteQuestion } from '@shared/remote/protocol'
import { claudeProjectDirName } from '../conversations'

/**
 * Reads a Claude transcript (`<config dir>/projects/<folder>/<conversation id>.jsonl`) as the chat Pitwall Remote
 * shows: what the user typed, what Claude replied, and one line per tool use. Tool output, file contents, subagents'
 * own conversations and Claude Code's wrapped notices are left out. Never writes there.
 */

const CHUNK = 1 << 20
/** A longer line is tool output or a pasted blob; it is skipped without being parsed. */
const MAX_LINE = 4 * 1024 * 1024
const ONE_LINE = 140

// Claude Code wraps slash commands, their output and background notices like this; they aren't the user's words.
const WRAPPED = /^\s*<(command-[a-z]+|local-command-[a-z]+|bash-std(out|err)|bash-input|task-notification|system-reminder|user-memory-input)>/

const oneLine = (s: string, max = ONE_LINE): string => {
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** One line for a tool use: what was done, never what came back. */
export function toolLine(name: string, input: unknown): string {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const file = (v: unknown): string => (str(v) ? basename(str(v)) : 'a file')
  switch (name) {
    case 'Bash': return oneLine(`Ran ${str(i.description) || str(i.command).split('\n')[0] || 'a command'}`)
    case 'Read': return `Read ${file(i.file_path)}`
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `Edited ${file(i.file_path ?? i.notebook_path)}`
    case 'Write': return `Wrote ${file(i.file_path)}`
    case 'Grep': return oneLine(`Searched for ${str(i.pattern)}`)
    case 'Glob': return oneLine(`Looked for files ${str(i.pattern)}`)
    case 'Task': case 'Agent': return oneLine(`Started a helper: ${str(i.description) || 'a task'}`)
    case 'WebFetch': {
      try { return `Fetched ${new URL(str(i.url)).hostname}` } catch { return 'Fetched a web page' }
    }
    case 'WebSearch': return oneLine(`Searched the web: ${str(i.query)}`)
    case 'TodoWrite': return 'Updated the to-do list'
    case 'ExitPlanMode': return 'Proposed a plan'
    case 'AskUserQuestion': {
      const q = Array.isArray(i.questions) ? str((i.questions[0] as { question?: unknown } | undefined)?.question) : ''
      return oneLine(`Asked: ${q || 'a question'}`)
    }
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  return mcp ? oneLine(`Used ${mcp[2]} (${mcp[1]})`) : oneLine(`Used ${name}`)
}

/** An AskUserQuestion's questions and choices, for the website to show as buttons; undefined when it has none it can show. */
export function questionOf(id: unknown, input: unknown): RemoteQuestion | undefined {
  const list = input && typeof input === 'object' ? (input as { questions?: unknown }).questions : undefined
  if (typeof id !== 'string' || !Array.isArray(list) || !list.length || list.length > 6) return undefined
  const questions: RemoteQuestion['questions'] = []
  for (const raw of list) {
    const q = (raw ?? {}) as { question?: unknown; header?: unknown; multiSelect?: unknown; options?: unknown }
    const options = (Array.isArray(q.options) ? q.options : []).map((o) => {
      const v = (o ?? {}) as { label?: unknown; description?: unknown }
      return { label: str(v.label).slice(0, 200), ...(str(v.description) ? { description: str(v.description).slice(0, 500) } : {}) }
    })
    if (!str(q.question) || !options.length || options.length > 8 || options.some((o) => !o.label)) return undefined
    questions.push({ question: str(q.question).slice(0, 1000), ...(str(q.header) ? { header: str(q.header).slice(0, 60) } : {}), ...(q.multiSelect === true ? { multi: true } : {}), options })
  }
  return { id, questions }
}

/** Text cut to MESSAGE_CAP bytes, at a character boundary. */
function capped(text: string): { text: string; cut?: true } {
  if (text.length * 3 <= MESSAGE_CAP || Buffer.byteLength(text) <= MESSAGE_CAP) return { text }
  let cut = Buffer.from(text).subarray(0, MESSAGE_CAP).toString('utf8')
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1)
  return { text: cut, cut: true }
}

/** The chat messages in one transcript line; most lines (tool results, metadata) have none. */
export function lineMessages(line: string): RemoteMessage[] {
  if (!line.includes('"user"') && !line.includes('"assistant"')) return []
  let o: unknown
  try { o = JSON.parse(line) } catch { return [] }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return []
  const r = o as { type?: unknown; message?: { content?: unknown }; isMeta?: unknown; isSidechain?: unknown; isCompactSummary?: unknown; timestamp?: unknown }
  if (r.isMeta === true || r.isSidechain === true || r.isCompactSummary === true) return []
  if (r.type !== 'user' && r.type !== 'assistant') return []
  const at = Date.parse(str(r.timestamp)) || 0
  const content = r.message && typeof r.message === 'object' ? r.message.content : undefined
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  const out: RemoteMessage[] = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    const block = b as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; id?: unknown }
    if (block.type === 'tool_result') return [] // a tool's output, filed under "user"
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      if (r.type === 'user' && WRAPPED.test(block.text)) continue
      out.push({ role: r.type, at, ...capped(block.text) })
    } else if (block.type === 'tool_use' && r.type === 'assistant' && typeof block.name === 'string') {
      const question = block.name === 'AskUserQuestion' ? questionOf(block.id, block.input) : undefined
      out.push({ role: 'tool', at, text: toolLine(block.name, block.input), ...(question ? { question } : {}) })
    }
  }
  return out
}

/**
 * Reads the whole lines of `file` from byte `from`, handing each to `onLine`. Returns where the last whole line ends:
 * a line still being written is left for the next read.
 */
export async function readLines(file: string, from: number, onLine: (line: string) => void): Promise<number> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(CHUNK)
    let pos = from
    let done = from
    let parts: Buffer[] = []
    let size = 0
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos)
      if (!bytesRead) break
      let start = 0
      for (;;) {
        const nl = buf.indexOf(10, start)
        if (nl < 0 || nl >= bytesRead) break
        if (size >= 0) {
          parts.push(Buffer.from(buf.subarray(start, nl)))
          if (size + nl - start <= MAX_LINE) onLine(Buffer.concat(parts).toString('utf8'))
        }
        parts = []
        size = 0
        start = nl + 1
        done = pos + start
      }
      if (size >= 0) {
        size += bytesRead - start
        if (size > MAX_LINE) { parts = []; size = -1 } // too long: skip to its end without keeping it
        else parts.push(Buffer.from(buf.subarray(start, bytesRead)))
      }
      pos += bytesRead
    }
    return done
  } finally {
    await fh.close()
  }
}

/** Where a session's transcript is: in the project folder named after its working folder, or wherever its id is found. */
export async function findTranscript(configDir: string, cwd: string, claudeId: string): Promise<string | null> {
  const root = join(configDir, 'projects')
  const name = `${claudeId}.jsonl`
  const direct = join(root, claudeProjectDirName(cwd), name)
  if (await stat(direct).then((s) => s.isFile(), () => false)) return direct
  for (const dir of await readdir(root).catch(() => [] as string[])) {
    const p = join(root, dir, name)
    if (await stat(p).then((s) => s.isFile(), () => false)) return p
  }
  return null
}

// ---- Codex ----

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)
const codexText = (content: unknown): string =>
  Array.isArray(content) ? content.map((x) => str(rec(x)?.text)).filter(Boolean).join('\n') : str(content)

/** The shell command Codex ran: its argv's script (`zsh -lc "<script>"`), else the argv joined. */
function codexCommand(v: unknown): string {
  if (typeof v === 'string') return v
  if (!Array.isArray(v)) return ''
  const argv = v.map((x) => String(x))
  const c = argv.findIndex((x) => x === '-lc' || x === '-c' || x === '/c' || x === '-Command')
  return c >= 0 && c + 1 < argv.length ? argv[c + 1] : argv.join(' ')
}

/**
 * The chat messages in one line of a Codex rollout (`sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`). Codex 0.170 and
 * later record each finished item (`items`); older ones their messages and tool calls (`old`). A rollout with items
 * has the old records too, so a reader takes one kind or the other (as handoff.ts does).
 */
export function codexLineMessages(line: string): { items: RemoteMessage[]; old: RemoteMessage[]; isItem?: boolean } {
  const none = { items: [], old: [] }
  if (!line.includes('"event_msg"') && !line.includes('"response_item"')) return none
  let r: Record<string, unknown> | null
  try { r = rec(JSON.parse(line)) } catch { return none }
  const p = rec(r?.payload)
  if (!r || !p) return none
  const at = Date.parse(str(r.timestamp)) || 0
  const say = (role: RemoteMessage['role'], text: string): RemoteMessage[] => (text.trim() ? [{ role, at, ...(role === 'tool' ? { text: oneLine(text) } : capped(text)) }] : [])
  if (r.type === 'event_msg' && p.type === 'item_completed') {
    const item = rec(p.item)
    switch (item?.type) {
      case 'UserMessage': return { items: say('user', codexText(item.content)), old: [], isItem: true }
      case 'AgentMessage': return { items: say('assistant', codexText(item.content)), old: [], isItem: true }
      case 'CommandExecution': return { items: say('tool', `Ran ${codexCommand(item.command).split('\n')[0]}`), old: [] }
      case 'FileChange': {
        const paths = Array.isArray(item.changes) ? item.changes.map((x) => (typeof x === 'string' ? x : str(rec(x)?.path))) : Object.keys(rec(item.changes) ?? {})
        return { items: paths.filter(Boolean).flatMap((f) => say('tool', `Edited ${basename(f)}`)), old: [] }
      }
      case 'McpToolCall': return { items: say('tool', `Used ${str(item.tool) || 'a tool'}${str(item.server) ? ` (${str(item.server)})` : ''}`), old: [] }
      case 'WebSearch': return { items: say('tool', `Searched the web: ${str(item.query)}`), old: [] }
      default: return { ...none, isItem: true }
    }
  }
  if (r.type === 'event_msg' && p.type === 'user_message') return { items: [], old: say('user', str(p.message)) }
  if (r.type === 'event_msg' && p.type === 'agent_message') return { items: [], old: say('assistant', str(p.message)) }
  if (r.type === 'response_item' && p.type === 'function_call' && (p.name === 'shell' || p.name === 'exec_command' || p.name === 'container.exec')) {
    let a: unknown = p.arguments
    if (typeof a === 'string') { try { a = JSON.parse(a) } catch { a = null } }
    const cmd = codexCommand(rec(a)?.command ?? rec(a)?.cmd)
    return { items: [], old: cmd ? say('tool', `Ran ${cmd.split('\n')[0]}`) : [] }
  }
  if (r.type === 'response_item' && p.type === 'custom_tool_call' && p.name === 'apply_patch') {
    const files = [...str(p.input).matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim())
    return { items: [], old: files.flatMap((f) => say('tool', `Edited ${basename(f)}`)) }
  }
  return none
}

/**
 * Where reading a transcript stopped. `items`: a Codex rollout that records finished items (see codexLineMessages).
 */
export interface ReadMark { file: string; offset: number; items?: boolean }

/**
 * The messages added to a transcript since `mark` (all of it without one), and the new mark. A file that got shorter
 * was rewritten: it is read again from the start, and `restarted` says so.
 */
export async function readNew(file: string, mark: ReadMark | undefined, agent: 'claude' | 'codex' = 'claude'): Promise<{ messages: RemoteMessage[]; mark: ReadMark; restarted: boolean }> {
  const size = (await stat(file)).size
  const same = mark?.file === file && mark.offset <= size
  const from = same ? mark.offset : 0
  const messages: RemoteMessage[] = []
  if (agent === 'claude') {
    const offset = size > from ? await readLines(file, from, (line) => { messages.push(...lineMessages(line)) }) : from
    return { messages, mark: { file, offset }, restarted: !!mark && !same }
  }
  const old: RemoteMessage[] = []
  let items = same && mark.items === true
  const offset = size > from ? await readLines(file, from, (line) => {
    const got = codexLineMessages(line)
    if (got.isItem || got.items.length) items = true
    messages.push(...got.items)
    old.push(...got.old)
  }) : from
  return { messages: items ? messages : old, mark: { file, offset, ...(items ? { items: true } : {}) }, restarted: !!mark && !same }
}
