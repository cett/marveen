// Runtime secret files for launches. The launch shell must read the value from the file into its environment and
// delete the file in the same chain; a missing, unreadable or empty file must stop the launch with a visible error.
// Each launch has its own file name, so two launches of one agent never touch each other's file.
// The value never appears in the returned shell text. Fixture values only.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ storeDir: '' }))
vi.mock('../config.js', () => ({ get STORE_DIR() { return h.storeDir } }))

import {
  newLaunchToken,
  readAndRemoveSecretExport,
  removeRuntimeSecretFile,
  removeRuntimeSecrets,
  runtimeSecretPath,
  sweepRuntimeSecrets,
  writeRuntimeSecret,
} from '../web/runtime-secret-file.js'

const FIXTURE = 'fixture-secret-value'
const TOKEN_A = 'a1b2c3d4e5f60708'
const TOKEN_B = '0f0e0d0c0b0a0908'

beforeEach(() => {
  h.storeDir = mkdtempSync(join(tmpdir(), 'runtime-secret-store-'))
})
afterEach(() => {
  rmSync(h.storeDir, { recursive: true, force: true })
})

/** Runs the launch chain for VAR, then prints the variable and a marker, in a real sh. */
function runChain(chain: string, varName: string) {
  return spawnSync('/bin/sh', ['-c', `${chain}printf '%s' "$${varName}"; echo AFTER`], { encoding: 'utf-8' })
}

describe('runtimeSecretPath', () => {
  it('names the file by scope, slot and launch token', () => {
    expect(runtimeSecretPath({ agent: 'agent-a' }, 'api-key', TOKEN_A)).toBe(join(h.storeDir, 'runtime-secrets', 'agent', `agent-a.api-key.${TOKEN_A}`))
    expect(runtimeSecretPath({ worker: 'agent-a-worker' }, 'provider', TOKEN_A)).toBe(join(h.storeDir, 'runtime-secrets', 'worker', `agent-a-worker.provider.${TOKEN_A}`))
  })

  it.each(['../escape', 'a/b', '.hidden', '', 'a b', 'a.b'])('refuses the scope name %j', (name) => {
    expect(() => runtimeSecretPath({ agent: name }, 'api-key', TOKEN_A)).toThrow()
    expect(() => runtimeSecretPath({ worker: name }, 'provider', TOKEN_A)).toThrow()
  })

  it.each(['', 'short', 'ZZZZZZZZZZZZZZZZ', '../../../../etc/passwd', 'a1b2c3d4e5f6070'])('refuses the launch token %j', (token) => {
    expect(() => runtimeSecretPath({ agent: 'agent-a' }, 'api-key', token)).toThrow()
  })

  it('makes a different token on every call', () => {
    expect(newLaunchToken()).toMatch(/^[0-9a-f]{16}$/)
    expect(newLaunchToken()).not.toBe(newLaunchToken())
  })
})

describe('writeRuntimeSecret', () => {
  it('writes the raw value with mode 0600 in a 0700 directory', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, FIXTURE)
    expect(readFileSync(path, 'utf-8')).toBe(FIXTURE)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
  })

  it('never overwrites a file of an earlier launch: the same token is refused', () => {
    writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, FIXTURE)
    expect(() => writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, 'other')).toThrow()
    expect(readFileSync(runtimeSecretPath({ agent: 'agent-a' }, 'api-key', TOKEN_A), 'utf-8')).toBe(FIXTURE)
  })
})

describe('two launches of the same agent', () => {
  it('keep their own files: removing one launch leaves the other one intact', () => {
    const first = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, FIXTURE)
    const second = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_B, FIXTURE)
    removeRuntimeSecretFile(first)
    expect(existsSync(first)).toBe(false)
    expect(existsSync(second)).toBe(true)
  })

  it('removing a file that is already gone is not an error', () => {
    const path = runtimeSecretPath({ agent: 'agent-a' }, 'api-key', TOKEN_A)
    expect(() => removeRuntimeSecretFile(path)).not.toThrow()
  })
})

