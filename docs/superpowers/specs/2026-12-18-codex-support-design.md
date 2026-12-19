# Codex sessions, Codex accounts and a usage tab for each agent

Design for a project. Asked for by the user on 2026-12-18; they chose the shape and asked to have it built without
more questions ("use Claude as default, I want codex as backup, just build it, run the test you need").

## Intent

The user pays for Claude and for one or more ChatGPT subscriptions with Codex. Claude stays their main agent. Codex
is the backup, mostly for when Claude's limits run out. They want:

- **New session lets them choose Claude Code or Codex.** Claude is the default.
- **The usage panel has a Claude tab and a Codex tab**, so both subscriptions' usage is visible.
- **Several Codex subscriptions**, with Add account and Switch, as Claude has.

They know a conversation can't move between Claude and Codex.

## What Codex does (checked against Codex CLI 0.177.4, its source at `rust-v0.177.4`, and live runs)

The live checks ran real Codex in a throwaway repo, on a private tmux socket.

- **Hooks are stable.** The events are SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse,
  Stop, SubagentStart, SubagentStop, Interrupt, SessionEnd, PreCompact and PostCompact.
  - There is no Notification or StopFailure event.
  - The payloads have the same field names as Claude's: `hook_event_name`, `session_id`, `tool_name`,
    `last_assistant_message`, `agent_id`, `agent_type`, `source`, `transcript_path` and `prompt`. So
    `resources/bin/pitwall-hook` reads them unchanged.
- **Hooks can be passed per run.** `-c hooks={...}` adds them in the "session flags" layer. Codex only runs hooks it
  trusts, and trust can be passed in the same layer: `state={"/<session-flags>/config.toml:<event>:0:0"={trusted_hash=...}}`.
  - The hash is `sha256:` plus the hex SHA-256 of the sorted-key JSON of
    `{event_name: "<snake_case event>", hooks: [{type: "command", command, timeout, async: false}]}`.
  - Computed in TypeScript, these hashes were accepted by real Codex, and every hook fired.
  - Nothing is written to `~/.codex`, and hooks the user hasn't trusted stay off. This is safer than
    `--dangerously-bypass-hook-trust`, which runs every enabled hook.
- **The shared background server.** Codex normally hands work to a shared app-server daemon. Any `-c` override rules
  it out, and Codex then asks for `--no-daemon`. So Pitwall always passes `--no-daemon`.
  - In this mode the session's environment reaches Codex's commands: `printenv` printed the session's own variable.
    This is what Pitwall's identity model needs (`GIT_SSH_COMMAND`, `GH_TOKEN`, `PITWALL_PORT`).
- **Conversation ids.** Codex can't be given an id up front. SessionStart carries `session_id`. For a new session,
  SessionStart comes with the first prompt; for a resume, with the first prompt after it.
  - `codex resume <id>` continues the conversation. An unknown id exits 1 with "No saved session found".
  - `/quit` ends with SessionEnd.
- **Denying an approval sends Interrupt**, so a Codex session never sticks on Working after "No".
- **Startup prompts.** An "Update available" prompt can block startup. `-c check_for_update_on_startup=false` turns
  it off for Pitwall's sessions only.
  - Folder trust: Codex keys trust to the main repo for a worktree (`resolve_root_git_project_for_trust`), so it asks
    at most once per repo.
- **Extra instructions.** `-c developer_instructions="..."` reaches the model as a developer message. Codex has no
  append-only option, so a user's own `developer_instructions` would be replaced.
- **Bypass.** `--dangerously-bypass-approvals-and-sandbox` starts with no confirmation. It is per run, like Claude's
  flag.
- **Accounts.** Each `CODEX_HOME` folder has its own login. In a new, empty folder Codex shows its sign-in screen;
  `codex login` signs in from a terminal, and `codex login status` exits 0 when signed in.
  - A conversation is found by id in the folder's database, or else by its rollout file under `sessions/`. A second
    folder whose `sessions` links to the first's read the first's conversation (`thread/read` through
    `codex app-server`). So moving a session between Codex accounts works the way it does for Claude.
- **Usage without reading credentials.** `codex app-server` (stdio JSON-RPC) answers:
  - `account/read`: email, plan type and workspace name;
  - `account/rateLimits/read`: the primary (300 min) and secondary (10080 min) windows, with `usedPercent` and
    `resetsAt` in seconds.

  Pitwall never opens `auth.json`.

