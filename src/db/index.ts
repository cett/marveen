// Re-export surface for the db/*.ts modules, plus the PostgreSQL boot of the process (initDatabaseAsync). db/pg-boot.ts
// does the connection, the migrations and the preflights; the importers and the caches that follow it are sequenced here,
// the one place allowed to know about all of the domain modules.
//
// src/db.ts re-exports everything from here, so the importers of '../../db.js' (or similar relative paths) keep working.
export * from './agent-settings.js'
export * from './agent-state.js'
export * from './agents.js'
export * from './api-tokens.js'
export * from './agent-inflight-turns.js'
export * from './artifacts.js'
export * from './audit.js'
export * from './autonomy.js'
export * from './claude-plans.js'
export * from './channel-credentials.js'
export { clearSystemConfigCache } from './config-cache.js'
export { clearModelProfileMapCache } from './model-profile-map-cache.js'
export { clearAgentSettingsCache } from './agent-settings-cache.js'
export * from './context.js'
export * from './conversation-ledger.js'
export * from './cost-budgets.js'
export * from './device-keys.js'
export * from './egress-allowlist.js'
export * from './facade.js'
export * from './kanban.js'
export * from './memory.js'
export * from './misc.js'
export * from './model-profile-map.js'
export * from './observability.js'
export * from './otel-gauges.js'
export * from './otel-logs.js'
export * from './overview.js'
export * from './sessions.js'
export * from './skill-revisions.js'
export * from './system-config.js'
export * from './tasks.js'
export * from './tenant-channel-bindings.js'
export * from './tenant-gate-status.js'
export * from './token-shadow.js'
export * from './vault.js'
export * from './vault-bindings.js'
export * from './vault-secret-acl.js'
export * from './vector.js'
export * from './workspace.js'
export * from './federation.js'
export * from './import.js'
export { PgBootError, closePgBackend, type PgBootStep } from './pg-boot.js'
export { PG_URL_KEY, resolvePgUrl, SqliteEntryRefusedError } from './pg/url.js'

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { dbx } from './facade.js'
import { systemJob } from './background-jobs.js'
import { replaceClaudePlanRows, activatePlanForAgent, type ClaudePlanType } from './claude-plans.js'
import { purgeInertSettings } from './inert-settings-purge.js'
import { migrateCostBudgetsFromFileAsync } from './cost-budgets.js'
import { bootPgBackend } from './pg-boot.js'
import { assertPgOnlyEntry } from './pg/url.js'
import { logger } from '../logger.js'

/**
 * The boot of a real process: the PostgreSQL boot (pool, migrations, preflight, the three caches; any failing step refuses
 * the boot), then the two importers and the purge that still run after it. There is no other backend in this build.
 */
