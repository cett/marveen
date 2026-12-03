// worker-hooks.ts, the REAL entry: the command strings of the worker gate entries are run the way the harness runs a hook
// (sh -c, the payload on stdin) against an isolated copy of the gate scripts.
//
// What this proves that the pure cells do not: (1) the destructive entry of a worker really refuses the harmless probe
// (an rm -rf of a path that does not exist) and really lets a harmless command through; (2) the worker's own legitimate
// tool calls (the Write of its two scratch output files, the only tool use of the worker jobs) pass every entry, so the
// rollout does not break the jobs; (3) an unreadable or a missing gate script is a block, never a pass: the command exits
// non-zero, and every entry also carries onFailure "block" for the exit codes the harness would otherwise let through;
// (4) the DOCUMENTED STATE of the audit row: the destructive and auth-admin gates take the identity of a deny from the working
// directory, which names nobody for a worker, so a worker deny is refused but files NO audit row (an agent with a token does).
//
// Isolation: a throw-away directory holds the copy of the scripts and the worker home; the dashboard base URL is a dead
// port (or, for the audit cells, a stand-in server of this file on a free local port), so nothing reaches a live instance and
// no approval request can be created. Fixture names are neutral.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

vi.mock('../logger.js', () => ({
  logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

import { workerGateEntries } from '../web/worker-hooks.js'

interface Entry {
  matcher: string
  script: string
  command: string
  onFailure?: string
}

// The scripts of THIS checkout (the file's own location), never the install the process happens to run in.
const SRC_SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts')

let root = ''
let copyScripts = ''
let home = ''
let entries: Entry[] = []

function scriptPathOf(e: Entry): string {
  // The gate script path inside the command string: the first quoted absolute path that ends in the script name.
  return e.command.match(/"([^"]*\/[^"/]+\.(?:py|mjs))"/)?.[1] ?? ''
}

function matches(matcher: string, tool: string): boolean {
  return matcher === '*' || matcher.split('|').includes(tool)
}

function run(e: Entry, payload: Record<string, unknown>) {
  const event = {
    ...payload,
    cwd: home,
    session_id: 'real-entry-cell',
    hook_event_name: 'PreToolUse',
  }
  return spawnSync('sh', ['-c', e.command], {
    input: JSON.stringify(event),
    encoding: 'utf-8',
    timeout: 25_000,
    cwd: home,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      DASHBOARD_BASE_URL: 'http://127.0.0.1:9',
      OUTGOING_COPY_GATE_RULES: join(root, 'copy-rules.json'),
      MAIN_AGENT_ID: 'agent-main',
      MARVEEN_AGENT_ID: 'agent-main',
      CLAUDE_CONFIG_DIR: join(home, '.claude-config'),
    },
  })
}

const bash = (command: string) => ({
  tool_name: 'Bash',
  tool_input: { command },
})

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'worker-real-entry-'))
  copyScripts = join(root, 'scripts')
  mkdirSync(copyScripts, { recursive: true })
  cpSync(join(SRC_SCRIPTS, 'hooks'), join(copyScripts, 'hooks'), {
    recursive: true,
    filter: (s) => !s.includes('__pycache__'),
  })
  cpSync(join(SRC_SCRIPTS, 'lib'), join(copyScripts, 'lib'), {
    recursive: true,
    filter: (s) => !s.includes('__pycache__'),
  })
  // Every top-level module script: a gate imports its siblings (the email-send gate loads shell-subst.mjs), and a copy without
  // them would make that gate exit non-zero for a reason that has nothing to do with the cell (a vacuous block).
  for (const f of readdirSync(SRC_SCRIPTS).filter((n) => n.endsWith('.mjs'))) cpSync(join(SRC_SCRIPTS, f), join(copyScripts, f))
  // The outgoing-copy check runs first inside the mail gate and fails closed without its name-rule file; a file that matches nothing
  // lets a send reach the approval stage, which is the behaviour this cell has to show (not an infrastructure deny).
  writeFileSync(join(root, 'copy-rules.json'), JSON.stringify({ bad_name_patterns: ['zzz-never-matches-zzz'], correction: 'x' }))
  home = join(root, '.agent-main-worker')
  mkdirSync(join(home, 'scratch'), { recursive: true })
  mkdirSync(join(home, '.claude-config'), { recursive: true })
  entries = workerGateEntries(root).map((g) => {
    const h = (g.hooks ?? [])[0] as { command: string; onFailure?: string }
    const e: Entry = {
      matcher: g.matcher ?? '*',
      script: '',
      command: h.command,
      onFailure: h.onFailure,
    }
    e.script = scriptPathOf(e)
    return e
  })
})

