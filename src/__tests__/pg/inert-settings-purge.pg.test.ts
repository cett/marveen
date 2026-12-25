// The one-time purge of the stored values of the read-only settings on PostgreSQL (db/inert-settings-purge.ts,
// purgeInertSettings). It runs the way the boot runs it: inside the `settings-inert-purge` system job, on the app role,
// so row-level security is in force. Runs only on the disposable test cluster (scripts/pg-test-cluster.sh).
// Neutral fixtures only (secret-a, chat-a, port 9000).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { systemJob } from '../../db/background-jobs.js'
import { dbx } from '../../db/facade.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb
let purge: typeof import('../../db/inert-settings-purge.js')
let cache: typeof import('../../db/config-cache.js')
let mainAgentId: string
let logger: typeof import('../../logger.js').logger

const runPurge = () => systemJob('settings-inert-purge', () => purge.purgeInertSettings())()

const storeRow = (key: string, value: string) =>
  db.pool.query(
    "INSERT INTO system_config (key, value, updated_at, source) VALUES ($1, $2, 1, 'db') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [key, value],
  )
const rowValue = async (key: string): Promise<string | undefined> =>
  (await db.pool.query<{ value: string }>('SELECT value FROM system_config WHERE key = $1', [key])).rows[0]?.value
const clearMarker = () => db.pool.query('DELETE FROM system_config WHERE key = $1', [purge.INERT_PURGE_MARKER_KEY])
const journal = async () =>
  (await db.pool.query<{ key: string; old_value: string | null; new_value: string | null; actor: string }>(
    'SELECT key, old_value, new_value, actor FROM config_change_log ORDER BY key, old_value',
  )).rows
const notices = async () =>
  (await db.pool.query<{ to_agent: string; content: string }>(
    "SELECT to_agent, content FROM agent_messages WHERE from_agent = 'system' ORDER BY id",
  )).rows
