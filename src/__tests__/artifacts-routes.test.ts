import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

// ── Mock the DB layer so the route test never touches SQLite ─────────────────

const mockCreate   = vi.fn()
const mockList     = vi.fn()
const mockCount    = vi.fn()
const mockGet      = vi.fn()
const mockDelete   = vi.fn()
const mockRename   = vi.fn()
const mockFindCloud = vi.fn()

vi.mock('../db/artifacts.js', () => ({
  ARTIFACT_KINDS: new Set(['html', 'markdown', 'json', 'text', 'binary']),
  ARTIFACT_TITLE_MAX_LENGTH: 250,
  CLOUD_SLUG_PATTERN: /^[A-Za-z0-9-]{8,64}$/,
  ArtifactConflictError: class ArtifactConflictError extends Error {},
  createArtifact:  (...a: unknown[]) => mockCreate(...a),
  findCloudArtifact: (...a: unknown[]) => mockFindCloud(...a),
  listArtifacts:   (...a: unknown[]) => mockList(...a),
  countArtifacts:  (...a: unknown[]) => mockCount(...a),
  getArtifact:     (...a: unknown[]) => mockGet(...a),
  deleteArtifact:  (...a: unknown[]) => mockDelete(...a),
  renameArtifact:  (...a: unknown[]) => mockRename(...a),
}))
vi.mock('../logger.js', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))

import { tryHandleArtifacts } from '../web/routes/artifacts.js'
import { signViewToken } from '../web/view-token.js'

// ── Test helpers ─────────────────────────────────────────────────────────────

interface MakeCtxOpts {
  role?: string
  tenantId?: string | null
  tokenAgentId?: string
}

function makeCtx(
  method: string,
  path: string,
  body?: object,
  opts: MakeCtxOpts = {},
): { ctx: RouteContext; out: { status: number; body: unknown; headers: Record<string, string> } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as unknown as NodeJS.EventEmitter & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = {}
  setImmediate(() => { (req as NodeJS.EventEmitter).emit('data', buf); (req as NodeJS.EventEmitter).emit('end') })
  const out = { status: 200, body: null as unknown, headers: {} as Record<string, string> }
  const res = {
    writeHead(s: number, h?: Record<string, string>) { out.status = s; if (h) Object.assign(out.headers, h) },
    setHeader(k: string, v: string) { out.headers[k] = v },
    end(b?: string | Buffer) {
      if (!b) return
      const str = Buffer.isBuffer(b) ? b.toString('utf-8') : b
      try { out.body = JSON.parse(str) } catch { out.body = str }
    },
  }
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url,
    role: opts.role ?? 'viewer',
    tenantId: opts.tenantId !== undefined ? opts.tenantId : 'tenant-a',
    tokenAgentId: opts.tokenAgentId,
  } as unknown as RouteContext
  return { ctx, out }
}

beforeEach(() => { vi.clearAllMocks() })

// ── POST /api/artifacts ───────────────────────────────────────────────────────

