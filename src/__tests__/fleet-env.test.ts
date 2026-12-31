// The fleet environment names: FLEET_<X> is primary, MARVEEN_<X> is accepted, a conflict refuses to start.
// Cells run on plain objects (no process.env mutation) except the reader cells, which restore process.env afterwards.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  FleetEnvConflictError, fleetEnvNames, mirrorFleetEnvForChildren, resolveFleetEnv,
} from '../fleet-env.js'
import { fullBootSandboxRefusals, fullBootSandboxRequested } from '../full-boot-sandbox.js'

const SECRET_LIKE_A = 'value-alpha-7731'
const SECRET_LIKE_B = 'value-beta-9902'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('resolveFleetEnv', () => {
  it('unset in both forms gives undefined', () => {
    expect(resolveFleetEnv('SCRIPTS_DIR', {})).toBeUndefined()
  })

  it('legacy only: the MARVEEN_ value is used', () => {
    expect(resolveFleetEnv('SCRIPTS_DIR', { MARVEEN_SCRIPTS_DIR: SECRET_LIKE_A })).toBe(SECRET_LIKE_A)
  })

  it('primary only: the FLEET_ value is used', () => {
    expect(resolveFleetEnv('SCRIPTS_DIR', { FLEET_SCRIPTS_DIR: SECRET_LIKE_A })).toBe(SECRET_LIKE_A)
  })

  it('both set and equal: the value is used, no error', () => {
    expect(resolveFleetEnv('ENV', { FLEET_ENV: 'macos', MARVEEN_ENV: 'macos' })).toBe('macos')
  })

  it('both set and different: refuses, and the error names the two variables and no value', () => {
    const env = { FLEET_AGENT_TIMEOUT_MS: SECRET_LIKE_A, MARVEEN_AGENT_TIMEOUT_MS: SECRET_LIKE_B }
    let caught: unknown
    try { resolveFleetEnv('AGENT_TIMEOUT_MS', env) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(FleetEnvConflictError)
    const message = (caught as Error).message
    expect(message).toContain('FLEET_AGENT_TIMEOUT_MS')
    expect(message).toContain('MARVEEN_AGENT_TIMEOUT_MS')
    expect(message).not.toContain(SECRET_LIKE_A)
    expect(message).not.toContain(SECRET_LIKE_B)
  })

  it('an empty value counts as set: empty primary with a non-empty legacy refuses', () => {
    expect(() => resolveFleetEnv('SCRIPTS_DIR', { FLEET_SCRIPTS_DIR: '', MARVEEN_SCRIPTS_DIR: '/x' }))
      .toThrow(FleetEnvConflictError)
  })

  it('an empty value alone is used as the value, as today', () => {
    expect(resolveFleetEnv('SCRIPTS_DIR', { MARVEEN_SCRIPTS_DIR: '' })).toBe('')
  })

  it('a conflict on any in-scope name refuses, even when the asked name is fine', () => {
    const env = { FLEET_ENV: 'macos', FLEET_SANDBOX_FULL_BOOT: 'true', MARVEEN_SANDBOX_FULL_BOOT: 'false' }
    expect(() => resolveFleetEnv('ENV', env)).toThrow(FleetEnvConflictError)
  })

  it('does not change the environment it reads', () => {
    const env = { MARVEEN_ENV: 'linux-server' }
    resolveFleetEnv('ENV', env)
    expect(env).toEqual({ MARVEEN_ENV: 'linux-server' })
  })

  it('names are built from the suffix', () => {
    expect(fleetEnvNames('SANDBOX_FULL_BOOT')).toEqual({ primary: 'FLEET_SANDBOX_FULL_BOOT', legacy: 'MARVEEN_SANDBOX_FULL_BOOT' })
  })
})

describe('mirrorFleetEnvForChildren', () => {
  it('copies a primary-only value to the legacy name, and a legacy-only value to the primary name', () => {
    const env: Record<string, string | undefined> = { FLEET_SCRIPTS_DIR: '/a', MARVEEN_AGENT_TIMEOUT_MS: '5000' }
    mirrorFleetEnvForChildren(env)
    expect(env.MARVEEN_SCRIPTS_DIR).toBe('/a')
    expect(env.FLEET_AGENT_TIMEOUT_MS).toBe('5000')
  })

  it('is idempotent', () => {
    const env: Record<string, string | undefined> = { FLEET_ENV: 'macos' }
    mirrorFleetEnvForChildren(env)
    const once = { ...env }
    mirrorFleetEnvForChildren(env)
    expect(env).toEqual(once)
  })

  it('refuses on a conflict and leaves the environment unchanged', () => {
    const env: Record<string, string | undefined> = { FLEET_ENV: 'macos', MARVEEN_ENV: 'linux-server' }
    expect(() => mirrorFleetEnvForChildren(env)).toThrow(FleetEnvConflictError)
    expect(env).toEqual({ FLEET_ENV: 'macos', MARVEEN_ENV: 'linux-server' })
  })

  it('a child process started with the mirrored environment sees both names', () => {
    const env: Record<string, string | undefined> = { ...process.env, FLEET_ENV: 'linux-gui' }
    delete env.MARVEEN_ENV
    mirrorFleetEnvForChildren(env)
    const child = spawnSync(process.execPath, [
      '-e', 'process.stdout.write(JSON.stringify([process.env.FLEET_ENV, process.env.MARVEEN_ENV]))',
    ], { env: env as NodeJS.ProcessEnv, encoding: 'utf-8' })
    expect(child.status).toBe(0)
    expect(JSON.parse(child.stdout)).toEqual(['linux-gui', 'linux-gui'])
  })
})

describe('the sandbox refusal', () => {
  it('FLEET_SANDBOX_FULL_BOOT=true without an isolated store is refused', () => {
    expect(fullBootSandboxRequested({ FLEET_SANDBOX_FULL_BOOT: 'true' })).toBe(true)
    const refusals = fullBootSandboxRefusals({
      isolated: false, webPort: 3999, projectRootIsTemporary: true,
      respawnExplicitlyOff: true, tmuxTmpDir: undefined, tmuxEnvSet: false,
    })
    expect(refusals.some((r) => r.includes('isolated store'))).toBe(true)
  })
})

describe('readers', () => {
  it('the sandbox switch reads the primary name, and the legacy name still works', () => {
    expect(fullBootSandboxRequested({ FLEET_SANDBOX_FULL_BOOT: 'true' })).toBe(true)
    expect(fullBootSandboxRequested({ MARVEEN_SANDBOX_FULL_BOOT: 'true' })).toBe(true)
    expect(fullBootSandboxRequested({ FLEET_SANDBOX_FULL_BOOT: '1' })).toBe(false)
  })

  it('the sandbox switch refuses to decide when the two forms conflict', () => {
    expect(() => fullBootSandboxRequested({ FLEET_SANDBOX_FULL_BOOT: 'true', MARVEEN_SANDBOX_FULL_BOOT: 'false' }))
      .toThrow(FleetEnvConflictError)
  })

  it('config.SCRIPTS_DIR reads the primary name when only it is set', async () => {
    const saved = { FLEET: process.env.FLEET_SCRIPTS_DIR, LEGACY: process.env.MARVEEN_SCRIPTS_DIR }
    process.env.FLEET_SCRIPTS_DIR = '/tmp/fleet-env-scripts-cell'
    delete process.env.MARVEEN_SCRIPTS_DIR
    try {
      vi.resetModules()
      const config = await import('../config.js')
      expect(config.SCRIPTS_DIR).toBe('/tmp/fleet-env-scripts-cell')
    } finally {
      if (saved.FLEET === undefined) delete process.env.FLEET_SCRIPTS_DIR
      else process.env.FLEET_SCRIPTS_DIR = saved.FLEET
      if (saved.LEGACY !== undefined) process.env.MARVEEN_SCRIPTS_DIR = saved.LEGACY
    }
  })
})
