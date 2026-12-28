import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MESSAGE_CAP } from '@shared/remote/protocol'
import { lineMessages, readLines, readNew, toolLine } from '../../src/main/remote/transcript'

const user = (text: unknown, extra: object = {}): string => JSON.stringify({ type: 'user', timestamp: '2026-12-28T10:00:00.000Z', message: { role: 'user', content: text }, ...extra })
const assistant = (content: unknown[], extra: object = {}): string => JSON.stringify({ type: 'assistant', timestamp: '2026-12-28T10:00:05.000Z', message: { role: 'assistant', content }, ...extra })

describe('transcript lines', () => {
  it('keeps what the user typed and what Claude said', () => {
    expect(lineMessages(user('fix the login'))).toEqual([{ role: 'user', at: Date.parse('2026-12-28T10:00:00.000Z'), text: 'fix the login' }])
    expect(lineMessages(assistant([{ type: 'text', text: 'Done.' }]))).toMatchObject([{ role: 'assistant', text: 'Done.' }])
    expect(lineMessages(user([{ type: 'text', text: 'two' }, { type: 'text', text: 'parts' }])).map((m) => m.text)).toEqual(['two', 'parts'])
  })

  it('gives one line per tool use and never the output', () => {
    const line = assistant([{ type: 'text', text: 'Running the tests.' }, { type: 'tool_use', name: 'Bash', input: { command: 'pnpm test\nsecond line', description: '' } }])
    expect(lineMessages(line).map((m) => [m.role, m.text])).toEqual([['assistant', 'Running the tests.'], ['tool', 'Ran pnpm test']])
    expect(lineMessages(user([{ type: 'tool_result', tool_use_id: 'x', content: 'SECRET FILE CONTENT' }]))).toEqual([])
  })

  it("leaves out Claude Code's own notices, subagents and summaries", () => {
    expect(lineMessages(user('<command-name>/model</command-name>'))).toEqual([])
    expect(lineMessages(user('<system-reminder>x</system-reminder>'))).toEqual([])
    expect(lineMessages(user('hello', { isMeta: true }))).toEqual([])
    expect(lineMessages(assistant([{ type: 'text', text: 'inner' }], { isSidechain: true }))).toEqual([])
    expect(lineMessages(user('summary', { isCompactSummary: true }))).toEqual([])
    expect(lineMessages('{"type":"summary","x":"user"}')).toEqual([])
    expect(lineMessages('not json "user"')).toEqual([])
  })

  it('cuts a very long message at the cap, on a character boundary', () => {
    const [m] = lineMessages(assistant([{ type: 'text', text: 'é'.repeat(MESSAGE_CAP) }]))
    expect(m.cut).toBe(true)
    expect(Buffer.byteLength(m.text)).toBeLessThanOrEqual(MESSAGE_CAP)
    expect(m.text.endsWith('é')).toBe(true)
  })

  it('names tools in plain words', () => {
    expect(toolLine('Edit', { file_path: '/a/b/login.ts' })).toBe('Edited login.ts')
    expect(toolLine('Read', { file_path: '/a/b/x.md' })).toBe('Read x.md')
    expect(toolLine('Bash', { command: 'ls', description: 'List files' })).toBe('Ran List files')
    expect(toolLine('WebFetch', { url: 'https://example.com/a/b?c' })).toBe('Fetched example.com')
    expect(toolLine('mcp__github__create_issue', {})).toBe('Used create_issue (github)')
    expect(toolLine('Agent', { description: 'Find the bug' })).toBe('Started a helper: Find the bug')
    expect(toolLine('Grep', { pattern: 'x'.repeat(500) }).length).toBeLessThanOrEqual(140)
    expect(toolLine('Unknown', null)).toBe('Used Unknown')
  })
})

