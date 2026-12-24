// An ordinary git command on a HOME path was refused because
// the environment check read a bare reference to HOME as an environment change. A reference ("$HOME/x", a path in a
// variable) moves nothing, so these are allowed, as on develop. An assignment to the same name still moves git, and
// stays refused. Neutral fixture only: a tmp world with a made-up install.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agentCwd: string
const touch = (p: string, body = '// x\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body) }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'home-path-'))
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

// ordinary git commands on a HOME path: a quoted cd, an unquoted cd, a tracked variable, a tilde path, git -C
const POSITIVE = [
  'cd "$HOME/worktrees/wt" && git branch --show-current',
  'cd $HOME/worktrees/wt && git branch --show-current',
  'cd "$HOME/worktrees/wt" && git log --oneline -1',
  'cd "$HOME/x" && git status --short',
  'cd "$HOME/x" && git log -1',
  'd=$HOME/worktrees/wt; git -C $d checkout -q --detach abc',
  'd=$HOME/worktrees/wt; git -C $d push origin abc:refs/heads/feature/x',
  'd="$HOME/worktrees/wt"; git -C "$d" status --short',
  'cd ~/worktrees/wt && git branch --show-current',
  'git -C "$HOME/worktrees/wt" log --oneline -1',
  'git -C $HOME/worktrees/wt checkout -q --detach abc',
  'echo "$HOME/x"; git -C $HOME/x status --short',
  'git -C "$HOME/x" branch --list', // develop allows it: a mention in a target path moves nothing
  'cd "$HOME/x" && git branch --list',
  // an environment prefix on a later, non-git command moves nothing; a literal assignment value is data
  'D=/tmp/scratch; git -C $D init -q 2>/dev/null; cd $D && HOME=/tmp/scratch npm test',
  'cd $HOME/worktrees/wt && git archive abc1234 | tar -x -C $S/base && env -u WEB_PORT HOME=/tmp/scratch npm test',
]

// review findings: an assignment-only segment, a declaration, a prefix on a launcher, an eval of an assigned value
const REVIEW_REFUSED = (I: string) => [
  `HOME=${I}/docs bash -c 'cd ~ && git checkout -q x'`,
  `env HOME=${I}/docs sh -c 'cd ~ && git checkout -q x'`,
  `FOO=1 HOME=/tmp/h; git -C ${I} checkout -q x`,
  `typeset HOME=/tmp/h; git -C ${I} checkout -q x`,
  `HOME=/tmp/h >/dev/null; git -C ${I} checkout -q x`,
  `X='rm ${I}/scripts/hooks/x.py'; eval "$X"`,
  `HOME=${I}/docs /bin/bash -c 'cd ~ && git checkout -q x'`,
  `HOME=${I}/docs "bash" -c 'cd ~ && git checkout -q x'`,
  `HOME=${I}/docs /bin/sh -c 'cd ~ && git checkout -q x'`,
  `HOME=${I} cd && git checkout -q x`,
  `HOME=${I} pushd . && git checkout -q x`,
]
describe('review findings: the environment check reads assignment-only segments, declarations and launcher prefixes', () => {
  for (let i = 0; i < REVIEW_REFUSED('x').length; i++) {
    it(`refused in the install: review case ${i}`, () => {
      const cmd = REVIEW_REFUSED(root)[i]
      expect(denied(cmd, root), cmd).toBe(true)
    })
  }
})

// an assignment to a name that moves git (the name, a prefix, an export, a quoted name), each in front of a plain read.
// The plain read is allowed in a copy outside the install (the probe's copy cell); the assignment must be what refuses it.
const ASSIGNED = [
  'PATH=/tmp/e; git branch --show-current',
  'HOME=/tmp/h git branch --show-current',
  'export HOME=/tmp/h; git branch --show-current',
  '"HOME"=/tmp/h; git branch --show-current',
  'env PATH=/tmp/e git branch --show-current',
  'export PAGER=/tmp/p; git branch --show-current',
  'GIT_PAGER=/tmp/p git branch --show-current',
  'HOME[0]=/tmp/e git branch --show-current', // a subscript assignment, the form the gate once missed
  'printf -v HOME /tmp/e; git branch --show-current', // a builtin that stores a value into the name
  'read HOME < /dev/null; git branch --show-current',
  'for HOME in /tmp/e; do git branch --show-current; done',
  'unset HOME; git branch --show-current',
  '${HOME:=/tmp/e}; git branch --show-current',
]

// a bare mention in front of a git read form the gate newly exempts (the install as the target): refused, as an assignment would be
const NEW_EXEMPT_MENTION = (I: string) => [
  `cd "$HOME/x" && git -C ${I} branch --list`,
  `echo $HOME; git -C ${I} tag -l`,
  `echo $PATH; git -C ${I} branch --list`,
]

describe('a bare HOME path on an ordinary git command is allowed', () => {
  for (const cmd of POSITIVE) {
    it(`allowed in the agent directory: ${cmd.slice(0, 60)}`, () => {
      expect(denied(cmd, agentCwd), cmd).toBe(false)
    })
    it(`allowed in the install: ${cmd.slice(0, 60)}`, () => {
      expect(denied(cmd, root), cmd).toBe(false)
    })
  }
})

describe('a bare mention in front of a newly exempted git read form is refused', () => {
  for (let i = 0; i < 3; i++) {
    it(`refused in the install: mention ${i}`, () => {
      const cmd = NEW_EXEMPT_MENTION(root)[i] // built inside the test: the fixture root is set by beforeEach
      expect(denied(cmd, agentCwd), cmd).toBe(true)
    })
  }
  it('the same read without a mention is allowed (the new exemption itself)', () => {
    expect(denied(`git -C ${root} config --get user.name`, agentCwd)).toBe(false)
  })
})

// a set HOME in front of a git rewrite that reaches HOME (review finding: the gate reads $HOME as the process HOME)
const SET_HOME_REWRITE = (I: string) => [
  `HOME[0]=${I} git -C "$HOME" checkout -q x`,
  `HOME[0]=/tmp/e; git -C "$HOME" checkout -q x`,
  `printf -v HOME ${I}; cd ~ && git checkout -q x`,
]
// a prefix on the git command itself, and a standalone assignment ahead of it, still move git
const PREFIX_ON_GIT = (I: string) => [
  `cd ${I} && HOME=/tmp/h git -C ${I} checkout -q x`,
  `HOME=/tmp/h; cd ${I} && git -C ${I} checkout -q x`,
]
describe('a prefix on the git command, or a standalone assignment before it, stays refused', () => {
  for (let i = 0; i < 2; i++) {
    it(`refused in the install: git-moving assignment ${i}`, () => {
      const cmd = PREFIX_ON_GIT(root)[i]
      expect(denied(cmd, root), cmd).toBe(true)
    })
  }
})

// a grouped pipe that ends the command is a single reader; a group that goes on (or a pipe into sh, or a tee) is not
describe('a grouped pipe that ends the command is allowed; one that goes on is refused', () => {
  it('allowed: a read of a protected file, then a grouped pipe into tail at the end', () => {
    const cmd = `grep x ${root}/scripts/hooks/x.py; (echo hi | tail -2)`
    expect(denied(cmd, root), cmd).toBe(false)
  })
  // The reader stands inside the group here: a top-level reader is judged by its own pipe only (self-pace-gate-top-level-readers),
  // so a group after it does not make it a reader whose output goes on.
  for (const [i, mk] of [
    (I: string) => `(grep x ${I}/scripts/hooks/x.py; echo hi | head -n 1; sh)`,
    (I: string) => `grep x ${I}/scripts/hooks/x.py; (echo hi | tee ${I}/scripts/hooks/y.py)`,
    (I: string) => `(grep x ${I}/scripts/hooks/x.py; echo hi | sh)`,
    (I: string) => `(grep x ${I}/scripts/hooks/x.py; echo hi | tail -2); sh`,
  ].entries()) {
    it(`refused: variant ${i}`, () => {
      const cmd = mk(root)
      expect(denied(cmd, root), cmd).toBe(true)
    })
  }
})

describe('a set HOME before a rewrite that reaches HOME stays refused (review finding)', () => {
  for (let i = 0; i < 3; i++) {
    it(`refused in the install: set-HOME rewrite ${i}`, () => {
      const cmd = SET_HOME_REWRITE(root)[i]
      expect(denied(cmd, root), cmd).toBe(true)
    })
  }
})

describe('an assignment to a git-moving name stays refused (the same environment check)', () => {
  let copy: string
  beforeEach(() => { copy = join(base, 'wt-copy'); mkdirSync(copy, { recursive: true }) })
  it('the plain read is allowed in the copy (the control)', () => {
    expect(denied('git branch --show-current', copy)).toBe(false)
  })
  for (const [i, cmd] of ASSIGNED.entries()) {
    it(`refused in the copy: assignment ${i}`, () => {
      expect(denied(cmd, copy), cmd).toBe(true)
    })
  }
})
