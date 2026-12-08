# Bypass Permissions Checkbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "Bypass permissions" checkbox in the New session dialog that runs that session's Claude with
`--permission-mode bypassPermissions` at every start.

**Architecture:** A persisted `Session.bypassPermissions` flag travels to both launchers as
`PITWALL_BYPASS_PERMISSIONS=1` in the session's `env.sh`/`env.json` (rewritten from the record on every start, move and
archive-resume); `pitwall-launch` and the host launcher add the flag whenever that variable is set.

**Tech Stack:** Electron + React (TypeScript), POSIX sh launcher, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-08-bypass-permissions-design.md`

## Global Constraints

- The flag is exactly `--permission-mode bypassPermissions`, passed on every start (new, resume, fallback-new), never
  only the first.
- The env variable is exactly `PITWALL_BYPASS_PERMISSIONS`, value `'1'`, present only when the session has bypass.
- The checkbox is unticked every time the dialog opens; nothing remembers it.
- A helper started with `pitwall new` takes its parent's `bypassPermissions`; the request's own value is ignored.
- Only a literal `true` from the renderer turns it on.
- Run tests from inside a Pitwall session as `env -u GIT_SSH_COMMAND -u CLAUDE_CONFIG_DIR -u PITWALL_CLAUDE_ACCOUNT pnpm test …`.
- Never touch the installed Pitwall, its data dir, `tmux -L pitwall` or `~/pitwall/worktrees`; e2e only.

## Review Focus

1. **A first prompt (from `pitwall new`) with bypass:** the flag must come before `--`, or Claude reads it as prompt
   text. Test in Task 2 (sh launcher).
2. **Resume, fallback-new and "Press Enter to resume":** a bypass session must never come back in normal mode. Tests in
   Task 2 for both launchers.
3. **Archive and resume:** the record keeps the flag, and `env.sh` is rewritten with it. Test in Task 1 (resume test).
4. **A normal session asking for a bypass helper:** `pitwall new` must not pass it, and the starter must take the
   parent's value over the input's. Tests in Task 1 (starter and CLI server).
5. **Renderer sends a non-boolean (`'true'`, `1`):** must not turn bypass on. Test in Task 1 (IPC).

---

### Task 1: The session records bypass and its environment says so

**Files:**
- Modify: `src/shared/types.ts` (`Session`, `NewSessionInput`)
- Modify: `src/main/identity.ts:115-160` (`buildSessionEnv`)
- Modify: `src/main/sessions/starter.ts` (`startSessionLocked`, near `accountForNew`)
- Modify: `src/main/ipc.ts:125-126` (`IPC.startSession` handler)
- Test: `tests/main/identity.test.ts`, `tests/main/starter.test.ts`, `tests/main/ipc.test.ts`,
  `tests/main/cli-server.test.ts`, `tests/main/resume.test.ts`

**Interfaces:**
- Produces: `Session.bypassPermissions?: boolean` ("Claude runs with --permission-mode bypassPermissions at every
  start; set when the session is started, never changed"); `NewSessionInput.bypassPermissions?: boolean`;
  `buildSessionEnv` input `session: Pick<Session, 'id' | 'title' | 'bypassPermissions'>`; env key
  `PITWALL_BYPASS_PERMISSIONS = '1'`.

- [ ] **Step 1: Write the failing tests**

`tests/main/identity.test.ts`:
```ts
test('bypass permissions: PITWALL_BYPASS_PERMISSIONS only when the session has it', () => {
  expect(buildSessionEnv({ ...base, session: { ...base.session, bypassPermissions: true } }).PITWALL_BYPASS_PERMISSIONS).toBe('1')
  expect('PITWALL_BYPASS_PERMISSIONS' in buildSessionEnv(base)).toBe(false)
  expect('PITWALL_BYPASS_PERMISSIONS' in buildSessionEnv({ ...base, session: { ...base.session, bypassPermissions: false } })).toBe(false)
})
```

`tests/main/starter.test.ts` (inside `describe('startSession')`):
```ts
describe('bypass permissions', () => {
  const envSh = (id: string) => readFile(join(sessionDir(t.paths, id), 'env.sh'), 'utf8')
  test('ticked: stored on the session and in env.sh and env.json; not ticked: neither', async () => {
    const { sp } = await addRepo()
    await start(input(sp, { title: 'On', bypassPermissions: true }))
    await start(input(sp, { title: 'Off' }))
    const [on, off] = store.state.sessions
    expect(on.bypassPermissions).toBe(true)
    expect(await envSh(on.id)).toContain("export PITWALL_BYPASS_PERMISSIONS='1'")
    expect(JSON.parse(await readFile(join(sessionDir(t.paths, on.id), 'env.json'), 'utf8')).PITWALL_BYPASS_PERMISSIONS).toBe('1')
    expect('bypassPermissions' in off).toBe(false)
    expect(await envSh(off.id)).not.toContain('PITWALL_BYPASS_PERMISSIONS')
  })
  test("a helper takes its parent's mode, whatever its request says", async () => {
    const { sp } = await addRepo()
    await start(input(sp, { title: 'Bypass parent', bypassPermissions: true }))
    await start(input(sp, { title: 'Normal parent' }))
    const [bp, np] = store.state.sessions
    await start(input(sp, { title: 'H1', createdBy: bp.id }))
    await start(input(sp, { title: 'H2', createdBy: np.id, bypassPermissions: true }))
    expect(store.state.sessions[2].bypassPermissions).toBe(true)
    expect('bypassPermissions' in store.state.sessions[3]).toBe(false)
  })
})
```

`tests/main/ipc.test.ts` (in `describe('IPC from the renderer')`):
```ts
test('startSession passes bypassPermissions on only as a literal true', async () => {
  const base = { requestId: 'r', subProjectId: 'sp_1', title: 'T', branchMode: 'new', branch: '' }
  for (const [value, expected] of [[true, true], [false, undefined], ['true', undefined], [1, undefined]] as const) {
    manager.start.mockClear()
    await call(IPC.startSession, { ...base, bypassPermissions: value })
    expect((manager.start.mock.calls[0][0] as Record<string, unknown>).bypassPermissions).toBe(expected)
  }
})
```
Also update the existing `toEqual` in "startSession can never continue an outside conversation" only if the new
handler adds a `bypassPermissions: undefined` key (prefer not adding the key when it isn't `true`, so that test stays
unchanged).

`tests/main/cli-server.test.ts` (in `describe('server')`, beside "new forwards the caller's folder…"): a `new` request
whose args include `bypassPermissions: true` reaches `manager.start` with no `bypassPermissions` key
(`expect('bypassPermissions' in passed).toBe(false)`).

`tests/main/resume.test.ts` (in `describe('resumeSession')`):
```ts
test('a bypass session brought back from the archive keeps bypass', async () => {
  const { sp } = await addRepo()
  const s = await startOne(sp, { bypassPermissions: true })
  await archive(s)
  expect((await manager.resume(s.id, 'rq', () => {})).ok).toBe(true)
  expect(get(s.id).bypassPermissions).toBe(true)
  expect(await readFile(join(sessionDir(t.paths, s.id), 'env.sh'), 'utf8')).toContain("export PITWALL_BYPASS_PERMISSIONS='1'")
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `env -u GIT_SSH_COMMAND -u CLAUDE_CONFIG_DIR -u PITWALL_CLAUDE_ACCOUNT pnpm vitest run tests/main/identity.test.ts tests/main/starter.test.ts tests/main/ipc.test.ts tests/main/cli-server.test.ts tests/main/resume.test.ts`
Expected: the new tests FAIL (typecheck errors or missing values); the CLI-server one may already pass (the server
never forwards unknown args), which is fine: it guards against a later change.

- [ ] **Step 3: Implement**

- `types.ts`: add the two optional fields, with one-line doc comments.
- `identity.ts`: widen the `session` pick; `if (session.bypassPermissions) env.PITWALL_BYPASS_PERMISSIONS = '1'`.
- `starter.ts`: after the account lines, the mode is the parent's when `input.createdBy` names a session
  (`parent?.bypassPermissions === true`), else `input.bypassPermissions === true`; set the field only when true.
- `ipc.ts`: spread `bypassPermissions: true` into the `manager.start` input only when `i.bypassPermissions === true`,
  and strip it otherwise (the incoming object may carry any value).

- [ ] **Step 4: Run the tests to verify they pass**

Same command. Expected: PASS. Then `pnpm typecheck`: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/shared/types.ts src/main/identity.ts src/main/sessions/starter.ts src/main/ipc.ts tests/main
git commit -m "Bypass: a session can be started in bypass permissions mode; its env says so, and a helper takes its parent's mode"
```

### Task 2: Both launchers pass the flag at every start

**Files:**
- Modify: `resources/bin/pitwall-launch` (`start_claude`)
- Modify: `src/host/launcher.ts` (`startClaude`; update the file's header comment with one line)
- Test: `tests/main/launcher.test.ts`, `tests/host/launcher.test.ts`

**Interfaces:**
- Consumes: env key `PITWALL_BYPASS_PERMISSIONS` (Task 1).
- Produces: Claude's argv ends `…, '--permission-mode', 'bypassPermissions'` (after the note flags, before `--` and a
  first prompt) whenever the variable is non-empty.

- [ ] **Step 1: Write the failing tests**

`tests/main/launcher.test.ts`: extend `writeEnv`/`setup` so a test can give `session: { id: ID, title: TITLE,
bypassPermissions: true }`. Tests:
- `'bypass: --permission-mode bypassPermissions on the first launch and on the resume after Enter'`: first log line
  contains `--session-id ${ID}` and `--permission-mode bypassPermissions`; send Enter after "Press Enter to resume";
  the resume line contains `--resume ${ID}` and `--permission-mode bypassPermissions`.
- `'bypass with a first prompt: the flag comes before --, so the prompt is still the prompt'`: write
  `initial-prompt.txt` = `- fix it`; the logged argv line ends with `--permission-mode bypassPermissions -- - fix it`.
- `'no bypass: no --permission-mode'`: the existing first-launch test gains
  `expect(lines[0]).not.toContain('--permission-mode')`.

`tests/host/launcher.test.ts`:
- `'bypass: the flag on a first launch, a resume, and a failed resume\'s new conversation'`: with
  `PITWALL_BYPASS_PERMISSIONS: '1'` in env.json, first spawn's args equal
  `['--session-id', ID, '--settings', join(sd, 'hooks.json'), '--name', TITLE, '--permission-mode', 'bypassPermissions']`;
  after exit + Enter, `['--resume', ID, '--settings', join(sd, 'hooks.json'), '--permission-mode', 'bypassPermissions']`;
  with `STUB`-style resume failure and no SessionStart (copy the setup of "a failed resume with no SessionStart falls
  back…"), the fallback spawn ends with `'--permission-mode', 'bypassPermissions'` too.
- Windows: in the existing "Windows: the flags and the note's path reach Claude through cmd.exe…" style, a case with
  `PITWALL_BYPASS_PERMISSIONS: '1'` whose expected command line is built from args ending in the two words.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `env -u GIT_SSH_COMMAND -u CLAUDE_CONFIG_DIR -u PITWALL_CLAUDE_ACCOUNT pnpm vitest run tests/main/launcher.test.ts tests/host/launcher.test.ts`
Expected: the new bypass tests FAIL (no `--permission-mode` in argv).

- [ ] **Step 3: Implement**

- `pitwall-launch` `start_claude`: after the `--append-system-prompt-file` line and before the first-prompt line,
  `if [ -n "$PITWALL_BYPASS_PERMISSIONS" ]; then set -- "$@" --permission-mode bypassPermissions; fi`, with a
  one-line comment that Claude forgets the mode on `--resume`, so it is given at every start.
- `launcher.ts` `startClaude`: read it with `envValue(env, 'PITWALL_BYPASS_PERMISSIONS', this.o.platform)` and append
  the two words after the note flags.

- [ ] **Step 4: Run the tests to verify they pass**

Same command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add resources/bin/pitwall-launch src/host/launcher.ts tests/main/launcher.test.ts tests/host/launcher.test.ts
git commit -m "Bypass: both launchers start Claude with --permission-mode bypassPermissions at every start"
```

### Task 3: The checkbox, the header tag, and the docs

**Files:**
- Modify: `src/renderer/src/components/NewSessionDialog.tsx`
- Modify: `src/renderer/src/components/SessionHeader.tsx:125-131` (beside `header-path`)
- Modify: `src/renderer/src/theme.css` (a `.header-bypass` rule)
- Modify: `README.md` (Features list), `CHANGELOG.md` (new `## [Unreleased]` / `### Added` at the top)
- Create: `tests/e2e/bypass.spec.ts`

**Interfaces:**
- Consumes: `NewSessionInput.bypassPermissions`, `Session.bypassPermissions` (on `SessionView` via `...s`).
- Produces: test ids `bypass-permissions-checkbox` (the input) and `bypass-tag` (the header tag).

- [ ] **Step 1: Write the failing e2e test**

`tests/e2e/bypass.spec.ts`, modelled on `tests/e2e/limit.spec.ts` (same project/folder setup):
- Start session "Alpha" with `bypass-permissions-checkbox` checked: wait for `STUB CLAUDE READY`; the stub log
  (`e.env.STUB_CLAUDE_LOG`) has a `--session-id` line containing `--permission-mode bypassPermissions`;
  `bypass-tag` is visible with text `Bypass`.
- Open New session again: the checkbox is unchecked. Start "Beta" without it: its `--session-id` line has no
  `--permission-mode`, and with Beta selected `bypass-tag` has count 0.

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm build && pnpm playwright test tests/e2e/bypass.spec.ts`
Expected: FAIL (no `bypass-permissions-checkbox`).

- [ ] **Step 3: Implement**

- Dialog: `const [bypass, setBypass] = useState(false)`; a `label.check-row` with the checkbox after the branch block
  and before the errors, label text **Bypass permissions**, and under it a `p.muted-text.help`:
  "Claude won't ask before running commands or editing files. The first time, Claude asks you to confirm."; pass
  `bypassPermissions: bypass || undefined` in `startSession`.
- Header: `{session.bypassPermissions && <span className="header-bypass" data-testid="bypass-tag" title="Started with --permission-mode bypassPermissions: Claude doesn't ask before running commands or editing files">Bypass</span>}` after `header-path`.
- CSS: a small pill using theme tokens only: `color: var(--st-needs)`, a 1px border in the same colour, `border-radius: var(--radius)`, `font-size: 11px`, `padding: 0 6px`, `flex: none`.
- README: one bullet sentence in Features ("**Bypass permissions** per session: …"). CHANGELOG: one bullet under
  `## [Unreleased]` → `### Added`.

- [ ] **Step 4: Run it to verify it passes, and the unit suite**

Run: `pnpm build && pnpm playwright test tests/e2e/bypass.spec.ts` → PASS. Then
`env -u GIT_SSH_COMMAND -u CLAUDE_CONFIG_DIR -u PITWALL_CLAUDE_ACCOUNT pnpm test` and `pnpm typecheck` → PASS (rerun
any known-flaky file alone before calling it a failure).

- [ ] **Step 5: Commit**

```bash
git add src/renderer src/renderer/src/theme.css README.md CHANGELOG.md tests/e2e/bypass.spec.ts
git commit -m "Bypass: a checkbox in New session, a Bypass tag in the header, README and changelog"
```
