// The weekly per-tenant row count (docs/pg-rls-performance, parking-list row 224): how many rows each tenant holds in the three tables
// that grow with use. It answers with the tenant ids and the counts, and nothing else: no row content, no name, no secret.
//
// It is read only and it runs as one named system job, because it must see every tenant (the row-level security of the tables would
// show each tenant only its own rows). WARN at WARN_AT rows of one tenant in one table: that is the line where the two performance
// plans of docs/pg-rls-performance are written (the BYPASSRLS plan and the denormalized tenant_id plan). An exit code of 42 is a
// finding (the command-task contract, src/web/command-task.ts), any other failure is 1.
import { dbx } from './facade.js'
import { systemJob } from './background-jobs.js'
import { logger } from '../logger.js'

/** The tables the count reads: one GROUP BY tenant_id each. */
export const TENANT_COUNT_TABLES = ['memories', 'artifacts', 'workspace_docs'] as const

/** WARN at this many rows of one tenant in one table. */
export const TENANT_COUNT_WARN_AT = 15000

/** The command-task exit code of a finding (src/web/command-task.ts: COMMAND_EXIT_FINDINGS). */
export const TENANT_COUNT_EXIT_FINDINGS = 42

export interface TenantCountReport {
  lines: string[]
  exitCode: 0 | 42
}

/**
 * The report of one count. `tenants` is every tenant id, so a tenant with no rows prints zeros. `counts` maps a table to its
 * per-tenant counts; a missing entry is zero.
 */
export function buildTenantCountReport(
  tenants: string[],
  counts: Record<string, Record<string, number>>,
  warnAt: number = TENANT_COUNT_WARN_AT,
): TenantCountReport {
  const lines: string[] = []
  let warn = false
  // every tenant of the tenants table and every key of a count: a row whose tenant is not in the table (a fleet-style or
  // NULL tenant_id) is counted and warned like the others, never dropped
  const everyTenant = [...new Set([...tenants, ...TENANT_COUNT_TABLES.flatMap((t) => Object.keys(counts[t] ?? {}))])].sort()
  for (const tenant of everyTenant) {
    const parts: string[] = []
    for (const table of TENANT_COUNT_TABLES) {
      const n = counts[table]?.[tenant] ?? 0
      parts.push(`${table} ${n}`)
      if (n >= warnAt) {
        warn = true
        lines.push(`WARN tenant ${tenant}: ${table} ${n} rows (warn at ${warnAt})`)
      }
    }
    lines.push(`tenant ${tenant}: ${parts.join(', ')}`)
  }
  return { lines, exitCode: warn ? TENANT_COUNT_EXIT_FINDINGS : 0 }
}

/** The name a row without a tenant_id is counted under. */
export const NO_TENANT = '(none)'

/** The read: every tenant id, and one GROUP BY tenant_id per table. The table names come from the constant list above. */
export const readTenantCounts = systemJob(
  'tenant-count',
  async (): Promise<{ tenants: string[]; counts: Record<string, Record<string, number>> }> => {
    const tenants = (await dbx.all<{ id: string }>('SELECT id FROM tenants ORDER BY id')).map((r) => r.id)
    const counts: Record<string, Record<string, number>> = {}
    for (const table of TENANT_COUNT_TABLES) {
      counts[table] = {}
      const rows = await dbx.all<{ tenant_id: string; n: number | string }>(
        `SELECT tenant_id, count(*) AS n FROM ${table} GROUP BY tenant_id`,
      )
      for (const r of rows) counts[table][r.tenant_id ?? NO_TENANT] = Number(r.n)
    }
    return { tenants, counts }
  },
)

/** The command body: prints the report on stdout and returns its exit code (0, 42, or 1 for a failed read). */
export async function runTenantCountCli(): Promise<0 | 1 | 42> {
  try {
    const { tenants, counts } = await readTenantCounts()
    const report = buildTenantCountReport(tenants, counts)
    for (const line of report.lines) process.stdout.write(`${line}\n`)
    return report.exitCode
  } catch (err) {
    logger.error({ err }, 'tenant-count failed')
    process.stderr.write('tenant-count: the count could not be read\n')
    return 1
  }
}
