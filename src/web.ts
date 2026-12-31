import http from 'node:http'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { runLsof } from './lsof.js'
import { PROJECT_ROOT, WEB_HOST, DASHBOARD_PUBLIC_URL, DASHBOARD_ALLOWED_ORIGINS, MAIN_AGENT_ID, STORE_DIR, TOKEN_IDENTITY_MODE } from './config.js'
import { loadOrCreateDashboardToken } from './web/dashboard-auth.js'
import { loadOrCreateClaimSigningKey } from './web/claim-signature.js'
import { getRbacMode } from './web/rbac-mode.js'
import { resolveAuth, requiresAuth, isFederationWireEndpoint, resolveAgentIdHeader, answerInvalidTenantToken, answerScopedAdminRefusal, streamStillAllowed, type AuthResult } from './web/auth-gate.js'
import { isTenantContextBootstrapRoute } from './web/tenant-context-bootstrap.js'
import { sweepExpiredSessions } from './web/auth-sessions.js'
import { sweepExpiredDeviceKeys } from './web/auth-device-keys.js'
import { isBlockedCrossOriginWrite, originMatchesServedHost, buildAllowedHosts, isAllowedHost } from './web/csrf-origin.js'
import { resolveRole, resolveTenantId } from './web/authz.js'
import { runRbacGate } from './web/rbac-shadow-log.js'
import { json, isInvalidJsonBodyError } from './web/http-helpers.js'
import { answerVaultKeyError } from './web/vault-error-response.js'
import { answerRlsRefusal } from './web/rls-refusal-response.js'
import { answerSkillContentRefused } from './web/skill-content-response.js'
import { dispatchBehindAdminScopeGuard } from './web/admin-scope-guard.js'
import { detectLanIp } from './web/network-info.js'
import { applyDeprecationHeaders } from './web/routes/versioning.js'
import { instrumentHttpRequest, assignRequestTrace, type HttpTrust } from './otel-http.js'
import { AGENTS_BASE_DIR, listAgentNames } from './web/agent-config.js'
import { backfillQuarantineReaders } from './web/quarantine-backfill.js'
import { ensureAgentHooks, ensureAgentStalenessHook, ensureEgressGate, ensureBashEgressParser, ensureDestructiveGate, ensureAuthAdminGate, ensureShellRescanGuard, ensureTenantHooks, ensureGovernanceGateCommands, ensureGateOnFailure, ensureHookPolicySection, ensureSkillUsageMatcher, ensureQuarantineReader, ensureContextWatchdogHook, ensureToolLogHooks, ensureDefaultScheduledTasks, agentSettingsPath, ensureAutonomySection, ensureWorkDocSection, ensureKanbanProgressSection } from './web/agent-scaffold.js'
import { watchEgressAllowlistBaseline, queueAllowlistReport } from './web/egress-allowlist-baseline.js'
import { shouldRegisterHooks, pruneStaleHooksFromSettingsFile } from './web/hook-registration-guard.js'
import { refreshMainAgentBotUsername } from './web/telegram.js'
import { startMessageRouter } from './web/message-router.js'
import { startUpdateChecker } from './web/update-checker.js'
import { startBlackboardStaleSweeper } from './web/blackboard-stale-sweeper.js'
import { startChannelCredentialDriftSweeper } from './web/channel-credentials.js'
import { startOtelPushExporter } from './web/otel-push-exporter.js'
import { startWorkspaceDocsTtlSweeper } from './web/workspace-docs-ttl-sweeper.js'
import { startScheduleRunner, getInflightScheduleAgents } from './web/schedule-runner.js'
import { seedSchedulesFromFilesIfEmpty } from './web/scheduled-tasks-io.js'
import { regenSkillFilesFromSQL, importSkillCompanionFilesFromDisk, findSkillFileGaps, setTenantSkillAgentProbe } from './web/skill-regen.js'
import { isAgentRunning as isAgentSessionRunning } from './web/agent-process-session.js'
import { applySeedSkillRefreshMarker } from './web/skill-seed-refresh.js'
import { startChannelPluginMonitor } from './web/channel-monitor.js'
import { bootPlanRotationMonitor, stopPlanRotationMonitor } from './web/plan-rotation-monitor.js'
import { startInboundProber } from './web/inbound-probe.js'
import { startChannelHealthMonitor } from './web/channel-health-monitor.js'
import { startStuckInputWatcher } from './web/stuck-input-watcher.js'
import { startInboxNudgeWatcher } from './web/inbox-nudge-watcher.js'
import { startStuckToolCallWatcher } from './web/stuck-tool-call-watcher.js'
import { startReauthHealer } from './web/reauth-healer.js'
import { startAutoRestartRunner } from './web/auto-restart-runner.js'
import { startModelFallbackRunner } from './web/model-fallback-runner.js'
import { startContextGuardRunner } from './web/context-guard-runner.js'
import { startContextRestartGateRunner } from './web/context-restart-gate-runner.js'
import { collectTokenUsage } from './web/token-usage.js'
import { logger } from './logger.js'
import { tryHandleAuth } from './web/routes/auth.js'
import { tryGuardAgentTenantReads } from './web/routes/agent-tenant-guard.js'
import { tryHandleProfiles } from './web/routes/profiles.js'
import { tryHandleMessages } from './web/routes/messages.js'
import { tryHandleFederation } from './web/routes/federation.js'
import { startFederationPoller } from './web/federation/poller.js'
import { startCapabilitySummaryRunner } from './web/federation/capability-runner.js'
import { ensureFederationClaudeMdSection } from './web/federation/onboarding.js'
import { tryHandleAgentTerminal } from './web/routes/agent-terminal.js'
import { tryHandleAgentConversation } from './web/routes/agent-conversation.js'
import { tryHandleAgentTaskState } from './web/routes/agent-taskstate.js'
import { tryHandleAgentInflightTurn } from './web/routes/agent-inflight-turn.js'
import { tryHandleHooksTenant } from './web/routes/hooks-tenant.js'
import { tryHandleHooksGateAudit } from './web/routes/hooks-gate-audit.js'
import { sweepOrphanTaskStates } from './web/agent-taskstate.js'
import { tryHandleDailyLog } from './web/routes/daily-log.js'
import { tryHandleHomoglyphs } from './web/routes/homoglyphs.js'
import { tryHandleMemories } from './web/routes/memories.js'
import { tryHandleKanban } from './web/routes/kanban.js'
import { tryHandleSchedules } from './web/routes/schedules.js'
import { tryHandleConnectors } from './web/routes/connectors.js'
import { tryHandleDocs } from './web/routes/docs.js'
import { tryHandleConnectorsHu } from './web/routes/connectors-hu.js'
import { tryHandleAgentsSkills } from './web/routes/agents-skills.js'
import { tryHandleSkills } from './web/routes/skills.js'
import { tryHandleAgents } from './web/routes/agents.js'
import { tryHandleClaudePlans } from './web/routes/claude-plans.js'
import { tryHandleMainAgent, normalizeRequestPath } from './web/routes/main-agent.js'
import { tryHandleRecall } from './web/routes/recall.js'
import { tryHandleBackgroundTasks, sweepOrphanedBackgroundTasks } from './web/routes/background-tasks.js'
import { tryHandleOverview } from './web/routes/overview.js'
import { tryHandleUpdates } from './web/routes/updates.js'
import { tryHandleClaudeUpdate } from './web/routes/claude-update.js'
import { startClaudeUpdateRolloutRunner } from './web/claude-update-runner.js'
import { ensureClaudeUpdateTask } from './web/claude-update.js'
import { ensureMemoryMaintenanceCommand } from './web/memory-maintenance-task.js'
import { ensureDailyLogSummaryTask } from './web/daily-log-summary-task.js'
import { tryHandleOnboarding } from './web/routes/onboarding.js'
import { tryHandleStatus } from './web/routes/status.js'
import { tryHandleAutonomy } from './web/routes/autonomy.js'
import { tryHandleModelProfiles } from './web/routes/model-profiles.js'
import { tryHandleApprovals, startApprovalTimeoutSweeper } from './web/routes/approvals.js'
import { tryHandleTokenUsage } from './web/routes/token-usage.js'
import { tryHandleIdeas } from './web/routes/ideas.js'
import { tryHandleToolLog } from './web/routes/tool-log.js'
import { fleetLiveHubs, tryHandleFleetLive } from './web/routes/fleet-live.js'
import { tryHandleSpans } from './web/routes/spans.js'
import { tryHandleSkillUsage } from './web/routes/skill-usage.js'
import { tryHandleSettings } from './web/routes/settings.js'
import { tryHandleCostopsBudgets } from './web/routes/costops-budgets.js'
import { tryHandleEgressAllowlist } from './web/routes/egress-allowlist.js'
import { tryHandleModelFallback } from './web/routes/model-fallback.js'
import { tryHandleAuditLog } from './web/routes/audit-log.js'
import { tryHandleRbacShadowLog } from './web/routes/rbac-shadow-log.js'
import { tryHandleTokenShadow } from './web/routes/token-shadow.js'
import { answerIdentityRefusal, observeRefusedSharedToken, observeTokenUsage, recordTenantContextRefusal } from './web/token-shadow.js'
import { tryHandleHookAudit } from './web/routes/hook-audit.js'
import { tryHandleAgentState } from './web/routes/agent-state.js'
import { tryHandleConversationLedger } from './web/routes/conversation-ledger.js'
import { tryHandleSkillSync } from './web/routes/skill-sync.js'
import { tryHandleTenantGateStatus } from './web/routes/tenant-gate-status.js'
import { tryHandleDbContext } from './web/routes/db-context.js'
import { tryHandleRerankStats } from './web/routes/rerank-stats.js'
import { tryHandleOtelExportStatus } from './web/routes/otel-export-status.js'
import { tryHandlePgRuntimeStatus } from './web/routes/pg-runtime-status.js'
import { tryHandleSenderRouteAudit } from './web/routes/sender-route-audit.js'
import { startDbContextReport } from './web/db-context-report.js'
import { tryHandleFleetQ } from './web/routes/fleet-q.js'
import { tryHandleStatic } from './web/routes/static.js'
import { tryHandleVoice } from './web/routes/voice.js'
import { tryHandleChannelCredentials } from './web/routes/channel-credentials.js'
import { tryHandleVaultSsh } from './web/routes/vault-ssh.js'
import { tryHandleFleet } from './web/routes/fleet.js'
import { tryHandleVaultSshKeys } from './web/routes/vault-ssh-keys.js'
import { tryHandleSecurity } from './web/routes/security.js'
import { tryHandleArtifacts } from './web/routes/artifacts.js'
import { tryHandleWorkspace } from './web/routes/workspace.js'
import { tryHandleImportMemories } from './web/routes/import-memories.js'
import { tryHandleBackups } from './web/routes/backups.js'
import { tryHandleBlackboard } from './web/routes/blackboard.js'
import { tryHandleAdminTokens } from './web/routes/tokens.js'
import { tryHandleBrowserEnroll } from './web/routes/browser-enroll.js'
import { issueEnrollCode, enrollUrl } from './web/browser-enroll-codes.js'
import { tryHandleAdminB2b } from './web/routes/admin-b2b.js'
import { tryHandleMe } from './web/routes/me.js'
import { backfillSkillBaselines } from './db.js'

