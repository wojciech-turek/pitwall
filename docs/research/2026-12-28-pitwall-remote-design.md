# Pitwall Remote: system design

Design, 28 December 2026. Follows `2026-12-20-iphone-remote-control.md`. No product code was changed.

## What it is

A website where you sign in and see the Pitwall on each of your computers (Mac and Windows): its sessions, their
status and each session's chat. From a device you have approved, you can also send a message to a session and answer
its permission requests. Each computer has a Remote switch in Pitwall; while it is off, that computer sends nothing
and accepts nothing.

Decisions taken from the conversation so far:

- A website with a server in the middle, not a native app and not Claude's Remote Control.
- Works for Claude and Codex sessions alike, because it works on Pitwall's sessions.
- Remote is off unless you turn it on, per computer.
- Trusted devices: only a device approved on the computer can read or act.

Decided on 28 December:

- For one person for now. There is no sign-up: the server has one owner.
- Reading needs a trusted device too. A browser that is only signed in sees nothing. Chats are encrypted on the
  computer so that only trusted devices can read them, and the server stores text it can't read.
- The server is a small Hetzner machine.

Defaults I chose where nothing was said (each is easy to change):

- One account can link many computers. A computer links to one account.
- The switch is per computer, with a choice of "all sessions" or "only sessions I pick".
- Sign-in is by passkey. There is no password.
- Chats are deleted from the server when Remote is turned off, unless you untick that.
- Starting new sessions from the website is a separate switch, off at first.

## The parts

```
 iPhone / any browser                    Server                         Each computer
┌──────────────────────┐        ┌──────────────────────┐        ┌──────────────────────────┐
│ Website              │  HTTPS │ Sign-in (passkey)    │  WSS   │ Pitwall (Mac or Windows) │
│  session list, chats │◄──────►│ Stores sealed chats  │◄──────►│  Remote switch           │
│  device key (signs   │  live  │ Passes commands on   │ opened │  uploader                │
│  commands)           │ updates│ Can't read them     │ by the │  trusted-device list     │
└──────────────────────┘        └──────────────────────┘ computer│  checks every command    │
                                                                └──────────────────────────┘
```

