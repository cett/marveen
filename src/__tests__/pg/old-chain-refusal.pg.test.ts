// The old-chain refusal on a real database (`npm run test:pg`): a database with the old 15-file chain's applied rows (the
// fixture fixtures/pg-old-chain-applied.json: version and checksum only), run under the shipped build whose version 1 is the
// new baseline. The runner must refuse by name, and nothing may change: the schema_version rows, the relations and the
// functions of the database are the same before and after the refusal.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyPgMigrations, DEFAULT_PG_MIGRATIONS_DIR } from '../../db-migrations-pg.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const OLD_ROWS = fileURLToPath(new URL('../fixtures/pg-old-chain-applied.json', import.meta.url))

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
}, 60_000)

afterAll(async () => {
  await db.close()
})

/** Replaces the applied rows with the old chain's (version and checksum from the fixture); the schema is the baseline's. */
async function becomeOldChain(): Promise<void> {
  const { applied } = JSON.parse(readFileSync(OLD_ROWS, 'utf-8')) as { applied: { version: number; checksum: string }[] }
  // schema_version is written in the system context, as the runner writes it (the owner is bound by row-level security)
  const { PG_SET_CONTEXT_SQL, pgContextValues } = await import('../../db/pg/dbx.js')
  const client = await db.ownerPool.connect()
  try {
    await client.query('BEGIN')
    await client.query({ text: PG_SET_CONTEXT_SQL, values: pgContextValues({ role: 'system', name: 'old-chain-fixture' }) })
    await client.query('DELETE FROM schema_version')
    for (const r of applied) {
      await client.query(
        'INSERT INTO schema_version (version, applied_at, description, checksum) VALUES ($1, $2, $3, $4)',
        [r.version, 0, 'old chain (fixture)', r.checksum],
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

/** Everything a refused start could touch: the applied versions with their checksums, the relations and the functions. */
async function fingerprint(): Promise<string> {
  const versions = await db.ownerPool.query('SELECT version, checksum FROM schema_version ORDER BY version')
  const relations = await db.ownerPool.query(`
    SELECT md5(string_agg(c.relname || ':' || c.relkind::text, ',' ORDER BY c.relname)) AS h, count(*)::int AS n
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`)
  const functions = await db.ownerPool.query(`
    SELECT md5(string_agg(p.proname, ',' ORDER BY p.proname)) AS h, count(*)::int AS n
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'app')`)
  return JSON.stringify({ versions: versions.rows, relations: relations.rows, functions: functions.rows })
}

describe('the shipped baseline on a database that holds it', () => {
  it('starts: nothing is applied and nothing is written', async () => {
    const before = await fingerprint()
    const res = await applyPgMigrations(db.ownerPool, { dir: DEFAULT_PG_MIGRATIONS_DIR })
    expect(res.applied).toEqual([])
    expect(await fingerprint()).toBe(before)
  })
})

describe('the old chain under the new baseline', () => {
  beforeAll(async () => {
    await becomeOldChain()
  })

  it('is refused by name, and nothing is written', async () => {
    const before = await fingerprint()
    expect(JSON.parse(before).versions).toHaveLength(15)

    const err = await applyPgMigrations(db.ownerPool, { dir: DEFAULT_PG_MIGRATIONS_DIR }).then(() => null, (e: Error) => e)
    expect(err?.message).toContain('this database holds the old migration chain')
    expect(err?.message).not.toContain('immutable')

    expect(await fingerprint()).toBe(before)
  })
})
