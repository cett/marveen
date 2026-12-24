// Re-export surface for the split db.ts modules, plus the wired
// initDatabase() that orchestrates connection bootstrap + vector-domain
// post-migration setup. connection.ts never imports a domain module (kept
// acyclic on purpose -- every domain module imports connection.ts, not the
// other way round); this file is the one place allowed to know about all of
// them, so it is also the one place that sequences cross-domain boot steps.
//
// src/db.ts re-exports everything from here, so the 153 existing importers
// of '../../db.js' (or similar relative paths) keep working unchanged.
export * from './connection.js'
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
export { reloadSystemConfigCache, clearSystemConfigCache } from './config-cache.js'
export { reloadModelProfileMapCache, clearModelProfileMapCache } from './model-profile-map-cache.js'
export { reloadAgentSettingsCache, clearAgentSettingsCache } from './agent-settings-cache.js'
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

import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR, MAIN_AGENT_ID } from '../config.js'
import { initDatabase as connectionInitDatabase, db } from './connection.js'
import { backfillImportShadowRows, initVecSupport, migrateExistingEmbeddingsToBLOB } from './vector.js'
import { replaceClaudePlanRowsSync, activatePlanForAgentSync, replaceClaudePlanRows, activatePlanForAgent, type ClaudePlanType } from './claude-plans.js'
import { dbx } from './facade.js'
import { skipRetireOnPg } from './retire-guard.js'
import { systemJob } from './background-jobs.js'
import { migrateConfigOverridesToSystemConfig, migrateGroup5StateFromFiles, getSystemConfig, setSystemConfigSync } from './system-config.js'
import { purgeInertSettingsSync, purgeInertSettings } from './inert-settings-purge.js'
import { migrateScheduleLastRunFromFile } from './tasks.js'
import { importAgentSettingsFromFile, type AgentSettingKey } from './agent-settings.js'
import { getAgentStateSync, setAgentStateSync, importAgentStateFromFile, type AgentStateKey } from './agent-state.js'
import { migrateCostBudgetsFromFile, migrateCostBudgetsFromFileAsync } from './cost-budgets.js'
import { migrateVaultBindingsFromFile } from './vault-bindings.js'
import { migrateFederationConfigFromFile } from './federation.js'
import { loadSystemConfigCache } from './config-cache.js'
import { loadModelProfileMapCache } from './model-profile-map-cache.js'
import { loadAgentSettingsCache } from './agent-settings-cache.js'
import { resolveAgentOwningTenantIdSync } from './agents.js'
import { bootPgBackend } from './pg-boot.js'
import { assertPgOnlyEntry } from './pg/url.js'
import { logger } from '../logger.js'

/**
 * The boot of a real process: the PostgreSQL path when MARVEEN_PG_URL is configured (pool, migrations, preflight, the
 * three caches; any failing step refuses the boot, there is no SQLite fallback), the unchanged synchronous SQLite chain
 * otherwise. Resolves to the backend that was booted. See db/pg-boot.ts for the steps and what the PG path skips.
 */
