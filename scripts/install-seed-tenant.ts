#!/usr/bin/env tsx
// Install-time seed: points the 'default' tenant's main_agent_id at the
// just-installed MAIN_AGENT_ID (and, optionally, overrides its display_name).
//
// Without this, tenants.main_agent_id stays NULL after a fresh install (see
// migration 0043) until an operator sets it by hand, so the Agents screen has
// no tenant-main-agent badge to show from first boot.
//
// Invoked from install.sh/install-macos.sh/install-linux.sh, after `npm run
// build` and before the launchd/systemd units start: this call itself runs
// the DB migrations (initDatabase()), so the schema is guaranteed to exist
// first. Safe to run again on every install/update -- both fields are always
// overwritten to the current values, never merged.
//
//   tsx scripts/install-seed-tenant.ts --main-agent-id <id> [--display-name <name>]
//
// SQLite installs only. On a PostgreSQL install (MARVEEN_PG_URL set) it refuses, before it opens or imports anything: the
// tenant's main agent drives sender routing, the tenant channel bindings and the starter pack, so it is an authorization
// input, and a command an agent session could run to re-point it is not offered. The PostgreSQL row arrives with
// migrate-sqlite-to-pg; without it the column stays unset and the app uses MAIN_AGENT_ID of the .env. The installers no longer
// call this script (this build is PostgreSQL-only), and without a PostgreSQL URL it refuses too (exit 78).

import './lib/log-to-stderr.js'
import { assertPgOnlyCliEntry, refusalExitCode, resolvePgUrl } from '../src/db/pg/url.js'

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx === -1 || idx === process.argv.length - 1) return undefined
  return process.argv[idx + 1]
}

function usage(): never {
  process.stderr.write('Usage: install-seed-tenant --main-agent-id <id> [--display-name <name>]\n')
  process.exit(2)
}

async function main(): Promise<void> {
  const mainAgentId = arg('main-agent-id')
  if (!mainAgentId) usage()
  const displayName = arg('display-name')?.trim()

  // The refusal comes before the first import of the database module (on PostgreSQL that import needs the config snapshot
  // and would throw a raw error at the operator) and before any connection is made.
  // An unreadable URL layer is the exit 75 of the refusal family, never a raw stack: the check is inside the try.
  let pgUrl: string | undefined
  try {
    pgUrl = resolvePgUrl()
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(refusalExitCode(err) ?? 1)
  }
  if (pgUrl !== undefined) {
    process.stderr.write(
      "install-seed-tenant: not for a PostgreSQL install: the default tenant's main agent follows MAIN_AGENT_ID of the .env\n",
    )
    process.exit(1)
  }
  // PostgreSQL-only build: no URL refuses too, before the database module is imported (a named MARVEEN_STORE_DIR is exempt).
  try {
    assertPgOnlyCliEntry('install-seed-tenant')
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(refusalExitCode(err) ?? 1)
  }
  const { initDatabase, getTenant, updateTenant } = await import('../src/db.js')
  initDatabase()

  const existing = await getTenant('default')
  if (!existing) {
    process.stderr.write("install-seed-tenant: 'default' tenant not found -- did migrations run?\n")
    process.exit(1)
  }

  const patch: { main_agent_id: string; display_name?: string } = { main_agent_id: mainAgentId }
  if (displayName) patch.display_name = displayName

  await updateTenant('default', patch)
  process.stdout.write(
    `install-seed-tenant: default tenant main_agent_id=${mainAgentId}` +
      (patch.display_name ? ` display_name="${patch.display_name}"` : '') +
      '\n',
  )
}

main().catch((err) => {
  process.stderr.write(`install-seed-tenant: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
