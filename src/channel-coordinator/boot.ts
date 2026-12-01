// The database boot of the channel coordinator: the SLIM counterpart of the dashboard's boot.
//
// The coordinator is its own launchd unit and only backfills inbound events, so it opens a connection and checks the schema and
// does nothing else: no importers, no file retirements, no cache loads that are not its own (see the PostgreSQL branch below).
//
//   no URL      refuses (assertPgOnlyEntry): this build is PostgreSQL-only, the SQLite file is never opened or created here.
//               initProcessDatabase() stays in db/connection.ts for the tests and the copy tool, not for an install.
//   PostgreSQL  bootPgBackend({ migrateUrl: '' }): the serving pool on the application role, the role and extension preflights,
//               and a CHECK that the schema is current. NEVER a migration: the dashboard owns the schema, and a coordinator
//               that starts before it on a database that is behind refuses to boot with the step named, it does not create
//               tables. The empty migrate URL is the whole point of this file: without it bootPgBackend would take
//               MARVEEN_PG_MIGRATE_URL (the OWNER role) from the install .env and run DDL as the owner from this process.
//
// The URL is resolved the way the dashboard resolves it (secret mount, process environment, the install's .env: db/pg/url.ts);
// the bootstrap (channel-coordinator.ts) has already moved it out of process.env. Nothing here reads or logs it.
import { assertPgOnlyEntry } from '../db/pg/url.js'
import { bootPgBackend, closePgBackend } from '../db/pg-boot.js'
import { closeDatabase } from '../db/connection.js'

export type CoordinatorBackend = 'sqlite' | 'pg'

let booted: CoordinatorBackend | null = null

/** Boots the database of this process. Throws (PgBootError names the step) instead of running on the wrong database. */
export async function bootCoordinatorDb(): Promise<CoordinatorBackend> {
  if (booted !== null) return booted
  // PostgreSQL-only build: no URL = refuse (PgOnlyRefusedError, exit 78 at the entry), never the SQLite file.
  assertPgOnlyEntry('channel coordinator boot')
  // migrateUrl '' = none, whatever the environment says (see the header)
  await bootPgBackend({ migrateUrl: '' })
  booted = 'pg'
  return booted
}

/** Ends the pool or closes the file. Safe to call twice and before a boot. */
export async function closeCoordinatorDb(): Promise<void> {
  const was = booted
  booted = null
  if (was === 'pg') await closePgBackend()
  else if (was === 'sqlite') closeDatabase()
}
