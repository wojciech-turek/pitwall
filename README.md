<p align="center">
  <img src="build/icon.png" width="128" alt="Pitwall icon">
</p>

<h1 align="center">Pitwall</h1>

<p align="center">
  <b>A Mac app for running many Claude Code agents at once, across all your projects</b>, with Codex as a second agent when you want it. Now on Windows too, in beta.<br>
  Every session gets its own worktree and the right git identity, and you can see at a glance which agent needs you.
</p>

<p align="center">
  <img src="docs/screenshots/hero.png" alt="Pitwall: sessions grouped by project in the sidebar with their status and subagents, two agents one above the other, changes and the usage of two Claude accounts on the right">
</p>

Like a pit wall in a race, you watch every car at once and only radio in when one needs you.

## The problems it solves

**You lose track of your agents.** With five agents running in three repos, you keep cycling through terminal tabs to see which one is done, which one is stuck on a permission prompt, and which one you haven't read yet.
→ Every session shows a live status: **Working**, **Needs you**, **Unread** or **Read**. The title bar counts them, macOS notifications and a red dot on Pitwall's Dock icon tell you when something changes, and **⌘J** jumps to the next session that needs you.

**Work and personal accounts get mixed up.** An agent pushes with the wrong SSH key, `gh` opens a PR from the wrong account, or commits go out with your personal email.
→ Each **project** has its own identity: SSH key, GitHub account, and commit name and email. Every git and `gh` command in that project's sessions uses them. Pitwall never runs `gh auth switch` and never touches your global git or SSH config.

**Tools that assume GitHub.** Many agent tools want a GitHub repo before they let you start.
→ Any local folder works: a repo with no remote, a subfolder of a monorepo, or a plain folder of notes or research. GitHub is optional. When it's there, you get PR status badges.

**Agents step on each other.** Two agents in one checkout overwrite each other's changes.
→ Each session gets its **own git worktree and branch**, started from your main branch. Archiving a session removes its worktree, but first warns you about uncommitted or unpushed work. Nothing is deleted silently.

**Closing the app kills your agents.**
→ Sessions run inside tmux on Pitwall's own private socket, or in Pitwall's own background process if tmux isn't installed. If you quit the app, or it crashes, your agents keep working, and they reattach when you reopen it.

**Constant context switching.**
→ Drag sessions from the sidebar into a **split view** (up to 4 panes), browse and edit files, review diffs and send your comments back to the agent, and run each session's dev server in its own tab.

**You hit your Claude limit in the middle of the work.**
→ Your **5-hour and weekly usage** sits in the corner, for every Claude account you use. **Switch** moves your running sessions to another subscription (personal beside work, say) and they carry on the same conversations. Or let a stopped session **continue by itself** when the limit resets. Or **continue it in Codex** right away, in the same worktree, with Codex's own usage tab beside Claude's.

## Screenshots

