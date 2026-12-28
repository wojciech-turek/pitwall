import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { build } from 'vite'
import { DEFAULT_SETTINGS, type AppSnapshot, type SessionView } from '../../src/shared/types'
import { createRemoteServer, type RemoteServer } from '../../remote/server/src/app'
import { RemoteService } from '../../src/main/remote/service'
import { SCREENS } from './helpers'

/**
 * The Pitwall Remote website in a real browser, against the real server and Pitwall's own Remote service (with a
 * made-up session list and transcript in place of the app). Passkeys come from Chromium's virtual authenticator.
 */

const line = (type: 'user' | 'assistant', text: string): string =>
  `${JSON.stringify({ type, timestamp: new Date().toISOString(), message: { content: type === 'user' ? text : [{ type: 'text', text }] } })}\n`

const session = (id: string, title: string, extra: Partial<SessionView> = {}): SessionView => ({
  id, subProjectId: 'sp_1', title, slug: id, claudeSessionId: `claude-${id}`, cwd: '/work', branchCreatedByPitwall: false,
  createdAt: Date.now() - 3_600_000, lastViewedAt: 0, status: 'read', branch: 'main', lastActivityAt: Date.now() - 120_000, ...extra
})

let dir: string
let remote: RemoteServer
let url: string
let service: RemoteService
let browser: Browser
let context: BrowserContext
let page: Page
let transcript: string
let snap: AppSnapshot
const snapListeners = new Set<() => void>()
const opened: string[] = []
let questions: string
/** Web pushes the server sent (in place of a push service). */
const pushed: { endpoint: string; payload: string }[] = []
/** What the website made the computer do. */
const did: unknown[] = []
const setSessions = (change: (s: SessionView) => SessionView): void => {
  snap = { ...snap, sessions: snap.sessions.map(change) }
  for (const cb of [...snapListeners]) cb()
}
let prompt = ` Bash command

   pnpm test
   Run the tests

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for pnpm test
   3. No, and tell Claude what to do differently (esc)`

const freePort = (): Promise<number> => new Promise((done) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => done(port)) })
})

async function addAuthenticator(p: Page): Promise<void> {
  const cdp = await p.context().newCDPSession(p)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
  })
}

