// The synchronous cache readers before the boot: they refuse (the cache is not loaded in PostgreSQL mode), and the first
// such read in a process leaves one error line naming the loader. A throw inside a try/catch is otherwise silent, so the
// line is the trace. After a backend is booted an unfilled cache is still refused, but that is the caller's order to fix,
// so nothing is logged then.
// Unit cells: no database, no PostgreSQL URL; the module registry is reset per cell.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const logged = vi.hoisted(() => ({ errors: [] as unknown[][] }))
vi.mock('../logger.js', () => ({
  logger: {
    error: (...args: unknown[]) => { logged.errors.push(args) },
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}))

beforeEach(() => {
  vi.resetModules()
  logged.errors.length = 0
})

describe('synchronous cache reads before the boot', () => {
  it('refuse, and the first one in the process leaves one error line naming the loader', async () => {
    const cfg = await import('../db/config-cache.js')
    expect(() => cfg.cachedSystemConfig('OLLAMA_URL')).toThrow(/cache not loaded/)
    expect(() => cfg.cachedSystemConfigList()).toThrow(/cache not loaded/)
    expect(logged.errors).toHaveLength(1)
    expect(logged.errors[0]).toEqual([{ reader: 'loadSystemConfigCacheAsync()' }, expect.stringMatching(/before the boot/)])
  })

  it('the other caches report through the same single line (one per process, not one per loader)', async () => {
    const profiles = await import('../db/model-profile-map-cache.js')
    const settings = await import('../db/agent-settings-cache.js')
    expect(() => profiles.cachedModelProfileMapList()).toThrow(/cache not loaded/)
    expect(() => settings.cachedAgentSettingsByKey('model' as never)).toThrow(/cache not loaded/)
    expect(logged.errors).toHaveLength(1)
  })

  it('once a backend is booted, an unfilled cache is still refused and logs nothing', async () => {
    const facade = await import('../db/facade.js')
    facade.useDbxBackend({
      get: () => Promise.resolve(undefined),
      all: () => Promise.resolve([]),
      run: () => Promise.resolve({ changes: 0, lastInsertRowid: 0 }),
      exec: () => Promise.resolve(undefined),
      tx: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never),
    } as never)
    const cfg = await import('../db/config-cache.js')
    expect(() => cfg.cachedSystemConfig('OLLAMA_URL')).toThrow(/cache not loaded/)
    expect(logged.errors).toEqual([])
  })
})
