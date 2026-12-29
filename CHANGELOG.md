# Changelog

All notable changes to Pitwall are listed here, newest first. Pitwall shows these notes when an update is available, before you download it.

## [0.9.1] - 2026-12-30

### Added

- A Settings button at the foot of the sidebar. On Windows there was no visible way into Settings, only the
  shortcut, because the menu bar is hidden there.

### Changed

- Settings → Remote: the server address is filled in with `pitwallremote.party` until the computer is linked. A
  server of your own still works: type its address instead.

## [0.9.0] - 2026-12-29

### Added

- **Pitwall Remote: your sessions from your phone.** A website you host yourself shows this computer's sessions and their chats, and lets you write to them, answer them and start new ones. It is off until you link a server and turn it on under **Settings → Remote…**, on macOS and Windows.
  - **You run the server.** It is one small Node program for a cheap Linux machine; `remote/README.md` in the repository has the setup script and the steps. Sign-in is by passkey, and only the first person to open the one-time setup link can register.
  - **The server can't read your chats.** Session names, chats and notifications are sealed on this computer with a key the server never has. A phone or browser gets that key only when you approve it here, by comparing a six-digit code that both show.
  - **Read.** The session list with each session's status, and the chats of Claude and Codex sessions: what you wrote, what the agent replied, and one line per tool it used. A chat opens with its last messages and loads older ones as you scroll up.
  - **Write and answer.** Send a message to an idle session, or stop one that is working. A question with choices shows as buttons. Any other prompt (a permission request, a Codex approval) shows what the terminal shows, with its choices as buttons and a box for a typed reply; nothing is pressed if the terminal has changed since you read it.
  - **Start a session** in any folder, on a new branch named after its title. Never in bypass mode.
  - **Notifications** on the phone when a session needs you, and if you want when one finishes. On an iPhone they need the site added to the Home Screen. None are sent while you are using this computer.
  - **You stay in control here.** Remote turns itself off after 8 or 24 hours unless you choose otherwise, and by default deletes this computer's chats from the server when it does. Share every session or only the ones you pick. Trust a device until you remove it or for 30 days. Two switches say whether trusted devices may write to sessions and start them. A list shows what your devices did, and a **Remote on** pill in the title bar shows while it is on.
  - Limits: whoever controls your server could change the website's code, and with it use a trusted device's access, so host it on a machine you control. The question buttons follow how Claude Code's question prompt takes keys today; if a later Claude Code changes that, **Show the terminal** still answers any prompt. Images in a chat are not shown.

## [0.8.3] - 2026-12-23

### Fixed

- **The agent's screenshots of a scrolled page were black.** `browser_take_screenshot` pictured the top of the page wherever it was scrolled, with everything off screen black; screenshots of one element had the same fault. They now show what is on screen, and an element taller than the window comes out whole.
- A screenshot taken just after another browser action, with the page off screen, could now and then come out as one flat colour on macOS.

## [0.8.2] - 2026-12-21

### Fixed

- **Google sign-in in the built-in browser.** Google still refused it with "This browser or app may not be secure". The browser no longer calls itself Chrome at all: it says what it is (Chromium inside Pitwall), which Google's sign-in and Cloudflare's check both accept. A site that only lets in browsers it knows by name may now say the browser isn't supported.

## [0.8.1] - 2026-12-21

### Fixed

- **The built-in browser was turned away by sites that check for bots.** Cloudflare's "Verifying you are human" never finished (vinted.pl, for one), and Google refused sign-in with "This browser or app may not be secure". The browser called itself Chrome in its user agent but not in its brand list; it now says the same in both, in pages and in frames from other sites.
- The agent's `browser_evaluate` now waits for an async function's result instead of returning `{}`.

## [0.8.0] - 2026-12-21

### Added