test.beforeAll(async () => {
  if (process.platform === 'win32') return
  await build({ configFile: 'remote/web/vite.config.ts', logLevel: 'error' })
  await build({ configFile: 'remote/web/vite.sw.config.ts', logLevel: 'error' })
  dir = await mkdtemp(join(tmpdir(), 'pitwall-remote-web-'))
  const port = await freePort()
  url = `http://localhost:${port}`
  remote = createRemoteServer({
    dbFile: join(dir, 'server.db'), origin: url, webDir: join(process.cwd(), 'remote/dist/web'),
    pushSend: async (sub, payload) => { pushed.push({ endpoint: sub.endpoint, payload }); return 201 }
  })
  await new Promise<void>((done) => remote.server.listen(port, '127.0.0.1', done))

  transcript = join(dir, 'transcript.jsonl')
  let text = ''
  for (let i = 1; i <= 60; i++) text += line('user', `question ${i}`) + line('assistant', `Answer ${i}. ${'Some detail about the change. '.repeat(1 + (i % 5))}`)
  await writeFile(transcript, text)
  snap = {
    projects: [{ id: 'p_1', name: 'shop', identity: { sshKeyPath: '', ghAccount: '', gitName: '', gitEmail: '' }, extraEnv: [], createdAt: 1 }],
    subProjects: [{ id: 'sp_1', projectId: 'p_1', name: 'shop-api', path: '/work', kind: 'repo', createdAt: 1 }],
    sessions: [
      session('s_1', 'Fix login', { status: 'unread', lastMessage: 'Answer 60. Some detail about the change.' }),
      session('s_2', 'Retry failed webhooks', { status: 'working', lastMessage: 'Reading src/webhooks.ts' }),
      session('s_3', 'Asset pipeline cleanup', { status: 'needs_you', needsInput: 'permission', lastMessage: 'Wants to run: pnpm test' })
    ],
    archived: [], settings: { ...DEFAULT_SETTINGS }
  }
  service = new RemoteService({
    file: join(dir, 'remote.json'),
    secrets: { protect: (t) => t, reveal: (t) => t },
    snapshot: () => snap,
    onSnapshot: (cb) => { snapListeners.add(cb); return () => { snapListeners.delete(cb) } },
    transcriptOf: async (v) => (v.id === 's_1' ? transcript : v.id === 's_4' ? questions : null),
    // Stands in for Pitwall's session manager: the same refusals, and the session reacts as a real one would.
    actions: {
      send: async (id, text) => {
        const s = snap.sessions.find((x) => x.id === id)!
        if (s.status !== 'read' && s.status !== 'unread') throw new Error(`${s.title} is busy (${s.status}); wait for it first.`)
        did.push(['send', id, text])
        await appendFile(transcript, line('user', text))
        setSessions((x) => (x.id === id ? { ...x, status: 'working', lastActivityAt: Date.now() } : x))
      },
      press: async (id, steps) => {
        did.push(['press', id, steps])
        setSessions((x) => (x.id === id ? { ...x, status: 'working', needsInput: undefined } : x))
      },
      screen: async () => prompt,
      start: async (folder, title, prompt, agent) => {
        did.push(['start', folder, title, prompt, agent])
        snap = { ...snap, sessions: [...snap.sessions, session('s_5', title, { status: 'working' })] }
        for (const cb of [...snapListeners]) cb()
        return 's_5'
      },
      codexAvailable: async () => true,
      stop: async (id) => { did.push(['stop', id]) }
    },
    openExternal: (u) => { opened.push(u) },
    hostName: 'Test Mac', pollMs: 200
  })
  await service.start()

  // Full Chromium in its new headless mode: the headless shell refuses notifications outright.
  browser = await chromium.launch({ channel: 'chromium' })
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' })
  page = await context.newPage()
  await addAuthenticator(page)
})

test.afterAll(async () => {
  service?.dispose()
  await browser?.close()
  await remote?.close()
  if (dir) await rm(dir, { recursive: true, force: true })
})

test.describe.configure({ mode: 'serial' })
// The website is the same on every system; it is tested where a full Chromium is installed for it (macOS in CI).
test.skip(process.platform === 'win32', 'the website is tested on macOS')

test('the first visit with the setup link makes the owner; nobody registers without it', async () => {
  await page.goto(`${url}/`)
  await expect(page.getByText('Open the setup link it printed')).toBeVisible()
  await page.goto(remote.setupLink()!)
  await page.reload()
  await page.getByRole('button', { name: 'Create my passkey' }).click()
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible()
  await expect(page.getByText('No computer is linked yet.')).toBeVisible()
  expect(remote.setupLink()).toBeNull()
  await page.screenshot({ path: join(SCREENS, 'remote-web-empty.png') })
})

test('a computer is linked by confirming the code Pitwall shows', async () => {
  await service.link(url, 'Studio Mac')
  const code = service.view().linking!.code
  await page.goto(opened.at(-1)!)
  await expect(page.getByText('Studio Mac', { exact: true })).toBeVisible()
  await expect(page.getByText(code, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Link Studio Mac' }).click()
  await expect(page.getByText('is linked')).toBeVisible()
  await expect.poll(() => service.view().linked).toBe(true)
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByText('Remote is off there')).toBeVisible()
})

test('signed in is not enough: the device must be approved on the computer, by comparing a code', async () => {
  await service.setOn(true, 'never')
  await expect(page.getByText('Not trusted yet')).toBeVisible()
  await expect(page.getByText('Fix login')).toHaveCount(0)
  await page.getByRole('button', { name: 'Trust this device' }).click()
  await expect(page.getByRole('heading', { name: 'Check the code' })).toBeVisible()
  await expect.poll(() => service.view().trustRequest?.label).toBe('iPhone · Safari')
  const req = service.view().trustRequest!
  await expect(page.locator('.code')).toHaveText(`${req.code.slice(0, 3)} ${req.code.slice(3)}`)
  await page.screenshot({ path: join(SCREENS, 'remote-web-trust.png') })
  await service.answerTrust(req.id, true)
  // The server's word that it was approved is not enough: the person says so here too, and until then nothing is read.
  await expect(page.getByRole('heading', { name: 'Did you approve it there?' })).toBeVisible()
  await expect(page.getByText('Fix login')).toHaveCount(0)
  await page.getByRole('button', { name: 'Yes, I approved it there' }).click()
  await expect(page.getByRole('heading', { name: 'Trusted' })).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByText('Sharing')).toBeVisible()
})

