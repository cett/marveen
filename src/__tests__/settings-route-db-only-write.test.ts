// Real (non-mocked) integration test for the /api/settings route against the
// actual SETTINGS_REGISTRY, the real settings-store.ts (DB-only write path)
// and a real in-memory DB. settings-routes-b12/remaining.test.ts already
// cover the route's branch logic with a synthetic mocked registry -- this
// file proves the real new registry entries (MAIN_AGENT_ID, CHANNEL_PROVIDER,
// WEB_PORT, TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID) behave correctly end to end.

import { describe, it, expect, afterAll, vi } from 'vitest'
import { Readable } from 'node:stream'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'
import * as dbMod from '../db.js'
import * as routesMod from '../web/routes/settings.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

// The .env file reader, so a test can change the file after the boot (the running-value test below).
vi.mock('../env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env.js')>()),
  readEnvFile: vi.fn(() => ({})),
}))

// Per-file STORE_DIR isolation (test-stability follow-up). STORE_DIR is a module-level const in paths.ts, resolved
// once from MARVEEN_STORE_DIR at import time. The directory is set BEFORE the static imports above (vi.hoisted), so the
// routes and the store see a private temp directory, never the real store/ shared with other test files. The static
// imports matter on PostgreSQL: a vi.resetModules() re-import would give the routes a facade that no useTestDb backend
// reaches.
const storeDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { join: j } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(j(tmpdir(), 'settings-route-test-'))
  process.env['MARVEEN_STORE_DIR'] = dir
  return dir
})

afterAll(() => {
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(storeDir, { recursive: true, force: true })
})

// S8B retired config-overrides.json entirely -- settings-store.ts no longer
// exports a path constant for it. This local path just proves the route
// never (re-)creates the file, computed the same way db-system-config.test.ts
// does for the same reason.
function overridesPath(): string {
  return join(storeDir, 'config-overrides.json')
}

function makeCtx(opts: { method: string; path: string; body?: object; role?: string }): {
  ctx: RouteContext; status: () => number; body: () => unknown
} {
  const raw = opts.body ? JSON.stringify(opts.body) : ''
  // already full when the route reads it: an EventEmitter emitting on setImmediate loses its events on PostgreSQL
  const em = Readable.from(raw ? [Buffer.from(raw)] : []) as any
  em.headers = {}
  let code = 200
  let resBody = ''
  const res = {
    writeHead: (c: number) => { code = c },
    end: (d?: string) => { resBody = d ?? '' },
  }
  const url = new URL(`http://localhost${opts.path}`)
  return {
    ctx: { req: em as http.IncomingMessage, res: res as unknown as http.ServerResponse, path: url.pathname, method: opts.method, url, auth: { kind: 'token' }, role: ('role' in opts ? opts.role : 'admin') } as RouteContext,
    status: () => code,
    body: () => { try { return JSON.parse(resBody) } catch { return resBody } },
  }
}

// The read-only keys (env-only in the registry) are refused before validation and before any write: the
// .env file is their only source, so a row in system_config would never be read.
describe('POST /api/settings: read-only (env-only) keys are refused and never written', () => {
  it('WEB_PORT: 400 not_supported, nothing written to system_config or config-overrides.json', async () => {
    const { ctx, status, body } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'WEB_PORT', value: 8080 } })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(400)
    expect((body() as any).error).toBe('not_supported')
    expect(dbMod.getSystemConfig('WEB_PORT')).toBeUndefined()
    expect(existsSync(overridesPath())).toBe(false)
  })

  it('CHANNEL_PROVIDER: a valid provider is refused too, nothing stored', async () => {
    const { ctx, status, body } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'CHANNEL_PROVIDER', value: 'slack' } })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(400)
    expect((body() as any).error).toBe('not_supported')
    expect(dbMod.getSystemConfig('CHANNEL_PROVIDER')).toBeUndefined()
  })

  it('MAIN_AGENT_ID: refused, and GET keeps showing the running process value', async () => {
    const post = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'MAIN_AGENT_ID', value: 'acmeai' } })
    expect(await routesMod.tryHandleSettings(post.ctx)).toBe(true)
    expect(post.status()).toBe(400)
    expect(dbMod.getSystemConfig('MAIN_AGENT_ID')).toBeUndefined()

    const get = makeCtx({ method: 'GET', path: '/api/settings' })
    expect(await routesMod.tryHandleSettings(get.ctx)).toBe(true)
    const settings = (get.body() as any).settings as { key: string; value: unknown; envOnly: boolean }[]
    const row = settings.find((s) => s.key === 'MAIN_AGENT_ID')
    expect(row?.value).not.toBe('acmeai')
    expect(row?.envOnly).toBe(true)
  })
})

