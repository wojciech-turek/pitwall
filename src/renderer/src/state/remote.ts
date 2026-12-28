import { useEffect } from 'react'
import { create } from 'zustand'
import type { PitwallApi } from '@shared/api'
import type { RemoteView } from '@shared/remote/view'

const useRemoteStore = create<{ view: RemoteView | null }>()(() => ({ view: null }))
let started = false
let pushed = false // a push is newer than the initial fetch
const api = (): PitwallApi => (globalThis as unknown as { pitwall: PitwallApi }).pitwall

function start(): void {
  if (started) return
  started = true
  api().onRemote((view) => { pushed = true; useRemoteStore.setState({ view }) })
  void api().getRemote().then((view) => { if (!pushed) useRemoteStore.setState({ view }) }).catch(() => undefined)
}

/** Pitwall Remote on this computer; null until main answers. One IPC subscription for the whole renderer. */
export function useRemoteView(): RemoteView | null {
  useEffect(start, [])
  return useRemoteStore((s) => s.view)
}
