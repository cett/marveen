// The old-chain refusal on a real database (`npm run test:pg`): a database with the 15-file chain applied, run under a build
// whose version 1 is a new baseline. The runner must refuse by name, and nothing may change: the schema_version rows, the
// relations and the functions of the database are the same before and after the refusal.
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyPgMigrations, DEFAULT_PG_MIGRATIONS_DIR } from '../../db-migrations-pg.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const CANDIDATE_DIR = fileURLToPath(new URL('../fixtures/pg-baseline-candidate', import.meta.url))

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
}, 60_000)

afterAll(async () => {
  await db.close()
})

/** Everything a refused start could touch: the applied versions with their checksums, the relations and the functions. */
async function fingerprint(): Promise<string> {
  const versions = await db.pool.query('SELECT version, checksum FROM schema_version ORDER BY version')
  const relations = await db.pool.query(`
    SELECT md5(string_agg(c.relname || ':' || c.relkind::text, ',' ORDER BY c.relname)) AS h, count(*)::int AS n
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`)
  const functions = await db.pool.query(`
    SELECT md5(string_agg(p.proname, ',' ORDER BY p.proname)) AS h, count(*)::int AS n
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'app')`)
  return JSON.stringify({ versions: versions.rows, relations: relations.rows, functions: functions.rows })
}

describe('C1: the rule is version 1 against version 1', () => {
  it('the old chain under the shipped old chain STARTS (the live situation): no refusal, nothing written', async () => {
    const before = await fingerprint()
    await applyPgMigrations(db.ownerPool, { dir: DEFAULT_PG_MIGRATIONS_DIR })
    expect(await fingerprint()).toBe(before)
  })
})

describe('the old chain under a new baseline', () => {
  it('is refused by name, and nothing is written', async () => {
    const before = await fingerprint()
    expect(JSON.parse(before).versions).toHaveLength(15)

    const err = await applyPgMigrations(db.ownerPool, { dir: CANDIDATE_DIR }).then(() => null, (e: Error) => e)
    expect(err?.message).toContain('this database holds the old migration chain')
    expect(err?.message).not.toContain('immutable')

    expect(await fingerprint()).toBe(before)
  })
})
