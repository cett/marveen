// One-time purge of the stored values of the read-only settings.
//
// The keys below are read from the .env file (or from a process constant) and never from system_config, or the
// build no longer reads them at all. An earlier build saved values for them, and those rows are still in the table.
// They are removed once per database, at boot, before any consumer starts. Every removed row is journalled in
// config_change_log with its old value; for a secret key the journal and the log carry only the fixed mask, never the
// value, its length or any part of it. The marker row makes the purge run once: a value saved after it stays.
//
// A failure is not caught here: the boot stops, so no consumer reads a value the purge was meant to remove.

import { db } from './connection.js'
import { dbx } from './facade.js'
import { skipOnPg } from './sqlite-only-guard.js'
import { refreshSystemConfigCacheIfLive, loadSystemConfigCacheAsync } from './config-cache.js'
import { logger } from '../logger.js'

export const INERT_PURGE_MARKER_KEY = 'settings_inert_purge_v1'

export const INERT_PURGE_KEYS: readonly string[] = [
  'TELEGRAM_BOT_TOKEN', 'ALLOWED_CHAT_ID', 'CHANNEL_PROVIDER', 'MAIN_AGENT_ID', 'WEB_PORT', 'OWNER_NAME', 'BOT_NAME',
  'KANBAN_LABEL_COLORS', 'ALERT_THRESHOLD_MS', 'BACKUP_KEEP',
  'DEFAULT_REVERT_AFTER_MINUTES', 'HEARTBEAT_START_HOUR', 'HEARTBEAT_END_HOUR', 'HEARTBEAT_INTERVAL_MS', 'HEARTBEAT_CALENDAR_ID',
]

// The secret keys of the registry (secret:true) among the purged ones.
const SECRET_PURGE_KEYS: ReadonlySet<string> = new Set(['TELEGRAM_BOT_TOKEN', 'ALLOWED_CHAT_ID'])
// The same fixed mask the settings route writes for a secret; a secret's value never reaches the journal or the log.
export const PURGE_SECRET_MASK = '***'
const PURGE_ACTOR = 'system:inert-settings-purge'

const MARKER_UPSERT = `INSERT INTO system_config (key, value, updated_at, source) VALUES (?, ?, ?, 'system')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, source = excluded.source`

function journalValue(key: string, value: string): string {
  return SECRET_PURGE_KEYS.has(key) ? PURGE_SECRET_MASK : value
}

function reportPurge(removed: readonly string[]): void {
  // Key names only: the warning tells the operator which settings to save again, never their values.
  if (removed.length > 0) logger.warn({ keys: [...removed] }, 'Stored values of read-only settings removed; they are read from the .env file only')
}

/** SQLite boot (the synchronous chain of initDatabase()). Resolves to the keys whose rows were removed this run. */
// @boot-sync-twin
export function purgeInertSettingsSync(): string[] {
  if (skipOnPg('purgeInertSettingsSync')) return []
  const removed = db.transaction((): string[] => {
    if (db.prepare('SELECT value FROM system_config WHERE key = ?').get(INERT_PURGE_MARKER_KEY) !== undefined) return []
    const now = Math.floor(Date.now() / 1000)
    const done: string[] = []
    for (const key of INERT_PURGE_KEYS) {
      const row = db.prepare('SELECT value FROM system_config WHERE key = ?').get(key) as { value: string } | undefined
      if (row === undefined) continue
      db.prepare(
        'INSERT INTO config_change_log (key, old_value, new_value, actor, created_at, trace_id, span_id) VALUES (?, ?, NULL, ?, ?, NULL, NULL)',
      ).run(key, journalValue(key, row.value), PURGE_ACTOR, now)
      db.prepare('DELETE FROM system_config WHERE key = ?').run(key)
      done.push(key)
    }
    db.prepare(MARKER_UPSERT).run(INERT_PURGE_MARKER_KEY, new Date().toISOString(), now)
    return done
  })()
  refreshSystemConfigCacheIfLive()
  reportPurge(removed)
  return removed
}

/** PostgreSQL boot (initDatabaseAsync). Runs in one transaction with the marker, on the handle it is given. */
export async function purgeInertSettings(): Promise<string[]> {
  const removed = await dbx.tx(async (tx) => {
    if ((await tx.get('SELECT value FROM system_config WHERE key = ?', INERT_PURGE_MARKER_KEY)) !== undefined) return [] as string[]
    const now = Math.floor(Date.now() / 1000)
    const done: string[] = []
    for (const key of INERT_PURGE_KEYS) {
      const row = await tx.get<{ value: string }>('SELECT value FROM system_config WHERE key = ?', key)
      if (row === undefined) continue
      await tx.run(
        'INSERT INTO config_change_log (key, old_value, new_value, actor, created_at, trace_id, span_id) VALUES (?, ?, NULL, ?, ?, NULL, NULL)',
        key, journalValue(key, row.value), PURGE_ACTOR, now,
      )
      await tx.run('DELETE FROM system_config WHERE key = ?', key)
      done.push(key)
    }
    await tx.run(MARKER_UPSERT, INERT_PURGE_MARKER_KEY, new Date().toISOString(), now)
    return done
  }, { mode: 'immediate' })
  await loadSystemConfigCacheAsync()
  reportPurge(removed)
  return removed
}
