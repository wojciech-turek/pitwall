/** How long Remote stays on once turned on. */
export type AutoOff = '8h' | '24h' | 'never'

export const AUTO_OFF_MS: Record<AutoOff, number | null> = { '8h': 8 * 3_600_000, '24h': 24 * 3_600_000, never: null }

/** Pitwall Remote on this computer, as Settings shows it. */
export interface RemoteView {
  /** The Remote server's address; '' until one is entered. */
  serverUrl: string
  linked: boolean
  computerName: string
  /** Linking is under way: the code to confirm on the website. */
  linking: { code: string; url: string; expiresAt: number } | null
  on: boolean
  /** When Remote turns itself off (ms); null for "until switched off". */
  onUntil: number | null
  autoOff: AutoOff
  /** Turning Remote off deletes this computer's chats from the server. */
  deleteOnOff: boolean
  connection: 'off' | 'connecting' | 'online' | 'retrying'
  error?: string
  /** `expiresAt`: trusted until then (ms); absent: until removed. */
  devices: { id: string; label: string; addedAt: number; expiresAt?: number }[]
  /** Which sessions are shared: all of them, or only the ones in `picked`. */
  share: 'all' | 'picked'
  picked: string[]
  /** Trusted devices may write to sessions (send, answer, press keys, stop), and start sessions. */
  allowWrite: boolean
  allowStart: boolean
  /** What trusted devices did on this computer, newest first. */
  activity: RemoteActivity[]
  /** A device is asking to be trusted: show its code and ask. */
  trustRequest: { id: string; label: string; code: string } | null
}

/** One thing a trusted device did here ("Sent a message to …"). */
export interface RemoteActivity { at: number; device: string; text: string }
