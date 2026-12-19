import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { envValue, mergeEnv } from '../host/win-command'
import { execPlan } from './exec'
import type { ClaudeUsage, UsageWindow } from '@shared/types'

/**
 * Who is signed in to a Codex account (a CODEX_HOME), and its usage, asked of Codex itself: `codex app-server` speaks
 * JSON-RPC on stdin/stdout, and answers `account/read` (email, plan, workspace) and `account/rateLimits/read` (the
 * 5-hour and weekly windows). Pitwall never reads Codex's login file. Codex makes the usage request to OpenAI with the
 * account's own login, as its /status does.
 */
export interface CodexAccountInfo {
  signedIn: boolean
  email?: string
  /** Codex's plan type ("plus", "team"…). */
  plan?: string
  /** The ChatGPT workspace, for a plan that belongs to one. */
  workspace?: string
  usage?: ClaudeUsage
}

export type SpawnAppServer = (bin: string, args: string[], o: { env: Record<string, string>; cwd: string }) => ChildProcessWithoutNullStreams

/**
 * Codex found as cmd.exe would (on Windows, an npm `codex.cmd` runs through cmd.exe), with no console window. On
 * Windows the child is cmd.exe (or Node, for npm's shim) in front of Codex: ending it ends the whole tree.
 */
const defaultSpawn: SpawnAppServer = (bin, args, o) => {
  const plan = execPlan(bin, args, o.env, process.platform)
  const child = nodeSpawn(plan.file, plan.args, {
    env: o.env, cwd: o.cwd, stdio: 'pipe', windowsHide: true, windowsVerbatimArguments: plan.verbatim
  })
  if (process.platform === 'win32') {
    const kill = child.kill.bind(child)
    child.kill = (signal?: NodeJS.Signals | number): boolean => {
      if (child.pid !== undefined && child.exitCode === null) {
        const root = envValue(o.env, 'SystemRoot') || 'C:\\Windows'
        try {
          nodeSpawn(join(root, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true })
            .on('error', () => undefined)
        } catch { /* gone, or no taskkill: the plain kill below */ }
      }
      return kill(signal)
    }
  }
  return child
}

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** One window of `account/rateLimits/read` (`resetsAt` in seconds), or undefined. */
function windowOf(v: unknown): UsageWindow | undefined {
  const o = obj(v)
  const pct = num(o?.usedPercent)
  const reset = num(o?.resetsAt)
  return pct === undefined || reset === undefined ? undefined : { usedPercentage: pct, resetsAt: Math.round(reset * 1000) }
}

/**
 * The usage in an `account/rateLimits/read` result: the "codex" limit's primary (5-hour) and secondary (weekly)
 * windows, placed by their length rather than their name (a plan may have only one of them).
 */
export function usageFromRateLimits(result: unknown, now: number): ClaudeUsage | undefined {
  const r = obj(result)
  const byId = obj(r?.rateLimitsByLimitId)
  const limits = obj(byId?.codex) ?? obj(r?.rateLimits)
  if (!limits) return undefined
  let fiveHour: UsageWindow | undefined
  let sevenDay: UsageWindow | undefined
  for (const key of ['primary', 'secondary']) {
    const w = windowOf(limits[key])
    const mins = num(obj(limits[key])?.windowDurationMins)
    if (!w) continue
    if (mins !== undefined && mins > 24 * 60) sevenDay ??= w
    else fiveHour ??= w
  }
  if (!fiveHour && !sevenDay) return undefined
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), updatedAt: now }
}

/** `account/read`'s result as who is signed in (an API key login has no email; it still counts as signed in). */
export function accountFromRead(result: unknown): Omit<CodexAccountInfo, 'usage'> {
  const a = obj(obj(result)?.account)
  if (!a) return { signedIn: false }
  const out: Omit<CodexAccountInfo, 'usage'> = { signedIn: true }
  const email = str(a.email)
  const plan = str(a.planType)
  const workspace = str(a.workspaceName)
  if (email) out.email = email
  if (plan) out.plan = plan
  if (workspace) out.workspace = workspace
  return out
}

/** "plus" -> "Plus", "team" -> "Team", "enterprise_cbp" -> "Enterprise cbp". */
export function planLabel(plan: string | undefined): string | undefined {
  if (!plan) return undefined
  const words = plan.replace(/[_-]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : undefined
}

/**
 * Asks `codex app-server`, run with CODEX_HOME=`codexHome`, who is signed in and (when someone is) the usage. Null when
 * Codex couldn't be asked (not installed, too old, timed out). Never throws.
 */
export function queryCodexAccount(o: {
  bin: string; codexHome: string; env: Record<string, string>; cwd: string; timeoutMs?: number; now?: () => number
  spawn?: SpawnAppServer
}): Promise<CodexAccountInfo | null> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams
    try {
      const env = mergeEnv(o.env, { CODEX_HOME: o.codexHome }, process.platform)
      child = (o.spawn ?? defaultSpawn)(o.bin, ['app-server'], { env, cwd: o.cwd })
    } catch {
      resolve(null)
      return
    }
    let done = false
    let buf = ''
    const waiting = new Map<number, (r: { result?: unknown; error?: unknown }) => void>()
    const finish = (v: CodexAccountInfo | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const w of waiting.values()) w({ error: 'closed' })
      waiting.clear()
      try { child.stdin.end() } catch { /* already gone */ }
      try { child.kill() } catch { /* already gone */ }
      resolve(v)
    }
    const timer = setTimeout(() => finish(null), o.timeoutMs ?? 20_000)
    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
    child.stdin.on('error', () => finish(null))
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        let msg: Record<string, unknown> | null = null
        try { msg = obj(JSON.parse(line)) } catch { continue }
        const id = num(msg?.id)
        if (id === undefined || !('result' in msg! || 'error' in msg!)) continue // a notification
        const w = waiting.get(id)
        waiting.delete(id)
        w?.({ result: msg!.result, error: msg!.error })
      }
    })
    let next = 0
    const request = (method: string, params?: unknown): Promise<{ result?: unknown; error?: unknown }> => {
      const id = ++next
      return new Promise((res) => {
        waiting.set(id, res)
        try {
          child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n')
        } catch {
          waiting.delete(id)
          res({ error: 'write failed' })
        }
      })
    }
    void (async () => {
      const init = await request('initialize', { clientInfo: { name: 'pitwall', version: '1' } })
      if (init.error !== undefined || done) return finish(null)
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
      const read = await request('account/read', { refreshToken: false })
      if (read.error !== undefined || done) return finish(null)
      const who = accountFromRead(read.result)
      if (!who.signedIn) return finish(who)
      const limits = await request('account/rateLimits/read')
      const usage = limits.error === undefined ? usageFromRateLimits(limits.result, (o.now ?? Date.now)()) : undefined
      finish(usage ? { ...who, usage } : who)
    })().catch(() => finish(null))
  })
}
