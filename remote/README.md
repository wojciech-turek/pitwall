# Pitwall Remote

A website for reading your Pitwall sessions and their chats, writing to them and answering them, from a phone or
another computer. Design:
`docs/research/2026-12-28-pitwall-remote-design.md`.

- `server/`: one Node program. It serves the website, signs the owner in with a passkey, links computers, and stores
  and passes on sealed sessions and messages it can't read (SQLite, `node:sqlite`).
- `web/`: the website (React).
- `deploy/`: `setup.sh` prepares a fresh Ubuntu server (Node, Caddy for HTTPS, firewall, automatic updates, a
  service); `deploy.sh` builds and copies the server and website there.
- Pitwall's side is in `src/main/remote/`; what all three share (encryption, messages) is in `src/shared/remote/`.

## Your own server

1. Point a domain name at the server (or use `<ip-with-dashes>.sslip.io`).
2. On the server, as root: `bash setup.sh <domain>`.
3. From the repo: `remote/deploy/deploy.sh root@<server> [ssh key]`.
4. `journalctl -u pitwall-remote | grep setup` shows a one-time link. Open it on the device whose passkey you want;
   after that nobody else can register.
5. In Pitwall: Settings, Remote. Enter the address, link the computer, turn Remote on.
6. On the phone: add the site to the Home Screen first, open it from there, sign in, and choose Trust this device.
   Compare the code with the one Pitwall shows.

Passkeys belong to the domain name: changing it later means setting up and trusting again.

## What is built

- The session list with status, and the chats of Claude and Codex sessions (text, and one line per tool use).
- Writing to a session: the message is sealed and signed on the device, and Pitwall types it into the session's
  terminal, only while its agent is idle at its prompt.
- Answering: a question with choices (Claude's AskUserQuestion) as buttons; any other prompt (a permission request, a
  Codex approval) by showing what the terminal shows and pressing one of a fixed set of keys. Keys are pressed only
  while the session waits for the person.
- Starting a session in a folder, on a new branch named after its title. Never in bypass mode.
- Notifications by web push (on an iPhone: only for the site on the Home Screen). What one says is sealed on the
  computer and opened by the site's service worker; none are sent while the person is at the computer.
- In Pitwall, under Settings, Remote: share every session or only picked ones, trust a device until removed or for 30
  days, and a list of what devices did.

The question buttons depend on how Claude Code's question prompt takes keys (`src/shared/remote/answers.ts`, checked
by hand against Claude Code 2.1.358). If a later version changes it, "Show the terminal" still answers any prompt.

## Tests

`pnpm test` (tests/remote: encryption, server, Pitwall's service against the server) and `pnpm build && pnpm test:e2e`
(remote-web.spec.ts: the website in Chromium; remote.spec.ts: Settings, Remote in the app).