import type { RouteContext } from './web/routes/types.js'
import { RouteDispatcher } from './web/routes/dispatcher.js'
import { reconcileAgentsOnStartup, flushRunningStateToDesired } from './web/startup-reconciliation.js'
import { registerSigtermFlush } from './web/sigterm-flush.js'
import { pruneMainAgentFromDesired } from './web/agent-desired-state.js'
import { startImportCrawler, stopImportCrawler } from './web/import-crawler.js'
import { bootstrapDashboardToken } from './web/token-bootstrap.js'
import { warnAboutSystemSenders } from './web/sender-routing-wire.js'

import { runAs, withTrace } from './db/context.js'
import { systemJob, runAsRequest, requestAgentId } from './db/background-jobs.js'
const WEB_DIR = join(PROJECT_ROOT, 'web')

const dispatcher = new RouteDispatcher()
  .add(tryGuardAgentTenantReads)
  .add(tryHandleAuth)
  .add(tryHandleSecurity)
  .add(tryHandleProfiles)
  .add(tryHandleMessages)
  .add(tryHandleFederation)
  .add(tryHandleDailyLog)
  .add(tryHandleHomoglyphs)
  .add(tryHandleMemories)
  .add(tryHandleImportMemories)
  .add(tryHandleBackups)
  .add(tryHandleBlackboard)
  .add(tryHandleAdminTokens)
  .add(tryHandleBrowserEnroll)
  .add(tryHandleAdminB2b)
  .add(tryHandleMe)
  .add(tryHandleArtifacts)
  .add(tryHandleWorkspace)
  .add(tryHandleKanban)
  .add(tryHandleSchedules)
  .add(tryHandleConnectorsHu)
  .add(tryHandleConnectors)
  .add(tryHandleDocs)
  .add(tryHandleAgentsSkills)
  .add(tryHandleSkills)
  .add(tryHandleAgentTerminal)
  .add(tryHandleAgentConversation)
  .add(tryHandleAgentTaskState)
  .add(tryHandleAgentInflightTurn)
  .add(tryHandleHooksTenant)
  .add(tryHandleHooksGateAudit)
  .add(ctx => tryHandleAgents(ctx, WEB_DIR))
  .add(tryHandleClaudePlans)
  .add(ctx => tryHandleMainAgent(ctx, WEB_DIR))
  .add(tryHandleBackgroundTasks)
  .add(tryHandleRecall)
  .add(tryHandleOverview)
  .add(tryHandleUpdates)
  .add(tryHandleClaudeUpdate)
  .add(tryHandleOnboarding)
  .add(tryHandleStatus)
  .add(tryHandleAutonomy)
  .add(tryHandleModelProfiles)
  .add(tryHandleApprovals)
  .add(tryHandleTokenUsage)
  .add(tryHandleIdeas)
  .add(tryHandleSpans)
  .add(tryHandleToolLog)
  .add(tryHandleSkillUsage)
  .add(tryHandleSettings)
  .add(tryHandleCostopsBudgets)
  .add(tryHandleEgressAllowlist)
  .add(tryHandleModelFallback)
  .add(tryHandleVoice)
  .add(tryHandleChannelCredentials)
  .add(tryHandleVaultSshKeys)
  .add(tryHandleVaultSsh)
  .add(tryHandleAuditLog)
  .add(tryHandleRbacShadowLog)
  .add(tryHandleTokenShadow)
  .add(tryHandleHookAudit)
  .add(tryHandleAgentState)
  .add(tryHandleConversationLedger)
  .add(tryHandleSkillSync)
  .add(tryHandleTenantGateStatus)
  .add(tryHandleDbContext)
  .add(tryHandleRerankStats)
  .add(tryHandleOtelExportStatus)
  .add(tryHandlePgRuntimeStatus)
  .add(tryHandleSenderRouteAudit)
  .add(tryHandleFleetQ)
  .add(tryHandleFleet)
  .add(tryHandleFleetLive)
  .add(ctx => tryHandleStatic(ctx, WEB_DIR))

