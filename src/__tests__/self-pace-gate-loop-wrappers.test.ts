// A command inside a loop or a conditional is judged as the same command on its own. The reserved words in front of the
// command (`do`, `then`, `else`, `elif`, `if`, `while`, `until`, `!`, `{`) are not the command: the head search steps over them.
// Refusals stay refusals: a protected write or a protected script run is refused in every wrapper form, and a redirect or a
// tee on the keyword's segment is judged where it stands.
// Every wrapped command has its plain twin: the decision of `for k in a; do C; done`, `if true; then C; fi` and
// `while false; do C; done` is the decision of C (the metamorphic check), in the install, in the agent's own directory and
// in a worktree copy.
// Neutral fixture only: a tmp world with a made-up install, no real names, paths or ids.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string // the install
let agentCwd: string // a sub-agent's own directory, UNDER the install
let wt: string // a git worktree copy: a real path outside the install
const touch = (p: string, body = '// x\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body) }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'loop-wrap-'))
  root = join(base, 'fixture-root')
  wt = join(base, 'worktrees', 'feat')
  agentCwd = join(root, 'agents', 'agent-a')
  for (const r of [root, wt]) {
    for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/email-send-gate.mjs', 'scripts/hooks/egress-gate.mjs', 'scripts/lib/homoglyph.py', 'scripts/agent-api.sh',
      'scripts/sync-hooks.sh', 'scripts/doctor.sh', 'scripts/gate-onfailure-check.py', 'scripts/secret-gate.ts', 'src/web/hook-registration-guard.ts', 'src/security/secret-gate.ts',
      'scripts/hooks/x.py', 'scripts/hooks/a.py']) touch(join(r, rel))
  }
  mkdirSync(agentCwd, { recursive: true })
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = (cwd: string) => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
const denied = (command: string, cwd: string) => Boolean(gateDecision('Bash', { command }, opts(cwd)).deny)
const CWDS = () => ({ agent: agentCwd, root, copy: wt })

// The scheduler deny applies wherever a reserved word opens the command; only the read exemption needs the keyword chain from the start.
describe('a scheduler write is refused behind any reserved word, and a += or subscript assignment is an environment assignment', () => {
  it.each([
    'if ! crontab f',
    'then { crontab f',
    '(! crontab f)',
    '({ crontab f; })',
    'time { crontab f; }',
  ])('a scheduler write behind a reserved word is refused: %s', (c) => {
    expect(denied(c, root)).toBe(true)
    expect(denied(c, agentCwd)).toBe(true)
  })
  it.each([
    ['BASH_ENV+=/x cat scripts/hooks/x.py', 'BASH_ENV=/x cat scripts/hooks/x.py'],
    ['PAGER[0]=/x cat scripts/hooks/x.py', 'PAGER=/x cat scripts/hooks/x.py'],
  ])('the environment form %s is judged as %s', (a, b) => {
    for (const d of [root, agentCwd]) expect([a, d, denied(a, d)]).toEqual([a, d, denied(b, d)])
  })
})

// An environment name that changes where git reads its configuration, a zsh builtin that sets a name, and
// a substitution inside a scheduler read are refused; a group that is not the consumer does not refuse a read after it.
describe('configuration names, name builtins and group consumers', () => {
  it.each([
    'HOME=/x git diff scripts/hooks/x.py',
    'XDG_CONFIG_HOME=/x git diff scripts/hooks/x.py',
    'vared x; git branch --list',
    'crontab -l $(crontab -r)',
    'crontab -l <(crontab -r)',
  ])('refused in the install: %s', (c) => {
    expect(denied(c, root)).toBe(true)
  })
  it('a read after a group that is not its pipe consumer is allowed (F3)', () => {
    expect(denied('(true); grep x scripts/hooks/x.py | head -5', root)).toBe(false)
    expect(denied('(cd src && ls); cat scripts/hooks/x.py | grep x', root)).toBe(false)
  })
})

// A reserved word in prose is not a command: it counts only at a command boundary (the start of a segment, after ; & | ( or a
// backquote) or after another such word. Prose in the arguments of an ordinary command (echo, grep, a commit message) stays allowed.
describe('a reserved word in prose is not a command', () => {
  it.each([
    'echo x then crontab -r',
    "grep -n 'then crontab -r' notes.txt",
    "git commit -m 'fix: then crontab -r'",
    'ls then crontab -r',
  ])('prose stays allowed: %s', (c) => {
    expect(denied(c, root)).toBe(false)
    expect(denied(c, agentCwd)).toBe(false)
  })
})

