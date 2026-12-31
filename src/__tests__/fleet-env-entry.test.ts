import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

// The process entry (src/index.ts) is the one place that mirrors the fleet names for children and refuses to start on a
// conflict. This runs the real entry with a conflicting pair and checks the refusal: exit 78, the variable names on stderr,
// no value on stderr. The conflict check runs before any database or config read, so no database is needed.

const root = fileURLToPath(new URL('../..', import.meta.url))
const tsx = join(root, 'node_modules', '.bin', 'tsx')
const entry = join(root, 'src', 'index.ts')
const home = mkdtempSync(join(tmpdir(), 'fleet-env-entry-'))

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

function bootWith(extra: Record<string, string>) {
  // A clean environment: only what the entry needs to run, plus the conflicting pair under test.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    ...extra,
  }
  return spawnSync(tsx, [entry], { cwd: root, env, encoding: 'utf8', timeout: 90_000 })
}

describe('the process entry refuses a conflicting fleet name pair', () => {
  it.skipIf(!existsSync(tsx))('FLEET_ENV and MARVEEN_ENV set and different: exit 78, the names and no value', () => {
    const result = bootWith({ FLEET_ENV: 'alpha-value', MARVEEN_ENV: 'beta-value' })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(78)
    expect(result.stderr).toContain('FLEET_ENV')
    expect(result.stderr).toContain('MARVEEN_ENV')
    expect(result.stderr).not.toContain('alpha-value')
    expect(result.stderr).not.toContain('beta-value')
  }, 120_000)
})
