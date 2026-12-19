import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  findClaudeTranscript, findCodexRollout, handoffPrompt, hasConversation, readClaudeTranscript, readCodexRollout, renderHandoff
} from '../../src/main/handoff'

let tmp: string
beforeEach(async () => { tmp = await mkdtemp(join(tmpdir(), 'pitwall-handoff-')) })
afterEach(async () => { await rm(tmp, { recursive: true, force: true }) })

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110'
const CODEX_ID = '019b2f6e-1111-7222-8333-944455566677'
const at = (min: number) => new Date(Date.UTC(2026, 11, 19, 10, min)).toISOString()
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n'

/** A Claude Code transcript, as it writes one (the parts Pitwall reads). */
function claudeLines(): unknown[] {
  return [
    { type: 'summary', summary: 'x' },
    { type: 'user', timestamp: at(0), message: { role: 'user', content: 'Add a --dry-run flag to the deploy script' } },
    { type: 'user', timestamp: at(0), isMeta: true, message: { role: 'user', content: 'Caveat: meta' } },
    { type: 'user', timestamp: at(0), message: { role: 'user', content: '<command-name>/model</command-name>' } },
    { type: 'assistant', timestamp: at(1), message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'secret thoughts' },
      { type: 'text', text: "I'll look at the script first." },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/deploy.sh' } },
      { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls scripts\n  && cat scripts/deploy.sh' } }
    ] } },
    { type: 'user', timestamp: at(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'deploy.sh\nHUGE OUTPUT' }] } },
    { type: 'assistant', timestamp: at(2), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: '/repo/scripts/deploy.sh', old_string: 'a', new_string: 'b' } },
      { type: 'tool_use', id: 't4', name: 'TodoWrite', input: { todos: [
        { content: 'Parse --dry-run', status: 'completed' }, { content: 'Skip the upload', status: 'in_progress' }, { content: 'Tests', status: 'pending' }
      ] } }
    ] } },
    { type: 'assistant', timestamp: at(3), isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'a subagent talking' }] } },
    { type: 'user', timestamp: at(4), message: { role: 'user', content: [{ type: 'text', text: 'Also print what would be uploaded' }] } },
    { type: 'assistant', timestamp: at(5), message: { role: 'assistant', content: [{ type: 'text', text: 'Working on the upload list.' }] } }
  ]
}

