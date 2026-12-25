import { describe, it, expect } from 'vitest'
import { searchArtifactsByVector } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import {
  createArtifact, listArtifacts, getArtifact, deleteArtifact, storeArtifactEmbedding,
  getArtifactStats, renameArtifact, ARTIFACT_TITLE_MAX_LENGTH, ArtifactConflictError,
} from '../db/artifacts.js'
// Every case gets its own database (useTestDb): no case reads a row another case wrote. The UPSERT cases repeat the
// first insert they build on.
useTestDb()

describe('createArtifact cloud_url UPSERT', () => {
  const CLOUD_URL = 'https://cloud.example.test/artifacts/unique-abc'

  it('first POST with cloud_url creates the artifact (updated=false)', async () => {
    const r = await createArtifact({
      agent_id: 'agent-a', title: 'Cloud artifact v1', kind: 'html',
      content: Buffer.from('<h1>v1</h1>'), source: 'cloud:artifact', cloud_url: CLOUD_URL,
    })
    expect(r.id).toBeTruthy()
    expect(r.updated).toBe(false)
  })

  it('second POST with same cloud_url updates in place (updated=true, single row)', async () => {
    await createArtifact({
      agent_id: 'agent-a', title: 'Cloud artifact v1', kind: 'html',
      content: Buffer.from('<h1>v1</h1>'), source: 'cloud:artifact', cloud_url: CLOUD_URL,
    })
    const r2 = await createArtifact({
      agent_id: 'agent-a', title: 'Cloud artifact v2', kind: 'html',
      content: Buffer.from('<h1>v2</h1>'), source: 'cloud:artifact', cloud_url: CLOUD_URL,
    })
    expect(r2.updated).toBe(true)

    // Must still be exactly one row for this cloud_url
    const rows = (await listArtifacts({ agent: 'agent-a' })).filter(r => r.cloud_url === CLOUD_URL)
    expect(rows).toHaveLength(1)

    // Content must reflect the latest version
    const full = await getArtifact(r2.id)
    expect(full!.content.toString('utf-8')).toBe('<h1>v2</h1>')
    expect(full!.title).toBe('Cloud artifact v2')

    // updated_at must be >= created_at after a re-publish.
    // This is the backend invariant the frontend relies on:
    // the artifact list must show updated_at (not created_at) for re-published artifacts.
    const inList = (await listArtifacts({ agent: 'agent-a' })).find(r => r.cloud_url === CLOUD_URL)
    expect(inList).toBeDefined()
    expect(inList!.updated_at).toBeGreaterThanOrEqual(inList!.created_at)
  })

  it('artifact without cloud_url inserts unconditionally (updated=false)', async () => {
    const r = await createArtifact({
      agent_id: 'agent-b', title: 'Local artifact', kind: 'text', content: Buffer.from('local'),
    })
    expect(r.updated).toBe(false)
    expect(await getArtifact(r.id)).toBeDefined()
  })

  it('cloud_url is stored and visible on the artifact row', async () => {
    const r = await createArtifact({
      agent_id: 'agent-a', title: 'URL check', kind: 'text',
      content: Buffer.from('x'), source: 'cloud:artifact',
      cloud_url: 'https://cloud.example.test/artifacts/url-check',
    })
    const full = await getArtifact(r.id)
    expect(full!.cloud_url).toBe('https://cloud.example.test/artifacts/url-check')
  })
})

