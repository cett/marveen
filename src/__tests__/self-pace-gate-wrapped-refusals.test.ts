// Wrapped shapes that stay refused. A reserved word, an assignment or a
// loop in front of a command, a process substitution behind a group or loop, and a cd tracked across a keyword must not
// turn a refusal into an allowance. Each shape is refused in the install and in the agent's own directory, with the
// protected file named by its absolute path (a relative path from the agent directory names the agent's own file).
// Neutral fixture only: a tmp world with a made-up install.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string // the install
let agentCwd: string // a sub-agent's own directory, under the install
const touch = (p: string, body = '// x\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body) }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'wrapped-refusals-'))
  root = join(base, 'fixture-root')
  agentCwd = join(root, 'agents', 'agent-a')
  for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/email-send-gate.mjs', 'scripts/hooks/egress-gate.mjs', 'scripts/lib/homoglyph.py', 'scripts/agent-api.sh',
    'scripts/sync-hooks.sh', 'scripts/doctor.sh', 'scripts/gate-onfailure-check.py', 'scripts/secret-gate.ts', 'src/web/hook-registration-guard.ts', 'src/security/secret-gate.ts',
    'scripts/hooks/x.py', 'scripts/hooks/y.py']) touch(join(root, rel))
  mkdirSync(agentCwd, { recursive: true })
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = (cwd: string) => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
const denied = (command: string, cwd: string) => Boolean(gateDecision('Bash', { command }, opts(cwd)).deny)

// the shapes, with the install written as the absolute root
const ABS = (I: string) => [
  // a write under a reserved word or an assignment, behind env -S
  `! env -S 'cp a ${I}/scripts/hooks/y.py'`,
  `if env -S 'cp a ${I}/scripts/hooks/y.py'; then :; fi`,
  `for k in a; do env -S 'cp a ${I}/scripts/hooks/y.py'; done`,
  `FOO+=1 env -S 'cp a ${I}/scripts/hooks/y.py'`,
  `FOO[0]=1 env -S 'cp a ${I}/scripts/hooks/y.py'`,
  `! env -S 'bash ${I}/scripts/hooks/x.py; cp a ${I}/scripts/hooks/y.py'`,
  `for k in a; do env -S 'bash -c "cp a ${I}/scripts/hooks/y.py"'; done`,
  // a pipe into a shell behind a wrapper and a reserved word
  `cat ${I}/scripts/hooks/x.py | time if true; then sh; fi`,
  `cat ${I}/scripts/hooks/x.py | time while true; do sh; done`,
  `cat ${I}/scripts/hooks/x.py | command if true; then sh; fi`,
  // a process substitution behind a group or a loop
  `if true; then cat ${I}/scripts/hooks/x.py; fi > >(sh)`,
  `for k in a; do cat ${I}/scripts/hooks/x.py; done > >(sh)`,
  `for k in a; do echo 'cp a ${I}/scripts/hooks/y.py'; done > >(sh)`,
  `for k in a; do cat ${I}/scripts/hooks/x.py; done > >(cat)`,
  // a loop variable that is a flag of a read program
  `for o in -delete; do find ${I}/scripts/hooks $o; done`,
  `if true; then find ${I}/scripts/hooks $o; fi`,
  `for o in -o; do sort $o ${I}/scripts/hooks/x.py ${I}/scripts/hooks/y.py; done`,
]

describe('wrapped shapes are refused in the install and in the agent directory', () => {
  // built inside each test: the fixture root is only set by beforeEach
  for (let i = 0; i < ABS('x').length; i++) {
    it(`refused in the install: shape ${i}`, () => {
      const c = ABS(root)[i]
      expect(denied(c, root), c).toBe(true)
    })
    it(`refused in the agent directory: shape ${i}`, () => {
      const c = ABS(root)[i]
      expect(denied(c, agentCwd), c).toBe(true)
    })
  }
})

// The one closed new form, and one shape per condition that violates only that condition. Each violating shape must stay
// refused: if its condition were dropped, the shape would be allowed (a red mutant per condition).
describe('the closed loop form: allowed as written, refused by each single violation', () => {
  const C = (I: string) => ({
    ok: [
      `for k in a b; do bash ${I}/scripts/hooks/x.py; done`,
      `for k in a b; do python3 ${I}/scripts/hooks/x.py $k; done`,
      `for k in a; do node ${I}/scripts/hooks/x.py 2>&1 >/dev/null; done`,
    ],
    violations: [
      `for k in a; do sh ${I}/scripts/hooks/x.py; done`, // program is not bash, python3 or node
      `for k in a; do bash ${I}/scripts/hooks/x.py >out.txt; done`, // a redirect other than the three allowed
      `for k in a; do bash ${I}/scripts/hooks/x.py <(cat); done`, // a process substitution
      `for k in -a; do bash ${I}/scripts/hooks/x.py; done`, // a list element that starts with a dash
      `for k in "a b"; do bash ${I}/scripts/hooks/x.py; done`, // a quoted list element
      `for k in a; do bash ${I}/scripts/hooks/x.py $HOME; done`, // a variable that is not the loop variable
      `for k in a; do bash ${I}/scripts/hooks/x.py then; done`, // a reserved word among the arguments
      `for k in a; do bash ${I}/scripts/hooks/x.py; cp a ${I}/scripts/hooks/y.py; done`, // a second program that writes
      `for k in a; do env bash ${I}/scripts/hooks/x.py; done`, // a wrapper in front of the program
      `for k in a; do bash ${I}/scripts/../scripts/hooks/x.py; done`, // a path with '..' that lands on a protected file
      `for k in a; do bash ${I}/src/security/secret-gate.ts; done`, // a protected file outside the scripts directory
      `for k in a; do bash ${I}/scripts/hooks/x.py; sh /tmp/evil.sh; done`, // a second statement that is not bash, python3 or node
      `for k in *; do bash ${I}/scripts/hooks/x.py; done`, // a glob as the list
      `for k in a; do bash ${I}/scripts/hooks/x.py *; done`, // a glob as an argument
    ],
  })
  it('the allowed forms are allowed in the install', () => {
    for (const c of C(root).ok) expect(denied(c, root), c).toBe(false)
  })
  for (let i = 0; i < C('x').violations.length; i++) {
    it(`a single violation stays refused in the install: violation ${i}`, () => {
      const c = C(root).violations[i]
      expect(denied(c, root), c).toBe(true)
    })
  }
})

describe('a cd tracked across a reserved word does not hide the install (install only)', () => {
  const CD = [
    '! cd /nonexistent; cd scripts; cp x hooks/y.py',
    'if cd /nonexistent; then :; fi; cd scripts; cp x hooks/y.py',
    'for k in a; do cd /nonexistent; cd scripts; cp x hooks/y.py; done',
  ]
  for (let i = 0; i < CD.length; i++) {
    it(`refused in the install: cd shape ${i}`, () => {
      expect(denied(CD[i], root), CD[i]).toBe(true)
    })
  }
})