afterAll(() => {
  // The copy holds scripts only, no store and no token. Restore the modes first so the removal cannot fail on a 000 file.
  try {
    for (const e of entries) if (e.script && existsSync(e.script)) chmodSync(e.script, 0o644)
  } catch {
    /* best effort */
  }
  rmSync(root, { recursive: true, force: true })
})

describe('worker gate entries, real command strings', () => {
  it('the fixture is real: every entry names a script that exists in the isolated copy', () => {
    expect(entries.length).toBeGreaterThanOrEqual(10)
    for (const e of entries) {
      expect(e.script, e.command).not.toBe('')
      expect(e.script.startsWith(copyScripts)).toBe(true)
      expect(existsSync(e.script), e.script).toBe(true)
    }
  })

  it('the destructive entry refuses the probe (rm -rf of a path that does not exist): exit 2 and the block message', () => {
    const e = entries.find((x) => x.script.endsWith('destructive-gate.py'))!
    const r = run(e, bash('rm -rf /nonexistent-worker-gate-probe-path'))
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('BLOKKOLVA')
  })

  it('the same entry lets a harmless command through (the refusal above is not an entry that blocks everything)', () => {
    const e = entries.find((x) => x.script.endsWith('destructive-gate.py'))!
    const r = run(e, bash('ls'))
    expect(r.status).toBe(0)
  })

  it('the worker own output files (Write of scratch/<req>.out and .done) pass every entry that matches Write', () => {
    const matched = entries.filter((e) => matches(e.matcher, 'Write'))
    expect(matched.length).toBeGreaterThanOrEqual(3)
    for (const name of ['req-1.out', 'req-1.done']) {
      const payload = {
        tool_name: 'Write',
        tool_input: { file_path: join(home, 'scratch', name), content: 'done' },
      }
      for (const e of matched) {
        const r = run(e, payload)
        expect(r.status, `${e.script} on ${name}: ${r.stderr}`).toBe(0)
        expect(r.stdout, `${e.script} on ${name}`).not.toContain('"permissionDecision":"deny"')
      }
    }
  })

  it('the answer written as a Bash heredoc into scratch/<req>.out (what the real workers also do) passes every entry that matches Bash', () => {
    const matched = entries.filter((e) => matches(e.matcher, 'Bash'))
    expect(matched.length).toBeGreaterThanOrEqual(6)
    const answer = 'Napi osszefoglalo: a nap a heartbeat es a memoria-ellenorzes korul telt.\nNincs nyitott feladat.'
    const command = `cat > ${join(home, 'scratch', 'req-2.out')} <<'EOF'\n${answer}\nEOF`
    for (const e of matched) {
      const r = run(e, bash(command))
      expect(r.status, `${e.script}: ${r.stderr}`).toBe(0)
      expect(r.stdout, e.script).not.toContain('"permissionDecision":"deny"')
    }
  })

  // The worker config carries MCP servers (mail, calendar, drive), so the read-only calls of the heartbeat prompt (a mail search, a
  // calendar list) are real tool calls of a worker. Every entry runs on each of them, matched or not (stricter than the matchers).
  const mcpReads = [
    { tool_name: 'mcp__gmail__gmail_search_emails', tool_input: { query: 'is:unread newer_than:2h', maxResults: 10 } },
    { tool_name: 'mcp__gmail__gmail_read_email', tool_input: { messageId: 'id-example' } },
    {
      tool_name: 'mcp__google-drive__getCalendarEvents',
      tool_input: { calendarId: 'primary', timeMin: '2026-01-01T00:00:00Z', timeMax: '2026-01-02T00:00:00Z' },
    },
    { tool_name: 'mcp__google-drive__listCalendars', tool_input: {} },
    { tool_name: 'mcp__google-calendar__list_events', tool_input: { calendarId: 'primary' } },
  ]

  it('the MCP READ calls of the heartbeat (mail search, mail read, calendar list) pass every entry: exit 0, no deny', () => {
    for (const payload of mcpReads) {
      for (const e of entries) {
        const r = run(e, payload)
        expect(r.status, `${e.script} on ${payload.tool_name}: ${r.stderr}`).toBe(0)
        expect(r.stdout, `${e.script} on ${payload.tool_name}`).not.toContain('"permissionDecision":"deny"')
      }
    }
  }, 120_000)

  it('an MCP SEND call (mail send) is still refused at the approval stage: exit 2, the approval text, not the name-rule infrastructure deny', () => {
    const e = entries.find((x) => x.script.endsWith('email-approval-gate.py'))!
    const r = run(e, { tool_name: 'mcp__gmail__gmail_send_email', tool_input: { to: ['a@example.invalid'], subject: 's', body: 'b' } })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('EMAIL-JOVAHAGYAS KAPU')
    expect(r.stderr).not.toContain('NEV-SZABALY')
  })

  it('every entry carries onFailure "block" (the net for the exit codes the harness would let through)', () => {
    for (const e of entries) expect(e.onFailure, e.script).toBe('block')
  })

  const unreadable = process.getuid?.() === 0 ? it.skip : it
  unreadable('an UNREADABLE gate script is a block, never a pass: every entry exits non-zero', () => {
    for (const e of entries) {
      const tool = e.matcher === '*' ? 'Bash' : e.matcher.split('|')[0]
      const payload =
        tool === 'Bash'
          ? bash('ls')
          : {
              tool_name: tool,
              tool_input: { url: 'https://example.invalid/x', prompt: 'p' },
            }
      chmodSync(e.script, 0o000)
      try {
        const r = run(e, payload)
        expect(r.status, `${e.script} unreadable: ${r.stderr}`).not.toBe(0)
      } finally {
        chmodSync(e.script, 0o644)
      }
    }
  })

  it('a MISSING gate script is a block, never a pass: every entry exits non-zero (no file-test wrapper that skips it)', () => {
    for (const e of entries) {
      const tool = e.matcher === '*' ? 'Bash' : e.matcher.split('|')[0]
      const payload =
        tool === 'Bash'
          ? bash('ls')
          : {
              tool_name: tool,
              tool_input: { url: 'https://example.invalid/x', prompt: 'p' },
            }
      const moved = `${e.script}.moved`
      cpSync(e.script, moved)
      rmSync(e.script)
      try {
        const r = run(e, payload)
        expect(r.status, `${e.script} missing: ${r.stderr}`).not.toBe(0)
      } finally {
        cpSync(moved, e.script)
        rmSync(moved)
      }
    }
  })
})

