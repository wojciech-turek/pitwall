import type { ChecksState, DisplayStatus, NeedsInputReason, PrState } from '../types'
import type { DeviceCard, WrappedKey } from './crypto'

/**
 * What Pitwall, the Remote server and the website say to each other.
 *
 * The server stores and passes on sealed text it can't read. Each computer seals with its own content key; only
 * devices that computer trusts hold a copy of it (see crypto.ts).
 */

/** Messages kept per session on the server. */
export const HISTORY_LIMIT = 500
/** Messages uploaded for a session when Remote is turned on: the end of the chat. Older ones are fetched when asked for. */
export const FIRST_UPLOAD = 10
/** Older messages a computer uploads each time a device scrolls past what the server holds. */
export const OLDER_BATCH = 40
/** One message's text is cut here (bytes). */
export const MESSAGE_CAP = 64 * 1024
/** Messages the website asks for at a time. */
export const PAGE = 30
/** A signed command is refused once it is this old (ms). */
export const COMMAND_TTL_MS = 60_000

// ---- What a computer seals -------------------------------------------------------------------------------------

export type RemoteAgent = 'claude' | 'codex'

/** One session as the website lists it. */
export interface RemoteSession {
  id: string; title: string; project: string; folder: string; branch?: string
  status: DisplayStatus; needsInput?: NeedsInputReason; agent: RemoteAgent
  pr?: { number: number; state: PrState; checks: ChecksState; url: string }
  diff?: { additions: number; deletions: number }
  createdAt: number; lastActivityAt?: number
  /** The end of the agent's last reply, one line. */
  lastMessage?: string
  bypass?: boolean; limitHit?: boolean; pinned?: boolean
}

/** One line of a chat. `tool` is one line per tool use ("Ran pnpm test"), never its output. */
export interface RemoteMessage {
  role: 'user' | 'assistant' | 'tool'; text: string; at: number; cut?: boolean
  /** The agent asked the person a question with choices (a `tool` line): what the website shows as buttons. */
  question?: RemoteQuestion
}

/** A question with choices, as Claude's AskUserQuestion asks it. `id` is the tool use it belongs to. */
export interface RemoteQuestion {
  id: string
  questions: { header?: string; question: string; multi?: boolean; options: { label: string; description?: string }[] }[]
}
/** The answer to one question: the options picked (by position), or text typed in place of them (or with them, when many may be picked). */
export interface QuestionAnswer { picks: number[]; other?: string }

/** Keys a device may press in a session that is waiting for the person; nothing else is ever typed for `keys`. */
export const REMOTE_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n', 'Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'Space'] as const
export type RemoteKey = typeof REMOTE_KEYS[number]

/**
 * What a trusted device asks a computer to do. Sealed with the computer's content key (the server can't read it)
 * and signed with the device's key (the server can't make one up or change one).
 */
export type RemoteCommand =
  /** Type a message into the session's agent and send it; refused unless the agent is idle at its prompt. */
  | { kind: 'send'; session: string; text: string }
  /** Answer the question the session is waiting on. */
  | { kind: 'answer'; session: string; question: RemoteQuestion; answers: QuestionAnswer[] }
  /** What the terminal of a session that is waiting for the person shows now: the prompt to answer. */
  | { kind: 'screen'; session: string }
  /**
   * Press keys in a session that is waiting for the person. `seen` is the mark of the screen the person read
   * (RemoteResult.seen): if the terminal shows something else by now, nothing is pressed.
   */
  | { kind: 'keys'; session: string; keys: RemoteKey[]; seen: string }
  /** Type a line and press Enter in a session that is waiting for the person (a reply a prompt asks for). */
  | { kind: 'type'; session: string; text: string; seen: string }
  /** Upload the messages before the oldest the server holds (the device scrolled up to it). */
  | { kind: 'older'; session: string }
  /** Interrupt a session's agent while it works (Escape). */
  | { kind: 'stop'; session: string }
  /** The folders a session can be started in on this computer. */
  | { kind: 'folders' }
  /** Start a session in a folder, on a new branch named after the title, with `prompt` as its first message. */
  | { kind: 'start'; folder: string; title: string; prompt?: string; agent?: RemoteAgent }
