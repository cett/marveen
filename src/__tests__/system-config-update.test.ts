import { describe, it, expect } from 'vitest'
import { dbx, getSystemConfig, setSystemConfig, setSystemConfigMany, updateSystemConfig } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// updateSystemConfig / setSystemConfigMany (db/system-config.ts): the read-modify-write that cannot lose an
// update, and the multi-key write that lands as one unit. Runs on both engines (useTestDb).
//
// Cells that measured only the SQLite connection (BEGIN IMMEDIATE, the exec spies, the connection's inTransaction flag)
// are not ported. Their PostgreSQL counterparts are the overlapping and all-or-nothing cells below, which go through the
// lock and the rollback themselves. The boot twin setSystemConfigSync is a void on PostgreSQL: pg/sqlite-only-importers-pg.pg.test.ts
// ('the void twins return without a write and log one line each').
// reloadSystemConfigCache() reads the SQLite handle (no PostgreSQL path), so the cell that used it asserts on the rows
// alone, which does not need the reload.

useTestDb()

const append = (item: string) => (current: string | undefined): string =>
  JSON.stringify([...(current === undefined ? [] : (JSON.parse(current) as string[])), item])

async function dbValue(key: string): Promise<string | undefined> {
  return (await dbx.get<{ value: string }>('SELECT value FROM system_config WHERE key = ?', key))?.value
}

describe('updateSystemConfig', () => {
  it('two overlapping read-modify-writes both land (the second sees what the first wrote)', async () => {
    await Promise.all([updateSystemConfig('rmw', append('a')), updateSystemConfig('rmw', append('b'))])
    const stored = JSON.parse((await dbValue('rmw'))!) as string[]
    expect([...stored].sort()).toEqual(['a', 'b'])
    // ...and the cache a synchronous reader sees is the committed row, not the first writer's view.
    expect(JSON.parse(getSystemConfig('rmw')!.value)).toEqual(stored)
  })

  it('many overlapping calls on a key that does not exist yet lose none', async () => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f']
    await Promise.all(items.map((i) => updateSystemConfig('rmw_many', append(i))))
    expect((JSON.parse((await dbValue('rmw_many'))!) as string[]).sort()).toEqual(items)
  })

  it('reads the DATABASE, not the cache: a row written behind the cache is what mutate gets', async () => {
    await setSystemConfig('behind', '["seed"]')
    // A write the cache does not know about (another path wrote the table directly).
    await dbx.run("UPDATE system_config SET value = '[\"seed\",\"direct\"]' WHERE key = 'behind'")
    expect(JSON.parse(getSystemConfig('behind')!.value)).toEqual(['seed'])
    await updateSystemConfig('behind', append('next'))
    expect(JSON.parse((await dbValue('behind'))!)).toEqual(['seed', 'direct', 'next'])
  })

  it('mutate gets undefined for an absent key', async () => {
    const seen: Array<string | undefined> = []
    await updateSystemConfig('absent', (cur) => { seen.push(cur); return 'x' })
    expect(seen).toEqual([undefined])
    expect(await dbValue('absent')).toBe('x')
  })

  it('resolves true when it wrote', async () => {
    expect(await updateSystemConfig('w', () => 'v')).toBe(true)
  })

  it('returning undefined leaves the row alone: no write, no updated_at bump, resolves false', async () => {
    await setSystemConfig('keep', 'orig')
    await dbx.run("UPDATE system_config SET updated_at = 1000 WHERE key = 'keep'")
    expect(await updateSystemConfig('keep', () => undefined)).toBe(false)
    expect(await dbx.get<{ value: string; updated_at: number }>("SELECT value, updated_at FROM system_config WHERE key = 'keep'"))
      .toEqual({ value: 'orig', updated_at: 1000 })
    expect(await updateSystemConfig('never_written', () => undefined)).toBe(false)
    expect(await dbValue('never_written')).toBeUndefined()
  })

  it('the cache follows the commit: mutate still sees the old cached row, the resolved call the new one', async () => {
    await setSystemConfig('seq', 'old')
    let cachedDuringMutate: string | undefined
    const done = updateSystemConfig('seq', () => {
      cachedDuringMutate = getSystemConfig('seq')?.value
      return 'new'
    })
    await done
    expect(cachedDuringMutate).toBe('old')
    expect(getSystemConfig('seq')?.value).toBe('new')
  })

  it('a mutate that throws rejects, writes nothing, leaves the cache alone and does not wedge the lock', async () => {
    await setSystemConfig('boom', 'orig')
    await expect(updateSystemConfig('boom', () => { throw new Error('mutate failed') })).rejects.toThrow('mutate failed')
    expect(await dbValue('boom')).toBe('orig')
    expect(getSystemConfig('boom')?.value).toBe('orig')
    // the next writer still gets the lock
    await expect(updateSystemConfig('boom', () => 'after')).resolves.toBe(true)
    expect(await dbValue('boom')).toBe('after')
  })

  it('a failing write inside the transaction rolls the whole call back (NOT NULL violation)', async () => {
    await setSystemConfig('nn', 'orig')
    await expect(updateSystemConfig('nn', () => null as unknown as string)).rejects.toThrow()
    expect(await dbValue('nn')).toBe('orig')
    expect(getSystemConfig('nn')?.value).toBe('orig')
  })

  it('the source is recorded (default db, or the one given)', async () => {
    await updateSystemConfig('src_default', () => 'v')
    await updateSystemConfig('src_given', () => 'v', 'import')
    expect(getSystemConfig('src_default')?.source).toBe('db')
    expect(getSystemConfig('src_given')?.source).toBe('import')
  })
})

describe('setSystemConfigMany', () => {
  it('writes every key, and the cache shows all of them as soon as the call resolves', async () => {
    await setSystemConfigMany([['m1', 'one'], ['m2', 'two'], ['m3', 'three']], 'import')
    for (const [k, v] of [['m1', 'one'], ['m2', 'two'], ['m3', 'three']]) {
      expect(await dbValue(k!)).toBe(v)
      expect(getSystemConfig(k!)).toMatchObject({ value: v, source: 'import' })
    }
  })

  it('all or nothing: one failing entry rolls back the others (database and cache)', async () => {
    await setSystemConfig('m1', 'before')
    await expect(setSystemConfigMany([['m1', 'changed'], ['m2', 'new'], ['m3', null as unknown as string]])).rejects.toThrow()
    expect(await dbValue('m1')).toBe('before')
    expect(await dbValue('m2')).toBeUndefined()
    expect(getSystemConfig('m1')?.value).toBe('before')
    expect(getSystemConfig('m2')).toBeUndefined()
  })

  it('an empty list writes nothing', async () => {
    await setSystemConfig('empty_keep', 'orig')
    const snapshot = async () => JSON.stringify(await dbx.all<{ key: string; value: string; updated_at: number | string }>(
      'SELECT key, value, updated_at FROM system_config',
    ))
    const before = await snapshot()
    await setSystemConfigMany([])
    expect(await snapshot()).toBe(before)
  })

  it('overlapping groups and read-modify-writes do not lose each other', async () => {
    await Promise.all([
      setSystemConfigMany([['g1', 'a'], ['g2', 'b']]),
      updateSystemConfig('g3', append('x')),
      setSystemConfigMany([['g4', 'c']]),
      updateSystemConfig('g3', append('y')),
    ])
    expect([await dbValue('g1'), await dbValue('g2'), await dbValue('g4')]).toEqual(['a', 'b', 'c'])
    expect((JSON.parse((await dbValue('g3'))!) as string[]).sort()).toEqual(['x', 'y'])
  })
})
