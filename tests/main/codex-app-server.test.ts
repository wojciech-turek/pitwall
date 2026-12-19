import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { accountFromRead, planLabel, queryCodexAccount, usageFromRateLimits } from '../../src/main/codex-app-server'

const WINDOWS = process.platform === 'win32'
// Windows: the Node stub through its .cmd, which Pitwall starts through cmd.exe (as npm's codex.cmd).
const STUB = resolve(__dirname, '..', 'fixtures', 'bin', WINDOWS ? 'codex.cmd' : 'codex')

describe('reading Codex answers', () => {
  test('rate limits: the 300-minute window is the 5-hour one, the 10080-minute one the week', () => {
    const r = {
      rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 10 } },
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 29, windowDurationMins: 300, resetsAt: 1797560020 },
          secondary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: 1798019235 }
        }
      }
    }
    expect(usageFromRateLimits(r, 123)).toEqual({
      fiveHour: { usedPercentage: 29, resetsAt: 1797560020000 },
      sevenDay: { usedPercentage: 21, resetsAt: 1798019235000 },
      updatedAt: 123
    })
  })

  test('rate limits: a plan with only a weekly window; nothing usable is undefined', () => {
    const weekOnly = { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 2 } } }
    expect(usageFromRateLimits(weekOnly, 1)).toEqual({ sevenDay: { usedPercentage: 5, resetsAt: 2000 }, updatedAt: 1 })
    expect(usageFromRateLimits({ rateLimits: { primary: null } }, 1)).toBeUndefined()
    expect(usageFromRateLimits(null, 1)).toBeUndefined()
  })

  test('account/read: signed in with email and plan, or signed out', () => {
    expect(accountFromRead({ account: { type: 'chatgpt', email: 'a@b.c', planType: 'team', workspaceName: 'Acme' } }))
      .toEqual({ signedIn: true, email: 'a@b.c', plan: 'team', workspace: 'Acme' })
    expect(accountFromRead({ account: { type: 'apiKey' } })).toEqual({ signedIn: true })
    expect(accountFromRead({ account: null })).toEqual({ signedIn: false })
  })

  test('plan labels', () => {
    expect(planLabel('plus')).toBe('Plus')
    expect(planLabel('enterprise_cbp')).toBe('Enterprise cbp')
    expect(planLabel(undefined)).toBeUndefined()
  })
})

describe('queryCodexAccount (stub codex app-server)', () => {
  let home: string
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'pitwall-codex-q-')) })
  // (Windows: the stub, which ran in this folder, may still be ending; its folder can't go until it has.)
  afterEach(async () => { await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) })

  const env = (): Record<string, string> => WINDOWS
    ? { ...(process.env as Record<string, string>), HOME: home }
    : { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home }

  test('signed in: email, plan and both windows', async () => {
    await mkdir(join(home, 'acct'), { recursive: true })
    await writeFile(join(home, 'acct', '.stub-login'), 'me@example.com\n')
    const info = await queryCodexAccount({ bin: STUB, codexHome: join(home, 'acct'), env: env(), cwd: home, now: () => 42 })
    expect(info).toMatchObject({ signedIn: true, email: 'me@example.com', plan: 'plus' })
    expect(info?.usage?.fiveHour?.usedPercentage).toBe(30)
    expect(info?.usage?.sevenDay?.usedPercentage).toBe(12)
    expect(info?.usage?.updatedAt).toBe(42)
  })

  test('signed out: no usage asked for', async () => {
    expect(await queryCodexAccount({ bin: STUB, codexHome: join(home, 'none'), env: env(), cwd: home })).toEqual({ signedIn: false })
  })

  test('no codex at all: null', async () => {
    expect(await queryCodexAccount({ bin: join(home, 'missing-codex'), codexHome: home, env: env(), cwd: home })).toBeNull()
  })

  test.skipIf(WINDOWS)('one that never answers: null', async () => {
    const silent = join(home, 'silent')
    await writeFile(silent, '#!/bin/sh\nsleep 5\n', { mode: 0o755 })
    expect(await queryCodexAccount({ bin: silent, codexHome: home, env: env(), cwd: home, timeoutMs: 300 })).toBeNull()
  })
})