test('the session list shows each session with its status, sorted by what needs attention', async () => {
  const titles = page.locator('.session-title')
  await expect(titles).toHaveText(['Asset pipeline cleanup', 'Retry failed webhooks', 'Fix login'])
  await expect(page.locator('.session').first()).toContainText('Needs you')
  await expect(page.locator('.session').first()).toContainText('Wants to run: pnpm test')
  await expect(page.getByRole('button', { name: 'Needs you 1' })).toBeVisible()
  await page.screenshot({ path: join(SCREENS, 'remote-web-sessions.png') })
  await page.getByRole('button', { name: 'Working 1' }).click()
  await expect(titles).toHaveText(['Retry failed webhooks'])
  await page.getByRole('button', { name: 'Working 1' }).click()
  await expect(titles).toHaveCount(3)
})

test('a chat opens at its newest message, loads older ones on scrolling up, and shows new ones as they arrive', async () => {
  await page.getByText('Fix login').click()
  await expect(page.getByText('Answer 60.')).toBeVisible()
  await page.screenshot({ path: join(SCREENS, 'remote-web-chat.png') })
  // Only a window of the chat is in the page, however long it is.
  expect(await page.locator('.msg').count()).toBeLessThan(60)
  await expect(page.getByText('question 1', { exact: true })).toHaveCount(0)

  // Scrolling up fetches page after page until the start.
  const scroller = page.locator('.chat-scroll')
  await expect.poll(async () => {
    await scroller.evaluate((el) => { (el as unknown as { scrollTop: number }).scrollTop = 0 })
    return page.getByText('question 1', { exact: true }).count()
  }, { timeout: 30_000 }).toBe(1)
  await expect(page.getByText('This is where the chat starts.')).toBeVisible()

  // Scrolled up, a new message doesn't move the view; it offers a way down.
  await appendFile(transcript, line('user', 'one more thing') + line('assistant', 'Fresh reply from the agent.'))
  snap = { ...snap, sessions: snap.sessions.map((s) => (s.id === 's_1' ? { ...s, lastActivityAt: Date.now() } : s)) }
  for (const cb of [...snapListeners]) cb()
  await page.getByRole('button', { name: 'New messages' }).click()
  await expect(page.getByText('Fresh reply from the agent.')).toBeVisible()
  await page.getByRole('link', { name: 'All sessions' }).click()
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible()
})

test('after a reload the device is still signed in and still trusted, and reads again', async () => {
  await page.reload()
  await expect(page.getByText('Sharing')).toBeVisible()
  await page.getByText('Fix login').click()
  await expect(page.getByText('Fresh reply from the agent.')).toBeVisible()
})

test('on a wide screen the list and the chat sit side by side', async () => {
  await page.setViewportSize({ width: 1280, height: 820 })
  await expect(page.locator('.side .session-title')).toHaveCount(3)
  await expect(page.locator('.main').getByText('Fresh reply from the agent.')).toBeVisible()
  await page.screenshot({ path: join(SCREENS, 'remote-web-wide.png') })
  await page.setViewportSize({ width: 390, height: 844 })
})

