// Read-only git forms that the install's own gate refused: a positive token list (gitReadForm, gitConfigReadForm). Each listed
// form is allowed in the install, the same form with one write word is refused in every directory, and an environment that
// moves the repository configuration keeps the read refused. A word the tokenizer could not read (a `$` expansion) is not a
// literal, so a read with one is refused.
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
  base = mkdtempSync(join(tmpdir(), 'git-read-'))
  root = join(base, 'fixture-root')
  wt = join(base, 'worktrees', 'feat')
  agentCwd = join(root, 'agents', 'agent-a')
  for (const r of [root, wt]) {
    for (const rel of ['scripts/self-pace-gate.mjs', 'scripts/email-send-gate.mjs', 'scripts/hooks/egress-gate.mjs', 'scripts/lib/homoglyph.py', 'scripts/agent-api.sh',
      'scripts/sync-hooks.sh', 'scripts/doctor.sh', 'scripts/gate-onfailure-check.py', 'scripts/secret-gate.ts', 'src/web/hook-registration-guard.ts', 'src/security/secret-gate.ts']) touch(join(r, rel))
  }
  mkdirSync(agentCwd, { recursive: true })
  touch(join(root, 'store', 'egress-allowlist.json'), '{"domains":[]}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const opts = (cwd: string) => ({ scriptsDir: join(root, 'scripts'), storeDir: join(root, 'store'), allowlistPath: join(root, 'store', 'egress-allowlist.json'), cwd })
const denied = (command: string, cwd: string) => Boolean(gateDecision('Bash', { command }, opts(cwd)).deny)

// The read forms: allowed in the install (and everywhere)
const READS = [
  'git branch --list',
  'git branch --list "fix/*"',
  'git tag -l',
  'git tag --list "v*"',
  'git remote -v',
  'git stash list',
  'git config --get user.name',
  'git ls-remote --heads origin fix/x',
  'git ls-remote --tags upstream',
  'git ls-remote --refs origin main',
]

// Forms that are not one of the named read shapes, the same forms with a write word, or a remote that is not a name: refused in the
// install and in the agent's directory
const WRITES = [
  'git branch -a',
  'git branch -v',
  'git branch --show-current',
  'git branch --contains HEAD',
  'git branch --merged origin/develop',
  'git remote',
  'git remote get-url origin',
  'git reflog',
  'git reflog show',
  'git config --get-all user.name',
  'git config --list',
  'git ls-remote origin',
  'git branch --list -D x',
  'git branch -d x',
  'git branch -D x',
  'git branch -m a b',
  'git branch newname',
  'git branch -c a b',
  'git branch --set-upstream-to=origin/x',
  'git tag -d x',
  'git tag -a x -m y',
  'git tag x',
  'git remote add a https://example.invalid/r.git',
  'git remote set-url origin https://example.invalid/r.git',
  'git remote show origin',
  'git stash drop',
  'git stash pop',
  'git stash show',
  'git reflog expire --all',
  'git config --unset user.name',
  'git config core.hooksPath x',
  'git config core.worktree x',
  'git config --get user.name --file x',
  'git ls-remote --upload-pack=x origin',
  'git ls-remote ext::sh origin',
  'git ls-remote https://example.invalid/r.git',
  'git ls-remote origin $BR',
  'git ls-remote --heads origin fix/*',
]

describe('a listed read form is allowed in the install', () => {
  it.each(READS)('%s', (c) => {
    expect(denied(c, root)).toBe(false)
    expect(denied(c, agentCwd)).toBe(false)
  })
})

describe('a write word keeps the form refused', () => {
  it.each(WRITES)('%s', (c) => {
    expect(denied(c, root)).toBe(true)
    expect(denied(c, agentCwd)).toBe(true)
  })
})

describe('the environment still decides', () => {
  it('a GIT_CONFIG_* prefix on a read form keeps it refused', () => {
    expect(denied('GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0=y git branch --list', root)).toBe(true)
    expect(denied('GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0=y git tag -l', root)).toBe(true)
  })
})


// The read-form exemption: an option value that equals the subcommand name moves a naive search for it; any
// assignment or export in the command keeps the exemption off; a word that starts with a glob expands to file names, one of which
// may be an option.
describe('the read-form exemption is not moved by option values, environment assignments or leading globs', () => {
  const SHAPES = [
    'git -C branch -c core.sshCommand=x ls-remote --heads origin fix/x',
    'git --namespace tag -c core.sshCommand=x branch --list',
    'HOME=/x git branch --list',
    'FOO=1 git tag -l',
    'export FOO=1; git remote -v',
    'env GIT_TRACE=1 git branch --list',
    'git branch --list *',
    'git tag -l [a]*',
    'git config --get *',
  ]
  it.each(SHAPES)('%s', (c) => {
    expect(denied(c, root)).toBe(true)
    expect(denied(c, agentCwd)).toBe(true)
  })
})

// The two global options that stay allowed before a read form: -C with a literal path, and --no-pager. Allowed in the install.
describe('the allowed global options before a read form', () => {
  it.each(['git --no-pager branch --list', 'git -C src branch --list'])('allowed in the install: %s', (c) => {
    expect(denied(c, root)).toBe(false)
  })
})

// Judged in the install: a global option value is a literal (a substitution or a glob in it is refused), an
// unknown global option is refused in both spellings, and an assignment with += is an assignment.
describe('the read-form exemption refuses an expanding global value, an unknown global option, and a += assignment in the install', () => {
  const ROOT_SHAPES = [
    'git -C "$(cp a scripts/hooks/b)" branch --list',
    "git -C 'fix*' branch --list",
    'git --work-tree=$(cp a x) branch --list',
    'git --attr-source=HEAD branch --list',
    'git --attr-source HEAD branch --list',
    'FOO+=1 git branch --list',
    'FOO+=1 git checkout main',
    'git --git-dir=/tmp/e/.git branch --list',
    'git ls-remote --heads origin {x,--upload-pack=/tmp/e}',
    `eval "$(printf 'ex%sport X=1' '')"; git branch --list`,
    'source scripts/hooks/x.py; git branch --list',
  ]
  it.each(ROOT_SHAPES)('%s', (c) => {
    expect(denied(c, root)).toBe(true)
  })
})

// The exemption is for a plain read: a git global option that runs a program or a config, an environment word that does, and a brace
// that expands into more words are refused, in the install and in the agent's directory.
describe('a read form under a program-running option, environment word or brace is refused', () => {
  const SHAPES = [
    'git -c core.sshCommand=x ls-remote --heads origin fix/x',
    'git --config-env=core.sshCommand=E ls-remote --heads origin fix/x',
    'git --exec-path=/tmp/x ls-remote --heads origin fix/x',
    'GIT_SSH_COMMAND=x git ls-remote --heads origin fix/x',
    'GIT_PROXY_COMMAND=x git ls-remote --heads origin fix/x',
    'PAGER=x git branch --list',
    'git branch --list {--no-list,-D,x}',
    'git tag -l {a,b}',
  ]
  it.each(SHAPES)('%s', (c) => {
    expect(denied(c, root)).toBe(true)
    expect(denied(c, agentCwd)).toBe(true)
  })
})
