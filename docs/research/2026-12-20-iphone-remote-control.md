# Controlling Pitwall from an iPhone

Research, 20 December 2026. No product code was changed.

## Summary

Updated 21 December after the user's feedback: Claude's Remote Control is out (it doesn't always work, and it
doesn't cover Codex). The goal is an app paired with Pitwall that reaches every session.

That is possible. Nothing in Pitwall's design or in iOS stands in the way, and other tools already do it (Happy, an
open-source phone app for Claude Code and Codex, pairs by QR code and talks through an encrypted relay).

1. **Most of the work is on the Mac, and it is the same for any kind of app:** a remote API in Pitwall (sessions,
   replies, send, start, approve), pairing by QR code, and a way for the phone to reach the Mac.
2. **The app itself can be a web app added to the Home Screen or a native app.** The web app is about a week and
   needs no Apple account or server. The native app is several weeks and needs both, and gives Approve and Deny on
   the lock screen, Face ID and more dependable push.
3. **Recommended order:** build the Mac side and a web app over Tailscale first, use it, then decide on native. The
   Mac side is not thrown away.

See "A paired Pitwall app" below for the design. The option comparison that follows was written first and is kept
for reference.

| Need | Remote Control (today) | Pitwall PWA over Tailscale |
|---|---|---|
| See every session's status | Partly: a list with an online dot, no Pitwall status | Yes, the same snapshot the desktop shows |
| Read the last reply | Yes, the whole conversation | Yes (`last-reply.txt`, up to 64 KB) |
| Send text | Yes | Yes (`sendText` exists) |
| Approve a permission, answer a question | Yes, native buttons | Phase 3: screen text plus key buttons |
| Start a new session | Only outside Pitwall (server mode) | Yes (`manager.start`) |
| Push notifications | Yes, through the Claude app | Yes, web push, once installed to the Home Screen |
| Works with Pitwall quit | Yes | No, until there is a background service |
| Codex sessions | No | Yes |

## What Pitwall has today

These are the pieces a phone route can build on. All were read in this branch.

- **Session state.** `SessionManager.snapshot()` returns an `AppSnapshot`: projects, folders, and a `SessionView` per
  session with `status` (`starting`, `working`, `needs_you`, `unread`, `read`, `exited`), `needsInput`
  (`permission`, `question`, `other`), `lastMessage`, PR state, diff size, subagents and limit state
  (`src/shared/types.ts`). `onSnapshot` pushes every change. This is all a phone list needs, and it is plain JSON.
- **Last reply.** The hook keeps the first 300 characters of a reply in the event and the whole reply (up to 64 KB)
  in `last-reply.txt`. `manager.lastReply(id)` returns it when it answers the latest prompt.
- **Sending text.** `manager.sendText(id, text)` pastes and presses Enter. It refuses unless the session is idle at
  its prompt (`read` or `unread`) with no subagent at work, so Enter can never answer a question by accident.
- **Starting a session.** `manager.start(NewSessionInput)` does the whole job: identity, worktree, files, tmux, Claude,
  first prompt.
- **The terminal.** `SessionBackend` has `capture(name)` (the screen as text), `sendKeys` and `pasteText`, for both
  tmux and the host backend. This is how a phone could answer a permission menu.
- **The `pitwall` command.** `src/main/cli/server.ts` already serves `new`, `list`, `status`, `wait` and `send` as
  one JSON line each way on a unix socket. It is the right shape for a remote API, but its permissions are wrong for
  a phone: a caller is a session, proved by an HMAC token, and it can reach only its own folder and send only to
  sessions it started. A phone needs a different caller with wider rights, so it needs its own key and its own checks.
- **Notifications.** `Notifier` is an interface with `notify({ sessionId, title, body })`. `maybeNotify` already
  decides when to notify (a session turned `needs_you` or `unread`, not muted, not being viewed, not a quiet helper).
  A push sender is another implementation of the same interface.
- **Approvals.** There is no approval API. The user answers Claude's menu in the terminal. Pitwall only detects it
  (`PermissionRequest` and `Notification` hooks).

Gaps that matter for remote use:

- **Pitwall must run.** The manager, the tailers and the notifier live in the Electron main process. On macOS closing
  the window keeps the app alive, but after Quit the agents keep running in tmux and nobody watches them.
- **Nothing keeps the Mac awake.** There is no `powerSaveBlocker` or `caffeinate` in the code.
- **Codex.** There is no Codex code in this branch. The report treats Codex sessions as terminals with the same
  backend calls (`capture`, `sendKeys`, `pasteText`).