export async function initDatabaseAsync(): Promise<'pg'> {
  // PostgreSQL-only build: no URL = refuse (before any file is looked at for writing). The process bootstrap
  // (src/index.ts) refuses first; this is the same rule for any other caller of the boot.
  assertPgOnlyEntry('initDatabaseAsync()')
  // the real process boot is the only caller that writes the install marker (P-E, opt-in: see PgBootOptions)
  await bootPgBackend({ writeInstallMarker: true })
  // The one-time purge of the read-only settings' stored values, before the importers and any consumer.
  await systemJob('settings-inert-purge', () => purgeInertSettings())()
  // The two importers of the sync chain that still matter on PostgreSQL (6c-2). Both are idempotent: the cost budgets
  // are ON CONFLICT DO NOTHING, the seed leaves a registry that already has rows alone.
  // The function's own system context: the cost budgets are inserted for the default tenant and the plans seed reads
  // agent_active_plans (privileged-only); in an empty context the first is refused and the second skips its seed in silence.
  await systemJob('boot-importers', async () => {
    await migrateCostBudgetsFromFileAsync()
    await seedClaudePlansRegistryMirrorAsync()
  })()
  return 'pg'
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

type ClaudePlanSeedRow = Parameters<typeof replaceClaudePlanRows>[0][number]

/**
 * The registry rows of store/claude-plans.json (undefined when the file is absent or does not hold an array). Throws on
 * a file that does not parse: the seeds log that and skip the registry.
 */
function readClaudePlansSeed(dir: string): ClaudePlanSeedRow[] | undefined {
  const plansPath = join(dir, 'claude-plans.json')
  if (!existsSync(plansPath)) return undefined
  const raw = JSON.parse(readFileSync(plansPath, 'utf-8'))
  if (!Array.isArray(raw)) return undefined
  const plans: ClaudePlanSeedRow[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const o = entry as Record<string, unknown>
    if (!isNonEmptyString(o.id) || !isNonEmptyString(o.label) || !isNonEmptyString(o.configDir)) continue
    if (o.planType !== 'personal' && o.planType !== 'team') continue
    plans.push({
      id: o.id, label: o.label, configDir: o.configDir,
      planType: o.planType as ClaudePlanType,
      channelsAllowed: o.channelsAllowed === true,
      expectedOrgType: isNonEmptyString(o.expectedOrgType) ? o.expectedOrgType : undefined,
      expectedEmail: isNonEmptyString(o.expectedEmail) ? o.expectedEmail : undefined,
    })
  }
  return plans
}

/**
 * The [agentId, planId] pairs of store/claude-plans-state.json's activePlanByAgent (none when the file is absent or holds
 * no map). Throws on a file that does not parse.
 */
function readActivePlansSeed(dir: string): [string, string][] {
  const statePath = join(dir, 'claude-plans-state.json')
  if (!existsSync(statePath)) return []
  const raw = JSON.parse(readFileSync(statePath, 'utf-8'))
  const activePlanByAgent = raw && typeof raw === 'object' ? raw.activePlanByAgent : null
  if (!activePlanByAgent || typeof activePlanByAgent !== 'object') return []
  const out: [string, string][] = []
  for (const [agentId, planId] of Object.entries(activePlanByAgent as Record<string, unknown>)) {
    if (isNonEmptyString(planId)) out.push([agentId, planId])
  }
  return out
}



/**
 * The PostgreSQL counterpart of seedClaudePlansRegistryMirror (phase 3, 6c-2): the same two files, the same guards (a
 * registry or active-plan table that already has rows is left alone), the same per-entry rule for a stale plan id, on the
 * async functions of db/claude-plans.ts. `dir` is the directory of the two JSON side-cars (tests pass a throwaway one;
 * the boot passes the store's).
 */
export async function seedClaudePlansRegistryMirrorAsync(dir: string = STORE_DIR): Promise<void> {
  const existingCount = (await dbx.get<{ c: number }>('SELECT COUNT(*) AS c FROM claude_plans_registry'))!.c
  if (existingCount === 0) {
    try {
      const plans = readClaudePlansSeed(dir)
      if (plans) await replaceClaudePlanRows(plans)
    } catch (err) {
      logger.warn({ err }, 'claude-plans-registry mirror seed: failed to read/parse claude-plans.json, skipping')
    }
  }

  const activeCount = (await dbx.get<{ c: number }>('SELECT COUNT(*) AS c FROM agent_active_plans'))!.c
  if (activeCount === 0) {
    try {
      for (const [agentId, planId] of readActivePlansSeed(dir)) {
        // A plan id that is no longer in the registry fails the foreign key: that entry is skipped alone, as in the sync seed.
        try { await activatePlanForAgent(agentId, planId, 'manual') }
        catch (err) { logger.warn({ err, agentId, planId }, 'claude-plans-registry mirror seed: skipping stale activePlanByAgent entry') }
      }
    } catch (err) {
      logger.warn({ err }, 'claude-plans-registry mirror seed: failed to read/parse claude-plans-state.json, skipping')
    }
  }
}
