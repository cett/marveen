// The metrics the dashboard process exports over OTLP, declared in one place (registry: src/otel-metrics.ts).
//
// Privacy rule for everything here: event types, statuses, agent and schedule names, tenant ids and numbers
// only. Never message text, task prompts, Telegram content or user names. Each metric lists the attribute keys
// it may carry; anything else is dropped by the registry.

import {
  countIncomingEventsBySourceStatus, countPendingAgentMessages, oldestPendingAgentMessageAt, oldestPendingIncomingEventBySource,
} from './db/otel-gauges.js'
import { defineCounter, defineGauge, defineHistogram, defineObservableCounter, otelCount, otelRecord } from './otel-metrics.js'
import { getGateDecisionCounts } from './db/otel-logs.js'
import { getAppLogDropped } from './otel-app-logs.js'

// ── Exporter health (src/web/otel-push-exporter.ts) ──────────────────────────
// The attribute key is in our own namespace on purpose: a bare "signal" would collide with anything a backend
// or another exporter labels the same way, and the key is what dashboards filter on (documented, pinned by a test).
const SIGNAL_ATTR = 'fleet.otel.signal'
defineCounter('fleet.otel.export.failures', '{request}', [SIGNAL_ATTR])
defineCounter('fleet.otel.export.rejected', '{item}', [SIGNAL_ATTR])

export function countExportFailure(signal: 'traces' | 'metrics' | 'logs'): void {
  otelCount('fleet.otel.export.failures', { [SIGNAL_ATTR]: signal })
}
export function countExportRejected(signal: 'traces' | 'metrics' | 'logs', items: number): void {
  otelCount('fleet.otel.export.rejected', { [SIGNAL_ATTR]: signal }, items)
}

// ── Scheduled tasks (src/db/tasks.ts appendTaskRun, src/web/command-task.ts) ─
defineCounter('fleet.schedule.runs', '{run}', ['schedule', 'status'])
defineHistogram('fleet.schedule.run.duration', 's', ['schedule', 'status'])

// One task_runs row = one occurrence with its outcome (fired, fired_late, error, skipped_*, missed, lost ...).
export function countScheduleRun(schedule: string, status: string): void {
  otelCount('fleet.schedule.runs', { schedule, status })
}
// Only a command task is run (and timed) by the scheduler itself; an LLM task is a prompt typed into an
// agent's session, and nothing in the runner sees it finish.
export function recordScheduleRunDuration(schedule: string, seconds: number, ok: boolean): void {
  otelRecord('fleet.schedule.run.duration', seconds, { schedule, status: ok ? 'ok' : 'error' })
}

// ── Application log export (src/otel-app-logs.ts) ────────────────────────────
// Lines the capture buffer had to drop (it holds MAX_BUFFER distinct ones). Read from the buffer's own counter, because
// the logger cannot import this file (it would pull the database in before the logger exists).
defineObservableCounter('fleet.log.dropped', '{line}', () => {
  const { overflow } = getAppLogDropped()
  return overflow > 0 ? [{ attrs: { reason: 'overflow' }, value: overflow }] : []
}, ['reason'])

// ── Dashboard HTTP server (src/otel-http.ts) ─────────────────────────────────
// http.server.request.duration as the HTTP semantic conventions define it: seconds, their recommended bounds. The
// route is a TEMPLATE (src/otel-http.ts httpRouteTemplate), never the raw path or the query string.
const HTTP_DURATION_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10] as const
defineHistogram('http.server.request.duration', 's', ['http.request.method', 'http.route', 'http.response.status_code'], HTTP_DURATION_BOUNDS)
export function recordHttpServerRequest(method: string, route: string, status: number, seconds: number): void {
  otelRecord('http.server.request.duration', seconds, {
    'http.request.method': method, 'http.route': route, 'http.response.status_code': status,
  })
}

// ── Inter-agent messages (src/web/message-router.ts) ─────────────────────────
defineCounter('fleet.agent_messages.delivered', '{message}')
defineHistogram('fleet.agent_messages.delivery.duration', 's')
defineCounter('fleet.agent_messages.failed', '{message}', ['reason'])

export function recordMessageDelivered(createdAtSec: number | null | undefined): void {
  otelCount('fleet.agent_messages.delivered')
  if (typeof createdAtSec === 'number') otelRecord('fleet.agent_messages.delivery.duration', Math.max(0, Date.now() / 1000 - createdAtSec))
}
export function countMessageFailed(reason: 'abandoned' | 'inject_failed' | 'error' | 'invalid_sender'): void {
  otelCount('fleet.agent_messages.failed', { reason })
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

// Queue depth and the age of its oldest entry, read when an export happens.
defineGauge('fleet.agent_messages.pending', '{message}', async () => [{ value: await countPendingAgentMessages() }])
defineGauge('fleet.agent_messages.oldest_pending_age', 's', async () => {
  const oldest = await oldestPendingAgentMessageAt()
  return oldest == null ? [] : [{ value: Math.max(0, nowSec() - oldest) }]
})

// ── Telegram channel (incoming_events): counts per status and the age of the oldest unhandled event ──
defineGauge('fleet.channel.events', '{event}', async () => {
  return (await countIncomingEventsBySourceStatus()).map((r) => ({ attrs: { channel: r.source, status: r.status }, value: r.n }))
}, ['channel', 'status'])
defineGauge('fleet.channel.handoff.oldest_pending_age', 's', async () => {
  return (await oldestPendingIncomingEventBySource()).filter((r) => r.oldest != null).map((r) => ({ attrs: { channel: r.source }, value: Math.max(0, nowSec() - (r.oldest as number)) }))
}, ['channel'])

// ── PreToolUse gate verdicts (scripts/hooks/gate_audit_lib.py writes gate_decision_counts) ──
// A gate (destructive-gate, secret-read-gate ...) and its verdict: allow, deny, or error (a gate process that
// ended with neither 0 nor 2). `reason` is the fixed code of a deny or error and is left out for an allow.
// Counts only: nothing of the call the gate looked at is ever stored.
defineObservableCounter('fleet.gate.decisions', '{decision}', async () => {
  return (await getGateDecisionCounts()).map((r) => ({
    attrs: {
      'fleet.gate': r.gate,
      'fleet.gate.decision': r.decision,
      ...(r.reason ? { 'fleet.gate.reason': r.reason } : {}),
    },
    value: r.count,
    startMs: r.first_at * 1000,
  }))
}, ['fleet.gate', 'fleet.gate.decision', 'fleet.gate.reason'])