- **Pitwall** opens one outbound secure WebSocket to the server while Remote is on. No port is opened on the
  computer, and no VPN is needed. The code lives in the main process and uses nothing platform-specific, so Mac and
  Windows behave the same. (The existing `pitwall` command socket is not involved; it doesn't exist on Windows.)
- **The server** is deliberately simple: it knows the owner, stores what computers share (encrypted), and passes
  messages both ways. It can't read chats and it never decides whether a command is allowed. Pitwall does.
- **The website** is one responsive web app. On a phone it can be added to the Home Screen, which is also what makes
  push notifications work on iOS.

## The Remote switch

In Pitwall: Settings → Remote, and a small indicator in the title bar while it is on.

| State | What Pitwall does |
|---|---|
| Off (default) | No connection to the server. Nothing is read from transcripts for upload. Commands can't arrive. |
| Turned on | Connects, sends the session list, then for each shared session the last 200 messages, then everything new as it happens. |
| On | Sends status changes and new messages. Accepts signed commands from trusted devices. |
| Turned off | Tells the server "offline", closes the connection. If "Delete the chats from the server" is ticked, the server deletes this computer's sessions and messages. |

- **Turning itself off.** You choose each time you turn it on: 8 hours, 24 hours, or until switched off. Pitwall
  remembers the last choice.
- **Scope.** All sessions, or only picked ones (a "Share" item on a session's menu). A project can be left out
  entirely, for client work.
- **Pitwall quit or the computer asleep.** The connection drops and the website shows the computer as offline with
  the chats as they were. Nothing can be sent to it.

To keep the database small even while on:

- Only text is sent: your prompts, the agent's replies, and one line per tool use ("Edited 2 files", "Ran pnpm
  test"). Tool output and file contents are not sent.
- One message is cut at 64 KB (the limit the hook already uses for a reply).
- Status updates are sent at most once a second per session.
- The server keeps the last 500 messages per session and deletes a session's messages when it is archived.

### Loading a chat on the website

History is the last 500 messages of each session. The website never loads all of it at once.

- Opening a session fetches the newest 30 messages and shows them at once, scrolled to the bottom.
- Scrolling up fetches the next 30 older ones, by order number, and keeps your place while they are added above.
- The list is virtualised: only the messages on screen (and a few around them) exist in the page, so a long chat
  scrolls as smoothly as a short one on a phone.
- New messages arrive over the live connection. If you are at the bottom the view follows; if you have scrolled up
  it stays put and shows "New messages" to jump down.
- Messages already fetched are kept (still encrypted) in the browser, so reopening a session is instant and only
  what is newer is fetched.
- The session list loads first and alone. No chat is fetched until its session is opened.

## What Pitwall sends, and where it comes from

| Sent | Source in Pitwall today |
|---|---|
| Computers' session list: title, project, folder, branch, status, needs-you reason, PR state, diff size, agent | `SessionManager.snapshot()` and `onSnapshot` |
| Chat messages | New: a follower of the agent's transcript. Claude's is `<config dir>/projects/<folder>/<id>.jsonl`, already read for search in `src/main/history.ts`. Codex needs its own reader. |
| What a permission request is about (the command, the file) | Partly new: the hook receives the tool's input but keeps only the tool's name. It would keep a short summary as well. |
| "Finished" and "needs you" moments for push | `maybeNotify` in the session manager |

Received and acted on:

| Command | How Pitwall carries it out |
|---|---|
| Send a message | `sendText(id, text)`, which already refuses unless the session is idle at its prompt |
| Answer a permission or question | New. Pitwall reads the session's screen (`capture`), sends the options to the website, and presses the matching keys (`sendKeys`) once it has checked the screen still shows the same request. Decided: this one way for every agent. It is mostly Codex that asks, since Claude sessions run in auto mode, and keys work for both. |
| Start a session | `manager.start(...)`, in an existing folder only |

## Linking a computer to the account

Done once per computer, the same way on Mac and Windows.

1. In Pitwall: Settings → Remote → "Link this computer". Pitwall makes a key pair for the computer and keeps the
   private key in the system keychain (Electron `safeStorage`: Keychain on macOS, DPAPI on Windows).
2. Pitwall shows a short code and opens the website's link page in the browser.
3. You sign in there and confirm the code. The server now knows this computer's public key belongs to your account.
4. From then on Pitwall proves itself to the server by signing a challenge with that key each time it connects.

Unlinking in Pitwall deletes the key and tells the server to delete that computer's data.

## Trusted devices

Signing in alone gives nothing: the website shows "This device isn't trusted yet" and the list of computers by name.
Reading and acting both need a device approved in Pitwall on a computer.

How a device becomes trusted:

1. On the device, tap "Trust this device". The browser makes two keys that can't be exported (WebCrypto,
   `extractable: false`), one for signing commands and one for opening chats, and keeps them in the browser's
   storage for the site.
2. The server passes the device's public keys to your computers that have Remote on.
3. Pitwall shows "Trust this device?" with a six-digit code. The device shows a code too. Both work their code out
   themselves from the public keys, so if the server swapped a key on the way, the codes differ.
4. You compare and approve in Pitwall. Pitwall adds the device to its own trusted list, kept on the computer. The
   server has no way to add a device.
5. Trust lasts until you remove the device. (A 30-day limit can be chosen instead, for a borrowed device.) Each other computer asks for its own confirmation the next time
   you sit at it.

Removing a device in Pitwall takes effect at once, because Pitwall is the one that checks.

### Chats only trusted devices can read

- Each computer has a content key. Pitwall encrypts everything it uploads with it: session titles, project names,
  status, messages.
- When a device is trusted, Pitwall wraps the content key for that device's public key and sends the wrapped copy
  through the server. Only that device can unwrap it.
- When a device is removed, Pitwall makes a new content key and gives it to the remaining devices. The removed
  device can't read anything sent after that.
- The server sees: that a computer is online, how many sessions and messages there are, their sizes and times. It
  doesn't see names or text.

### Push notifications

The server can't write a notification, since it can't read. Pitwall sends web push itself: a trusted device hands
its push address to Pitwall (encrypted, through the server), and Pitwall posts the notification to Apple's push
service directly. Pitwall is always running when a session finishes or needs you, so nothing is lost by this, and
the notification can quote the session's title and the request.

## Commands

Every action from the website is a small signed note:

```
{ computer, session, kind: "send" | "answer" | "start", body, number, expires }  + the device's signature
```

Pitwall accepts it only if all of these hold:

- Remote is on, and the switch for that kind of action is on.
- The signature matches a device on this computer's trusted list, and its trust hasn't run out.
- `computer` is this computer and `session` is a shared session.
- `expires` is less than a minute away, and `number` is higher than the last one from that device (so a copied
  command can't be played again).
- For "send": the session is idle. For "answer": the session is still waiting on the same request.

For answering permissions and starting sessions, the website also asks for Face ID or Touch ID (a passkey check
tied to that exact command), so an unlocked phone in someone else's hand can't approve. Plain messages don't ask
each time. To prototype: Pitwall checking that passkey proof itself, not taking the server's word for it.

Everything accepted or refused goes into "Remote activity" in Pitwall, kept on the computer.

Never possible from the website, whatever the device: turning on bypass permissions, changing projects, identities
or environment variables, archiving, adding folders, linking or trusting devices.

## What goes wrong, and what happens

| If | Then |
|---|---|
| Someone gets into your account | They see the names of your computers and nothing else. Their browser isn't trusted, and trusting needs you at the computer. |
| The server or its database is broken into | They get encrypted chats they can't read, and can't act. Commands need a device's signature and the server holds no device keys. |
| The server shows your phone a fake computer key during trust | The two codes don't match, and you don't approve. |
| Your trusted phone is stolen, locked | Nothing. |
| Your trusted phone is stolen, unlocked | Messages can be sent until you remove the phone in Pitwall or turn Remote off. Approvals still need Face ID. |
| A command is copied on the way and sent again | Refused: the number was already used. |
| An agent's reply contains HTML or a script | The website shows replies as text or cleaned Markdown, under a strict content security policy. |
| A session runs in bypass mode | It is used from the website as at the desk: a message from a trusted device runs without further questions. Decided: no special rule for bypass sessions. The trusted-device check is the guard. |
| The website's own code is tampered with (someone breaks into the server and changes it) | It could read chats and misuse a trusted device's key while that page is open on the device. This is the limit of a website compared with an app. The Face ID step on approvals and the activity list are the guards. Keeping the server patched and reachable only by SSH key matters for this reason. |

### Keeping the iPhone trusted

The phone should stay trusted without attention. What the design does for that:

- Trust has no end date by default.
- The site is used from the Home Screen (needed for push anyway). iOS doesn't clear a Home Screen web app's storage
  the way it can for a site opened in Safari.
- The site asks the browser for persistent storage on first use.
- If the key is lost all the same (the web app deleted from the Home Screen, the phone restored), the phone shows
  "Ask to be trusted again", and the request waits in Pitwall until you are next at a computer. Nothing else is lost.

## The server

A small Hetzner cloud machine, the smallest size is enough for one person.

- **One program:** a Node service (TypeScript, so it can share message types with Pitwall) that serves the website,
  holds the WebSocket connections and stores data in SQLite on the machine's disk.
- **HTTPS:** Caddy in front, which gets and renews the certificate by itself. This needs a domain name; `remote.example.com` stands in for it until one is chosen.
- **One owner:** on first start the service prints a one-time setup link. Opening it registers your passkey. After
  that, registration is closed for good. There is no sign-up page to attack.
- **Upkeep, which is yours with a server of your own:**
  - Automatic security updates for the system (`unattended-upgrades`).
  - Firewall: only ports 80 and 443 open to the world; SSH by key only, best limited to your own addresses or
    Tailscale.
  - Deploys by a script or a small GitHub Action.
  - Backups aren't needed. Everything on it can be sent again by turning Remote off and on.
- **If the server is down,** Pitwall keeps trying to reconnect and the website doesn't load. Nothing on the
  computers is affected.

What it stores:

| Table | Holds |
|---|---|
| owner, passkeys | Who you are |
| computers | Public key, online or not, last seen; name (the one thing kept readable, for the untrusted screen) |
| sessions, messages | Encrypted blobs with an order number and a time |
| devices | Public keys, last seen; wrapped content keys waiting to be picked up |
| commands | Signed notes waiting to be picked up, deleted once done or after a minute |

Compared with Cloudflare or Supabase: more upkeep, but one plain program you fully control, no platform limits on
long-lived connections, and a fixed small monthly price.

## What it looks like

A canvas with seven screens accompanies this document: the website on a computer, three phone screens (all
sessions, one session with a permission request, trusted devices), Pitwall's Settings → Remote, the "Trust this
device?" dialog, and a one-page security summary.

## Build order

| Step | What you get | Rough effort |
|---|---|---|
| 1 | The Hetzner server, sign-in, link a computer, the Remote switch with auto-off, trusted devices, encrypted session list and Claude chats on the website. Read-only. | 3 weeks |
| 2 | Web push from Pitwall for "needs you" and "finished". Send a message. Remote activity list. | 1.5 weeks |
| 3 | Codex chats. Answer permissions and questions (mostly Codex's), with Face ID. | 1.5 weeks |
| 4 | Start sessions. | later |

Trusted devices move into step 1, because reading needs them. Step 1 is still safe by construction: nothing in it
can change anything on a computer.

## Open questions

None for now. Settled on 28 December: bypass sessions work normally from the website; one line per tool use; 500
messages of history per session; auto-off of 8 hours, 24 hours or until switched off; a placeholder domain.

Decided on 28 December, later: permissions are answered by keys in the terminal, for every agent; the iPhone stays
trusted until removed.