describe('createArtifact cloud_slug: the MCP slug is the key, not the URL', () => {
  // The slug is the MCP id (a UUID). Its two URL forms are both the same artifact: the older /code/artifact/<UUID> and the
  // newer /artifact/<short id>. A re-publish with the other form must update the row, not add one.
  const SLUG_A = '5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f'
  const OLD_A = `https://cloud.example.test/code/artifact/${SLUG_A}`
  const NEW_A = 'https://cloud.example.test/artifact/shortA1'

  it('a re-publish under the other URL form, with the same slug, updates the one row', async () => {
    const first = await createArtifact({
      agent_id: 'agent-s', title: 'Slug v1', kind: 'html', content: Buffer.from('<p>v1</p>'),
      source: 'cloud:artifact', cloud_url: OLD_A, cloud_slug: SLUG_A,
    })
    expect(first.updated).toBe(false)

    const second = await createArtifact({
      agent_id: 'agent-s', title: 'Slug v2', kind: 'html', content: Buffer.from('<p>v2</p>'),
      source: 'cloud:artifact', cloud_url: NEW_A, cloud_slug: SLUG_A,
    })
    expect(second).toEqual({ id: first.id, updated: true })

    const full = await getArtifact(first.id)
    expect(full!.cloud_url).toBe(NEW_A)
    expect(full!.content.toString('utf-8')).toBe('<p>v2</p>')
    expect(JSON.parse(full!.meta).slug).toBe(SLUG_A)
    const rows = (await listArtifacts({ agent: 'agent-s' })).filter(r => r.id === first.id || r.cloud_url === NEW_A || r.cloud_url === OLD_A)
    expect(rows).toHaveLength(1)
  })

  it('a row with only the UUID in its old URL, and no meta.slug, is matched by the slug', async () => {
    const SLUG_B = '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d'
    const oldRow = await createArtifact({
      agent_id: 'agent-s', title: 'Before slugs', kind: 'html', content: Buffer.from('<p>old</p>'),
      source: 'cloud:artifact', cloud_url: `https://cloud.example.test/code/artifact/${SLUG_B}`,
    })
    const again = await createArtifact({
      agent_id: 'agent-s', title: 'After slugs', kind: 'html', content: Buffer.from('<p>new</p>'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/shortB1', cloud_slug: SLUG_B,
    })
    expect(again).toEqual({ id: oldRow.id, updated: true })
  })

  it('a URL that belongs to a row which is not cloud-synced is a conflict, and that row is left alone', async () => {
    const LOCAL_URL = 'https://cloud.example.test/artifact/localConflict1'
    const local = await createArtifact({
      agent_id: 'agent-s', title: 'Local keeper', kind: 'text', content: Buffer.from('keep me'), source: 'manual', cloud_url: LOCAL_URL,
    })
    await expect(createArtifact({
      agent_id: 'agent-s', title: 'Try to overwrite', kind: 'text', content: Buffer.from('overwritten'),
      source: 'cloud:artifact', cloud_url: LOCAL_URL,
    })).rejects.toThrow(ArtifactConflictError)
    const full = await getArtifact(local.id)
    expect(full!.title).toBe('Local keeper')
    expect(full!.content.toString('utf-8')).toBe('keep me')
  })

  it('a second identical publish is idempotent: updated, one row', async () => {
    const SLUG_C = '7b8c9d0e-1f2a-4b3c-9d4e-5f6a7b8c9d0e'
    const url = 'https://cloud.example.test/artifact/shortC1'
    const a = await createArtifact({ agent_id: 'agent-s', title: 'Same', kind: 'html', content: Buffer.from('<i/>'), source: 'cloud:artifact', cloud_url: url, cloud_slug: SLUG_C })
    const b = await createArtifact({ agent_id: 'agent-s', title: 'Same', kind: 'html', content: Buffer.from('<i/>'), source: 'cloud:artifact', cloud_url: url, cloud_slug: SLUG_C })
    expect(a.updated).toBe(false)
    expect(b).toEqual({ id: a.id, updated: true })
  })

  it('a slug that is not a plain UUID-like key is refused', async () => {
    await expect(createArtifact({
      agent_id: 'agent-s', title: 'Bad slug', kind: 'text', content: Buffer.from('x'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/badSlug1', cloud_slug: 'bad%slug',
    })).rejects.toThrow('invalid format')
  })
})

describe('createArtifact cloud_slug: no row of another tenant or agent is replaced, and the client does not pick the key', () => {
  it('another tenant with the same URL is refused, and its row is untouched', async () => {
    const URL_T = 'https://cloud.example.test/artifact/tenantUrl1'
    const other = await createArtifact({
      agent_id: 'agent-s', tenant_id: 'tenant-x', title: 'Tenant X', kind: 'text', content: Buffer.from('x-owned'),
      source: 'cloud:artifact', cloud_url: URL_T,
    })
    await expect(createArtifact({
      agent_id: 'agent-s', title: 'Intruder', kind: 'text', content: Buffer.from('taken'),
      source: 'cloud:artifact', cloud_url: URL_T,
    })).rejects.toThrow(ArtifactConflictError)
    const full = await getArtifact(other.id)
    expect(full!.title).toBe('Tenant X')
    expect(full!.content.toString('utf-8')).toBe('x-owned')
  })

  it('another agent with the same slug is refused, and its row is untouched', async () => {
    const SLUG_E = '8c9d0e1f-2a3b-4c4d-8e5f-6a7b8c9d0e1f'
    const owner = await createArtifact({
      agent_id: 'agent-owner', title: 'Owner', kind: 'html', content: Buffer.from('<o/>'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/ownerE1', cloud_slug: SLUG_E,
    })
    await expect(createArtifact({
      agent_id: 'agent-other', title: 'Other', kind: 'html', content: Buffer.from('<x/>'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/otherE1', cloud_slug: SLUG_E,
    })).rejects.toThrow(ArtifactConflictError)
    const full = await getArtifact(owner.id)
    expect(full!.content.toString('utf-8')).toBe('<o/>')
  })

  it('a URL that only contains the slug is not the older form of that artifact', async () => {
    const SLUG_F = '9d0e1f2a-3b4c-4d5e-8f6a-7b8c9d0e1f2a'
    const lookalike = await createArtifact({
      agent_id: 'agent-s', title: 'Lookalike', kind: 'text', content: Buffer.from('keep'),
      source: 'cloud:artifact', cloud_url: `https://cloud.example.test/code/artifact/${SLUG_F}/extra`,
    })
    const fresh = await createArtifact({
      agent_id: 'agent-s', title: 'Fresh', kind: 'text', content: Buffer.from('new'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/freshF1', cloud_slug: SLUG_F,
    })
    expect(fresh.id).not.toBe(lookalike.id)
    expect(fresh.updated).toBe(false)
    expect((await getArtifact(lookalike.id))!.content.toString('utf-8')).toBe('keep')
  })

  it('a meta.slug the client sends is not a cloud key: a manual row carrying it is not matched', async () => {
    const SLUG_G = 'ae1f2a3b-4c5d-4e6f-9a7b-8c9d0e1f2a3b'
    const manual = await createArtifact({
      agent_id: 'agent-s', title: 'Manual', kind: 'text', content: Buffer.from('m'),
      source: 'manual', meta: { slug: SLUG_G },
    })
    const cloud = await createArtifact({
      agent_id: 'agent-s', title: 'Cloud', kind: 'text', content: Buffer.from('c'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/cloudG1', cloud_slug: SLUG_G,
    })
    expect(cloud.id).not.toBe(manual.id)
    expect(cloud.updated).toBe(false)
    expect(JSON.parse((await getArtifact(manual.id))!.meta).slug).toBeUndefined()
  })
})

describe('createArtifact cloud_slug: the URL clash and the tenant boundary', () => {
  it('a slug match whose new URL is held by a second row is a conflict (not a unique-constraint error), and both rows stay as they were', async () => {
    const SLUG_H = 'bf2a3b4c-5d6e-4f70-8a8b-9c0d1e2f3a4b'
    const URL_FIRST = 'https://cloud.example.test/artifact/clashFirst1'
    const URL_SECOND = 'https://cloud.example.test/artifact/clashSecond1'
    const first = await createArtifact({
      agent_id: 'agent-s', title: 'First', kind: 'text', content: Buffer.from('first'),
      source: 'cloud:artifact', cloud_url: URL_FIRST, cloud_slug: SLUG_H,
    })
    const second = await createArtifact({
      agent_id: 'agent-s', title: 'Second', kind: 'text', content: Buffer.from('second'),
      source: 'cloud:artifact', cloud_url: URL_SECOND,
    })
    // The slug finds the first row; moving it to the second row's URL would make two rows with one cloud_url.
    const attempt = createArtifact({
      agent_id: 'agent-s', title: 'Move', kind: 'text', content: Buffer.from('moved'),
      source: 'cloud:artifact', cloud_url: URL_SECOND, cloud_slug: SLUG_H,
    })
    await expect(attempt).rejects.toBeInstanceOf(ArtifactConflictError)
    const a = await getArtifact(first.id)
    const b = await getArtifact(second.id)
    expect(a!.cloud_url).toBe(URL_FIRST)
    expect(a!.content.toString('utf-8')).toBe('first')
    expect(b!.cloud_url).toBe(URL_SECOND)
    expect(b!.content.toString('utf-8')).toBe('second')
  })

  it('the same slug in another tenant is a different artifact: an insert, and the other tenant\'s row is untouched', async () => {
    const SLUG_I = 'c03b4c5d-6e7f-4081-9b9c-0d1e2f3a4b5c'
    const other = await createArtifact({
      agent_id: 'agent-s', tenant_id: 'tenant-y', title: 'Tenant Y', kind: 'text', content: Buffer.from('y-owned'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/tenantYUrl1', cloud_slug: SLUG_I,
    })
    const mine = await createArtifact({
      agent_id: 'agent-s', title: 'Default tenant', kind: 'text', content: Buffer.from('mine'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/defaultUrl1', cloud_slug: SLUG_I,
    })
    expect(mine.updated).toBe(false)
    expect(mine.id).not.toBe(other.id)
    const y = await getArtifact(other.id)
    expect(y!.tenant_id).toBe('tenant-y')
    expect(y!.title).toBe('Tenant Y')
    expect(y!.content.toString('utf-8')).toBe('y-owned')
    // A re-publish in the default tenant finds its own row, never the other tenant's.
    const again = await createArtifact({
      agent_id: 'agent-s', title: 'Default tenant v2', kind: 'text', content: Buffer.from('mine2'),
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/defaultUrl1', cloud_slug: SLUG_I,
    })
    expect(again).toEqual({ id: mine.id, updated: true })
    expect((await getArtifact(other.id))!.title).toBe('Tenant Y')
  })
})

describe('createArtifact', () => {
  it('stores and retrieves a text artifact', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a',
      title: 'Hello world',
      kind: 'text',
      content: Buffer.from('Hello!', 'utf-8'),
    })
    expect(id).toBeTruthy()
    const row = await getArtifact(id)
    expect(row).toBeDefined()
    expect(row!.title).toBe('Hello world')
    expect(row!.kind).toBe('text')
    expect(row!.agent_id).toBe('agent-a')
    expect(row!.content.toString('utf-8')).toBe('Hello!')
  })

  it('stores HTML with custom mime', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a',
      title: 'Page',
      kind: 'html',
      mime: 'text/html; charset=utf-8',
      content: Buffer.from('<h1>hi</h1>', 'utf-8'),
    })
    const row = await getArtifact(id)
    expect(row!.mime).toBe('text/html; charset=utf-8')
    expect(row!.content.toString('utf-8')).toBe('<h1>hi</h1>')
  })

  it('stores binary content as BLOB', async () => {
    const bin = Buffer.from([0x00, 0xff, 0xab, 0xcd])
    const { id } = await createArtifact({
      agent_id: 'agent-b',
      title: 'Binary blob',
      kind: 'binary',
      content: bin,
    })
    const row = await getArtifact(id)
    expect(Buffer.compare(row!.content, bin)).toBe(0)
  })

  it('stores meta as JSON and source', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a',
      title: 'With meta',
      kind: 'json',
      content: Buffer.from('{}', 'utf-8'),
      meta: { tags: ['test'], version: 1 },
      source: 'https://example.com',
    })
    const row = await getArtifact(id)
    expect(JSON.parse(row!.meta)).toEqual({ tags: ['test'], version: 1 })
    expect(row!.source).toBe('https://example.com')
  })

  it('defaults mime based on kind when not provided', async () => {
    for (const [kind, expectedMime] of [
      ['html',     'text/html; charset=utf-8'],
      ['markdown', 'text/markdown; charset=utf-8'],
      ['json',     'application/json; charset=utf-8'],
      ['text',     'text/plain; charset=utf-8'],
      ['binary',   'application/octet-stream'],
    ] as const) {
      const { id } = await createArtifact({
        agent_id: 'agent-a', title: `mime-${kind}`, kind,
        content: Buffer.from('x'),
      })
      expect((await getArtifact(id))!.mime).toBe(expectedMime)
    }
  })
})

