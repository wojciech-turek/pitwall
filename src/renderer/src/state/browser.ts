import { useEffect } from 'react'
import { create } from 'zustand'
import type { PitwallApi } from '@shared/api'
import { EMPTY_BROWSER, type BrowserState } from '@shared/browser'

const useBrowserStore = create<{ states: Record<string, BrowserState> }>()(() => ({ states: {} }))
let started = false
const pushed = new Set<string>() // sessions a push told us about: newer than the first fetch
const api = (): PitwallApi => (globalThis as unknown as { pitwall: PitwallApi }).pitwall

export function __pushBrowserState(sessionId: string, state: BrowserState): void {
  pushed.add(sessionId)
  useBrowserStore.setState((s) => ({ states: { ...s.states, [sessionId]: state } }))
}
export const __browserStore = useBrowserStore

function start(): void {
  if (started) return
  started = true
  api().onBrowserState(__pushBrowserState)
  void api().getBrowserStates().then((all) => {
    useBrowserStore.setState((s) => {
      const states = { ...s.states }
      for (const [id, st] of Object.entries(all)) if (!pushed.has(id)) states[id] = st
      return { states }
    })
  })
}

/** A session's built-in browser as main last reported it; one IPC subscription for the whole renderer. */
export function useBrowser(sessionId: string): BrowserState {
  useEffect(start, [])
  return useBrowserStore((s) => s.states[sessionId] ?? EMPTY_BROWSER)
}

/** True while the session's agent is using its browser (the dot on the Browser tab). */
export function useBrowserBusy(sessionId: string): boolean {
  useEffect(start, [])
  return useBrowserStore((s) => s.states[sessionId]?.agentActive === true)
}

/** What the address bar shows for a page address (nothing for a blank page). */
export const shownAddress = (url: string | undefined): string => (!url || url === 'about:blank' ? '' : url)

/** A page's name in the row of pages: its title, else its host, else "New tab". */
export function pageLabel(p: { title: string; url: string }): string {
  if (p.title.trim()) return p.title.trim()
  try {
    const u = new URL(p.url)
    if (u.host) return u.host
  } catch { /* not a URL yet */ }
  return 'New tab'
}
