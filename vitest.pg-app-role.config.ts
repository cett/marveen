import { defineConfig } from 'vitest/config'
import { listUseTestDbFiles } from './src/__tests__/helpers/use-test-db-files.js'
import { mainRepoRoot, testStoreDir } from './src/__tests__/helpers/vitest-env.js'

// The APP-ROLE run (`npm run test:app-role`): every useTestDb file of the default suite once more, as the role the
// dashboard serves with (helpers/pg-app-role.ts: DML rights only, row-level security applies). The file list is derived
// from the tree. It needs a server: a missing one fails the run before any test.
const files = listUseTestDbFiles(process.cwd())
// an empty list would be a run of nothing that looks green (a broken marker, a moved helper)
if (files.length === 0) throw new Error('no useTestDb test file found: the app-role run has nothing to run')

export default defineConfig({
  test: {
    include: files,
    passWithNoTests: false,
    globalSetup: ['./src/__tests__/pg/global-setup.ts'],
    env: { MARVEEN_SCRIPTS_DIR: mainRepoRoot(), MARVEEN_STORE_DIR: testStoreDir(), MARVEEN_TEST_PG_ROLE: 'app' },
    testTimeout: 30000,
    hookTimeout: 60000,
    // one clone per test takes the template lock for a moment: a few workers, not all cores
    maxWorkers: 4,
  },
})