describe('reading a transcript as it grows', () => {
  let dir: string
  let file: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pitwall-transcript-')); file = join(dir, 't.jsonl') })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('reads only whole lines and continues where it stopped', async () => {
    const third = user('three')
    await writeFile(file, `${user('one')}\n${assistant([{ type: 'text', text: 'two' }])}\n${third.slice(0, 20)}`)
    const first = await readNew(file, undefined)
    expect(first.messages.map((m) => m.text)).toEqual(['one', 'two'])
    expect(first.restarted).toBe(false)
    expect((await readNew(file, first.mark)).messages).toEqual([]) // the third line is still being written
    await appendFile(file, `${third.slice(20)}\n`)
    const second = await readNew(file, first.mark)
    expect(second.messages.map((m) => m.text)).toEqual(['three'])
    expect((await readNew(file, second.mark)).messages).toEqual([])
  })

  it('starts again when the file was rewritten shorter or is another file', async () => {
    await writeFile(file, `${user('one')}\n${user('two')}\n`)
    const { mark } = await readNew(file, undefined)
    await writeFile(file, `${user('new')}\n`)
    const again = await readNew(file, mark)
    expect(again.restarted).toBe(true)
    expect(again.messages.map((m) => m.text)).toEqual(['new'])
    const other = join(dir, 'other.jsonl')
    await writeFile(other, `${user('elsewhere')}\n`)
    expect((await readNew(other, mark)).restarted).toBe(true)
  })

  it('skips a huge line and still reads the lines around it, across read chunks', async () => {
    const big = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(5 * 1024 * 1024) }] } })
    const filler = user('y'.repeat(700_000))
    await writeFile(file, `${user('before')}\n${big}\n${filler}\n${filler}\n${user('after')}\n`)
    const lines: number[] = []
    const end = await readLines(file, 0, (l) => lines.push(l.length))
    expect(lines.length).toBe(4) // the 5 MB line is never handed over
    const { messages, mark } = await readNew(file, undefined)
    expect(messages.map((m) => m.text.slice(0, 6))).toEqual(['before', 'yyyyyy', 'yyyyyy', 'after'])
    expect(mark.offset).toBe(end)
  })
})

describe('a Codex rollout', () => {
  const row = (type: string, payload: unknown): string => `${JSON.stringify({ timestamp: '2026-12-28T10:00:00.000Z', type, payload })}\n`
  const done = (item: unknown): string => row('event_msg', { type: 'item_completed', item })

  it('is read from its finished items, leaving out the older records of the same things', async () => {
    const { mkdtemp, writeFile, appendFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { readNew } = await import('../../src/main/remote/transcript')
    const file = join(await mkdtemp(join(tmpdir(), 'pitwall-codex-')), 'rollout.jsonl')
    await writeFile(file,
      row('session_meta', { id: 'x' })
      + row('event_msg', { type: 'user_message', message: 'fix the build' })
      + done({ type: 'UserMessage', content: [{ type: 'text', text: 'fix the build' }] })
      + done({ type: 'CommandExecution', command: ['zsh', '-lc', 'pnpm build\necho done'], exit_code: 0 })
      + done({ type: 'FileChange', changes: { '/work/src/app.ts': {} } })
      + row('event_msg', { type: 'agent_message', message: 'The build passes.' })
      + done({ type: 'AgentMessage', content: [{ type: 'text', text: 'The build passes.' }] }))
    const first = await readNew(file, undefined, 'codex')
    expect(first.messages.map((m) => [m.role, m.text])).toEqual([['user', 'fix the build'], ['tool', 'Ran pnpm build'], ['tool', 'Edited app.ts'], ['assistant', 'The build passes.']])
    expect(first.mark.items).toBe(true)
    // Later reads of the same file keep taking the items, also when a read holds only an older record.
    await appendFile(file, row('event_msg', { type: 'user_message', message: 'thanks' }))
    const second = await readNew(file, first.mark, 'codex')
    expect(second.messages).toEqual([])
    await appendFile(file, done({ type: 'UserMessage', content: 'thanks' }))
    expect((await readNew(file, second.mark, 'codex')).messages.map((m) => m.text)).toEqual(['thanks'])
  })

  it('from an older Codex is read from its messages and tool calls', async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { readNew } = await import('../../src/main/remote/transcript')
    const file = join(await mkdtemp(join(tmpdir(), 'pitwall-codex-')), 'rollout.jsonl')
    await writeFile(file,
      row('event_msg', { type: 'user_message', message: 'fix the build' })
      + row('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'make'] }) })
      + row('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n' })
      + row('event_msg', { type: 'agent_message', message: 'Fixed.' }))
    expect((await readNew(file, undefined, 'codex')).messages.map((m) => [m.role, m.text])).toEqual([['user', 'fix the build'], ['tool', 'Ran make'], ['tool', 'Edited a.ts'], ['assistant', 'Fixed.']])
  })
})