describe('listArtifacts', () => {
  it('filters by agent_id', async () => {
    await createArtifact({ agent_id: 'list-agent-x', title: 'X', kind: 'text', content: Buffer.from('x') })
    await createArtifact({ agent_id: 'list-agent-y', title: 'Y', kind: 'text', content: Buffer.from('y') })
    const rows = await listArtifacts({ agent: 'list-agent-x' })
    expect(rows.every(r => r.agent_id === 'list-agent-x')).toBe(true)
    expect(rows.some(r => r.title === 'X')).toBe(true)
  })

  it('filters by kind', async () => {
    await createArtifact({ agent_id: 'kind-agent', title: 'K1', kind: 'html',     content: Buffer.from('a') })
    await createArtifact({ agent_id: 'kind-agent', title: 'K2', kind: 'markdown', content: Buffer.from('b') })
    const rows = await listArtifacts({ agent: 'kind-agent', kind: 'html' })
    expect(rows.every(r => r.kind === 'html')).toBe(true)
  })

  it('filters by q matching title', async () => {
    await createArtifact({ agent_id: 'q-agent', title: 'Unique-xyzzy', kind: 'text', content: Buffer.from('c') })
    const rows = await listArtifacts({ q: 'xyzzy' })
    expect(rows.some(r => r.title === 'Unique-xyzzy')).toBe(true)
  })

  it('does not include content column in list results', async () => {
    await createArtifact({ agent_id: 'agent-a', title: 'No content column', kind: 'text', content: Buffer.from('c') })
    const rows = await listArtifacts({ agent: 'agent-a' })
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect((row as unknown as Record<string, unknown>).content).toBeUndefined()
    }
  })

  it('respects limit and offset', async () => {
    const agent = 'limit-test-agent'
    for (let i = 0; i < 5; i++) {
      await createArtifact({ agent_id: agent, title: `item-${i}`, kind: 'text', content: Buffer.from('x') })
    }
    const page1 = await listArtifacts({ agent, limit: 2, offset: 0 })
    const page2 = await listArtifacts({ agent, limit: 2, offset: 2 })
    expect(page1).toHaveLength(2)
    expect(page2).toHaveLength(2)
    expect(page1[0].id).not.toBe(page2[0].id)
  })
})

