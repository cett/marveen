// scripts/memory-maintenance.sh against a fake runner: what it starts, and how the exit code of the maintenance reaches the
// command task (0 clean, 42 a finding, anything else a failed run). The runner is replaced through
// MEMORY_MAINTENANCE_RUNNER; the real one needs a database (src/__tests__/pg/memory-maintenance-all.pg.test.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'memory-maintenance.sh')

let dir: string
let fakeRunner: string

// The fake appends its working directory and arguments to "<dir>/calls", writes FAKE_STDERR, and exits with FAKE_RC.
function writeFake(): void {
  fakeRunner = join(dir, 'fake-runner.sh')
  writeFileSync(fakeRunner, [
    '#!/usr/bin/env bash',
    'echo "$PWD|$*" >> "$FAKE_DIR/calls"',
    'printf \'%s\' "${FAKE_STDERR:-}" >&2',
    'exit "${FAKE_RC:-0}"',
    '',
  ].join('\n'))
  chmodSync(fakeRunner, 0o755)
}

function run(args: string[] = ['main-agent'], extra: Record<string, string> = {}): { code: number | null; stderr: string } {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    cwd: tmpdir(),
    env: { ...process.env, MEMORY_MAINTENANCE_RUNNER: fakeRunner, FAKE_DIR: dir, ...extra },
  })
  return { code: r.status, stderr: r.stderr }
}

const calls = (): string[] => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf-8').trim().split('\n') : [])

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memmaint-'))
  writeFake()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('memory-maintenance.sh', () => {
  it('starts the maintenance entry from the checkout, without the agent id and without a dry run', () => {
    expect(run().code).toBe(0)
    expect(calls()).toEqual([`${ROOT}|scripts/with-config.ts memory-maintenance`])
  })

  it('passes the finding code 42 through, with what the maintenance said', () => {
    const r = run(['main-agent'], { FAKE_RC: '42', FAKE_STDERR: 'memory-maintenance: link maintenance could not link 3 memories\n' })
    expect(r.code).toBe(42)
    expect(r.stderr).toContain('3 memories')
  })

  it.each(['1', '2', '78', '127'])('turns exit %s of the runner into a failed run (1)', (rc) => {
    const r = run(['main-agent'], { FAKE_RC: rc })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`the run failed (exit ${rc})`)
  })

  it('keeps the runner\'s own line first on stderr, where the alert takes its text from', () => {
    const r = run(['main-agent'], { FAKE_RC: '1', FAKE_STDERR: 'memory-maintenance: of 3 tenants 1 failed the resort\n' })
    expect(r.stderr.split('\n')[0]).toBe('memory-maintenance: of 3 tenants 1 failed the resort')
  })

  it('exits 2 without an agent id and starts nothing', () => {
    expect(run([]).code).toBe(2)
    expect(calls()).toEqual([])
  })
})
