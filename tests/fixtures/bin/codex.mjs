#!/usr/bin/env node
// Stub Codex CLI for tests, in Node: the same behaviour as tests/fixtures/bin/codex (sh), for Windows, which has no sh
// (codex.cmd runs it there). Hooks run as Codex runs them: on Windows `%ComSpec% /C "<command>"` (the command line
// passed verbatim, so cmd.exe expands its variables), elsewhere in sh.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const env = process.env
const args = process.argv.slice(2)
const home = env.CODEX_HOME || join(env.HOME || env.USERPROFILE || '', '.codex')
const log = (text) => { if (env.STUB_CODEX_LOG) appendFileSync(env.STUB_CODEX_LOG, text + '\n') }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (args[0] === '--version') {
  console.log(env.STUB_CODEX_VERSION || 'codex-cli 0.177.4')
  process.exit(0)
}

// `codex login` signs in to $CODEX_HOME as $STUB_CODEX_LOGIN_EMAIL (nobody, when unset); `login status` says.
if (args[0] === 'login') {
  log(`login ${args[1] ?? ''} CODEX_HOME=${env.CODEX_HOME ?? ''}`)
  if (args[1] === 'status') {
    if (existsSync(join(home, '.stub-login'))) { console.log('Logged in using ChatGPT'); process.exit(0) }
    console.log('Not logged in')
    process.exit(1)
  }
  console.log('STUB CODEX LOGIN')
  await sleep(1000)
  if (env.STUB_CODEX_LOGIN_EMAIL) {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, '.stub-login'), env.STUB_CODEX_LOGIN_EMAIL + '\n')
  }
  process.exit(0)
}
if (args[0] === 'logout') {
  log(`logout CODEX_HOME=${env.CODEX_HOME ?? ''}`)
  rmSync(join(home, '.stub-login'), { force: true })
  process.exit(0)
}

// JSON-RPC, one message per line. Signed in when $CODEX_HOME/.stub-login holds an email.
if (args[0] === 'app-server') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const reply = (o) => process.stdout.write(JSON.stringify(o) + '\n')
  rl.on('line', (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.id === undefined) return
    const id = msg.id
    switch (msg.method) {
      case 'initialize': reply({ id, result: { userAgent: 'stub', codexHome: home } }); break
      case 'account/read': {
        const file = join(home, '.stub-login')
        reply({ id, result: { account: existsSync(file)
          ? { type: 'chatgpt', email: readFileSync(file, 'utf8').trim(), planType: env.STUB_CODEX_PLAN || 'plus' }
          : null } })
        break
      }
      case 'account/rateLimits/read': {
        const now = Math.floor(Date.now() / 1000)
        const rl = env.STUB_CODEX_RATE_LIMITS ? JSON.parse(env.STUB_CODEX_RATE_LIMITS) : {
          limitId: 'codex',
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: now + 3600 },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: now + 259200 }
        }
        reply({ id, result: { rateLimits: rl, rateLimitsByLimitId: { codex: rl } } })
        break
      }
      default: reply({ id, error: { code: -32601, message: 'not in the stub' } })
    }
  })
  rl.on('close', () => process.exit(0))
} else {
  await tui()
}

