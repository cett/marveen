import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import type { RouteContext } from '../web/routes/types.js'

// DELETE /api/egress-allowlist/:id answered 200 {ok:true} and logged "deleted" even when deleteEgressAllowlistEntry reported that
// 0 rows went (a row-level policy hid the row from the context, or it was removed between the read and the delete). The answer
// follows the boolean: false is a 404 not_found and no "deleted" line. The db layer is replaced so the 0-rows result is exact.

const mocks = vi.hoisted(() => ({
  getRow: vi.fn(),
  del: vi.fn(),
  info: vi.fn(),
}))

vi.mock('../db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db.js')>()
  return { ...actual, getEgressAllowlistRow: mocks.getRow, deleteEgressAllowlistEntry: mocks.del }
})
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>()
  return { ...actual, logger: new Proxy(actual.logger, { get: (t, k) => (k === 'info' ? mocks.info : Reflect.get(t, k)) }) }
})

import { tryHandleEgressAllowlist } from '../web/routes/egress-allowlist.js'

function makeCtx(id: number): { ctx: RouteContext; status: () => number; body: () => any } {
  const em = new EventEmitter() as any
  em.headers = {}
  setImmediate(() => em.emit('end'))
  let code = 200
  let resBody = ''
  const res = { writeHead: (c: number) => { code = c }, end: (d?: string) => { resBody = d ?? '' } }
  const url = new URL(`http://localhost/api/egress-allowlist/${id}`)
  return {
    ctx: {
      req: em as http.IncomingMessage, res: res as unknown as http.ServerResponse,
      path: url.pathname, method: 'DELETE', url, auth: { kind: 'session', user: 'tester' }, role: 'admin',
    } as RouteContext,
    status: () => code,
    body: () => { try { return JSON.parse(resBody) } catch { return resBody } },
  }
}

const deletedLines = () => mocks.info.mock.calls.filter((c) => c[1] === 'Egress allowlist entry deleted')

beforeEach(() => {
  vi.clearAllMocks()
})

describe('DELETE /api/egress-allowlist/:id answers what the delete did', () => {
  it('the row is there but 0 rows went: 404 not_found and no "deleted" log line', async () => {
    mocks.getRow.mockResolvedValue({ id: 7, value: 'partner.example.com', type: 'domain', tenant_id: 'default' })
    mocks.del.mockResolvedValue(false)
    const { ctx, status, body } = makeCtx(7)
    await tryHandleEgressAllowlist(ctx)
    expect(mocks.del).toHaveBeenCalledWith(7)
    expect(status()).toBe(404)
    expect(body().error).toBe('not_found')
    expect(deletedLines()).toHaveLength(0)
  })

  it('a row that went: 200 {ok:true} and the "deleted" log line (control for the cell above)', async () => {
    mocks.getRow.mockResolvedValue({ id: 7, value: 'partner.example.com', type: 'domain', tenant_id: 'default' })
    mocks.del.mockResolvedValue(true)
    const { ctx, status, body } = makeCtx(7)
    await tryHandleEgressAllowlist(ctx)
    expect(status()).toBe(200)
    expect(body()).toEqual({ ok: true })
    expect(deletedLines()).toHaveLength(1)
  })

  it('no such row: 404 and the delete is never attempted', async () => {
    mocks.getRow.mockResolvedValue(undefined)
    const { ctx, status } = makeCtx(8)
    await tryHandleEgressAllowlist(ctx)
    expect(status()).toBe(404)
    expect(mocks.del).not.toHaveBeenCalled()
  })
})