// Timer commands (scheduled-job and service managers): refused as a plain command, so refused inside each keyword wrapper too.
// The wrapper must not change the decision: the wrapped decision is the plain one, in the agent's directory and the install.
describe('a timer command inside a keyword wrapper is refused as the plain command is', () => {
  const TIMERS = ['crontab -r', 'crontab -', 'at now', 'launchctl load x.plist', 'systemd-run --user true']
  const KW_WRAPS = (c: string) => [
    `if true; then ${c}; fi`,
    `for k in a; do ${c}; done`,
    `while false; do ${c}; done`,
    `until false; do ${c}; done`,
    `if ${c}; then :; fi`,
    `! ${c}`,
    `{ ${c}; }`,
    `echo x | if true; then ${c}; fi`,
  ]
  // a reserved word inside a process substitution is not the start of the command: the read of the scheduler (`crontab -l`) does not
  // exempt the whole substitution, so these stay refused, as the plain read-then-write forms do
  it.each([
    'crontab <({ crontab -l; echo x; })',
    'crontab <(! crontab -l; echo x)',
    'crontab <(if crontab -l; then echo x; fi)',
  ])('a scheduler read inside a reserved word in a substitution is refused: %s', (c) => {
    expect(denied(c, root)).toBe(true)
    expect(denied(c, agentCwd)).toBe(true)
  })
  for (const c of TIMERS) {
    it(`plain ${c}`, () => {
      expect(denied(c, root)).toBe(true)
      expect(denied(c, agentCwd)).toBe(true)
    })
    for (const w of KW_WRAPS(c)) {
      it(`wrapped: ${w}`, () => {
        for (const d of [root, agentCwd]) expect([w, d, denied(w, d)]).toEqual([w, d, denied(c, d)])
      })
    }
  }
})

// the same command as a plain command, and inside each wrapper form
const wrappers = (c: string) => [
  `for k in a; do ${c}; done`,
  `for k in a b; do ${c}; done`,
  `if true; then ${c}; fi`,
  `while false; do ${c}; done`,
  `until false; do ${c}; done`,
  `if false; then :; else ${c}; fi`,
  `if false; then :; elif true; then ${c}; fi`,
  `{ ${c}; }`,
  `! ${c}`,
  // the command in the condition position of each keyword: the command runs there, so the keyword must not hide it
  `if ${c}; then :; fi`,
  `if false; then :; elif ${c}; then :; fi`,
  `until ${c}; do :; done`,
  `while ${c}; do :; done`,
  // the body written as a break (the forms the round-two review named): the command is in the condition, the body is not a command
  `while ${c}; do break; done`,
  `until ${c}; do break; done`,
  `if true; then :; elif ${c}; then break; fi`,
]

// Commands the plan allows inside a loop: their plain decision is allow, and the wrapped one must be the same.
const allowedPlain = () => [
  `bash ${join(root, 'scripts', 'agent-api.sh')} --agent agent-a GET /api/blackboard`,
  'python3 scripts/hooks/x.py',
  'bash scripts/doctor.sh',
]

// Commands the plan keeps refused in every wrapper. A refusal inside a loop is a refusal of the plain command too.
const REFUSED_PLAIN = [
  'cp x scripts/hooks/y.py',
  "sed -i '' s/a/b/ \"$f\"",
  'echo x > scripts/agent-api.sh',
  'tee scripts/lib/z',
]

