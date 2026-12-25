// The heartbeat command claude-plan-rotate-check run through the config runner, as the scheduler runs it, with the rotation
// switched off. Its stdout is the caller's output and prints only when it acts, so a quiet run must leave stdout empty:
// the boot log lines go to stderr. The stderr check proves the run really booted PostgreSQL (an empty stdout alone would
// also pass when the run stopped early).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

describe('claude-plan-rotate-check through the runner, rotation off: a quiet run writes nothing to stdout', () => {
  it('exits 0, stdout is empty, and the boot log lines are on stderr', async () => {
    const name = (await dbx.get<{ name: string }>('SELECT current_database() AS name'))!.name
    const url = pgTestRoleUrl(process.env['MARVEEN_PG_TEST_URL']!, name, PG_TEST_APP_ROLE)
    // no .env of the install is read: the child gets a directory of its own with one harmless line
    const envDir = mkdtempSync(join(tmpdir(), 'plan-rotate-check-'))
    try {
      writeFileSync(join(envDir, '.env'), 'OLLAMA_URL=http://127.0.0.1:9\n')
      // no LOG_TO_STDERR here: the runner sets it for this command, so the operator's command is the one under test
      const run = spawnSync(tsx, [runner, 'claude-plan-rotate-check'], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, CLAUDECLAW_ENV_DIR: envDir, MARVEEN_PG_URL: url },
      })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('PostgreSQL backend ready')
    } finally {
      rmSync(envDir, { recursive: true, force: true })
    }
  })
})
