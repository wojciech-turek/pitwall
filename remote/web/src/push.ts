import { create } from 'zustand'
import type { NotifyKind } from '@shared/remote/protocol'
import { sendToServer, useRemote } from './client'

/**
 * Notifications on this device, by web push. On an iPhone they exist only for the site added to the Home Screen.
 * Turning them on needs a tap (the browser asks for permission), so nothing here asks by itself.
 */

export type PushState = 'unsupported' | 'needs-home-screen' | 'off' | 'on' | 'denied'
interface State { state: PushState; whenDone: boolean; busy: boolean; error: string }

const DONE_KEY = 'pitwall-remote-notify-done'
const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

export const usePush = create<State>(() => ({
  state: supported ? 'off' : isIos ? 'needs-home-screen' : 'unsupported', whenDone: localStorage.getItem(DONE_KEY) === '1', busy: false, error: ''
}))

let registration: ServiceWorkerRegistration | null = null
let started = false

const keyBytes = (b64url: string): Uint8Array<ArrayBuffer> => {
  const text = atob(b64url.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(new ArrayBuffer(text.length))
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
  return out
}

/** Tells the server this device's subscription (again after every connect: it is the server's only copy). */
async function sync(): Promise<void> {
  const sub = await registration?.pushManager.getSubscription()
  const keys = sub?.toJSON().keys
  if (!sub || !keys?.p256dh || !keys.auth || usePush.getState().state !== 'on') return
  const kinds: NotifyKind[] = usePush.getState().whenDone ? ['needs', 'done'] : ['needs']
  sendToServer({ t: 'push', subscription: { endpoint: sub.endpoint, p256dh: keys.p256dh, auth: keys.auth }, kinds })
}

export async function startPush(onOpen: (url: string) => void): Promise<void> {
  if (!supported || started) return
  started = true
  try {
    registration = await navigator.serviceWorker.register('/sw.js')
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = e.data as { t?: unknown; url?: unknown }
      if (m?.t === 'open' && typeof m.url === 'string' && m.url.startsWith('/')) onOpen(m.url)
    })
    await refreshPush()
  } catch {
    usePush.setState({ state: 'unsupported' })
  }
  // The device has proved its key on this connection: only then does the server take its subscription.
  useRemote.subscribe((s, before) => { if (s.deviceProved && !before.deviceProved) void sync() })
  if (useRemote.getState().deviceProved) void sync()
}

/** Looks again at what the browser allows: the person may have changed it in the device's settings since. */
export async function refreshPush(): Promise<void> {
  if (!registration) return
  const sub = await registration.pushManager.getSubscription()
  usePush.setState({ state: Notification.permission === 'denied' ? 'denied' : sub && Notification.permission === 'granted' ? 'on' : 'off' })
}

export async function enablePush(): Promise<void> {
  const key = useRemote.getState().pushKey
  if (!registration || !key) return
  usePush.setState({ busy: true, error: '' })
  try {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') { usePush.setState({ state: permission === 'denied' ? 'denied' : 'off', busy: false }); return }
    if (!(await registration.pushManager.getSubscription())) await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
    usePush.setState({ state: 'on', busy: false })
    await sync()
  } catch (e) {
    usePush.setState({ busy: false, error: e instanceof Error && e.message ? e.message : 'Notifications could not be turned on.' })
  }
}

export async function disablePush(): Promise<void> {
  usePush.setState({ busy: true, error: '' })
  try { await (await registration?.pushManager.getSubscription())?.unsubscribe() } catch { /* the server forgets it all the same */ }
  sendToServer({ t: 'push', subscription: null })
  usePush.setState({ state: 'off', busy: false })
}

export function setWhenDone(on: boolean): void {
  localStorage.setItem(DONE_KEY, on ? '1' : '0')
  usePush.setState({ whenDone: on })
  void sync()
}
