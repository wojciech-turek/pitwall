/**
 * The cryptography of Pitwall Remote, on WebCrypto only, so the same code runs in Pitwall's main process, on the
 * server (which only verifies signatures) and in the browser.
 *
 * - Computers and devices sign with ECDSA P-256. A device's keys are made non-extractable in the browser.
 * - Everything a computer uploads is sealed with its content key (AES-256-GCM). The server never has that key.
 * - A device gets the content key wrapped for its agreement key (ECDH P-256, HKDF, AES-GCM).
 * - Trusting a device compares a six-digit code on both screens; see trustCommit and trustCode.
 */

const subtle = globalThis.crypto.subtle
const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder()

type Bytes = Uint8Array<ArrayBuffer>
export interface KeyPair { publicKey: CryptoKey; privateKey: CryptoKey }

export function randomBytes(n: number): Bytes {
  return globalThis.crypto.getRandomValues(new Uint8Array(n))
}

/** base64url without padding. */
export function b64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function unb64(text: string): Bytes {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

/** Fields joined so that no two different lists give the same bytes (each is prefixed with its length). */
function framed(fields: string[]): Bytes {
  return concat(...fields.flatMap((f) => { const b = utf8.encode(f); return [utf8.encode(`${b.length}:`), b] }))
}

export async function sha256(data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await subtle.digest('SHA-256', data as Bytes))
}

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const

export function generateSigningKey(extractable: boolean): Promise<KeyPair> {
  return subtle.generateKey(ECDSA, extractable, ['sign', 'verify'])
}

export function generateAgreementKey(extractable: boolean): Promise<KeyPair> {
  return subtle.generateKey(ECDH, extractable, ['deriveBits'])
}

/** A public key as text: the raw curve point, base64url. */
export async function exportPublic(key: CryptoKey): Promise<string> {
  return b64(new Uint8Array(await subtle.exportKey('raw', key)))
}

export async function exportPrivate(key: CryptoKey): Promise<string> {
  return b64(new Uint8Array(await subtle.exportKey('pkcs8', key)))
}

export function importSigningPrivate(pkcs8: string): Promise<CryptoKey> {
  return subtle.importKey('pkcs8', unb64(pkcs8), ECDSA, false, ['sign'])
}

export async function sign(key: CryptoKey, fields: string[]): Promise<string> {
  return b64(new Uint8Array(await subtle.sign(SIGN, key, framed(fields))))
}

/** False for a bad signature and for a key or signature that isn't even well formed. */
export async function verify(publicKey: string, fields: string[], signature: string): Promise<boolean> {
  try {
    const key = await subtle.importKey('raw', unb64(publicKey), ECDSA, false, ['verify'])
    return await subtle.verify(SIGN, key, unb64(signature), framed(fields))
  } catch {
    return false
  }
}

const AES = { name: 'AES-GCM', length: 256 } as const

export function newContentKey(): Promise<CryptoKey> {
  return subtle.generateKey(AES, true, ['encrypt', 'decrypt'])
}

export async function exportContentKey(key: CryptoKey): Promise<string> {
  return b64(new Uint8Array(await subtle.exportKey('raw', key)))
}

export function importContentKey(raw: string): Promise<CryptoKey> {
  return subtle.importKey('raw', unb64(raw), AES, true, ['encrypt', 'decrypt'])
}

/**
 * Text sealed with a content key. `context` says what the text is and where it belongs (computer, session, order
 * number): a sealed text moved anywhere else doesn't open.
 */
export async function seal(key: CryptoKey, context: string[], text: string): Promise<string> {
  const iv = randomBytes(12)
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: framed(context) }, key, utf8.encode(text))
  return b64(concat(iv, new Uint8Array(ct)))
}

/** Throws when the text was changed, sealed with another key, or moved from where it was sealed for. */
export async function unseal(key: CryptoKey, context: string[], sealed: string): Promise<string> {
  const raw = unb64(sealed)
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: framed(context) }, key, raw.subarray(12))
  return fromUtf8.decode(pt)
}

async function wrappingKey(own: CryptoKey, other: CryptoKey, context: string[], usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: other }, own, 256)
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8.encode('pitwall-remote wrap v1'), info: framed(context) },
    hkdf, AES, false, [usage]
  )
}

/** A content key that only the holder of the device's agreement key can open. */
export interface WrappedKey { epk: string; iv: string; ct: string }

export async function wrapContentKey(contentKey: CryptoKey, deviceAgreementPublic: string, context: string[]): Promise<WrappedKey> {
  const device = await subtle.importKey('raw', unb64(deviceAgreementPublic), ECDH, false, [])
  const eph = await generateAgreementKey(false)
  const kek = await wrappingKey(eph.privateKey, device, context, 'encrypt')
  const iv = randomBytes(12)
  const raw = await subtle.exportKey('raw', contentKey)
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: framed(context) }, kek, raw)
  return { epk: await exportPublic(eph.publicKey), iv: b64(iv), ct: b64(new Uint8Array(ct)) }
}

/** The content key, not extractable: a page script can use it but can't read it out. */
export async function unwrapContentKey(deviceAgreementPrivate: CryptoKey, wrapped: WrappedKey, context: string[]): Promise<CryptoKey> {
  const epk = await subtle.importKey('raw', unb64(wrapped.epk), ECDH, false, [])
  const kek = await wrappingKey(deviceAgreementPrivate, epk, context, 'decrypt')
  const raw = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(wrapped.iv), additionalData: framed(context) }, kek, unb64(wrapped.ct))
  return subtle.importKey('raw', raw, AES, false, ['encrypt', 'decrypt'])
}

/** A device's id: derived from its public keys, so a computer can check it. */
export async function deviceIdOf(signPublic: string, agreementPublic: string): Promise<string> {
  return b64((await sha256(framed(['pitwall-remote device', signPublic, agreementPublic]))).subarray(0, 12))
}

/** What a device shows a computer about itself when it asks to be trusted. */
export interface DeviceCard { signPublic: string; agreementPublic: string; label: string }

/**
 * The device's promise of its card, sent before the computer's nonce is known. With a six-digit code, a server in
 * the middle could otherwise try key after key until the codes matched; having to commit first, it gets one guess.
 */
export async function trustCommit(card: DeviceCard, deviceNonce: string): Promise<string> {
  return b64(await sha256(framed(['pitwall-remote commit', card.signPublic, card.agreementPublic, card.label, deviceNonce])))
}

/** The six digits both screens show. Each side works them out from the keys it saw itself. */
export async function trustCode(computerPublic: string, card: DeviceCard, computerNonce: string, deviceNonce: string): Promise<string> {
  const h = await sha256(framed(['pitwall-remote code', computerPublic, card.signPublic, card.agreementPublic, card.label, computerNonce, deviceNonce]))
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0
  return String(n % 1_000_000).padStart(6, '0')
}