| Drag a session to split the view | Review an agent's changes and send your comments back |
| --- | --- |
| ![Dragging a session onto the right edge of a pane shows where it will land](docs/screenshots/drag-to-split.png) | ![Side-by-side diff of the agent's change, with a review comment ready to send to the agent](docs/screenshots/diff.png) |
| **Move your sessions to another Claude account** | **A dev server per session, on its own port** |
| ![Switching Claude account asks whether to move the four running sessions too](docs/screenshots/accounts.png) | ![The Server tab of a session running its dev command on its own port](docs/screenshots/server.png) |
| **Each session gets its own branch, from main** | **One identity per project** |
| ![New session dialog with branch name and base branch](docs/screenshots/new-session.png) | ![Project dialog with SSH key, GitHub account and commit identity](docs/screenshots/project.png) |

## Features

- **Projects → folders → sessions.** A project (for example "Work" or "Personal") groups the folders and repos that share one git identity. Add folders with the folder picker. Each folder can run any number of sessions, and you can give each session a title.
- **Real Claude Code in a real terminal.** The Claude tab is the actual `claude` CLI, with all your settings, plugins and skills. A Shell tab per session has the same identity and folder.
- **Live status** from Claude Code hooks: working, needs you (permission prompts, questions), unread replies and errors. Hovering a session shows its last reply. **Mark as unread** keeps a session waiting for you, and **Mute notifications** quiets a whole project (its status still shows in the sidebar). A session's subagents hang under it, collapsible, with what each is doing.
- **A built-in browser per session.** Every session has a **Browser** tab beside Claude and Shell: a real browser (Pitwall's own Chromium, so nothing to install, no Chrome and no extension) that the session's agent can use and that you can watch and use too.
  - The agent (Claude Code or Codex) gets tools to open a page, read it, click, type, press keys, pick options, upload files, scroll, take screenshots it can see, run JavaScript, and read the console and the network (headers and bodies). They are shaped like Playwright's, so the models already know them, and they never ask for permission: they only reach the session's own browser. Pitwall serves them itself (an MCP server on `127.0.0.1`, which a session reaches only with its own token), so a session that doesn't use its browser runs nothing extra.
  - It works while you look at something else: the agent's page runs off screen, and a dot on the tab shows it is being used. The agent never pulls you to the tab.
  - Each session has its own cookies and logins, so parallel sessions' dev servers (all on localhost) never mix. They survive archiving and resuming, and are deleted 30 days after a session is archived.
  - Nothing runs until the tab or a tool is used. A browser nobody looks at or uses for 15 minutes is closed and comes back on its page when it is next needed. The agent can close it (`browser_close`) or wipe its data (`browser_clear_data`); so can you, from the tab's ⋯ menu, which shows how much memory closing frees.
  - Links that open a new window become tabs inside the Browser tab (up to 8), so sign-in pop-ups work. **Open DevTools** is in the ⋯ menu.
  - A page's `alert`, `confirm` and `prompt` never open a window: they are answered at once (OK, or what the agent chose for the next one) and shown in a bar and to the agent.
  - The Server tab's **Open localhost** opens the dev server here. **Let agents use the built-in browser** in Settings turns the tools off; the tab stays.
- **Agents starting agents.** Inside a session, Claude can run `pitwall new` to hand work to a helper. The helper gets its own branch and worktree and hangs under the session in the sidebar, and while the session that started it is still open, it only tells you when it needs you. `pitwall wait` prints the helper's full reply. Turn it off in Settings. On Windows too, from Git Bash, PowerShell and cmd (see [What's different on Windows](#whats-different-on-windows)).
- **Codex as a second agent.** New session lets you choose **Claude Code** or **Codex** (OpenAI's Codex CLI), when `codex` is installed; Claude is chosen each time the dialog opens.
  - A Codex session works like a Claude one: worktree, identity, live status, notifications, the last reply on hover, subagent rows, resuming, Bypass permissions and `pitwall new`.
  - Its tab and header say **Codex**.
- **Continue in Codex, and back.** A Claude session stopped at its usage limit offers **Continue in Codex**; any session has **Continue in Codex** (or **Continue in Claude**) in its ⋯ menu and in the command palette.
  - The other agent takes over in the same worktree and branch, on its active account.
  - A conversation can't move between Claude and Codex, so the one taking over first reads a **handoff**: a file Pitwall makes from the other agent's record. It holds the requests, the replies, the commands run and the files changed, but not their output, plus the last request and the to-do list.
  - Going back resumes the agent's own conversation, with a handoff of only what the other one did since.
  - A session that's working switches when its turn ends; Cancel stops that.
- **Bypass permissions, per session.** Tick **Bypass permissions** in New session and that session's Claude runs with `--permission-mode bypassPermissions` every time it starts, resumes or moves to another account (Claude forgets the mode on a resume, so Pitwall passes it each time). Its header shows **Bypass**. Helpers it starts with `pitwall new` run the same way; helpers of a normal session never do. The first time, Claude asks you to confirm.
- **Command palette (⌘K).** Jump to any session, file, past session or action by typing; **⌘Enter** opens a session split to the right. **⌘P** opens a file in the current session.
- **Split view.** Drag sessions from the sidebar onto the middle area. A preview shows whether it will split left, right, up or down, or replace the pane. You can have up to 4 panes, resize them, and the layout survives restarts.
- **Files and changes.** Browse the session's files, edit and save them (⌘S), view split or unified diffs against the base branch, and see +/− counts in the sidebar. **Send to agent** pastes `@path` into the prompt. Select lines in a diff to comment on them, then **Send review to agent** pastes all your comments into the prompt at once.
- **Drop files onto a terminal** from Finder or Cursor to paste their paths, as in Terminal.app.
- **PR badges** (when `gh` is set up for the project): open, merged or closed, with checks status. Failing checks and unresolved review comments show above the terminal, and **Send to agent** pastes them into Claude's prompt. When a PR is merged, Pitwall offers to archive the session.
- **Usage and accounts, per agent**: a **Claude** tab and a **Codex** tab. The Codex tab shows each Codex account's limits and plan as Codex reports them. They are refreshed when you open the tab, every 5 minutes while Codex sessions are open or the tab is in view, and soon after a Codex session replies. **Add account…**, **Switch** and a session's ⋯ work there as they do for Claude, with Codex accounts and Codex sessions.
- **Claude usage meter and accounts**: your 5-hour and weekly subscription limits and when they reset. **Add account…** below the meters signs in to another Claude subscription (work beside personal) without signing the first one out; each account gets its own block, named by its email, the active one first. **Switch** makes another account the one new sessions start on and offers to move the running sessions too: idle ones restart on it and continue the same conversation, busy ones move when they finish. A session's ⋯ moves just that one, and a session stopped at a limit offers to switch to the account with the most room.
- **Continue when a limit resets.** A session Claude stopped at a limit says so above its terminal and offers **Continue at 3:05 PM**. Click it, and Pitwall types `continue` at that time if the session is still idle.
- **See what each session costs your Mac.** Hover a session for its CPU and memory. A session using a lot shows it on its row, and the title bar warns when the Mac runs short of memory or disk, with the biggest sessions one click away. Mac only, and only with tmux.
- **Search and resume past sessions.** Find a session by its title or anything said in its Claude conversation, including archived ones, and bring an archived session back in its folder to continue the same conversation: on its branch if it still exists (or from its pushed copy), otherwise on a new branch from main. The clock button on a folder's row, **Continue a conversation**, lists that folder's archived sessions and the Claude conversations you ran there outside Pitwall (with plain `claude`); picking one of those continues it in a new session on a branch of its own, starting from the branch it was on (this needs Claude Code 2.1.257 or newer). Pitwall only reads the conversation files Claude already keeps.
- **Setup, dev server and teardown commands per folder.** Setup (for example `pnpm install`) runs once in each new worktree; teardown (for example `docker compose down`) runs when you archive a session, before its folder is deleted. Archiving also stops processes the session left running, so nothing is left behind. A dev command (for example `pnpm dev`) runs in the session's own Server tab, with a button to open it in the session's Browser tab. Each session gets its own block of 10 ports, starting at `$PITWALL_PORT`, so sessions' dev servers don't collide with each other. List gitignored files such as `.env.local` in a `.worktreeinclude` file and every new worktree gets a copy. A folder's **Clean up worktrees…** removes worktrees agents left behind outside Pitwall, but only merged ones with no changes. **Open in Cursor** opens a session's worktree in Cursor.

## Requirements

- macOS on Apple silicon (for Windows, see [Windows (beta)](#windows-beta))
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`), installed and logged in
- `git`
- Optional: [Codex CLI](https://developers.openai.com/codex) (`codex`), signed in, to run Codex sessions
- Optional: `tmux` (`brew install tmux`). Without it, Pitwall keeps your agents running in its own background process, as it does on Windows.
- To build: Node 24 and pnpm
- Optional: the GitHub CLI `gh`, logged in to the accounts you use (`gh auth login`, once per account)

## Install

On Windows, see [Windows (beta)](#windows-beta).

1. Download `Pitwall-<version>-arm64.dmg` from [Releases](https://github.com/wojciech-turek/pitwall/releases) and drag Pitwall to Applications.
2. Pitwall isn't notarized yet, so macOS blocks the first launch. Open **System Settings → Privacy & Security** and click **Open Anyway**. Alternatively, run `xattr -dr com.apple.quarantine /Applications/Pitwall.app`.

### Build from source

```sh
git clone https://github.com/wojciech-turek/pitwall.git
cd pitwall
pnpm install
pnpm package                      # -> release/mac-arm64/Pitwall.app
cp -R release/mac-arm64/Pitwall.app /Applications/
```

## Updating

When a new release is out, Pitwall shows **Update available** with the changelog. Download the new DMG, quit Pitwall, and replace the app in Applications. Your agents keep running (in tmux, or Pitwall's own host) and reattach when you reopen it. macOS treats each new download as unverified, so the first launch of a new version needs **Open Anyway** again (see Install). On Windows, see [Windows (beta)](#windows-beta).

## Windows (beta)

Pitwall runs on Windows 10 and 11, with the same projects, worktrees, identities and live status. Windows has no tmux, so a small background process of Pitwall's own, the **host**, keeps the agents' terminals running while the app is closed. Windows support is new: please [report](https://github.com/wojciech-turek/pitwall/issues) what doesn't work.

### Requirements

- Windows 10 version 1809 or later, or Windows 11, on x64 or ARM
- [Claude Code](https://docs.claude.com/en/docs/claude-code/setup), installed and logged in. The native installer (`irm https://claude.ai/install.ps1 | iex` in PowerShell) is recommended; an npm install works too. Other installs (WinGet) should work but haven't been tried yet: please report if one doesn't.
- [Git for Windows](https://git-scm.com/download/win): Pitwall needs `git` for repos and their worktrees, and Claude Code uses its Git Bash for its Bash tool.
- Optional: the GitHub CLI `gh`, logged in to the accounts you use (`gh auth login`, once per account)

### Install

1. From [Releases](https://github.com/wojciech-turek/pitwall/releases), download the installer for your PC: `Pitwall-<version>-x64-setup.exe` for most PCs, `Pitwall-<version>-arm64-setup.exe` for Windows on ARM (Settings → System → About shows which).
2. Run it. The installer isn't signed yet, so Windows SmartScreen says it "prevented an unrecognized app from starting": click **More info**, then **Run anyway**. Pitwall installs for your user only (no administrator rights) into `%LOCALAPPDATA%\Programs\pitwall`, and adds a Start menu shortcut.

To update, download the new installer, quit Pitwall and run it (SmartScreen asks again). If Pitwall's background host is still running (it keeps your agents going after you quit, and stays up to 10 minutes after the last one ends), the installer says "Pitwall or its background agents are running" and offers to close them. Closing them stops your running agents; your sessions stay, and each agent resumes its conversation when you reopen Pitwall. To uninstall, use Settings → Apps. It asks the same way before closing anything, and your projects and settings stay in `%APPDATA%\pitwall`.

### What's different on Windows

- **Shortcuts use Ctrl.** In a terminal, use `Ctrl+Shift+<key>` for Pitwall's shortcuts (`Ctrl+Shift+K` opens the palette): plain `Ctrl+<key>` goes to the program running there, as in any terminal. See [Keyboard shortcuts](#keyboard-shortcuts).
- **Updating stops running agents.** The host runs from the installed Pitwall, which an update replaces. Your sessions stay, and each agent resumes its conversation when you reopen Pitwall.
- **Status hooks run in PowerShell.** Every hook starts Windows PowerShell, which takes about half a second. Claude waits for the hooks around each tool call, so tools feel a little slower than on a Mac.
- **If PowerShell scripts can't run** (most often a Group Policy that forces an execution policy, common on managed PCs; also a scanner that makes them time out), Claude still works, but the session's status and usage don't update, and its header says so and why. `%APPDATA%\pitwall\host.log` has what PowerShell said.
- **The `pitwall` command is a batch file in PowerShell and cmd** (`pitwall.cmd`; Git Bash, where Claude Code runs its commands, has its own script and no such limit). `cmd.exe` reads a batch file's arguments again, so there a first prompt with line breaks, quotes or characters like `&`, `|` and `%` goes in a file: `pitwall new "<title>" --prompt-file <path>`. Agents are told this.
- **Teardown commands run in `cmd.exe`**, so write them for cmd (`docker compose down` works the same).
- **A file in use in a worktree** (an editor's terminal there, an Explorer window) can keep Windows from deleting the folder when you archive. Archiving still finishes and tells you which folder to delete later.
- **Notifications and the taskbar:** Windows notifications, a red count on the taskbar button and a flashing button when a session needs you, instead of the Dock badge.
- **Open in Cursor** runs `cursor` from your PATH (Cursor's installer adds it).

### Where things live on Windows

- **The app:** `%LOCALAPPDATA%\Programs\pitwall`
- **App data:** `%APPDATA%\pitwall`: state, session logs, helper scripts, the `pitwall` command (`cli-bin`, first on a session's PATH), and the host's log (`host.log`)
- **Worktrees:** `%USERPROFILE%\pitwall\worktrees\<folder>\<session>`
- **The host:** a background `Pitwall.exe` process. It stops by itself 10 minutes after its last session ends.
- **Dev builds** use `pitwall-dev` for the data and worktrees, and their own host.

### Known limitations on Windows

- **Unsigned:** SmartScreen asks again for every new version (**More info** → **Run anyway**).
- **A session's screen may be cleared** when Claude starts after the setup command, or restarts (each start gets a new Windows console).
- **The usage meter doesn't update** if your user folder's path contains both an apostrophe and `$`, `` ` `` or `"`.
- **Paths longer than 260 characters** need long paths enabled in Windows. Pitwall never changes your git config, so very deep worktrees may need `git config --global core.longpaths true` from you.
- **SSH keys with a passphrase:** Git for Windows' own `ssh` doesn't use the Windows ssh-agent (or 1Password's), so it can't unlock them for the agents. A key without a passphrase works.

## Getting started

1. **Create a project.** Give it a name. Optionally pick an SSH key from `~/.ssh` and a GitHub account (from `gh auth status`). Enter the commit name and email.
2. **Add a folder** with the project's **Add folder…** button. It can be a repo, a subfolder of one, or any plain folder.
3. **Start a session** with the **+** next to the folder. Give it a title. Pitwall suggests a branch name and starts it from your main branch.
4. In the terminal, Claude Code asks whether you trust the new folder. Choose **"Yes, I trust this folder"**; the default is "No, exit".

## How it works

- **Each session runs in tmux** on a private socket (`tmux -L pitwall`), never your own tmux server, or in Pitwall's own host process when tmux isn't installed, so agents outlive the app. A small launcher script starts `claude` with `--session-id` and `--resume`, so a restarted session continues the same conversation.
- **Status comes from Claude Code hooks.** Pitwall passes its own settings file with `--settings`. The hooks append events to a per-session log, and a pure reducer turns them into the status you see.
- **Identity travels as environment variables.** Each session gets `GIT_SSH_COMMAND` (your key, with `IdentitiesOnly=yes`) and `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. The `gh` token is fetched with `gh auth token --user <account>` when the agent starts. It never appears in a command line, a file, or the app's UI.
- **Worktrees** live in `~/pitwall/worktrees/<folder>/<session>`, on branches named `pitwall/<session>` (you can rename them).
- **A Claude account is a config folder.** The default account is the folder Claude Code uses anyway (`~/.claude`). One you add gets a folder of its own in Pitwall's data folder, passed to Claude as `CLAUDE_CONFIG_DIR`; Claude Code keeps the login for it, as it does for the default one. Its history, settings, `CLAUDE.md`, commands, agents, skills and plugins are links to your default folder (on Windows, settings files are copies), and your user-level MCP servers are copied once, so an account differs only in who pays. Moving a session rewrites its environment and restarts Claude, which resumes the same conversation; anything Claude was running in the background stops. Between accounts in different organisations, Claude can't reuse its earlier thinking, so the first replies after a move reread the conversation and may use more tokens. A project that sets `CLAUDE_CONFIG_DIR` itself keeps that account.
- **Codex sessions** run `codex` with Pitwall's hooks given on its command line, together with Codex's trust for exactly those hooks.
  - Nothing is written to `~/.codex`, and hooks you haven't trusted stay off.
  - They never use Codex's shared background server, so their commands get the session's identity.
  - Codex can't be given a conversation id up front, so Pitwall records the one Codex reports and resumes it with `codex resume`.
  - A Codex account is a `CODEX_HOME` folder. One you add links your default folder's `config.toml`, `AGENTS.md`, hooks, skills, plugins, prompts and conversations, never its login. On Windows the folders are junctions and the files are copies, as for Claude's accounts.
  - On Windows Codex runs its hooks with cmd.exe, so Pitwall's hook command is `%PITWALL_CODEX_HOOK%`, which the session's environment sets to the PowerShell hook. It's tried before each start, as Claude's is, and Codex starts without it if an execution policy blocks it.
- **Continue in Codex / Claude** restarts the session's agent in place, as moving to another account does.
  - Before that, Pitwall writes `handoff/handoff.md` in the session's folder from the other agent's record: Claude's transcript, or Codex's rollout. Since the last switch, if the agent taking over resumes its own conversation.
  - The agent is then started with one line telling it to read that file. Both agents read it without asking, outside the worktree.
  - Codex's events are marked as Codex's, so a late goodbye from the agent that was stopped never changes the session's status or conversation.
- **Codex usage** comes from Codex itself: Pitwall asks `codex app-server` for each account's limits. Codex makes that request with the account's own login, as its `/status` does.
- **Usage numbers** come from the `rate_limits` that Claude Code passes to its status line command. Pitwall reads no Keychain entries and makes no API calls. If you have your own status line, Pitwall runs it too, so you still see it.

## Privacy and safety

Pitwall:

- never runs `gh auth switch`;
- never edits `~/.ssh/config`, `~/.gitconfig`, `~/.claude/settings.json` or `~/.claude.json`. Claude Code itself records folder trust in `~/.claude.json`;
- never touches your own tmux server;
- never stores your GitHub token;
- never reads, copies or stores a Codex login, and writes nothing into `~/.codex` (Codex itself records folder trust and settings there, as it always does);
- never reads, copies or stores a Claude login, and writes nothing into `~/.claude`: an added account only links to it. From `~/.claude.json` it reads who is signed in and, for an account you add, your MCP servers and whether a folder is trusted;
- never deletes work without asking.

Everything stays on your computer. Pitwall has no telemetry and no account. Apart from the `gh` calls behind PR badges, and the usage Codex looks up for its tab (through Codex, when Codex is installed: at start, and while you use Codex or look at its tab), the one network request it makes itself is this: about once a day it asks GitHub for the list of Pitwall releases, to tell you about updates. It sends nothing about you or your work. Turn it off in Settings (**Check for updates on GitHub**).

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘K` | Command palette: sessions, actions, files and past sessions (`⌘Enter` opens a session split right) |
| `⌘P` | Open a file in the current session |
| `⌘N` | New session in the active pane's folder |
| `⌘1` … `⌘9` | Go to the Nth session in the sidebar |
| `⌘J` | Next session that needs you (then the next unread one) |
| `⌘S` | Save the open file |
| `⌘W` | Close the file or diff tab. On a Claude or Shell tab with 2+ panes, close the pane (the session keeps running) |
| `⌘,` | Settings (font, update checks, version) |

On Windows the same shortcuts use Ctrl instead of ⌘ (`Ctrl+K`, `Ctrl+Enter`, …). In a terminal use `Ctrl+Shift+<key>` instead (`Ctrl+Shift+K`, `Ctrl+Shift+1`, …): plain `Ctrl+<key>` goes to the program running there. `Ctrl+S` saves in the editor. In a terminal `Ctrl+V` pastes and `Ctrl+C` copies when text is selected (otherwise it interrupts, as usual).

## Where things live

- **App data:** `~/Library/Application Support/pitwall`. This holds state, per-session event logs, the last known Claude usage, the last update check, helper scripts and `tmux.conf`.
- **Worktrees:** `~/pitwall/worktrees/<folder>/<session>`
- **tmux:** `tmux -L pitwall ls` (if you use tmux)
- **Dev builds** (`pnpm dev`) use `pitwall-dev` for all three, so they never share agents with the installed app.
- **On Windows:** see [Where things live on Windows](#where-things-live-on-windows).

## Known limitations

- **Claude asks to trust every new worktree.** Answer it once per session, in the terminal.
- **Unsaved file edits live in memory.** Unsaved changes are lost when you quit the app, so save with ⌘S first.
- **Denying a permission can leave a session on Working.** Claude Code reports nothing when you answer "No", so press Esc to clear it. (Codex does report it.)
- **Search and Continue a conversation read Claude's conversations only.** A Codex session is still found by its title. **Continue when a limit resets** is for Claude sessions only.
- **A handoff isn't the conversation itself.** The agent taking over gets the requests, the replies, the commands and the files changed, not the tool output or its reasoning. A very long conversation keeps its start and its most recent part. Pitwall can't tell when Codex hits its own limit, so going back to Claude is always from the ⋯ menu.
- **Codex on Windows hasn't been tried with real Codex yet**, only with Pitwall's stand-in for it.
- **Codex has no "add to my instructions" option.** If your Codex `config.toml` sets `developer_instructions`, Pitwall leaves them alone, and Codex sessions aren't told about the `pitwall` command.
- **Identity changes apply when an agent restarts.** After editing a project, exit Claude in a session and press Enter.
- **A pane that moves when you split or close another one is redrawn.** Open files keep their unsaved text, but lose undo history.
- **Archiving stops what the session started, unless it fully detached.** Processes that leave the session (e.g. Docker containers) aren't stopped automatically; that's what the teardown command is for.

## Development

```sh
pnpm install
pnpm dev                          # run with hot reload
pnpm typecheck
pnpm test                         # unit tests (vitest)
pnpm build && pnpm test:e2e       # end-to-end tests against the built app, with stub claude and gh
pnpm test:e2e:host                # the same, with sessions in the Pitwall host instead of tmux (PITWALL_SESSION_BACKEND=host)
pnpm test:e2e:host-launcher       # as Windows runs them: in the host, started by its launcher, with the Node stubs
```

### Develop on Windows

The same commands work in PowerShell or cmd, with Node 24, pnpm and Git for Windows. No Visual Studio is needed: node-pty ships prebuilt for Windows x64 and ARM64, and packaging uses those (`npmRebuild: false`).

- **Windows on ARM:** `pnpm install` unpacks Electron with a native module that needs the [Visual C++ ARM64 runtime](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist). Without it, install that runtime, or unpack Electron's downloaded zip into `node_modules/electron/dist` yourself (Windows' `tar -xf` does it) and write `electron.exe` into `node_modules/electron/path.txt`.
- `pnpm test` runs everything that can run on Windows: the session suites run in a Pitwall host, and the suites that need tmux, sh or ps (listed in `vitest.config.ts`) are left out. `pnpm test:e2e` already runs in the host with its launcher and the Node stubs, as `pnpm test:e2e:host-launcher` does.
- `pnpm package:win` builds `release\win-unpacked` (or `win-arm64-unpacked` on ARM), `pnpm dist:win --x64` or `--arm64` the installer, and `node scripts/verify-windows.mjs <x64|arm64>` checks one.
- `scripts\windows-smoke.ps1` checks what a script can on a real Windows machine (the installed app, the data folder's ACL, hook timing, execution policy):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows-smoke.ps1
```

Pitwall is built with Electron, React, TypeScript, zustand, node-pty, xterm.js and CodeMirror.

## Releasing

For maintainers: bump `version` in `package.json`, add a `## [X.Y.Z] - date` section to `CHANGELOG.md` (dated, not "Unreleased"), commit, push, and wait for CI to be green on that commit, **including the `windows-arm` job**: it may fail without failing CI, and it is the only place an arm64 build actually runs. For a release with Windows changes, also try the installer on a real Windows PC. Then tag `vX.Y.Z` and push the tag. The release workflow checks the tag against `package.json`, builds and signs the DMG and builds the Windows installers (x64 and arm64, both on x64 Windows, the arm64 one checked but not run), checks them, and publishes all three with the changelog section as the release notes. A version with a `-` (`0.3.0-beta.1`) is published as a pre-release.

## License

[MIT](LICENSE) © 2026 Wojciech Turek

Pitwall is an independent project. It is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic.