export async function initDatabaseAsync(): Promise<'sqlite' | 'pg'> {
  // PostgreSQL-only build: no URL = refuse (before any file is looked at for writing), never a silent SQLite install. The
  // process bootstrap (src/index.ts) refuses first; this is the same rule for any other caller of the boot.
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

export function initDatabase(dbPathOverride?: string): void {
  connectionInitDatabase(dbPathOverride)

  // Convert any remaining JSON-text embeddings to compact Float32 BLOB and null
  // out the TEXT column. Idempotent: rows already having embedding_blob are
  // skipped; on fresh installs or after a full backfill this is a no-op.
  migrateExistingEmbeddingsToBLOB()

  // Load sqlite-vec extension and set up the ANN virtual table + sync triggers.
  // Safe no-op if the extension binary is unavailable; vectorSearch falls back
  // to full-scan BLOB cosine similarity in that case.
  initVecSupport()

  // Create shadow rows in memories for any import_memories entries that lack
  // them. Must run after initVecSupport so that vec0 is loaded and the
  // vec_memories virtual table exists before the backfill inserts into it.
  try {
    backfillImportShadowRows()
  } catch (err) {
    logger.warn({ err }, 'Import shadow backfill failed')
  }

  // One-time seed of the claude_plans_registry / agent_active_plans DB mirror
  // from the two JSON side-cars (#886). UNLIKE migrateTaskRunsFromJson in
  // connection.ts, the source files are NOT renamed/retired afterward: they
  // stay the operational source of truth for the DB-less main-agent boot path
  // (scripts/main-agent-isolated-config.mjs -> resolveMainAgentRotatedConfigDir,
  // which runs before this initDatabase() ever executes). This seed only
  // back-fills the mirror so the dashboard/blackboard badge has data for
  // plans/rotations that existed before this DB migration shipped; every
  // subsequent write goes through the mirror-write helpers below and in
  // src/web/routes/claude-plans.ts.
  seedClaudePlansRegistryMirror()

  // Backfill system_config from store/config-overrides.json, same
  // every-boot-but-effectively-once shape as the seed above (INSERT OR
  // IGNORE makes repeat calls a no-op for keys already migrated).
  //
  // S8B's file-retirement rename (retireConfigOverridesFile()) deliberately
  // does NOT live here even though it must run right after this migrator:
  // this initDatabase() is called from every test file's beforeEach against
  // the SAME real, shared worktree store/ dir (no per-test STORE_DIR
  // isolation in this codebase), so a rename here would race other
  // concurrently-running test files that read/write the same physical path.
  // The migrator above is read-only w.r.t. the filesystem (writes only to
  // its own process-local DB connection), so it doesn't have this problem.
  // See src/index.ts's real boot sequence for the rename call.
  migrateConfigOverridesToSystemConfig()
  migrateGroup5StateFromFiles()
  // One-time removal of the stored values of the read-only settings (before any consumer reads system_config).
  purgeInertSettingsSync()

  // Migration 0057 (#985 group 2/8): one-time import of
  // store/schedule-last-run.json + store/schedule-tick-state.json into the
  // schedules.last_run_at column and the schedule_last_tick_ms system_config
  // row this migration added. Same every-boot-but-effectively-once shape as
  // the config-overrides migrator above (each write is itself idempotent --
  // see migrateScheduleLastRunFromFile's "only if still NULL" guard and the
  // tick-ms guard below), so calling this on every boot is harmless once the
  // JSON side-cars are gone.
  migrateScheduleStateFromFiles()

  // Migration 0058 (#985 group 3/8): one-time import of
  // store/context-guard.json, store/auto-restart.json and the config half of
  // store/context-restart-gate.json into agent_settings. Same every-boot-
  // but-effectively-once shape as the migrators above (INSERT OR IGNORE per
  // row in importAgentSettingsFromFile, so a value already in the DB --
  // hand-edited or imported on a prior boot -- is never clobbered by a stale
  // file re-read).
  migrateAgentSettingsFromFiles()

  // Migration 0060 (#985 group 4/8, part 1): one-time import of the
  // context-restart-gate run-state half of #985 group 4 --
  // store/context-restart-gate-state.json -- into agent_state. Same
  // every-boot-but-effectively-once shape as the migrators above.
  migrateAgentStateFromFiles()

  // #985 group 4/8, part 2 (item 2A): one-time import of
  // store/kanban-audit-state.json into agent_state (same table as part 1,
  // no new migration number needed -- just a new state_key). Same
  // every-boot-but-effectively-once shape, via migrateKanbanAuditStateFromFile's
  // own "only if absent" guard.
  migrateKanbanAuditStateFromFile()

  // Migration 0061 (#985 group 6/8): one-time import of
  // store/costops-config.json's `budgets[]` array into cost_budgets.
  // version/currency/fixed_costs stay in the JSON file. Same every-boot-
  // but-effectively-once shape as the migrators above (INSERT OR IGNORE per
  // row in migrateCostBudgetsFromFile).
  migrateCostBudgetsFromFile()

  // Migration 0062 (#985 group 7/8): one-time import of
  // store/vault-bindings.json into vault_bindings. Unlike group 6, the whole
  // file's content moves here (see retireVaultBindingsFile below for the
  // file's full retirement). Same every-boot-but-effectively-once shape as
  // the migrators above (INSERT OR IGNORE per row in
  // migrateVaultBindingsFromFile).
  migrateVaultBindingsFromFile()

  // #985 group 5/8's deferred part: one-time import of store/federation.json
  // into system_config (see db/federation.ts's header comment for why this
  // is one raw-blob key rather than a normalized table). Same every-boot-
  // but-effectively-once shape as the migrators above, but whole-value (the
  // getSystemConfig() guard in migrateFederationConfigFromFile takes the
  // place of INSERT OR IGNORE here since there's only one row to skip).
  migrateFederationConfigFromFile()

  // Last step, after every migrator that writes system_config: fill the synchronous write-through cache the
  // configuration readers are served from (config-cache.ts). Runs again on every re-initialisation.
  loadSystemConfigCache()

  // model_profile_map has no file migrator (migration 0054 seeds it directly) -- just the equivalent
  // synchronous write-through cache load (model-profile-map-cache.ts), for the same reason.
  loadModelProfileMapCache()

  // agent_settings DOES have a file migrator (migrateAgentSettingsFromFiles() above, at the
  // "Migration 0058" step) -- same every-boot-but-effectively-once shape as the others. The
  // synchronous write-through cache (agent-settings-cache.ts) loads last, after that migrator has
  // run, so a freshly-imported row is already in the cache the first time a reader asks for it.
  loadAgentSettingsCache()
}

// Migration 0057 (#985 group 2/8) file retirement, mirroring
// retireConfigOverridesFile(): rename to .deprecated (matches store-watcher's
// SYSTEM_RE so the rename itself never surfaces as an audited "new file").
// Deliberately NOT called from initDatabase() -- same reason as
// retireConfigOverridesFile(): initDatabase() also runs from every test
// file's beforeEach against the same real, shared worktree store/ dir, and a
// rename there would race other concurrently-running test files. Called once
// from src/index.ts's real process boot, right after migrateScheduleStateFromFiles()
// (via initDatabase()) has guaranteed every value either file held is already
// imported.
export function retireScheduleStateFiles(): void {
  if (skipRetireOnPg('retireScheduleStateFiles')) return
  for (const name of ['schedule-last-run.json', 'schedule-tick-state.json']) {
    const p = join(STORE_DIR, name)
    if (!existsSync(p)) continue
    try {
      renameSync(p, `${p}.deprecated`)
      logger.info({ path: p }, 'schedule state file retired (renamed to .deprecated) -- schedules/system_config DB is now the only read source')
    } catch (err) {
      logger.warn({ err, path: p }, 'schedule state migration: failed to rename file to .deprecated')
    }
  }
}

// Migration 0058 (#985 group 3/8) file retirement, mirroring
// retireScheduleStateFiles() above -- rename to .deprecated, deliberately
// NOT called from initDatabase() for the same shared-worktree-store/-dir
// test-race reason. Called once from src/index.ts's real process boot,
// right after migrateAgentSettingsFromFiles() (via initDatabase()) has
// guaranteed every value all three files held is already imported.
export function retireAgentSettingsFiles(): void {
  if (skipRetireOnPg('retireAgentSettingsFiles')) return
  for (const name of ['context-guard.json', 'auto-restart.json', 'context-restart-gate.json']) {
    const p = join(STORE_DIR, name)
    if (!existsSync(p)) continue
    try {
      renameSync(p, `${p}.deprecated`)
      logger.info({ path: p }, 'agent settings file retired (renamed to .deprecated) -- agent_settings DB is now the only read source')
    } catch (err) {
      logger.warn({ err, path: p }, 'agent settings migration: failed to rename file to .deprecated')
    }
  }
}

function migrateAgentSettingsFromFiles(): void {
  const files: Array<{ file: string; key: AgentSettingKey }> = [
    { file: 'context-guard.json', key: 'context_guard' },
    { file: 'auto-restart.json', key: 'auto_restart' },
    // Config half only -- context-restart-gate-state.json (run-state) is
    // migrated separately by migrateAgentStateFromFiles() below (group 4/8).
    { file: 'context-restart-gate.json', key: 'context_restart_gate' },
  ]
  for (const { file, key } of files) {
    const p = join(STORE_DIR, file)
    if (!existsSync(p)) continue
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        importAgentSettingsFromFile(key, raw as Record<string, unknown>, resolveAgentOwningTenantIdSync)
      }
    } catch (err) {
      logger.warn({ err, file }, 'agent settings migration: failed to parse file, skipping')
    }
  }
}

