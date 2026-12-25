import { describe, it, expect, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setSystemConfig } from '../db.js'
import { logger } from '../logger.js'
import * as marker from '../web/boot-marker.js'
import * as flush from '../web/sigterm-flush.js'
import { seedDbx, useTestDb } from './helpers/with-test-db.js'

// The boot marker (boot-marker.ts): last_boot / clean_shutdown decide whether the previous process stopped cleanly.
// Real database (a fresh one per test, useTestDb); a "restart" keeps the rows and drops the flushes the old process
// registered. The module is not reloaded: the registry of sigterm-flush.ts is emptied by restartProcess() instead, and
// every flush the test registers is removed after it (the unregister functions are collected below).

const { unregisters } = vi.hoisted(() => ({ unregisters: [] as Array<() => void> }))

vi.mock('../web/sigterm-flush.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/sigterm-flush.js')>()
  return {
    ...real,
    registerSigtermFlush: (...args: Parameters<typeof real.registerSigtermFlush>): (() => void) => {
      const unregister = real.registerSigtermFlush(...args)
      unregisters.push(unregister)
      return unregister
    },
  }
})

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

const { dbx } = useTestDb()

function dropFlushes(): void {
  for (const unregister of unregisters.splice(0)) unregister()
}

afterEach(() => {
  vi.restoreAllMocks()
  dropFlushes()
})

async function value(key: string): Promise<Record<string, unknown> | undefined> {
  const row = await seedDbx(dbx).get<{ value: string }>('SELECT value FROM system_config WHERE key = ?', key)
  return row ? (JSON.parse(row.value) as Record<string, unknown>) : undefined
}

/** A process restart over the same database: the registered flushes belong to the old process, the rows are kept. */
function restartProcess(): void {
  dropFlushes()
}

describe('decidePrevShutdown (pure)', () => {
  const id = (b: string): string => JSON.stringify({ boot_id: b })
  it.each([
    ['no previous boot, no marker', undefined, undefined, 'unknown'],
    ['no previous boot, a marker from some boot', undefined, id('x'), 'unknown'],
    ['previous boot, no marker', id('a'), undefined, 'unclean'],
    ['previous boot, marker of the same boot', id('a'), id('a'), 'clean'],
    ['previous boot, marker of another boot', id('a'), id('b'), 'unclean'],
    ['previous boot value is not JSON', '{nope', id('a'), 'unknown'],
    ['previous boot value has no boot_id', '{}', id('a'), 'unknown'],
    ['previous boot value has an empty boot_id', id(''), id(''), 'unknown'],
    ['marker value is not JSON', id('a'), '{nope', 'unclean'],
    ['marker value is an array', id('a'), '[]', 'unclean'],
  ] as const)('%s -> %s', (_label, last, clean, expected) => {
    expect(marker.decidePrevShutdown(last, clean)).toBe(expected)
  })
})

