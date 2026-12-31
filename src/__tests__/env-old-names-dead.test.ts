/**
 * The application reads the FLEET_ names only. Each cell sets just the old name and expects the default, then sets the
 * new name and expects the value: a second read of the old name turns the first half red.
 *
 * The old prefix is written out here on purpose: this file is one of the places that must still name it.
 */
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const OLD = 'MARVEEN_'
const NEW = 'FLEET_'

/** Only the old name is set; the new one is absent. */
function onlyOld(name: string, value: string): void {
  vi.stubEnv(NEW + name, undefined)
  vi.stubEnv(OLD + name, value)
}

function onlyNew(name: string, value: string): void {
  vi.stubEnv(OLD + name, undefined)
  vi.stubEnv(NEW + name, value)
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('an old env name has no effect', () => {
  it('ENV does not override the platform', async () => {
    vi.stubEnv(`${NEW}ENV`, undefined)
    vi.stubEnv(`${OLD}ENV`, undefined)
    const detected = (await import('../platform.js')).PLATFORM
    const other = detected === 'macos' ? 'linux-server' : 'macos'

    vi.resetModules()
    onlyOld('ENV', other)
    expect((await import('../platform.js')).PLATFORM).toBe(detected)

    vi.resetModules()
    onlyNew('ENV', other)
    expect((await import('../platform.js')).PLATFORM).toBe(other)
  })

  it('SCRIPTS_DIR does not move the scripts directory', async () => {
    onlyOld('SCRIPTS_DIR', '/nonexistent/scripts-root')
    const before = await import('../config.js')
    expect(before.SCRIPTS_DIR).toBe(before.PROJECT_ROOT)

    vi.resetModules()
    onlyNew('SCRIPTS_DIR', '/nonexistent/scripts-root')
    expect((await import('../config.js')).SCRIPTS_DIR).toBe('/nonexistent/scripts-root')
  })

  it('STORE_DIR neither moves the store nor turns isolation on', async () => {
    onlyOld('STORE_DIR', '/nonexistent/store')
    const { PROJECT_ROOT, IS_ISOLATED_MODE } = await import('../config.js')
    expect((await import('../paths.js')).STORE_DIR).toBe(join(PROJECT_ROOT, 'store'))
    expect(IS_ISOLATED_MODE).toBe(false)

    vi.resetModules()
    onlyNew('STORE_DIR', '/nonexistent/store')
    expect((await import('../paths.js')).STORE_DIR).toBe('/nonexistent/store')
    expect((await import('../config.js')).IS_ISOLATED_MODE).toBe(true)
  })

  it('SANDBOX_FULL_BOOT does not request the sandbox', async () => {
    const { fullBootSandboxRequested } = await import('../full-boot-sandbox.js')
    expect(fullBootSandboxRequested({ [`${OLD}SANDBOX_FULL_BOOT`]: 'true' })).toBe(false)
    expect(fullBootSandboxRequested({ [`${NEW}SANDBOX_FULL_BOOT`]: 'true' })).toBe(true)
  })

  it('PG_URL does not select a database', async () => {
    const url = 'postgres://user-a@db.invalid:1/db-a'
    onlyOld('PG_URL', url)
    const first = await import('../db/pg/url.js')
    expect(first.resolvePgUrl()).toBeUndefined()

    onlyNew('PG_URL', url)
    expect(first.resolvePgUrl()).toBe(url)
  })
})