describe('POST /api/artifacts', () => {
  it('returns 400 when agent_id is missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/artifacts', { title: 'T', kind: 'text', content: 'hi' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('agent_id')
  })

  it('returns 400 when title is missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/artifacts', { agent_id: 'agent-a', kind: 'text', content: 'hi' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('title')
  })

  it('returns 400 for invalid kind', async () => {
    const { ctx, out } = makeCtx('POST', '/api/artifacts', { agent_id: 'agent-a', title: 'T', kind: 'word', content: 'x' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('invalid_value')
    expect((out.body as { error: string; field: string }).field).toBe('kind')
  })

  it('returns 400 when content is missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/artifacts', { agent_id: 'agent-a', title: 'T', kind: 'text' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('content')
  })

  it('calls createArtifact and returns 201 with id (new insert)', async () => {
    mockCreate.mockResolvedValue({ id: 'abc-123', updated: false })
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'My artifact', kind: 'html', content: '<h1>hi</h1>',
    }, { role: 'viewer', tenantId: 'tenant-a' })
    const handled = await tryHandleArtifacts(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(201)
    expect((out.body as { ok: boolean; id: string }).id).toBe('abc-123')
    expect(mockCreate).toHaveBeenCalledOnce()
    const call = mockCreate.mock.calls[0][0] as { agent_id: string; kind: string; content: Buffer; tenant_id: string }
    expect(call.agent_id).toBe('agent-a')
    expect(call.kind).toBe('html')
    expect(Buffer.isBuffer(call.content)).toBe(true)
    expect(call.content.toString('utf-8')).toBe('<h1>hi</h1>')
    expect(call.tenant_id).toBe('tenant-a')
  })

  it('non-admin: body tenant_id is silently overridden with caller tenant', async () => {
    mockCreate.mockResolvedValue({ id: 'x', updated: false })
    const { ctx } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'a', title: 'T', kind: 'text', content: 'hi', tenant_id: 'other-tenant',
    }, { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleArtifacts(ctx)
    const call = mockCreate.mock.calls[0][0] as { tenant_id: string }
    expect(call.tenant_id).toBe('my-tenant')
  })

  it('admin: body tenant_id is accepted as-is', async () => {
    mockCreate.mockResolvedValue({ id: 'x', updated: false })
    const { ctx } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'a', title: 'T', kind: 'text', content: 'hi', tenant_id: 'other-tenant',
    }, { role: 'admin', tenantId: null })
    await tryHandleArtifacts(ctx)
    const call = mockCreate.mock.calls[0][0] as { tenant_id: string }
    expect(call.tenant_id).toBe('other-tenant')
  })

  it('returns 200 when cloud_url UPSERT updates an existing artifact', async () => {
    mockCreate.mockResolvedValue({ id: 'existing-id', updated: true })
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'Cloud v2', kind: 'html', content: '<h1>v2</h1>',
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/art/1',
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { id: string }).id).toBe('existing-id')
    const call = mockCreate.mock.calls[0][0] as { cloud_url: string; source: string }
    expect(call.cloud_url).toBe('https://cloud.example.test/art/1')
    expect(call.source).toBe('cloud:artifact')
  })

  it('passes cloud_slug through with cloud_url', async () => {
    mockCreate.mockResolvedValue({ id: 'new-id', updated: false })
    const slug = '5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f'
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'Slugged', kind: 'html', content: '<p/>',
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/short1', cloud_slug: slug,
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(201)
    const call = mockCreate.mock.calls[0][0] as { cloud_slug: string }
    expect(call.cloud_slug).toBe(slug)
  })

  it('a slug that is not a plain key is a 400, and nothing is written', async () => {
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'Bad', kind: 'html', content: '<p/>',
      cloud_url: 'https://cloud.example.test/artifact/x', cloud_slug: 'bad%slug',
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { field: string }).field).toBe('cloud_slug')
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it.each([
    ['65 characters, one over the cap', 'a'.repeat(65), 400],
    ['7 characters, one under the floor', 'a'.repeat(7), 400],
    ['64 characters, the cap', 'a'.repeat(64), 201],
    ['8 characters, the floor', 'a'.repeat(8), 201],
  ])('the slug length bounds: %s', async (_label, slug, status) => {
    mockCreate.mockClear()
    mockCreate.mockResolvedValue({ id: 'new-id', updated: false })
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'Len', kind: 'html', content: '<p/>',
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/artifact/lenx', cloud_slug: slug,
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(status)
    if (status === 400) {
      expect((out.body as { field: string }).field).toBe('cloud_slug')
      expect(mockCreate).not.toHaveBeenCalled()
    } else {
      expect((mockCreate.mock.calls[0][0] as { cloud_slug: string }).cloud_slug).toBe(slug)
    }
  })

  it('a cloud_slug without a cloud_url is a 400', async () => {
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'No url', kind: 'html', content: '<p/>', cloud_slug: '5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f',
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { field: string }).field).toBe('cloud_url')
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('a conflict from the write is a 409 with error conflict, not a 500', async () => {
    const { ArtifactConflictError } = await import('../db/artifacts.js')
    mockCreate.mockRejectedValueOnce(new ArtifactConflictError('That cloud artifact is not cloud-synced, so it cannot be replaced'))
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'Clash', kind: 'html', content: '<p/>',
      source: 'cloud:artifact', cloud_url: 'https://cloud.example.test/art/clash',
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(409)
    expect((out.body as { error: string }).error).toBe('conflict')
  })

  describe('a fleet_agent token and a cloud artifact of another agent', () => {
    const CLOUD_URL = 'https://cloud.example.test/artifact/foreign1'
    const SLUG = '5f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f'
    const body = { agent_id: 'agent-a', title: 'Take over', kind: 'html', content: '<p/>', source: 'cloud:artifact', cloud_url: CLOUD_URL, cloud_slug: SLUG }

    it('is a 403 about the artifact (not about the agent id), looked up in the caller tenant, and nothing is written', async () => {
      mockFindCloud.mockResolvedValue({ id: 'row-1', agent_id: 'agent-b', tenant_id: 'tenant-a', source: 'cloud:artifact', cloud_url: CLOUD_URL, meta: '{}' })
      const { ctx, out } = makeCtx('POST', '/api/artifacts', body, { role: 'fleet_agent', tokenAgentId: 'agent-a' })
      await tryHandleArtifacts(ctx)
      expect(out.status).toBe(403)
      // The own-agent check passed (agent_id is the token's agent): this 403 is the owner check, whose hint names the artifact.
      expect((out.body as { hint: string }).hint).toContain('cloud artifact belongs to another agent')
      expect(mockFindCloud).toHaveBeenCalledWith('tenant-a', CLOUD_URL, SLUG)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('the same request on the caller\'s own cloud artifact goes through', async () => {
      mockFindCloud.mockResolvedValue({ id: 'row-2', agent_id: 'agent-a', tenant_id: 'tenant-a', source: 'cloud:artifact', cloud_url: CLOUD_URL, meta: '{}' })
      mockCreate.mockResolvedValue({ id: 'row-2', updated: true })
      const { ctx, out } = makeCtx('POST', '/api/artifacts', body, { role: 'fleet_agent', tokenAgentId: 'agent-a' })
      await tryHandleArtifacts(ctx)
      expect(out.status).toBe(200)
      expect(mockCreate).toHaveBeenCalledTimes(1)
    })

    it('a cloud URL nobody holds yet is a plain insert for the fleet_agent', async () => {
      mockFindCloud.mockResolvedValue(undefined)
      mockCreate.mockResolvedValue({ id: 'row-3', updated: false })
      const { ctx, out } = makeCtx('POST', '/api/artifacts', body, { role: 'fleet_agent', tokenAgentId: 'agent-a' })
      await tryHandleArtifacts(ctx)
      expect(out.status).toBe(201)
    })

    it('a fleet_agent naming another agent in the body is refused before the artifact lookup', async () => {
      const { ctx, out } = makeCtx('POST', '/api/artifacts', { ...body, agent_id: 'agent-b' }, { role: 'fleet_agent', tokenAgentId: 'agent-a' })
      await tryHandleArtifacts(ctx)
      expect(out.status).toBe(403)
      expect(mockFindCloud).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })
  })

  it('encodes binary content from base64', async () => {
    mockCreate.mockResolvedValue({ id: 'bin-1', updated: false })
    const raw = Buffer.from([0x00, 0xff])
    const { ctx, out } = makeCtx('POST', '/api/artifacts', {
      agent_id: 'agent-a', title: 'Bin', kind: 'binary', content: raw.toString('base64'),
    })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(201)
    const call = mockCreate.mock.calls[0][0] as { content: Buffer }
    expect(Buffer.compare(call.content, raw)).toBe(0)
  })
})

