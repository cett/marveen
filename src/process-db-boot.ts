// The database part of the dashboard process boot, extracted from main() so it can run without the process: no listen,
// no timers, no runners, no signal handlers. main() calls it after the port takeover. The PostgreSQL boot first (it refuses
// the boot on any failing step), then the agent tenant resolver and the RBAC mode.
import { initDatabaseAsync, resolveAgentTenant } from './db.js'
import { setAgentTenantResolver } from './db/background-jobs.js'
import { loadRbacMode } from './web/rbac-mode.js'
import { logger } from './logger.js'

export async function bootProcessDatabase(): Promise<'pg'> {
  const dbBackend = await initDatabaseAsync()
  logger.info({ backend: dbBackend }, 'Adatbazis inicializalva')
  // The agent jobs (auto-restart, context guard, restart gate, background tasks) run as the agent in its tenant.
  setAgentTenantResolver((agentId) => resolveAgentTenant(agentId))

  // RBAC_MODE: seed the system_config row from the env once (idempotent) and read the live mode. The refresh timer is
  // started by main(), not here.
  await loadRbacMode()

  return dbBackend
}