function ensureDirs() {
  mkdirSync(AGENTS_BASE_DIR, { recursive: true })
}

export async function startWebServer(port = 3420): Promise<http.Server> {
  // SECURITY: Server binds to 127.0.0.1 (see server.listen below). The allowed
  // browser origins mirror that -- anything else is rejected to prevent CSRF
  // from malicious websites the user may visit while the dashboard is running.
  ensureDirs()
  // The neighbouring-system sender opt-in is empty by default; say so in the log when it is on.
  warnAboutSystemSenders()

  const DASHBOARD_TOKEN = loadOrCreateDashboardToken()
  await runAs.system('dashboard-token-bootstrap', () => bootstrapDashboardToken(DASHBOARD_TOKEN))
  // The key the approval claim answers are signed with: made here when missing so the first claim does not
  // have to. A failure is not fatal for the dashboard; the claim routes answer 503 until it is fixed.
  try { loadOrCreateClaimSigningKey() } catch { logger.error('claim signing key: cannot be loaded or created, approval claims will answer 503') }
  const allowedOrigins = new Set([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    ...( WEB_HOST !== 'localhost' && WEB_HOST !== '127.0.0.1' ? [`http://${WEB_HOST.includes(':') ? `[${WEB_HOST}]` : WEB_HOST}:${port}`] : []),
    ...(DASHBOARD_PUBLIC_URL ? [DASHBOARD_PUBLIC_URL.replace(/\/$/, '')] : []),
    ...DASHBOARD_ALLOWED_ORIGINS.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean),
  ])
  // Derive the Host-header allowlist from the same origin set so both defences
  // stay in sync without an extra env var.
  const allowedHosts = buildAllowedHosts(allowedOrigins)

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`)
    const { path, deprecated, apiVersion } = normalizeRequestPath(url.pathname)
    const method = req.method || 'GET'

    // HTTP server telemetry (OTel H6a): the duration of every request with a route TEMPLATE, a span for the slow and
    // the failed ones (src/otel-http.ts). Recorded when the response is done.
    const httpTrust: HttpTrust = { authenticated: false }
    instrumentHttpRequest(req, res, method, path, httpTrust)

    // DNS-rebinding defence: reject requests whose Host header is not in the
    // permitted set. A rebinding attack routes a foreign page's JS to 127.0.0.1
    // but sets Host to the attacker's domain, bypassing Origin-only checks.
    // This runs before CORS and auth so no information leaks on a bad Host.
    if (!isAllowedHost(req.headers.host, allowedHosts)) {
      logger.warn({ host: req.headers.host, path }, 'Host header not allowed -- possible DNS-rebinding attempt')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden', hint: 'Host not allowed' }))
      return
    }

    const origin = req.headers.origin
    // Emit CORS headers for allowlisted origins AND for genuinely same-origin
    // requests reached via a reverse proxy (e.g. Tailscale Serve's ts.net host,
    // where the Origin host matches Host / X-Forwarded-Host). Without this, an
    // iOS Safari preflight for an Authorization-bearing /api/ fetch over the
    // proxy gets a 204 with no Access-Control-* headers and the browser blocks
    // the request -- the page shell loads but no data does. Authorization must be
    // in Allow-Headers or the preflight rejects the Bearer header.
    if (origin && (allowedOrigins.has(origin) ||
        originMatchesServedHost(origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined))) {
      // #817 triage: reflecting `origin` here is intentional and already validated --
      // it only runs inside the allowlist/same-host branch above (Set membership or
      // originMatchesServedHost's Host/X-Forwarded-Host comparison), not a raw
      // reflection of an unchecked header. Reflecting a *specific validated* origin
      // (rather than a static single value or "*") is the only spec-compliant way to
      // support multiple allowed origins with credentialed requests -- Semgrep's
      // pattern can't see the preceding boolean-guard control flow.
      res.setHeader('Access-Control-Allow-Origin', origin) // nosemgrep: javascript.express.security.cors-misconfiguration.cors-misconfiguration
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    }
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    // Block state-changing requests from browsers running on foreign origins.
    // Same-origin fetches (Origin absent, allowlisted, or matching the host the
    // server was actually reached on -- e.g. a Tailscale Serve / reverse-proxy
    // hostname) are accepted; a foreign Origin is rejected (the CSRF defence).
    if (isBlockedCrossOriginWrite(method, origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined, allowedOrigins)) {
      logger.warn({ method, path, origin, host: req.headers.host, xForwardedHost: req.headers['x-forwarded-host'] }, 'CSRF: blocked write from foreign origin')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden', hint: 'Origin not allowed' }))
      return
    }

    // Auth gate: resolve the request's principal once via the extracted gate
    // (bearer -> SSE ?token= -> endpoint-scoped federation token -> mv_session
    // cookie). Bearer stays highest precedence and byte-identical, so every
    // fleet curl call keeps working with users present or absent. requiresAuth()
    // decides whether a missing principal is a 401 (gated /api/* + fleet
    // manifest) or a public probe (auth status/login, avatars).
    const auth: AuthResult = await resolveAuth(req, url, path, method, DASHBOARD_TOKEN, true)
    httpTrust.authenticated = auth.kind !== 'none' // a traceparent is believed only from a caller with credentials
    const requestTrace = assignRequestTrace(req, httpTrust) // the trace the route's audit rows and the http.server span share
    if (requiresAuth(path, method) && auth.kind === 'none') {
      if (isFederationWireEndpoint(path, method)) {
        // 401s are otherwise silent; federation-endpoint auth failures are the
        // brute-force surface -- make them visible (round-2 scoped-token gate).
        logger.warn({ path, method }, 'federation: rejected wire-endpoint auth')
      }
      await observeRefusedSharedToken(req, method, path) // shadow counter: a rotated-away shared token knocking; never throws
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized', hint: 'Bearer token required' }))
      return
    }
    // A fleet-agent token of a shared agent with no fresh tenant context: authenticated, but there is
    // no tenant to act in. Refused here, before the RBAC gate, so it holds in shadow mode too. The two hook routes that
    // RECORD that context (tenant-facts, tenant-context PUT) are the one exception: see tenant-context-bootstrap.ts.
    if (requiresAuth(path, method) && auth.kind === 'token' && auth.tenantContextMissing && !isTenantContextBootstrapRoute(method, path)) {
      logger.warn({ path, method, agent: auth.agentId }, 'fleet agent token refused: no fresh tenant context for a shared agent')
      await recordTenantContextRefusal(req, auth, method, path) // shadow counter: measures only, never throws
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden', hint: 'No fresh tenant context for this shared agent' }))
      return
    }
    // A token whose stored tenant is empty/whitespace: a bad credential. 403 here, before the RBAC gate and before any
    // tenant is resolved (resolveTenantId would map it to 'default'), instead of the 500 the route context's non-empty
    // id check used to throw.
    if (answerInvalidTenantToken(auth, path, method, res)) return
    // The admin role is accepted only for a global account: 403 here, before the RBAC gate (so shadow mode does not
    // open it) and before any route or request context.
    if (answerScopedAdminRefusal(auth, path, method, res)) return
    // RBAC gate: role + permission enforcement, hard or shadow, controlled by
    // the RBAC_MODE system_config row (getRbacMode(), enforce unless shadow was asked for by name on
    // the Settings page). In shadow mode the gate only records would-deny entries and blocks nothing.
    // runRbacGate also persists the decisions worth observing to rbac_shadow_log
    // (in BOTH modes), so the observation window is measurable from the database.
    // Runs only for gated, authenticated requests (kind !== 'none').
    if (requiresAuth(path, method) && auth.kind !== 'none') {
      // The decision row is written here, before runAsRequest opens the route's context: run it in the request's trace.
      if (!await withTrace(requestTrace, () => runRbacGate(auth, method, path, res, getRbacMode()))) return
    }

    const role = auth.kind !== 'none' ? resolveRole(auth) : undefined
    const tenantId = auth.kind !== 'none' ? resolveTenantId(auth) : undefined

    const fedPeerForCtx: string | null = auth.kind === 'federation' ? auth.peer : null
    const ctxAuth =
      auth.kind === 'token' ? { kind: 'token' as const, tokenName: auth.tokenName }
      : auth.kind === 'device' ? { kind: 'device' as const, device: auth.device }
      : auth.kind === 'session' ? { kind: 'session' as const, user: auth.user }
      : auth.kind === 'federation' ? { kind: 'federation' as const, peer: auth.peer }
      : undefined

    // The mobile-login QR needs a URL the phone can actually reach. When the
    // desktop opens the dashboard on localhost, window.location.origin is
    // useless (the phone would hit its OWN localhost), so the client asks the
    // server for its LAN IP and builds the QR from that. Auth is already
    // enforced by the /api/* gate above.
    if (path === '/api/network-info' && method === 'GET') {
      return json(res, { lan_ip: detectLanIp(), port })
    }

    try {
      if (deprecated) applyDeprecationHeaders(res)

      const tokenAgentId = auth.kind === 'token' ? auth.agentId : undefined
      // A fleet_agent's identity is its token, whatever the header claims.
      const agentId = role === 'fleet_agent' && tokenAgentId ? tokenAgentId : resolveAgentIdHeader(req)
      const routeCtx: RouteContext = { req, res, path, method, url, fedPeer: fedPeerForCtx, auth: ctxAuth, apiVersion, role, tenantId, identityEnforced: TOKEN_IDENTITY_MODE === 'enforce', agentId, tokenAgentId, stillAuthorized: () => streamStillAllowed(req, auth) }

      // Phase T2 shadow counter: measures the shared token and per-agent token use. Counts only; it
      // never throws, never reads the body here and never changes the outcome of the request.
      if (requiresAuth(path, method)) await observeTokenUsage(req, auth, method, path, url)

      // Phase T4-7: with TOKEN_IDENTITY_MODE=enforce a non-main agent caller that names another agent
      // is refused with the same classification the counter just recorded. Shadow (the default): no-op.
      if (TOKEN_IDENTITY_MODE === 'enforce' && requiresAuth(path, method)) {
        if (await answerIdentityRefusal(req, res)) return
      }

      // From here the route works for the caller: its tenant, or its agent in that tenant.
      const dispatched = await runAsRequest({ authenticated: auth.kind !== 'none', role, agentId: requestAgentId(role, tokenAgentId), tenantId: tenantId ?? null, userId: auth.kind === 'session' && auth.userId !== undefined ? String(auth.userId) : undefined, trace: requestTrace }, () => dispatchBehindAdminScopeGuard(routeCtx, () => dispatcher.dispatch(routeCtx)))
      if (dispatched) return

      res.writeHead(404)
      res.end('Not found')
    } catch (err) {
      if (isInvalidJsonBodyError(err, req)) {
        json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400)
        return
      }
      // A skill text over the ceiling (thrown by the db-layer writers of skills.content) is a 413 with the limit, whatever the route.
      if (answerSkillContentRefused(err, res)) return
      // A vault whose master key cannot be established safely is an operator problem with its own
      // token (503 vault_key_unavailable), not a generic 500 that hides the cause from the client.
      if (answerVaultKeyError(err, res)) return
      // A write the database refused for the caller's scope (42501) is a 403, not a server fault; logged and counted, not hidden.
      if (answerRlsRefusal(err, res, method, path)) return
      logger.error({ err }, 'Web szerver hiba')
      json(res, { error: 'internal_error', hint: 'Szerver hiba' }, 500)
    }
  }

  // The listener is synchronous on purpose (no-misused-promises): a rejection from anything outside the
  // route try/catch above is logged and answered, never an unhandled rejection.
  const server = http.createServer((req, res) => {
    void runAs.system('http-gate', () => handleRequest(req, res)).catch((err) => {
      logger.error({ err }, 'Web szerver hiba (kezeletlen)')
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      // Try to reclaim the port only if the listener is another node/dashboard
      // process owned by us. Blind `lsof -ti | xargs kill -9` would take down
      // whatever happens to be on the port (e.g. an unrelated dev server),
      // and under launchd it also race-kills the not-yet-dead predecessor.
      logger.warn({ port }, 'Web port foglalt, probalok felszabaditani...')
      try {
        const pidsRaw = (runLsof(['-ti', `:${port}`], 3000) ?? '').trim()
        const pids = pidsRaw.split('\n').map(s => s.trim()).filter(Boolean).map(Number).filter(n => Number.isFinite(n) && n > 0)
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        const victims: number[] = []
        for (const pid of pids) {
          if (pid === process.pid) continue
          let cmd = ''
          try {
            cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000, encoding: 'utf-8' }).trim()
          } catch { continue }
          if (uid !== null) {
            try {
              const ownerUid = parseInt(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid='], { timeout: 2000, encoding: 'utf-8' }).trim(), 10)
              if (Number.isFinite(ownerUid) && ownerUid !== uid) continue
            } catch { continue }
          }
          if (!/node|tsx/i.test(cmd)) {
            logger.warn({ port, pid, cmd }, 'Port held by non-node process -- refusing to kill')
            continue
          }
          victims.push(pid)
        }
        for (const pid of victims) {
          try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
        }
        if (victims.length) {
          setTimeout(() => {
            for (const pid of victims) {
              try {
                process.kill(pid, 0)
                try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
              } catch { /* gone */ }
            }
            server.listen(port, WEB_HOST, () => {
              logger.info({ port }, `Web dashboard: re-listen bound after port reclaim`)
            })
          }, 1500)
        } else {
          logger.error({ port }, 'Port foglalt de nem talaltunk felszabadithato node processt -- kilepes')
          process.exit(1)
        }
      } catch (e) {
        logger.error({ err: e }, 'Port-reclaim failed')
      }
    } else {
      logger.error({ err }, 'Web szerver hiba')
    }
  })

  server.listen(port, WEB_HOST, () => {
    logger.info({ port }, `Web dashboard: http://localhost:${port}`)
    // Do NOT log the shared bearer token, and do not put it in a URL either: launchd/journal/pipe
    // captures and browser history would carry a root-equivalent credential. The URL carries a
    // single-use enrollment code instead (10 minutes, in memory); the browser trades it for its own
    // revocable token. Printed to stderr so it shows in the interactive terminal but not in the
    // pino log stream. `npm run dashboard-url` prints a fresh one at any time.
    const { code } = issueEnrollCode()
    process.stderr.write(
      `\nDashboard access URL (single use, valid 10 minutes; \`npm run dashboard-url\` prints a new one):\n  ${enrollUrl(`http://127.0.0.1:${port}`, code)}\n\n`
    )
  })

  // Self-heal a SILENT listener failure. Under launchd, a `kickstart -k` can
  // race the dying predecessor's lingering socket: the EADDRINUSE reclaim +
  // re-listen path can leave this process ALIVE but not actually listening, with
  // no error (observed 2026-06-27 -- the success log above fired yet nothing was
  // bound, and the background loops started below kept running, so the dashboard
  // was deaf until a manual restart, which bound cleanly). A clean restart binds
  // reliably, so if the listener is not up we exit(1) and let launchd restart us
  // fresh rather than linger un-servable. Runs regardless of WEB_ONLY -- it is
  // about the HTTP listener, not the background services.
  //
  // The grace must comfortably exceed a SLOW-but-valid bind: restarting OVER a
  // wedged predecessor, the EADDRINUSE reclaim retries every ~1500ms until the
  // old socket finally releases -- observed up to ~5 MINUTES (2026-06-27). An
  // 8s grace would exit MID-bind and loop, so wait STARTUP_GRACE first. After
  // that, poll periodically so a mid-life listener drop is caught too, not just
  // a startup failure.
  const STARTUP_GRACE_MS = 7 * 60 * 1000
  const RELISTEN_POLL_MS = 60 * 1000
  setTimeout(() => {
    setInterval(() => {
      if (!server.listening) {
        logger.error({ port }, 'Web server not listening -- exiting(1) for a clean launchd restart')
        process.exit(1)
      }
    }, RELISTEN_POLL_MS).unref()
  }, STARTUP_GRACE_MS).unref()

  // WEB_ONLY=true disables all background services (scheduler, pollers, monitors).
  // Used for staging preview instances that must not conflict with the live fleet
  // (duplicate schedule execution, Telegram 409, tmux manipulation, etc.).
  const webOnly = process.env['WEB_ONLY'] === 'true'
  if (webOnly) {
    logger.info('[staging] WEB_ONLY mode: background services disabled')
  }

  const routerInterval = webOnly ? undefined : startMessageRouter()
  if (!webOnly) logger.info('Agent message router started (5s poll)')

  const scheduleInterval = webOnly ? undefined : startScheduleRunner()
  if (!webOnly) logger.info('Schedule runner started (60s poll)')

  // Pre-start the interactive agent worker (subscription backend) so the first
  // heartbeat / scheduled generation after boot does not pay the cold-boot
  // latency. runViaWorker still lazy-starts + restarts it on demand, so this is
  // a warm-up, not a hard dependency. Skipped on the SDK rollback backend.
  if (!webOnly && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/agent-worker.js')
      .then(m => { m.startWorkerSession(); logger.info('Interactive agent worker pre-started') })
      .catch(err => logger.warn({ err }, 'Failed to pre-start agent worker (will lazy-start on first use)'))
  }

  // WORKERBOOT1: nothing watched the worker sessions, so a death left no trace
  // and the cause stayed unknowable. This only notices and logs -- it does not
  // restart (the next request already re-creates the session) and does not try
  // to explain the death; that is what the log is for.
  let workerLivenessInterval: NodeJS.Timeout | undefined
  // The handle is assigned inside an async .then(), so a shutdown that runs
  // BEFORE the dynamic import resolves would clear an undefined and then the
  // import would start an interval nobody owns. A live setInterval keeps the
  // event loop alive, so that is not just a leak: the process would never exit.
  // The other monitors are synchronous calls and cannot hit this.
  let workerLivenessCancelled = false
  if (!webOnly && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/worker-liveness.js')
      .then(m => {
        if (workerLivenessCancelled) return
        workerLivenessInterval = m.startWorkerLivenessMonitor()
        logger.info('Worker liveness monitor started (60s poll)')
      })
      .catch(err => logger.warn({ err }, 'Failed to start the worker liveness monitor'))
  }

  const pluginMonitorInterval = webOnly ? undefined : startChannelPluginMonitor()
  if (!webOnly) logger.info('Channel plugin health monitor started (60s poll)')

  // Plan rotation: measures the main agent's plan from the statusLine snapshots and, in act mode only,
  // moves it. Mode default is observe (logs what it would do); WEB_ONLY / isolated instances never start it.
  bootPlanRotationMonitor(webOnly)

  // Userbot inbound-probe (gold-standard deafness detector). Safe no-op until
  // the prober session file + allowlist are configured. Wrapped so a failure
  // never crashes server startup.
  if (!webOnly) {
    try {
      startInboundProber()
    } catch (err) {
      logger.warn({ err }, 'Inbound prober failed to start')
    }
  }

  const channelHealthInterval = webOnly ? undefined : startChannelHealthMonitor()
  if (!webOnly) logger.info('Channel MCP health monitor started (60s poll, 45s offset)')


  const stuckInputInterval = webOnly ? undefined : startStuckInputWatcher()
  if (!webOnly) logger.info('Stuck-input watcher started (15s poll, 20s offset)')

  const stuckToolCallInterval = webOnly ? undefined : startStuckToolCallWatcher()
  if (!webOnly) logger.info('Stuck-tool-call watcher started (30s poll, 35s offset)')

  const inboxNudgeInterval = webOnly ? undefined : startInboxNudgeWatcher()
  if (!webOnly) logger.info('Inbox nudge watcher started (20s poll, 55s offset)')

  const reauthHealerInterval = webOnly ? undefined : startReauthHealer()
  if (!webOnly && reauthHealerInterval) logger.info('Reauth healer started (3min poll, 90s offset)')

  const autoRestartInterval = webOnly ? undefined : startAutoRestartRunner()
  if (!webOnly) logger.info('Auto-restart runner started (60s poll, 40s offset)')

  const claudeUpdateRolloutInterval = webOnly ? undefined : startClaudeUpdateRolloutRunner()
  if (!webOnly) logger.info('Claude update rollout runner started (60s poll, idle-only, no-op until an update lands)')

  const modelFallbackInterval = webOnly ? undefined : startModelFallbackRunner()
  if (!webOnly) logger.info('Model-fallback runner started (60s poll, 50s offset)')

  const contextGuardInterval = webOnly ? undefined : startContextGuardRunner()
  if (!webOnly) logger.info('Context-guard runner started (5min poll, 4.5min initial delay)')

  if (!webOnly) {
    startContextRestartGateRunner()
    logger.info('Context-restart gate runner started (per-agent poll, 3min initial delay)')
  }

  if (!webOnly) { startImportCrawler(); logger.info('Import crawler started (15min poll, 30s startup delay)') }

  const updateCheckerInterval = webOnly ? undefined : startUpdateChecker()
  if (!webOnly) logger.info('Update checker started (15min poll)')

  const blackboardStaleInterval = webOnly ? undefined : startBlackboardStaleSweeper(getInflightScheduleAgents)
  const channelDriftInterval = webOnly ? undefined : startChannelCredentialDriftSweeper()
  if (!webOnly) logger.info('Blackboard stale sweeper started (5min sweep)')

  const otelPushInterval = webOnly ? undefined : startOtelPushExporter()
  if (!webOnly) logger.info('OTel push exporter started (30s poll, config-gated)')

  const workspaceDocsTtlInterval = webOnly ? undefined : startWorkspaceDocsTtlSweeper()
  if (!webOnly) logger.info('Workspace-docs TTL sweeper started (5min sweep)')

  const federationPollerInterval = webOnly ? undefined : startFederationPoller()
  if (!webOnly) logger.info('Federation manifest poller started (10min poll, 25s offset)')

  const capabilityRunnerInterval = webOnly ? undefined : startCapabilitySummaryRunner()
  if (!webOnly) logger.info('Capability summary runner started (5min poll, 65s offset; idle while federation is off)')

  // Collect token usage from JSONL transcripts every 5 minutes so the
  // run-history token estimates (and anything gating on them, e.g. the
  // context-watchdog hook -- formerly also the now-retired
  // context-compact-monitor heartbeat) stay fresh. Previously 1h -- that
  // staleness window let a stale high reading survive a restart and drive a
  // false-positive compact trigger (context watchdog, phase 1).
  // Sweep timed-out pending approvals every minute
  const approvalTimeoutInterval = startApprovalTimeoutSweeper()

  // Hourly sweep of expired browser-login sessions (7d idle / 30d absolute).
  // Runs regardless of WEB_ONLY -- it is a cheap indexed delete on the shared DB
  // and keeps auth_sessions from growing unboundedly on any instance.
  // The device-key sweep is asynchronous now, so the body is its own async function with its own try/catch:
  // the timer callback stays synchronous (no floating Promise) and a failed sweep is still only a warning.
  const sweepAuthState = async (): Promise<void> => {
    try {
      const swept = await sweepExpiredSessions()
      if (swept > 0) logger.info({ swept }, 'Expired auth sessions swept')
      const sweptKeys = await sweepExpiredDeviceKeys()
      if (sweptKeys > 0) logger.info({ swept: sweptKeys }, 'Expired device keys swept')
    } catch (err) {
      logger.warn({ err }, 'Auth session sweep failed')
    }
  }
  const authSessionSweepInterval = setInterval(systemJob('auth-state-sweep', () => { void sweepAuthState() }), 60 * 60 * 1000)
  const dbContextReportInterval = startDbContextReport()

  const tokenCollectInterval = webOnly ? undefined : setInterval(systemJob('token-usage-collector', () => {
    collectTokenUsage().catch(err => logger.warn({ err }, 'Periodic token usage collection failed'))
  }), 5 * 60 * 1000)
  if (!webOnly) {
    runAs.system('token-usage-collector', () => collectTokenUsage()).catch(err => logger.warn({ err }, 'Startup token usage collection failed'))
    logger.info('Token usage auto-collect started (5min poll + startup)')
  }

  // NOTE: startMcpListChecker() is intentionally NOT called here.
  //
  // Root cause: calling `claude mcp list` at boot time (30s delay) spawns the
  // Telegram plugin for a health check. The plugin claims the bot-token poller
  // slot, which 409-kills the live session-bridge process that already holds
  // the same token. On every deploy this caused the Telegram channel to go
  // offline within 33s of startup (3/3 observed deploys, 2026-06-04).
  //
  // The Connectors page already has a manual "Refresh" button that calls
  // refreshMcpListCache() on demand. The cache starts empty; users see their
  // connectors after the first manual refresh.
  //
  // Related: PR #269 fixed a DIFFERENT 409 source (runtime poller-flapping /
  // channel-coordinator 409 cooldown hysteresis). That fix and this one are
  // complementary -- both 409 vectors must be addressed.

  // Warm the main agent's bot username cache so /api/main-agent returns @username on
  // the first dashboard load. Re-fetched lazily otherwise.
  refreshMainAgentBotUsername().catch(() => {})

  // Reconcile the federation onboarding block in the main agent's CLAUDE.md
  // EARLY (before the channels session may read the file) and only on live
  // instances: a WEB_ONLY staging copy must never rewrite the persona file
  // (do NOT copy the hook backfill's ungated placement). The ensure heals
  // the two known loss vectors: update.sh --regen-claudemd and a stale
  // dashboard-editor buffer PUT.
  if (!webOnly) {
    ensureFederationClaudeMdSection()
    ensureAutonomySection(MAIN_AGENT_ID)
    ensureWorkDocSection(MAIN_AGENT_ID)
    ensureKanbanProgressSection(MAIN_AGENT_ID)
  }

  // ADR-001: on startup, reconnect agents whose tmux sessions survived the
  // dashboard restart (context preserved) and relaunch those whose sessions
  // are gone (accepting lost context). Fire-and-forget: errors are logged
  // internally and never bubble to the caller.
  if (!webOnly) {
    // Drop a main-agent entry an earlier run left in the stored set before anything reads it. The prune is a
    // (now asynchronous) system_config write and must finish BEFORE reconcileAgentsOnStartup() reads the set, so
    // both run in order inside the one boot-sequence task. A failed prune is logged and never blocks the reconcile.
    runAs.system('boot-sequence', async () => {
      try { await pruneMainAgentFromDesired() } catch (err) { logger.warn({ err }, 'desired-state prune failed (non-fatal)') }
      await reconcileAgentsOnStartup()
    }).catch(err =>
      logger.warn({ err }, 'startup-reconciliation: uncaught error (non-fatal)'),
    )

    // On SIGTERM: flush which agents are running so the next startup has
    // accurate desired-state data even after an unclean shutdown. One-time
    // registration inside server.listen so it only fires on the live instance,
    // not on WEB_ONLY staging. index.ts's shutdown() runs it before it closes the database.
    registerSigtermFlush('desired-run-state', () => runAs.system('shutdown-flush', () => flushRunningStateToDesired()))
  }

  // Backfill the PreCompact hook into existing agents' settings.json so the
  // auto-skill / auto-memory flow runs on context compaction. No-op if the
  // agent already has its own hooks block.
  //
  // Guarded: a worktree checkout or a WEB_ONLY staging instance must NEVER
  // register hooks -- its PROJECT_ROOT is temporary, and baking it into the
  // user-global ~/.claude/settings.json leaves stale absolute paths behind
  // once the worktree is deleted. A failing (exit 2) UserPromptSubmit hook
  // then BLOCKS every prompt and deafens the main agent (2026-07-11 incident).
  const hookDecision = shouldRegisterHooks({ projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir() })
  if (!hookDecision.register) {
    logger.info({ reason: hookDecision.reason, projectRoot: PROJECT_ROOT }, 'Hook registration skipped')
  } else {
    try {
      const patched: string[] = []
      const stalePatched: string[] = []
      const egressPatched: string[] = []
      const bashParserPatched: string[] = []
      const destructivePatched: string[] = []
      const authAdminPatched: string[] = []
      const shellRescanPatched: string[] = []
      const tenantPatched: string[] = []
      const govPatched: string[] = []
      const onFailurePatched: string[] = []
      const policyPatched: string[] = []
      const policyLeftManual: string[] = []
      const skillUsagePatched: string[] = []
      const watchdogPatched: string[] = []
      const toolLogPatched: string[] = []
      const quarantineAgents: string[] = []
      const pruned: string[] = []
      // Include the main agent (MAIN_AGENT_ID) so the voice hook is also seeded
      // into ~/.claude/settings.json alongside existing hooks (e.g. telegram_progress.py).
      for (const agentName of [MAIN_AGENT_ID, ...listAgentNames()]) {
        // Self-heal FIRST: drop entries this app previously wrote whose script
        // file no longer exists (e.g. a deleted worktree instance's paths), so
        // the re-registration below lands on a clean, unblocked settings file.
        pruned.push(...pruneStaleHooksFromSettingsFile(agentSettingsPath(agentName)))
        if (ensureAgentHooks(agentName)) patched.push(agentName)
        if (ensureAgentStalenessHook(agentName)) stalePatched.push(agentName)
        if (ensureEgressGate(agentName)) egressPatched.push(agentName)
        if (ensureBashEgressParser(agentName)) bashParserPatched.push(agentName)
        if (ensureDestructiveGate(agentName)) destructivePatched.push(agentName)
        if (ensureAuthAdminGate(agentName)) authAdminPatched.push(agentName)
        if (ensureShellRescanGuard(agentName)) shellRescanPatched.push(agentName)
        if (ensureTenantHooks(agentName)) tenantPatched.push(agentName)
        if (ensureGovernanceGateCommands(agentName)) govPatched.push(agentName)
        if (ensureGateOnFailure(agentName)) onFailurePatched.push(agentName)
        const policySync = ensureHookPolicySection(agentName)
        if (policySync === 'added' || policySync === 'updated' || policySync === 'replaced') policyPatched.push(agentName)
        else if (policySync === 'left-manual') policyLeftManual.push(agentName)
        if (ensureSkillUsageMatcher(agentName)) skillUsagePatched.push(agentName)
        // No-op for MAIN_AGENT_ID (already covered via the project-tracked
        // .claude/settings.json) -- see ensureContextWatchdogHook's own comment.
        if (ensureContextWatchdogHook(agentName)) watchdogPatched.push(agentName)
        if (ensureToolLogHooks(agentName)) toolLogPatched.push(agentName)
        quarantineAgents.push(agentName)
      }
      // ensureQuarantineReader is asynchronous (egress allowlist from the db facade) and this function stays
      // synchronous, so the step runs behind the loop; it logs its own failures (see quarantine-backfill.ts).
      void backfillQuarantineReaders(quarantineAgents, ensureQuarantineReader)
      // EGRESSSELFEDIT824: hash baseline + a report of every change to the allowlist, by any
      // route. Inside the hook-registration branch on purpose: only the instance that owns the
      // hooks watches the shared store, a worktree / WEB_ONLY instance does not.
      watchEgressAllowlistBaseline(STORE_DIR, (report) => {
        queueAllowlistReport(report).catch((err: unknown) => logger.warn({ err }, 'egress allowlist baseline: could not queue the change report'))
      })
      if (pruned.length) logger.info({ pruned }, 'Stale hook entries pruned from agent settings.json')
      if (patched.length) logger.info({ patched }, 'PreCompact hook backfilled into agent settings.json')
      if (stalePatched.length) logger.info({ patched: stalePatched }, 'staleness-guard UserPromptSubmit hook backfilled into agent settings.json')
      if (egressPatched.length) logger.info({ patched: egressPatched }, 'egress-gate WebFetch hook backfilled into agent settings.json')
      if (bashParserPatched.length) logger.info({ patched: bashParserPatched }, 'bash-egress-parser Bash hook backfilled into agent settings.json')
      if (tenantPatched.length) logger.info({ patched: tenantPatched }, 'tenant-context + tenant-skill-gate hooks backfilled into agent settings.json')
      if (destructivePatched.length) logger.info({ patched: destructivePatched }, 'destructive-gate Bash hook backfilled into agent settings.json')
      if (authAdminPatched.length) logger.info({ patched: authAdminPatched }, 'auth-admin-gate Bash hook backfilled into agent settings.json')
      if (shellRescanPatched.length) logger.info({ patched: shellRescanPatched }, 'shell-rescan-guard Bash hook backfilled into agent settings.json')
      if (govPatched.length) logger.info({ patched: govPatched }, 'governance gate hook commands upgraded to absolute node path in agent settings.json')
      if (policyPatched.length) logger.info({ patched: policyPatched }, 'hook policy section written to agent CLAUDE.md')
      if (policyLeftManual.length) logger.warn({ agents: policyLeftManual }, 'hook policy section in agent CLAUDE.md is hand-edited, differs from the known old text or has an unpaired generated marker: left as is, it still carries the old wording')
      if (onFailurePatched.length) logger.info({ patched: onFailurePatched }, 'onFailure:block set on the gate hook entries of agent settings (a respawn applies it)')
      if (skillUsagePatched.length) logger.info({ patched: skillUsagePatched }, 'skill-usage-capture PostToolUse matcher widened to Skill|Read|Bash in agent settings.json')
      if (watchdogPatched.length) logger.info({ patched: watchdogPatched }, 'context-watchdog PostToolUse hook backfilled into sub-agent settings.json')
      if (toolLogPatched.length) logger.info({ patched: toolLogPatched }, 'tool-log-capture tool call hooks backfilled into sub-agent settings.json')
    } catch (err) {
      logger.warn({ err }, 'Agent hook backfill skipped')
    }
  }

  if (!webOnly) {
    try {
      ensureDefaultScheduledTasks()
      logger.info('Default scheduled tasks seeded')
    } catch (err) {
      logger.warn({ err }, 'Scheduled tasks seed skipped')
    }
    try {
      const seeded = await seedSchedulesFromFilesIfEmpty()
      if (seeded > 0) logger.info({ seeded }, 'Schedules table seeded from files')
    } catch (err) {
      logger.warn({ err }, 'Schedule DB seed skipped')
    }
    try {
      // The nightly memory maintenance moved from an inline curl chain to a script; an install that still has the stock chain follows.
      if (await ensureMemoryMaintenanceCommand()) logger.info('memory-maintenance task moved to scripts/memory-maintenance.sh')
    } catch (err) {
      logger.warn({ err }, 'memory-maintenance command migration skipped')
    }
    try {
      // After the file seed above: an empty table must still get the shipped file seeds first.
      if (await ensureClaudeUpdateTask()) logger.info('Weekly claude-update task seeded')
    } catch (err) {
      logger.warn({ err }, 'claude-update task seed skipped')
    }
    try {
      if (await ensureDailyLogSummaryTask()) logger.info('Evening daily-log-summary task seeded')
    } catch (err) {
      logger.warn({ err }, 'daily-log-summary task seed skipped')
    }
    try {
      // update.sh refreshed shipped skill files: bring their DB rows along before the regen writes rows back over files.
      const refreshed = await applySeedSkillRefreshMarker()
      if (refreshed.applied > 0 || refreshed.errors > 0) logger.info(refreshed, 'Refreshed seed skills applied to the DB')
    } catch (err) {
      logger.warn({ err }, 'Seed skill refresh apply skipped')
    }
    try {
      // Companion files (scripts/, references/) that only exist on disk go into the DB first.
      const companions = await importSkillCompanionFilesFromDisk()
      if (companions.seeded > 0) logger.info({ seeded: companions.seeded }, 'Skill companion files imported into the DB')
    } catch (err) {
      logger.warn({ err }, 'Skill companion file import skipped')
    }
    try {
      // After the seed refresh and the companion import, so the first revision of a skill sees its settled state.
      const baselines = await backfillSkillBaselines()
      if (baselines.written > 0 || baselines.errors > 0) logger.info(baselines, 'Skill baseline revisions written')
    } catch (err) {
      logger.warn({ err }, 'Skill baseline backfill skipped')
    }
    // Tenant skill files belong to running agents only: the startup regen writes them for those and prunes the rest.
    setTenantSkillAgentProbe(isAgentSessionRunning)
    try {
      const regen = await regenSkillFilesFromSQL()
      if (regen.enabled) {
        logger.info({ written: regen.written, skipped: regen.skipped, errors: regen.errors }, 'Skill files regenerated from SQL')
      }
    } catch (err) {
      logger.warn({ err }, 'Skill file regen skipped')
    }
    try {
      // Skills that are in the DB but not on disk (fresh restore, regen switched off, a failed write): say so once.
      const gaps = await findSkillFileGaps()
      const missing = gaps.skillFiles.length + gaps.companionFiles.length + gaps.tenantCopies.length
      if (gaps.foreignRows) {
        // A count only: the ids are the data of another tenant.
        logger.warn({ rows: gaps.foreignRows.length }, 'Canonical skill rows belong to a tenant that is not the home tenant of their agent; no file is generated from them (see `npx tsx scripts/regen-skills.ts --check`)')
      }
      if (missing > 0) {
        logger.warn(
          { skills: gaps.skillFiles.length, companionFiles: gaps.companionFiles.length, tenantCopies: gaps.tenantCopies.length, sample: [...gaps.skillFiles, ...gaps.companionFiles, ...gaps.tenantCopies].slice(0, 5) },
          'Skills exist in the DB but their files are missing on disk; run `npx tsx scripts/regen-skills.ts --force` (see the operations guide, "After a restore") or remove SKILL_SQL_REGEN=0',
        )
      }
    } catch (err) {
      logger.warn({ err }, 'Skill file gap check skipped')
    }
  }

  // Not awaited: the server is already up and the sweep only re-arms timers for tasks that survived the restart.
  runAs.system('boot-sequence', () => sweepOrphanedBackgroundTasks()).catch((err) => logger.warn({ err }, 'Background task sweep skipped'))

  try {
    const swept = sweepOrphanTaskStates(Date.now())
    if (swept > 0) logger.info({ swept }, 'Orphan agent task-state records swept')
  } catch (err) {
    logger.warn({ err }, 'Task-state orphan sweep skipped')
  }

  const origClose = server.close.bind(server)
  server.close = (cb?: (err?: Error) => void) => {
    clearInterval(routerInterval)
    clearInterval(scheduleInterval)
    if (pluginMonitorInterval) clearInterval(pluginMonitorInterval)
    stopPlanRotationMonitor()
    workerLivenessCancelled = true
    if (workerLivenessInterval) clearInterval(workerLivenessInterval)
    clearInterval(channelHealthInterval)
    clearInterval(stuckInputInterval)
    clearInterval(stuckToolCallInterval)
    if (inboxNudgeInterval) clearInterval(inboxNudgeInterval)
    if (reauthHealerInterval) clearInterval(reauthHealerInterval)
    clearInterval(autoRestartInterval)
    if (claudeUpdateRolloutInterval) clearInterval(claudeUpdateRolloutInterval)
    clearInterval(modelFallbackInterval)
    clearInterval(contextGuardInterval)
    clearInterval(approvalTimeoutInterval)
    clearInterval(authSessionSweepInterval)
    clearInterval(dbContextReportInterval)
    stopImportCrawler()
    fleetLiveHubs.stop()
    clearInterval(updateCheckerInterval)
    if (blackboardStaleInterval) clearInterval(blackboardStaleInterval)
    if (channelDriftInterval) clearInterval(channelDriftInterval)
    if (otelPushInterval) clearInterval(otelPushInterval)
    if (workspaceDocsTtlInterval) clearInterval(workspaceDocsTtlInterval)
    if (federationPollerInterval) clearInterval(federationPollerInterval)
    if (capabilityRunnerInterval) clearInterval(capabilityRunnerInterval)
    clearInterval(tokenCollectInterval)
    return origClose(cb)
  }

  return server
}
