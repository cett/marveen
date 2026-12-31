import { existsSync } from 'node:fs'
import { logger } from '../../logger.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { agentDir, writeAgentRemoteConfig } from '../agent-config.js'
import { readAutoRestartConfig, writeAutoRestartConfig } from '../auto-restart-store.js'
import { readContextGuardConfig, writeContextGuardConfig } from '../context-guard-store.js'
import { getContextGuardStatus } from '../context-guard-runner.js'
import {
  startAgentProcess,
  stopAgentProcess,
  restartAgentProcess,
  getAgentProcessInfo,
} from '../agent-process.js'
import { agentSessionName } from '../agent-process-session.js'
import { addDesiredAgent, removeDesiredAgent } from '../agent-desired-state.js'
import { isMainChannelsAgent, MAIN_CHANNELS_SESSION } from '../main-agent.js'
import { hardRestartMainAgentChannels } from '../channel-monitor.js'
import { gateManualRestart, restartRefusal, wantsForceRestart } from '../manual-restart-gate.js'
import { checkConfigPutFields } from '../agent-put-fields.js'
import { DEFAULT_AUTO_RESTART } from '../../auto-restart.js'
import { DEFAULT_CONTEXT_GUARD } from '../../context-guard.js'
import { claimPendingForAgent, markMessageFailed, agentBelongsToTenant, resolveAgentOwningTenantId } from '../../db.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from '../agent-message-wrap.js'
import { openDeliveryGate } from '../sender-routing-wire.js'
import { readBody, json } from '../http-helpers.js'
import { remoteRunStateCache, remotePaneCache, assertAgentExists } from './agents-helpers.js'
import type { RouteContext } from './types.js'

// Max inter-agent messages a single main-agent inbox drain returns. The rest
// stay pending (FIFO) for the next turn's drain -- bounds the context a single
// turn absorbs, mirroring the router's MAX_MESSAGES_PER_TICK.
const INBOX_DRAIN_CAP = 10

// Own-tenant-vs-cross-tenant check for the two per-agent settings routes
// below (context-guard, auto-restart -- agent_settings, migration 0058,
// #985 group 3/8). Admin bypasses entirely. A non-admin whose tenant does
// not have `name` enabled (agentBelongsToTenant, db/agents.ts) gets 403 for
// BOTH read and write, so a cross-tenant caller can't even discover another
// tenant's guard/restart config. Unlike egress-allowlist (group 1,
// admin-only writes -- an external hook unions every tenant's rows into one
// fleet-wide policy), these settings are read and enforced entirely inside
// this backend process per agent_id, so tenant-scoping here does not expand
// any OTHER tenant's effective policy (see rbac.ts's
// ENDPOINT_PERMISSION_REGEX_TABLE comment for the full rationale).
//
// A fleet-internal agent with no tenant association at all (e.g. the main
// coordinator, or a backend-dev agent never offered to a B2B tenant) has an
// empty agentBelongsToTenant match set for every tenantId -- so this falls
// back to admin-only for exactly those agents, matching today's real-world
// operational shape (only the admin dashboard token manages them) without
// a special case.
async function crossTenantAgentSettingsBlocked(ctx: RouteContext, name: string): Promise<boolean> {
  if (ctx.role === 'admin') return false
  const callerTenant = ctx.tenantId ?? 'default'
  return !await agentBelongsToTenant(name, callerTenant)
}