/** A command's outcome. `error` is a sentence for the person; `screen` answers `screen` and follows `keys`. */
export interface RemoteResult {
  ok: boolean; error?: string; screen?: string
  /** The mark of `screen`, to send back with `keys` or `type`. */
  seen?: string
  /** Answers `folders`. `codex`: sessions can run Codex there too. */
  folders?: RemoteFolder[]; codex?: boolean
  /** Answers `older`: how many messages were uploaded (0: the chat starts there). */
  added?: number
  /** Answers `start`: the new session's id. */
  session?: string
}
export interface RemoteFolder { id: string; project: string; name: string }
/** A message typed on the website is cut here (characters). */
export const SEND_MAX = 20_000
/** A line typed into a prompt is cut here (characters). */
export const TYPE_MAX = 2000
/** Control characters: never typed into a terminal from a device (Escape and Ctrl-C would be key presses). */
export const stripControl = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')

export const sessionContext = (computer: string, session: string): string[] => ['session', computer, session]
export const messageContext = (computer: string, session: string, seq: number): string[] => ['message', computer, session, String(seq)]
export const commandContext = (computer: string, device: string, id: string): string[] => ['command', computer, device, id]
export const resultContext = (computer: string, device: string, id: string): string[] => ['result', computer, device, id]
/** What a device signs when it sends a command. */
export const commandFields = (computer: string, device: string, id: string, at: number, sealed: string): string[] =>
  ['pitwall-remote command', computer, device, id, String(at), sealed]
export const notifyContext = (computer: string, n: number): string[] => ['notify', computer, String(n)]
export const keyContext = (computer: string, device: string): string[] => ['key', computer, device]
/** What a computer signs when it hands a device its content key. */
export const keyGrantFields = (computer: string, device: string, w: WrappedKey): string[] =>
  ['pitwall-remote key', computer, device, w.epk, w.iv, w.ct]
export const computerAuthFields = (computer: string, nonce: string): string[] => ['pitwall-remote computer', computer, nonce]
export const deviceAuthFields = (nonce: string): string[] => ['pitwall-remote device', nonce]

export interface SealedSession { id: string; sealed: string }
export interface SealedMessage { seq: number; at: number; sealed: string }
/** A device a computer trusts, as the computer publishes it: the content key wrapped for that device, signed. */
export interface KeyGrant { device: string; wrapped: WrappedKey; signature: string }

/** Why a notification is sent: a session needs the person, or its agent finished. */
export type NotifyKind = 'needs' | 'done'
/** What a notification says, sealed like everything else: the server and the push service see only that there is one. */
export interface RemoteNotice { session: string; title: string; text: string; kind: NotifyKind }
/** A browser's web push subscription, as the browser gives it. */
export interface PushSubscriptionInfo { endpoint: string; p256dh: string; auth: string }
/** What a push carries to the browser: the sealed notice, and the content key wrapped for that device, to open it with. */
export interface PushPayload { computer: string; n: number; sealed: string; grant: KeyGrant }

// ---- Between a device and a computer (passed on by the server, unread) ------------------------------------------

export type DeviceToComputer =
  /** Step 1 of trusting: the device's promise of its card (crypto.ts: trustCommit). */
  | { t: 'trust-hello'; commit: string }
  /** Step 3: the card and the nonce the promise was made with. */
  | { t: 'trust-reveal'; card: DeviceCard; nonce: string }
  | { t: 'trust-cancel' }
  /** A sealed, signed RemoteCommand from a trusted device. `at` is when it was made (ms); old ones are refused. */
  | { t: 'command'; device: string; id: string; at: number; sealed: string; signature: string }

export type ComputerToDevice =
  /** Step 2: the computer's public key and its nonce. */
  | { t: 'trust-reply'; computerPublic: string; nonce: string }
  /** The person at the computer approved (with the content key for this device) or refused. */
  | { t: 'trust-done'; ok: true; grant: KeyGrant } | { t: 'trust-done'; ok: false; reason: string }
  /** A command's sealed RemoteResult; `refused`: the computer would not open it (not trusted, too old, Remote off). */
  | { t: 'command-done'; id: string; sealed: string } | { t: 'command-done'; id: string; refused: string }