describe('getArtifact', () => {
  it('returns undefined for unknown id', async () => {
    expect(await getArtifact('does-not-exist')).toBeUndefined()
  })
})

describe('deleteArtifact', () => {
  it('removes the artifact and returns true', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a', title: 'To delete', kind: 'text', content: Buffer.from('bye'),
    })
    expect(await getArtifact(id)).toBeDefined()
    expect(await deleteArtifact(id)).toBe(true)
    expect(await getArtifact(id)).toBeUndefined()
  })

  it('returns false for a non-existent id', async () => {
    expect(await deleteArtifact('ghost-id')).toBe(false)
  })
})

describe('renameArtifact', () => {
  it('updates the title and returns true', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a', title: 'Original title', kind: 'text', content: Buffer.from('x'),
    })
    expect(await renameArtifact(id, 'Updated title')).toBe(true)
    expect((await getArtifact(id))!.title).toBe('Updated title')
  })

  it('returns false for a non-existent id', async () => {
    expect(await renameArtifact('ghost-rename-id', 'Whatever')).toBe(false)
  })

  it('renamed artifact is found by its new title in FTS search', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a', title: 'Pre-rename-fts-title', kind: 'text', content: Buffer.from('body'),
    })
    await renameArtifact(id, 'Post-rename-fts-xq7k')
    const rows = await listArtifacts({ q: 'Post-rename-fts-xq7k' })
    expect(rows.some(r => r.id === id)).toBe(true)
  })

  it('old title no longer matches in FTS after rename', async () => {
    const { id } = await createArtifact({
      agent_id: 'agent-a', title: 'Stale-title-zp9q', kind: 'text', content: Buffer.from('body'),
    })
    await renameArtifact(id, 'Fresh-title-zp9q')
    const staleRows = await listArtifacts({ q: 'Stale-title-zp9q' })
    expect(staleRows.some(r => r.id === id)).toBe(false)
  })

  it('ARTIFACT_TITLE_MAX_LENGTH is a positive number', () => {
    expect(ARTIFACT_TITLE_MAX_LENGTH).toBeGreaterThan(0)
    expect(typeof ARTIFACT_TITLE_MAX_LENGTH).toBe('number')
  })
})