describe('POST /api/settings: secret keys require admin role (S6)', () => {
  it('TELEGRAM_BOT_TOKEN: 403 for a non-admin caller, DB untouched', async () => {
    const { ctx, status, body } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'TELEGRAM_BOT_TOKEN', value: 'x' }, role: 'viewer' })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(403)
    expect((body() as any).error).toBe('forbidden')
    expect(dbMod.getSystemConfig('TELEGRAM_BOT_TOKEN')).toBeUndefined()
  })

  it('ALLOWED_CHAT_ID: 403 for a non-admin caller, DB untouched', async () => {
    const { ctx, status } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'ALLOWED_CHAT_ID', value: '12345' }, role: 'viewer' })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(403)
    expect(dbMod.getSystemConfig('ALLOWED_CHAT_ID')).toBeUndefined()
  })

  it('TELEGRAM_BOT_TOKEN: admin cannot write a real value through the API (env-only), nothing persisted', async () => {
    const { ctx, status, body } = makeCtx({
      method: 'POST', path: '/api/settings', body: { key: 'TELEGRAM_BOT_TOKEN', value: 'real-bot-token' }, role: 'admin',
    })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(400)
    expect((body() as any).error).toBe('not_supported')
    expect(JSON.stringify(body())).not.toContain('real-bot-token')
    expect(dbMod.getSystemConfig('TELEGRAM_BOT_TOKEN')).toBeUndefined()
  })

  it('TELEGRAM_BOT_TOKEN: admin re-submitting the literal mask is a no-op, a stored row is left untouched', async () => {
    // A row written before the key became env-only: the mask write-back must not touch it.
    await dbMod.setSystemConfig('TELEGRAM_BOT_TOKEN', 'real-bot-token', 'db')

    const maskWriteback = makeCtx({
      method: 'POST', path: '/api/settings', body: { key: 'TELEGRAM_BOT_TOKEN', value: '***' }, role: 'admin',
    })
    expect(await routesMod.tryHandleSettings(maskWriteback.ctx)).toBe(true)
    expect(maskWriteback.status()).toBe(200)
    expect(dbMod.getSystemConfig('TELEGRAM_BOT_TOKEN')?.value).toBe('real-bot-token')
  })
})

describe('GET /api/settings: secret keys are listed masked (S6)', () => {
  it('lists TELEGRAM_BOT_TOKEN/ALLOWED_CHAT_ID with the *** mask, never the real value', async () => {
    const write = makeCtx({
      method: 'POST', path: '/api/settings', body: { key: 'TELEGRAM_BOT_TOKEN', value: 'real-bot-token' }, role: 'admin',
    })
    await routesMod.tryHandleSettings(write.ctx)

    const { ctx, body } = makeCtx({ method: 'GET', path: '/api/settings' })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    const settings = (body() as any).settings as { key: string; value: unknown; secret: boolean }[]
    const token = settings.find((s) => s.key === 'TELEGRAM_BOT_TOKEN')
    expect(token).toMatchObject({ value: '***', secret: true })
    const chatId = settings.find((s) => s.key === 'ALLOWED_CHAT_ID')
    expect(chatId).toMatchObject({ value: '***', secret: true })
    expect(JSON.stringify(body())).not.toContain('real-bot-token')

    const keys = settings.map((s) => s.key)
    expect(keys).toContain('MAIN_AGENT_ID')
    expect(keys).toContain('WEB_PORT')
    expect(keys).toContain('CHANNEL_PROVIDER')
  })
})

describe('POST /api/settings: env-only keys (OTLP headers)', () => {
  const post = (value: unknown, role = 'admin') =>
    makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'OTEL_EXPORTER_OTLP_HEADERS', value }, role })

  it('refuses an admin write with 400 not_supported and stores nothing', async () => {
    const { ctx, status, body } = post('Authorization=Bearer%20abc')
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(400)
    expect((body() as any).error).toBe('not_supported')
    expect(dbMod.getSystemConfig('OTEL_EXPORTER_OTLP_HEADERS')).toBeUndefined()
    expect(JSON.stringify(body())).not.toContain('Bearer')
  })

  it('keeps the plain 403 for a non-admin caller, nothing stored', async () => {
    const { ctx, status } = post('Authorization=Bearer%20abc', 'viewer')
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(403)
    expect(dbMod.getSystemConfig('OTEL_EXPORTER_OTLP_HEADERS')).toBeUndefined()
  })

  it('treats the re-submitted mask as the usual no-op, so a save-all form does not fail', async () => {
    const { ctx, status } = post('***')
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(200)
    expect(dbMod.getSystemConfig('OTEL_EXPORTER_OTLP_HEADERS')).toBeUndefined()
  })

  it('marks exactly the read-only keys env-only, and the endpoint stays writable', async () => {
    const { SETTINGS_REGISTRY } = await import('../config-registry.js')
    expect(SETTINGS_REGISTRY.filter((s) => s.envOnly).map((s) => s.key).sort()).toEqual([
      'ALLOWED_CHAT_ID', 'BOT_NAME', 'CHANNEL_PROVIDER', 'MAIN_AGENT_ID', 'OTEL_EXPORTER_OTLP_HEADERS',
      'OWNER_NAME', 'TELEGRAM_BOT_TOKEN', 'WEB_PORT',
    ])
    const w = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'https://collector.example' } })
    expect(await routesMod.tryHandleSettings(w.ctx)).toBe(true)
    expect(w.status()).toBe(200)
    expect(dbMod.getSystemConfig('OTEL_EXPORTER_OTLP_ENDPOINT')?.value).toBe('https://collector.example')
  })

  it('lists the key as masked and flagged envOnly', async () => {
    const { ctx, body } = makeCtx({ method: 'GET', path: '/api/settings' })
    await routesMod.tryHandleSettings(ctx)
    const row = (body() as any).settings.find((s: any) => s.key === 'OTEL_EXPORTER_OTLP_HEADERS')
    expect(row).toMatchObject({ value: '***', secret: true, envOnly: true })
  })
})