const addTrigger = async (name: string, when: string, message: string) => {
  await db.pool.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION '${message}'; END $$ LANGUAGE plpgsql`)
  await db.pool.query(`CREATE TRIGGER ${name} BEFORE ${when} ON system_config FOR EACH ROW EXECUTE FUNCTION ${name}()`)
}
const dropTrigger = async (name: string) => {
  await db.pool.query(`DROP TRIGGER IF EXISTS ${name} ON system_config`)
  await db.pool.query(`DROP FUNCTION IF EXISTS ${name}()`)
}

beforeAll(async () => {
  db = await createPgTestDb()
  await bootPgBackend({ url: db.appUrl })
  purge = await import('../../db/inert-settings-purge.js')
  cache = await import('../../db/config-cache.js')
  mainAgentId = (await import('../../config.js')).MAIN_AGENT_ID
  logger = (await import('../../logger.js')).logger
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

describe('inert settings purge on PostgreSQL', () => {
  it('a fresh database gets only the marker: no journal row, no notice', async () => {
    expect(await runPurge()).toEqual([])
    expect(await rowValue(purge.INERT_PURGE_MARKER_KEY)).toBeDefined()
    expect(await journal()).toEqual([])
    expect(await notices()).toEqual([])
  })

  it('removes the stored rows of the listed keys, keeps the others, journals each value (masked for secrets), and the cache does not serve them', async () => {
    await clearMarker()
    await storeRow('WEB_PORT', '9000')
    await storeRow('TELEGRAM_BOT_TOKEN', 'secret-a-token-7731')
    await storeRow('ALLOWED_CHAT_ID', 'chat-a')
    await storeRow('BACKUP_KEEP', '10')
    await storeRow('KANBAN_WIP_PLANNED', '5')

    const removed = await runPurge()

    expect([...removed].sort()).toEqual(['ALLOWED_CHAT_ID', 'BACKUP_KEEP', 'TELEGRAM_BOT_TOKEN', 'WEB_PORT'])
    expect(await rowValue('WEB_PORT')).toBeUndefined()
    expect(await rowValue('TELEGRAM_BOT_TOKEN')).toBeUndefined()
    expect(await rowValue('ALLOWED_CHAT_ID')).toBeUndefined()
    expect(await rowValue('BACKUP_KEEP')).toBeUndefined()
    expect(await rowValue('KANBAN_WIP_PLANNED')).toBe('5')
    expect(await rowValue(purge.INERT_PURGE_MARKER_KEY)).toBeDefined()

    const j = await journal()
    expect(j).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'WEB_PORT', old_value: '9000', new_value: null, actor: 'system:inert-settings-purge' }),
      expect.objectContaining({ key: 'TELEGRAM_BOT_TOKEN', old_value: purge.PURGE_SECRET_MASK, new_value: null }),
      expect.objectContaining({ key: 'ALLOWED_CHAT_ID', old_value: purge.PURGE_SECRET_MASK, new_value: null }),
    ]))
    expect(JSON.stringify(j)).not.toContain('secret-a-token-7731')
    expect(JSON.stringify(j)).not.toContain('chat-a')

    expect(cache.cachedSystemConfig('WEB_PORT')).toBeUndefined()
    expect(cache.cachedSystemConfig('TELEGRAM_BOT_TOKEN')).toBeUndefined()
    expect(cache.cachedSystemConfig('KANBAN_WIP_PLANNED')?.value).toBe('5')

    const n = await notices()
    expect(n).toHaveLength(1)
    expect(n[0]?.to_agent).toBe(mainAgentId)
    expect(n[0]?.content).toContain('WEB_PORT')
    expect(n[0]?.content).toContain('TELEGRAM_BOT_TOKEN')
    expect(n[0]?.content).not.toContain('9000')
    expect(n[0]?.content).not.toContain('secret-a-token-7731')
  })

  it('a second boot keeps a value saved after the purge: no removal, no new journal row, no new notice', async () => {
    const journalBefore = (await journal()).length
    const noticesBefore = (await notices()).length
    await storeRow('WEB_PORT', '9100')

    expect(await runPurge()).toEqual([])

    expect(await rowValue('WEB_PORT')).toBe('9100')
    expect((await journal()).length).toBe(journalBefore)
    expect((await notices()).length).toBe(noticesBefore)
  })

  it('a failing delete rolls the whole purge back: rows stay, no journal row, no marker, no notice; a retry then succeeds', async () => {
    await clearMarker()
    await storeRow('TELEGRAM_BOT_TOKEN', 'secret-a-token-7731')
    await storeRow('WEB_PORT', '9000')
    const journalBefore = (await journal()).length
    const noticesBefore = (await notices()).length
    // WEB_PORT comes after TELEGRAM_BOT_TOKEN in the key list: its journal row and the token's delete are already inside the transaction
    await addTrigger('purge_fail_delete', 'DELETE', 'injected delete failure')
    try {
      await expect(runPurge()).rejects.toThrow('injected delete failure')
    } finally {
      await dropTrigger('purge_fail_delete')
    }

    expect(await rowValue('TELEGRAM_BOT_TOKEN')).toBe('secret-a-token-7731')
    expect(await rowValue('WEB_PORT')).toBe('9000')
    expect(await rowValue(purge.INERT_PURGE_MARKER_KEY)).toBeUndefined()
    expect((await journal()).length).toBe(journalBefore)
    expect((await notices()).length).toBe(noticesBefore)

    const removed = await runPurge()
    expect(removed).toEqual(expect.arrayContaining(['TELEGRAM_BOT_TOKEN', 'WEB_PORT']))
    expect(await rowValue('WEB_PORT')).toBeUndefined()
    expect(await rowValue(purge.INERT_PURGE_MARKER_KEY)).toBeDefined()
  })

  it('a failing marker insert rolls the whole purge back too: rows stay, no journal row, no notice', async () => {
    await clearMarker()
    await storeRow('WEB_PORT', '9000')
    const journalBefore = (await journal()).length
    const noticesBefore = (await notices()).length
    // only the marker row's insert fails: the deletes before it have already run inside the transaction
    await db.pool.query(
      `CREATE OR REPLACE FUNCTION purge_fail_marker() RETURNS trigger AS $$ BEGIN IF NEW.key = '${purge.INERT_PURGE_MARKER_KEY}' THEN RAISE EXCEPTION 'injected marker failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`,
    )
    await db.pool.query('CREATE TRIGGER purge_fail_marker BEFORE INSERT ON system_config FOR EACH ROW EXECUTE FUNCTION purge_fail_marker()')
    try {
      await expect(runPurge()).rejects.toThrow('injected marker failure')
    } finally {
      await dropTrigger('purge_fail_marker')
    }

    expect(await rowValue('WEB_PORT')).toBe('9000')
    expect(await rowValue(purge.INERT_PURGE_MARKER_KEY)).toBeUndefined()
    expect((await journal()).length).toBe(journalBefore)
    expect((await notices()).length).toBe(noticesBefore)
    expect(await runPurge()).toContain('WEB_PORT')
  })

  it('without the system job the purge refuses and writes nothing', async () => {
    await clearMarker()
    await storeRow('WEB_PORT', '9000')

    await expect(purge.purgeInertSettings()).rejects.toThrow()

    expect(await rowValue('WEB_PORT')).toBe('9000')
    expect(await rowValue(purge.INERT_PURGE_MARKER_KEY)).toBeUndefined()
    await runPurge()
  })

  it('two overlapping runs remove each row once: one run gets the rows, the other finds the marker', async () => {
    await clearMarker()
    await storeRow('WEB_PORT', '9000')
    await storeRow('BACKUP_KEEP', '10')
    await storeRow('ALERT_THRESHOLD_MS', '120000')
    const journalBefore = (await journal()).length
    const noticesBefore = (await notices()).length
    // A warm pool: on a cold one the second run starts after the first has finished and finds the marker, so the cell is
    // green without the advisory lock. The sleeps open the backend's connections before the two runs overlap.
    await Promise.all(Array.from({ length: 4 }, () => dbx.get('SELECT pg_sleep(0.02)')))

    const [a, b] = await Promise.all([runPurge(), runPurge()])

    expect([...a, ...b].sort()).toEqual(['ALERT_THRESHOLD_MS', 'BACKUP_KEEP', 'WEB_PORT'])
    expect((await journal()).length - journalBefore).toBe(3)
    expect((await notices()).length - noticesBefore).toBe(1)
  })

  it('two secrets of different length give the same journal row and the same log line', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const tokenRows = async () => (await journal()).filter((r) => r.key === 'TELEGRAM_BOT_TOKEN')
    try {
      const before = (await tokenRows()).length
      await clearMarker()
      await storeRow('TELEGRAM_BOT_TOKEN', 'secret-a-short')
      await runPurge()
      const firstWarn = JSON.stringify(warn.mock.calls)
      warn.mockClear()

      await clearMarker()
      await storeRow('TELEGRAM_BOT_TOKEN', 'secret-a-a-much-longer-value-0123456789-abcdef')
      await runPurge()
      const secondWarn = JSON.stringify(warn.mock.calls)

      // the rows this test wrote: one per run, both journalled with the mask
      const mine = (await tokenRows()).slice(before)
      expect(mine).toHaveLength(2)
      expect(mine.map((r) => r.old_value)).toEqual([purge.PURGE_SECRET_MASK, purge.PURGE_SECRET_MASK])
      expect(mine[1]).toEqual(mine[0])
      expect(JSON.stringify(mine)).not.toContain('secret-a')
      expect(firstWarn).not.toContain('secret-a')
      expect(secondWarn).not.toContain('secret-a')
    } finally {
      warn.mockRestore()
    }
  })

  // moved from the SQLite run: on PostgreSQL the leftover config-overrides.json is not migrated (the step is skipped by design),
  // so the file value (7) of a normal key does not overwrite the stored one (5). The file lives in the test store dir (MARVEEN_STORE_DIR).
  it('a leftover config-overrides.json is not migrated on PostgreSQL: the step is skipped, no row is written', async () => {
    const { writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { STORE_DIR } = await import('../../config.js')
    const sysMod = await import('../../db/system-config.js')
    const file = join(STORE_DIR, 'config-overrides.json')
    writeFileSync(file, JSON.stringify({ WEB_PORT: '9000', KANBAN_WIP_PLANNED: '7' }))
    try {
      expect(sysMod.migrateConfigOverridesToSystemConfig()).toBe(0)
      expect(await rowValue('WEB_PORT')).toBeUndefined()
      expect(await rowValue('KANBAN_WIP_PLANNED')).toBe('5')
    } finally {
      rmSync(file, { force: true })
    }
  })

  // moved from the SQLite run. These two leave rows and notices behind, so they stay the last cells of the file.
  // The main agent gets one notice for this purge, with the key names and never a value; counted from before the purge,
  // because the database is shared by the cells of this file.
  it('the main agent gets one notice with the key names only, never a value', async () => {
    await clearMarker()
    await storeRow('WEB_PORT', '9000')
    await storeRow('TELEGRAM_BOT_TOKEN', 'real-token-xyz-7731')
    const before = (await notices()).length
    await runPurge()
    const added = (await notices()).slice(before)
    expect(added).toHaveLength(1)
    expect(added[0]?.to_agent).toBe(mainAgentId)
    expect(added[0]?.content).toContain('WEB_PORT')
    expect(added[0]?.content).toContain('TELEGRAM_BOT_TOKEN')
    expect(added[0]?.content).not.toContain('9000')
    expect(added[0]?.content).not.toContain('real-token-xyz-7731')
  })

  // moved from the SQLite run: a boot that finds no stored rows of the listed keys writes no notice.
  it('no notice when nothing was stored: a boot that finds no rows writes none', async () => {
    await clearMarker()
    await db.pool.query('DELETE FROM system_config WHERE key = ANY($1)', [['WEB_PORT', 'TELEGRAM_BOT_TOKEN']])
    const before = (await notices()).length
    await runPurge()
    expect((await notices()).slice(before)).toEqual([])
  })

  // moved from the SQLite run: the key list is pure, the same fifteen keys on both backends
  it('the key list is exactly the fifteen keys of the decision', () => {
    expect([...purge.INERT_PURGE_KEYS].sort()).toEqual([
      'ALERT_THRESHOLD_MS', 'ALLOWED_CHAT_ID', 'BACKUP_KEEP', 'BOT_NAME', 'CHANNEL_PROVIDER', 'DEFAULT_REVERT_AFTER_MINUTES',
      'HEARTBEAT_CALENDAR_ID', 'HEARTBEAT_END_HOUR', 'HEARTBEAT_INTERVAL_MS', 'HEARTBEAT_START_HOUR', 'KANBAN_LABEL_COLORS',
      'MAIN_AGENT_ID', 'OWNER_NAME', 'TELEGRAM_BOT_TOKEN', 'WEB_PORT',
    ])
  })
})