## Goals

- **Agent choice in New session.**
  - A choice of **Claude Code** or **Codex**, with Claude selected every time the dialog opens.
  - Offered only when `codex` is found, and not on Windows.
- **A Codex session works like a Claude session.**
  - Live status: Working, Needs you (PermissionRequest), Unread or Read (Stop and Interrupt), Exited.
  - Notifications, the Dock badge, the last reply on hover, and subagent rows.
  - "Press Enter to resume", relaunch after an app restart, and resume from the archive.
  - Bypass (Codex's own flag at every start), a first prompt from `pitwall new`, and the agent note about the
    `pitwall` command.
  - The Shell and Server tabs, ports and identity are unchanged.
  - Its tab is labelled **Codex**, and its header shows a **Codex** tag.
- **Both launchers.** `resources/bin/pitwall-launch` (tmux) and `src/host/launcher.ts` (no tmux on macOS) both run
  Codex.
- **Helpers.** `pitwall new` starts a helper on the parent's agent unless `--agent claude|codex` says otherwise.
- **Codex accounts.** The default is `$CODEX_HOME` or `~/.codex`. Added accounts are folders in Pitwall's data
  folder, passed as `CODEX_HOME`.
  - Each one links what the default shares: `config.toml`, `AGENTS.md`, `hooks.json`, `sessions`,
    `archived_sessions`, `skills`, `plugins`, `rules`, `prompts` and `history.jsonl`. The login and the databases are
    never linked.
  - Add account (a sign-in terminal running `codex login`), Sign in again, Copy settings from Default, Remove,
    Switch, moving running sessions, and a session's ⋯ Move.
- **Usage tabs.** The usage panel gets **Claude** and **Codex** tabs; the last one picked is remembered.
  - The Codex tab lists each Codex account's email and plan, with 5h and Week bars, read from `codex app-server`.
  - Codex is asked for the numbers:
    - once when Pitwall starts, and when the tab is opened (unless the numbers are under a minute old);
    - every 5 minutes, but only while a Codex session is open or the tab is in view (or was, in the last 15 minutes);
    - 20 s after a Codex session replies.
  - Someone who never uses Codex in Pitwall has Codex asked once per start, not all day.

## Non-goals

- Moving a conversation between Claude and Codex. A "continue in Codex" handoff at Claude's limit is the next
  project.
- Codex on Windows (the PowerShell hook isn't checked against Codex, and CI is the only Windows test there is).
- Searching the text of Codex conversations, and continuing Codex conversations run outside Pitwall. A Codex session
  is still found by its title.
- Continue-at-reset and the limit banner for Codex. They rely on Claude's StopFailure.

## Anti-goals

- **Writing to `~/.codex`.** This covers trusting hooks there, editing its `config.toml`, and copying `auth.json`.
- **A Codex session's commands running without the project's identity.** This is why the shared daemon is never
  used.
- **Pitwall starting a new Codex conversation over one whose rollout exists.** On a failed resume, Codex's error
  stands and Enter tries again.
- **A Claude session picking up Codex behaviour, or the reverse.** The agent is fixed when the session starts.

## Approaches

1. **Agent on the session; each launcher branches on `PITWALL_AGENT`.** (Chosen.)
   - `Session.agent` reaches the launchers through `env.sh`/`env.json`, as bypass does.
   - The session folder gets `codex-hooks.toml` (the `-c hooks=` table with trust) and `codex-note.toml` (the note as
     a TOML string), written by the app.
   - Everything already keyed on events, such as the reducer, notifications and the mover, keeps working, with a few
     Codex cases.
2. **A separate Codex session type and manager.** This would duplicate worktrees, identity, ports, archive and the
   sidebar for what are, to Pitwall, the same kind of thing.
3. **Codex through its app server (JSON-RPC) instead of its TUI.** This needs a chat UI of Pitwall's own; the user
   wants the real CLI in a terminal, as with Claude.

## Design

### Data

- `AgentKind = 'claude' | 'codex'`. `Session.agent?: AgentKind`; absent means Claude.
- `Session.claudeSessionId` holds the agent's conversation id. For a new Codex session it is `''` until the first
  SessionStart, and `syncSid` records it as it already does after a `/clear`.
- `Session.account` names an account of the session's own agent.
- `AppSettings.codexAccounts?: { id, dir, addedAt }[]` and `activeCodexAccount?: string`. Ids are `cdx_` plus 8
  characters; the default is `'default'`, as for Claude.
- `NewSessionInput.agent?`; `NewSessionDefaults.codex: boolean` (Codex can be offered).
- `AccountView.agent` and `AccountView.plan?`. `getAccounts()` returns both agents' rows; the renderer filters by tab.
- `HookEvent.agent?` on `pitwall:launch`.

### Launch (both launchers)

- **New:**
  `codex --no-daemon -c hooks=<codex-hooks.toml> -c check_for_update_on_startup=false
  [-c developer_instructions=<codex-note.toml>] [--dangerously-bypass-approvals-and-sandbox] [-- <first prompt>]`.
- **Resume:** the same flags after `codex resume`, then the id. Used when `claude-id` has an id and a rollout for it
  exists under `$CODEX_HOME/sessions` or `archived_sessions`.
- **Decision table:**
  - With no id, or an id with no rollout, a new conversation starts, except right after a move. There a missing
    rollout logs `pitwall:move-failed` and the session goes back.
  - A failed resume never starts over.
- The first prompt is handled as for Claude (`initial-prompt.txt` and `pitwall:prompt-pending`).
- `pitwall:launch` carries `agent: "codex"`, and `prompt: true` when a first prompt is being given.
- Verified with real Codex, through `resources/bin/pitwall-launch` and session files written by the new code:
  - Pitwall's existing `pitwall-hook` read Codex's events;
  - a first prompt starting with "- " arrived intact after `--`;
  - the session's environment reached Codex's commands, and the agent note reached the model;
  - quitting, then Enter, resumed the same conversation;
  - an account folder that couldn't see the conversation logged `pitwall:move-failed` without starting Codex.

### Status

- **Reducer changes:**
  - `pitwall:launch` for Codex goes to idle, not starting: Codex reports nothing until a prompt. With a first prompt
  coming it stays starting, so `pitwall wait` never mistakes the gap for a finished turn.
  - `Interrupt` while busy goes to idle.
- `warnIfSilent` applies to Codex only while a first prompt is pending, with Codex's wording.
- The subagent sweep (Claude transcripts) skips Codex sessions.

### Accounts and moves

- `accounts.ts` gets agent-aware helpers. A project that sets `CODEX_HOME` pins its Codex sessions, as
  `CLAUDE_CONFIG_DIR` pins Claude ones.
- A `CodexAccounts` service mirrors `AccountsService`:
  - list, begin, finish and cancel add, remove, copy settings, set active;
  - its own sign-in terminal (`login-<cdx id>`);
  - identity from `account/read`; a duplicate is the same email and workspace.
- `CodexUsage` polls `codex app-server` for each account, keeps the last values in `codex-usage.json`, and pushes
  changes.
- **`AccountMover` works per agent:**
  - the session's agent decides which accounts it can move to;
  - a Codex move finishes on its `pitwall:launch`, and fails on `pitwall:move-failed`;
  - Claude-only steps are skipped for Codex: copying the folder's trust, dropping the status-line report, and
    typing `continue` after a limit.

### UI

- **New session:**
  - an Agent control, Claude Code or Codex, shown when Codex is available;
  - the title placeholder and the bypass help text change with the agent.
- **Session:** the terminal tab reads **Codex**, the header shows a **Codex** tag, and the ⋯ Move lists the
  session's own agent's accounts.
- **Usage panel:** a Claude/Codex tab row. The Codex tab says when Codex isn't installed. The sign-in dialog and the
  Switch dialog name the right agent.

## Left to the builder

- Exact wording, the styling of the tab row and the Codex tag, and test layout.
- How often the Codex usage poll runs, within "every few minutes, and soon after a Codex reply".

## Follow-up (2026-12-19): Continue in Codex, and Codex on Windows

The user asked for "Continue in Codex", on Windows too, and for switching at any time, not only at a limit.

### Switching agent in place

- **Where it's offered:**
  - "Continue in Codex" on the limit banner of a Claude session;
  - "Continue in Codex" or "Continue in Claude" in a session's ⋯ menu and in the command palette.
- **The session stays the session.** It keeps its worktree, branch, title and PR. Only its agent changes, and its
  account becomes that agent's active one.
  - A new session per switch was rejected: uncommitted work would stay behind in the old worktree.
  - `AgentSwitcher` (`src/main/sessions/switcher.ts`) does the switch, then restarts the agent as a move does.
  - A working session waits for its turn to end. `switchTo` is saved, a banner offers Cancel, and a restart of
    Pitwall keeps the request.
- **What carries over.** A conversation can't move between the agents, so `handoff.ts` renders `handoff/handoff.md`
  in the session's folder from the other agent's record.
  - The record is Claude's transcript, or Codex's rollout. For Codex 0.170+ that's the `item_completed` items;
    for older versions, the message events and tool calls.
  - The handoff has the requests, the replies, one line per command or edit, the files changed, the last to-do
    list or plan, and the last request and reply.
  - It never has tool output or reasoning. It keeps the start and the most recent 60 KB.
  - The agent is started with one line pointing at the file (`initial-prompt.txt`), which the launchers now give on
    resume too: `claude --resume <id> -- <prompt>`, `codex resume <flags> -- <id> <prompt>`.
- **Going back.** The other agent's conversation id is kept in `agentIds`. Switching back resumes it, if that
  agent's account can still find it, and the handoff covers only what happened since `switchedAt`. If it can't be
  found, a new conversation starts with the whole handoff.
- **Telling the agents' events apart.** Codex's hook command ends with `codex`, and the hook writes
  `"agent":"codex"`.
  - The reducer remembers which agent the last `pitwall:launch` started. It ignores hook events from the other
    agent: the stopped one's late goodbye.
  - A launch of a different agent clears `limitHit`.
  - `syncSid` takes only the current agent's conversation ids, and `pastClaudeIds` only gets Claude's.

### Checked with the real CLIs (2026-12-19)

- **Codex 0.177.4, through `pitwall-launch`:**
  - The handoff prompt was taken as the first prompt. Codex read the file in the session's folder, outside the
    worktree, without asking, and answered with the codeword it held.
  - `resume -- <id> <prompt>` resumed the same conversation: it remembered the earlier codeword and read a new one.
  - Every hook event carried `"agent":"codex"`.
  - `handoff.ts` read that real rollout correctly.
- **Claude Code 2.1.353:**
  - `--resume <id> -- <prompt>` submits the prompt into the resumed conversation.
  - **`--add-dir` makes Claude ask to trust the folder ("Adding a new directory… Yes, add it / No, exit") at each
    start, so it isn't used.** Claude read the handoff outside the worktree without asking, in auto mode and in
    manual mode.
- The test conversations were deleted afterwards, and nothing was added to `~/.codex/config.toml`.

### Codex on Windows

- **Hooks:** Codex runs a hook's command with `%ComSpec% /C "<command>"` (in `hooks/src/engine/command_runner.rs`),
  with Codex's own environment.
  - Pitwall's hook command is `%PITWALL_CODEX_HOOK%`. `env.json` sets that to
    `"<powershell>" -NoProfile … -File "<pitwall-hook.ps1>" "<events>" <session> codex`.
  - This keeps `-c hooks=…` about 2 KB, so it stays under cmd.exe's 8191 characters even after the escaping an npm
    `codex.cmd` needs.
  - A path containing `%` gets no hooks.
  - The trust hash is of the command as written, `%PITWALL_CODEX_HOOK%`, which Codex uses on Windows (no
    `command_windows`).
- **Before each start**, the host launcher tries the hook as it tries Claude's. If an execution policy blocks it,
  Codex starts without `-c hooks=` and a banner says so.
- **Accounts:** junctions for folders and copies for files, as for Claude. `codex app-server` and `codex login` start
  through cmd.exe when Codex is a `.cmd`.
- **Tests:** `tests/fixtures/bin/codex.mjs` (run by `codex.cmd`) is the Node stand-in. It runs hooks exactly as
  Codex does on Windows. `windows-scripts.test.ts` runs `cmd.exe /C "%PITWALL_CODEX_HOOK%"` as Codex does.
- **Not yet tried with real Codex on Windows:** Codex's own Windows start-up screens (sandbox setup) would show in
  the terminal for the user to answer.
