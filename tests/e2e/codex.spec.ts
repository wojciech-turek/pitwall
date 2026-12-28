import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { waitFor } from '../helpers/wait'
import { launchApp, makeE2eEnv, paneText, sendKeys, shot, type E2eEnv } from './helpers'
import type { PersistedState } from '../../src/shared/types'

test.describe.configure({ mode: 'serial' })
test.skip(process.env.PACKAGED === '1', 'dev build only')

let e: E2eEnv
let app: ElectronApplication | undefined
let page: Page

test.beforeAll(async () => {
  e = await makeE2eEnv()
  // The default Codex account is signed in (the stub reads who from this file).
  await mkdir(e.env.CODEX_HOME, { recursive: true })
  await writeFile(join(e.env.CODEX_HOME, '.stub-login'), 'me@codex.test\n')
})
test.afterAll(async () => {
  await app?.close().catch(() => undefined)
  await e?.cleanup()
})

const codexLog = async (): Promise<string[]> => (await readFile(e.env.STUB_CODEX_LOG, 'utf8').catch(() => '')).split('\n')
const claudeLog = async (): Promise<string[]> => (await readFile(e.env.STUB_CLAUDE_LOG, 'utf8').catch(() => '')).split('\n')
const state = async (): Promise<PersistedState> => JSON.parse(await readFile(join(e.dataDir, 'state.json'), 'utf8'))

test('New session can start Codex instead of Claude: Codex runs with Pitwall\'s hooks, and its status shows', async () => {
  ;({ app, page } = await launchApp(e.env))
  await page.getByTestId('create-first-project').click()
  await page.getByTestId('project-name-input').fill('Acme')
  await page.getByTestId('git-name-input').fill('Jane Doe')
  await page.getByTestId('git-email-input').fill('jane@acme.test')
  await page.getByTestId('save-project').click()
  await page.getByTestId('project-row').hover()
  await page.getByTestId('add-folder').click()

  await page.getByTestId('subproject-row').hover()
  await page.getByTestId('new-session').click()
  // Claude every time the dialog opens; Codex is offered because `codex` is there.
  await expect(page.getByTestId('agent-claude')).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('agent-codex').click()
  await expect(page.getByTestId('session-title-input')).toHaveAttribute('placeholder', 'What should Codex work on?')
  await page.getByTestId('session-title-input').fill('Backup task')
  await shot(page, 'codex-new-session')
  await page.getByTestId('start-session').click()
  await expect(page.getByTestId('new-session-dialog')).toHaveCount(0, { timeout: 30_000 })

  const id = (await page.getByTestId('session-row').first().getAttribute('data-session-id'))!
  await waitFor(async () => (await paneText(e, id)).includes('STUB CODEX READY'), 15_000, 'Codex ready')
  expect((await codexLog()).find((l) => l.startsWith('--no-daemon -c hooks={'))).toBeTruthy()
  await expect(page.getByTestId('agent-mark')).toHaveText('Codex')
  await expect(page.getByTestId('agent-tag')).toHaveText('Codex')
  await expect(page.getByTestId('tab-claude')).toHaveText('Codex')
  // At its prompt, not "Starting": Codex says nothing until it is given one.
  await expect(page.getByTestId('session-status')).toContainText('Read')

  await sendKeys(e, id, 'fix the bug', 'Enter')
  await waitFor(async () => (await paneText(e, id)).includes('echo: fix the bug'), 15_000, 'reply')
  await expect(page.getByTestId('session-status')).toContainText(/Read|Unread/)
  await shot(page, 'codex-session')
})

test('the usage panel has a tab per agent; Codex\'s shows the signed-in account\'s usage, as Codex reports it', async () => {
  await expect(page.getByTestId('usage-tab-claude')).toHaveAttribute('aria-selected', 'true')
  await page.getByTestId('usage-tab-codex').click()
  await expect(page.getByTestId('usage-meter')).toHaveAttribute('data-agent', 'codex')
  await expect(page.getByTestId('usage-5h')).toContainText('30%')
  await expect(page.getByTestId('usage-week')).toContainText('12%')
  await expect(page.getByTestId('usage-meter')).toHaveAttribute('title', /Codex usage · updated .* · Plus/)
  await shot(page, 'codex-usage-tab')
  await page.getByTestId('usage-tab-claude').click()
  await expect(page.getByTestId('usage-meter')).toHaveAttribute('data-agent', 'claude')
})

