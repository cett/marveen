// One-time purge of the stored values of the read-only settings.
//
// The keys below are read from the .env file (or from a process constant) and never from system_config, or the
// build no longer reads them at all. An earlier build saved values for them, and those rows are still in the table.
// They are removed once per database, at boot, before any consumer starts. Every removed row is journalled in
// config_change_log with its old value; for a secret key the journal and the log carry only the fixed mask, never the
// value, its length or any part of it. The marker row makes the purge run once: a value saved after it stays.
// The main agent gets one notice with the key names only, written in the same transaction as the purge.
//
// A failure is not caught here: the boot stops, so no consumer reads a value the purge was meant to remove.

import { INERT_PURGE_MARKER_KEY } from './inert-purge-marker.js'
import { db } from './connection.js'
import { dbx } from './facade.js'
import { advisoryLockKeyed } from './dialect.js'
import { skipOnPg } from './sqlite-only-guard.js'
import { refreshSystemConfigCacheIfLive, loadSystemConfigCacheAsync } from './config-cache.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'

export { INERT_PURGE_MARKER_KEY }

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
const NOTICE_FROM = 'system'

const MARKER_UPSERT = `INSERT INTO system_config (key, value, updated_at, source) VALUES (?, ?, ?, 'system')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, source = excluded.source`

const NOTICE_INSERT = `INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, tenant_id)
  VALUES (?, ?, ?, 'pending', ?, 'default')`

function journalValue(key: string, value: string): string {
  return SECRET_PURGE_KEYS.has(key) ? PURGE_SECRET_MASK : value
}

// Each group says what the removed row really was. The wired keys had no reader before this release, so their saved value
// never took effect; the read-only keys are read from .env only, WEB_PORT from the process environment first and then
// .env; DEFAULT_REVERT_AFTER_MINUTES is read from the process environment; the heartbeat keys have no dashboard reader
// (the morning briefing reads HEARTBEAT_CALENDAR_ID from .env).
const PURGE_GROUPS: readonly { keys: readonly string[]; text: string }[] = [
  {
    keys: ['KANBAN_LABEL_COLORS', 'ALERT_THRESHOLD_MS', 'BACKUP_KEEP'],
    text: 'ezek a dashboardon mentett értékkel eddig nem hatottak; ha kell, a dashboardon add meg újra',
  },
  {
    keys: ['TELEGRAM_BOT_TOKEN', 'ALLOWED_CHAT_ID', 'CHANNEL_PROVIDER', 'MAIN_AGENT_ID', 'OWNER_NAME', 'BOT_NAME'],
    text: 'ezeket csak a .env fájlból olvassa a rendszer; a felületen mentett érték nem hatott, ha kell, a .env-ben add meg',
  },
  {
    keys: ['WEB_PORT'],
    text: 'ezt a folyamat környezetéből olvassa, ha ott nincs, a .env fájlból; a felületen mentett érték nem hatott, ha kell, a környezetben vagy a .env-ben add meg',
  },
  {
    keys: ['DEFAULT_REVERT_AFTER_MINUTES'],
    text: 'a folyamat környezetéből olvasódik; a dashboard-sora megszűnt',
  },
  {
    keys: ['HEARTBEAT_START_HOUR', 'HEARTBEAT_END_HOUR', 'HEARTBEAT_INTERVAL_MS', 'HEARTBEAT_CALENDAR_ID'],
    text: 'a dashboardról semmi nem olvassa; a reggeli összefoglaló szkript a HEARTBEAT_CALENDAR_ID-t a .env-ből olvassa',
  },
]

// Key names only: the notice tells the main agent which settings were removed and where each one is read from, never values.
function noticeText(removed: readonly string[]): string {
  const parts = PURGE_GROUPS
    .map((g) => ({ g, keys: removed.filter((k) => g.keys.includes(k)) }))
    .filter((x) => x.keys.length > 0)
    .map((x) => `${x.keys.join(', ')}: ${x.g.text}`)
  return `Törölve a korábban mentett, de hatástalan beállítások tárolt értéke (csak kulcsnevek). ${parts.join('. ')}.`
}

function reportPurge(removed: readonly string[]): void {
  // Key names only: the warning names the removed settings, never their values.
  if (removed.length > 0) logger.warn({ keys: [...removed] }, 'Stored rows of settings without effect were removed (key names only)')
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
    if (done.length > 0) db.prepare(NOTICE_INSERT).run(NOTICE_FROM, MAIN_AGENT_ID, noticeText(done), now)
    return done
  })()
  // The journal and the notice are written and the log line is out before the cache is re-read: a failing
  // re-read must not swallow the one-time warning.
  reportPurge(removed)
  refreshSystemConfigCacheIfLive()
  return removed
}

/** PostgreSQL boot (initDatabaseAsync). One transaction with the marker; a second boot waits on the lock, then finds the marker. */
export async function purgeInertSettings(): Promise<string[]> {
  const removed = await dbx.tx(async (tx) => {
    const lock = advisoryLockKeyed('sysconfig:', INERT_PURGE_MARKER_KEY)
    if (lock) await tx.run(lock.sql, ...lock.params)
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
    if (done.length > 0) await tx.run(NOTICE_INSERT, NOTICE_FROM, MAIN_AGENT_ID, noticeText(done), now)
    return done
  }, { mode: 'immediate' })
  reportPurge(removed)
  await loadSystemConfigCacheAsync()
  return removed
}
