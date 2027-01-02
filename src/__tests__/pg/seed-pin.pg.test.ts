// The rows a fresh PostgreSQL database holds after the baseline, pinned: per table that holds any row, the row count and a
// sha256 over the rows (every column as text, the rows sorted). The baseline file text is pinned by sha256 in the default
// suite (migrations-pg-pins.test.ts), so this cell pins what the runner LEAVES in a database: the seed data, the column
// defaults and the triggers of the migrations that touch these tables. Two columns are not part of it, as the SQLite parity
// never compared them either: the time the migration ran (its default is now()), and egress_allowlist.id (an identity the
// server assigns in insertion order).
//
// The pins below were read from this database when the SQLite-side parity (seed-parity.pg.test.ts) still compared it, and
// that parity passed on the same rows. A pin changes only with a new migration that changes the seed data, in the same commit.
// Runs through `npm run test:pg`.
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type pg from 'pg'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

/** table -> [row count, sha256], for every table that holds a row on a fresh database. */
const PINNED_SEED: Record<string, [number, string]> = {
  autonomy_categories: [15, 'b1b5f66db40ffcac838d7dadaa3735b46dd1b26fca04bb4249f7a26f90550bf6'],
  // 3, not the 206 of the old chain: the baseline seeds only the GitHub hosts, the rest is the operator's (a declared deviation, rename-map.json "removed")
  egress_allowlist: [3, 'd6e0b76934d7f75e75f424818769f1418e50de34e9b5dcd51d0abbaccdbf49a0'],
  model_profile_map: [4, '51613a66a1967184b8fb3a54e762210adf4d4fbca43ccc964a6aa72459ee6849'],
  otel_metrics_export_state: [1, '97a8223dff77eea8cd38cc7fcd2e45c4eaca52ef021e6362b860f4d6c4187d17'],
  system_config: [1, 'e5d42b7fdf7fc86fe1cfb4b8c25716b5092eb571b893d863f44bf34366d10ac5'],
  tenants: [1, '53ba013b6603ea7bcf42a5dbb0bcb446ce998cd3e712d17c9c400184f8457cd1'],
}

const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`
const NOT_SEEDED = new Set(['egress_allowlist.id'])
const TIME_DEFAULT = /EXTRACT\s*\(\s*epoch\s+FROM\s+now\(\)\s*\)/i

/** Per table with rows: the row count and the sha256 of the sorted rows, each column as its text. */
async function seedDigest(c: pg.Pool | pg.ClientBase): Promise<Record<string, [number, string]>> {
  const cols = await c.query(`
    SELECT table_name AS t, column_name AS col, column_default AS def
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name IN (
       SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_version')
     ORDER BY table_name, ordinal_position`)
  const byTable = new Map<string, string[]>()
  for (const r of cols.rows as { t: string; col: string; def: string | null }[]) {
    if (NOT_SEEDED.has(`${r.t}.${r.col}`) || (r.def !== null && TIME_DEFAULT.test(r.def))) continue
    byTable.set(r.t, [...(byTable.get(r.t) ?? []), r.col])
  }
  const out: Record<string, [number, string]> = {}
  for (const [t, names] of byTable) {
    const res = await c.query({ text: `SELECT ${names.map((n) => `${q(n)}::text AS ${q(n)}`).join(', ')} FROM ${q(t)}`, rowMode: 'array' })
    if (res.rows.length === 0) continue
    const rows = (res.rows as (string | null)[][]).map((row) => JSON.stringify(row.map((v) => (v === null ? null : v)))).sort()
    out[t] = [rows.length, createHash('sha256').update(rows.join('\n'), 'utf8').digest('hex')]
  }
  return out
}

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
}, 60000)

afterAll(async () => {
  if (db) await db.close()
})

describe('the seed rows of a fresh PostgreSQL database are pinned', () => {
  it('exactly the pinned tables hold rows, and each has the pinned count and digest', async () => {
    const got = await seedDigest(db.pool)
    expect(got).toEqual(PINNED_SEED)
  })

  it.each([
    ['a seed row deleted', 'DELETE FROM autonomy_categories WHERE key = (SELECT min(key) FROM autonomy_categories)', 'autonomy_categories'],
    ['a seed value changed', "UPDATE system_config SET value = value || 'x' WHERE key = (SELECT min(key) FROM system_config)", 'system_config'],
    ['a stray row added', "INSERT INTO tenants (id, display_name) VALUES ('mutant', 'mutant')", 'tenants'],
  ])('the mutant (%s) changes the digest of its own table', async (_name, sql, table) => {
    const c = await db.pool.connect()
    try {
      await c.query('BEGIN')
      await c.query(sql)
      const got = await seedDigest(c)
      expect(got[table]).not.toEqual(PINNED_SEED[table])
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
      c.release()
    }
  })
})
