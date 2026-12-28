# Pitwall Remote

A website for reading your Pitwall sessions and their chats from a phone or another computer. Design:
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

Read-only: the session list with status, and Claude chats (text and one line per tool use). Not yet: sending
messages, notifications, Codex chats, answering permission requests, choosing which sessions are shared.

## Tests

`pnpm test` (tests/remote: encryption, server, Pitwall's service against the server) and `pnpm build && pnpm test:e2e`
(remote-web.spec.ts: the website in Chromium; remote.spec.ts: Settings, Remote in the app).
