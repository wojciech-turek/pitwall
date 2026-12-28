import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { RemoteServer } from '../../remote/server/src/app'
import { claudeProjectDirName } from '../../src/main/conversations'
import type { PersistedState } from '../../src/shared/types'
import { ownerPost, startServer, TestDevice } from '../remote/helpers'
import { waitFor } from '../helpers/wait'
import { launchApp, makeE2eEnv, paneText, sessionIdOf, shot, type E2eEnv } from './helpers'

/**
 * Pitwall Remote in the app itself: Settings, Remote links this computer to a server (a real one, started here),
 * the switch turns sharing on, and a device is trusted by comparing the code in the app's dialog. The device is the
 * website's logic without a browser (tests/remote/helpers.ts); remote-web.spec.ts covers the website.
 */

test.describe.configure({ mode: 'serial' })

let e: E2eEnv
let app: ElectronApplication | undefined
let page: Page
let remote: RemoteServer
let base: string
let url: string
let computer = ''
let device: TestDevice
let sessionId = ''

const line = (type: 'user' | 'assistant', text: string): string =>
  `${JSON.stringify({ type, timestamp: new Date().toISOString(), message: { content: type === 'user' ? text : [{ type: 'text', text }] } })}\n`

test.beforeAll(async () => {
  e = await makeE2eEnv()
  e.env.PITWALL_REMOTE_PLAIN_KEYS = '1' // never the real keychain
  ;({ remote, base, url } = await startServer(join(e.tmp, 'remote-server.db')))
})
test.afterAll(async () => {
  await app?.close().catch(() => undefined)
  await remote?.close()
  await e?.cleanup()
})

test('Remote is off and unlinked until set up; linking shows a code to confirm on the website', async () => {
  ;({ app, page } = await launchApp(e.env))
  await page.getByTestId('create-first-project').click()
  await page.getByTestId('project-name-input').fill('Acme')
  await page.getByTestId('ssh-key-select').selectOption({ label: 'id_test' })
  await page.getByTestId('gh-account-select').selectOption('dev-work')
  await page.getByTestId('git-name-input').fill('Jane Doe')
  await page.getByTestId('git-email-input').fill('jane@acme.test')
  await page.getByTestId('save-project').click()
  await page.getByTestId('project-row').hover()
  await page.getByTestId('add-folder').click()
  await page.getByTestId('subproject-row').hover()
  await page.getByTestId('new-session').click()
  await page.getByTestId('session-title-input').fill('Fix tax rounding')
  await page.getByTestId('start-session').click()
  await expect(page.getByTestId('new-session-dialog')).toHaveCount(0, { timeout: 30_000 })
  sessionId = await waitFor(() => sessionIdOf(e), 15_000, 'session')
  await waitFor(async () => (await paneText(e, sessionId)).includes('STUB CLAUDE READY'), 15_000, 'STUB CLAUDE READY')

  await expect(page.getByTestId('remote-pill')).toHaveCount(0)
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('pitwall:menuCommand', { type: 'settings' }))
  await page.getByTestId('open-remote').click()
  await expect(page.getByTestId('remote-dialog')).toBeVisible()
  await page.getByTestId('remote-server').fill('http://remote.example.com')
  await page.getByTestId('remote-link').click()
  await expect(page.getByTestId('remote-error')).toContainText('https://')

  await page.getByTestId('remote-server').fill(url)
  await page.getByTestId('remote-name').fill('Studio Mac')
  await page.getByTestId('remote-link').click()
  await expect(page.getByTestId('remote-link-code')).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  await shot(page, 'remote-1-linking')
  const code = await page.getByTestId('remote-link-code').innerText()
  expect((await ownerPost(base, '/api/link/confirm', { code })).status).toBe(200)
  await expect(page.getByTestId('remote-status')).toContainText('Studio Mac')
  await expect(page.getByTestId('remote-status')).toHaveAttribute('data-on', 'false')
  computer = remote.db.computers()[0].id
  // Linked but off: no connection, nothing stored.
  expect(remote.db.sessions(computer)).toEqual([])
})

test('turning Remote on connects, shows a pill in the title bar, and uploads nothing readable', async () => {
  await page.getByTestId('remote-auto-off').selectOption('24h')
  await page.getByTestId('remote-on').click()
  await expect(page.getByTestId('remote-status')).toHaveAttribute('data-connection', 'online')
  await expect(page.getByRole('status').filter({ hasText: 'Connected' })).toBeVisible()
  await expect(page.getByTestId('remote-pill')).toHaveText('Remote on')
  await shot(page, 'remote-2-on')
  await waitFor(async () => remote.db.sessions(computer).length === 1, 10_000, 'session on the server')
  expect(JSON.stringify(remote.db.sessions(computer))).not.toContain('Fix tax rounding')
})

