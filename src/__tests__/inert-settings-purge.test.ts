// The one-time purge of the stored values of the read-only settings (SQLite boot path), against a real in-memory
// database. The purge runs inside initDatabase() too; a fresh database therefore already carries the marker, and
// each test clears it first to simulate a database an earlier build wrote values into.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let dbMod: typeof import('../db.js')
let connMod: typeof import('../db/connection.js')
let purgeMod: typeof import('../db/inert-settings-purge.js')
let storeDir: string

beforeEach(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'inert-purge-test-'))
  process.env['MARVEEN_STORE_DIR'] = storeDir
  vi.resetModules()
  ;[dbMod, connMod, purgeMod] = await Promise.all([
    import('../db.js'),
    import('../db/connection.js'),
    import('../db/inert-settings-purge.js'),
  ])
  dbMod.initDatabase(':memory:')
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(storeDir, { recursive: true, force: true })
})

function raw(sql: string, ...params: unknown[]): unknown[] {
  return connMod.db.prepare(sql).all(...params) as unknown[]
}

function storeRow(key: string, value: string): void {
  connMod.db.prepare("INSERT INTO system_config (key, value, updated_at, source) VALUES (?, ?, 1, 'db') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value)
}

function rowValue(key: string): string | undefined {
  return (connMod.db.prepare('SELECT value FROM system_config WHERE key = ?').get(key) as { value: string } | undefined)?.value
}

function clearMarker(): void {
  connMod.db.prepare('DELETE FROM system_config WHERE key = ?').run(purgeMod.INERT_PURGE_MARKER_KEY)
}

describe('inert settings purge: SQLite boot path', () => {
  it('removes the stored rows of the listed keys, keeps the other keys, and journals each removed value', () => {
    clearMarker()
    storeRow('WEB_PORT', '9000')
    storeRow('TELEGRAM_BOT_TOKEN', 'real-token-xyz-7731')
    storeRow('ALLOWED_CHAT_ID', '448812345')
    storeRow('KANBAN_WIP_PLANNED', '5')

    const removed = purgeMod.purgeInertSettingsSync()

    expect(removed).toEqual(expect.arrayContaining(['WEB_PORT', 'TELEGRAM_BOT_TOKEN', 'ALLOWED_CHAT_ID']))
    expect(rowValue('WEB_PORT')).toBeUndefined()
    expect(rowValue('TELEGRAM_BOT_TOKEN')).toBeUndefined()
    expect(rowValue('KANBAN_WIP_PLANNED')).toBe('5')

    const journal = raw('SELECT key, old_value, new_value, actor FROM config_change_log ORDER BY key') as
      { key: string; old_value: string | null; new_value: string | null; actor: string }[]
    const web = journal.find((r) => r.key === 'WEB_PORT')
    expect(web).toMatchObject({ old_value: '9000', new_value: null, actor: 'system:inert-settings-purge' })
  })

  it('never journals or logs the value of a secret key: only the fixed mask', () => {
    clearMarker()
    storeRow('TELEGRAM_BOT_TOKEN', 'real-token-xyz-7731')
    storeRow('ALLOWED_CHAT_ID', '448812345')

    purgeMod.purgeInertSettingsSync()

    const everything = JSON.stringify(raw('SELECT * FROM config_change_log'))
    expect(everything).not.toContain('real-token-xyz-7731')
    expect(everything).not.toContain('448812345')
    const token = raw("SELECT old_value FROM config_change_log WHERE key = 'TELEGRAM_BOT_TOKEN'") as { old_value: string }[]
    expect(token[0]?.old_value).toBe(purgeMod.PURGE_SECRET_MASK)
  })

  it('runs once per database: a value saved after the purge is kept by the next boot', () => {
    clearMarker()
    storeRow('WEB_PORT', '9000')
    purgeMod.purgeInertSettingsSync()

    storeRow('WEB_PORT', '9100')
    expect(purgeMod.purgeInertSettingsSync()).toEqual([])
    expect(rowValue('WEB_PORT')).toBe('9100')
  })

  it('a fresh database gets the marker at boot and no journal rows', () => {
    expect(rowValue(purgeMod.INERT_PURGE_MARKER_KEY)).toBeDefined()
    expect(raw('SELECT COUNT(*) AS n FROM config_change_log')).toEqual([{ n: 0 }])
  })

  it('a failing delete rolls the whole purge back: the rows stay, no journal row, no marker, and the error reaches the caller', () => {
    clearMarker()
    storeRow('WEB_PORT', '9000')
    storeRow('TELEGRAM_BOT_TOKEN', 'real-token-xyz-7731')
    const realPrepare = connMod.db.prepare.bind(connMod.db)
    vi.spyOn(connMod.db, 'prepare').mockImplementation(((sql: string) => {
      // Fail on the first delete, after that key's journal row was written inside the transaction.
      if (sql === 'DELETE FROM system_config WHERE key = ?') throw new Error('disk I/O error')
      return realPrepare(sql)
    }) as never)

    expect(() => purgeMod.purgeInertSettingsSync()).toThrow('disk I/O error')
    vi.restoreAllMocks()

    expect(rowValue('WEB_PORT')).toBe('9000')
    expect(rowValue('TELEGRAM_BOT_TOKEN')).toBe('real-token-xyz-7731')
    expect(rowValue(purgeMod.INERT_PURGE_MARKER_KEY)).toBeUndefined()
    expect(raw('SELECT COUNT(*) AS n FROM config_change_log')).toEqual([{ n: 0 }])
    expect(raw("SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = 'system'")).toEqual([{ n: 0 }])
  })

  it('a leftover config-overrides.json does not re-create a purged key, and a normal key still migrates', async () => {
    const sysMod = await import('../db/system-config.js')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(storeDir, 'config-overrides.json'), JSON.stringify({ WEB_PORT: '9000', KANBAN_WIP_PLANNED: '7' }))
    expect(sysMod.migrateConfigOverridesToSystemConfig()).toBe(1)
    expect(rowValue('WEB_PORT')).toBeUndefined()
    expect(rowValue('KANBAN_WIP_PLANNED')).toBe('7')
  })

  it('the main agent gets one notice with the key names only, never a value', async () => {
    const configMod = await import('../config.js')
    clearMarker()
    storeRow('WEB_PORT', '9000')
    storeRow('TELEGRAM_BOT_TOKEN', 'real-token-xyz-7731')
    purgeMod.purgeInertSettingsSync()

    const notices = raw("SELECT from_agent, to_agent, content FROM agent_messages WHERE from_agent = 'system'") as
      { from_agent: string; to_agent: string; content: string }[]
    expect(notices).toHaveLength(1)
    expect(notices[0]?.to_agent).toBe(configMod.MAIN_AGENT_ID)
    expect(notices[0]?.content).toContain('WEB_PORT')
    expect(notices[0]?.content).toContain('TELEGRAM_BOT_TOKEN')
    expect(notices[0]?.content).not.toContain('9000')
    expect(notices[0]?.content).not.toContain('real-token-xyz-7731')
  })

  it('no notice when nothing was stored: a boot that finds no rows writes none', () => {
    clearMarker()
    connMod.db.prepare("DELETE FROM system_config WHERE key IN ('WEB_PORT', 'TELEGRAM_BOT_TOKEN')").run()
    purgeMod.purgeInertSettingsSync()
    expect(raw("SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = 'system'")).toEqual([{ n: 0 }])
  })

  it('the key list is exactly the fifteen keys of the decision', () => {
    expect([...purgeMod.INERT_PURGE_KEYS].sort()).toEqual([
      'ALERT_THRESHOLD_MS', 'ALLOWED_CHAT_ID', 'BACKUP_KEEP', 'BOT_NAME', 'CHANNEL_PROVIDER', 'DEFAULT_REVERT_AFTER_MINUTES',
      'HEARTBEAT_CALENDAR_ID', 'HEARTBEAT_END_HOUR', 'HEARTBEAT_INTERVAL_MS', 'HEARTBEAT_START_HOUR', 'KANBAN_LABEL_COLORS',
      'MAIN_AGENT_ID', 'OWNER_NAME', 'TELEGRAM_BOT_TOKEN', 'WEB_PORT',
    ])
  })
})
