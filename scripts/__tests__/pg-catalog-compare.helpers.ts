// Shared by the PostgreSQL cells of the catalog comparison (pg-catalog-compare.pg.test.ts). Every database here is a
// throwaway on the test server (MARVEEN_PG_TEST_URL); the live cluster is refused by the harness helpers.
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import {
  assertNotLiveCluster,
  dropPgTestDatabase,
  ensurePgTestRoles,
  pgTestRoleUrl,
  PG_TEST_OWNER_ROLE,
} from '../../src/__tests__/helpers/pg-test-db.js'
import { applyPgMigrations, DEFAULT_PG_MIGRATIONS_DIR } from '../../src/db-migrations-pg.js'

const quote = (ident: string): string => `"${ident.replace(/"/g, '""')}"`

/** The admin URL of a database on the same server. */
export function withDatabase(adminUrl: string, database: string): string {
  const u = new URL(adminUrl)
  u.pathname = `/${database}`
  return u.toString()
}

/**
 * A database that has the whole migration chain applied, the way a provisioned install gets it: created empty, the
 * extensions from the admin (provisioning does that), then the files run one by one by the runner as the owner.
 * Nothing is cloned from a template here: the point is that the chain is applied, not copied.
 */
export async function createChainDb(adminUrl: string, label: string): Promise<string> {
  await ensurePgTestRoles(adminUrl)
  const name = `catcmp_${label}_${process.pid}_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  try {
    await assertNotLiveCluster(admin)
    await admin.query(`CREATE DATABASE ${quote(name)} OWNER ${quote(PG_TEST_OWNER_ROLE)}`)
  } finally {
    await admin.end()
  }
  const ext = new pg.Client({ connectionString: withDatabase(adminUrl, name) })
  await ext.connect()
  try {
    await ext.query('CREATE EXTENSION IF NOT EXISTS unaccent')
    await ext.query('CREATE EXTENSION IF NOT EXISTS vector')
  } finally {
    await ext.end()
  }
  const pool = new pg.Pool({ connectionString: pgTestRoleUrl(adminUrl, name, PG_TEST_OWNER_ROLE), max: 1 })
  try {
    await applyPgMigrations(pool, { dir: DEFAULT_PG_MIGRATIONS_DIR })
  } finally {
    await pool.end()
  }
  return name
}

/**
 * A copy of a database that has no connection open. The copy is the test's own: a control mutates the copy, never the
 * database it was made from.
 */
export async function cloneDb(adminUrl: string, source: string, label: string): Promise<string> {
  const name = `catcmp_${label}_${process.pid}_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  try {
    await assertNotLiveCluster(admin)
    await admin.query(`CREATE DATABASE ${quote(name)} TEMPLATE ${quote(source)} OWNER ${quote(PG_TEST_OWNER_ROLE)}`)
  } finally {
    await admin.end()
  }
  return name
}

/** Runs one or more statements as the superuser on a database; returns the rows of the last statement. */
export async function adminQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  adminUrl: string,
  database: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = new pg.Client({ connectionString: withDatabase(adminUrl, database) })
  await c.connect()
  try {
    const res = await c.query<T>(sql, params)
    return res.rows
  } finally {
    await c.end()
  }
}

/** Drops databases made by this file, waiting for their sessions to end (the harness helper does the wait). */
export async function dropAll(adminUrl: string, names: string[]): Promise<void> {
  for (const name of names) await dropPgTestDatabase(name, adminUrl)
}
