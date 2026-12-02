// The weekly per-tenant row count (docs/pg-rls-performance). Read only: prints the tenant ids and the counts, exits 0 when no
// tenant is at the WARN line, 42 when one is (a finding), 1 when the count cannot be read.
//
// Usage: npm run tenant-count
import './lib/log-to-stderr.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'

// PostgreSQL-only build: with no URL the refusal comes BEFORE the count (and so config.ts) is imported.
exitUnlessPgOnlyCliEntryAllowed('tenant-count')
const { bootPgBackend, closePgBackend } = await import('../src/db/pg-boot.js')
const { runTenantCountCli } = await import('../src/db/tenant-counts.js')

await bootPgBackend({ migrateUrl: '' })
try {
  process.exitCode = await runTenantCountCli()
} finally {
  await closePgBackend()
}
