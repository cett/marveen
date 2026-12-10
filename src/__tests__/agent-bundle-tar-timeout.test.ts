import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// agent-bundle.ts runs tar with execFileSync, inside the dashboard process: a tar that hangs freezes HTTP, timers and ticks with
// it. Every tar call carries a bounded timeout (TAR_TIMEOUT_MS, 120 s). The file has no seam to shorten the bound, so the cells are
// (1) a source cell: every tar call in the file passes the options, and none can be added without them, and (2) a mocked-process cell:
// a tar that times out (execFileSync throws ETIMEDOUT) surfaces as the failure each caller already handles for a failed tar, and
// the options the call received carry the bound.

const TMP = vi.hoisted(() => ({ dir: '' }))
const calls = vi.hoisted(() => ({ list: [] as { cmd: string; opts: { timeout?: number } | undefined }[], mode: 'timeout' as 'timeout' | 'pass' }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: (cmd: string, _args: string[], opts?: { timeout?: number }) => {
      calls.list.push({ cmd, opts })
      if (calls.mode === 'timeout') {
        throw Object.assign(new Error(`spawnSync ${cmd} ETIMEDOUT`), { code: 'ETIMEDOUT', signal: 'SIGTERM' })
      }
      return Buffer.alloc(0)
    },
  }
})

// The export functions stage the agent directory first: one neutral agent in a temp dir.
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...actual, agentDir: (name: string) => join(TMP.dir, name) }
})

import {
  TAR_TIMEOUT_MS, peekBundleKind, importAgentBundle, importAllAgentsBundle, exportAllAgentsBundle, exportAgentBundle,
} from '../web/agent-bundle.js'

const SRC = readFileSync(join(__dirname, '..', 'web', 'agent-bundle.ts'), 'utf-8')

beforeAll(() => {
  TMP.dir = mkdtempSync(join(tmpdir(), 'tar-timeout-'))
  mkdirSync(join(TMP.dir, 'agent-a'), { recursive: true })
  writeFileSync(join(TMP.dir, 'agent-a', 'CLAUDE.md'), '# agent-a\n')
})
afterAll(() => rmSync(TMP.dir, { recursive: true, force: true }))

beforeEach(() => {
  calls.list.length = 0
  calls.mode = 'timeout'
})

describe('every tar call of agent-bundle.ts is bounded (source)', () => {
  const tarCalls = SRC.split('\n').filter((l) => /execFileSync\(\s*'tar'/.test(l))

  it('the file has the five tar calls the cell knows about (a sixth must be added to this count, with its timeout)', () => {
    expect(tarCalls).toHaveLength(5)
  })

  it('each of them passes the shared options object that carries the timeout', () => {
    for (const line of tarCalls) expect(line, line).toContain('TAR_EXEC_OPTIONS)')
    expect(SRC).toMatch(/const TAR_EXEC_OPTIONS = \{ timeout: TAR_TIMEOUT_MS \}/)
  })

  it('the bound is a generous but finite value: 120 s', () => {
    expect(TAR_TIMEOUT_MS).toBe(120_000)
  })

  it('no other synchronous child process without a bound is started in the file', () => {
    expect(SRC).not.toMatch(/\b(execSync|spawnSync)\(/)
  })
})

describe('a tar that times out is the failure the callers already handle', () => {
  it('peekBundleKind: "Invalid bundle: could not extract", and the call carried the timeout', () => {
    expect(() => peekBundleKind(Buffer.from('not a tar'))).toThrow('Invalid bundle: could not extract')
    expect(calls.list).toHaveLength(1)
    expect(calls.list[0]).toMatchObject({ cmd: 'tar', opts: { timeout: TAR_TIMEOUT_MS } })
  })

  it('importAgentBundle: the same message, the same bound', () => {
    expect(() => importAgentBundle(Buffer.from('not a tar'))).toThrow('Invalid bundle: could not extract')
    expect(calls.list).toHaveLength(1)
    expect(calls.list[0]!.opts?.timeout).toBe(TAR_TIMEOUT_MS)
  })

  it('importAllAgentsBundle: the same message, the same bound', () => {
    expect(() => importAllAgentsBundle(Buffer.from('not a tar'))).toThrow('Invalid bundle: could not extract')
    expect(calls.list).toHaveLength(1)
    expect(calls.list[0]!.opts?.timeout).toBe(TAR_TIMEOUT_MS)
  })

  it('exportAgentBundle: the timeout is thrown to the caller (as a failed tar was), and the call carried the bound', () => {
    expect(() => exportAgentBundle('agent-a', join(TMP.dir, 'out-agent.tar.gz'))).toThrow(/ETIMEDOUT/)
    expect(calls.list).toHaveLength(1)
    expect(calls.list[0]!.opts?.timeout).toBe(TAR_TIMEOUT_MS)
  })

  it('exportAllAgentsBundle: the same', () => {
    expect(() => exportAllAgentsBundle(join(TMP.dir, 'out-fleet.tar.gz'), ['agent-a'])).toThrow(/ETIMEDOUT/)
    expect(calls.list).toHaveLength(1)
    expect(calls.list[0]!.opts?.timeout).toBe(TAR_TIMEOUT_MS)
  })
})
