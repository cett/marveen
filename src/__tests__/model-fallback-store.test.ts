import { describe, it, expect } from 'vitest'
import { DEFAULT_MODEL_FALLBACK, DEFAULT_MODEL_CHAIN } from '../model-fallback.js'
import { DEFAULT_AGENT_MODEL } from '../config.js'
import { setSystemConfig, getSystemConfig } from '../db.js'
import {
  defaultChainForInstall,
  readModelFallbackConfig,
  writeModelFallbackConfig,
} from '../web/model-fallback-store.js'
import { useTestDb } from './helpers/with-test-db.js'

// DB-backed (#985 group 5/8): model-fallback-store.ts reads and writes system_config rows instead of
// store/model-fallback.json. Every test starts on a fresh database (useTestDb), so the rows of one test never reach
// the next one.
useTestDb()

describe('defaultChainForInstall', () => {
  it('puts the install default model first, de-duplicated against the distribution chain', () => {
    const chain = defaultChainForInstall()
    expect(chain[0]).toBe(DEFAULT_AGENT_MODEL)
    expect(chain.filter((m) => m === DEFAULT_AGENT_MODEL)).toHaveLength(1)
  })
})

describe('readModelFallbackConfig', () => {
  it('returns disabled defaults with the install chain when no system_config rows exist', () => {
    const cfg = readModelFallbackConfig()
    expect(cfg.enabled).toBe(false)
    expect(cfg.chain).toEqual(defaultChainForInstall())
    expect(cfg.revertAfterMinutes).toBe(DEFAULT_MODEL_FALLBACK.revertAfterMinutes)
  })

  it('substitutes the install chain when the stored config has no explicit chain', async () => {
    await setSystemConfig('model_fallback_enabled', '1')
    const cfg = readModelFallbackConfig()
    expect(cfg.enabled).toBe(true)
    expect(cfg.chain).toEqual(defaultChainForInstall())
  })

  it('keeps an operator-configured chain untouched', async () => {
    const custom = ['modelA', 'modelB', 'modelC']
    await setSystemConfig('model_fallback_enabled', '1')
    await setSystemConfig('model_fallback_chain', JSON.stringify(custom))
    const cfg = readModelFallbackConfig()
    expect(cfg.chain).toEqual(custom)
  })

  it('treats a single-entry stored chain as not explicit (falls back to install chain)', async () => {
    await setSystemConfig('model_fallback_chain', JSON.stringify(['only-one']))
    const cfg = readModelFallbackConfig()
    expect(cfg.chain).toEqual(defaultChainForInstall())
  })

  it('survives a corrupted stored chain value', async () => {
    await setSystemConfig('model_fallback_chain', 'not json')
    const cfg = readModelFallbackConfig()
    expect(cfg.chain).toEqual(defaultChainForInstall())
  })
})

describe('writeModelFallbackConfig', () => {
  it('merges onto the current config and persists', async () => {
    const saved = await writeModelFallbackConfig({ enabled: true, revertAfterMinutes: 45 })
    expect(saved.enabled).toBe(true)
    expect(saved.revertAfterMinutes).toBe(45)
    const readBack = readModelFallbackConfig()
    expect(readBack.enabled).toBe(true)
    expect(readBack.revertAfterMinutes).toBe(45)
  })

  it('is a partial merge: writing one field leaves the others as previously stored', async () => {
    await writeModelFallbackConfig({ enabled: true, chain: [...DEFAULT_MODEL_CHAIN] })
    await writeModelFallbackConfig({ revertAfterMinutes: 90 })
    const cfg = readModelFallbackConfig()
    expect(cfg.enabled).toBe(true)
    expect(cfg.revertAfterMinutes).toBe(90)
  })

  it('an enabled-only write does NOT bake the computed install chain into system_config -- the chain row stays absent', async () => {
    // Fresh DB: readModelFallbackConfig() would compute defaultChainForInstall()
    // for `current` since nothing is stored yet. That computed value must
    // never be persisted just because it happened to be merged in-memory.
    await writeModelFallbackConfig({ enabled: true })
    const row = getSystemConfig('model_fallback_chain')
    expect(row).toBeUndefined()
    // readModelFallbackConfig() still returns a usable chain (computed on
    // the fly each time) -- the API contract for GET/the PUT response is
    // unaffected, only the underlying system_config row is.
    expect(readModelFallbackConfig().chain).toEqual(defaultChainForInstall())
  })

  it('an enabled-only write does not touch a PREVIOUSLY explicit chain either', async () => {
    const custom = ['modelA', 'modelB']
    await writeModelFallbackConfig({ chain: custom })
    await writeModelFallbackConfig({ enabled: true })
    expect(readModelFallbackConfig().chain).toEqual(custom)
  })

  it('a revertAfterMinutes-only write does not create the enabled or chain rows', async () => {
    await writeModelFallbackConfig({ revertAfterMinutes: 30 })
    expect(getSystemConfig('model_fallback_enabled')).toBeUndefined()
    expect(getSystemConfig('model_fallback_chain')).toBeUndefined()
  })

  it('a full write (all three fields) still persists all three -- the UI, which always sends the full object, keeps working exactly as before', async () => {
    await writeModelFallbackConfig({ enabled: true, chain: [...DEFAULT_MODEL_CHAIN], revertAfterMinutes: 60 })
    expect(getSystemConfig('model_fallback_enabled')?.value).toBe('1')
    expect(getSystemConfig('model_fallback_chain')).toBeDefined()
    expect(getSystemConfig('model_fallback_revert_after_minutes')?.value).toBe('60')
  })

  it('the returned (in-memory) config is still fully merged even when the chain write was skipped', async () => {
    const saved = await writeModelFallbackConfig({ enabled: true })
    expect(saved.chain).toEqual(defaultChainForInstall())
    expect(saved.enabled).toBe(true)
  })
})
