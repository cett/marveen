import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PRODUCT, parseProduct } from '../product.js'

const ROOT = join(import.meta.dirname, '..', '..')
const GOOD = { displayName: 'Product A', repoUrl: 'https://github.com/owner-a/repo-a' }

describe('product.json', () => {
  it('is what PRODUCT holds', () => {
    const onDisk = JSON.parse(readFileSync(join(ROOT, 'product.json'), 'utf8')) as unknown
    expect(PRODUCT).toEqual(onDisk)
  })

  // Installers read the file without TypeScript, so nothing may sit in it that only the reader would drop.
  it('holds exactly the two keys', () => {
    const onDisk = JSON.parse(readFileSync(join(ROOT, 'product.json'), 'utf8')) as Record<string, unknown>
    expect(Object.keys(onDisk).sort()).toEqual(['displayName', 'repoUrl'])
  })

  it('is read although node:fs is mocked', async () => {
    vi.resetModules()
    vi.doMock('node:fs', () => ({ readFileSync: () => { throw new Error('mocked') } }))
    try {
      const fresh = await import('../product.js')
      expect(fresh.PRODUCT).toEqual(PRODUCT)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })
})

describe('parseProduct', () => {
  it('returns the two fields and nothing else', () => {
    expect(parseProduct({ ...GOOD, extra: 1 })).toEqual(GOOD)
  })

  it('keeps inner spaces and non-ASCII letters of the name', () => {
    expect(parseProduct({ ...GOOD, displayName: 'Árvíz Product 2' }).displayName).toBe('Árvíz Product 2')
  })

  it.each([
    ['missing', undefined],
    ['not a string', 7],
    ['empty', ''],
    ['only spaces', '   '],
    ['padded', ' Product A '],
    ['two lines', 'Product\nOTHER_KEY=1'],
    ['with a tab', 'Product\tA'],
    ['with a NUL', 'Product\u0000'],
  ])('refuses a displayName that is %s', (_case, displayName) => {
    expect(() => parseProduct({ ...GOOD, displayName })).toThrow(/displayName/)
  })

  it.each([
    ['missing', undefined],
    ['not a string', 7],
    ['plain http', 'http://github.com/owner-a/repo-a'],
    ['another host', 'https://example.com/owner-a/repo-a'],
    ['a look-alike host', 'https://github.com.example.com/owner-a/repo-a'],
    ['without a repository', 'https://github.com/owner-a'],
    ['with a trailing slash', 'https://github.com/owner-a/repo-a/'],
    ['a clone URL', 'https://github.com/owner-a/repo-a.git'],
    ['with a query', 'https://github.com/owner-a/repo-a?x=1'],
    ['followed by a second line', 'https://github.com/owner-a/repo-a\nx'],
  ])('refuses a repoUrl that is %s', (_case, repoUrl) => {
    expect(() => parseProduct({ ...GOOD, repoUrl })).toThrow(/repoUrl/)
  })

  it.each([['null', null], ['a string', 'x'], ['a list', []]])('refuses %s as the whole file', (_case, raw) => {
    expect(() => parseProduct(raw)).toThrow(/product\.json/)
  })
})