async function tui() {
  log([args.join(' '), `CODEX_HOME=${env.CODEX_HOME ?? ''}`, `GH_TOKEN=${env.GH_TOKEN ?? ''}`, `GIT_AUTHOR_EMAIL=${env.GIT_AUTHOR_EMAIL ?? ''}`].join('\n'))
  if (env.STUB_CODEX_ENV_FILE) writeFileSync(env.STUB_CODEX_ENV_FILE, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')

  const a = [...args]
  const mode = a[0] === 'resume' ? 'resume' : 'new'
  if (mode === 'resume') a.shift()
  let id = ''
  let hooks = ''
  let note = ''
  let prompt = ''
  let dd = false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    if (dd) {
      // After "--": a resume's id, then the prompt.
      if (mode === 'resume' && !id) id = x
      else if (!prompt) prompt = x
    } else if (a[i - 1] === '-c') {
      if (x.startsWith('hooks=')) hooks = x.slice('hooks='.length)
      if (x.startsWith('developer_instructions=')) note = x.slice('developer_instructions='.length)
    } else if (x === '--') dd = true
    else if (!x.startsWith('-') && mode === 'resume' && !id) id = x
  }
  if (note) log(`NOTE=${note}`)
  if (mode === 'resume' && env.STUB_CODEX_RESUME_FAIL === '1') {
    console.log(`ERROR: No saved session found with ID ${id}.`)
    process.exit(1)
  }
  // The hook command: the `command="…"` of the hooks table (Pitwall's is the same for every event), a TOML string.
  const m = /command=("(?:[^"\\]|\\.)*")/.exec(hooks)
  const cmd = m ? JSON.parse(m[1]) : ''
  const emit = (payload) => {
    if (!cmd) return
    const input = JSON.stringify(payload)
    if (process.platform === 'win32') {
      spawnSync(env.ComSpec || env.COMSPEC || 'cmd.exe', ['/C', `"${cmd}"`], { input, windowsVerbatimArguments: true, windowsHide: true })
    } else {
      spawnSync('sh', ['-c', cmd], { input })
    }
  }

  let started = false
  let rollout = ''
  // Codex reports its conversation only when it takes a prompt: a new one gets its id (and rollout) then.
  const begin = () => {
    if (started) return
    started = true
    let src = 'resume'
    const day = join(home, 'sessions', '2026', '12', '18')
    if (mode === 'new') {
      src = 'startup'
      id = randomUUID()
      mkdirSync(day, { recursive: true })
      writeFileSync(join(day, `rollout-2026-12-18T00-00-00-${id}.jsonl`), '')
    }
    rollout = findRollout(id)
    emit({ hook_event_name: 'SessionStart', session_id: id, source: src })
  }
  const record = (type, text) => {
    if (!rollout) return
    appendFileSync(rollout, JSON.stringify({
      timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } }
    }) + '\n')
  }

  console.log('STUB CODEX READY')
  const typed = (line) => {
    begin()
    emit({ hook_event_name: 'UserPromptSubmit', session_id: id, prompt: line })
    record('UserMessage', line)
    console.log(`echo: ${line}`)
    record('AgentMessage', `echo: ${line}`)
    emit({ hook_event_name: 'Stop', session_id: id, last_assistant_message: `echo: ${line}` })
  }
  if (prompt) typed(prompt)
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', (line) => {
    switch (line) {
      case 'exit':
        if (started) emit({ hook_event_name: 'SessionEnd', session_id: id, reason: 'other' })
        process.exit(0)
        break
      case 'ask':
        begin()
        emit({ hook_event_name: 'UserPromptSubmit', session_id: id, prompt: 'ask' })
        emit({ hook_event_name: 'PermissionRequest', session_id: id, tool_name: 'Bash' })
        console.log('STUB ASKS PERMISSION')
        break
      case 'deny':
        // Answering "No" to an approval: Codex interrupts the turn.
        emit({ hook_event_name: 'Interrupt', session_id: id })
        break
      default:
        typed(line)
    }
  })
  lines.on('close', () => process.exit(0))
}

function findRollout(id) {
  const sessions = join(home, 'sessions')
  const list = (d) => { try { return readdirSync(d) } catch { return [] } }
  for (const y of list(sessions)) {
    for (const m of list(join(sessions, y))) {
      for (const d of list(join(sessions, y, m))) {
        const hit = list(join(sessions, y, m, d)).find((f) => f.startsWith('rollout-') && f.endsWith(`-${id}.jsonl`))
        if (hit) return join(sessions, y, m, d, hit)
      }
    }
  }
  return ''
}
