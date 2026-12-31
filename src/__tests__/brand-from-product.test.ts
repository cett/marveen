// The visible names come from product.json: BRAND_NAME and BOT_NAME in .env go before it. A product name that is
// not the shipped one proves that nothing on the way falls back to a literal.
import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../product.js', () => ({
  PRODUCT: { displayName: 'Acme Suite', repoUrl: 'https://github.com/owner-a/repo-a' },
}))

const envDir = mkdtempSync(join(tmpdir(), 'brand-from-product-'))
const previousEnvDir = process.env['CLAUDECLAW_ENV_DIR']

async function loadWith(lines: string[]) {
  writeFileSync(join(envDir, '.env'), lines.join('\n') + '\n')
  vi.resetModules()
  const config = await import('../config.js')
  const registry = await import('../config-registry.js')
  return {
    bot: config.BOT_NAME,
    brand: config.BRAND_NAME,
    currentBot: config.currentBotName(),
    currentBrand: config.currentBrandName(),
    registryDefault: registry.SETTINGS_REGISTRY.find((s) => s.key === 'BOT_NAME')?.default,
  }
}

beforeEach(() => {
  process.env['CLAUDECLAW_ENV_DIR'] = envDir
})

afterAll(() => {
  if (previousEnvDir === undefined) delete process.env['CLAUDECLAW_ENV_DIR']
  else process.env['CLAUDECLAW_ENV_DIR'] = previousEnvDir
  rmSync(envDir, { recursive: true, force: true })
})

describe('the visible names', () => {
  it('are the product name when .env sets neither', async () => {
    expect(await loadWith([])).toEqual({
      bot: 'Acme Suite',
      brand: 'Acme Suite',
      currentBot: 'Acme Suite',
      currentBrand: 'Acme Suite',
      registryDefault: 'Acme Suite',
    })
  })

  it('follow BOT_NAME over the product name', async () => {
    expect(await loadWith(['BOT_NAME=Nova'])).toMatchObject({ bot: 'Nova', brand: 'Nova', currentBot: 'Nova', currentBrand: 'Nova' })
  })

  it('take BRAND_NAME for the brand and leave the agent name alone', async () => {
    expect(await loadWith(['BOT_NAME=Nova', 'BRAND_NAME=Orbit'])).toMatchObject({ bot: 'Nova', brand: 'Orbit', currentBrand: 'Orbit' })
    expect(await loadWith(['BRAND_NAME=Orbit'])).toMatchObject({ bot: 'Acme Suite', brand: 'Orbit', currentBrand: 'Orbit' })
  })

  it('treat an empty line as unset, not as an empty name', async () => {
    expect(await loadWith(['BOT_NAME=', 'BRAND_NAME='])).toMatchObject({
      bot: 'Acme Suite',
      brand: 'Acme Suite',
      currentBot: 'Acme Suite',
      currentBrand: 'Acme Suite',
    })
    expect(await loadWith(['BOT_NAME=Nova', 'BRAND_NAME='])).toMatchObject({ brand: 'Nova' })
  })
})
