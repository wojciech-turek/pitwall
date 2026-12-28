import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  CODEX_HOOK_EVENTS, codexHasRollout, codexHookHash, codexHooksToml, setsDeveloperInstructions, tomlString
} from '../../src/main/codex'

// A hook command and the hashes real Codex (0.177.4) trusted it by: with these passed as session flags, every hook
// fired (checked live on 2026-12-18).
const SPIKE = '/private/tmp/claude-501/s/892108408302/scratchpad/spike/hook.sh'

describe('Codex hook trust', () => {
  test('hashes match the ones real Codex accepted', () => {
    expect(codexHookHash('SessionStart', SPIKE)).toBe('sha256:8ba2d88742116d2ed77d79256fb84af6003ca9c5ceadb51eb132140348d751d3')
    expect(codexHookHash('Stop', SPIKE)).toBe('sha256:e20390e27bbe9d1c2f38900a4965526685cab1684f29f670dcefb04ad6902235')
    expect(codexHookHash('PermissionRequest', SPIKE)).toBe('sha256:33d530446ec44092ad6881768557868d16d2fb82b71ab4238c4dc3959d554241')
    // SessionEnd and Interrupt allow a 3-second timeout at most, which is part of what is hashed.
    expect(codexHookHash('SessionEnd', SPIKE)).toBe('sha256:3eea37bcd5313443bcd7b7169d244a2c07a22ea784cc169e4b59f8f6271f4676')
    expect(codexHookHash('Interrupt', SPIKE)).toBe('sha256:951c8c1bbea4233c042ae7ebbbc37f6909d1ba3ee8a9b723515362a1a369f940')
  })

  test('the -c hooks value: one handler per event, each trusted by its session-flags key', () => {
    const cmd = "'/x/pitwall-hook' '/data dir/events.jsonl' 's_1'"
    const toml = codexHooksToml(cmd)
    expect(toml.startsWith('{') && toml.endsWith('}')).toBe(true)
    expect(toml).not.toContain('\n')
    for (const [event, label] of Object.entries(CODEX_HOOK_EVENTS)) {
      expect(toml).toContain(`${event}=[{hooks=[{type="command",command=${JSON.stringify(cmd)},timeout=`)
      expect(toml).toContain(`"/<session-flags>/config.toml:${label}:0:0"={trusted_hash="${codexHookHash(event as keyof typeof CODEX_HOOK_EVENTS, cmd)}"}`)
    }
    expect(toml).toContain('SessionEnd=[{hooks=[{type="command",command=' + JSON.stringify(cmd) + ',timeout=3}]}]')
  })
})

describe('tomlString', () => {
  test('plain text, quotes, backslashes and newlines', () => {
    expect(tomlString('hi')).toBe('"hi"')
    expect(tomlString('say "hi"\\now\n')).toBe('"say \\"hi\\"\\\\now\\n"')
  })
  test('control characters and DEL are escaped; a lone surrogate becomes U+FFFD', () => {
    expect(tomlString('a\x01b\x7fc')).toBe('"a\\u0001b\\u007fc"')
    expect(tomlString('x\uD800y')).toBe('"x\uFFFDy"')
    expect(tomlString('🧾')).toBe('"🧾"')
  })
})

describe('setsDeveloperInstructions', () => {
  test('only a top-level key counts', () => {
    expect(setsDeveloperInstructions('model = "x"\ndeveloper_instructions = "be brief"\n')).toBe(true)
    expect(setsDeveloperInstructions('  "developer_instructions" = """\nhi\n"""')).toBe(true)
    expect(setsDeveloperInstructions('model = "x"\n[profiles.fast]\ndeveloper_instructions = "y"\n')).toBe(false)
    expect(setsDeveloperInstructions('# developer_instructions = "y"\n')).toBe(false)
    expect(setsDeveloperInstructions('')).toBe(false)
  })
})

describe('codexHasRollout', () => {
  let home: string
  const ID = '01a2866b-af94-74b3-8121-4f5ca421caf8'
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'pitwall-codex-home-')) })
  afterEach(async () => { await rm(home, { recursive: true, force: true }) })

  test('finds a rollout in sessions/YYYY/MM/DD, or archived; nothing else', async () => {
    expect(codexHasRollout(home, ID)).toBe(false)
    await mkdir(join(home, 'sessions', '2026', '12', '18'), { recursive: true })
    await writeFile(join(home, 'sessions', '2026', '12', '18', 'rollout-2026-12-18T00-52-11-01a2866b-af94-74b3-8121-4f5ca421caf9.jsonl'), '')
    expect(codexHasRollout(home, ID)).toBe(false) // another conversation
    await writeFile(join(home, 'sessions', '2026', '12', '18', `rollout-2026-12-18T00-52-11-${ID}.jsonl`), '')
    expect(codexHasRollout(home, ID)).toBe(true)
  })

  test('an archived rollout, and a compressed one, count', async () => {
    await mkdir(join(home, 'archived_sessions'), { recursive: true })
    await writeFile(join(home, 'archived_sessions', `rollout-2026-11-01T10-00-00-${ID}.jsonl.zst`), '')
    expect(codexHasRollout(home, ID)).toBe(true)
  })

  test('an id that is not a UUID is never looked for', () => {
    expect(codexHasRollout(home, '')).toBe(false)
    expect(codexHasRollout(home, '../../etc')).toBe(false)
  })
})