// ---- Computer and server ---------------------------------------------------------------------------------------

export type ServerToComputer =
  | { t: 'challenge'; nonce: string }
  /** Signed in. `stored` is the last order number the server holds for each session. */
  | { t: 'ready'; stored: Record<string, number> }
  | { t: 'from-device'; conn: string; msg: DeviceToComputer }
  | { t: 'error'; message: string }
  | { t: 'pong' }

export type ComputerToServer =
  | { t: 'auth'; computer: string; signature: string }
  /** Every shared session; the server deletes any other session of this computer, with its messages. */
  | { t: 'sessions'; sessions: SealedSession[] }
  | { t: 'session'; session: SealedSession }
  /** `reset`: these replace whatever the server holds for the session. */
  | { t: 'messages'; session: string; items: SealedMessage[]; reset?: boolean }
  /** The devices this computer trusts. Only they are given its sealed sessions and messages. */
  | { t: 'grants'; grants: KeyGrant[] }
  | { t: 'to-device'; conn: string; msg: ComputerToDevice }
  /** Tell the devices this computer trusts, by web push. `n` is part of what the notice was sealed with. */
  | { t: 'notify'; kind: NotifyKind; n: number; sealed: string }
  /** Delete everything this computer stored (Remote turned off, or its content key changed). */
  | { t: 'wipe' }
  /** Forget this computer: its key, its trusted devices and everything it stored. */
  | { t: 'unlink' }
  | { t: 'ping' }

// ---- Browser and server ----------------------------------------------------------------------------------------

export interface ComputerInfo { id: string; name: string; online: boolean; lastSeen: number; publicKey: string }

export type ServerToBrowser =
  /** `pushKey`: the server's public key for web push subscriptions. */
  | { t: 'hello'; conn: string; nonce: string; computers: ComputerInfo[]; pushKey?: string }
  | { t: 'computers'; computers: ComputerInfo[] }
  /** The device proved its keys. `grants`: the computers that trust it, each with the content key wrapped for it. */
  | { t: 'device'; device: string; grants: Record<string, KeyGrant> }
  /** A computer changed whom it trusts: this device's new grant, or null when it is no longer trusted. */
  | { t: 'grant'; computer: string; grant: KeyGrant | null }
  | { t: 'sessions'; computer: string; sessions: SealedSession[] }
  | { t: 'session'; computer: string; session: SealedSession }
  /** New messages as they arrive (no `req`; `reset`: they replace the chat), or the answer to `history` (`more`: older ones exist). */
  | { t: 'messages'; computer: string; session: string; items: SealedMessage[]; req?: number; more?: boolean; reset?: boolean }
  | { t: 'wiped'; computer: string }
  | { t: 'from-computer'; computer: string; msg: ComputerToDevice }
  | { t: 'error'; message: string; req?: number }
  | { t: 'pong' }

export type BrowserToServer =
  | { t: 'device'; signPublic: string; agreementPublic: string; signature: string }
  | { t: 'list'; computer: string }
  /** Up to `limit` messages older than `before` (or the newest), oldest first. */
  | { t: 'history'; req: number; computer: string; session: string; before?: number; limit: number }
  | { t: 'to-computer'; computer: string; msg: DeviceToComputer }
  /** This device's push subscription and what it wants to hear of; null turns its notifications off. */
  | { t: 'push'; subscription: PushSubscriptionInfo | null; kinds?: NotifyKind[] }
  | { t: 'ping' }

// ---- HTTP ------------------------------------------------------------------------------------------------------

/** GET /api/state */
export interface ServerState { ownerExists: boolean; signedIn: boolean }
/** POST /api/link/start, from Pitwall. */
export interface LinkStart { name: string; publicKey: string }
export interface LinkStarted { link: string; secret: string; code: string; expiresAt: number }
/** GET /api/link/poll?link=&secret= */
export type LinkPoll = { status: 'waiting' } | { status: 'linked'; computer: string } | { status: 'expired' }
