import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/http-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/http-helpers.js')>()
  return {
    ...actual,
    jsonMaybeGzip: vi.fn().mockImplementation((_req: unknown, res: any, data: unknown) => {
      res.writeHead(200)
      res.end(JSON.stringify(data))
    }),
  }
})

vi.mock('../logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { tryHandleStatus } from '../web/routes/status.js'

function makeCtx(method: string, path: string): { ctx: RouteContext; status: () => number; body: () => any } {
  const em = new EventEmitter() as any
  em.headers = {}
  let code = 200
  let resBody = ''
  const res = {
    writeHead: (c: number) => { code = c },
    end: (d?: string) => { resBody = d ?? '' },
  }
  const url = new URL(`http://localhost${path}`)
  return {
    ctx: { req: em as http.IncomingMessage, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth: { kind: 'token' } } as RouteContext,
    status: () => code,
    body: () => { try { return JSON.parse(resBody) } catch { return resBody } },
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const COMPONENTS_URL = 'https://status.claude.com/api/v2/components.json'

function component(name: string, status: string, group = false) {
  return { name, status, group }
}

async function statusFor(response: { ok: boolean; json?: () => Promise<unknown> }): Promise<any> {
  fetchMock.mockResolvedValueOnce(response as any)
  const { ctx, status, body } = makeCtx('GET', '/api/status')
  await tryHandleStatus(ctx)
  expect(status()).toBe(200)
  return body()
}

function statusOf(components: unknown): Promise<any> {
  return statusFor({ ok: true, json: async () => ({ components }) })
}

describe('status route -- unrelated path', () => {
  it('returns false for a non-matching path', async () => {
    const { ctx } = makeCtx('GET', '/api/not-status')
    expect(await tryHandleStatus(ctx)).toBe(false)
  })
})

describe('GET /api/status', () => {
  it('asks for the components only and answers without an incident list', async () => {
    const out = await statusOf([component('API', 'operational')])
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([COMPONENTS_URL])
    expect(Object.keys(out).sort()).toEqual(['components', 'fetchedAt', 'overall'])
  })

  it('reports operational when every service is operational', async () => {
    const out = await statusOf([component('API', 'operational'), component('Console', 'operational')])
    expect(out.overall).toBe('operational')
    expect(out.components).toEqual([{ name: 'API', status: 'operational' }, { name: 'Console', status: 'operational' }])
  })

  it.each(['degraded_performance', 'partial_outage', 'major_outage', 'under_maintenance', 'a_state_added_later', ''])(
    'reports degraded when one service is "%s"',
    async (state) => {
      const out = await statusOf([component('API', 'operational'), component('Console', state), component('Code', 'operational')])
      expect(out.overall).toBe('degraded')
    },
  )

  it('reports degraded when a service carries no state at all', async () => {
    const out = await statusOf([component('API', 'operational'), { name: 'Console' }])
    expect(out.overall).toBe('degraded')
  })

  it.each([
    ['before', [{ name: 'API' }, component('API', 'operational')]],
    ['after', [component('API', 'operational'), { name: 'API' }]],
  ])('does not let an operational duplicate stand in for an entry without a state listed %s it', async (_name, components) => {
    const out = await statusOf(components)
    expect(out.components).toEqual([{ name: 'API' }])
    expect(out.overall).toBe('degraded')
  })

  it('drops group containers, and a group does not decide the overall state', async () => {
    const out = await statusOf([component('Group', 'major_outage', true), component('Leaf', 'operational')])
    expect(out.components).toEqual([{ name: 'Leaf', status: 'operational' }])
    expect(out.overall).toBe('operational')
  })

  it.each([
    ['after', ['operational', 'operational', 'degraded_performance']],
    ['before', ['degraded_performance', 'operational', 'operational']],
  ])('merges same-named services into one, and the outage listed %s its duplicates survives', async (_name, states) => {
    const out = await statusOf(states.map(s => component('API', s)))
    expect(out.components).toEqual([{ name: 'API', status: 'degraded_performance' }])
    expect(out.overall).toBe('degraded')
  })

  it.each([
    ['an empty list', []],
    ['only group containers', [component('Group', 'operational', true)]],
    ['no list at all', undefined],
    ['a string instead of a list', 'x'],
    ['an object instead of a list', { API: 'operational' }],
  ])('reports unknown, not green, for %s', async (_name, components) => {
    const out = await statusOf(components)
    expect(out.components).toEqual([])
    expect(out.overall).toBe('unknown')
  })

  it('reports unknown when the answer is not ok, without reading its body', async () => {
    const json = vi.fn(async () => ({ components: [component('API', 'operational')] }))
    const out = await statusFor({ ok: false, json })
    expect(out).toMatchObject({ overall: 'unknown', components: [] })
    expect(out).not.toHaveProperty('error')
    expect(json).not.toHaveBeenCalled()
  })

  it.each([
    ['the fetch fails', () => fetchMock.mockRejectedValueOnce(new Error('network down'))],
    ['the body is not JSON', () => fetchMock.mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError('bad') } } as any)],
  ])('reports unknown with the error fields when %s', async (_name, arrange) => {
    arrange()
    const { ctx, status, body } = makeCtx('GET', '/api/status')
    await tryHandleStatus(ctx)
    expect(status()).toBe(200)
    expect(body()).toMatchObject({ overall: 'unknown', components: [], error: 'internal_error' })
  })
})