test('a device asks to be trusted: the app shows its name and the same code, and approving gives it the sessions', async () => {
  device = await TestDevice.create(base)
  const code = await device.askTrust(computer)
  await expect(page.getByTestId('trust-dialog')).toBeVisible()
  await expect(page.getByTestId('trust-label')).toHaveText('iPhone · Safari')
  await expect(page.getByTestId('trust-code')).toHaveText(`${code.slice(0, 3)} ${code.slice(3)}`)
  await shot(page, 'remote-3-trust')
  await page.getByTestId('trust-approve').click()
  expect(await device.trusted(computer)).toBe(true)
  await expect(page.getByTestId('trust-dialog')).toHaveCount(0)
  await expect(page.getByTestId('remote-device')).toContainText('iPhone · Safari')
  await shot(page, 'remote-4-trusted')
  const sessions = await device.sessions(computer)
  expect(sessions).toMatchObject([{ id: sessionId, title: 'Fix tax rounding', project: 'Acme', folder: 'tax-service', agent: 'claude' }])
})

test("the session's Claude transcript reaches the device as its chat", async () => {
  const state = JSON.parse(await readFile(join(e.dataDir, 'state.json'), 'utf8')) as PersistedState
  const s = state.sessions.find((x) => x.id === sessionId)!
  const dir = join(e.env.CLAUDE_CONFIG_DIR, 'projects', claudeProjectDirName(s.cwd))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${s.claudeSessionId}.jsonl`), line('user', 'round half up') + line('assistant', 'Done: totals now round half up.'))
  // Something happens in the session, as when an agent works: the app looks at the transcript.
  await page.getByTestId('remote-dialog').getByRole('button', { name: 'Close' }).click()
  await page.getByTestId('terminal-claude').click()
  await page.keyboard.type('hello')
  await page.keyboard.press('Enter')
  await waitFor(async () => (await device.history(computer, sessionId)).length === 2, 20_000, 'chat on the device')
  expect((await device.history(computer, sessionId)).map((m) => [m.role, m.text])).toEqual([['user', 'round half up'], ['assistant', 'Done: totals now round half up.']])
})

test('a message from the trusted device is typed into the session; the app records it', async () => {
  // The session may still be busy with what was typed above: the app refuses until its agent is idle.
  await waitFor(async () => (await device.command(computer, { kind: 'send', session: sessionId, text: 'ship it from the phone' }) as { ok?: boolean }).ok === true, 30_000, 'the message to be taken')
  await waitFor(async () => (await paneText(e, sessionId)).includes('ship it from the phone'), 10_000, 'the text in the terminal')
  const screen = await device.command(computer, { kind: 'screen', session: sessionId }) as { ok: boolean; screen?: string }
  expect(screen.ok).toBe(true)
  expect(screen.screen).toContain('ship it from the phone')
  // Keys are only pressed while the session waits for an answer.
  await waitFor(async () => {
    const r = await device.command(computer, { kind: 'keys', session: sessionId, keys: ['1'] }) as { ok: boolean; error?: string }
    return r.ok === false && /isn't waiting for an answer/.test(r.error ?? '')
  }, 20_000, 'keys refused')
  await page.getByTestId('remote-pill').click()
  await expect(page.getByTestId('remote-activity')).toContainText('Sent a message to Fix tax rounding')
  await shot(page, 'remote-5-activity')
  await page.getByTestId('remote-dialog').getByRole('button', { name: 'Close' }).click()
})

test('a refused device gets nothing; removing a trusted one locks it out', async () => {
  const other = await TestDevice.create(base, 'Windows PC · Edge')
  await other.askTrust(computer)
  await expect(page.getByTestId('trust-label')).toHaveText('Windows PC · Edge')
  await page.getByTestId('trust-refuse').click()
  expect(await other.trusted(computer)).toBe(false)

  await page.getByTestId('remote-pill').click()
  await expect(page.getByTestId('remote-device')).toHaveCount(1)
  await page.getByTestId('remote-device').getByRole('button', { name: 'Remove' }).click()
  await expect(page.getByTestId('remote-device')).toHaveCount(0)
  await waitFor(async () => device.peer.got.some((m) => m.t === 'grant' && m.grant === null), 10_000, 'device told')
})

test('after a restart Remote is still on and reconnects; turning it off deletes the chats from the server; unlinking forgets the computer', async () => {
  await app!.close()
  ;({ app, page } = await launchApp(e.env))
  await expect(page.getByTestId('remote-pill')).toHaveText('Remote on')
  await waitFor(async () => remote.db.sessions(computer).length === 1, 15_000, 'sessions again')
  await page.getByTestId('remote-pill').click()
  await expect(page.getByTestId('remote-status')).toHaveAttribute('data-connection', 'online')
  await page.getByTestId('remote-off').click()
  await expect(page.getByTestId('remote-pill')).toHaveCount(0)
  await waitFor(async () => remote.db.sessions(computer).length === 0, 10_000, 'wiped')
  await page.getByTestId('remote-unlink').click()
  await page.getByTestId('remote-unlink-confirm').click()
  await expect(page.getByTestId('remote-link')).toBeVisible()
  await waitFor(async () => remote.db.computers().length === 0, 10_000, 'computer gone')
  await rm(join(e.dataDir, 'remote.json.tmp'), { force: true })
})
