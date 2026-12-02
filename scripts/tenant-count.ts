// The weekly per-tenant row count (docs/pg-rls-performance). Read only: prints the tenant ids and the counts, exits 0 when no
// tenant is at the WARN line, 42 when one is (a finding), 1 when the count cannot be read.
//
// Usage: npm run tenant-count
import './lib/log-to-stderr.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'

// PostgreSQL-only build: with no URL the refusal comes BEFORE the count (and so config.ts) is imported.
exitUnlessPgOnlyCliEntryAllowed('tenant-count')
// Every import that loads the database layer (and so config.ts) is inside the try: a failure is one line and exit 1, never a raw stack.
let closePgBackend: (() => Promise<void>) | undefined
try {
  const boot = await import('../src/db/pg-boot.js')
  closePgBackend = boot.closePgBackend
  const { runTenantCountCli } = await import('../src/db/tenant-counts.js')
  await boot.bootPgBackend({ migrateUrl: '' })
  process.exitCode = await runTenantCountCli()
} catch {
  process.stderr.write('tenant-count: the database could not be opened\n')
  process.exitCode = 1
} finally {
  await closePgBackend?.()
}
