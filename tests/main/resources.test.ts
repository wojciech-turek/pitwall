import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { resolvePaths, type AppPaths } from '../../src/main/paths'
import { installResources, resourcesDir } from '../../src/main/resources'
import { WINDOWS } from '../helpers/processes'

let tmp: string
let paths: AppPaths
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'pitwall-res-'))
  paths = resolvePaths({ PITWALL_DATA_DIR: join(tmp, 'App Support', 'pitwall') }, tmp)
})
afterEach(async () => { await rm(tmp, { recursive: true, force: true }) })

const launch = () => join(paths.binDir, 'pitwall-launch')

const exists = (p: string) => stat(p).then(() => true, () => false)

describe('installResources', () => {
  test('installs scripts executable and the tmux config', async () => {
    await installResources(paths, resourcesDir(), 'darwin')
    if (!WINDOWS) expect((await stat(launch())).mode & 0o777).toBe(0o755) // (no POSIX modes on Windows)
    expect(await readFile(launch(), 'utf8')).toBe(await readFile(join(resourcesDir(), 'bin', 'pitwall-launch'), 'utf8'))
    expect(await readFile(paths.tmuxConf, 'utf8')).toContain('prefix None')
  })

  test('the pitwall command is installed executable into cli-bin (not bin)', async () => {
    await installResources(paths, resourcesDir(), 'darwin')
    const wrapper = join(paths.cliBinDir, 'pitwall')
    if (!WINDOWS) expect((await stat(wrapper)).mode & 0o777).toBe(0o755)
    expect(await readFile(wrapper, 'utf8')).toBe(await readFile(join(resourcesDir(), 'cli', 'pitwall'), 'utf8'))
    expect(await exists(join(paths.binDir, 'pitwall'))).toBe(false)
  })

  test('Windows has no tmux: the scripts, but no tmux config', async () => {
    await installResources(paths, resourcesDir(), 'win32')
    expect(await readFile(join(paths.binDir, 'pitwall-hook.ps1'), 'utf8'))
      .toBe(await readFile(join(resourcesDir(), 'bin', 'pitwall-hook.ps1'), 'utf8'))
    expect(await exists(paths.tmuxConf)).toBe(false)
  })

  test('Windows gets the pitwall command twice in cli-bin: pitwall.cmd for PowerShell and cmd, the sh script for Git Bash', async () => {
    await installResources(paths, resourcesDir(), 'win32')
    for (const name of ['pitwall', 'pitwall.cmd']) {
      expect(await readFile(join(paths.cliBinDir, name), 'utf8')).toBe(await readFile(join(resourcesDir(), 'cli', name), 'utf8'))
    }
    expect(await exists(join(paths.binDir, 'pitwall.cmd'))).toBe(false)
  })

  test('macOS gets the sh script alone', async () => {
    await installResources(paths, resourcesDir(), 'darwin')
    expect(await exists(join(paths.cliBinDir, 'pitwall.cmd'))).toBe(false)
  })

  test('the wrappers: the batch file in CRLF and ASCII, the sh script in LF; both refuse outside a session with exit 2', async () => {
    const cmd = await readFile(join(resourcesDir(), 'cli', 'pitwall.cmd'), 'utf8')
    expect(cmd.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/)
    expect(cmd).toMatch(/^[\x09\x0a\x0d\x20-\x7e]*$/)
    expect(cmd).toContain('"%PITWALL_NODE%" "%PITWALL_CLI_JS%" %*')
    expect(cmd).toContain('set ELECTRON_RUN_AS_NODE=1')
    expect(cmd).toContain('exit /b 2')
    const sh = await readFile(join(resourcesDir(), 'cli', 'pitwall'), 'utf8')
    expect(sh).not.toContain('\r')
    expect(sh).toContain('exit 2')
    // Git Bash must not rewrite a prompt that begins with a slash into a path.
    expect(sh).toContain("export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'")
  })

  test("this platform's default: a tmux config except on Windows", async () => {
    await installResources(paths)
    expect(await exists(paths.tmuxConf)).toBe(!WINDOWS)
  })

  test('identical files are not rewritten', async () => {
    await installResources(paths)
    const before = await stat(launch())
    await new Promise((r) => setTimeout(r, 20))
    await installResources(paths)
    const after = await stat(launch())
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeMs).toBe(before.mtimeMs)
  })

  // sh reads a running script as it goes; Windows runs no sh scripts (PowerShell reads a script whole first).
  test.skipIf(WINDOWS)('a changed script is replaced by rename, never rewritten in place under a running reader', async () => {
    await installResources(paths)
    await writeFile(launch(), '#!/bin/sh\necho old version\n')
    const before = await stat(launch())
    const reader = await open(launch(), 'r') // like sh, which reads a running script as it goes
    try {
      await installResources(paths)
      const buf = Buffer.alloc(64)
      const { bytesRead } = await reader.read(buf, 0, 64, 0)
      expect(buf.subarray(0, bytesRead).toString()).toContain('echo old version')
    } finally {
      await reader.close()
    }
    const after = await stat(launch())
    expect(after.ino).not.toBe(before.ino)
    expect(after.mode & 0o777).toBe(0o755)
    expect(await readFile(launch(), 'utf8')).toBe(await readFile(join(resourcesDir(), 'bin', 'pitwall-launch'), 'utf8'))
    expect((await readdir(paths.binDir)).filter((f) => f.includes('.tmp'))).toEqual([])
  })
})