## Options

Effort is for a first useful version, by one person who knows the code.

### 1. Claude Code Remote Control

Facts below are from the official pages (`code.claude.com/docs/en/remote-control` and `/mobile`), read in full on
20 December 2026.

- **How it turns on.** `claude --remote-control "<name>"`, or `/remote-control` in a running session, or for every
  session: `/config` → "Enable Remote Control for all sessions" (the `remoteControlAtStartup` setting in user
  settings). A `true` in project or local settings is ignored.
- **What the phone gets.** The Claude app's Code tab lists sessions by name with an online dot. A connected device
  "shows the conversation in your terminal as it happens". It can send prompts and photos. Permission prompts and
  `AskUserQuestion` questions are forwarded and stay open until answered. Many slash commands work (`/compact`,
  `/clear`, `/model`, `/rename`).
- **Push.** `/config` has two switches: "Push when actions required" (permission prompts and questions) and "Push
  when Claude decides" (a long task finished). There is no finer control. Push is skipped while you type in the
  connected terminal.
- **Requirements.** A claude.ai login on Pro, Max, Ultra, Team or Enterprise. No API keys, no `setup-token` tokens,
  no Bedrock or other providers. On Team and Enterprise an Owner must turn it on.
- **Limits.** One remote session per `claude` process, which is what Pitwall has. The process must keep running
  (tmux does that). The Mac must be on; after sleep it reconnects by itself. An interactive session that can't reach
  the server for about 30 minutes disconnects until `/remote-control` is run again. Bypass permissions can't be
  selected from the app.
- **Security.** Outbound HTTPS only, no open ports. All traffic goes through Anthropic over TLS. While connected, the
  transcript (messages, replies, tool activity) is stored on Anthropic's servers. Optional Trusted Devices adds a
  biometric or passkey check on the phone.
- **Starting sessions from the phone** needs `claude remote-control` (server mode) left running in a folder. Those
  sessions are not Pitwall sessions: no Pitwall worktree, identity, hooks or row in the sidebar. With
  `--spawn worktree` they would show up as stray worktrees.

How it fits Pitwall:

- Pitwall already starts Claude with `--name "$PITWALL_TITLE"`, so the phone's list should carry Pitwall's titles.
  (Not tested: whether `--name` alone names the remote session.)
- A prompt typed on the phone goes into the same `claude` process, so Pitwall's hooks fire as usual and the desktop
  stays in step.
- It works with Pitwall quit.

Not known until tested:

- **Several accounts.** Each Pitwall account is its own config folder with its own login. The setting has to be on in
  each folder, and each session would appear under its own claude.ai account. The Claude app is signed in to one
  account at a time, so sessions on a second account may be out of sight. The docs say nothing about
  `CLAUDE_CONFIG_DIR`.
- **Bypass sessions.** The docs don't say what the phone shows for a session started with
  `--permission-mode bypassPermissions`.
- **Whether `remoteControlAtStartup` is honoured in the `--settings` file** Pitwall passes. If it is, Pitwall could
  turn it on per session with no change to the user's own settings. If not, the launcher adds `--remote-control`.

Effort: none to try (a setting per account). About a day to make it a Pitwall setting. Feel on an iPhone: the best
of all options for one conversation, since it is a native app made for it. Weak as an overview of twenty sessions.

### 2. A web app (PWA) served by Pitwall, over Tailscale

Pitwall's main process runs an HTTP server on `127.0.0.1` only. `tailscale serve` puts it on the tailnet at
`https://<mac>.<tailnet>.ts.net` with a real certificate. The iPhone runs the Tailscale app and opens the page; added
to the Home Screen it looks and starts like an app.

- **API.** A thin layer over the manager: the snapshot as a stream (server-sent events or a WebSocket), the last
  reply, send text, start a session, later capture and keys for approvals.
- **Push.** Web push works on iOS 16.4 and later, only for a web app added to the Home Screen, and the permission
  prompt needs a tap. It needs HTTPS, which the `ts.net` certificate gives. Pitwall sends the push itself to Apple's
  push service (an outbound request, the payload encrypted for the phone), so no third party reads it and no
  developer account is needed. iOS 18.4 added Declarative Web Push, which shows a notification without running a
  service worker; that suits this case. I found no solid data on how reliably iOS delivers web push in 2026, so this
  needs a real test early.
