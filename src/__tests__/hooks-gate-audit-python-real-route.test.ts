// The REAL gate_audit_lib.py (the hook side, PostgreSQL mode: one HTTP call per deny, an aggregated counts file for the allows)
// against the REAL route handler (POST /api/v1/hooks/gate-audit) over HTTP, on the live PostgreSQL test database. PostgreSQL is the
// only data path of the library, so this is the one place that runs the two together: the Python route stub the hook test files
// use (scripts/__tests__/gate_audit_stub.py) is only as good as its agreement with this run.
//
// The expected rows are written out by hand from the sequence below (what the SQLite writer of the library, removed with this
// slice, produced on the same sequence, and what the old differential test proved the route equal to), NOT read back from the
// route under test. The sequence ends with a deny, the call that flushes the aggregated allow counts (an idle agent's allow counts
// wait for its next gate call by design, see the runbook). Neutral fixtures only (agent-a).
// PostgreSQL test mode only (the PG module run): the default suite excludes this file (PORTED in helpers/pg-modules.ts).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { dbx } from '../db/facade.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleHooksGateAudit } from '../web/routes/hooks-gate-audit.js'
import type { RouteContext } from '../web/routes/types.js'

const ROOT = join(__dirname, '..', '..')
const HOOKS = join(ROOT, 'scripts', 'hooks')
const TOKEN = 'route-token-agent-a'

// [gate, decision, reason, deny_row, session id]
type Step = [string, string, string, boolean, string | null]
const SEQUENCE: Step[] = [
  ['destructive-gate', 'allow', '', true, null],
  ['destructive-gate', 'allow', '', true, null],
  ['secret-read-gate', 'allow', '', false, 'sess-aaaa-1111'],
  ['email-approval-gate', 'deny', 'denied', true, 'sess-aaaa-1111'],
  ['outgoing-copy-gate', 'deny', 'input_too_large', true, null],
  ['destructive-gate', 'deny', 'denied', false, 'sess-bbbb-2222'], // a gate that posts its own row: the count only
  ['tenant-skill-gate', 'error', 'gate_error', true, null],          // an error is counted, never a deny row
  ['shell-rescan-guard', 'error', 'exit_code', false, 'w3c-shouldbedropped'],
  ['auth-admin-gate', 'allow', '', true, null],                      // an allow never files a deny row
  ['tenant-skill-gate', 'deny', 'denied', true, 'has spaces and a\nnewline'], // an unusable session id: no trace id
  ['tenant-skill-gate', 'deny', 'denied', true, 'sess-cccc-3333'],
]

// the running count per (gate, decision, reason) after the whole sequence, sorted by gate then decision
const EXPECTED_COUNTS = [
  { gate: 'auth-admin-gate', decision: 'allow', reason: '', count: 1 },
  { gate: 'destructive-gate', decision: 'allow', reason: '', count: 2 },
  { gate: 'destructive-gate', decision: 'deny', reason: 'denied', count: 1 },
  { gate: 'email-approval-gate', decision: 'deny', reason: 'denied', count: 1 },
  { gate: 'outgoing-copy-gate', decision: 'deny', reason: 'input_too_large', count: 1 },
  { gate: 'secret-read-gate', decision: 'allow', reason: '', count: 1 },
  { gate: 'shell-rescan-guard', decision: 'error', reason: 'exit_code', count: 1 },
  { gate: 'tenant-skill-gate', decision: 'deny', reason: 'denied', count: 2 },
  { gate: 'tenant-skill-gate', decision: 'error', reason: 'gate_error', count: 1 },
]
// the deny rows (only a gate that does not post its own, only a deny): the fixed fields, the token's agent, the route's tenant
const row = (reason: string, source: string, trace: string | null) => ({
  agent_id: 'agent-a', hook_type: 'PreToolUse', verdict: 'deny', tool_name: null, content_hash: null, reason, session_id: null, trigger_source: source,
  tenant_id: 'default', trace_id: trace,
})
const EXPECTED_DENIES = [
  row('denied', 'email-approval-gate', 'sess-aaaa-1111'),
  row('denied', 'tenant-skill-gate', 'sess-cccc-3333'),
  row('denied', 'tenant-skill-gate', null),
  row('input_too_large', 'outgoing-copy-gate', null),
]