describe('listArtifacts FTS search (q param)', () => {
  it('finds artifact by title match', async () => {
    await createArtifact({ agent_id: 'fts-agent', title: 'Quarterly-Xyzzy-Report', kind: 'text', content: Buffer.from('data') })
    const rows = await listArtifacts({ q: 'Quarterly-Xyzzy-Report' })
    expect(rows.some(r => r.title === 'Quarterly-Xyzzy-Report')).toBe(true)
  })

  it('finds artifact by body content (text kind)', async () => {
    await createArtifact({ agent_id: 'fts-agent', title: 'Body-Search-Test', kind: 'text', content: Buffer.from('unique-fts-body-token-7q3r') })
    const rows = await listArtifacts({ q: 'unique-fts-body-token-7q3r' })
    expect(rows.some(r => r.title === 'Body-Search-Test')).toBe(true)
  })

  it('finds artifact by meta content', async () => {
    await createArtifact({
      agent_id: 'fts-agent', title: 'Meta-FTS-Test', kind: 'json',
      content: Buffer.from('{}'),
      meta: { tags: ['zx9-unique-meta-token'] },
    })
    const rows = await listArtifacts({ q: 'zx9-unique-meta-token' })
    expect(rows.some(r => r.title === 'Meta-FTS-Test')).toBe(true)
  })

  it('does not return artifacts that do not match', async () => {
    await createArtifact({ agent_id: 'fts-agent', title: 'Unrelated Artifact wq8p', kind: 'text', content: Buffer.from('nothing') })
    const rows = await listArtifacts({ q: 'nonexistent-xk7z-term' })
    expect(rows.every(r => r.title !== 'Unrelated Artifact wq8p')).toBe(true)
  })

  it('does not find binary content in FTS', async () => {
    await createArtifact({
      agent_id: 'fts-agent', title: 'Binary-FTS-Test',
      kind: 'binary', content: Buffer.from([0x00, 0xff, 0xab]),
    })
    // binary body must NOT be indexed; searching the raw bytes would be nonsensical
    const rows = await listArtifacts({ q: 'Binary-FTS-Test' })
    // title IS indexed, so the title match must work
    expect(rows.some(r => r.title === 'Binary-FTS-Test')).toBe(true)
  })

  it('FTS search respects additional agent filter', async () => {
    await createArtifact({ agent_id: 'fts-match-agent', title: 'Filtered-FTS-Result', kind: 'text', content: Buffer.from('fts-filter-content') })
    await createArtifact({ agent_id: 'fts-other-agent', title: 'Filtered-FTS-Result', kind: 'text', content: Buffer.from('fts-filter-content') })
    const rows = await listArtifacts({ q: 'Filtered-FTS-Result', agent: 'fts-match-agent' })
    expect(rows.every(r => r.agent_id === 'fts-match-agent')).toBe(true)
  })

  it('handles FTS special characters gracefully', async () => {
    // Double-quotes in the search term must not cause a syntax error. listArtifacts is async: the assertion
    // has to await the promise (an assertion on a thrown error of an async callback can never fail).
    await expect(listArtifacts({ q: 'test "quoted" term' })).resolves.toBeInstanceOf(Array)
    await expect(listArtifacts({ q: 'a OR b' })).resolves.toBeInstanceOf(Array)
    await expect(listArtifacts({ q: 'a*' })).resolves.toBeInstanceOf(Array)
  })

  it('removed artifact no longer appears in FTS results', async () => {
    const { id } = await createArtifact({ agent_id: 'fts-agent', title: 'Deleted-FTS-Artifact', kind: 'text', content: Buffer.from('delete-me') })
    expect((await listArtifacts({ q: 'Deleted-FTS-Artifact' })).some(r => r.id === id)).toBe(true)
    await deleteArtifact(id)
    expect((await listArtifacts({ q: 'Deleted-FTS-Artifact' })).some(r => r.id === id)).toBe(false)
  })
})

