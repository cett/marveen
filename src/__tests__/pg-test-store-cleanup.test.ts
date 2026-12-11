// The PostgreSQL vitest config makes a throwaway store directory per run. It must not outlive the process, a failed run
// included. Checked by loading the config in a child process (tsx) that exits with a given code, then looking for the dir.
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')

/** Loads the PostgreSQL config in a child process, prints the store dir it made, and exits with `exitCode`. */
function runConfigAndExit(exitCode: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-config-probe-'))
  const probe = join(dir, 'probe.mts')
  writeFileSync(probe, [
    `import cfg from ${JSON.stringify(join(ROOT, 'vitest.pg.config.ts'))}`,
    'console.log(cfg.test.env.MARVEEN_STORE_DIR)',
    `process.exit(${exitCode})`,
    '',
  ].join('\n'))
  const r = spawnSync(join(ROOT, 'node_modules', '.bin', 'tsx'), [probe], { cwd: ROOT, encoding: 'utf-8' })
  expect(r.status, r.stderr).toBe(exitCode)
  return r.stdout.trim()
}

describe('the PostgreSQL test config removes its throwaway store directory on exit', () => {
  it('a clean exit leaves no store directory behind', () => {
    const made = runConfigAndExit(0)
    expect(made).toContain('marveen-pg-test-store-')
    expect(existsSync(made)).toBe(false)
  })

  it('a failed run (a non-zero exit) leaves no store directory behind either', () => {
    const made = runConfigAndExit(1)
    expect(made).toContain('marveen-pg-test-store-')
    expect(existsSync(made)).toBe(false)
  })
})