- **Tailscale facts.** Serve is tailnet-only and adds identity headers (`Tailscale-User-Login`) to each request,
  removing any the client sent. Funnel is the public version and adds none. Tailscale advises that a backend trusting
  these headers listens on localhost only. Serve needs HTTPS certificates enabled for the tailnet.
- **Limits.** Pitwall must be running (the window may be closed). The phone's Tailscale VPN must be on; when it is
  off the page simply doesn't load, while a push still arrives because it comes through Apple.

Effort: about a week for a read-only list with replies, send and start; a few more days for web push; approvals
after that. Feel: very good for the overview and quick replies. No terminal on the phone in the first version, and
that is fine.

### 3. A public relay or tunnel (Tailscale Funnel, Cloudflare Tunnel, ngrok)

The same web app, reachable from the open internet. No VPN app on the phone, but Pitwall's own login becomes the only
thing between the internet and agents that run code on the Mac. That means writing and maintaining real
authentication (passkeys, sessions, rate limits) and being scanned by bots from day one. Cloudflare Tunnel with
Cloudflare Access in front is the least bad form, since Access checks identity before a request reaches the Mac.

Effort: the PWA plus several days of auth work. Not recommended. The only gain over Tailscale is skipping one app
on the phone.

### 4. SSH and tmux from an iOS terminal (Blink, Termius)

Works today: turn on Remote Login, connect over Tailscale, and attach to Pitwall's private tmux server
(`tmux -L <pitwall socket> attach -t '=pw-<session id>'`). Mosh in Blink survives network changes.

- No overview, no push, and session ids rather than titles.
- Claude's full-screen interface on a phone keyboard is slow and easy to mistype in.
- A second tmux client shrinks the window for the desktop view too while attached.
- SSH gives the phone the whole Mac, far more than Pitwall control.

Effort: none. Feel: poor. Keep it as the fallback for when everything else is down.

### 5. A chat bot (Telegram, Slack)

Pitwall runs a bot: it messages you when a session needs you or finishes, and your reply goes to the session.
Telegram's long polling is outbound only, push is free and reliable, and inline buttons suit approvals.

- Replies and code pass through the chat service in the clear (bots are not end-to-end encrypted).
- The bot token becomes a key to the Mac; the bot must accept one chat id and nothing else.
- A chat thread is a poor view of twenty sessions.

Claude Code has its own Channels feature (Telegram, Discord, iMessage plugins, with permission relay). It is still a
research preview, it is started per session with `--channels`, and custom channels need a development flag. A
Telegram bot token allows one poller, so one bot can't be shared by many sessions this way (my reading, not tested).
It doesn't fit Pitwall's many-sessions shape.

Effort: three to five days for a Pitwall bridge. Not recommended as the main route; Remote Control does the same
job better for Claude sessions.

### 6. A native iOS app

The best possible feel: actionable notifications (Approve and Deny on the lock screen), Live Activities, Face ID.
It still needs a transport (Tailscale or a relay), so it replaces only the PWA's front end. It costs an Apple
developer account (99 USD a year), an APNs key, TestFlight builds that expire every 90 days, and a second codebase
in Swift.

Effort: several weeks, then upkeep. Not now. Revisit only if the PWA proves the idea and web push proves too weak.

### 7. Push only (ntfy, Pushover)

A second `Notifier` that posts the same title and body Pitwall already shows on the Mac.

- **Pushover:** 4.99 USD once for iOS. A message can carry a link (to the PWA, later) and a priority; emergency
  priority repeats until acknowledged.
- **ntfy:** free and open. Topic names on ntfy.sh act as passwords. A self-hosted server still needs ntfy.sh as
  upstream for instant iOS delivery.
- Either way the text goes to a third party. Sending the session title and status only, without the reply text,
  keeps code out of it.

Effort: half a day. Useful for Codex sessions and as a second channel, and it is one-way by nature. Web push from
the PWA replaces it later.

### Codex

OpenAI's phone control (ChatGPT app, May 2026) is tied to the Codex desktop app on macOS; I found nothing that says
it reaches a Codex CLI session in a terminal. So for Codex sessions in Pitwall, only Pitwall's own route (option 2,
or 4 and 7 meanwhile) works.

## A paired Pitwall app

### How it would work

- **Pairing.** Pitwall shows a QR code (Settings → Phone). It holds the Mac's public key, a one-time code and where
  to connect. The phone scans it, makes its own key pair and sends its public key. From then on each side proves
  itself with its key. Pitwall lists paired phones and can remove one, which cuts it off at once.
