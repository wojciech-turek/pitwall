import { deviceIdOf, exportPublic, generateAgreementKey, generateSigningKey, type KeyPair } from '@shared/remote/crypto'
import type { SealedMessage } from '@shared/remote/protocol'

/**
 * This browser's keys and its cache of sealed chats, in IndexedDB. The private keys are made non-extractable: the
 * page can sign and open with them, but nothing can read them out, not even this code.
 */
export interface Device {
  id: string; sign: KeyPair; agree: KeyPair; signPublic: string; agreementPublic: string
  /** The public key of each computer that trusted this device, as seen when the codes were compared. */
  pins: Record<string, string>
}

interface CachedMessage extends SealedMessage { chat: string; computer: string }

let opened: Promise<IDBDatabase> | null = null

function db(): Promise<IDBDatabase> {
  opened ??= new Promise((done, fail) => {
    const req = indexedDB.open('pitwall-remote', 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('kv')
      req.result.createObjectStore('messages', { keyPath: ['chat', 'seq'] }).createIndex('computer', 'computer')
    }
    req.onsuccess = () => done(req.result)
    req.onerror = () => fail(req.error ?? new Error('This browser would not open its storage.'))
  })
  return opened
}

async function request<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db()
  return new Promise((done, fail) => {
    const req = fn(d.transaction(store, mode).objectStore(store))
    req.onsuccess = () => done(req.result)
    req.onerror = () => fail(req.error ?? new Error('Storage failed.'))
  })
}

export async function loadDevice(): Promise<Device | null> {
  return (await request<Device | undefined>('kv', 'readonly', (s) => s.get('device') as IDBRequest<Device | undefined>)) ?? null
}

export async function saveDevice(d: Device): Promise<void> {
  await request('kv', 'readwrite', (s) => s.put(d, 'device'))
}

export async function createDevice(): Promise<Device> {
  const sign = await generateSigningKey(false)
  const agree = await generateAgreementKey(false)
  const signPublic = await exportPublic(sign.publicKey)
  const agreementPublic = await exportPublic(agree.publicKey)
  const d: Device = { id: await deviceIdOf(signPublic, agreementPublic), sign, agree, signPublic, agreementPublic, pins: {} }
  await saveDevice(d)
  // Ask the browser not to clear this site's storage on its own; the keys live there.
  void navigator.storage?.persist?.().catch(() => false)
  return d
}

/** "iPhone · Safari": what Pitwall shows when this device asks to be trusted. */
export function deviceLabel(): string {
  const ua = navigator.userAgent
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux' : 'Device'
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser'
  return `${device} · ${browser}`
}

export const chatKey = (computer: string, session: string): string => `${computer}/${session}`

export async function cacheMessages(computer: string, session: string, items: SealedMessage[]): Promise<void> {
  if (!items.length) return
  const d = await db()
  const chat = chatKey(computer, session)
  await new Promise<void>((done) => {
    const tx = d.transaction('messages', 'readwrite')
    for (const m of items) tx.objectStore('messages').put({ ...m, chat, computer } satisfies CachedMessage)
    tx.oncomplete = () => done()
    tx.onerror = tx.onabort = () => done() // a cache: losing a write only costs a fetch later
  })
}

export async function cachedMessages(computer: string, session: string): Promise<SealedMessage[]> {
  const chat = chatKey(computer, session)
  const rows = await request<CachedMessage[]>('messages', 'readonly', (s) => s.getAll(IDBKeyRange.bound([chat, 0], [chat, Number.MAX_SAFE_INTEGER])) as IDBRequest<CachedMessage[]>)
    .catch(() => [] as CachedMessage[])
  return rows.map((r) => ({ seq: r.seq, at: r.at, sealed: r.sealed }))
}

/** Forgets the cached chats of one session, or of a whole computer. */
export async function dropCache(computer: string, session?: string): Promise<void> {
  const d = await db()
  await new Promise<void>((done) => {
    const tx = d.transaction('messages', 'readwrite')
    const store = tx.objectStore('messages')
    if (session) {
      const chat = chatKey(computer, session)
      store.delete(IDBKeyRange.bound([chat, 0], [chat, Number.MAX_SAFE_INTEGER]))
    } else {
      const cur = store.index('computer').openKeyCursor(IDBKeyRange.only(computer))
      cur.onsuccess = () => { const c = cur.result; if (c) { store.delete(c.primaryKey); c.continue() } }
    }
    tx.oncomplete = tx.onerror = tx.onabort = () => done()
  })
}