// Migration 0060 (#985 group 4/8, part 1) file retirement, mirroring
// retireAgentSettingsFiles() above. Deliberately NOT called from
// initDatabase() for the same shared-worktree-store/-dir test-race reason.
// Called once from src/index.ts's real process boot, right after
// migrateAgentStateFromFiles() (via initDatabase()) has guaranteed every
// value the file held is already imported.
export function retireAgentStateFiles(): void {
  if (skipRetireOnPg('retireAgentStateFiles')) return
  const p = join(STORE_DIR, 'context-restart-gate-state.json')
  if (!existsSync(p)) return
  try {
    renameSync(p, `${p}.deprecated`)
    logger.info({ path: p }, 'agent state file retired (renamed to .deprecated) -- agent_state DB is now the only read source')
  } catch (err) {
    logger.warn({ err, path: p }, 'agent state migration: failed to rename file to .deprecated')
  }
}

function migrateAgentStateFromFiles(): void {
  const files: Array<{ file: string; key: AgentStateKey }> = [
    { file: 'context-restart-gate-state.json', key: 'gate_run_state' },
  ]
  for (const { file, key } of files) {
    const p = join(STORE_DIR, file)
    if (!existsSync(p)) continue
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        importAgentStateFromFile(key, raw as Record<string, unknown>)
      }
    } catch (err) {
      logger.warn({ err, file }, 'agent state migration: failed to parse file, skipping')
    }
  }
}

