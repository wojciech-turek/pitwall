/** Calls the server's API: a POST when there is a body. Throws the server's message. */
export async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await r.json().catch(() => ({})) as { error?: string }
  if (!r.ok) throw new Error(json.error ?? `The server answered ${r.status}.`)
  return json as T
}