test('a Claude session at its limit continues in Codex, with a handoff of the conversation; then back in Claude', async () => {
  await page.getByTestId('subproject-row').hover()
  await page.getByTestId('new-session').click()
  await expect(page.getByTestId('agent-claude')).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('session-title-input').fill('Dry run flag')
  await page.getByTestId('start-session').click()
  await expect(page.getByTestId('new-session-dialog')).toHaveCount(0, { timeout: 30_000 })
  const s = (await state()).sessions.find((x) => x.title === 'Dry run flag')!
  const row = page.locator(`[data-testid="session-row"][data-session-id="${s.id}"]`)
  await row.click()
  await waitFor(async () => (await paneText(e, s.id)).includes('STUB CLAUDE READY'), 15_000, 'Claude ready')
  // What Claude said so far (the stub keeps no transcript: written here as Claude Code writes one).
  const projects = join(e.env.CLAUDE_CONFIG_DIR, 'projects', 'stub-folder')
  await mkdir(projects, { recursive: true })
  await writeFile(join(projects, `${s.claudeSessionId}.jsonl`), [
    { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Add a --dry-run flag to deploy' } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Parsing the flag now.' }] } }
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')

  await sendKeys(e, s.id, 'limit', 'Enter')
  await expect(page.getByTestId('limit-banner')).toContainText('Claude stopped at a limit.', { timeout: 10_000 })
  await shot(page, 'codex-limit-banner')
  await page.getByTestId('limit-continue-in').click()

  // Codex starts in the same worktree, told to read the handoff first.
  const handoff = join(e.dataDir, 'sessions', s.id, 'handoff', 'handoff.md')
  await waitFor(async () => (await codexLog()).some((l) => l.includes(`Read the handoff first: ${handoff}`)), 20_000, 'Codex given the handoff')
  // (Its reply as Pitwall recorded it: a terminal on a narrow CI screen wraps long lines.)
  const reply = async (): Promise<string> => (await state()).sessions.find((x) => x.id === s.id)?.lastMessage ?? ''
  await waitFor(async () => (await reply()).startsWith("echo: You're taking over this session's work from Claude Code"), 20_000, 'Codex took it')
  const md = await readFile(handoff, 'utf8')
  expect(md).toContain('# Handoff from Claude Code to Codex')
  expect(md).toContain('Add a --dry-run flag to deploy')
  expect(md).toContain('Parsing the flag now.')
  await expect(row.getByTestId('agent-mark')).toHaveText('Codex')
  await expect(page.getByTestId('agent-tag')).toHaveText('Codex')
  await expect(page.getByTestId('limit-banner')).toHaveCount(0)
  const switched = (await state()).sessions.find((x) => x.id === s.id)!
  expect(switched.agent).toBe('codex')
  expect(switched.agentIds).toEqual({ claude: s.claudeSessionId })
  await waitFor(async () => ((await state()).sessions.find((x) => x.id === s.id)!.claudeSessionId ?? '') !== '', 15_000, 'Codex conversation recorded')
  await shot(page, 'codex-after-switch')

  // Back to Claude, from the session's menu: Claude resumes its own conversation with what Codex did.
  await sendKeys(e, s.id, 'finish the list', 'Enter')
  await waitFor(async () => (await reply()) === 'echo: finish the list', 20_000, 'Codex worked')
  await row.hover()
  await row.getByTestId('session-menu').click()
  await expect(page.getByTestId('session-continue-in')).toHaveText('Continue in Claude')
  await page.getByTestId('session-continue-in').click()
  await waitFor(async () => (await claudeLog()).some((l) => l.startsWith(`--resume ${s.claudeSessionId} `) && l.includes("You're back on this session's work")),
    20_000, 'Claude resumed with the handoff').catch(async (err: Error) => {
    const argv = (await claudeLog()).filter((l) => l.startsWith('--'))
    const now = (await state()).sessions.find((x) => x.id === s.id)
    throw new Error(`${err.message}\nclaude argv:\n${argv.join('\n')}\nsession: ${JSON.stringify(now)}`)
  })
  const resumed = (await claudeLog()).find((l) => l.startsWith(`--resume ${s.claudeSessionId} `))!
  expect(resumed).not.toContain('--add-dir')
  expect(await readFile(handoff, 'utf8')).toContain('finish the list')
  await expect(row.getByTestId('agent-mark')).toHaveCount(0)
  const back = (await state()).sessions.find((x) => x.id === s.id)!
  expect(back.agent).toBeUndefined()
  expect(back.claudeSessionId).toBe(s.claudeSessionId)
  expect(back.agentIds?.codex).toMatch(/^[0-9a-f-]{36}$/) // Codex's conversation, to go back to
})
