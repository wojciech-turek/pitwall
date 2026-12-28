import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomic } from '../atomic'

/** A unix socket path must fit in sockaddr_un (104 bytes on macOS): a long data dir falls back to the temp dir. */
const MAX_SOCKET_PATH = 100
const PIPE_PREFIX = '\\\\.\\pipe\\'

/**
 * The key that signs session tokens: 32 random bytes made once (kept as hex, owner-only), read back after that. A new
 * one only when there is none or it is corrupt: any other read error throws, since replacing a key that is merely
 * unreadable for now would break every running session's token.
 */
export async function loadCliKey(file: string): Promise<Buffer> {
  let text: string | null = null
  try {
    text = (await readFile(file, 'utf8')).trim()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (text !== null) {
    const key = Buffer.from(text, 'hex')
    if (key.length === 32 && /^[0-9a-f]{64}$/i.test(text)) return key
  }
  const key = randomBytes(32)
  await writeFileAtomic(file, key.toString('hex'), 0o600)
  return key
}

/** What a session presents to prove it is one: it can't be made without the key. */
export function cliToken(key: Buffer, sessionId: string): string {
  return createHmac('sha256', key).update(`pitwall-cli-v1:${sessionId}`).digest('hex')
}

/**
 * Where sessions reach this Pitwall: the one place that picks the transport (the server listens on it, a session gets
 * it as PITWALL_CLI_SOCKET, the client connects to it; Node's net takes either kind).
 * - macOS: a unix socket in the data dir, owner-only.
 * - Windows (no unix socket files there): a named pipe, named after the data dir, so each data dir (the installed
 *   app's, a dev build's, a test's) and each Windows user has its own. Node makes it with Windows' default access
 *   rights: full control for the user who runs Pitwall, administrators and the system; everyone else may only read,
 *   so they can't send a request. As on macOS the token is the real check.
 */
export function cliSocketPath(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    // Paths compare whatever their case there: one data dir, one pipe.
    return `${PIPE_PREFIX}pitwall-cli-${createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16)}`
  }
  const p = join(dataDir, 'cli.sock')
  if (Buffer.byteLength(p) <= MAX_SOCKET_PATH) return p
  return join(tmpdir(), `pitwall-${createHash('sha256').update(dataDir).digest('hex').slice(0, 12)}.sock`)
}

/** True for a Windows named pipe: nothing of it is in the file system (no old socket to clear, no mode to set). */
export function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith(PIPE_PREFIX)
}
