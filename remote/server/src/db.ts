import { DatabaseSync } from 'node:sqlite'
import { HISTORY_LIMIT, type ComputerInfo, type KeyGrant, type SealedMessage, type SealedSession } from '../../../src/shared/remote/protocol'

/** A passkey of the owner, as the WebAuthn library wants it back. */
export interface Passkey { id: string; publicKey: Uint8Array<ArrayBuffer>; counter: number; transports: string[] }
export interface ComputerRow { id: string; name: string; publicKey: string; lastSeen: number }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS logins (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS computers (id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (computer TEXT NOT NULL, id TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (computer, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS messages (computer TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (computer, session, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS push (device TEXT PRIMARY KEY, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, kinds TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS grants (computer TEXT NOT NULL, device TEXT NOT NULL, grant_json TEXT NOT NULL, PRIMARY KEY (computer, device)) WITHOUT ROWID;
`

/**
 * Everything the server keeps, in one SQLite file. Sessions, messages and grants are sealed by the computers; the
 * only readable things here are a computer's name and public key.
 */
export class Db {
  private readonly db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
  }

  close(): void { this.db.close() }

  private all<T>(sql: string, ...args: (string | number | Uint8Array)[]): T[] {
    return this.db.prepare(sql).all(...args) as T[]
  }

  private run(sql: string, ...args: (string | number | Uint8Array)[]): void {
    this.db.prepare(sql).run(...args)
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN')
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  meta(key: string): string | undefined {
    return this.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0]?.value
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
  }

  // ---- The owner ----

  passkeys(): Passkey[] {
    return this.all<{ id: string; public_key: Uint8Array; counter: number; transports: string }>('SELECT * FROM passkeys')
      .map((r) => ({ id: r.id, publicKey: new Uint8Array(r.public_key), counter: r.counter, transports: JSON.parse(r.transports) as string[] }))
  }

  addPasskey(p: Passkey): void {
    this.run('INSERT INTO passkeys (id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?)',
      p.id, p.publicKey, p.counter, JSON.stringify(p.transports), Date.now())
  }

  setPasskeyCounter(id: string, counter: number): void {
    this.run('UPDATE passkeys SET counter = ? WHERE id = ?', counter, id)
  }

  addLogin(tokenHash: string, expiresAt: number): void {
    this.run('DELETE FROM logins WHERE expires_at < ?', Date.now())
    this.run('INSERT INTO logins (token_hash, expires_at) VALUES (?, ?)', tokenHash, expiresAt)
  }

  loginValid(tokenHash: string): boolean {
    return this.all('SELECT 1 FROM logins WHERE token_hash = ? AND expires_at > ?', tokenHash, Date.now()).length > 0
  }

  removeAllLogins(): void {
    this.run('DELETE FROM logins')
  }

  removeLogin(tokenHash: string): void {
    this.run('DELETE FROM logins WHERE token_hash = ?', tokenHash)
  }

  // ---- Web push ----

  setPush(device: string, sub: { endpoint: string; p256dh: string; auth: string }, kinds: string[]): void {
    this.run('INSERT INTO push (device, endpoint, p256dh, auth, kinds, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (device) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, kinds = excluded.kinds',
      device, sub.endpoint, sub.p256dh, sub.auth, kinds.join(','), Date.now())
  }

  removePush(device: string): void {
    this.run('DELETE FROM push WHERE device = ?', device)
  }

  push(device: string): { endpoint: string; p256dh: string; auth: string; kinds: string[] } | undefined {
    const r = this.all<{ endpoint: string; p256dh: string; auth: string; kinds: string }>('SELECT * FROM push WHERE device = ?', device)[0]
    return r && { endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth, kinds: r.kinds.split(',').filter(Boolean) }
  }

  // ---- Computers ----

  computers(): ComputerRow[] {
    return this.all<{ id: string; name: string; public_key: string; last_seen: number }>('SELECT * FROM computers ORDER BY created_at')
      .map((r) => ({ id: r.id, name: r.name, publicKey: r.public_key, lastSeen: r.last_seen }))
  }

  computer(id: string): ComputerRow | undefined {
    return this.computers().find((c) => c.id === id)
  }

  /** Linking a key that is already linked gives the same computer (and its new name). */
  addComputer(id: string, name: string, publicKey: string): string {
    const had = this.all<{ id: string }>('SELECT id FROM computers WHERE public_key = ?', publicKey)[0]
    if (had) {
      this.run('UPDATE computers SET name = ? WHERE id = ?', name, had.id)
      return had.id
    }
    this.run('INSERT INTO computers (id, name, public_key, created_at, last_seen) VALUES (?, ?, ?, ?, ?)', id, name, publicKey, Date.now(), Date.now())
    return id
  }

  touchComputer(id: string): void {
    this.run('UPDATE computers SET last_seen = ? WHERE id = ?', Date.now(), id)
  }

  removeComputer(id: string): void {
    this.tx(() => {
      this.wipe(id)
      this.run('DELETE FROM grants WHERE computer = ?', id)
      this.run('DELETE FROM computers WHERE id = ?', id)
    })
  }

  /** Deletes a computer's sessions and messages; it stays linked and keeps its trusted devices. */
  wipe(computer: string): void {
    this.run('DELETE FROM messages WHERE computer = ?', computer)
    this.run('DELETE FROM sessions WHERE computer = ?', computer)
  }

  // ---- What computers store ----

  sessions(computer: string): SealedSession[] {
    return this.all<SealedSession>('SELECT id, sealed FROM sessions WHERE computer = ? ORDER BY id', computer)
  }

  /** The computer's sessions become exactly these; the messages of any other are deleted. */
  setSessions(computer: string, sessions: SealedSession[]): void {
    this.tx(() => {
      const keep = new Set(sessions.map((s) => s.id))
      for (const old of this.sessions(computer)) {
        if (keep.has(old.id)) continue
        this.run('DELETE FROM messages WHERE computer = ? AND session = ?', computer, old.id)
        this.run('DELETE FROM sessions WHERE computer = ? AND id = ?', computer, old.id)
      }
      for (const s of sessions) this.putSession(computer, s)
    })
  }

  putSession(computer: string, s: SealedSession): void {
    this.run('INSERT INTO sessions (computer, id, sealed) VALUES (?, ?, ?) ON CONFLICT (computer, id) DO UPDATE SET sealed = excluded.sealed', computer, s.id, s.sealed)
  }

  hasSession(computer: string, session: string): boolean {
    return this.all('SELECT 1 FROM sessions WHERE computer = ? AND id = ?', computer, session).length > 0
  }

  /** Adds messages (`reset`: in place of those held) and keeps only the newest HISTORY_LIMIT of the session. */
  addMessages(computer: string, session: string, items: SealedMessage[], reset = false): void {
    this.tx(() => {
      if (reset) this.run('DELETE FROM messages WHERE computer = ? AND session = ?', computer, session)
      for (const m of items) {
        this.run('INSERT OR REPLACE INTO messages (computer, session, seq, at, sealed) VALUES (?, ?, ?, ?, ?)', computer, session, m.seq, m.at, m.sealed)
      }
      const cut = this.all<{ seq: number }>('SELECT seq FROM messages WHERE computer = ? AND session = ? ORDER BY seq DESC LIMIT 1 OFFSET ?', computer, session, HISTORY_LIMIT)[0]
      if (cut) this.run('DELETE FROM messages WHERE computer = ? AND session = ? AND seq <= ?', computer, session, cut.seq)
    })
  }

  /** Up to `limit` messages older than `before` (or the newest), oldest first, and whether older ones remain. */
  history(computer: string, session: string, before: number | undefined, limit: number): { items: SealedMessage[]; more: boolean } {
    const rows = this.all<SealedMessage>(
      'SELECT seq, at, sealed FROM messages WHERE computer = ? AND session = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
      computer, session, before ?? Number.MAX_SAFE_INTEGER, limit + 1
    )
    const more = rows.length > limit
    return { items: rows.slice(0, limit).reverse(), more }
  }

  /** The last order number stored for each of a computer's sessions. */
  stored(computer: string): Record<string, number> {
    const out: Record<string, number> = {}
    for (const r of this.all<{ session: string; seq: number }>('SELECT session, MAX(seq) AS seq FROM messages WHERE computer = ? GROUP BY session', computer)) out[r.session] = r.seq
    return out
  }

  grants(computer: string): KeyGrant[] {
    return this.all<{ grant_json: string }>('SELECT grant_json FROM grants WHERE computer = ?', computer).map((r) => JSON.parse(r.grant_json) as KeyGrant)
  }

  setGrants(computer: string, grants: KeyGrant[]): void {
    this.tx(() => {
      this.run('DELETE FROM grants WHERE computer = ?', computer)
      for (const g of grants) this.run('INSERT INTO grants (computer, device, grant_json) VALUES (?, ?, ?)', computer, g.device, JSON.stringify(g))
    })
  }

  /** The grant each computer has published for a device. */
  grantsFor(device: string): Record<string, KeyGrant> {
    const out: Record<string, KeyGrant> = {}
    for (const r of this.all<{ computer: string; grant_json: string }>('SELECT computer, grant_json FROM grants WHERE device = ?', device)) out[r.computer] = JSON.parse(r.grant_json) as KeyGrant
    return out
  }
}

export function computerInfo(c: ComputerRow, online: boolean): ComputerInfo {
  return { id: c.id, name: c.name, online, lastSeen: c.lastSeen, publicKey: c.publicKey }
}
