// WEB_HOST is read from the install's .env once, at load (src/config.ts). An empty, blank or missing value must give
// loopback: listen() called with an empty host binds every interface. A value that is set, 0.0.0.0 included, is kept.
// Privacy: the concrete address is from the documentation range (192.0.2.0/24); no real host name or token here.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let envDir = ''

beforeEach(() => {
  envDir = mkdtempSync(join(tmpdir(), 'web-host-test-'))
  vi.stubEnv('CLAUDECLAW_ENV_DIR', envDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(envDir, { recursive: true, force: true })
})

// envText null: there is no .env file at all.
async function webHostFor(envText: string | null): Promise<string> {
  if (envText !== null) writeFileSync(join(envDir, '.env'), envText)
  vi.resetModules()
  const { WEB_HOST } = await import('../config.js')
  return WEB_HOST
}

describe('WEB_HOST from the .env file', () => {
  it('no .env file: loopback', async () => {
    expect(await webHostFor(null)).toBe('127.0.0.1')
  })

  it('key missing from .env: loopback', async () => {
    expect(await webHostFor('WEB_PORT=3420\n')).toBe('127.0.0.1')
  })

  it('empty value: loopback, not all interfaces', async () => {
    expect(await webHostFor('WEB_HOST=\n')).toBe('127.0.0.1')
  })

  it('value of spaces only: loopback', async () => {
    expect(await webHostFor('WEB_HOST=   \n')).toBe('127.0.0.1')
  })

  it('empty quoted value: loopback', async () => {
    expect(await webHostFor('WEB_HOST=""\n')).toBe('127.0.0.1')
  })

  it('0.0.0.0 set on purpose is kept', async () => {
    expect(await webHostFor('WEB_HOST=0.0.0.0\n')).toBe('0.0.0.0')
  })

  it('a concrete address is kept', async () => {
    expect(await webHostFor('WEB_HOST=192.0.2.7\n')).toBe('192.0.2.7')
  })
})
