import { describe, expect, test } from 'vitest'
import {
  __accountsStore, __pushAccounts, accountsOf, bestOther, codexInstalled, continueInLabel, moveNotice, moveTargets, panelMode, panelRows,
  staleNote, switchAccount, switchPendingText, switchPrompt, switchTarget
} from '../../src/renderer/src/state/accounts'
import type { AccountView, SessionView } from '../../src/shared/types'

const acct = (o: Partial<AccountView> = {}): AccountView =>
  ({ id: 'default', account: '/h/.claude', label: 'me@x.com', active: true, sessions: 0, signedIn: true, ...o })

describe('the account list in the renderer', () => {
  test('a pushed list replaces the stored one', () => {
    __pushAccounts([acct()])
    expect(__accountsStore.getState().accounts).toEqual([acct()])
    __pushAccounts([acct(), acct({ id: 'a1', account: '/d/a1', label: 'b@x.com', active: false })])
    expect(__accountsStore.getState().accounts.map((a) => a.id)).toEqual(['default', 'a1'])
  })
})

const MIN = 60_000
const now = Date.UTC(2026, 10, 15, 12, 0)
const usage = (pct: number, updatedAt = now) => ({ fiveHour: { usedPercentage: pct, resetsAt: now + 60 * MIN }, updatedAt })
const other = (o: Partial<AccountView> = {}): AccountView => acct({ id: 'a1', account: '/d/a1', label: 'b@x.com', active: false, ...o })

describe('how old an account\'s numbers are', () => {
  test('nothing under 10 minutes; then "updated … ago"', () => {
    expect(staleNote(now - 9 * MIN, now)).toBe('')
    expect(staleNote(now - 10 * MIN, now)).toBe('updated 10m ago')
    expect(staleNote(now - 180 * MIN, now)).toBe('updated 3h ago')
  })
})

describe('the panel beside the meters', () => {
  test('only the default account: as before (no label, no Switch), plain when it has no usage yet', () => {
    expect(panelMode([acct()])).toBe('empty')
    expect(panelMode([acct({ usage: usage(40) })])).toBe('single')
    expect(panelMode([acct({ usage: usage(40) }), other()])).toBe('multi')
    expect(panelMode([])).toBe('empty')
  })

  test('two accounts: the active one first and marked, Switch only on the other', () => {
    const rows = panelRows([acct({ usage: usage(96) }), other({ usage: usage(8) })], undefined, now)
    expect(rows.map((r) => [r.label, r.active, r.canSwitch])).toEqual([['me@x.com', true, false], ['b@x.com', false, true]])
  })

  test('an account with no usage yet says so; one with old numbers says how old', () => {
    const rows = panelRows([acct({ usage: usage(96, now - 180 * MIN) }), other()], undefined, now)
    expect(rows[0].stale).toBe('updated 3h ago')
    expect(rows[0].usage).toBeDefined()
    expect(rows[1].usage).toBeUndefined()
    expect(rows[1].stale).toBe('')
  })

  test('an account nobody is signed in to says so', () => {
    const rows = panelRows([acct(), other({ signedIn: false })], undefined, now)
    expect(rows.map((r) => r.signedOut)).toEqual([false, true])
  })

  test("a folder a project set for itself can't be switched to and has no menu", () => {
    const pinned = acct({ id: undefined, account: '/p/pinned', label: 'c@x.com', active: false, usage: usage(5) })
    const row = panelRows([acct(), pinned], undefined, now)[1]
    expect(row.canSwitch).toBe(false)
    expect(row.menu).toBe(false)
  })

  test('the default account has no menu; an added one has, with Remove only when no session uses it', () => {
    const rows = panelRows([acct(), other({ sessions: 2 }), other({ id: 'a2', account: '/d/a2', label: 'c@x.com' })], undefined, now)
    expect(rows.map((r) => [r.menu, r.canRemove])).toEqual([[false, false], [true, false], [true, true]])
    expect(rows[1].removeWhy).toBe('Move or archive the 2 sessions using this account first.')
    expect(panelRows([acct(), other({ sessions: 1 })], undefined, now)[1].removeWhy).toBe('Move or archive the session using this account first.')
  })

  test("the selected session's account, when it isn't the active one, is marked; a pinned session says why", () => {
    const list = [acct(), other(), acct({ id: undefined, account: '/p/pinned', label: 'c@x.com', active: false })]
    expect(panelRows(list, { accountId: 'a1', account: '/d/a1' }, now).map((r) => r.note)).toEqual([undefined, 'This session', undefined])
    expect(panelRows(list, { accountId: 'default', account: '/h/.claude' }, now).map((r) => r.note)).toEqual([undefined, undefined, undefined])
    expect(panelRows(list, { accountPinned: true, account: '/p/pinned' }, now).map((r) => r.note))
      .toEqual([undefined, undefined, "Set by this session's project"])
  })
})

