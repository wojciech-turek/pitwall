import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * What a Codex session needs that a Claude one doesn't. Checked against Codex CLI 0.177.4 (and its source at
 * rust-v0.177.4); see docs/superpowers/specs/2026-12-18-codex-support-design.md.
 *
 * Pitwall's hooks reach Codex per run, in its "session flags" layer (`-c hooks={...}`), with their trust beside them:
 * nothing is written to the user's CODEX_HOME, and hooks the user hasn't trusted stay off.
 */

/** The hook events Pitwall listens to, with Codex's snake_case name for each (used in trust keys and hashes). */
export const CODEX_HOOK_EVENTS = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt_submit',
  PreToolUse: 'pre_tool_use',
  PermissionRequest: 'permission_request',
  PostToolUse: 'post_tool_use',
  Stop: 'stop',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Interrupt: 'interrupt',
  SessionEnd: 'session_end'
} as const

/** Seconds Codex gives the hook. SessionEnd and Interrupt allow at most 3 (Codex clamps them). */
export const codexHookTimeout = (event: keyof typeof CODEX_HOOK_EVENTS): number =>
  event === 'SessionEnd' || event === 'Interrupt' ? 3 : 10

/** Where Codex reads hooks given with -c: the synthetic file it names in their trust keys. */
const SESSION_FLAGS_SOURCE = '/<session-flags>/config.toml'

/**
 * A TOML basic string (double-quoted) meaning exactly `s`. JSON's escapes are TOML's, except that TOML also wants DEL
 * escaped and has no lone surrogates.
 */
export function tomlString(s: string): string {
  const wellFormed = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
  return JSON.stringify(wellFormed).replace(/\x7f/g, '\\u007f')
}

const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]))
  }
  return v
}

/**
 * The hash Codex trusts a hook by: SHA-256 of the sorted-key JSON of its normalized declaration (Codex's
 * `version_for_toml` of `NormalizedHookIdentity`; the handler as Codex normalizes it, with no matcher).
 */
export function codexHookHash(event: keyof typeof CODEX_HOOK_EVENTS, command: string): string {
  const identity = {
    event_name: CODEX_HOOK_EVENTS[event],
    hooks: [{ type: 'command', command, timeout: codexHookTimeout(event), async: false }]
  }
  return 'sha256:' + createHash('sha256').update(JSON.stringify(sortKeys(identity))).digest('hex')
}

/**
 * The value of `-c hooks=…`: `command` (a shell command line, run with the user's login shell) for every event Pitwall
 * listens to, and each one's trust. One TOML inline table on one line.
 */
export function codexHooksToml(command: string): string {
  const events = Object.keys(CODEX_HOOK_EVENTS) as Array<keyof typeof CODEX_HOOK_EVENTS>
  const handlers = events.map((e) =>
    `${e}=[{hooks=[{type="command",command=${tomlString(command)},timeout=${codexHookTimeout(e)}}]}]`)
  const trust = events.map((e) =>
    `${tomlString(`${SESSION_FLAGS_SOURCE}:${CODEX_HOOK_EVENTS[e]}:0:0`)}={trusted_hash=${tomlString(codexHookHash(e, command))}}`)
  return `{${handlers.join(',')},state={${trust.join(',')}}}`
}

/** The default Codex account's folder: the app's own CODEX_HOME, else ~/.codex. (Not normalized: see accounts.ts.) */
export function rawDefaultCodexHome(env: Record<string, string>, home: string): string {
  return env.CODEX_HOME || join(home, '.codex')
}

/** Whether a top-level `developer_instructions` is set in this config.toml text (a table header ends the top level). */
export function setsDeveloperInstructions(configToml: string): boolean {
  for (const line of configToml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return false
    if (/^\s*(developer_instructions|"developer_instructions")\s*=/.test(line)) return true
  }
  return false
}

const ROLLOUT = (id: string) => (name: string): boolean => name.startsWith('rollout-') && name.includes(`-${id}.jsonl`)

/**
 * Whether Codex has the rollout of conversation `id` in this CODEX_HOME: `sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`
 * (maybe compressed), or in `archived_sessions`. Read-only, synchronous (the host's launcher asks right before a start).
 */
export function codexHasRollout(codexHome: string, id: string): boolean {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false
  const match = ROLLOUT(id)
  const list = (dir: string): string[] => {
    try { return readdirSync(dir) } catch { return [] }
  }
  const archived = join(codexHome, 'archived_sessions')
  if (list(archived).some(match)) return true
  const sessions = join(codexHome, 'sessions')
  // Newest first: a conversation being resumed is most often a recent one.
  for (const y of list(sessions).sort().reverse()) {
    for (const m of list(join(sessions, y)).sort().reverse()) {
      for (const d of list(join(sessions, y, m)).sort().reverse()) {
        if (list(join(sessions, y, m, d)).some(match)) return true
      }
    }
  }
  return existsSync(join(sessions, `${id}.jsonl`))
}