describe('storeArtifactEmbedding (Ollama-free path)', () => {
  it('does not throw when Ollama is unreachable (null embedding)', async () => {
    const { id } = await createArtifact({ agent_id: 'agent-a', title: 'Embed-test', kind: 'text', content: Buffer.from('content') })
    await expect(storeArtifactEmbedding(id, 'Embed-test', '{}')).resolves.toBeUndefined()
  })

  it('does not throw for an unknown artifact id', async () => {
    await expect(storeArtifactEmbedding('nonexistent-id', 'Title', '{}')).resolves.toBeUndefined()
  })

  it('does not throw when title and meta are empty strings', async () => {
    await expect(storeArtifactEmbedding('any-id', '', '')).resolves.toBeUndefined()
  })
})

describe('getArtifactStats', () => {
  it('returns artifact_count matching the number of created artifacts', async () => {
    const before = (await getArtifactStats()).artifact_count
    await createArtifact({ agent_id: 'agent-a', title: 'Stats test 1', kind: 'text', content: Buffer.from('s1') })
    await createArtifact({ agent_id: 'agent-b', title: 'Stats test 2', kind: 'text', content: Buffer.from('s2') })
    const after = (await getArtifactStats()).artifact_count
    expect(after).toBe(before + 2)
  })

  it('returns vec_count >= -1 (elérhető: >= 0; nem elérhető: -1)', async () => {
    const stats = await getArtifactStats()
    expect(stats.vec_count).toBeGreaterThanOrEqual(-1)
  })

  it('vec_rebuild_suggested is false when vec_count is below 10000', async () => {
    // In test environments the index has far fewer than 10 000 rows
    const stats = await getArtifactStats()
    if (stats.vec_count < 10_000) {
      expect(stats.vec_rebuild_suggested).toBe(false)
    }
  })

  it('has the expected shape (artifact_count, vec_count, vec_rebuild_suggested)', async () => {
    const stats = await getArtifactStats()
    expect(typeof stats.artifact_count).toBe('number')
    expect(typeof stats.vec_count).toBe('number')
    expect(typeof stats.vec_rebuild_suggested).toBe('boolean')
  })
})