// #985 group 4/8, part 2 (item 2A) file retirement, mirroring
// retireAgentStateFiles() above. Deliberately NOT called from initDatabase()
// for the same shared-worktree-store/-dir test-race reason. Called once from
// src/index.ts's real process boot, right after migrateKanbanAuditStateFromFile()
// (via initDatabase()) has guaranteed the file's value is already imported.
export function retireKanbanAuditStateFile(): void {
  if (skipRetireOnPg('retireKanbanAuditStateFile')) return
  const p = join(STORE_DIR, 'kanban-audit-state.json')
  if (!existsSync(p)) return
  try {
    renameSync(p, `${p}.deprecated`)
    logger.info({ path: p }, 'kanban-audit state file retired (renamed to .deprecated) -- agent_state DB is now the only read source')
  } catch (err) {
    logger.warn({ err, path: p }, 'kanban-audit state migration: failed to rename file to .deprecated')
  }
}

// #985 group 7/8 file retirement, mirroring retireKanbanAuditStateFile()
// above. Deliberately NOT called from initDatabase() for the same shared-
// worktree-store/-dir test-race reason. Called once from src/index.ts's
// real process boot, right after migrateVaultBindingsFromFile() (via
// initDatabase()) has guaranteed every binding the file held is already
// imported. Unlike group 6, this file's ENTIRE content moved to the DB
// (nothing else lived in vault-bindings.json), so it is fully retired here
// rather than left in place with one field routed elsewhere.
export function retireVaultBindingsFile(): void {
  if (skipRetireOnPg('retireVaultBindingsFile')) return
  const p = join(STORE_DIR, 'vault-bindings.json')
  if (!existsSync(p)) return
  try {
    renameSync(p, `${p}.deprecated`)
    logger.info({ path: p }, 'vault bindings file retired (renamed to .deprecated) -- vault_bindings DB is now the only read source')
  } catch (err) {
    logger.warn({ err, path: p }, 'vault bindings migration: failed to rename file to .deprecated')
  }
}

// #985 group 5/8 file retirement, mirroring retireVaultBindingsFile() above.
// Deliberately NOT called from initDatabase() for the same shared-worktree-
// store/-dir test-race reason. Called once from src/index.ts's real process
// boot, right after migrateFederationConfigFromFile() (via initDatabase())
// has guaranteed the file's content is already imported. Entire content
// moved to system_config (nothing else lived in federation.json), so it is
// fully retired here rather than left in place with one field routed
// elsewhere.
export function retireFederationConfigFile(): void {
  if (skipRetireOnPg('retireFederationConfigFile')) return
  const p = join(STORE_DIR, 'federation.json')
  if (!existsSync(p)) return
  try {
    renameSync(p, `${p}.deprecated`)
    logger.info({ path: p }, 'federation config file retired (renamed to .deprecated) -- system_config DB is now the only read source')
  } catch (err) {
    logger.warn({ err, path: p }, 'federation config migration: failed to rename file to .deprecated')
  }
}