describe('Switch', () => {
  test('what the dialog asks', () => {
    expect(switchPrompt('b@x.com', { now: 3, later: 1 })).toEqual({
      title: 'Move 4 running sessions to b@x.com too?',
      body: '3 move now. 1 moves when it finishes.',
      warning: 'Moving restarts Claude in each session. Anything it was running in the background stops.'
    })
    expect(switchPrompt('b@x.com', { now: 1, later: 0 })).toMatchObject({ title: 'Move 1 running session to b@x.com too?', body: 'It moves now.' })
    expect(switchPrompt('b@x.com', { now: 0, later: 2 })).toMatchObject({ body: 'They move when they finish.' })
    expect(switchPrompt('b@x.com', { now: 2, later: 0 })).toMatchObject({ body: 'They move now.' })
    expect(switchPrompt('b@x.com', { now: 0, later: 1 })).toMatchObject({ body: 'It moves when it finishes.' })
  })

  const stub = (count: { now: number; later: number }) => {
    const calls: unknown[][] = []
    return {
      calls,
      api: {
        countMovable: async (id: string) => { calls.push(['count', id]); return count },
        setActiveAccount: async (id: string, move: boolean) => { calls.push(['setActive', id, move]); return { now: 0, later: 0 } }
      }
    }
  }

  test('with nothing to move, the account becomes active at once and no dialog opens', async () => {
    const { api, calls } = stub({ now: 0, later: 0 })
    const dialogs: unknown[] = []
    await switchAccount(api, { id: 'a1', label: 'b@x.com' }, (d) => dialogs.push(d))
    expect(calls).toEqual([['count', 'a1'], ['setActive', 'a1', false]])
    expect(dialogs).toEqual([])
  })

  test('with running sessions elsewhere, the account is active at once and the dialog only asks about moving them', async () => {
    const { api, calls } = stub({ now: 3, later: 1 })
    const dialogs: unknown[] = []
    await switchAccount(api, { id: 'a1', label: 'b@x.com' }, (d) => dialogs.push(d))
    expect(calls).toEqual([['count', 'a1'], ['setActive', 'a1', false]])
    expect(dialogs).toEqual([{ type: 'switch-account', accountId: 'a1', label: 'b@x.com', now: 3, later: 1, agent: 'claude' }])
  })
})