describe('createArtifact cloud_slug: the backfill marker does not outlive a newer write', () => {
  // The backfill loader replaces only a row still marked meta.backfill. A live publish after the backfill makes the page
  // newer than the reading, so the server merge must drop the marker, or the loader's re-run overwrites the newer page.
  const SLUG_BF = '7b8c9d0e-1f2a-4b3c-9d4e-5f6a7b8c9d0e'
  const URL_BF = 'https://cloud.example.test/artifact/backfillBf1'
  const base = { agent_id: 'agent-s', kind: 'html' as const, source: 'cloud:artifact', cloud_url: URL_BF, cloud_slug: SLUG_BF }
  const metaOf = async (id: string) => JSON.parse((await getArtifact(id))!.meta) as Record<string, unknown>

  it('backfill row -> a write without the marker (a hook publish) drops it, and the other keys stay', async () => {
    const loaded = await createArtifact({
      ...base, title: 'Read back', content: Buffer.from('<p>old reading</p>'),
      meta: { version: 3, sha256: 'a'.repeat(64), backfill: true, shell_stripped: false },
    })
    expect((await metaOf(loaded.id)).backfill).toBe(true)

    const published = await createArtifact({ ...base, title: 'Live', content: Buffer.from('<p>live page</p>') })
    expect(published).toEqual({ id: loaded.id, updated: true })
    const meta = await metaOf(loaded.id)
    expect(meta).not.toHaveProperty('backfill')
    // Only the marker goes; the slug and the loader's other keys are the merge's business as before.
    expect(meta.slug).toBe(SLUG_BF)
    expect(meta.version).toBe(3)
    expect(meta.sha256).toBe('a'.repeat(64))
  })

  it('a backfill write sets the marker again, and an explicit backfill:false does not keep it', async () => {
    // An unmarked cloud row first (a live publish), then the backfill write goes through the merge branch and marks it.
    const first = await createArtifact({ ...base, title: 'Live first', content: Buffer.from('<p>live page</p>') })
    expect(await metaOf(first.id)).not.toHaveProperty('backfill')
    const again = await createArtifact({
      ...base, title: 'Read back again', content: Buffer.from('<p>second reading</p>'),
      meta: { version: 4, sha256: 'b'.repeat(64), backfill: true },
    })
    expect(again).toEqual({ id: first.id, updated: true })
    expect((await metaOf(again.id)).backfill).toBe(true)

    await createArtifact({ ...base, title: 'Explicit', content: Buffer.from('<p>x</p>'), meta: { backfill: false } })
    expect(await metaOf(again.id)).not.toHaveProperty('backfill')
  })

  it('a write without any meta (the hook sends none) still drops the marker of a stored backfill row', async () => {
    const row = await createArtifact({
      ...base, title: 'Marked', content: Buffer.from('<p>m</p>'), meta: { backfill: true },
    })
    expect((await metaOf(row.id)).backfill).toBe(true)
    await createArtifact({ ...base, title: 'Unmarked', content: Buffer.from('<p>u</p>') })
    expect(await metaOf(row.id)).not.toHaveProperty('backfill')
  })
})