// ── GET /api/artifacts ────────────────────────────────────────────────────────

describe('GET /api/artifacts', () => {
  it('returns { items, total, offset, limit } from listArtifacts/countArtifacts', async () => {
    const rows = [{ id: '1', title: 'A', kind: 'text' }]
    mockList.mockResolvedValue(rows)
    mockCount.mockResolvedValue(1)
    const { ctx, out } = makeCtx('GET', '/api/artifacts?agent=agent-a&kind=text', undefined, { role: 'viewer', tenantId: 'tenant-a' })
    const handled = await tryHandleArtifacts(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ items: rows, total: 1, offset: 0, limit: 25 })
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ agent: 'agent-a', kind: 'text', tenant_id: 'tenant-a' }))
    expect(mockCount).toHaveBeenCalledWith(expect.objectContaining({ agent: 'agent-a', kind: 'text', tenant_id: 'tenant-a' }))
  })

  it('non-admin list scoped to caller tenant', async () => {
    mockList.mockResolvedValue([])
    mockCount.mockResolvedValue(0)
    const { ctx } = makeCtx('GET', '/api/artifacts', undefined, { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleArtifacts(ctx)
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 'my-tenant' }))
  })

  it('admin list without ?tenant= passes undefined tenant_id (all tenants)', async () => {
    mockList.mockResolvedValue([])
    mockCount.mockResolvedValue(0)
    const { ctx } = makeCtx('GET', '/api/artifacts', undefined, { role: 'admin', tenantId: null })
    await tryHandleArtifacts(ctx)
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: undefined }))
  })

  it('admin list with ?tenant= scopes to that tenant', async () => {
    mockList.mockResolvedValue([])
    mockCount.mockResolvedValue(0)
    const { ctx } = makeCtx('GET', '/api/artifacts?tenant=specific-tenant', undefined, { role: 'admin', tenantId: null })
    await tryHandleArtifacts(ctx)
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 'specific-tenant' }))
  })

  it('does not call createArtifact', async () => {
    mockList.mockResolvedValue([])
    mockCount.mockResolvedValue(0)
    const { ctx } = makeCtx('GET', '/api/artifacts')
    await tryHandleArtifacts(ctx)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('rejects an invalid limit with 400 invalid_value', async () => {
    const { ctx, out } = makeCtx('GET', '/api/artifacts?limit=abc')
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as any).error).toBe('invalid_value')
    expect(mockList).not.toHaveBeenCalled()
  })

  it('passes explicit limit/offset through to listArtifacts and the response envelope', async () => {
    mockList.mockResolvedValue([])
    mockCount.mockResolvedValue(42)
    const { ctx, out } = makeCtx('GET', '/api/artifacts?limit=10&offset=20')
    await tryHandleArtifacts(ctx)
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, offset: 20 }))
    expect(out.body).toEqual({ items: [], total: 42, offset: 20, limit: 10 })
  })
})