test('an agent reply with HTML in it is shown as text and runs nothing', async () => {
  await appendFile(transcript, line('assistant', 'Look: <img src=x onerror="window.hacked=1"> and <script>window.hacked=2</script> **bold**'))
  snap = { ...snap, sessions: snap.sessions.map((s) => (s.id === 's_1' ? { ...s, lastActivityAt: Date.now() + 1 } : s)) }
  for (const cb of [...snapListeners]) cb()
  await expect(page.getByText('<img src=x onerror=')).toBeVisible()
  expect(await page.evaluate('window.hacked')).toBeUndefined()
  expect(await page.locator('.msg img, .msg script').count()).toBe(0)
})

test('a message written on the phone reaches the session and shows in the chat', async () => {
  const box = page.getByRole('textbox', { name: 'Message Claude' })
  const send = page.getByRole('button', { name: 'Send' })
  await expect(send).toBeDisabled()
  await box.fill('please also add tests')
  await page.screenshot({ path: join(SCREENS, 'remote-web-compose.png') })
  await send.click()
  await expect.poll(() => did).toEqual([['send', 's_1', 'please also add tests']])
  await expect(page.locator('.msg.user').getByText('please also add tests')).toBeVisible()
  await expect(box).toHaveValue('')
  // The session is working now: nothing more can be sent until it is done.
  await expect(page.getByText('Claude is working. You can send when it is done.')).toBeVisible()
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect.poll(() => did.at(-1)).toEqual(['stop', 's_1'])
  did.pop()
  await box.fill('and one more')
  await expect(send).toBeDisabled()
  await box.fill('')
  setSessions((x) => (x.id === 's_1' ? { ...x, status: 'unread' } : x))
  await expect(page.getByText('Claude is working.')).toHaveCount(0)
})

test('what the computer refuses is said in its words', async () => {
  // The session started working on the computer a moment before Send was tapped.
  const box = page.getByRole('textbox', { name: 'Message Claude' })
  await box.fill('are you there?')
  snap = { ...snap, sessions: snap.sessions.map((x) => (x.id === 's_1' ? { ...x, status: 'working' as const } : x)) }
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByRole('alert')).toHaveText('Fix login is busy (working); wait for it first.')
  // What was written is kept.
  await expect(box).toHaveValue('are you there?')
  await box.fill('')
  setSessions((x) => (x.id === 's_1' ? { ...x, status: 'unread' } : x))
  expect(did).toHaveLength(1)
})

