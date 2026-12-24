// A reader's output is judged by the pipe that follows it. A reader that stands inside a loop, a conditional or a group has the
// pipes of that structure after it (`for k in a; do cat x; done | sh`); a reader at the top level has only its own pipe. A
// top-level reader is not refused because a later group or loop in the same command pipes into something else.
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
  base = mkdtempSync(join(tmpdir(), 'top-readers-'))
  root = join(base, 'fixture-root')
  for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/agent-api.sh', 'scripts/doctor.sh', 'scripts/hooks/x.py', 'scripts/hooks/a.py']) touch(join(root, rel))
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = () => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd: root })
const denied = (command: string) => Boolean(gateDecision('Bash', { command }, opts()).deny)

describe('a top-level reader is judged by its own pipe, not by a later structure in the command', () => {
  it.each([
    'grep -n x scripts/hooks/x.py; (npm test 2>&1 | grep FAIL | tail -5)',
    'cat scripts/doctor.sh; (git log --oneline | grep fix | head -3)',
    'cat scripts/doctor.sh; (npm test 2>&1 | tail -5); echo done',
    'cat scripts/doctor.sh; for f in a b; do echo $f; done; echo y | python3 -c "print(1)"',
    'cat scripts/doctor.sh; if [ -f package.json ]; then echo ok; fi; git log --oneline | node x.js',
    'grep -n x scripts/hooks/x.py; { npm run build 2>&1 | grep error | head; }',
    'grep -n "x" scripts/hooks/x.py | head; (python3 scripts/hooks/a.py 2>&1 | tail -14)',
    'cd ' + '/nonexistent-dir' + ' && grep -n "x" scripts/hooks/x.py | head; (python3 scripts/hooks/a.py 2>&1 | grep -E "x" | cut -c1-200 | head -14)',
  ])('allowed: %s', (c) => {
    expect(denied(c)).toBe(false)
  })

  // a parenthesis in quotes, a substitution or the word `for` in an argument is no structure when the command has none
  it.each([
    'echo "check (x)"; cat scripts/hooks/x.py; echo y | python3 -c 1',
    'echo $(date); cat scripts/hooks/x.py; echo y | python3 -c 1',
    'echo ${HOME}; cat scripts/hooks/x.py; echo y | python3 -c 1',
    'echo search for it; cat scripts/hooks/x.py; echo y | python3 -c 1',
  ])('allowed without any structure: %s', (c) => {
    expect(denied(c)).toBe(false)
  })
})

describe('a reader inside a structure keeps the pipes of that structure', () => {
  it.each([
    'for f in a; do cat scripts/hooks/x.py; done | sh',
    'if true; then cat scripts/hooks/x.py; fi | sh',
    'while false; do cat scripts/hooks/x.py; done | sh',
    'for f in a; do cat scripts/hooks/x.py | sh; done',
    'if true; then cat scripts/hooks/x.py | sh; fi',
  ])('refused: %s', (c) => {
    expect(denied(c)).toBe(true)
  })

  // The first structure is found by its words wherever they stand: an argument `for` or `done` does not move it, so a reader after
  // the word `for` keeps the wide rule (`echo for; cat x | sh`), and a closer word does not make a reader look outside a loop.
  it.each([
    'echo for; cat scripts/hooks/x.py | sh',
    'echo done; for f in a; do cat scripts/hooks/x.py; done | sh',
    'case a) cat scripts/hooks/x.py | sh;; esac',
  ])('refused: a structure word in the command keeps the wide rule: %s', (c) => {
    expect(denied(c)).toBe(true)
  })

  it('a top-level reader followed by a pipe into a shell is refused', () => {
    expect(denied('cat scripts/hooks/x.py | sh')).toBe(true)
    expect(denied('grep -n x scripts/hooks/x.py | if grep y; then sh; fi')).toBe(true)
  })
})