export async function tryHandleAgentsProcess(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  const autoRestartMatch = path.match(/^\/api\/agents\/([^/]+)\/auto-restart$/)
  if (autoRestartMatch && method === 'PUT') {
    const name = decodeURIComponent(autoRestartMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'not_found', hint: 'Agent not found' }, 404); return true }
    if (await crossTenantAgentSettingsBlocked(ctx, name)) { json(res, { error: 'forbidden', hint: 'Agent not in your tenant' }, 403); return true }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400); return true }
    const arFields = checkConfigPutFields(data, Object.keys(DEFAULT_AUTO_RESTART))
    if (!arFields.ok) {
      json(res, { error: arFields.code, field: arFields.rejected[0], hint: arFields.message }, 400)
      return true
    }
    const owningTenant = await resolveAgentOwningTenantId(name)
    const saved = await writeAutoRestartConfig(name, data, owningTenant)
    json(res, { ok: true, autoRestart: saved })
    return true
  }

  // GET/PUT /api/agents/:name/context-guard -- per-agent context-guard config
  // (kanban #81). Default-off (opt-in): a GET for an agent with no store entry
  // returns the disabled defaults. PUT normalizes server-side like auto-restart,
  // and like auto-restart it rejects unknown keys instead of swallowing them.
  const contextGuardMatch = path.match(/^\/api\/agents\/([^/]+)\/context-guard$/)
  if (contextGuardMatch && (method === 'GET' || method === 'PUT')) {
    const name = decodeURIComponent(contextGuardMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'not_found', hint: 'Agent not found' }, 404); return true }
    if (await crossTenantAgentSettingsBlocked(ctx, name)) { json(res, { error: 'forbidden', hint: 'Agent not in your tenant' }, 403); return true }
    if (method === 'GET') {
      json(res, { ok: true, contextGuard: readContextGuardConfig(name) })
      return true
    }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400); return true }
    const cgFields = checkConfigPutFields(data, Object.keys(DEFAULT_CONTEXT_GUARD))
    if (!cgFields.ok) {
      json(res, { error: cgFields.code, field: cgFields.rejected[0], hint: cgFields.message }, 400)
      return true
    }
    const owningTenant = await resolveAgentOwningTenantId(name)
    const saved = await writeContextGuardConfig(name, data, owningTenant)
    json(res, { ok: true, contextGuard: saved })
    return true
  }

  // GET /api/context-guard -- live guard status (phase + measured context pct)
  // for every agent, main included.
  if (path === '/api/context-guard' && method === 'GET') {
    json(res, { ok: true, agents: getContextGuardStatus() })
    return true
  }

  // PUT /api/agents/:name/remote -- set or clear the remote host + workdir that
  // makes this agent's tmux session run on another machine over ssh. Empty
  // strings clear the fields (revert to local). The main agent is always local.
  const remoteCfgMatch = path.match(/^\/api\/agents\/([^/]+)\/remote$/)
  if (remoteCfgMatch && method === 'PUT') {
    const name = decodeURIComponent(remoteCfgMatch[1])
    if (name === MAIN_AGENT_ID) { json(res, { error: 'not_supported', hint: 'Main agent is always local' }, 400); return true }
    if (!assertAgentExists(name, res)) return true
    const body = await readBody(req)
    let data: { host?: string; workdir?: string }
    try { data = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400); return true }
    const result = writeAgentRemoteConfig(name, data.host ?? '', data.workdir ?? '')
    if (!result.ok) { json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}) }, 400); return true }
    // Config changed -> drop any cached status so the next poll reflects it.
    remoteRunStateCache.invalidate(name)
    remotePaneCache.invalidate(name)
    json(res, { ok: true, remoteHost: result.remote.host, remoteWorkdir: result.remote.workdir })
    return true
  }

  const startMatch = path.match(/^\/api\/agents\/([^/]+)\/start$/)
  if (startMatch && method === 'POST') {
    const name = decodeURIComponent(startMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'not_supported', hint: 'Main agent lifecycle is service-managed; use /api/main-agent/restart for recovery' }, 400)
      return true
    }
    if (!assertAgentExists(name, res)) return true
    // Optional { "fresh": true } body -> no `--continue`. Required for channel
    // agents on Claude Code 2.1.193, where a `--continue` resume does not load
    // the --channels plugin MCP server (agent comes up deaf).
    let startFresh = false
    try { startFresh = JSON.parse((await readBody(req)).toString() || '{}').fresh === true } catch {}
    const result = await startAgentProcess(name, { fresh: startFresh })
    // Record operator intent so the monitor keeps this agent up across shared
    // tmux-server restarts / reboots (see agent-desired-state.ts).
    if (result.ok || result.error === 'conflict') await addDesiredAgent(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}) }, result.error === 'not_found' ? 404 : result.error === 'conflict' ? 409 : result.error === 'internal_error' ? 500 : 400)
    return true
  }

  const stopMatch = path.match(/^\/api\/agents\/([^/]+)\/stop$/)
  if (stopMatch && method === 'POST') {
    const name = decodeURIComponent(stopMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'not_supported', hint: 'Main agent lifecycle is service-managed; use /api/main-agent/restart for recovery' }, 400)
      return true
    }
    const result = await stopAgentProcess(name)
    // Explicit stop clears intent so the monitor will not resurrect it.
    await removeDesiredAgent(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}) }, result.error === 'conflict' ? 409 : result.error === 'internal_error' ? 500 : 400)
    return true
  }

  // Main-agent inbox PULL (drain-inbox): atomically CLAIM the main agent's
  // pending inter-agent messages and return them already WRAPPED (single-source
  // security framing via agent-message-wrap), for the UserPromptSubmit hook to
  // print into the agent's context. The router skips main-agent tmux delivery,
  // so this is the SOLE delivery path for the main agent -- which is why it is
  // restricted to the main agent (serving a sub-agent here would double-deliver
  // alongside the router's still-active tmux push). Auth is the global /api
  // bearer gate. One quick claim+wrap per turn (NOT a hot loop -> not the #498
  // self-HTTP event-loop hazard).
  const drainMatch = path.match(/^\/api\/agents\/([^/]+)\/drain-inbox$/)
  if (drainMatch && method === 'POST') {
    const name = decodeURIComponent(drainMatch[1])
    if (name !== MAIN_AGENT_ID) {
      json(res, { error: 'not_supported', hint: 'drain-inbox is main-agent only (sub-agents use the router push path)' }, 400)
      return true
    }
    // Sender routing (SENDER_ROUTING_MODE) on the pull path too: this is the main agent's only delivery path, and
    // the rows it claims include the channel coordinator's direct inserts. enforce: a refused row is closed
    // (refused) and not shown; audit: logged only.
    // The gate is opened BEFORE the claim: the claim flips the rows to 'delivered', and a row that is claimed but never
    // shown would stay 'delivered' for good (the next drain only claims pending rows). If the verdict is impossible
    // (enforce mode, routing context unreadable) nothing is claimed: the rows stay pending and the next drain asks again.
    const gate = await openDeliveryGate()
    if (!gate.open) {
      json(res, { count: 0, text: '' })
      return true
    }
    const claimed = await gate.judge(await claimPendingForAgent(name, INBOX_DRAIN_CAP))
    const blocks: string[] = []
    for (const msg of claimed) {
      // The framing takes the tenant rule from the SAME gate (the same snapshot) that judged the row above.
      const cls = classifyAgentMessage(msg.from_agent, msg.to_agent, gate.tenantPeer)
      if (!cls) {
        // The claim already flipped the row to 'delivered'; a silent skip
        // here is invisible message loss (delivered in the DB, never shown
        // to the agent, no log, no retry). Surface it like the router does.
        logger.warn({ id: msg.id, rawFrom: msg.from_agent }, 'drain-inbox: message rejected, from_agent cannot be framed safely')
        if (!await markMessageFailed(msg.id, 'Invalid or empty from_agent')) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        continue
      }
      const { prefix, wrapped } = wrapAgentMessageForDelivery(cls.category, cls.safeFrom, msg.from_agent, msg.content, msg.id, msg.origin_note)
      blocks.push(prefix + wrapped)
    }
    json(res, { count: blocks.length, text: blocks.join('\n\n') })
    return true
  }

  const restartMatch = path.match(/^\/api\/agents\/([^/]+)\/restart$/)
  if (restartMatch && method === 'POST') {
    const name = decodeURIComponent(restartMatch[1])
    // The main agent runs in the systemd/launchd-managed `<id>-channels` session,
    // not the `agent-<name>` template. Restart it through the channels helper --
    // the agent-process path would spawn a rogue duplicate session and fire
    // `/remote-control` (needs a full-scope login token the agent lacks). Mirror
    // the precedent in the channels-config handler above. Sub-agents unchanged.
    // A manual restart does not cut a running turn (main or sub-agent). A stuck agent can read busy for good, so
    // only an explicit {"force": true} body skips the gate (logged); the dashboard button sends no body. The gate
    // is route-only: context-guard, watchdog and auto-restart call the restart helpers directly.
    const body = await readBody(req)
    const force = wantsForceRestart(body)
    if (isMainChannelsAgent(name)) {
      if (force) {
        logger.warn({ route: path, agent: name }, 'manual main restart forced past the pane gate')
      } else {
        const gate = await gateManualRestart(MAIN_CHANNELS_SESSION)
        if (!gate.allow) { json(res, restartRefusal(gate, path), 409); return true }
      }
      const r = hardRestartMainAgentChannels()
      if (r.ok) { json(res, { ok: true }); return true }
      json(res, { error: 'internal_error', hint: r.error || 'Restart failed' }, 500)
      return true
    }
    if (!assertAgentExists(name, res)) return true
    if (force) {
      logger.warn({ route: path, agent: name }, 'manual agent restart forced past the pane gate')
    } else {
      const gate = await gateManualRestart(agentSessionName(name))
      if (!gate.allow) { json(res, restartRefusal(gate, path), 409); return true }
    }
    // Optional { "fresh": true } body -> no `--continue` (see /start note).
    let restartFresh = false
    try { restartFresh = JSON.parse(body.toString() || '{}').fresh === true } catch {}
    const result = await restartAgentProcess(name, { fresh: restartFresh })
    // Same operator-intent record as /start: a restart of a stopped agent starts it, and the monitor must keep it up
    // across shared tmux-server restarts (see agent-desired-state.ts). A refused or failed restart records nothing.
    if (result.ok || result.error === 'conflict') await addDesiredAgent(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}) }, result.error === 'not_found' ? 404 : result.error === 'conflict' ? 409 : result.error === 'internal_error' ? 500 : 400)
    return true
  }

  const statusMatch = path.match(/^\/api\/agents\/([^/]+)\/status$/)
  if (statusMatch && method === 'GET') {
    const name = decodeURIComponent(statusMatch[1])
    if (!assertAgentExists(name, res)) return true
    json(res, getAgentProcessInfo(name))
    return true
  }

  return false
}
