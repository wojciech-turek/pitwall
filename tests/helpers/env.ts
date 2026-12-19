import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'
import type { SessionBackend } from '../../src/main/backend'
import { exec } from '../../src/main/exec'
import { HostBackend } from '../../src/main/host-backend'
import { resolvePaths, type AppPaths } from '../../src/main/paths'
import { installResources } from '../../src/main/resources'
import { Tmux } from '../../src/main/tmux'
import { TmuxBackend } from '../../src/main/tmux-backend'
import { hostLaunch, stopHost } from './host'
import { killMentioning, WINDOWS } from './processes'
import { tmuxSocketPath } from './tmux-socket'

export { tmuxSocketPath }

const fixtures = resolve(__dirname, '..', 'fixtures', 'bin')

let counter = 0

export async function makeTestEnv(): Promise<{
  tmp: string
  paths: AppPaths
  env: Record<string, string>
  /** Pitwall's tmux server (macOS; never started on Windows). */
  tmux: Tmux
  /**
   * Where sessions run, as the app sees them: that tmux server, or on Windows (no tmux) a Pitwall host for this data
   * dir, started by the first session, as the app starts one.
   */
  backend: SessionBackend
  cleanup(): Promise<void>
}> {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'pitwall-env-')))
  // Data dir deliberately contains a space, like "Application Support".
  const dataDir = join(tmp, 'App Support', 'pitwall')
  await mkdir(dataDir, { recursive: true })
  const socket = `pitwall-test-${process.pid}-${counter++}`
  const paths = resolvePaths(
    {
      PITWALL_DATA_DIR: dataDir,
      PITWALL_WORKTREES_DIR: join(tmp, 'worktrees'),
      PITWALL_SSH_DIR: join(tmp, 'ssh'),
      PITWALL_TMUX_SOCKET: socket,
      // Windows has no sh: the Node stubs, through their .cmd shims.
      PITWALL_CLAUDE_BIN: join(fixtures, process.platform === 'win32' ? 'claude.cmd' : 'claude'),
      PITWALL_CODEX_BIN: join(fixtures, process.platform === 'win32' ? 'codex.cmd' : 'codex'),
      PITWALL_GH_BIN: join(fixtures, process.platform === 'win32' ? 'gh.cmd' : 'gh')
    },
    tmp
  )
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.TMUX
  delete env.TMUX_PANE
  delete env.CODEX_HOME // the test's home holds Codex's default folder
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH' // `Path` on Windows
  env[pathKey] = `${fixtures}${delimiter}${env[pathKey] ?? '/usr/bin:/bin'}`
  env.HOME = tmp
  await installResources(paths)
  const tmux = new Tmux({ socket, confPath: paths.tmuxConf, env, exec })
  // The host takes `env` as it is when the first session starts it (tests add STUB_* variables after this).
  const { file, args } = hostLaunch(paths.dataDir)
  const backend = WINDOWS
    ? new HostBackend({ dataDir: paths.dataDir, appVersion: 'test', launch: { file, args, get env() { return env } } })
    : new TmuxBackend(tmux, env)
  return {
    tmp,
    paths,
    env,
    tmux,
    backend,
    async cleanup() {
      if (WINDOWS) {
        ;(backend as HostBackend).disconnect()
        await stopHost(paths.dataDir) // the host and every session in it
        await killMentioning(basename(tmp)) // anything else left that names this folder (an agent, a shell)
      } else {
        await tmux.killServer().catch(() => {})
        await rm(tmuxSocketPath(socket, env), { force: true })
      }
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
}
