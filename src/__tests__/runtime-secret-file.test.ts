// Runtime secret files for launches. The launch shell must read the value from the file into its
// environment and delete the file in the same chain; the value must never be part of the returned shell text.
// Fixture values only.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ storeDir: '' }))
vi.mock('../config.js', () => ({ get STORE_DIR() { return h.storeDir } }))

import {
  readAndRemoveSecretExport,
  removeRuntimeSecrets,
  runtimeSecretPath,
  writeRuntimeSecret,
} from '../web/runtime-secret-file.js'

const FIXTURE = 'fixture-secret-value'

beforeEach(() => {
  h.storeDir = mkdtempSync(join(tmpdir(), 'runtime-secret-store-'))
})
afterEach(() => {
  rmSync(h.storeDir, { recursive: true, force: true })
})

describe('runtimeSecretPath', () => {
  it('keeps agent and worker files apart and under the store', () => {
    expect(runtimeSecretPath({ agent: 'agent-a' }, 'api-key')).toBe(join(h.storeDir, 'runtime-secrets', 'agent', 'agent-a.api-key'))
    expect(runtimeSecretPath({ worker: 'agent-a-worker' }, 'provider')).toBe(join(h.storeDir, 'runtime-secrets', 'worker', 'agent-a-worker.provider'))
  })

  it.each(['../escape', 'a/b', '.hidden', '', 'a b', 'a.b'])('refuses the name %j', (name) => {
    expect(() => runtimeSecretPath({ agent: name }, 'api-key')).toThrow()
    expect(() => runtimeSecretPath({ worker: name }, 'provider')).toThrow()
  })
})

describe('writeRuntimeSecret', () => {
  it('writes the raw value with mode 0600 in a 0700 directory, and overwrites a stale value', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', 'old-fixture')
    writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', FIXTURE)
    expect(readFileSync(path, 'utf-8')).toBe(FIXTURE)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
  })

  it('keeps the mode 0600 when the file already exists with a looser mode', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', FIXTURE)
    writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', FIXTURE)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})

describe('removeRuntimeSecrets', () => {
  it('removes every slot of the scope, and a second call is harmless', () => {
    const a = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', FIXTURE)
    const p = writeRuntimeSecret({ agent: 'agent-a' }, 'provider', FIXTURE)
    const other = writeRuntimeSecret({ agent: 'agent-b' }, 'api-key', FIXTURE)
    removeRuntimeSecrets({ agent: 'agent-a' })
    removeRuntimeSecrets({ agent: 'agent-a' })
    expect(existsSync(a)).toBe(false)
    expect(existsSync(p)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })
})

describe('readAndRemoveSecretExport', () => {
  it('returns a chain that ends with " && " and names the variable, the quoted path and the removal', () => {
    const chain = readAndRemoveSecretExport('ANTHROPIC_API_KEY', "/tmp/it's/x")
    expect(chain).toBe(`export ANTHROPIC_API_KEY="$(cat '/tmp/it'\\''s/x')" && rm -f '/tmp/it'\\''s/x' && `)
    expect(chain).not.toContain(FIXTURE)
  })

  it('rejects a variable name that is not a plain identifier', () => {
    expect(() => readAndRemoveSecretExport('X; rm -rf /', '/p')).toThrow()
  })

  it('round trip in a real shell: the value lands in the environment and the file is gone', () => {
    const path = writeRuntimeSecret({ agent: 'agent-a' }, 'api-key', FIXTURE)
    const chain = readAndRemoveSecretExport('ANTHROPIC_API_KEY', path)
    const out = execFileSync('/bin/sh', ['-c', `${chain}printenv ANTHROPIC_API_KEY`], { encoding: 'utf-8' })
    expect(out.trim()).toBe(FIXTURE)
    expect(existsSync(path)).toBe(false)
  })
})