// setOverride is an awaited async write: the route must answer only after the row is committed, and a failed
// write must surface as an error, not as a 200 for a value that never reached the database.
describe('POST /api/settings: the answer follows the awaited write', () => {
  const rowValue = async (key: string): Promise<string | undefined> => {
    return (await dbx.get<{ value: string }>('SELECT value FROM system_config WHERE key = ?', key))?.value
  }

  it('while the connection is busy the route waits: no 200 before the value is in the database', async () => {
    let openGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => { openGate = resolve })
    let inTx: () => void = () => {}
    const entered = new Promise<void>((resolve) => { inTx = resolve })
    // The open transaction writes the key the route is about to write. On PostgreSQL the route's upsert then waits for the
    // commit (the row lock of the uncommitted insert), as on SQLite it waits for the connection the transaction holds.
    const holder = dbx.tx(async (tx) => {
      await tx.run("INSERT INTO system_config (key, value, source) VALUES ('KANBAN_WIP_PLANNED', 'held', 'db') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
      inTx(); await gate
    })
    await entered

    const { ctx, status, body } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'KANBAN_WIP_PLANNED', value: 81 } })
    const handled = routesMod.tryHandleSettings(ctx)
    await new Promise((r) => setTimeout(r, 30))
    expect(body()).toBe('') // nothing answered yet
    expect(await rowValue('KANBAN_WIP_PLANNED')).toBeUndefined()

    openGate()
    await holder
    expect(await handled).toBe(true)
    expect(status()).toBe(200)
    expect(await rowValue('KANBAN_WIP_PLANNED')).toBe('81')
    expect(dbMod.getSystemConfig('KANBAN_WIP_PLANNED')?.value).toBe('81')
  })

  it('a database write that fails answers 500 and stores nothing (never a 200 for a lost value)', async () => {
    // A trigger makes the database refuse the insert (the failing write the route must report as 500)
    await testDdl(dbx, "CREATE OR REPLACE FUNCTION fail_system_config_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'disk I/O error'; END $fn$")
    await testDdl(dbx, 'CREATE TRIGGER fail_system_config BEFORE INSERT ON system_config FOR EACH ROW EXECUTE FUNCTION fail_system_config_fn()')
    try {
      const { ctx, status } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'KANBAN_WIP_PLANNED', value: 82 } })
      expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
      expect(status()).toBe(500)
    } finally {
      await testDdl(dbx, 'DROP TRIGGER fail_system_config ON system_config')
    }
    expect(await rowValue('KANBAN_WIP_PLANNED')).toBeUndefined()
  })

  it('an invalid value answers 400 and the write is never attempted; a valid one answers 200 with the value in the database', async () => {
    const bad = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'KANBAN_WIP_PLANNED', value: 'not-a-port' } })
    expect(await routesMod.tryHandleSettings(bad.ctx)).toBe(true)
    expect(bad.status()).toBe(400)
    expect(await rowValue('KANBAN_WIP_PLANNED')).toBeUndefined()

    const good = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'KANBAN_WIP_PLANNED', value: 83 } })
    expect(await routesMod.tryHandleSettings(good.ctx)).toBe(true)
    expect(good.status()).toBe(200)
    expect(await rowValue('KANBAN_WIP_PLANNED')).toBe('83')
  })
})

