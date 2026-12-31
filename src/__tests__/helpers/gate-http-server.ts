// A real HTTP server with the request gate composed the way src/web.ts composes it (system context around the
// request, resolveAuth, the tenant refusals, the RBAC gate, then the route in the request's own db context), for
// the cells that ask "does this credential still get in". The caller sets up the database behind `dbx` first.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { runAs } from '../../db/context.js'
import { runAsRequest, requestAgentId } from '../../db/background-jobs.js'
import { resolveAuth, requiresAuth, answerInvalidTenantToken, answerScopedAdminRefusal, streamStillAllowed } from '../../web/auth-gate.js'
import { resolveRole, resolveTenantId, type RbacMode } from '../../web/authz.js'
import { runRbacGate } from '../../web/rbac-shadow-log.js'
import { dispatchBehindAdminScopeGuard } from '../../web/admin-scope-guard.js'
import { normalizePath } from '../../web/routes/versioning.js'
import type { RouteContext } from '../../web/routes/types.js'

export const GATE_FILE_TOKEN = 'f'.repeat(64)

export type GateRoute = (ctx: RouteContext) => Promise<boolean>
export interface GateReply { status: number; body: string }

/** A connection that stays open: what arrived so far, and whether the server ended it. */
export interface GateStream { status: number; received(): string; ended(): boolean; close(): void }

export interface GateServer {
  open(path: string, headers: Record<string, string>): Promise<GateStream>
  call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<GateReply>
  setMode(mode: RbacMode): void
  close(): Promise<void>
}

export async function startGateServer(routes: GateRoute[]): Promise<GateServer> {
  let mode: RbacMode = 'enforce'

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method ?? 'GET'
    const { path } = normalizePath(url.pathname)
    const auth = await resolveAuth(req, url, path, method, GATE_FILE_TOKEN, true)
    if (requiresAuth(path, method) && auth.kind === 'none') { res.writeHead(401); res.end('{"error":"unauthorized"}'); return }
    if (requiresAuth(path, method) && auth.kind === 'token' && auth.tenantContextMissing) { res.writeHead(403); res.end('{"error":"no-context"}'); return }
    if (answerInvalidTenantToken(auth, path, method, res)) return
    if (answerScopedAdminRefusal(auth, path, method, res)) return
    if (requiresAuth(path, method) && auth.kind !== 'none' && !await runRbacGate(auth, method, path, res, mode)) return
    const role = auth.kind !== 'none' ? resolveRole(auth) : undefined
    const tenantId = auth.kind !== 'none' ? resolveTenantId(auth) : undefined
    const ctxAuth = auth.kind === 'token' ? { kind: 'token' as const, tokenName: auth.tokenName }
      : auth.kind === 'device' ? { kind: 'device' as const, device: auth.device }
      : auth.kind === 'session' ? { kind: 'session' as const, user: auth.user } : undefined
    const tokenAgentId = auth.kind === 'token' ? auth.agentId : undefined
    const ctx = { req, res, path, method, url, fedPeer: null, auth: ctxAuth, role, tenantId, agentId: tokenAgentId, tokenAgentId, identityEnforced: false, apiVersion: 'v1', stillAuthorized: () => streamStillAllowed(req, auth) } as unknown as RouteContext
    const done = await runAsRequest(
      { authenticated: auth.kind !== 'none', role, agentId: requestAgentId(role, tokenAgentId), tenantId: tenantId ?? null, userId: auth.kind === 'session' && auth.userId !== undefined ? String(auth.userId) : undefined },
      () => dispatchBehindAdminScopeGuard(ctx, async () => {
        for (const route of routes) if (await route(ctx)) return true
        return false
      }))
    if (!done) { res.writeHead(404); res.end('{}') }
  }

  const server = http.createServer((req, res) => {
    void runAs.system('http-gate', () => handle(req, res)).catch((err: unknown) => {
      res.writeHead(500)
      res.end(String(err))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port

  return {
    setMode(next) { mode = next },
    open: (path, headers) => new Promise<GateStream>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
        let out = ''
        let ended = false
        res.on('data', (c) => { out += c })
        res.on('end', () => { ended = true })
        resolve({ status: res.statusCode ?? 0, received: () => out, ended: () => ended, close: () => { req.destroy() } })
      })
      req.on('error', reject)
      req.end()
    }),
    call: (method, path, headers, body) => new Promise<GateReply>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let out = ''
        res.on('data', (c) => { out += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }))
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    }),
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