const DRIVER = `
import json, sys
sys.path.insert(0, sys.argv[1])
import gate_audit_lib as lib
for gate, decision, reason, deny_row, session in json.loads(sys.argv[2]):
    lib.record(gate, decision, reason, agent_id='agent-a', deny_row=deny_row, session_id=session)
`

function runDriver(env: Record<string, string>): Promise<number> {
  return new Promise((done) => {
    const p = spawn('python3', ['-I', '-c', DRIVER, HOOKS, JSON.stringify(SEQUENCE)], { env })
    p.on('close', (code) => done(code ?? -1))
  })
}

const byKey = (a: { gate?: string; decision?: string; reason?: string | null; trigger_source?: string | null; trace_id?: string | null }, b: typeof a) =>
  JSON.stringify([a.gate, a.decision, a.reason, a.trigger_source, a.trace_id]).localeCompare(JSON.stringify([b.gate, b.decision, b.reason, b.trigger_source, b.trace_id]))

describe('gate_audit_lib.py against the real gate-audit route (PostgreSQL mode, the only data path)', () => {
  useTestDb()
  let server: http.Server
  let work = ''
  let base = ''
  let tokenFile = ''
  let requests = 0

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'gate-audit-route-'))
    mkdirSync(join(work, 'empty'))
    tokenFile = join(work, 'token')
    writeFileSync(tokenFile, TOKEN)
    server = http.createServer((req, res) => {
      requests++
      const url = new URL(req.url ?? '/', 'http://localhost')
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '')
      const ctx = {
        req, res, path: url.pathname.replace('/api/v1/', '/api/'), method: req.method ?? 'GET', url, role: 'fleet_agent',
        tokenAgentId: bearer === TOKEN ? 'agent-a' : undefined, tenantId: null,
      } as unknown as RouteContext
      tryHandleHooksGateAudit(ctx).then((handled) => { if (!handled) { res.writeHead(404); res.end('{}') } }).catch(() => { res.writeHead(500); res.end('{}') })
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await new Promise<void>((ok) => server.close(() => ok()))
    rmSync(work, { recursive: true, force: true })
  })

  const env = (extra: Record<string, string>): Record<string, string> => ({
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', SECRET_MOUNT_DIR: join(work, 'empty'), CLAUDECLAW_ENV_DIR: join(work, 'empty'), ...extra,
  })

  it('the pinned counts and deny rows reach the database through hook + route', async () => {
    const store = join(work, 'store')
    mkdirSync(store, { recursive: true })
    const code = await runDriver(env({
      MARVEEN_PG_CONFIGURED: '1', DASHBOARD_BASE_URL: base, MARVEEN_AGENT_TOKEN_FILE: tokenFile, LEDGER_DB_PATH: join(store, 'claudeclaw.db'),
    }))
    expect(code).toBe(0)
    const counts = await dbx.all<{ gate: string; decision: string; reason: string; count: number }>('SELECT gate, decision, reason, count FROM gate_decision_counts')
    expect(counts.map((c) => ({ ...c, count: Number(c.count) })).sort(byKey)).toEqual([...EXPECTED_COUNTS].sort(byKey))
    const denies = await dbx.all<ReturnType<typeof row>>('SELECT agent_id, hook_type, verdict, tool_name, content_hash, reason, session_id, trigger_source, tenant_id, trace_id FROM hook_audit_log')
    expect([...denies].sort(byKey)).toEqual([...EXPECTED_DENIES].sort(byKey))
    // not vacuous: the route was really called, and the library never created the legacy file
    expect(requests).toBeGreaterThan(0)
    expect(existsSync(join(store, 'claudeclaw.db'))).toBe(false)
  }, 60_000)

  it('not on PostgreSQL the library records nothing and never asks the route', async () => {
    const before = requests
    const store = join(work, 'store-off')
    mkdirSync(store, { recursive: true })
    const code = await runDriver(env({ DASHBOARD_BASE_URL: base, MARVEEN_AGENT_TOKEN_FILE: tokenFile, LEDGER_DB_PATH: join(store, 'claudeclaw.db') }))
    expect(code).toBe(0)
    expect(requests).toBe(before)
    expect(existsSync(join(store, 'claudeclaw.db'))).toBe(false)
  }, 60_000)
})
