// The heartbeat command claude-plan-rotate-check run through the config runner, as the scheduler runs it, with the rotation
// switched off. Its stdout is the caller's output and prints only when it acts, so a quiet run must leave stdout empty:
// the boot log lines go to stderr. The stderr check proves the run really booted PostgreSQL (an empty stdout alone would
// also pass when the run stopped early).
//
// The heartbeat starts scripts/usage-collect.py through python3. That collector reads the Claude credential of the HOME it
// runs in and calls the usage endpoint, and it writes store/ of the checkout. So the child gets a python3 stand-in first on
// its PATH (it records the call and prints an empty JSON object), a HOME and a store of its own, no token variables, and the
// test checks that exactly one stand-in call happened and that the checkout's store/ did not change.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PG_TEST_APP_ROLE, pgTestRoleUrl } from './helpers/pg-test-db.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const repo = fileURLToPath(new URL('../../', import.meta.url))
const tsx = join(repo, 'node_modules', '.bin', 'tsx')
const runner = join(repo, 'scripts', 'with-config.ts')

/** The entries of the checkout's store/ folder, or null when there is none. */
function storeState(): string | null {
  const dir = join(repo, 'store')
  return existsSync(dir) ? readdirSync(dir).sort().join('\n') : null
}

describe('claude-plan-rotate-check through the runner, rotation off: a quiet run writes nothing to stdout', () => {
  it('exits 0, stdout is empty, the boot log lines are on stderr, and the collector is only the stand-in', async () => {
    const name = (await dbx.get<{ name: string }>('SELECT current_database() AS name'))!.name
    const url = pgTestRoleUrl(process.env['MARVEEN_PG_TEST_URL']!, name, PG_TEST_APP_ROLE)

    const work = mkdtempSync(join(tmpdir(), 'plan-rotate-check-'))
    const shimDir = join(work, 'bin')
    const home = join(work, 'home')
    const store = join(work, 'store')
    const envDir = join(work, 'env')
    const marker = join(work, 'python3-calls.txt')
    mkdirSync(shimDir)
    mkdirSync(home)
    mkdirSync(store)
    mkdirSync(envDir)
    // the stand-in: records its arguments, prints the empty JSON object the heartbeat parses
    writeFileSync(join(shimDir, 'python3'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$PLAN_ROTATE_SHIM_MARKER"\nprintf '{}\\n'\n`)
    chmodSync(join(shimDir, 'python3'), 0o755)
    // no .env of the install is read: the child gets a directory of its own with one harmless line
    writeFileSync(join(envDir, '.env'), 'OLLAMA_URL=http://127.0.0.1:9\n')

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      MARVEEN_STORE_DIR: store,
      CLAUDECLAW_ENV_DIR: envDir,
      MARVEEN_PG_URL: url,
      PLAN_ROTATE_SHIM_MARKER: marker,
    }
    delete env['CLAUDE_CODE_OAUTH_TOKEN']
    delete env['ANTHROPIC_API_KEY']

    const repoStoreBefore = storeState()
    try {
      // no LOG_TO_STDERR here: the runner sets it for this command, so the operator's command is the one under test
      const run = spawnSync(tsx, [runner, 'claude-plan-rotate-check'], { cwd: repo, encoding: 'utf8', timeout: 120000, env })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('PostgreSQL backend ready')

      // the run reached the collector step, and that step was the stand-in: one call, the collector script with --json
      const calls = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : []
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatch(/usage-collect\.py --json$/)
      expect(storeState()).toBe(repoStoreBefore)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })
})
