import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// renameSharedCredentialsIfSafe live-tests the fleet setup-token with a `claude -p` call that takes up to 60 s. It runs at boot and
// on every agent launch (guard on, Linux). As a synchronous child it froze the whole dashboard (HTTP, pg timers, ticks) for that long;
// it now uses the async probe (liveProbeAuth). These cells run the real guard against a stub `claude` binary (a shell script) in a
// temp HOME and store dir: the loop keeps ticking while the stub sleeps, and the result mapping is the one the synchronous version had
// (only a clean OK renames; anything else leaves credentials.json alone and never touches the fleet token file).
//
// Privacy: a made-up token of the right shape, temp paths only.

const TMP = vi.hoisted(() => ({ dir: '', home: '' }))

vi.mock('../platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../platform.js')>()
  return { ...actual, PLATFORM: 'linux' as const }
})
vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>()
  return { ...actual, STORE_DIR: TMP.dir }
})
vi.mock('../web/agent-process.js', () => ({ FLEET_OAUTH_TOKEN_PATH: `${TMP.dir}/.claude-oauth-token` }))

const OAT = 'sk-ant-oat01-' + 'A'.repeat(80)
const prevEnv = { HOME: process.env['HOME'], GUARD: process.env['CLAUDE_CREDENTIALS_GUARD'] }

beforeAll(() => {
  TMP.dir = mkdtempSync(join(tmpdir(), 'cred-liveness-store-'))
  TMP.home = mkdtempSync(join(tmpdir(), 'cred-liveness-home-'))
  process.env['HOME'] = TMP.home
  process.env['CLAUDE_CREDENTIALS_GUARD'] = '1'
})
afterAll(() => {
  if (prevEnv.HOME === undefined) delete process.env['HOME']; else process.env['HOME'] = prevEnv.HOME
  if (prevEnv.GUARD === undefined) delete process.env['CLAUDE_CREDENTIALS_GUARD']; else process.env['CLAUDE_CREDENTIALS_GUARD'] = prevEnv.GUARD
  rmSync(TMP.dir, { recursive: true, force: true })
  rmSync(TMP.home, { recursive: true, force: true })
})

const creds = () => join(TMP.home, '.claude', '.credentials.json')
const bak = () => creds() + '.bak'
const tokenFile = () => join(TMP.dir, '.claude-oauth-token')
const stamp = () => join(TMP.dir, '.claude-oauth-token.verified')

beforeEach(() => {
  mkdirSync(join(TMP.home, '.claude'), { recursive: true })
  writeFileSync(creds(), '{"claudeAiOauth":{"accessToken":"placeholder"}}')
  writeFileSync(tokenFile(), OAT)
  for (const f of [bak(), stamp()]) rmSync(f, { force: true })
  vi.resetModules()
})

function stub(body: string): string {
  const file = join(TMP.dir, `claude-stub-${Math.random().toString(36).slice(2)}.sh`)
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
  return file
}

async function run(bin: string): Promise<string> {
  const { renameSharedCredentialsIfSafe } = await import('../web/claude-credentials-guard.js')
  return renameSharedCredentialsIfSafe(bin)
}

describe('the rename guard does not block the event loop while the probe runs', () => {
  it('a 50 ms interval keeps ticking while the stub claude sleeps 2 s; a clean OK renames', async () => {
    let last = Date.now()
    let maxGap = 0
    const tick = setInterval(() => {
      const now = Date.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }, 50)
    let result: string
    try {
      result = await run(stub('sleep 2\necho OK'))
      // let the first tick after the call land: a blocked loop only shows its gap in the tick that follows the block
      await new Promise((r) => setTimeout(r, 150))
    } finally {
      clearInterval(tick)
    }
    expect(result).toBe('renamed')
    expect(existsSync(creds())).toBe(false)
    expect(existsSync(bak())).toBe(true)
    expect(existsSync(stamp())).toBe(true)
    expect(maxGap).toBeLessThan(1_000)
  }, 20_000)
})

describe('only a clean OK renames: the mapping of the synchronous version is kept', () => {
  it('an answer without OK: token-invalid, credentials.json untouched, no stamp', async () => {
    expect(await run(stub('echo "I cannot comply"'))).toBe('token-invalid')
    expect(existsSync(creds())).toBe(true)
    expect(existsSync(bak())).toBe(false)
    expect(existsSync(stamp())).toBe(false)
  })

  it('a probe the server rejects (401): token-invalid, credentials.json untouched, and the fleet token is NOT quarantined', async () => {
    expect(await run(stub('echo "401 authentication_error"\nexit 1'))).toBe('token-invalid')
    expect(existsSync(creds())).toBe(true)
    expect(existsSync(tokenFile())).toBe(true)
    expect(existsSync(tokenFile() + '.bad')).toBe(false)
    expect(existsSync(stamp())).toBe(false)
  })

  // The guard's test reads the answer from STDOUT only (as the synchronous version did): an OK on stderr is never an answer.
  it('stdout refuses and stderr says OK with exit 0: token-invalid, credentials.json untouched, no stamp', async () => {
    expect(await run(stub('echo "I cannot comply"\necho OK >&2'))).toBe('token-invalid')
    expect(existsSync(creds())).toBe(true)
    expect(existsSync(bak())).toBe(false)
    expect(existsSync(stamp())).toBe(false)
  })

  it('OK only on stderr (stdout empty), exit 0: token-invalid', async () => {
    expect(await run(stub('echo OK >&2'))).toBe('token-invalid')
    expect(existsSync(creds())).toBe(true)
    expect(existsSync(stamp())).toBe(false)
  })

  it('OK on stdout with noise on stderr, exit 0: still a clean OK, renames (the stdout reading is not stricter than before)', async () => {
    expect(await run(stub('echo "some warning" >&2\necho OK'))).toBe('renamed')
    expect(existsSync(bak())).toBe(true)
  })

  it('OK on stdout but a non-zero exit: token-invalid (the synchronous version threw on a non-zero exit)', async () => {
    expect(await run(stub('echo OK\nexit 1'))).toBe('token-invalid')
    expect(existsSync(creds())).toBe(true)
    expect(existsSync(stamp())).toBe(false)
  })

  it('a missing claude binary: token-invalid, nothing touched', async () => {
    expect(await run(join(TMP.dir, 'no-such-claude'))).toBe('token-invalid')
    expect(existsSync(creds())).toBe(true)
    expect(existsSync(bak())).toBe(false)
  })

  it('a token already verified (stamp matches) renames without running the probe at all', async () => {
    const { createHash } = await import('node:crypto')
    writeFileSync(stamp(), createHash('sha256').update(OAT).digest('hex') + '\n')
    expect(await run(join(TMP.dir, 'no-such-claude'))).toBe('renamed')
    expect(existsSync(bak())).toBe(true)
  })
})