describe('the audit row of a worker deny (documented state: the destructive and auth-admin gates file none)', () => {
  // A stand-in for the dashboard that records what a gate POSTs to /api/hook-audit. The gates send nothing without a token, so
  // the control (an agent folder with a token file) shows this cell CAN see a row; the worker cases then show there is none.
  // Not a bug of this change (the gate scripts are not touched here): a separate slice would have to give those gates a
  // worker identity. When that lands, the two worker cells turn red on purpose and become the row cells.
  interface Post {
    path: string
    auth: string
    agentHeader: string
    body: Record<string, unknown>
  }
  let server: Server
  let port = 0
  const posts: Post[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          /* not JSON: the row is recorded with an empty body and the cell below fails on the missing field */
        }
        posts.push({
          path: req.url ?? '',
          auth: String(req.headers.authorization ?? ''),
          agentHeader: String(req.headers['x-agent-id'] ?? ''),
          body,
        })
        res.statusCode = 200
        res.end('{}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as AddressInfo).port
    mkdirSync(join(root, 'agents', 'agent-a', '.claude-config'), { recursive: true })
    writeFileSync(join(root, 'agents', 'agent-a', '.agent-token'), 'token-example\n')
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  // Async on purpose: the stand-in server lives in this process, a synchronous spawn would block it and the gate's POST would time out.
  function runAsync(e: Entry, payload: Record<string, unknown>, cwd: string, configDir: string, agentIdEnv?: string) {
    const event = { ...payload, cwd, session_id: 'real-entry-cell', hook_event_name: 'PreToolUse' }
    return new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn('sh', ['-c', e.command], {
        cwd,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: root,
          WEB_PORT: String(port),
          DASHBOARD_BASE_URL: `http://127.0.0.1:${port}`,
          MAIN_AGENT_ID: 'agent-main',
          CLAUDE_CONFIG_DIR: configDir,
          ...(agentIdEnv ? { MARVEEN_AGENT_ID: agentIdEnv } : {}),
        },
      })
      let stderr = ''
      child.stderr.on('data', (c) => (stderr += c))
      child.on('close', (status) => resolve({ status, stderr }))
      child.stdin.end(JSON.stringify(event))
    })
  }

  const agentDir = () => join(root, 'agents', 'agent-a')
  const destructive = () => entries.find((x) => x.script.endsWith('destructive-gate.py'))!
  const authAdmin = () => entries.find((x) => x.script.endsWith('auth-admin-gate.py'))!
  const destructiveProbe = bash('rm -rf /nonexistent-worker-gate-probe-path')
  const authAdminProbe = bash('npm run agent-tokens -- issue agent-b')

  it('control, destructive: an agent with a token gets its deny filed (agent id and bearer present)', async () => {
    posts.length = 0
    const r = await runAsync(destructive(), destructiveProbe, agentDir(), join(agentDir(), '.claude-config'))
    expect(r.status).toBe(2)
    expect(posts).toHaveLength(1)
    expect(posts[0].path).toBe('/api/hook-audit')
    expect(posts[0].auth).toBe('Bearer token-example')
    expect(posts[0].agentHeader).toBe('agent-a')
    expect(posts[0].body).toMatchObject({ agent_id: 'agent-a', verdict: 'deny', hook_type: 'PreToolUse' })
  })

  it('control, auth-admin: an agent with a token gets its deny filed (agent id and bearer present)', async () => {
    posts.length = 0
    const r = await runAsync(authAdmin(), authAdminProbe, agentDir(), join(agentDir(), '.claude-config'))
    expect(r.status).toBe(2)
    expect(posts).toHaveLength(1)
    expect(posts[0].path).toBe('/api/hook-audit')
    expect(posts[0].auth).toBe('Bearer token-example')
    expect(posts[0].body).toMatchObject({ agent_id: 'agent-a', verdict: 'deny' })
  })

  it('worker, destructive: refused and NO audit row, even with MARVEEN_AGENT_ID exported (documented state: this cell turns red ON PURPOSE when a worker gets an identity, and then becomes the row cell)', async () => {
    posts.length = 0
    const r = await runAsync(destructive(), destructiveProbe, home, join(home, '.claude-config'), 'agent-main')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('BLOKKOLVA')
    expect(posts).toHaveLength(0)
  })

  it('worker, auth-admin: refused and NO audit row, even with MARVEEN_AGENT_ID exported (documented state: this cell turns red ON PURPOSE when a worker gets an identity, and then becomes the row cell)', async () => {
    posts.length = 0
    const r = await runAsync(authAdmin(), authAdminProbe, home, join(home, '.claude-config'), 'agent-main')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('BLOKKOLVA')
    expect(posts).toHaveLength(0)
  })
})