describe('recordBoot', () => {
  it('the first boot is unknown and stores boot_id, started_at and prev_shutdown', async () => {
    const rec = await marker.recordBoot(1_800_000_000_000)
    expect(rec.prev_shutdown).toBe('unknown')
    expect(rec.started_at).toBe(1_800_000_000_000)
    expect(rec.boot_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await value('last_boot')).toEqual({ boot_id: rec.boot_id, started_at: 1_800_000_000_000, prev_shutdown: 'unknown' })
    expect(await value('clean_shutdown')).toBeUndefined()
  })

  it('a boot after the SIGTERM flush ran is clean', async () => {
    const first = await marker.startBootMarker()
    await flush.runSigtermFlushes(1000)
    restartProcess()
    const second = await marker.recordBoot()
    expect(second.prev_shutdown).toBe('clean')
    expect(second.boot_id).not.toBe(first!.boot_id)
  })

  it('a boot without the marker (SIGKILL, crash, SIGINT) is unclean', async () => {
    await marker.startBootMarker() // registered, but the flush never ran
    restartProcess()
    expect((await marker.recordBoot()).prev_shutdown).toBe('unclean')
  })

  it('a marker stamped by another boot does not make this boot clean', async () => {
    await marker.recordBoot()
    await setSystemConfig('clean_shutdown', JSON.stringify({ boot_id: 'some-other-boot', at: 1 }))
    restartProcess()
    expect((await marker.recordBoot()).prev_shutdown).toBe('unclean')
  })

  it('two boots in a row on one marker: the first is clean, the second is not', async () => {
    await marker.startBootMarker()
    await flush.runSigtermFlushes(1000) // boot 1 stops cleanly
    restartProcess()
    const boot2 = await marker.startBootMarker() // reads clean; registers its own marker but is then killed
    expect(boot2!.prev_shutdown).toBe('clean')
    restartProcess()
    const boot3 = await marker.recordBoot()
    expect(boot3.prev_shutdown).toBe('unclean') // the marker on disk still belongs to boot 1
  })

  it('does not delete or rewrite the marker', async () => {
    await marker.startBootMarker()
    await flush.runSigtermFlushes(1000)
    const stamped = await value('clean_shutdown')
    restartProcess()
    await marker.recordBoot()
    expect(await value('clean_shutdown')).toEqual(stamped)
  })

  it('logs the boot and writes one audit row (agent scheduler, entity boot)', async () => {
    const { logger } = await import('../logger.js')
    const rec = await marker.recordBoot()
    expect(logger.info).toHaveBeenCalledWith({ boot_id: rec.boot_id, prev_shutdown: 'unknown' }, 'boot recorded')
    const rows = await seedDbx(dbx).all<Record<string, string>>(
      "SELECT agent_id, entity, action, entity_id, detail FROM agent_audit_log WHERE entity = 'boot'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ agent_id: 'scheduler', entity: 'boot', action: 'boot', entity_id: rec.boot_id })
    expect(JSON.parse(rows[0]!['detail']!)).toEqual({ boot_id: rec.boot_id, prev_shutdown: 'unknown' })
  })

  it('each boot gets a new boot_id', async () => {
    const a = await marker.recordBoot()
    const b = await marker.recordBoot()
    expect(a.boot_id).not.toBe(b.boot_id)
  })
})

describe('the shutdown-marker flush', () => {
  it('writes clean_shutdown with this boot_id, in one row', async () => {
    const rec = await marker.startBootMarker()
    await flush.runSigtermFlushes(1000)
    const stamped = (await value('clean_shutdown'))!
    expect(stamped['boot_id']).toBe(rec!.boot_id)
    expect(typeof stamped['at']).toBe('number')
  })

  it('runs first: before a flush registered after it, and a failing later flush does not stop it', async () => {
    const order: string[] = []
    await marker.startBootMarker()
    flush.registerSigtermFlush('later-throws', () => { order.push('later-throws'); return Promise.reject(new Error('boom')) })
    flush.registerSigtermFlush('later-ok', () => { order.push('later-ok'); return Promise.resolve() })
    const seen: string[] = []
    // Observe the marker's position by checking the row exists when the first later flush starts.
    flush.registerSigtermFlush('observer', async () => {
      seen.push((await value('clean_shutdown')) ? 'marker-written' : 'marker-missing')
    })
    await flush.runSigtermFlushes(1000)
    expect(order).toEqual(['later-throws', 'later-ok'])
    expect(seen).toEqual(['marker-written'])
  })

  it('a flush registered BEFORE the marker would run before it (so the order is the registration order)', async () => {
    const seen: string[] = []
    flush.registerSigtermFlush('early', async () => {
      seen.push((await value('clean_shutdown')) ? 'marker-written' : 'marker-missing')
    })
    await marker.startBootMarker()
    await flush.runSigtermFlushes(1000)
    expect(seen).toEqual(['marker-missing'])
  })

  it('src/main.ts records the boot (and so registers the marker) before it starts the web server', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(join(here, '..', 'main.ts'), 'utf8')
    const markerAt = src.indexOf('await startBootMarker()')
    const web = src.indexOf('startWebServer(WEB_PORT)')
    expect(markerAt).toBeGreaterThan(-1)
    expect(web).toBeGreaterThan(-1)
    expect(markerAt).toBeLessThan(web)
  })

  it('src/main.ts still flushes only on SIGTERM (a SIGINT leaves no marker: unclean is the correct reading)', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(join(here, '..', 'main.ts'), 'utf8')
    expect(src).toContain("if (signal === 'SIGTERM') {")
  })
})

describe('startBootMarker never throws', () => {
  it('a database that cannot be written gives null and registers no marker', async () => {
    // The cache stays loaded (a live backend): only the write is refused, so the failure is the one under test.
    vi.spyOn(dbx, 'tx').mockRejectedValueOnce(new Error('write refused'))
    await expect(marker.startBootMarker()).resolves.toBeNull()
    expect(logger.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'write refused' }) },
      'boot-marker: could not record this boot',
    )
    expect(unregisters).toHaveLength(0)
    await flush.runSigtermFlushes(1000) // nothing registered, nothing to run
  })
})

describe('readLastBoot', () => {
  it('returns the stored record', async () => {
    const rec = await marker.recordBoot()
    expect(marker.readLastBoot()).toEqual(rec)
  })
  it('is null before any boot', () => {
    expect(marker.readLastBoot()).toBeNull()
  })
  it.each([
    ['not JSON', '{nope'],
    ['an unknown prev_shutdown', JSON.stringify({ boot_id: 'x', started_at: 1, prev_shutdown: 'maybe' })],
    ['a non-numeric started_at', JSON.stringify({ boot_id: 'x', started_at: 'now', prev_shutdown: 'clean' })],
    ['an empty boot_id', JSON.stringify({ boot_id: '', started_at: 1, prev_shutdown: 'clean' })],
  ])('is null for %s', async (_label, raw) => {
    await setSystemConfig('last_boot', raw)
    expect(marker.readLastBoot()).toBeNull()
  })
})