- **What the phone gets.** The snapshot as a live stream (every session, grouped by project, with status, PR, last
  message), the full last reply, send text, start a session, and for a session that needs you, the screen and the
  keys to answer it. Later a live terminal. Claude and Codex sessions are the same to it, since it works on
  Pitwall's sessions and terminals, not on Claude's.
- **Push.** Pitwall's `maybeNotify` already picks the moments. It gets a second sender next to the macOS one.

### How the phone reaches the Mac

| | Private network (Tailscale) | Pitwall relay |
|---|---|---|
| How | The phone connects straight to the Mac over the tailnet | Mac and phone both connect out to a small server that passes messages between them |
| On the phone | The Tailscale app, VPN on | Nothing extra |
| Server to run | None | One small one (a cheap VPS or a Cloudflare Worker) |
| Who can see content | Nobody in between | Nobody, if messages are encrypted end to end with the pairing keys; the relay passes ciphertext |
| Who can reach the Mac | Only devices in the tailnet | Only the relay, over a connection the Mac opened; no open port |
| Effort | Small | About a week more, plus running it |

The relay is the route that feels like a product: scan the code and it works anywhere. Tailscale is the route with
nothing to run. The API and pairing are the same for both, so the relay can be added later without redoing the
app. On the same Wi-Fi the phone could also connect directly, as a third path.

### Web app or native app

| | Web app on the Home Screen | Native app |
|---|---|---|
| Effort for the app | About a week | 3 to 5 weeks, then upkeep |
| Apple developer account | No | Yes, 99 USD a year |
| Install | Open a link, Add to Home Screen | TestFlight (builds expire after 90 days) or the App Store |
| Push | Web push; the Mac sends it itself, no shared secret | APNs; the sender holds a signing key, so for anyone but you it must be a server, not the Mac |
| Approve from the lock screen | No, the tap opens the app | Yes, Approve and Deny buttons on the notification |
| Face ID before acting | No | Yes |
| Live status on the lock screen | No | Yes (Live Activities) |
| Scan the pairing QR | Camera opens the link | In the app |

A native app could be written with Expo (React Native), which would let it share TypeScript types and some logic
with Pitwall, or in SwiftUI. If Pitwall's other users should get the app too, native also means a push server that
Pitwall's author runs for everyone, and App Store review.

### Prior art

- **Happy** (and its fork Happier): open-source phone apps for Claude Code and Codex. Pair by QR code, end-to-end
  encrypted through their relay. They work by starting sessions with their own `happy` command in place of `claude`
  or `codex`, so they see their own sessions, not Pitwall's (my reading of the App Store text; not tested). They
  show the design works and are worth reading before writing the protocol. They are not a replacement: no Pitwall
  overview, projects, worktrees or PR state.
- **OpenClaw's iOS app** pairs with a gateway on the user's computer by QR or setup code, the owner approves the
  pairing, and the suggested remote path is Tailscale Serve. Same shape as proposed here.

## A website with a server in the middle

Asked on 28 December: instead of an app, could Pitwall send each message to a server, and a website show it after a
login, with sending from the website added later?

Yes. Nothing stops it. It is the relay design above with two differences: the server keeps the messages instead of
only passing them on, and the phone side is a normal website with a login instead of a paired app.

### How it would work

- Pitwall opens one outbound connection to the server and stays connected. The laptop opens no port and needs no
  Tailscale.
- **Up:** the snapshot (sessions, status, PR) on every change, and each session's messages as they happen.
- **Website:** log in, see each computer running Pitwall, its sessions, each session's chat. Live updates over the
  same kind of connection.
- **Down, later:** the website stores a command ("send this text to session X"); the server passes it to Pitwall,
  which runs it through the existing `sendText` and reports back.
- **Push:** the server sends web push, so it needs no extra piece.

### What Pitwall has to gain first

Pitwall doesn't hold a session's chat today. It has the status, the first 300 characters of each reply and the
whole last reply. The full chat is in Claude's transcript files, which Pitwall already reads for search
(`src/main/history.ts`), so the reading exists but a "follow this transcript and emit each message" piece is new.
Codex keeps its transcripts in a different format and needs its own reader.

### What it costs compared with the paired app

- **Your chats are on a server.** Prompts, replies and whatever code they quote. The paired designs keep them on the
  laptop. Encrypting them with a key only your devices hold is possible on a website, and protects against a leaked
  database, but the server also serves the website's code, so it is weaker than in an app.
