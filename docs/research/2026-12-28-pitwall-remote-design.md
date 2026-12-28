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
- Trusted devices: signing in lets a browser read; only a device approved on the computer can act.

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
│ Website              │  HTTPS │ Sign-in (passkeys)   │  WSS   │ Pitwall (Mac or Windows) │
│  session list, chats │◄──────►│ Stores shared chats  │◄──────►│  Remote switch           │
│  device key (signs   │  live  │ Passes commands on   │ opened │  uploader                │
│  commands)           │ updates│ Sends web push       │ by the │  trusted-device list     │
└──────────────────────┘        └──────────────────────┘ computer│  checks every command    │
                                                                └──────────────────────────┘
```

- **Pitwall** opens one outbound secure WebSocket to the server while Remote is on. No port is opened on the
  computer, and no VPN is needed. The code lives in the main process and uses nothing platform-specific, so Mac and
  Windows behave the same. (The existing `pitwall` command socket is not involved; it doesn't exist on Windows.)
- **The server** is deliberately simple: it knows accounts, stores what computers share, passes messages both ways
  and sends push notifications. It never decides whether a command is allowed. Pitwall does.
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

- **Turning itself off.** "After 8 hours", "When I'm back" (the first keyboard or mouse use in Pitwall after the
  screen was locked) or "Never". This keeps the database quiet without having to remember the switch.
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
| Answer a permission or question | New. First version: send the matching keys to the session's terminal (`sendKeys`), checked against the screen (`capture`). To verify: whether Claude Code's permission hook can return the decision itself, which would be sturdier than keys. |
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

Two levels, on purpose:

| | Signed in | Trusted |
|---|---|---|
| How | Passkey sign-in on the website | Signed in, then approved in Pitwall on a computer |
| Can read sessions and chats | Yes | Yes |
| Can send messages, answer permissions, start sessions | No | Yes, within that computer's switches |
| Who decides | The server | Pitwall on each computer |

How a device becomes trusted:

1. On the device, tap "Trust this device". The browser makes a signing key that can't be exported (WebCrypto,
   `extractable: false`) and keeps it in the browser's storage for the site.
2. The server passes the device's public key to your computers that have Remote on.
3. Pitwall shows "Trust this device?" with a six-digit code. The device shows a code too. Both work their code out
   themselves from the two public keys, so if the server swapped a key on the way, the codes differ.
4. You compare and approve in Pitwall. Pitwall adds the device's public key to its own trusted list, kept on the
   computer. The server has no way to add a device.
5. Trust lasts 30 days or until removed, as chosen. Each other computer asks for its own confirmation the next time
   you sit at it.

Removing a device in Pitwall takes effect at once, because Pitwall is the one that checks.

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
| Someone gets into your account | They can read chats shared while Remote was on. They can't act: their browser isn't trusted, and trusting needs you at the computer. |
| The server or its database is broken into | The same: reading, no acting. Commands need a device's signature and the server holds no device keys. |
| The server shows your phone a fake computer key during trust | The two codes don't match, and you don't approve. |
| Your trusted phone is stolen, locked | Nothing. |
| Your trusted phone is stolen, unlocked | Messages can be sent until you remove the phone in Pitwall or turn Remote off. Approvals still need Face ID. |
| A command is copied on the way and sent again | Refused: the number was already used. |
| An agent's reply contains HTML or a script | The website shows replies as text or cleaned Markdown, under a strict content security policy. |
| A session runs in bypass mode | A message from a trusted device runs without further questions, as it does at the desk. Pitwall can leave bypass sessions read-only for Remote (a setting, on by default). |
| The website's own code is tampered with | It could misuse a trusted device's key while that page is open. This is the limit of a website compared with an app. The Face ID step on approvals and the activity list are the guards. |

One further step is possible later: **private mode**, where Pitwall encrypts chats so that only trusted devices can
read them and the server stores text it can't read. The cost: a browser that is only signed in sees nothing, and
push notifications can't quote the reply.

Known risk to test early: iOS can clear a website's storage if the site isn't used for a while, which would drop
the device key. A site added to the Home Screen is treated better. Losing the key only means approving the device
again.

## The server

Small on purpose. What it stores:

| Table | Holds |
|---|---|
| accounts, passkeys | Who you are |
| computers | Name, platform, public key, online or not, last seen |
| sessions | What the snapshot gives, per computer |
| messages | Session, order number, who, kind, text, time |
| devices | Name, public key, last seen (for display; trust itself lives on the computers) |
| commands | Signed notes waiting to be picked up, deleted once done or after a minute |
| push subscriptions | Where to send web push |

Two reasonable ways to build it:

- **Cloudflare Workers with Durable Objects:** one small object per account holds the live connections and passes
  messages. Cheap, nothing to patch, good at many idle WebSockets.
- **Supabase:** Postgres with row-level rules and live updates. Familiar if you already use it. To check: its
  passkey support, and whether a long-lived connection from Pitwall fits its live-updates limits.

For one user, either costs little or nothing a month. I'd pick Cloudflare for the WebSocket side unless staying on
one platform you already know matters more.

## What it looks like

A canvas with seven screens accompanies this document: the website on a computer, three phone screens (all
sessions, one session with a permission request, trusted devices), Pitwall's Settings → Remote, the "Trust this
device?" dialog, and a one-page security summary.

## Build order

| Step | What you get | Rough effort |
|---|---|---|
| 1 | Server, sign-in, link a computer, the Remote switch with auto-off, session list and Claude chats on the website. Read-only. | 2.5 weeks |
| 2 | Web push for "needs you" and "finished". Trusted devices. Send a message. Remote activity list. | 1.5 weeks |
| 3 | Answer permissions and questions, with Face ID. Codex chats. | 1.5 weeks |
| 4 | Start sessions. Private mode. | later |

Step 1 is safe by construction: nothing in it can change anything on a computer.

## Open questions

1. Is this for you alone or for every Pitwall user? For others it needs sign-up, limits per account, deletion on
   request and a privacy page, and the server becomes something you operate for them.
2. Cloudflare or Supabase for the server?
3. Should a browser that is only signed in be able to read chats (as designed), or should reading also need a
   trusted device (private mode from the start)?
4. Should bypass sessions accept messages from Remote, or be read-only there?
5. How long should chats stay on the server while Remote is on: the last 500 messages per session, or less?
6. Is one line per tool use enough on the phone, or do you want to see command output and diffs too? That is much
   more data, and more of your code on the server.
7. Auto-off default: 8 hours, or something else?
8. A domain name for the site.