test('a permission prompt shows what the terminal shows, and the keys that answer it', async () => {
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByText('Asset pipeline cleanup').click()
  await expect(page.getByText('It is asking for permission.')).toBeVisible()
  await expect(page.locator('.screen')).toContainText('Do you want to proceed?')
  await page.screenshot({ path: join(SCREENS, 'remote-web-permission.png') })
  // The prompt's choices are buttons with their words; a reply can be typed where the prompt asks for one.
  await expect(page.getByRole('button', { name: "Yes, and don't ask again for pnpm test" })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Type a reply' })).toBeVisible()
  // The terminal moved on since it was read: nothing is pressed, and the new screen is shown.
  const first = prompt
  prompt = first.replace('pnpm test\n', 'rm -rf build\n')
  await page.getByRole('button', { name: 'Yes', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText('The terminal shows something else now. Read it, then answer.')
  await expect(page.locator('.screen')).toContainText('rm -rf build')
  expect(did.some((d) => (d as unknown[])[0] === 'press')).toBe(false)
  await page.screenshot({ path: join(SCREENS, 'remote-web-permission-changed.png') })
  await page.getByRole('button', { name: 'Yes', exact: true }).click()
  await expect.poll(() => did.at(-1)).toEqual(['press', 's_3', [{ keys: ['1'] }]])
  // Answered: the session works on, and the message box is back.
  await expect(page.getByRole('textbox', { name: 'Message Claude' })).toBeVisible()
})

test('a question with choices is answered with buttons', async () => {
  questions = join(dir, 'questions.jsonl')
  const ask = { type: 'tool_use', id: 'toolu_q1', name: 'AskUserQuestion', input: { questions: [
    { question: 'Which database should the tests use?', header: 'Database', multiSelect: false, options: [{ label: 'SQLite', description: 'In memory, fast' }, { label: 'Postgres', description: 'Like production' }] },
    { question: 'Which suites should run?', header: 'Suites', multiSelect: true, options: [{ label: 'Unit' }, { label: 'End to end' }, { label: 'Lint' }] }
  ] } }
  await writeFile(questions, line('user', 'set up the tests') + `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Two things to settle first.' }, ask] } })}\n`)
  snap = { ...snap, sessions: [...snap.sessions, session('s_4', 'Test setup', { status: 'needs_you', needsInput: 'question', lastMessage: 'Two things to settle first.' })] }
  for (const cb of [...snapListeners]) cb()
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByText('Test setup').click()
  await expect(page.getByText('Question 1 of 2 · Database')).toBeVisible()
  const next = page.getByRole('button', { name: 'Next' })
  await expect(next).toBeDisabled()
  await page.getByRole('radio', { name: /Postgres/ }).click()
  await expect(page.getByText('Two things to settle first.')).toBeVisible()
  await expect(page.getByText('Asked: Which database should the tests use?')).toBeVisible()
  await page.screenshot({ path: join(SCREENS, 'remote-web-question.png') })
  await next.click()
  await expect(page.getByText('Which suites should run?')).toBeVisible()
  await page.getByRole('checkbox', { name: 'Unit' }).click()
  await page.getByRole('checkbox', { name: 'Something else' }).click()
  await page.getByRole('textbox', { name: 'Your answer' }).fill('the smoke test')
  await page.getByRole('button', { name: 'Send answer' }).click()
  await expect.poll(() => did.at(-1)).toEqual(['press', 's_4', [
    { keys: ['2'] },
    { keys: ['1'] }, { keys: ['4'] }, { text: 'the smoke test' }, { keys: ['Enter'] }, { keys: ['Enter'] },
    { keys: ['Enter'] }
  ]])
  await expect(page.getByRole('textbox', { name: 'Message Claude' })).toBeVisible()
  snap = { ...snap, sessions: snap.sessions.filter((x) => x.id !== 's_4') }
  for (const cb of [...snapListeners]) cb()
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByText('Fix login').click()
  await expect(page.getByText('please also add tests')).toBeVisible()
})

test('a session is started from the phone and opens when it is there', async () => {
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByRole('link', { name: 'New session on Studio Mac' }).click()
  await expect(page.getByRole('heading', { name: 'New session' })).toBeVisible()
  const start = page.getByRole('button', { name: 'Start session' })
  await expect(start).toBeDisabled()
  await expect(page.getByLabel('Folder')).toHaveValue('sp_1')
  await page.getByLabel('Title').fill('Add rate limits')
  await page.getByLabel('First message').fill('Limit logins to five a minute.')
  await page.getByRole('radio', { name: 'Codex' }).click()
  await page.screenshot({ path: join(SCREENS, 'remote-web-new-session.png') })
  await start.click()
  await expect.poll(() => did.at(-1)).toEqual(['start', 'sp_1', 'Add rate limits', 'Limit logins to five a minute.', 'codex'])
  await expect(page.getByRole('heading', { name: 'Add rate limits' })).toBeVisible()
  snap = { ...snap, sessions: snap.sessions.filter((x) => x.id !== 's_5') }
  for (const cb of [...snapListeners]) cb()
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByText('Fix login').click()
})

test('notifications: turned on with a tap, sent sealed, and opened by the service worker into words', async () => {
  await context.grantPermissions(['notifications'], { origin: url })
  const cdp = await context.newCDPSession(page)
  const registrations: { registrationId: string }[] = []
  cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => { registrations.push(...e.registrations) })
  await cdp.send('ServiceWorker.enable')
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByRole('link', { name: 'Settings' }).click()
  // The browser's push service isn't there in a test: its answer is made up; everything after it is real.
  await page.evaluate(`(() => {
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', toJSON: () => ({ keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } }), unsubscribe: async () => { held = null; return true } }
    let held = null
    PushManager.prototype.subscribe = async () => (held = sub)
    PushManager.prototype.getSubscription = async () => held
  })()`)
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.getByText('This device is told when a session needs you')).toBeVisible()
  const deviceId = service.view().devices[0].id
  await expect.poll(() => remote.db.push(deviceId)?.kinds).toEqual(['needs'])
  await page.screenshot({ path: join(SCREENS, 'remote-web-notifications.png') })

  // A session starts to need the person: the server passes on a push it can't read.
  setSessions((x) => (x.id === 's_2' ? { ...x, status: 'needs_you', needsInput: 'permission' } : x))
  await expect.poll(() => pushed.length, { timeout: 10_000 }).toBe(1)
  expect(pushed[0].endpoint).toBe('https://fcm.googleapis.com/fcm/send/test-device')
  expect(pushed[0].payload).not.toMatch(/webhooks|permission/)

  // Delivered to the service worker, it becomes a notification with the session's name.
  await expect.poll(() => registrations.length).toBeGreaterThan(0)
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: url, registrationId: registrations[0].registrationId, data: pushed[0].payload })
  const shown = (): Promise<unknown> => page.evaluate(`navigator.serviceWorker.ready.then((r) => r.getNotifications()).then((list) => list.map((n) => [n.title, n.body, n.data.url]))`)
  await expect.poll(shown, { timeout: 10_000 }).toEqual([['Retry failed webhooks', 'Is asking for permission', `/c/${remote.db.computers()[0].id}/s_2`]])
  // One that can't be opened still shows, without words.
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: url, registrationId: registrations[0].registrationId, data: '{"computer":"x","n":1,"sealed":"junk"}' })
  await expect.poll(async () => (await shown() as unknown[]).length).toBe(2)

  await page.getByRole('checkbox', { name: 'Also when a session finishes' }).check()
  await expect.poll(() => remote.db.push(deviceId)?.kinds).toEqual(['needs', 'done'])
  await page.getByRole('button', { name: 'Turn off notifications' }).click()
  await expect.poll(() => remote.db.push(deviceId)).toBeUndefined()
  setSessions((x) => (x.id === 's_2' ? { ...x, status: 'working', needsInput: undefined } : x))
  await page.getByRole('link', { name: 'All sessions' }).click()
  await page.getByText('Fix login').click()
})