- **A built-in browser in every session, on macOS and Windows.** Sessions have a **Browser** tab beside Claude and Shell. It is Pitwall's own Chromium: there is nothing to install, no Chrome and no extension.
  - **The agent can use it.** Claude Code and Codex get browser tools without any setup: open a page, read it, click, type, press keys, choose options, upload files, scroll, take screenshots, run JavaScript, and read the console and network requests with their headers and bodies. The tools don't ask for permission; they only reach the session's own browser.
  - **You can watch and use it.** The tab has an address bar, back, forward and reload. A dot on the tab shows when the agent is using the browser. The agent's work never switches you to the tab, and it carries on while you look at another tab or session.
  - **Each session has its own cookies and logins**, so sessions testing the same app on localhost don't sign each other out. They are kept through archive and resume, and deleted 30 days after the session is archived.
  - **It uses memory only when used.** Nothing runs until the tab or a tool is used. A browser that is neither on screen nor used for 15 minutes is closed and reopens on its page when needed. The agent can close it or wipe its data, and so can you from the tab's ⋯ menu (**Close browser**, which says how much memory it frees, and **Clear browsing data…**).
  - **New windows become tabs** inside the Browser tab (up to 8), so sign-in pop-ups work. **Open DevTools** is in the ⋯ menu.
  - **Page dialogs never block.** `alert`, `confirm` and `prompt` are answered at once (OK by default) and shown in a bar above the page; the agent is told, and can choose the answer to the next one.
  - The Server tab's **Open localhost** button now opens the dev server in the Browser tab.
  - **Let agents use the built-in browser** in Settings turns the tools off and leaves the tab.
  - Sessions that were already running get the tools the next time their agent starts (exit it and press Enter).
  - Limits: on macOS a page that is off screen animates slowly (its timers and network run at full speed); pages inside frames from another site aren't in the page's text tree; DevTools opens in its own window; an agent started while Pitwall is closed has no browser tools until it is restarted.
- **The `pitwall` command on Windows.** Agents in a Windows session can now start helper sessions too: `pitwall new`, `list`, `status`, `wait` and `send` work in Claude and Codex sessions and in the Shell tab, as on macOS.
  - It works from Git Bash (where Claude Code runs its commands), PowerShell and cmd.
  - In PowerShell and cmd the command is a batch file, so a first prompt with line breaks, quotes or characters like `&`, `|` and `%` should go in a file: `pitwall new "<title>" --prompt-file <path>`. Agents are told this. Git Bash has no such limit.
  - Sessions that were already running pick it up the next time their agent starts (exit it and press Enter, or restart Pitwall after the update).
  - **Let agents start sessions with the pitwall command** in Settings turns it off, as on macOS.

### Fixed

- `pitwall wait` could give the session's previous reply instead of the one that had just finished, when it answered in the instant the turn ended.

## [0.7.0] - 2026-12-19

### Added