// #985 group 4/8, part 2 (item 2A): store/kanban-audit-state.json is a flat
// { last_audit_at } object, not the { [agentId]: state } map shape
// importAgentStateFromFile expects (that shape fits context-restart-gate's
// run-state, tracked per agent; kanban-audit is a single scheduled task run
// by MAIN_AGENT_ID, so it has exactly one owner). Hence a small dedicated
// importer instead of reusing importAgentStateFromFile, with the same
// "only if absent" idempotence (checked via getAgentState, since there is no
// bulk INSERT OR IGNORE helper for a single row).
function migrateKanbanAuditStateFromFile(): void {
  const p = join(STORE_DIR, 'kanban-audit-state.json')
  if (!existsSync(p)) return
  if (getAgentStateSync(MAIN_AGENT_ID, 'kanban_audit_last_audit_at')) return
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as { last_audit_at?: unknown }
    if (typeof raw?.last_audit_at === 'number' && Number.isFinite(raw.last_audit_at)) {
      setAgentStateSync(MAIN_AGENT_ID, 'kanban_audit_last_audit_at', raw.last_audit_at)
    }
  } catch (err) {
    logger.warn({ err, file: 'kanban-audit-state.json' }, 'kanban-audit state migration: failed to parse file, skipping')
  }
}

function migrateScheduleStateFromFiles(): void {
  const lastRunPath = join(STORE_DIR, 'schedule-last-run.json')
  if (existsSync(lastRunPath)) {
    try {
      const raw = JSON.parse(readFileSync(lastRunPath, 'utf-8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        migrateScheduleLastRunFromFile(raw as Record<string, unknown>)
      }
    } catch (err) {
      logger.warn({ err }, 'schedule state migration: failed to parse schedule-last-run.json, skipping')
    }
  }

  // schedule_last_tick_ms is seeded to '0' by migration 0057 itself; only
  // overwrite that placeholder with the file's real value the first time
  // (source stays 'db' either way -- the runner writes through setSystemConfig
  // on every subsequent tick, same as before the migration, just DB instead
  // of file).
  const tickStatePath = join(STORE_DIR, 'schedule-tick-state.json')
  if (existsSync(tickStatePath)) {
    const current = getSystemConfig('schedule_last_tick_ms')
    if (!current || current.value === '0') {
      try {
        const raw = JSON.parse(readFileSync(tickStatePath, 'utf-8')) as { lastTickMs?: unknown }
        if (typeof raw?.lastTickMs === 'number' && Number.isFinite(raw.lastTickMs)) {
          setSystemConfigSync('schedule_last_tick_ms', String(raw.lastTickMs))
        }
      } catch (err) {
        logger.warn({ err }, 'schedule state migration: failed to parse schedule-tick-state.json, skipping')
      }
    }
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

type ClaudePlanSeedRow = Parameters<typeof replaceClaudePlanRowsSync>[0][number]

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

function seedClaudePlansRegistryMirror(): void {
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM claude_plans_registry').get() as { c: number }).c
  if (existingCount === 0) {
    try {
      const plans = readClaudePlansSeed(STORE_DIR)
      if (plans) replaceClaudePlanRowsSync(plans)
    } catch (err) {
      logger.warn({ err }, 'claude-plans-registry mirror seed: failed to read/parse claude-plans.json, skipping')
    }
  }

  const activeCount = (db.prepare('SELECT COUNT(*) as c FROM agent_active_plans').get() as { c: number }).c
  if (activeCount === 0) {
    try {
      for (const [agentId, planId] of readActivePlansSeed(STORE_DIR)) {
        // This connection enforces `PRAGMA foreign_keys` (see
        // db/claude-plans.ts header) -- a plan id in the state file that
        // no longer exists in the just-seeded registry (removed from
        // claude-plans.json since the state file was last written) throws
        // here. Per-entry try/catch so one stale reference cannot abort
        // the whole seed (and therefore initDatabase()) on upgrade.
        try { activatePlanForAgentSync(agentId, planId, 'manual') }
        catch (err) { logger.warn({ err, agentId, planId }, 'claude-plans-registry mirror seed: skipping stale activePlanByAgent entry') }
      }
    } catch (err) {
      logger.warn({ err }, 'claude-plans-registry mirror seed: failed to read/parse claude-plans-state.json, skipping')
    }
  }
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