// The scheduler state keys are internal: only the scheduler writes them, and no operator write path may reach them.
// The generic settings route is closed by the registry (an unlisted key is a 404 and nothing is written), so these
// keys must stay out of SETTINGS_REGISTRY. A key added there would make them writable (and listed) through this route.
describe('POST /api/settings: the scheduler state keys are not writable', () => {
  const keys = ['scheduled_inflight', 'last_boot', 'clean_shutdown']

  it.each(keys)('%s: 404 not_found and no row is written', async (key) => {
    const { ctx, status, body } = makeCtx({ method: 'POST', path: '/api/settings', body: { key, value: '{"boot_id":"forged"}' } })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    expect(status()).toBe(404)
    expect((body() as { error: string }).error).toBe('not_found')
    expect(dbMod.getSystemConfig(key)).toBeUndefined()
  })

  it('a forged value cannot overwrite an existing scheduler row', async () => {
    await dbMod.setSystemConfig('last_boot', '{"boot_id":"real","started_at":1,"prev_shutdown":"clean"}')
    const { ctx, status } = makeCtx({ method: 'POST', path: '/api/settings', body: { key: 'last_boot', value: '{"boot_id":"forged"}' } })
    await routesMod.tryHandleSettings(ctx)
    expect(status()).toBe(404)
    expect(dbMod.getSystemConfig('last_boot')?.value).toContain('"real"')
  })

  it('the keys are not in the settings registry and not in the settings list', async () => {
    const { SETTINGS_REGISTRY } = await import('../config-registry.js')
    const registered = SETTINGS_REGISTRY.map((s) => s.key)
    for (const key of keys) expect(registered).not.toContain(key)
    await dbMod.setSystemConfig('scheduled_inflight', '{}')
    const { ctx, body } = makeCtx({ method: 'GET', path: '/api/settings' })
    await routesMod.tryHandleSettings(ctx)
    const listed = ((body() as { settings: Array<{ key: string }> }).settings).map((s) => s.key)
    for (const key of keys) expect(listed).not.toContain(key)
  })
})

// Second layer behind the route: the store refuses an env-only key, and a row an older build left behind is never read.
describe('settings store and GET: read-only keys ignore stale system_config rows', () => {
  it('setOverride refuses an env-only key and writes no row', async () => {
    const { setOverride } = await import('../settings-store.js')
    const result = await setOverride('WEB_PORT', 8080)
    expect(result.ok).toBe(false)
    expect(dbMod.getSystemConfig('WEB_PORT')).toBeUndefined()
  })

  it('getEffectiveSettingValue does not read the DB for an env-only key', async () => {
    const { getEffectiveSettingValue } = await import('../settings-store.js')
    await dbMod.setSystemConfig('WEB_PORT', '9999', 'db')
    expect(getEffectiveSettingValue('WEB_PORT')).not.toBe(9999)
  })

  it('GET shows the running process value of a read-only key, not the stale row', async () => {
    const configMod = await import('../config.js')
    await dbMod.setSystemConfig('OWNER_NAME', 'Stale Name', 'db')
    const { ctx, body } = makeCtx({ method: 'GET', path: '/api/settings' })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    const row = ((body() as any).settings as { key: string; value: unknown }[]).find((s) => s.key === 'OWNER_NAME')
    expect(row?.value).toBe(configMod.currentOwnerName())
    expect(row?.value).not.toBe('Stale Name')
  })

  it('a .env change after start: WEB_PORT and CHANNEL_PROVIDER keep the boot value, BOT_NAME and OWNER_NAME show the file the identity routes read', async () => {
    const configMod = await import('../config.js')
    const envMod = await import('../env.js')
    vi.mocked(envMod.readEnvFile).mockReturnValue({ WEB_PORT: '9999', CHANNEL_PROVIDER: 'slack', BOT_NAME: 'Changed Bot', OWNER_NAME: 'Changed Owner' })
    const { ctx, body } = makeCtx({ method: 'GET', path: '/api/settings' })
    expect(await routesMod.tryHandleSettings(ctx)).toBe(true)
    const rows = (body() as any).settings as { key: string; value: unknown }[]
    const value = (key: string) => rows.find((s) => s.key === key)?.value
    expect(value('WEB_PORT')).toBe(configMod.WEB_PORT)
    expect(value('CHANNEL_PROVIDER')).toBe(configMod.CHANNEL_PROVIDER)
    expect(value('BOT_NAME')).toBe('Changed Bot')
    expect(value('OWNER_NAME')).toBe('Changed Owner')
    vi.mocked(envMod.readEnvFile).mockReturnValue({})
  })

  it('every read-only, non-secret key has a running value entry for the GET', async () => {
    const { SETTINGS_REGISTRY } = await import('../config-registry.js')
    const { RUNNING_ENV_VALUES } = await import('../web/routes/settings.js')
    const plain = SETTINGS_REGISTRY.filter((s) => s.envOnly && !s.secret).map((s) => s.key)
    expect(plain.sort()).toEqual(['BOT_NAME', 'CHANNEL_PROVIDER', 'MAIN_AGENT_ID', 'OWNER_NAME', 'WEB_PORT'])
    for (const key of plain) expect(RUNNING_ENV_VALUES[key], key).toBeTypeOf('function')
  })
})