// ── GET /api/artifacts/:id ───────────────────────────────────────────────────

describe('GET /api/artifacts/:id', () => {
  it('returns 404 for unknown id', async () => {
    mockGet.mockResolvedValue(undefined)
    const { ctx, out } = makeCtx('GET', '/api/artifacts/no-such-id')
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
  })

  it('returns artifact with decoded content for text kind', async () => {
    mockGet.mockResolvedValue({
      id: 'x1', agent_id: 'agent-a', tenant_id: 'tenant-a', title: 'T', kind: 'text', mime: 'text/plain',
      content: Buffer.from('hello', 'utf-8'), meta: '{}', source: null,
      created_at: 1000, updated_at: 1001,
    })
    const { ctx, out } = makeCtx('GET', '/api/artifacts/x1', undefined, { role: 'viewer', tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(200)
    const body = out.body as Record<string, unknown>
    expect(body.content).toBe('hello')
    expect(body.kind).toBe('text')
    expect(body.mime).toBe('text/plain')
    expect(body.tenant_id).toBe('tenant-a')
  })

  it('returns binary content as base64', async () => {
    const raw = Buffer.from([0xca, 0xfe])
    mockGet.mockResolvedValue({
      id: 'b1', agent_id: 'agent-a', tenant_id: 'tenant-a', title: 'B', kind: 'binary', mime: 'application/octet-stream',
      content: raw, meta: '{}', source: null, created_at: 0, updated_at: 0,
    })
    const { ctx, out } = makeCtx('GET', '/api/artifacts/b1', undefined, { role: 'viewer', tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect((out.body as Record<string, unknown>).content).toBe(raw.toString('base64'))
  })

  it('returns 404 (anti-enum) when caller is from different tenant', async () => {
    mockGet.mockResolvedValue({
      id: 'x2', agent_id: 'agent-a', tenant_id: 'other-tenant', title: 'T', kind: 'text', mime: 'text/plain',
      content: Buffer.from('secret', 'utf-8'), meta: '{}', source: null, created_at: 0, updated_at: 0,
    })
    const { ctx, out } = makeCtx('GET', '/api/artifacts/x2', undefined, { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
  })

  it('admin can read any tenant artifact', async () => {
    mockGet.mockResolvedValue({
      id: 'x3', agent_id: 'agent-a', tenant_id: 'other-tenant', title: 'T', kind: 'text', mime: 'text/plain',
      content: Buffer.from('data', 'utf-8'), meta: '{}', source: null, created_at: 0, updated_at: 0,
    })
    const { ctx, out } = makeCtx('GET', '/api/artifacts/x3', undefined, { role: 'admin', tenantId: null })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(200)
  })
})

// ── DELETE /api/artifacts/:id ─────────────────────────────────────────────────

describe('DELETE /api/artifacts/:id', () => {
  it('returns 200 ok when found and same tenant', async () => {
    mockGet.mockResolvedValue({ id: 'del-id', tenant_id: 'tenant-a' })
    const { ctx, out } = makeCtx('DELETE', '/api/artifacts/del-id', undefined, { role: 'viewer', tenantId: 'tenant-a' })
    const handled = await tryHandleArtifacts(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect((out.body as { ok: boolean }).ok).toBe(true)
    expect(mockDelete).toHaveBeenCalledWith('del-id')
  })

  it('returns 404 when not found', async () => {
    mockGet.mockResolvedValue(undefined)
    const { ctx, out } = makeCtx('DELETE', '/api/artifacts/ghost')
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
  })

  it('returns 404 (anti-enum) when caller is from different tenant', async () => {
    mockGet.mockResolvedValue({ id: 'x', tenant_id: 'other-tenant' })
    const { ctx, out } = makeCtx('DELETE', '/api/artifacts/x', undefined, { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
    expect(mockDelete).not.toHaveBeenCalled()
  })
})

// ── PATCH /api/artifacts/:id ──────────────────────────────────────────────────

describe('PATCH /api/artifacts/:id', () => {
  it('returns 200 ok when rename succeeds (same tenant)', async () => {
    mockGet.mockResolvedValue({ id: 'art-r1', tenant_id: 'tenant-a' })
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/art-r1', { title: 'New name' }, { role: 'viewer', tenantId: 'tenant-a' })
    const handled = await tryHandleArtifacts(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect((out.body as { ok: boolean }).ok).toBe(true)
    expect(mockRename).toHaveBeenCalledWith('art-r1', 'New name')
  })

  it('returns 404 when artifact is not found', async () => {
    mockGet.mockResolvedValue(undefined)
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/ghost-id', { title: 'Whatever' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
    expect((out.body as { error: string }).error).toBe('not_found')
  })

  it('returns 404 (anti-enum) when caller is from different tenant', async () => {
    mockGet.mockResolvedValue({ id: 'art-x', tenant_id: 'other-tenant' })
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/art-x', { title: 'New' }, { role: 'viewer', tenantId: 'my-tenant' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
    expect(mockRename).not.toHaveBeenCalled()
  })

  it('returns 400 when title is missing', async () => {
    mockGet.mockResolvedValue({ id: 'art-r2', tenant_id: 'tenant-a' })
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/art-r2', {}, { tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('title')
  })

  it('returns 400 when title is an empty string', async () => {
    mockGet.mockResolvedValue({ id: 'art-r3', tenant_id: 'tenant-a' })
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/art-r3', { title: '   ' }, { tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; field: string }).error).toBe('required')
    expect((out.body as { error: string; field: string }).field).toBe('title')
  })

  it('returns 400 when title exceeds ARTIFACT_TITLE_MAX_LENGTH', async () => {
    mockGet.mockResolvedValue({ id: 'art-r4', tenant_id: 'tenant-a' })
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/art-r4', { title: 'a'.repeat(251) }, { tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string; hint: string }).error).toBe('limit_exceeded')
    expect((out.body as { error: string; hint: string }).hint).toMatch(/250/)
  })

  it('trims whitespace from title before calling renameArtifact', async () => {
    mockGet.mockResolvedValue({ id: 'art-r5', tenant_id: 'tenant-a' })
    const { ctx, out } = makeCtx('PATCH', '/api/artifacts/art-r5', { title: '  Trimmed  ' }, { tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(200)
    expect(mockRename).toHaveBeenCalledWith('art-r5', 'Trimmed')
  })
})

// ── Non-matching paths ────────────────────────────────────────────────────────

describe('non-matching paths', () => {
  it('returns false for /api/other', async () => {
    const { ctx } = makeCtx('GET', '/api/other')
    const handled = await tryHandleArtifacts(ctx)
    expect(handled).toBe(false)
  })

  it('returns false for unsupported method on /api/artifacts', async () => {
    const { ctx } = makeCtx('PATCH', '/api/artifacts')
    const handled = await tryHandleArtifacts(ctx)
    expect(handled).toBe(false)
  })
})

// ── POST /api/artifacts/:id/view-token ───────────────────────────────────────

describe('POST /api/artifacts/:id/view-token', () => {
  it('returns token, exp, and url for a known artifact', async () => {
    mockGet.mockResolvedValue({ id: 'art-1', tenant_id: 'tenant-a', mime: 'text/html; charset=utf-8', kind: 'html', content: Buffer.from('<h1>x</h1>') })
    const { ctx, out } = makeCtx('POST', '/api/artifacts/art-1/view-token', undefined, { tenantId: 'tenant-a' })
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(200)
    const body = out.body as { token: string; exp: number; url: string }
    expect(body.token).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof body.exp).toBe('number')
    expect(body.url).toContain('/api/artifacts/art-1/view')
    expect(body.url).toContain('token=')
    expect(body.url).toContain('exp=')
  })

  it('returns 404 for an unknown artifact', async () => {
    mockGet.mockResolvedValue(undefined)
    const { ctx, out } = makeCtx('POST', '/api/artifacts/ghost/view-token')
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(404)
  })
})

// ── GET /api/artifacts/:id/view ──────────────────────────────────────────────

describe('GET /api/artifacts/:id/view', () => {
  const ARTIFACT_ID = 'art-view-1'
  const HTML_CONTENT = Buffer.from('<h1>Hello</h1>', 'utf-8')

  function makeViewCtx(id: string, token: string, exp: number) {
    return makeCtx('GET', `/api/artifacts/${id}/view?token=${token}&exp=${exp}`)
  }

  it('serves content with CSP and nosniff headers for a valid token', async () => {
    mockGet.mockResolvedValue({ id: ARTIFACT_ID, mime: 'text/html; charset=utf-8', kind: 'html', content: HTML_CONTENT })
    const nowSec = Math.floor(Date.now() / 1000)
    const { token, exp } = signViewToken(ARTIFACT_ID, nowSec)
    const { ctx, out } = makeViewCtx(ARTIFACT_ID, token, exp)
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(200)
    expect(out.headers['Content-Security-Policy']).toContain("default-src 'none'")
    expect(out.headers['X-Content-Type-Options']).toBe('nosniff')
    expect(out.body).toContain('<h1>Hello</h1>')
  })

  it('returns 401 for an expired token', async () => {
    const pastExp = Math.floor(Date.now() / 1000) - 400 // already expired
    const { token } = signViewToken(ARTIFACT_ID, pastExp - 300)
    const { ctx, out } = makeViewCtx(ARTIFACT_ID, token, pastExp)
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(401)
  })

  it('returns 401 when token was issued for a different artifact ID', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const { token, exp } = signViewToken('other-artifact', nowSec)
    const { ctx, out } = makeViewCtx(ARTIFACT_ID, token, exp)
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(401)
  })

  it('returns 400 when token or exp query params are missing', async () => {
    const { ctx, out } = makeCtx('GET', `/api/artifacts/${ARTIFACT_ID}/view`)
    await tryHandleArtifacts(ctx)
    expect(out.status).toBe(400)
  })
})