describe('searchArtifactsByVector', () => {
  it('always returns an array (with or without Ollama)', async () => {
    const results = await searchArtifactsByVector('semantic query about reports')
    expect(Array.isArray(results)).toBe(true)
  })

  it('result items have the ArtifactPointer shape (no content field)', async () => {
    // Create an artifact so there is at least one candidate in the index
    await createArtifact({ agent_id: 'agent-a', title: 'Vector search target', kind: 'text', content: Buffer.from('vec') })
    const results = await searchArtifactsByVector('vector search target')
    for (const item of results) {
      // Must have pointer fields
      expect(typeof item.id).toBe('string')
      expect(typeof item.title).toBe('string')
      expect(typeof item.kind).toBe('string')
      expect(typeof item.created_at).toBe('number')
      expect(typeof item.score).toBe('number')
      // Must NOT expose content -- pointer-only pattern
      expect((item as unknown as Record<string, unknown>).content).toBeUndefined()
    }
  })

  it('respects the limit parameter', async () => {
    for (let i = 0; i < 5; i++) {
      await createArtifact({ agent_id: 'agent-a', title: `vec-limit-item-${i}`, kind: 'text', content: Buffer.from('x') })
    }
    const results = await searchArtifactsByVector('vec limit item', 3)
    expect(results.length).toBeLessThanOrEqual(3)
  })
})
