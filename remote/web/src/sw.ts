import { unseal, unwrapContentKey, verify } from '@shared/remote/crypto'
import { keyContext, keyGrantFields, notifyContext, type PushPayload, type RemoteNotice } from '@shared/remote/protocol'
import { loadDevice } from './device'

/**
 * The website's service worker: it is here for notifications only. A push carries a notice sealed on the computer
 * and that computer's content key wrapped for this device; both are opened here with the device's own keys, so
 * neither the server nor the push service can read what the notification says.
 */

interface WindowClient { url: string; focus(): Promise<unknown>; postMessage(m: unknown): void }
interface Worker {
  addEventListener(type: string, cb: (e: never) => void): void
  skipWaiting(): Promise<void>
  registration: { showNotification(title: string, options: { body: string; tag: string; icon: string; data: unknown }): Promise<void> }
  clients: { claim(): Promise<void>; matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<WindowClient[]>; openWindow(url: string): Promise<unknown> }
}
interface Waits { waitUntil(p: Promise<unknown>): void }
const sw = self as unknown as Worker

async function open(p: PushPayload): Promise<{ title: string; body: string; tag: string; url: string } | null> {
  const device = await loadDevice()
  const pin = device?.pins[p.computer]
  if (!device || !pin || p.grant?.device !== device.id) return null
  // The key must come from the computer this device compared codes with, as on the page.
  if (!(await verify(pin, keyGrantFields(p.computer, device.id, p.grant.wrapped), p.grant.signature))) return null
  const key = await unwrapContentKey(device.agree.privateKey, p.grant.wrapped, keyContext(p.computer, device.id))
  const n = JSON.parse(await unseal(key, notifyContext(p.computer, p.n), p.sealed)) as RemoteNotice
  if (typeof n.title !== 'string' || typeof n.text !== 'string' || typeof n.session !== 'string') return null
  return { title: n.title.slice(0, 120), body: n.text.slice(0, 300), tag: `${p.computer}/${n.session}`, url: `/c/${encodeURIComponent(p.computer)}/${encodeURIComponent(n.session)}` }
}

sw.addEventListener('install', () => { void sw.skipWaiting() })
sw.addEventListener('activate', (e: Waits) => e.waitUntil(sw.clients.claim()))

sw.addEventListener('push', (e: Waits & { data: { json(): unknown } | null }) => {
  e.waitUntil((async () => {
    // A push must always show something (the browser insists); what can't be opened is shown without its words.
    let shown = { title: 'Pitwall', body: 'A session has news for you.', tag: 'pitwall', url: '/' }
    try { shown = (await open(e.data?.json() as PushPayload)) ?? shown } catch { /* shown as it is */ }
    await sw.registration.showNotification(shown.title, { body: shown.body, tag: shown.tag, icon: '/icon-192.png', data: { url: shown.url } })
  })())
})

sw.addEventListener('notificationclick', (e: Waits & { notification: { close(): void; data?: { url?: unknown } } }) => {
  e.notification.close()
  const url = typeof e.notification.data?.url === 'string' && e.notification.data.url.startsWith('/') ? e.notification.data.url : '/'
  e.waitUntil((async () => {
    const [page] = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })
    if (!page) { await sw.clients.openWindow(url); return }
    await page.focus()
    page.postMessage({ t: 'open', url })
  })())
})
