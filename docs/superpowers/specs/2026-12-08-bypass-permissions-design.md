# Start a session in bypass permissions mode

Short design (a small change). Agreed with the user on 2026-12-08.

## Intent

When starting a session with the folder's **+**, the user wants a checkbox that starts Claude Code in bypass
permissions mode, so that session runs without permission prompts.

## What Claude Code does (December 2026 docs)

- `claude --permission-mode bypassPermissions` starts in bypass; `--dangerously-skip-permissions` is the same thing.
  A session started without it can't enter bypass later.
- `--resume` does **not** restore bypass: Claude resumes in the mode a new session would start in. The flag must be
  passed on every start.
- The first use shows Claude's one-time warning (declining exits Claude). Accepting records
  `skipDangerousModePermissionPrompt` in `~/.claude/settings.json`; added accounts link that file, so it carries over.
- Still stopped in bypass: an organisation's `disableBypassPermissionsMode`, running as root, explicit `ask` rules,
  and `rm`/`rmdir` of a critical path.

## Goals

- A **Bypass permissions** checkbox in the New session dialog, unticked every time it opens.
- A session started with it runs Claude with `--permission-mode bypassPermissions` at every start: the first, every
  resume, "Press Enter to resume", after an app restart, after a move to another account, and after resuming it from
  the archive.
- Both launchers do it: `resources/bin/pitwall-launch` (macOS with tmux or the host) and `src/host/launcher.ts`
  (Windows, and `PITWALL_LAUNCHER=host`).
- A session in bypass shows a small **Bypass** tag in its header.
- A helper started with `pitwall new` gets the mode of the session that started it (as it gets its account).

## Non-goals

- Turning bypass on or off for a session that already exists.
- A checkbox in Continue a conversation, or a per-project or app-wide default.
- Other permission modes (plan, acceptEdits, auto).
- A `--bypass` flag on `pitwall new`.

## Anti-goals

- A session that quietly comes back in normal mode after a resume (the flag must be passed every time).
- A normal session starting a bypass helper: the mode comes only from the parent session's record, which the command
  server looks up from the caller's token, never from the request or the environment.
- The checkbox remembering it was ticked, so a later session gets bypass by accident.

## Approaches

1. **A session field, carried to the launchers in the session's env, and the flag added at each start.** (Chosen.)
   `Session.bypassPermissions` is written as `PITWALL_BYPASS_PERMISSIONS=1` into `env.sh`/`env.json`, which both
   launchers read afresh at every start, and both add `--permission-mode bypassPermissions`. This is how the title and
   setup command already reach them, and resume, account moves and archive-resume all rewrite those files from the
   session record.
2. **`permissions.defaultMode: "bypassPermissions"` in the session's `hooks.json`** (passed with `--settings`). One
   file, no launcher change, but users report that a defaultMode from settings can show a confirmation that can't be
   accepted in advance, and the Windows launcher rewrites settings when it probes the hooks.
3. **`--allow-dangerously-skip-permissions` on every session.** It only adds bypass to Shift+Tab, rather than starting
   in it, which isn't what was asked.

## Design

- `Session.bypassPermissions?: boolean` (persisted; absent means normal) and `NewSessionInput.bypassPermissions?`.
- The renderer's `startSession` passes the checkbox. The IPC handler passes it through (unlike `createdBy`, the user
  chooses this).
- The starter sets it on the new session. For a session started by the command server (`createdBy`), it takes the
  parent's value and ignores the request's.
- `buildSessionEnv` adds `PITWALL_BYPASS_PERMISSIONS=1` when it is set.
- `pitwall-launch`'s `start_claude` and the host launcher's `startClaude` add `--permission-mode bypassPermissions`
  when that variable is set, before the first prompt's `--`.
- The New session dialog gets the checkbox under the branch fields, with a one-line note: Claude won't ask before
  running commands or editing files; the first time, Claude asks you to confirm.
- `SessionHeader` shows a "Bypass" tag beside the branch when `session.bypassPermissions`.
- README feature list and CHANGELOG `[Unreleased]` get a line.

## Left to the builder

- The tag's exact styling (use existing theme tokens; a warning tone).
- Test placement: launcher tests for both launchers, starter/CLI-server tests for the field and inheritance, an e2e
  check that the stub Claude receives the flag.