describe("a session's own account controls", () => {
  const a2 = other({ id: 'a2', account: '/d/a2', label: 'c@x.com' })
  const pinnedRow = acct({ id: undefined, account: '/p/pinned', label: 'p@x.com', active: false })

  test('Move to: every other account that can be moved to; none for a pinned session or with one account', () => {
    const list = [acct(), other(), a2, pinnedRow]
    expect(moveTargets(list, { accountId: 'default' }).map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(moveTargets(list, { accountId: 'a1' }).map((a) => a.id)).toEqual(['default', 'a2'])
    expect(moveTargets(list, { accountPinned: true })).toEqual([])
    expect(moveTargets([acct()], { accountId: 'default' })).toEqual([])
  })

  test('a pending move and a waiting one say where to', () => {
    const list = [acct(), other()]
    expect(moveNotice({ moveTo: 'a1' }, list)).toEqual({ kind: 'pending', text: 'Moves to b@x.com when it finishes.' })
    expect(moveNotice({ moveWaiting: true, accountId: 'a1' }, list)).toEqual({ kind: 'waiting', text: 'Waiting on b@x.com: check the terminal.' })
    expect(moveNotice({ moveTo: 'gone' }, list)).toEqual({ kind: 'pending', text: 'Moves to another account when it finishes.' })
    expect(moveNotice({ accountId: 'a1' }, list)).toBeNull()
    // A move that failed says so first, whatever else is pending.
    expect(moveNotice({ moveError: "Couldn't continue this conversation on b@x.com.", moveTo: 'a1' }, list))
      .toEqual({ kind: 'failed', text: "Couldn't continue this conversation on b@x.com." })
  })

  test('the limit banner offers the other account with the most room in its 5-hour window', () => {
    const list = [acct({ usage: usage(96) }), other({ usage: usage(40) }), { ...a2, usage: usage(8) }, { ...pinnedRow, usage: usage(1) }]
    expect(bestOther(list, 'default', now)?.id).toBe('a2')
    expect(bestOther(list, 'a2', now)?.id).toBe('a1')
  })

  test('a window that has reset, or an account that never reported, counts as empty; ties go by label', () => {
    const reset = { fiveHour: { usedPercentage: 99, resetsAt: now - MIN }, updatedAt: now - 300 * MIN }
    expect(bestOther([acct(), other({ usage: usage(8) }), { ...a2, usage: reset }], 'default', now)?.id).toBe('a2')
    expect(bestOther([acct(), other({ usage: usage(8) }), a2], 'default', now)?.id).toBe('a2')
    expect(bestOther([acct(), other(), a2], 'default', now)?.id).toBe('a1') // b@x.com before c@x.com
  })

  test('no other account: nothing to offer', () => {
    expect(bestOther([acct()], 'default', now)).toBeUndefined()
    expect(bestOther([acct(), pinnedRow], 'default', now)).toBeUndefined()
  })
})

describe('Claude and Codex accounts side by side', () => {
  const cdx = (o: Partial<AccountView> = {}): AccountView =>
    acct({ id: 'default', account: '/h/.codex', label: 'me@x.com', agent: 'codex', ...o })
  const list = [acct(), other(), cdx(), cdx({ id: 'cdx_2', account: '/d/cdx_2', label: 'two@x.com', active: false })]

  test('each tab lists its own agent\'s accounts (rows from before Codex are Claude\'s)', () => {
    expect(accountsOf(list, 'claude').map((a) => a.account)).toEqual(['/h/.claude', '/d/a1'])
    expect(accountsOf(list, 'codex').map((a) => a.account)).toEqual(['/h/.codex', '/d/cdx_2'])
  })

  test('a session moves only to its own agent\'s accounts, and its notice names them', () => {
    const codexSession = { agent: 'codex' as const, accountId: 'default', accountPinned: false }
    expect(moveTargets(list, codexSession).map((a) => a.id)).toEqual(['cdx_2'])
    expect(moveTargets(list, { accountId: 'default', accountPinned: false }).map((a) => a.id)).toEqual(['a1'])
    expect(moveNotice({ ...codexSession, moveTo: 'cdx_2' }, list)?.text).toBe('Moves to two@x.com when it finishes.')
  })

  test('"This session" marks only the selected session\'s own agent\'s account', () => {
    const selected = { agent: 'codex' as const, accountId: 'cdx_2', account: '/d/cdx_2', accountPinned: false }
    expect(panelRows(accountsOf(list, 'codex'), selected, now).map((r) => r.note)).toEqual([undefined, 'This session'])
    expect(panelRows(accountsOf(list, 'claude'), { ...selected, accountId: 'a1' }, now).map((r) => r.note)).toEqual([undefined, undefined])
  })

  test('the plan shows on a Codex row; the limit banner only ever suggests a Claude account', () => {
    expect(panelRows([cdx({ plan: 'Team' })], undefined, now)[0].plan).toBe('Team')
    expect(bestOther(list, 'default', now)?.id).toBe('a1')
  })

  test('Switch on a Codex account: asked and switched for Codex, and the dialog says Codex restarts', async () => {
    const calls: unknown[] = []
    const opened: unknown[] = []
    const pitwall = {
      countMovable: async (...a: unknown[]) => { calls.push(['count', ...a]); return { now: 1, later: 0 } },
      setActiveAccount: async (...a: unknown[]) => { calls.push(['set', ...a]); return { now: 0, later: 0 } }
    }
    await switchAccount(pitwall, { id: 'cdx_2', label: 'two@x.com', agent: 'codex' }, (d) => opened.push(d))
    expect(calls).toEqual([['count', 'cdx_2', 'codex'], ['set', 'cdx_2', false, 'codex']])
    expect(opened).toEqual([{ type: 'switch-account', accountId: 'cdx_2', label: 'two@x.com', now: 1, later: 0, agent: 'codex' }])
    expect(switchPrompt('two@x.com', { now: 1, later: 0 }, 'codex').warning)
      .toBe('Moving restarts Codex in each session. Anything it was running in the background stops.')
  })
})

describe('continuing a session in the other agent', () => {
  const s = (o: Partial<SessionView> = {}) => ({ agent: undefined, switchTo: undefined, movedFrom: undefined, ...o }) as SessionView
  test('Claude → Codex when Codex is installed; Codex → Claude always; nothing while a switch or a move is under way', () => {
    expect(switchTarget(s(), true)).toBe('codex')
    expect(switchTarget(s(), false)).toBeNull()
    expect(switchTarget(s({ agent: 'codex' }), false)).toBe('claude')
    expect(switchTarget(s({ switchTo: 'codex' }), true)).toBeNull()
    expect(switchTarget(s({ movedFrom: 'default' }), true)).toBeNull()
    expect(continueInLabel('codex')).toBe('Continue in Codex')
    expect(switchPendingText(s({ switchTo: 'codex' }))).toBe('Will continue in Codex when Claude finishes its turn.')
    expect(switchPendingText(s({ agent: 'codex', switchTo: 'claude' }))).toBe('Will continue in Claude when Codex finishes its turn.')
  })
  test('Codex counts as installed when it has accounts listed (Pitwall lists none without `codex`)', () => {
    expect(codexInstalled([{ account: '/c', label: 'c', active: true, sessions: 0, signedIn: true }])).toBe(false)
    expect(codexInstalled([{ account: '/x', label: 'x', active: true, sessions: 0, signedIn: false, agent: 'codex' }])).toBe(true)
  })
})
