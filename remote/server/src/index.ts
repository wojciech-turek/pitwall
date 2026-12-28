import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRemoteServer } from './app'

/**
 * The Pitwall Remote server: one program that serves the website, holds the live connections and keeps sealed chats
 * in one SQLite file. Run it behind a reverse proxy that does HTTPS (Caddy).
 *
 *   PITWALL_REMOTE_ORIGIN  the website's address, e.g. https://remote.example.com (required)
 *   PITWALL_REMOTE_DATA    folder for the database (default ./data)
 *   PITWALL_REMOTE_PORT    port to listen on, on this machine only (default 8787)
 */
const origin = process.env.PITWALL_REMOTE_ORIGIN
if (!origin) {
  console.error('Set PITWALL_REMOTE_ORIGIN to the address of the website, e.g. https://remote.example.com')
  process.exit(1)
}
const dataDir = resolve(process.env.PITWALL_REMOTE_DATA ?? 'data')
const port = Number(process.env.PITWALL_REMOTE_PORT ?? 8787)
mkdirSync(dataDir, { recursive: true, mode: 0o700 })

const remote = createRemoteServer({
  dbFile: join(dataDir, 'remote.db'),
  origin,
  webDir: join(dirname(process.argv[1]), 'web'),
  behindProxy: true,
  log: (line) => console.log(`${new Date().toISOString()} ${line}`)
})

remote.server.listen(port, '127.0.0.1', () => {
  console.log(`Pitwall Remote is listening on 127.0.0.1:${port} for ${origin}`)
  const link = remote.setupLink()
  if (link) console.log(`No owner yet. Open this link once, on the device whose passkey you want to use:\n  ${link}`)
})

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { void remote.close().then(() => process.exit(0)) })
}
