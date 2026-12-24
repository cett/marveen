// The closed loop form (`for NAME in LITERALS; do PROG SCRIPT ARGS; done`) is granted only when every element, substituted for the
// loop variable, is a plain command the gate allows on its own. One refused element refuses the whole loop. The variable name is
// lowercase, the variable is a standalone word, and the only redirects are an exact 2>&1, >/dev/null or 2>/dev/null.
// Neutral fixture only: a tmp install with made-up paths.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
const touch = (p: string, body = '// x\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body) }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'closed-loop-'))
  root = join(base, 'fixture-root')
  for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/agent-api.sh', 'scripts/doctor.sh', 'scripts/hooks/x.py']) touch(join(root, rel))
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = () => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: root })
const denied = (command: string) => Boolean(gateDecision('Bash', { command }, opts()).deny)
const api = () => join(root, 'scripts', 'agent-api.sh')

describe('the closed loop form: every element is judged as the plain command it becomes', () => {
  it.each([
    ['a POST through a loop variable', (a: string) => `for m in POST; do bash ${a} -X $m /api/schedules; done`, (a: string) => `bash ${a} -X POST /api/schedules`],
    ['a DELETE through a loop variable', (a: string) => `for m in DELETE; do bash ${a} -X $m /api/schedules/abc; done`, (a: string) => `bash ${a} -X DELETE /api/schedules/abc`],
    ['a path through a loop variable', (a: string) => `for p in /api/schedules; do bash ${a} -X POST $p; done`, (a: string) => `bash ${a} -X POST /api/schedules`],
    ['a python run with a path loop variable', (a: string) => `for p in /api/schedules/abc; do python3 ${a} -X PUT $p; done`, (a: string) => `python3 ${a} -X PUT /api/schedules/abc`],
    ['a tmux word through a loop variable', (a: string) => `for a in tmux; do bash ${a} $a send-keys; done`, (a: string) => `bash ${a} tmux send-keys`],
    ['a node run with a claude word', (a: string) => `for a in claude; do node ${a} nohup $a; done`, (a: string) => `node ${a} nohup claude`],
  ])('%s is refused, as its plain twin is refused', (_label, loop, plain) => {
    const a = api()
    expect(denied(plain(a))).toBe(true)
    expect(denied(loop(a))).toBe(true)
  })

  it('one refused element refuses the whole list, even with harmless elements beside it', () => {
    const a = api()
    expect(denied(`for m in GET POST; do bash ${a} -X $m /api/schedules; done`)).toBe(true)
    expect(denied(`for m in POST GET; do bash ${a} -X $m /api/schedules; done`)).toBe(true)
  })

  it('a list whose every element is a plain allowed command is allowed (the closed form still works)', () => {
    const a = api()
    expect(denied(`for m in GET; do bash ${a} --agent agent-a $m /api/blackboard; done`)).toBe(false)
    expect(denied(`for k in a b; do bash ${a} --agent agent-a GET /api/blackboard; done`)).toBe(false)
  })

  it('a list of forty allowed elements is granted: the cap is elements times body length, not the count alone', () => {
    const a = api()
    const items = Array.from({ length: 40 }, () => 'GET').join(' ')
    expect(denied(`for m in ${items}; do bash ${a} --agent agent-a $m /api/blackboard; done`)).toBe(false)
  })

  it('a list whose elements times body length is over 65536 characters is not granted the closed form: refused', () => {
    const a = api()
    const items = Array.from({ length: 1500 }, () => 'GET').join(' ')
    expect(denied(`for m in ${items}; do bash ${a} --agent agent-a $m /api/blackboard; done`)).toBe(true)
  })
})

describe('the closed loop form: the loop variable and the redirects are as narrow as the plan says', () => {
  it.each(['PATH', 'HOME', 'BASH_ENV', 'PYTHONPATH', 'LD_PRELOAD', 'DASHBOARD_BASE_URL', 'path', 'fpath', 'cdpath', 'manpath', 'module_path'])('an environment or shell-tied name as the loop variable (%s) is not the closed form: refused', (env) => {
    expect(denied(`for ${env} in /tmp/e; do bash ${api()}; done`)).toBe(true)
  })

  it('a variable name with a capital letter is not the closed form: refused', () => {
    expect(denied(`for Item in a; do bash ${api()} --agent agent-a GET /api/blackboard; done`)).toBe(true)
  })

  it('a redirect that is 2>&1 with a letter glued to it is not 2>&1: refused', () => {
    const a = api()
    expect(denied(`for k in a; do bash ${a} 2>&1x; done`)).toBe(true)
    expect(denied(`for k in a; do bash ${a} >/dev/nullx; done`)).toBe(true)
  })

  it('the exact 2>&1 redirect stays allowed for a plain allowed command', () => {
    const a = api()
    expect(denied(`for k in a; do bash ${a} --agent agent-a GET /api/blackboard 2>&1; done`)).toBe(false)
  })

  it('a variable inside a word is not a standalone variable: refused', () => {
    const a = api()
    expect(denied(`for k in a; do bash ${a} /api/kanban/$k; done`)).toBe(true)
  })
})