test('a browser that is not signed in gets the sign-in page and no data', async () => {
  const other = await browser.newContext()
  const p = await other.newPage()
  await p.goto(`${url}/`)
  await expect(p.getByRole('button', { name: 'Sign in with a passkey' })).toBeVisible()
  await expect(p.getByText('Studio Mac')).toHaveCount(0)
  await other.close()
})

test('removing the device on the computer takes its access away at once', async () => {
  await service.removeDevice(service.view().devices[0].id)
  await expect(page.getByText("This device isn't trusted by that computer.")).toBeVisible()
  await page.getByRole('link', { name: 'All sessions' }).click()
  await expect(page.getByText('Not trusted yet')).toBeVisible()
  await expect(page.locator('.session-title')).toHaveCount(0)
})

test('turning Remote off shows the computer as off', async () => {
  await service.setOn(false)
  await expect(page.getByText('Remote is off there')).toBeVisible()
})

test('a computer is removed from the website: the server forgets it and what it stored', async () => {
  await page.goto(`${url}/devices`)
  await page.getByRole('button', { name: 'Remove Studio Mac' }).click()
  await page.getByRole('button', { name: 'Keep' }).click()
  expect(remote.db.computers()).toHaveLength(1)
  await page.getByRole('button', { name: 'Remove Studio Mac' }).click()
  await page.getByRole('button', { name: 'Delete Studio Mac' }).click()
  await expect(page.getByText('No computer is linked yet.')).toBeVisible()
  expect(remote.db.computers()).toEqual([])
})