- **The login becomes the key to the laptop once sending works.** Anyone who gets into the account, or into the
  server, can type into your sessions, and a bypass session then runs what they type. Read-only has no such risk:
  the worst case is that someone reads the chats.
- **A server to run and pay for.** Small for one user (a hosted database with login and live updates, such as
  Supabase, or a Cloudflare Worker, is enough). Real work if other Pitwall users sign up: accounts, storage limits,
  deletion, abuse.

### What it gains

- Works on any phone or computer with a browser, nothing to install, no VPN.
- The chat is readable while the laptop sleeps or is off, up to the last message it sent.
- Read-only first is a natural, safe first version, which the paired designs don't offer as cleanly.

### Making two-way safe enough

- Off by default, turned on in Pitwall on the laptop, per computer.
- The phone's browser is paired once with the laptop by QR code and signs each command with a key the server never
  has. Pitwall checks the signature. Then a broken server or stolen password alone can't type into a session.
- Passkey login on the website, not a password alone.
- Keep `sendText`'s rule (only to an idle session), never allow turning on bypass or starting sessions in new
  folders from the website, and log every remote command in the desktop app.

### Effort

- Read-only (transcript follower for Claude, uploader, server, website with login and live chat): about 2 weeks.
- Web push: a few days.
- Two-way with signed commands: about a week.
- Codex chat: a few days once Codex sessions exist in Pitwall.

### Where this leaves the recommendation

If "log in on a website from anywhere" matters more than keeping chats off a server, this is a good route and the
read-only version is the right first step. If keeping code and chats on the laptop matters more, the paired app
over Tailscale stays the better one. The transcript follower and the remote command path in Pitwall are needed by
both, so starting either doesn't close off the other.

## Security

Whoever reaches the control surface can make an agent run any command as the user, with the user's SSH keys and
GitHub logins. A bypass session does it without asking. So the phone route has to be treated like SSH access to
the Mac.

For Remote Control, the trust is in the claude.ai account:

- Turn on two-factor sign-in for every claude.ai account used, and turn on Trusted Devices.
- Accept, or decide against, transcripts being stored on Anthropic's servers while connected. This matters for
  client or employer code.
- A stolen unlocked phone can approve anything. The phone's own lock is the guard.

For Pitwall's own web app:

- **Listen on `127.0.0.1` only.** Never on the LAN address. Tailscale Serve is the only way in.
- **Never Funnel.** Check at startup that the port isn't funnelled and refuse to serve if it is.
- **Two checks per request.** The Tailscale identity header must name the owner's login, and the device must hold a
  pairing token, made by scanning a QR code shown in Pitwall on the Mac. The header alone isn't enough: any local
  process on the Mac can call localhost and forge it. Keep this key apart from the `pitwall` command's key.
- **Tailnet rules.** An ACL that lets only the phone reach the Mac's port. Remove a lost phone from the tailnet and
  revoke its pairing in Pitwall.
- **Narrow rights by default.** Off until turned on in Settings. Start read-only plus push. Sending text, starting
  sessions and approving are separate switches. The phone can never turn on bypass permissions or change projects,
  identities or environment variables.
- **Keep `sendText`'s rule.** Text goes only to an idle session. Approvals are a separate, explicit action.
- **Treat agent output as hostile.** Render replies as text or sanitised Markdown, never HTML, with a strict content
  security policy. A reply can contain anything a web page fed the agent.
- **Web basics.** Check `Origin` on every state-changing request, no cookies without `SameSite=Strict`, rate limits,
  and a log of every remote action shown in the desktop app.
- **Push content.** Title and status by default; reply text in a push is a setting.

## Keeping the Mac reachable

