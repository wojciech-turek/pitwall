import { readFile } from 'node:fs/promises'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { waitFor } from '../helpers/wait'
import { launchApp, makeE2eEnv, paneText, shot, type E2eEnv } from './helpers'

test.describe.configure({ mode: 'serial' })
test.skip(process.env.PACKAGED === '1', 'dev build only')

let e: E2eEnv
let app: ElectronApplication | undefined
let page: Page

test.beforeAll(async () => { e = await makeE2eEnv() })
test.afterAll(async () => {
  await app?.close().catch(() => undefined)
  await e?.cleanup()
})

/** The stub Claude's first-launch command line for the session with this title. */
const launchLine = async (title: string): Promise<string | undefined> =>
  (await readFile(e.env.STUB_CLAUDE_LOG, 'utf8').catch(() => '')).split('\n')
    .find((l) => l.startsWith('--session-id ') && new RegExp(`--name ${title}( |$)`).test(l))

async function startSession(title: string, bypass: boolean): Promise<void> {
  await page.getByTestId('subproject-row').hover()
  await page.getByTestId('new-session').click()
  await expect(page.getByTestId('bypass-permissions-checkbox')).not.toBeChecked()
  await page.getByTestId('session-title-input').fill(title)
  if (bypass) {
    await page.getByTestId('bypass-permissions-checkbox').check()
    await shot(page, 'bypass-new-session')
  }
  await page.getByTestId('start-session').click()
  await expect(page.getByTestId('new-session-dialog')).toHaveCount(0, { timeout: 30_000 })
  await waitFor(async () => (await launchLine(title)) !== undefined, 15_000, `${title} launched`)
}

test('a session started with Bypass permissions ticked runs Claude in bypass and says so; the next one starts unticked', async () => {
  ;({ app, page } = await launchApp(e.env))
  await page.getByTestId('create-first-project').click()
  await page.getByTestId('project-name-input').fill('Acme')
  await page.getByTestId('git-name-input').fill('Jane Doe')
  await page.getByTestId('git-email-input').fill('jane@acme.test')
  await page.getByTestId('save-project').click()
  await page.getByTestId('project-row').hover()
  await page.getByTestId('add-folder').click()

  await startSession('Alpha', true)
  const alpha = (await page.getByTestId('session-row').first().getAttribute('data-session-id'))!
  await waitFor(async () => (await paneText(e, alpha)).includes('STUB CLAUDE READY'), 15_000, 'ready')
  expect(await launchLine('Alpha')).toMatch(/ --permission-mode bypassPermissions$/)
  await expect(page.getByTestId('bypass-tag')).toHaveText('Bypass')
  await shot(page, 'bypass-header')

  await startSession('Beta', false)
  expect(await launchLine('Beta')).not.toContain('--permission-mode')
  await expect(page.getByTestId('bypass-tag')).toHaveCount(0)
})
