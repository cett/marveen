// What the vitest configs that run the database tests share: the two environment values of a test process.
import { execSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * The main working tree, also when vitest runs from a linked worktree: `git rev-parse --git-common-dir` answers with the
 * main repository's .git in both cases. Set as FLEET_SCRIPTS_DIR, so agent-scaffold.ts resolves hook-script paths to
 * the real repository and isUnsafeHookCommand does not refuse every inject* call of a test. PROJECT_ROOT deliberately
 * stays on the worktree, so agent-config lookups stay isolated.
 */
export function mainRepoRoot(): string {
  return dirname(resolve(execSync('git rev-parse --git-common-dir').toString().trim()))
}

/**
 * The store directory of a test run: the caller's FLEET_STORE_DIR, else a throwaway one that is removed with the
 * process. So a test that does write the install marker lands it in a temp store, never in a checkout's store/.
 */
export function testStoreDir(): string {
  const given = process.env.FLEET_STORE_DIR
  if (given) return given
  const dir = mkdtempSync(join(tmpdir(), 'marveen-test-store-'))
  // an exit code (a failed run included) is not an exception, so this runs on every exit
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The store variables of a test process. The gate files still read the old name, so both point at the same directory. */
export function testStoreEnv(): { FLEET_STORE_DIR: string; MARVEEN_STORE_DIR: string } {
  const dir = testStoreDir()
  return { FLEET_STORE_DIR: dir, MARVEEN_STORE_DIR: dir } // GATE-TWIN
}
