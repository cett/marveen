// The nightly memory maintenance over EVERY tenant (scripts/memory-maintenance.ts, run by the `memory-maintenance` command
// task). The HTTP routes (POST /api/memories/resort and /links/maintain) run in the context of their caller, so under
// row-level security the main agent's token reaches the `default` tenant only. This runner is a command of the machine,
// not a route: no credential gains a right on another tenant's rows.
//
// How the separation is kept:
//   - the tenant ids are read in one system context, and that is all the system context reads;
//   - each tenant's work runs in `runAs.tenant(<id>)`, opened outside the system block, so the policies of the database
//     bound every statement of it: a link cannot join two tenants, a version of another tenant cannot be pruned;
//   - what comes out is totals and error codes. No tenant id, no memory id, no content, and no error message either (a
//     database error message can quote the refused row).
//
// Order: every tenant's resort first, then the link upkeep. The command task has one time limit for the whole run, and the
// link upkeep is the slow part (it may call the embedding model): interleaved, a large tenant would keep the later ones from
// being resorted at all. A tenant whose resort failed gets no link upkeep. One tenant's failure never stops the others.
import { dbx } from './facade.js'
import { runAsItemTenant, systemJob } from './background-jobs.js'
import { previewMemoryMaintenance, runMemoryMaintenance } from './observability.js'
import { countPrunableMemoryLinks, linkMaintenanceFailedSystemically, runLinkMaintenance } from './vector.js'

/** The command-task exit code of a finding (src/web/command-task.ts: COMMAND_EXIT_FINDINGS). */
export const MEMORY_MAINTENANCE_EXIT_FINDINGS = 42

export interface MaintenanceTotals {
  tenants: number
  /** tenants whose resort failed (their link upkeep was not run) */
  resortFailed: number
  /** tenants whose link upkeep failed, or could not link most of its memories */
  linkUpkeepFailed: number
  warmToCold: number
  coldToWarm: number
  prunedVersions: number
  reembedded: number
  linksCreated: number
  /** memories whose links could not be written, over all tenants */
  memoriesNotLinked: number
  linksPruned: number
}

export interface MaintenancePreview {
  tenants: number
  /** tenants that could not be counted */
  failed: number
  warmToCold: number
  coldToWarm: number
  prunedVersions: number
  linksPruned: number
}

/** Every tenant the maintenance visits: the registered ones (disabled included) and any other that still holds memories. */
export const listMaintenanceTenants = systemJob('memory-maintenance', async (): Promise<string[]> => {
  const rows = await dbx.all<{ id: string }>('SELECT id FROM tenants UNION SELECT tenant_id AS id FROM memories ORDER BY id')
  return rows.map((r) => r.id)
})

/** The SQLSTATE or system error code, else the class name. Never the message: it can carry row content. */
export function maintenanceErrorCode(err: unknown): string {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown }
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) return code
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : 'unknown'
}

export async function runMemoryMaintenanceForAllTenants(): Promise<{ totals: MaintenanceTotals; errorCodes: string[] }> {
  const tenants = await listMaintenanceTenants()
  const codes = new Set<string>()
  const totals: MaintenanceTotals = {
    tenants: tenants.length, resortFailed: 0, linkUpkeepFailed: 0, warmToCold: 0, coldToWarm: 0, prunedVersions: 0,
    reembedded: 0, linksCreated: 0, memoriesNotLinked: 0, linksPruned: 0,
  }

  const resorted: string[] = []
  for (const tenantId of tenants) {
    try {
      const r = await runAsItemTenant('memory-maintenance', tenantId, () => runMemoryMaintenance())
      totals.warmToCold += r.warmToCold
      totals.coldToWarm += r.coldToWarm
      totals.prunedVersions += r.prunedVersions
      resorted.push(tenantId)
    } catch (err) {
      totals.resortFailed++
      codes.add(maintenanceErrorCode(err))
    }
  }

  for (const tenantId of resorted) {
    try {
      const r = await runAsItemTenant('memory-maintenance', tenantId, () => runLinkMaintenance())
      totals.reembedded += r.reembedded
      totals.linksCreated += r.linksCreated
      totals.memoriesNotLinked += r.linksFailed
      totals.linksPruned += r.linksPruned
      if (linkMaintenanceFailedSystemically(r)) totals.linkUpkeepFailed++
    } catch (err) {
      totals.linkUpkeepFailed++
      codes.add(maintenanceErrorCode(err))
    }
  }

  return { totals, errorCodes: [...codes].sort() }
}

/** What a run would move and delete now, over every tenant. Reads only (each count in a READ ONLY transaction). */
export async function previewMemoryMaintenanceForAllTenants(): Promise<{ totals: MaintenancePreview; errorCodes: string[] }> {
  const tenants = await listMaintenanceTenants()
  const codes = new Set<string>()
  const totals: MaintenancePreview = { tenants: tenants.length, failed: 0, warmToCold: 0, coldToWarm: 0, prunedVersions: 0, linksPruned: 0 }
  for (const tenantId of tenants) {
    try {
      const { moves, links } = await runAsItemTenant('memory-maintenance', tenantId, async () => ({
        moves: await previewMemoryMaintenance(),
        links: await countPrunableMemoryLinks(),
      }))
      totals.warmToCold += moves.warmToCold
      totals.coldToWarm += moves.coldToWarm
      totals.prunedVersions += moves.prunedVersions
      totals.linksPruned += links
    } catch (err) {
      totals.failed++
      codes.add(maintenanceErrorCode(err))
    }
  }
  return { totals, errorCodes: [...codes].sort() }
}

/**
 * The command body: one JSON line of totals on stdout, and on a failure or a finding one line on stderr (the command task
 * puts the start of stderr into its alert). Exit 0 clean, 42 when some memories could not be linked (a finding), 1 when
 * any tenant failed or the tenants could not be listed.
 */
export async function runMemoryMaintenanceCli(dryRun: boolean): Promise<0 | 1 | 42> {
  try {
    if (dryRun) {
      const { totals, errorCodes } = await previewMemoryMaintenanceForAllTenants()
      process.stdout.write(`${JSON.stringify({ dryRun: true, ...totals })}\n`)
      if (totals.failed === 0) return 0
      process.stderr.write(`memory-maintenance: dry run, ${totals.failed} of ${totals.tenants} tenants could not be counted (${errorCodes.join(', ')})\n`)
      return 1
    }
    const { totals, errorCodes } = await runMemoryMaintenanceForAllTenants()
    process.stdout.write(`${JSON.stringify(totals)}\n`)
    if (totals.resortFailed > 0 || totals.linkUpkeepFailed > 0) {
      process.stderr.write(
        `memory-maintenance: of ${totals.tenants} tenants ${totals.resortFailed} failed the resort and ${totals.linkUpkeepFailed} the link upkeep`
        + `${errorCodes.length ? ` (${errorCodes.join(', ')})` : ''}\n`,
      )
      return 1
    }
    if (totals.memoriesNotLinked > 0) {
      process.stderr.write(`memory-maintenance: link maintenance could not link ${totals.memoriesNotLinked} memories\n`)
      return MEMORY_MAINTENANCE_EXIT_FINDINGS
    }
    return 0
  } catch (err) {
    process.stderr.write(`memory-maintenance: the run failed (${maintenanceErrorCode(err)})\n`)
    return 1
  }
}