async function claudeTranscript(): Promise<string> {
  const dir = join(tmp, 'claude', 'projects', '-repo')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${ID}.jsonl`)
  await writeFile(file, jsonl(claudeLines()) + '{not json\n')
  return file
}

const item = (min: number, i: Record<string, unknown>) => ({ timestamp: at(min), type: 'event_msg', payload: { type: 'item_completed', item: i } })

/** A Codex rollout as 0.170+ writes it: finished items, beside the raw response items (read only for the plan). */
async function codexRollout(home: string, lines?: unknown[]): Promise<string> {
  const dir = join(home, 'sessions', '2026', '12', '19')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `rollout-2026-12-19T10-00-00-${CODEX_ID}.jsonl`)
  await writeFile(file, jsonl(lines ?? [
    { timestamp: at(0), type: 'session_meta', payload: { id: CODEX_ID, cwd: '/repo' } },
    { timestamp: at(0), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] } },
    item(0, { type: 'UserMessage', content: [{ type: 'text', text: 'Make the tests pass' }] }),
    item(1, { type: 'Reasoning', summary: [] }),
    item(1, { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'text', text: 'Running the tests.' }] }),
    item(2, { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'pnpm test'], exit_code: 1, aggregated_output: 'LOTS' }),
    item(3, { type: 'FileChange', changes: ['/repo/src/a.ts', '/repo/src/b.ts'] }),
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'Fix a.ts', status: 'completed' }, { step: 'Fix b.ts', status: 'in_progress' }] }) } },
    item(4, { type: 'McpToolCall', server: 'github', tool: 'get_pr' }),
    item(5, { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'text', text: 'Both fixed; one test still fails.' }] })
  ]))
  return file
}

describe("Claude Code's transcript", () => {
  test("the user's requests, the replies, commands and edits; never thinking, tool output, meta lines, slash commands or subagents", async () => {
    const c = await readClaudeTranscript(await claudeTranscript())
    expect(c.entries.map((e) => [e.kind, e.text])).toEqual([
      ['user', 'Add a --dry-run flag to the deploy script'],
      ['agent', "I'll look at the script first."],
      ['tool', 'Ran: ls scripts && cat scripts/deploy.sh'],
      ['tool', 'Edited /repo/scripts/deploy.sh'],
      ['user', 'Also print what would be uploaded'],
      ['agent', 'Working on the upload list.']
    ])
    expect(c.files).toEqual(['/repo/scripts/deploy.sh'])
    expect(c.todos).toEqual([
      { text: 'Parse --dry-run', done: true, active: false },
      { text: 'Skip the upload', done: false, active: true },
      { text: 'Tests', done: false, active: false }
    ])
  })

  test('since a time: only what came after (what the other agent did since the last switch)', async () => {
    const c = await readClaudeTranscript(await claudeTranscript(), Date.parse(at(4)))
    expect(c.entries.map((e) => e.text)).toEqual(['Also print what would be uploaded', 'Working on the upload list.'])
    expect(c.files).toEqual([])
    expect(c.todos).toBeUndefined()
  })

  test('found by id under any project folder of the config folder; an id that isn\'t one finds nothing', async () => {
    const file = await claudeTranscript()
    expect(findClaudeTranscript(join(tmp, 'claude'), ID)).toBe(file)
    expect(findClaudeTranscript(join(tmp, 'claude'), '../../etc/passwd')).toBeNull()
    expect(findClaudeTranscript(join(tmp, 'nowhere'), ID)).toBeNull()
  })
})

describe("Codex's rollout", () => {
  test('its finished items: requests, replies, commands (with a failure), file changes, tools, and its plan', async () => {
    const c = await readCodexRollout(await codexRollout(join(tmp, 'codex')))
    expect(c.entries.map((e) => [e.kind, e.text])).toEqual([
      ['user', 'Make the tests pass'],
      ['agent', 'Running the tests.'],
      ['tool', 'Ran: pnpm test (exit 1)'],
      ['tool', 'Edited /repo/src/a.ts'],
      ['tool', 'Edited /repo/src/b.ts'],
      ['tool', 'Used github.get_pr'],
      ['agent', 'Both fixed; one test still fails.']
    ])
    expect(c.files).toEqual(['/repo/src/a.ts', '/repo/src/b.ts'])
    expect(c.todos).toEqual([{ text: 'Fix a.ts', done: true, active: false }, { text: 'Fix b.ts', done: false, active: true }])
  })

  test('an older Codex (no items): its message events and tool calls', async () => {
    const file = await codexRollout(join(tmp, 'codex'), [
      { timestamp: at(0), type: 'event_msg', payload: { type: 'user_message', message: 'Rename foo' } },
      { timestamp: at(1), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'rg foo'] }) } },
      { timestamp: at(2), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/x.ts\n@@\n-foo\n+bar\n*** End Patch' } },
      { timestamp: at(3), type: 'event_msg', payload: { type: 'agent_message', message: 'Renamed.' } }
    ])
    const c = await readCodexRollout(file)
    expect(c.entries.map((e) => e.text)).toEqual(['Rename foo', 'Ran: rg foo', 'Edited src/x.ts', 'Renamed.'])
    expect(c.files).toEqual(['src/x.ts'])
  })

  test('found by id in sessions/YYYY/MM/DD (newest first) or archived_sessions', async () => {
    const home = join(tmp, 'codex')
    const file = await codexRollout(home)
    expect(findCodexRollout(home, CODEX_ID)).toBe(file)
    await rm(file)
    await mkdir(join(home, 'archived_sessions'), { recursive: true })
    const archived = join(home, 'archived_sessions', `rollout-x-${CODEX_ID}.jsonl`)
    await writeFile(archived, '')
    expect(findCodexRollout(home, CODEX_ID)).toBe(archived)
    expect(findCodexRollout(home, 'nope')).toBeNull()
  })
})

describe('the handoff', () => {
  const base = { title: 'Dry run', cwd: '/w/dry-run', branch: 'pitwall/dry-run', now: Date.parse(at(6)) }

  test('Claude → Codex at the limit: why, where it stopped (last request, last reply, to-do list), files, the conversation', async () => {
    const file = await claudeTranscript()
    const md = renderHandoff({ ...base, from: 'claude', to: 'codex', reason: 'limit', resumed: false, conversation: await readClaudeTranscript(file), source: file })
    expect(md).toContain('# Handoff from Claude Code to Codex')
    expect(md).toContain('Session "Dry run", in /w/dry-run (branch pitwall/dry-run). Claude Code stopped at its usage limit, and the user moved the work to Codex.')
    expect(md).toContain("**The user's last request:**\n\n> Also print what would be uploaded")
    expect(md).toContain("**Claude Code's last reply:**\n\n> Working on the upload list.")
    expect(md).toContain('- [x] Parse --dry-run\n- [ ] Skip the upload (in progress)\n- [ ] Tests')
    expect(md).toContain('## Files Claude Code changed\n\n- /repo/scripts/deploy.sh')
    expect(md).toContain('### User · ')
    expect(md).toContain('- Ran: ls scripts && cat scripts/deploy.sh\n- Edited /repo/scripts/deploy.sh')
    expect(md).toContain(`Claude Code's full record of it (JSON lines): ${file}`)
    expect(md).not.toContain('HUGE OUTPUT')
    expect(md).not.toContain('secret thoughts')
  })

  test('back to an agent that worked here before: only what the other did since, said so', async () => {
    const md = renderHandoff({
      ...base, from: 'codex', to: 'claude', reason: 'user', resumed: true,
      conversation: await readCodexRollout(await codexRollout(join(tmp, 'codex')))
    })
    expect(md).toContain('The user moved the work to Claude Code.')
    expect(md).toContain('You worked on this session before Codex took over. Below is what Codex did since')
    expect(md).toContain('### Codex · ')
  })

  test('a long conversation keeps its start (the task) and its most recent part, and says what was left out', () => {
    const entries = Array.from({ length: 400 }, (_, i) => ({ kind: i % 2 ? 'agent' as const : 'user' as const, text: `message ${i} ` + 'x'.repeat(500) }))
    const md = renderHandoff({ ...base, from: 'claude', to: 'codex', reason: 'user', resumed: false, conversation: { entries, files: [] } })
    expect(md.length).toBeLessThan(90_000)
    expect(md).toContain('message 0 ')
    expect(md).toContain('message 399 ')
    expect(md).toMatch(/\*\[… \d+ earlier parts of the conversation left out …\]\*/)
    expect(md).not.toContain('message 200 ')
  })

  test('a huge message keeps its start and its end', () => {
    const text = 'START ' + 'y'.repeat(20_000) + ' END'
    const md = renderHandoff({ ...base, from: 'claude', to: 'codex', reason: 'user', resumed: false, conversation: { entries: [{ kind: 'user', text }], files: [] } })
    expect(md).toContain('START ')
    expect(md).toContain(' END')
    expect(md).toContain('[…]')
    expect(md.length).toBeLessThan(15_000)
  })

  test('nothing said yet: nothing to hand over', () => {
    expect(hasConversation({ entries: [], files: [] })).toBe(false)
    expect(hasConversation({ entries: [{ kind: 'tool', text: 'Ran: ls' }], files: [] })).toBe(false)
    expect(hasConversation({ entries: [{ kind: 'user', text: 'hi' }], files: [] })).toBe(true)
  })

  test('the first prompt: one line, naming the file, why, and what to do', () => {
    const p = handoffPrompt({ from: 'claude', to: 'codex', reason: 'limit', resumed: false, file: '/s/handoff/handoff.md' })
    expect(p).not.toContain('\n')
    expect(p).toContain("You're taking over this session's work from Claude Code (Claude Code stopped at its usage limit).")
    expect(p).toContain('Read the handoff first: /s/handoff/handoff.md')
    expect(p).toContain('git status, git diff')
    const back = handoffPrompt({ from: 'codex', to: 'claude', reason: 'user', resumed: true, file: '/s/h.md' })
    expect(back).toContain("You're back on this session's work: since you last worked on it, Codex did.")
  })
})
