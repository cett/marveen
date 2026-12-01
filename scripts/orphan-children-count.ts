#!/usr/bin/env tsx
// Orphan child rows, read-only: how many rows each via_parent child table holds whose parent row is gone (see
// src/db/orphan-children.ts). It prints one JSON object of table -> count and deletes nothing.
//
//   MARVEEN_PG_URL=<serving url> npm run orphan-children-count
//
// It runs through scripts/with-config.ts, which loads the system_config snapshot a PostgreSQL install needs (the snapshot
// load is a SELECT only).
//
// The migration URL is passed empty on purpose: the boot then only reads schema_version and never migrates, even when
// MARVEEN_PG_MIGRATE_URL is set in the environment. The URL is never printed; a refused boot prints only its step.
import './lib/log-to-stderr.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'

// PostgreSQL-only: with no URL the refusal comes before anything is opened.
exitUnlessPgOnlyCliEntryAllowed('orphan-children-count')
const { bootPgBackend, closePgBackend } = await import('../src/db/pg-boot.js')
const { countOrphanChildRows } = await import('../src/db/orphan-children.js')

try {
  await bootPgBackend({ migrateUrl: '' })
  console.log(JSON.stringify(await countOrphanChildRows(), null, 2))
} catch (err) {
  console.error(`orphan-children-count: ${(err as Error).message}`)
  process.exitCode = 1
} finally {
  await closePgBackend()
}