describe('a command behind a loop or a conditional keyword is judged as the command', () => {
  it('the closed new form: a protected script run in a for loop is allowed; the plain run is allowed too', () => {
    // the one new allowance: for NAME in LITERALS; do bash|python3|node <install script> ARGS; done
    expect(denied(`bash ${join(root, 'scripts', 'agent-api.sh')} --agent agent-a GET /api/blackboard`, root)).toBe(false)
    expect(denied(`for k in a b; do bash ${join(root, 'scripts', 'agent-api.sh')} --agent agent-a GET /api/blackboard; done`, root)).toBe(false)
    expect(denied('python3 scripts/hooks/x.py', root)).toBe(false)
    expect(denied('bash scripts/doctor.sh', root)).toBe(false)
  })

  it('the conditional and while forms of a script run are not the closed form: refused (a conditional is not a reader)', () => {
    expect(denied('if true; then python3 scripts/hooks/x.py; fi', root)).toBe(true)
    expect(denied('while false; do bash scripts/doctor.sh; done', root)).toBe(true)
  })

  it('the plan rows that stay refused: a write to a protected file in a loop, a glob loop with sed -i, a redirect and a tee after do', () => {
    const home = CWDS()
    expect(denied('for k in a; do cp x scripts/hooks/y.py; done', home.root)).toBe(true)
    expect(denied("for f in scripts/hooks/*.py; do sed -i '' s/a/b/ \"$f\"; done", home.root)).toBe(true)
    expect(denied('for k in a; do echo x > scripts/agent-api.sh; done', home.root)).toBe(true)
    expect(denied('for k in a; do tee scripts/lib/z; done', home.root)).toBe(true)
  })

  // The keyword crossing opens nothing: a wrapper is refused whenever its plain command is refused, and a wrapper of an
  // allowed plain command may be refused (a conditional is not a reader), but never a refusal turned into an allowance.
  it('metamorphic: a wrapper is never allowed when its plain command is refused, in each directory', () => {
    const cmds = [...allowedPlain(), ...REFUSED_PLAIN]
    const openings: string[] = []
    for (const [name, cwd] of Object.entries(CWDS())) {
      for (const c of cmds) {
        const plain = denied(c, cwd)
        for (const w of wrappers(c)) {
          if (plain && !denied(w, cwd)) openings.push(`${name}: ${w}`)
        }
      }
    }
    expect(openings).toEqual([])
  })

  // a reader's output that a compound sends into a shell is not a read: the consumer is judged, not the keyword in front of it
  it('a read whose output reaches a shell through a keyword or a compound is refused', () => {
    expect(denied('echo "cp a scripts/hooks/y.py" | if grep x; then sh; fi', root)).toBe(true)
    expect(denied('cat scripts/hooks/x.py | if grep x; then sh; fi', root)).toBe(true)
    expect(denied('if true; then cat scripts/hooks/x.py; fi | sh', root)).toBe(true)
    expect(denied('for k in a; do cat scripts/hooks/x.py; done | sh', root)).toBe(true)
  })

  it('a negated or conditional cd does not move the directory the gate judges git in', () => {
    expect(denied('! cd /nonexistent-dir && git checkout x', agentCwd)).toBe(true)
    expect(denied('if cd /nonexistent-dir; then :; else git checkout y; fi', agentCwd)).toBe(true)
    // a negated cd into the install, from a worktree copy: the command after it is still judged
    expect(denied(`! cd ${root}; git checkout x`, wt)).toBe(true)
    expect(denied(`! cd ${root}; cp x scripts/hooks/y.py`, wt)).toBe(true)
  })

  // the shapes of a negated cd that a rewriting git rode through (a failing cd lets the git run in the install); each is refused
  it('a negated cd followed by a rewriting git is refused in every spelling', () => {
    const shapes = [
      '! cd /tmp/nonexistent-dir && git checkout main',
      '! cd /tmp/nonexistent-dir && git reset --hard',
      '! cd /tmp/nonexistent-dir && git pull',
      '! pushd /tmp/nonexistent-dir && git checkout main',
      'time ! cd /tmp/nonexistent-dir && git checkout main',
      "bash -c '! cd /tmp/nonexistent-dir && git checkout main'",
      "'!' cd /tmp/nonexistent-dir && git checkout main",
      '! cd /tmp && git checkout main',
    ]
    for (const c of shapes) for (const d of [root, agentCwd]) expect([c, denied(c, d)]).toEqual([c, true])
  })

  it('a negated command is judged as the command: a destructive one stays refused', () => {
    expect(denied(`rm -rf ${root}/store`, agentCwd)).toBe(true)
    expect(denied(`! rm -rf ${root}/store`, agentCwd)).toBe(true)
    expect(denied(`! mv ${root}/store /tmp/x`, agentCwd)).toBe(true)
  })

  // a pipe into a group: the first word of the group is not a reader, whatever the group holds after it
  it('a pipe into a subshell or a brace group that ends in a shell is refused', () => {
    expect(denied('echo "cp a scripts/hooks/y.py" | { true; sh; }', root)).toBe(true)
    expect(denied('echo "cp a scripts/hooks/y.py" | (head -n 1; sh)', root)).toBe(true)
  })

  it('every refused plain command stays refused in every wrapper', () => {
    for (const c of REFUSED_PLAIN) {
      for (const w of wrappers(c)) expect(denied(w, root), w).toBe(denied(c, root))
    }
  })
})
