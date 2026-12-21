import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type UrlCheck = { ok: true; url: string } | { ok: false; error: string }

const inside = (root: string, p: string): boolean => {
  const rel = relative(resolve(root), resolve(p))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^./:]+\.(local|localhost|test|internal))(:\d+)?(\/|$)/i

/**
 * The address the browser will load for what was typed or asked for, or why it won't. http(s) and about:blank go
 * anywhere; file: only inside `fileRoots` (the session's folder and its downloads). No scheme: http:// for a local
 * host (localhost:3000, 192.168.1.4), https:// for anything else that looks like a host; a path on disk becomes
 * file:. Nothing is ever sent to a search engine.
 */
export function checkUrl(input: string, fileRoots: string[]): UrlCheck {
  const raw = input.trim()
  if (!raw) return { ok: false, error: 'No address given.' }
  if (/\s/.test(raw) && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) return { ok: false, error: `"${raw}" is not an address.` }
  let text = raw
  if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) text = pathToFileURL(raw).href
  // host:port (localhost:3000) parses as scheme "localhost:": so test for a real scheme by hand
  else if (!/^(https?|file|about):/i.test(raw)) {
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw)) return { ok: false, error: `Only http, https and file addresses open here (${raw.split(':')[0]}: doesn't).` }
    text = (LOCAL.test(raw) ? 'http://' : 'https://') + raw
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: `"${raw}" is not an address.` }
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (!url.hostname || (!/^https?:/i.test(raw) && !url.hostname.includes('.') && !LOCAL.test(url.host))) return { ok: false, error: `"${raw}" is not an address.` }
    return { ok: true, url: url.href }
  }
  if (url.protocol === 'about:') return url.href === 'about:blank' ? { ok: true, url: url.href } : { ok: false, error: 'Only about:blank opens here.' }
  if (url.protocol === 'file:') {
    let p: string
    try {
      p = fileURLToPath(url)
    } catch {
      return { ok: false, error: `"${raw}" is not a file address.` }
    }
    if (fileRoots.some((r) => inside(r, p))) return { ok: true, url: url.href }
    return { ok: false, error: `Files open here only from the session's folder (${fileRoots[0] ?? 'none'}).` }
  }
  return { ok: false, error: `Only http, https and file addresses open here (${url.protocol} doesn't).` }
}
