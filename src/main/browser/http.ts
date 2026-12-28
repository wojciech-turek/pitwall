import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { handleMcp, type CallTool } from '@shared/browser-mcp'
import type { BrowserToolReply } from '@shared/browser'
import { writeFileAtomic } from '../atomic'
import { cliToken } from '../cli/auth'

const MAX_BODY = 1024 * 1024
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/

export interface BrowserHttpDeps {
  /** The key that signs sessions' tokens (the `pitwall` command's). */
  key: Buffer
  /** Where the port is kept, so sessions' agents find the endpoint again after Pitwall restarts. */
  portFile: string
  call(sessionId: string, tool: string, args: Record<string, unknown>): Promise<BrowserToolReply>
}

/**
 * The built-in browser's tools for agents: an MCP server over HTTP inside Pitwall, at
 * http://127.0.0.1:<port>/mcp/<session id>. In-process on purpose: a helper process per session would cost tens of
 * megabytes each, used or not. Only this machine can connect; a request must carry the session's token (the one
 * its `pitwall` command uses), so a session reaches its own browser and no other; a request a web page could make
 * (it would carry an Origin, or another Host) is refused.
 * One JSON-RPC message per POST, answered as JSON; no streams and nothing kept between requests, so an agent's
 * connection survives Pitwall restarting.
 */
export class BrowserHttp {
  private server: Server | null = null
  private port = 0

  constructor(private readonly deps: BrowserHttpDeps) {}

  /** Listens on the port used last time when it is free (running agents know it), else on a new one. */
  async start(): Promise<void> {
    const saved = Number((await readFile(this.deps.portFile, 'utf8').catch(() => '')).trim())
    const tries = Number.isInteger(saved) && saved > 1023 && saved < 65536 ? [saved, 0] : [0]
    let last: unknown
    for (const port of tries) {
      const server = createServer((req, res) => { void this.request(req, res) })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
        })
      } catch (e) {
        last = e
        continue
      }
      server.on('error', () => {}) // a later socket error must never crash main
      this.server = server
      this.port = (server.address() as AddressInfo).port
      if (this.port !== saved) await writeFileAtomic(this.deps.portFile, `${this.port}\n`, 0o600).catch(() => undefined)
      return
    }
    throw last instanceof Error ? last : new Error('The browser tools endpoint could not listen.')
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** The address a session's agent is given, or undefined when the endpoint isn't up. */
  url(sessionId: string): string | undefined {
    return this.server ? `http://127.0.0.1:${this.port}/mcp/${sessionId}` : undefined
  }

  private authorised(sessionId: string, header: string | undefined): boolean {
    const m = /^Bearer (.+)$/.exec(header ?? '')
    if (!m) return false
    const want = Buffer.from(cliToken(this.deps.key, sessionId))
    const got = Buffer.from(m[1].trim())
    return got.length === want.length && timingSafeEqual(got, want)
  }

  private async request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}): void => {
      if (res.headersSent) return
      if (body === undefined) { res.writeHead(status, headers); res.end(); return }
      const text = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers })
      res.end(text)
    }
    try {
      // Never a web page's request: a browser sends an Origin with every POST, and a rebound name another Host.
      const host = req.headers.host ?? ''
      if (req.headers.origin !== undefined || (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`)) return send(403)
      const sessionId = /^\/mcp\/([^/?#]+)\/?$/.exec(req.url ?? '')?.[1] ?? ''
      if (!SESSION_ID.test(sessionId)) return send(404)
      if (!this.authorised(sessionId, req.headers.authorization)) return send(401)
      // No stream to listen on (GET) and no session to end (DELETE): the client carries on with POSTs.
      if (req.method !== 'POST') return send(405, undefined, { allow: 'POST' })
      let size = 0
      const chunks: Buffer[] = []
      for await (const c of req as AsyncIterable<Buffer>) {
        size += c.length
        if (size > MAX_BODY) return send(413)
        chunks.push(c)
      }
      let msg: unknown
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      }
      const call: CallTool = (name, args) => this.deps.call(sessionId, name, args)
      const one = async (m: unknown): Promise<Record<string, unknown> | null> =>
        m && typeof m === 'object' && !Array.isArray(m)
          ? handleMcp(m as Record<string, unknown>, call)
          : { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }
      if (Array.isArray(msg)) {
        const out = (await Promise.all(msg.map(one))).filter((x) => x !== null)
        return out.length ? send(200, out) : send(202)
      }
      const out = await one(msg)
      return out ? send(200, out) : send(202)
    } catch (e) {
      send(500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } })
    }
  }
}