- **Codex as a second agent, on macOS and Windows.** New session lets you choose **Claude Code** or **Codex** (OpenAI's Codex CLI), when `codex` is installed. Claude is chosen each time the dialog opens.
  - A Codex session gets everything a Claude session does: its own worktree and identity; live status (Working, Needs you, Unread); notifications; the last reply on hover; subagent rows; resuming after Pitwall restarts or from the archive; Bypass permissions; and `pitwall new`.
  - Its terminal tab and header say **Codex**.
  - Helpers started with `pitwall new` run the same agent as the session that started them, unless `--agent claude` or `--agent codex` says otherwise.
  - On Windows, Codex runs Pitwall's PowerShell hook through cmd.exe. It's checked before each start, as Claude's is; if an execution policy blocks it, Codex starts without it and a banner says so.
- **Continue in Codex, and back to Claude.** A Claude session stopped at its usage limit offers **Continue in Codex** beside **Continue at …**. Any session can switch at any time from its ⋯ menu or the command palette (**Continue in Codex**, **Continue in Claude**).
  - The other agent takes over in the same worktree and branch, on its active account.
  - It first reads a handoff that Pitwall makes from the other agent's record: the requests, the replies, the commands run and the files changed, the last request, and the to-do list.
  - Switching back resumes that agent's own conversation, and its handoff covers only what the other agent did in between.
  - A session that's working switches when its turn ends, and a banner offers Cancel until then.
- **A usage tab per agent.** The usage panel has **Claude** and **Codex** tabs. Codex's shows each account's 5-hour and weekly usage and its plan, as Codex reports them. Pitwall asks Codex for them when it starts and when you open the tab. After that it asks every 5 minutes while Codex sessions are open or the tab is in view, and shortly after a Codex session replies.
- **Several Codex accounts.** In the Codex tab:
  - **Add account…** signs in to another ChatGPT subscription in its own folder (`CODEX_HOME`), which shares your Codex settings and conversations with the default one.
  - **Switch** makes it the account new Codex sessions start on, and offers to move the running ones. A session's ⋯ moves just that one, and it continues the same conversation there.

## [0.6.1] - 2026-12-08

### Fixed

- On a computer without the GitHub CLI (`gh`), the project dialog showed "Command not found: gh" every time it opened. GitHub is optional: the GitHub account list is now just empty, with "None" chosen.

## [0.6.0] - 2026-12-08

### Added

- **Bypass permissions per session.** New session has a **Bypass permissions** checkbox (unticked each time). A session started with it runs Claude with `--permission-mode bypassPermissions` at every start, including resumes, restarts and account moves, and shows **Bypass** in its header. Helpers it starts with `pitwall new` take its mode.

## [0.5.6] - 2026-12-03

### Fixed

- On Windows, adding a Claude account (or signing in to one again) showed "Cannot create process, error code: 2" instead of the sign-in. Pitwall now finds Claude Code for the sign-in the same way it does for a session.

## [0.5.5] - 2026-11-25

### Fixed

- After Pitwall had been open for a long time, terminals could stop starting ("posix_spawnp failed."), in Pitwall and in every other app on the Mac, until Pitwall was quit. Each terminal Pitwall opened, including one shown again after being hidden for a while, kept one of the Mac's 511 terminal slots for good. They are now given back when the terminal ends.

## [0.5.4] - 2026-11-25

### Fixed

- Selecting text with the mouse in a terminal (the Shell tab above all) did nothing: the highlight vanished as soon as you let go, and nothing reached the clipboard. Text you drag over, double-click or triple-click is now copied when you let go and stays highlighted until you click or press a key. That key is typed as usual, also when you had scrolled back.
- Sessions that were already running when you update get terminal setting changes like this one at once, without being restarted.

## [0.5.3] - 2026-11-20

### Fixed

- A session kept showing helpers (subagents) as running, with the timer counting, after Claude had stopped them itself, for example when it stopped a workflow. Claude doesn't report that stop, so Pitwall now reads it from the helper's transcript and shows the helper as finished within a few seconds.

## [0.5.2] - 2026-11-17

### Fixed

- A session whose helper (a subagent or teammate) had failed, for example at a usage limit, kept showing that helper as running, so a move to another account waited for it forever. A helper that fails now counts as finished.
- A session stopped at a usage limit moves to another account at once, without waiting for its helpers: they run on the same account and are stopped too.

## [0.5.1] - 2026-11-17

### Fixed

- After switching accounts with running sessions, many of them showed a red warning triangle ("Exited") although they had restarted and were running fine. The Claude that Pitwall stops to move a session reports its end a few seconds late, after the new one has started, and Pitwall took that for the new one exiting. It is now ignored.

## [0.5.0] - 2026-11-16

### Added

- **Switch Claude accounts.** "Add account…" under the usage meters signs in to another Claude subscription (say, work beside personal) without signing the first one out. **Switch** on an account makes it the one new sessions start on, and offers to move your running sessions too: idle ones restart on it and carry on the same conversation, busy ones move when they finish. One session can be moved from the ⋯ in its header, and a session stopped at a limit offers "Switch to" the account with the most room. If a conversation can't continue on the other account, the session goes back to the one it was on. Pitwall stores no login: each account is a folder of its own that Claude Code signs in to, sharing your history, settings, plugins and skills with your usual one.

### Changed

- The usage meters list every account, the active one first, and say how old an account's numbers are when no session has run on it for a while.
- A project that sets `CLAUDE_CONFIG_DIR` in its extra variables keeps that account: its sessions are never moved.

## [0.4.0] - 2026-11-15

### Added

- **Continue when a limit resets.** A session Claude stopped at a limit shows "Claude stopped at a limit." and offers "Continue at 3:05 PM"; click it and Pitwall types `continue` then, if the session is still idle.
- **Review an agent's changes and send the review in one go.** Select lines in a diff, add a comment, and "Send review to agent" pastes every comment into Claude's prompt.
- **Failing checks and open review comments on a session's PR** show above its terminal, and "Send to agent" pastes them into Claude's prompt.
- **A Server tab for your dev server, with ports of its own.** Set a folder's dev command, and each session runs it in its own tab, next to Claude and Shell, with a button to open it in the browser. Each session gets `$PITWALL_PORT` and the 9 after it, so dev servers in different sessions don't collide.
- **`.worktreeinclude`.** List gitignored files such as `.env.local` there, and every new worktree gets a copy.
- **See a session's subagents.** While Claude runs subagents, each one hangs under its session in the sidebar, showing what it's doing and when it's done. Click the arrow to fold them away. A subagent still working in the background no longer marks its session as Working after Claude's reply; its own row shows it's running.
- **Agents can start sessions of their own.** Claude in a Pitwall session can use the `pitwall` command (`pitwall new` and friends) to hand work to a helper, which gets its own branch and worktree and hangs under the session that started it, in the sidebar and in ⌘J order; the hover card says who started it. A finished helper stays quiet, with no notification and no Dock badge, while the session that started it is still open; one that needs you still tells you. `pitwall wait` prints the helper's full reply. Turn it off in Settings. macOS only.
- **Clean up worktrees.** A folder's ⋯ menu lists worktrees agents made outside Pitwall and removes the ones that are merged and unchanged. It never touches worktrees with changes or anything running, or any of your sessions' worktrees.
- **See what each session costs.** Hover a session for its CPU and memory. A session using a lot shows it on its row, and the title bar warns when your Mac runs short of memory or disk, with the biggest sessions one click away. Mac only, and only with tmux.

### Changed

- **tmux is now optional on macOS.** Without it, Pitwall keeps your agents running in its own background process, as it does on Windows. If you have tmux, nothing changes.
- **The usage meter shows each Claude account.** Projects that use their own `CLAUDE_CONFIG_DIR` get their own 5-hour and weekly bars, named by the account's email, with the selected session's account on top.

### Fixed

- **Typing stays quick with many sessions open.** A terminal you haven't looked at for a minute stops receiving output in the background, and catches up instantly when you open it again.

## [0.3.5] - 2026-11-04

### Added

- **A red dot on Pitwall's Dock icon** whenever a session needs you or has an unread reply, gone once you've caught up. It's part of the icon itself, so it shows even if Pitwall's badges are turned off in System Settings → Notifications (when they're on, the count badge sits on top of it). Muted projects don't count.
- **Pin a session to the top of its folder.** "Pin to top" in a session's ⋯ menu keeps the ones you come back to for small jobs at the top, marked with a pin. "Unpin" puts it back in place.
- **Resize the sidebar** by dragging its right edge, anywhere from 200 to 480 pixels wide. Pitwall remembers the width; double-click the edge to go back to the default.

### Changed

- **Each session status has its own icon** instead of a coloured dot: a hand when Claude needs you, a spinner while it works, a check when it has finished (green until you look at it), and a warning if Claude stopped unexpectedly. Quitting Claude yourself shows a calm stop icon instead.
- **A session's pull request shows as a chip** with an icon for open, draft, merged or closed, its number, and whether its checks pass (✓), fail (✗) or are still running (○). Once a PR exists, the chip takes the place of the +/− line counts, which stay in the hover card. A session whose PR is merged fades, so the ones still in play stand out.

### Fixed

- **A session that moves on to a new branch after its PR is merged no longer shows that PR.** The chip goes away until the new branch has a PR of its own.

## [0.3.3] - 2026-11-03

### Changed

- **Folders and sessions are easier to tell apart in the sidebar.** Each folder has a folder icon, and its sessions hang off a thin line beneath it, so an idle session no longer looks like another folder.

## [0.3.2] - 2026-11-02

### Fixed

- **No black strip under the terminal's last line.** 0.3.1's fix for the clipped last line left a thin black bar below it; it's the terminal's own colour now.
- **Windows: a teardown command that runs too long is reported as stopped only once it is.** Before, the archive dialog could say so a few seconds early, while the command was still being stopped.

## [0.3.1] - 2026-11-01

### Added

- **Continue a conversation**, from the clock button on a folder's row. It lists the folder's archived sessions and the Claude conversations you ran there outside Pitwall (with plain `claude`), newest first, and searches their titles and text. Picking an outside conversation continues it in a new session on a branch of its own, starting from the branch it was on (or main), and Claude remembers everything said. Continuing a conversation from outside Pitwall needs Claude Code 2.1.257 or newer. Changes you haven't committed in the folder stay there. If the conversation was used in the last few minutes, Pitwall asks first, since it may still be open in a terminal. Pitwall only reads Claude's conversation files, never changes them.
- **The version in the title bar**, small and dim after the name, so you can always see which Pitwall you're on.

### Fixed

- **The terminal's last line is never cut off at the bottom.** At some window sizes the terminal fitted one row too many, and Claude's bottom line was clipped.

## [0.3.0] - 2026-10-31

### Added

- **Windows (beta).** Pitwall runs on Windows 10 (version 1809 or later) and Windows 11, on x64 and ARM, with the same projects, worktrees, identities and live status as on a Mac. Download `Pitwall-0.3.0-x64-setup.exe`, or `Pitwall-0.3.0-arm64-setup.exe` for Windows on ARM. The installer isn't signed yet, so SmartScreen asks once per version: click **More info**, then **Run anyway**. It installs for your user only, with no administrator rights.
- **Agents keep running on Windows too.** Windows has no tmux, so a small background process of Pitwall's own, the host, keeps the agents' terminals running while the app is closed, and Pitwall reattaches when you reopen it.
- **Made for Windows:** Ctrl shortcuts (in a terminal, `Ctrl+Shift+K` and so on, so a plain `Ctrl+K` still reaches the program there), Windows notifications, a count on the taskbar button that flashes when a session needs you, and a PowerShell Shell tab.

### Windows notes

- Updating Pitwall on Windows stops running agents: the installer (and the uninstaller) asks first, then closes Pitwall and its background host, also when the host is all that's left running after you quit. Each agent resumes its conversation when you reopen Pitwall.
- Status hooks run in Windows PowerShell, about half a second each, so tool calls feel a little slower than on a Mac.
- If PowerShell scripts can't run (a Group Policy that blocks them, say), Claude still works, but the session's status doesn't update, and its header says so and why.
- Teardown commands run in `cmd.exe`.
- The README's **Windows (beta)** section has the requirements (Claude Code, Git for Windows), where things live and the known limitations.

### Changed

- **Archiving retries when a file is briefly in use** (a virus scan, the indexer, an editor) on every platform, and, if git has already let go of the worktree but a file in it stays in use, it finishes and tells you which folder to delete later.
- **Archiving a folder's last session removes its now-empty folder** in `~/pitwall/worktrees` (only when nothing else is in it).

## [0.2.0] - 2026-10-30

### Added

- **Command palette (⌘K).** Type to jump to any session, file, past session or action. **⌘Enter** opens a session split to the right, and **⌘P** opens a file in the current session.
- **Search and resume past sessions.** Find sessions by title or by anything said in their Claude conversation, archived ones included. **Resume** brings an archived session back in its folder and continues the same conversation: on its branch if it still exists (or from its pushed copy), otherwise on a new branch from main.
- **Mute a project** from its ⋯ menu: no notifications and no Dock badge from its sessions, while the sidebar still shows their status.
- **Mark as unread** from a session's ⋯ menu, so it waits for you like a fresh reply.
- **Teardown command** per folder, next to the setup command, for example `docker compose down`. It runs when you archive a session, before the worktree is deleted. If it fails, you can cancel or archive anyway.
- **Archiving cleans up after the agent.** Processes a session left running, such as a dev server started in the background, are stopped when you archive it.

### Fixed

- Quitting right after a terminal opened could leave Pitwall unable to finish quitting.
- A GitHub token set in your shell environment (`GITHUB_TOKEN`, `GH_TOKEN`) could stand in for a project's own GitHub account. Now only the project's account is used, and `gh` runs signed out if its token can't be found.

## [0.1.0] - 2026-10-30

First public release.

### Added

- **Projects, folders and sessions.** A project groups the folders and repos that share one git identity. Any local folder works, with or without GitHub.
- **One identity per project.** SSH key, GitHub account, and commit name and email are applied to every git and `gh` command in that project's sessions. Pitwall never touches your global git or SSH config.
- **Real Claude Code in a real terminal**, plus a Shell tab per session with the same folder and identity.
- **Live status** for every session: Working, Needs you, Unread or Read. Title bar counts, macOS notifications, a Dock badge, and **⌘J** to jump to the next session that needs you.
- **A git worktree and branch per session**, started from your main branch. Archiving warns about uncommitted or unpushed work first.
- **Agents survive quitting the app.** Sessions run in tmux on Pitwall's own socket and reattach when you reopen it.
- **Split view** with up to 4 panes, saved across restarts.
- **Files and changes.** Browse and edit files, review split or unified diffs against the base branch, and **Send to agent** with one click.
- **PR badges** with checks status, and an offer to archive a session when its PR is merged.
- **Claude usage meter** for your 5-hour and weekly limits.
- **Setup command per folder**, and **Open in Cursor**.
- **Update notifications.** About once a day Pitwall checks GitHub Releases and shows an "Update available" pill with these notes. Turn it off in Settings.