describe('removeRuntimeSecrets (scope)', () => {
  it('removes every launch file of the scope, and the older layout too', () => {
    const a1 = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, FIXTURE)
    const a2 = writeRuntimeSecret({ agent: 'agent-a' }, 'provider', TOKEN_B, FIXTURE)
    const legacy = join(h.storeDir, 'runtime-secrets', 'agent', 'agent-a.api-key')
    writeFileSync(legacy, FIXTURE)
    removeRuntimeSecrets({ agent: 'agent-a' })
    expect(existsSync(a1)).toBe(false)
    expect(existsSync(a2)).toBe(false)
    expect(existsSync(legacy)).toBe(false)
  })

  it('does not touch another agent whose name starts the same way', () => {
    const other = writeRuntimeSecret({ agent: 'agent-a-b' }, 'api-key', TOKEN_A, FIXTURE)
    removeRuntimeSecrets({ agent: 'agent-a' })
    expect(existsSync(other)).toBe(true)
  })

  it('a missing directory is a no-op', () => {
    expect(() => removeRuntimeSecrets({ agent: 'agent-a' })).not.toThrow()
  })
})

describe('readAndRemoveSecretExport', () => {
  it('returns a chain that names the variable, the quoted path and the removal, and carries no value', () => {
    const chain = readAndRemoveSecretExport('ANTHROPIC_API_KEY', "/tmp/it's/x")
    expect(chain).toContain(`ANTHROPIC_API_KEY="$(cat '/tmp/it'\\''s/x' 2>/dev/null)"`)
    expect(chain).toContain(`rm -f '/tmp/it'\\''s/x'`)
    expect(chain.endsWith(' && ')).toBe(true)
    expect(chain).not.toContain(FIXTURE)
  })

  it('rejects a variable name that is not a plain identifier', () => {
    expect(() => readAndRemoveSecretExport('X; rm -rf /', '/p')).toThrow()
  })

  it('round trip in a real shell: the value lands in the environment and the file is gone', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, FIXTURE)
    const r = runChain(readAndRemoveSecretExport('ANTHROPIC_API_KEY', path), 'ANTHROPIC_API_KEY')
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`${FIXTURE}AFTER\n`)
    expect(existsSync(path)).toBe(false)
  })

  it('a missing file stops the launch: non-zero status, a visible message, nothing after the chain runs', () => {
    const path = runtimeSecretPath({ agent: 'agent-a' }, 'api-key', TOKEN_A)
    const r = runChain(readAndRemoveSecretExport('ANTHROPIC_API_KEY', path), 'ANTHROPIC_API_KEY')
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('ANTHROPIC_API_KEY: the runtime secret file is missing, unreadable or empty')
  })

  it('an empty file is treated like a missing one', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, '')
    const r = runChain(readAndRemoveSecretExport('ANTHROPIC_API_KEY', path), 'ANTHROPIC_API_KEY')
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('missing, unreadable or empty')
  })

  it('an unreadable file (a directory in its place) stops the launch the same way', () => {
    const path = runtimeSecretPath({ agent: 'agent-a' }, 'api-key', TOKEN_A)
    mkdirSync(path, { recursive: true })
    const r = runChain(readAndRemoveSecretExport('ANTHROPIC_API_KEY', path), 'ANTHROPIC_API_KEY')
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
  })

  it('the error message never contains the value', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, '')
    const r = runChain(readAndRemoveSecretExport('ANTHROPIC_API_KEY', path), 'ANTHROPIC_API_KEY')
    expect(r.stderr).not.toContain(FIXTURE)
  })
})

describe('sweepRuntimeSecrets (boot)', () => {
  it('removes the leftover key files of agents and workers, and nothing else in the store', () => {
    const a = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', TOKEN_A, FIXTURE)
    const w = writeRuntimeSecret({ worker: 'agent-a-worker' }, 'provider', TOKEN_B, FIXTURE)
    const unrelated = join(h.storeDir, 'keep.txt')
    writeFileSync(unrelated, 'keep')
    const sweep = sweepRuntimeSecrets()
    expect(sweep).toEqual({ removed: 2, failed: 0 })
    expect(existsSync(a)).toBe(false)
    expect(existsSync(w)).toBe(false)
    expect(readFileSync(unrelated, 'utf-8')).toBe('keep')
  })

  it('a store with no runtime-secrets directory is a clean no-op', () => {
    expect(sweepRuntimeSecrets()).toEqual({ removed: 0, failed: 0 })
  })

  it('a subdirectory inside a scope is left alone (only regular files are removed)', () => {
    const dir = join(h.storeDir, 'runtime-secrets', 'agent', 'nested')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x'), 'keep')
    expect(sweepRuntimeSecrets()).toEqual({ removed: 0, failed: 0 })
    expect(existsSync(join(dir, 'x'))).toBe(true)
  })
})
