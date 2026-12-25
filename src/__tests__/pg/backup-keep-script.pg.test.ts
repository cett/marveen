// scripts/backup-keep.ts run through the config runner, as scripts/backup.sh does it, in a process where the SQLite
// packages cannot be resolved: the retention must not need a package of the database layer. The test database carries no
// purge marker, so the expected answer is the named refusal of the decision itself: reaching it means that every import of
// the runner and of the script loaded and the snapshot was read from PostgreSQL. The decision over stored values is in
// backup-keep-app-role.pg.test.ts.
// Runs through `npm run test:pg` (MARVEEN_PG_TEST_URL).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const ROOT = join(__dirname, '..', '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

let db: PgTestDb
let dir: string
let hook: string

beforeAll(async () => {
  db = await createPgTestDb()
  dir = mkdtempSync(join(tmpdir(), 'backup-keep-nosqlite-'))
  mkdirSync(join(dir, 'store'))
  mkdirSync(join(dir, 'mount'))
  writeFileSync(join(dir, 'loader.mjs'), `export async function resolve(specifier, context, next) {
  if (specifier === 'better-sqlite3' || specifier === 'sqlite-vec') throw new Error('blocked package: ' + specifier)
  return next(specifier, context)
}
`)
  writeFileSync(join(dir, 'hook.mjs'), "import { register } from 'node:module'\nregister(new URL('./loader.mjs', import.meta.url))\n")
  hook = pathToFileURL(join(dir, 'hook.mjs')).href
})
afterAll(async () => {
  await db.close()
  rmSync(dir, { recursive: true, force: true })
})

const run = (args: string[], url: string) => spawnSync(TSX, ['--import', hook, ...args], {
  cwd: ROOT,
  encoding: 'utf-8',
  timeout: 60_000,
  env: {
    PATH: process.env.PATH, HOME: dir, MARVEEN_PG_URL: url, MARVEEN_STORE_DIR: join(dir, 'store'),
    CLAUDECLAW_ENV_DIR: dir, SECRET_MOUNT_DIR: join(dir, 'mount'),
  },
})

describe('backup-keep with the SQLite packages unresolvable', () => {
  it('control: the hook refuses both packages in such a process', () => {
    for (const name of ['better-sqlite3', 'sqlite-vec']) {
      writeFileSync(join(dir, 'probe.mjs'), `import '${name}'\n`)
      const r = run([join(dir, 'probe.mjs')], '')
      expect(r.status, name).not.toBe(0)
      expect(r.stderr, name).toContain(`blocked package: ${name}`)
    }
  }, 120_000)

  it('loads, reads the snapshot and answers with the decision of the retention', () => {
    const r = run(['scripts/with-config.ts', 'backup-keep'], db.appUrl)
    expect(r.stderr).not.toContain('blocked package')
    expect(r.stderr).toContain('backup-keep: the one-time settings purge has not run')
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
  }, 120_000)
})
