// The write-back hook (scripts/hooks/skill-sql-sync.py) when the dashboard REFUSES a write (403, e.g. a global skill, which only the
// dashboard's global-admin session changes) versus when the dashboard cannot be reached. The hook runs for real as a subprocess
// (PostToolUse payload on stdin) against a throwaway HTTP server that plays the dashboard. What the agent reads is the
// additionalContext line on stdout. Invariants of a hook: the exit code is 0 in every case, and a refusal never echoes the raw body.
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

const HOOK = join(__dirname, '../../scripts/hooks/skill-sql-sync.py')
const GLOBAL_HINT = 'A global skill is changed from the dashboard by the global-admin session, not with the main-agent token.'

let home: string
let skillFile: string
let server: Server
let port = 0
let received: Array<Record<string, unknown>> = []
// what the fake dashboard answers next
let answer: { status: number; body: string } = { status: 200, body: '{}' }

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'sync-hook-home-'))
  mkdirSync(join(home, '.claude', 'skills', 'gx'), { recursive: true })
  skillFile = join(home, '.claude', 'skills', 'gx', 'SKILL.md')
  writeFileSync(skillFile, '---\nname: gx\ndescription: probe\n---\nlocal edit\n')
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try { received.push(JSON.parse(Buffer.concat(chunks).toString())) } catch { received.push({}) }
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(answer.body)
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})
afterAll(async () => { await new Promise<void>(r => server.close(() => r())) })
afterEach(() => { received = [] })

interface HookRun { code: number | null; stdout: string; stderr: string; context: string | null }

function runHook(baseUrl: string): Promise<HookRun> {
  const payload = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: skillFile }, session_id: 'sess-1' })
  return new Promise((resolve) => {
    const child = execFile('python3', ['-B', HOOK], {
      env: { ...process.env, HOME: home, DASHBOARD_BASE_URL: baseUrl },
      timeout: 15000,
    }, (err, stdout, stderr) => {
      const line = stdout.split('\n').find(l => l.trim().startsWith('{'))
      const context = line ? (JSON.parse(line) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : null
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, context })
    })
    child.stdin?.end(payload)
  })
}

describe('skill-sql-sync hook: the dashboard refuses the write-back (403)', () => {
  it('shows the server hint, says it is a refusal, and gives no "once the dashboard is up" advice', async () => {
    answer = { status: 403, body: JSON.stringify({ error: 'forbidden', hint: GLOBAL_HINT }) }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.code).toBe(0)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ kind: 'skill', skill_id: 'global/gx' })
    expect(r.context).toContain(GLOBAL_HINT)
    expect(r.context).toContain('refused')
    expect(r.context).not.toMatch(/unreachable|once the dashboard is up/)
    expect(r.stderr).toContain(GLOBAL_HINT)
  })

  it('a hint over the limit is cut, and control characters and newlines are collapsed to one line', async () => {
    answer = { status: 403, body: JSON.stringify({ error: 'forbidden', hint: `first\nsecond\u0007\t${'x'.repeat(3000)}` }) }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.code).toBe(0)
    expect(r.context).toContain('first second ')
    expect(r.context).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/)
    expect(r.context!.length).toBeLessThan(700)
    expect(r.context).not.toContain('x'.repeat(301))
  })

  it('a JSON body over the read limit is cut mid-way: no hint, no raw body, the refusal text stays', async () => {
    answer = { status: 403, body: JSON.stringify({ error: 'forbidden', hint: `HINT-OVER-LIMIT ${'z'.repeat(9000)}` }) }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.code).toBe(0)
    expect(r.context).toContain('refused')
    expect(r.context).not.toContain('HINT-OVER-LIMIT')
    expect(r.context!.length).toBeLessThan(700)
  })

  it('a body that is not JSON is never echoed: the refusal text stays, with no hint', async () => {
    answer = { status: 403, body: `<html>SECRET-LOOKING-RAW-BODY ${'y'.repeat(6000)}</html>` }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.code).toBe(0)
    expect(r.context).toContain('refused')
    expect(r.context).not.toContain('SECRET-LOOKING-RAW-BODY')
    expect(r.stderr).not.toContain('SECRET-LOOKING-RAW-BODY')
    expect(r.context).not.toMatch(/unreachable|once the dashboard is up/)
  })

  it('a JSON body with other fields only: the other fields are not shown, only hint or message', async () => {
    answer = { status: 403, body: JSON.stringify({ error: 'forbidden', detail: 'INTERNAL-DETAIL', message: 'the message text' }) }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.context).toContain('the message text')
    expect(r.context).not.toContain('INTERNAL-DETAIL')
  })
})

describe('skill-sql-sync hook: the other failures keep their text', () => {
  it('dashboard unreachable (nothing listens): the old unreachable text and the retry advice, exit 0', async () => {
    // a port that was free a moment ago: bind and close
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const closedPort = (probe.address() as AddressInfo).port
    await new Promise<void>(r => probe.close(() => r()))
    const r = await runHook(`http://127.0.0.1:${closedPort}`)
    expect(r.code).toBe(0)
    expect(r.context).toContain('dashboard unreachable or rejected it')
    expect(r.context).toContain('Edit it again once the dashboard is up')
    expect(r.context).not.toContain('refused it')
  })

  it('a 500 with a hint: the old text, now with the hint in place of the bare status line, exit 0', async () => {
    answer = { status: 500, body: JSON.stringify({ error: 'internal_error', hint: 'Szerver hiba' }) }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.code).toBe(0)
    expect(r.context).toContain('HTTP Error 500')
    expect(r.context).toContain('Szerver hiba')
    expect(r.context).toContain('Edit it again once the dashboard is up')
  })

  it('a successful write-back adds no additionalContext', async () => {
    answer = { status: 200, body: JSON.stringify({ ok: true, message: 'skill global/gx updated' }) }
    const r = await runHook(`http://127.0.0.1:${port}`)
    expect(r.code).toBe(0)
    expect(r.context).toBeNull()
    expect(r.stderr).toContain('skill global/gx updated')
  })
})