- **Sleep.** A sleeping Mac runs no agents and answers nothing. On a desktop Mac, set it never to sleep on power. A
  MacBook with the lid closed sleeps unless it is on power with an external display, or sleep is disabled with
  `sudo pmset -a disablesleep 1` (heat and battery are then the user's risk). Pitwall could hold a
  `powerSaveBlocker` ("prevent-app-suspension") while any session is working; that stops idle sleep, not lid sleep.
- **Pitwall quit.** Remote Control keeps working. Pitwall's own route stops. The lasting fix is a background service
  that owns the manager and the remote API while the window comes and goes. The Pitwall host (`src/host`), a
  background process that already outlives the app, is the model for it. Until then: don't quit Pitwall, close the
  window.
- **Reboot.** After a restart nothing runs until Pitwall is opened and sessions are resumed. A login item would
  cover it; today there is none.
- **Network.** Remote Control drops an interactive session after about 30 minutes without a connection, and needs
  `/remote-control` typed again. Pitwall could notice and do that.

## Recommendation

Build the paired app in Pitwall. Do the Mac side first and put the simplest app on top of it, then decide how far
to take the app.

Remote Control is dropped, as the user asked. It stays useful only as a comparison for how approvals should feel.

### Plan

**Step 1: the Mac side and a first app (about 1.5 weeks).**

- In Pitwall: the remote API over the manager, pairing by QR code, a list of paired phones with Remove, a log of
  remote actions, all off until turned on in Settings.
- Reached over Tailscale Serve, listening on localhost only.
- The app: a web app added to the Home Screen. The session list as on the desktop, the full last reply, send text
  to an idle session, start a session in an existing folder.
- A "Keep the Mac awake while sessions work" setting (`powerSaveBlocker`).

**Step 2: push and answering (about a week).**

- Web push through the existing `maybeNotify`. Test delivery on a real iPhone early; this decides how soon native
  is needed.
- A session that needs you shows its terminal screen (`capture`) with buttons that send the keys. This works for
  Claude and Codex. It depends on each agent's menu layout, so it needs tests against the real programs.

**Step 3: decide, after using it for a few weeks.**

- **Stay with the web app** if push arrives reliably and opening the app to approve is fine.
- **Go native** if you want lock-screen Approve and Deny, Face ID, or web push proves unreliable. Needs the Apple
  account and, for push, either a key on your own Mac (your use only) or a small push server.
- **Add the relay** if keeping Tailscale on is a nuisance, or the app should work for other Pitwall users.

**Step 4: only if needed.**

- A background service so the phone works with Pitwall quit (the Pitwall host in `src/host` is the model).
- A live terminal in the app (the attach API already exists).

Until Step 1 exists: SSH with Blink over Tailscale reaches every session today, and a Pushover or ntfy sender
(half a day) would give push for both Claude and Codex.

## Open questions for the user

1. Is the app for you alone, or should every Pitwall user be able to get it? For others it needs a relay and a push
   server that you run, and the App Store.
2. Do you already use Tailscale, and is keeping its VPN on on the iPhone acceptable for the first version? If not,
   the relay moves into Step 1.
3. Would a web app on the Home Screen count as "an app" for you to start with, or is native the point?
4. If native: Expo (React Native) or Swift? Do you have an Apple developer account?
5. Is the Mac a desktop that stays on, or a MacBook you close and carry?
6. Many sessions run in bypass mode and never ask. Is approving from the phone a main need, or are "it finished"
   and "send the next prompt" the main cases?
7. Should the phone start sessions in any folder, or only in folders you allow?
8. Should archiving, PR actions and the dev server be reachable from the phone? I assumed no at first.
9. Must it work while Pitwall is quit? That decides how early the background service is needed.

## Sources

- [Remote Control, Claude Code docs](https://code.claude.com/docs/en/remote-control)
- [Claude Code on mobile, Claude Code docs](https://code.claude.com/docs/en/mobile)
- [Channels, Claude Code docs](https://code.claude.com/docs/en/channels) and
  [Channels reference](https://code.claude.com/docs/en/channels-reference)
- [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) and
  [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel)
- [Open WebUI: Tailscale integration](https://docs.openwebui.com/tutorials/auth-sso/tailscale.md) (the identity
  header names)
- [Meet Declarative Web Push, WebKit](https://webkit.org/?p=16535)
- [Sending web push notifications in web apps and browsers, Apple](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
- [PWA iOS limitations, MagicBell](https://www.magicbell.com/blog/pwa-ios-limitations-safari-support-complete-guide)
- [ntfy known issues](https://docs.ntfy.sh/known-issues/) and [ntfy FAQ](https://docs.ntfy.sh/faq/)
- [Pushover pricing](https://pushover.net/pricing) and [Pushover message API](https://pushover.net/api)
- [Work with Codex from anywhere, OpenAI](https://openai.com/index/work-with-codex-from-anywhere/)
- [Happy: Codex & Claude Code App, App Store](https://apps.apple.com/app/id6748571505) and
  [Happier, App Store](https://apps.apple.com/app/id6758554297)
- [OpenClaw iOS app docs](https://docs.openclaw.ai/platforms/ios.md)
- [Establishing a token-based connection to APNs, Apple](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
