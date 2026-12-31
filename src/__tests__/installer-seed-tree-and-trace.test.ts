// Installer leftovers: (1) a seed skill is seeded as a whole tree, on a fresh install and on an install that got the
// top-level files only; (2) the installers loop over seed folders that exist; (3) a channel token stays out of the
// xtrace output (DEBUG=1 / bash -x). The blocks are cut out of the real scripts and run with a throwaway HOME, fake
// tokens and a stub curl. No installer is run as a whole.
import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..')
const source = (f: string) => readFileSync(join(ROOT, f), 'utf-8')
const LANG = join(ROOT, 'install-lang.sh')
const CURL_TOK = 'scripts/lib/curl-tok.sh'

// From the first occurrence of `from` up to (not including) the first `to` after it.
function between(src: string, from: string, to: string): string {
  const start = src.indexOf(from)
  if (start < 0) throw new Error(`not found: ${from}`)
  const end = src.indexOf(to, start + from.length)
  if (end < 0) throw new Error(`not found: ${to}`)
  return src.slice(start, end)
}
const shellFn = (src: string, name: string) => `${between(src, `\n${name}() {`, '\n}')}\n}`

let base: string
let home: string
let install: string
let bin: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'seedtree-'))
  home = join(base, 'home')
  install = join(base, 'install')
  bin = join(base, 'bin')
  for (const d of [join(home, '.claude', 'skills'), join(install, 'store'), bin]) mkdirSync(d, { recursive: true })
  cpSync(join(ROOT, 'seed-skills'), join(install, 'seed-skills'), { recursive: true })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function sh(script: string, opts: { input?: string; trace?: boolean; env?: Record<string, string> } = {}) {
  const full = [
    'set -eo pipefail',
    `source "${LANG}"`,
    `INSTALL_DIR="${install}"`,
    'GREEN= ORANGE= RED= BLUE= DIM= BOLD= NC=',
    'ok() { echo "ok $*"; }',
    'warn() { echo "warn $*"; }',
    opts.trace ? 'set -x' : '',
    script,
  ].join('\n')
  const r = spawnSync('bash', ['-c', full], {
    encoding: 'utf-8',
    input: opts.input,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...opts.env }, // nothing inherited: the store is <install>/store
  })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function tree(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === '__pycache__' || e.name === '.DS_Store') return []
    const p = join(dir, e.name)
    return e.isDirectory() ? tree(p, root) : [relative(root, p)]
  }).sort()
}

const skills = () => join(home, '.claude', 'skills')
const fleet = () => join(skills(), 'fleet-helper')
const FLEET_PY = 'scripts/fleet.py'
const shipped = (rel: string) => readFileSync(join(install, 'seed-skills', 'fleet-helper', rel), 'utf-8')
const installed = (rel: string) => readFileSync(join(fleet(), rel), 'utf-8')

// An install seeded by the earlier installers: the skill dir holds the top-level files only, one of them edited.
function oldStyleFleetHelper(): void {
  mkdirSync(fleet(), { recursive: true })
  writeFileSync(join(fleet(), 'SKILL.md'), 'edited by the operator\n')
}

const seedBlock = (file: string) => {
  const src = source(file)
  const end = file === 'install-linux.sh' ? 'INSTALL_STEP="ollama-whisper"'
    : file === 'install-macos.sh' ? '# Seed scheduled tasks:' : '# Seed scheduled tasks (requires'
  return between(src, 'SEED_SKILLS_DIR="$INSTALL_DIR/seed-skills"', end)
}

function seed(file: string, env: Record<string, string> = {}) {
  const prelude = [`SKILLS_DIR="${skills()}"`]
  if (file === 'update.sh') {
    prelude.push('RESEED_FLEET="${RESEED_FLEET:-0}"', shellFn(source('update.sh'), 'note_refreshed_seed_skill'))
  }
  return sh(`${prelude.join('\n')}\n${seedBlock(file)}`, { env })
}

describe.each(['install-macos.sh', 'install-linux.sh', 'update.sh'])('%s seeds a skill as a whole tree', (file) => {
  it('copies every file of every seed skill, subfolders and dotfiles included', () => {
    // A dotfile at the top of a skill: a `"$skill_dir"*` glob skips it.
    writeFileSync(join(install, 'seed-skills', 'fleet-helper', '.keep'), 'x')
    const r = seed(file)
    expect(r.code, r.err).toBe(0)
    expect(tree(skills())).toEqual(tree(join(install, 'seed-skills')))
    expect(installed(FLEET_PY)).toBe(shipped(FLEET_PY))
  })

  it('leaves the run-time leftovers of a developer checkout behind', () => {
    const cache = join(install, 'seed-skills', 'fleet-helper', 'scripts', '__pycache__')
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, 'fleet.cpython-312.pyc'), 'x')
    expect(seed(file).code).toBe(0)
    expect(existsSync(join(fleet(), 'scripts', '__pycache__'))).toBe(false)
  })
})

describe.each(['install-macos.sh', 'install-linux.sh'])('%s re-run over an install without the subfolders', (file) => {
  it('adds the missing subfolder and keeps the edited file', () => {
    oldStyleFleetHelper()
    const r = seed(file)
    expect(r.code, r.err).toBe(0)
    expect(installed('SKILL.md')).toBe('edited by the operator\n')
    expect(installed(FLEET_PY)).toBe(shipped(FLEET_PY))
  })
})

describe('update.sh --reseed-fleet', () => {
  it('restores the whole tree', () => {
    oldStyleFleetHelper()
    const r = seed('update.sh', { RESEED_FLEET: '1' })
    expect(r.code, r.err).toBe(0)
    expect(installed('SKILL.md')).toBe(shipped('SKILL.md'))
    expect(installed(FLEET_PY)).toBe(shipped(FLEET_PY))
  })
})

describe('update.sh on an already current install', () => {
  const FUNCS = ['render_seed_template', 'strip_skill_header', 'note_refreshed_seed_skill', 'seed_copy_is_untouched', 'refresh_untouched_seeds', 'run_seed_refresh']
    .map((n) => shellFn(source('update.sh'), n)).join('\n')
  const refresh = () => sh(`${FUNCS}\nrun_seed_refresh`)

  it('adds the missing subfolder, keeps the edited file, and reports it once', () => {
    oldStyleFleetHelper()
    const first = refresh()
    expect(first.code, first.err).toBe(0)
    expect(installed(FLEET_PY)).toBe(shipped(FLEET_PY))
    expect(installed('SKILL.md')).toBe('edited by the operator\n')
    expect(first.out).toContain('Hianyzo skill-almappa potolva: 1')

    const second = refresh()
    expect(second.code, second.err).toBe(0)
    expect(second.out).not.toContain('potolva')
  })

  it('adds nothing under a subfolder that exists and overwrites nothing in it', () => {
    oldStyleFleetHelper()
    mkdirSync(join(fleet(), 'scripts'))
    writeFileSync(join(fleet(), FLEET_PY), '# my own version\n')
    const r = refresh()
    expect(r.code, r.err).toBe(0)
    expect(installed(FLEET_PY)).toBe('# my own version\n')
    expect(tree(fleet())).toEqual(['SKILL.md', FLEET_PY])
  })

  it('does not create a skill that was never seeded here', () => {
    const r = refresh()
    expect(r.code, r.err).toBe(0)
    expect(existsSync(fleet())).toBe(false)
  })

  it('a failed copy removes the half subfolder, goes on, and the next run completes it', () => {
    oldStyleFleetHelper()
    // cp fails on the second file of the subfolder.
    writeFileSync(join(bin, 'cp'), `#!/bin/bash\necho x >> "${base}/cp.calls"\n[ "$(wc -l < "${base}/cp.calls")" -ge 2 ] && exit 1\nexec /bin/cp "$@"\n`)
    chmodSync(join(bin, 'cp'), 0o755)
    const failed = refresh()
    expect(failed.code, failed.err).toBe(0)
    expect(failed.err).toContain('seed skill subfolder not copied')
    expect(existsSync(join(fleet(), 'scripts'))).toBe(false)
    expect(installed('SKILL.md')).toBe('edited by the operator\n')

    rmSync(join(bin, 'cp'))
    expect(refresh().code).toBe(0)
    expect(installed(FLEET_PY)).toBe(shipped(FLEET_PY))
  })
})

describe('the seed folders the installers loop over', () => {
  it.each(['install-macos.sh', 'install-linux.sh', 'update.sh'])('%s names existing folders only', (file) => {
    const names = [...source(file).matchAll(/\$\{?INSTALL_DIR\}?\/(seed-[a-z-]+)/g)].map((m) => m[1])
    expect(names).toContain('seed-skills')
    for (const name of names) expect(existsSync(join(ROOT, name)), `${file}: ${name}/`).toBe(true)
  })
})

describe('the guide links', () => {
  const pages = ['docs/fork-guide', 'docs/user-guide']
    .flatMap((d) => tree(join(ROOT, d)).map((f) => join(d, f)))
    .filter((f) => f.endsWith('.md'))

  it('every relative link to a page resolves', () => {
    const broken = pages.flatMap((page) => [...source(page).matchAll(/\]\(([^)#\s]+\.md)(#[^)]*)?\)/g)]
      .map((m) => m[1])
      .filter((link) => !/^[a-z]+:/i.test(link) && !existsSync(join(ROOT, dirname(page), link)))
      .map((link) => `${page} -> ${link}`))
    expect(pages.length).toBeGreaterThan(30)
    expect(broken).toEqual([])
  })
})

describe.each(['install-macos.sh', 'install-linux.sh'])('%s keeps a channel token out of the trace', (file) => {
  const src = source(file)
  const TG = '123456789:fixture-telegram-token'
  const DC = 'fixture-discord-token'
  const SL = 'fixture-slack-bot-value' // no vendor prefix: the installers do not judge the shape of a channel token
  const SLA = 'fixture-slack-app-value'
  const writeBlock = () => between(src, 'CHANNEL_DIR="$HOME/.claude/channels/$CHANNEL_PROVIDER"',
    file === 'install-linux.sh' ? '# Channel plugin install' : '# Install channel plugin')
  const TRACE_PROBE = 'case $- in *x*) echo TRACE_ON ;; esac'

  it('at the telegram prompt and the token probe', () => {
    mkdirSync(dirname(join(install, CURL_TOK)), { recursive: true })
    cpSync(join(ROOT, CURL_TOK), join(install, CURL_TOK))
    writeFileSync(join(bin, 'curl'), `#!/bin/bash\ncat >> "${base}/curl.stdin"\necho '{"ok":true,"result":{}}'\n`)
    chmodSync(join(bin, 'curl'), 0o755)
    const prompt = between(src, '  read -rsp "$(_t prompt_telegram_token)" BOT_TOKEN', '\nelif [ "$CHANNEL_PROVIDER" = "discord" ]')
    const r = sh(`${shellFn(src, 'probe_telegram_token')}\n${prompt}\necho "LEN=\${#BOT_TOKEN}"\n${TRACE_PROBE}`, { trace: true, input: `${TG}\n` })
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain(`LEN=${TG.length}`)
    expect(readFileSync(join(base, 'curl.stdin'), 'utf-8')).toContain(TG) // the probe did run with it
    expect(r.out + r.err).not.toContain(TG)
    expect(r.out).toContain('TRACE_ON')
  })

  it.each([
    ['telegram', { BOT_TOKEN: TG }, [TG]],
    ['discord', { DISCORD_BOT_TOKEN: DC, DISCORD_CHANNEL_ID: '1' }, [DC]],
    ['slack', { SLACK_BOT_TOKEN: SL, SLACK_APP_TOKEN: SLA }, [SL, SLA]],
  ] as const)('when the %s channel .env is written', (provider, vars, secrets) => {
    const r = sh(`${writeBlock()}\n${TRACE_PROBE}`, {
      trace: true,
      env: { CHANNEL_PROVIDER: provider, BOT_TOKEN: '', DISCORD_BOT_TOKEN: '', SLACK_BOT_TOKEN: '', ...vars },
    })
    expect(r.code, r.err).toBe(0)
    const envFile = join(home, '.claude', 'channels', provider, '.env')
    for (const secret of secrets) {
      expect(readFileSync(envFile, 'utf-8')).toContain(secret)
      expect(r.out + r.err).not.toContain(secret)
    }
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
    expect(r.out).toContain('TRACE_ON')
  })

  it('when the pairing step tests for it', () => {
    const headers = src.split('\n').filter((l) => /^if \[ "\$CHANNEL_PROVIDER" = "telegram" \] && \[ -n .*; then/.test(l))
    expect(headers.length).toBeGreaterThanOrEqual(2) // the .env write and the pairing step
    for (const header of headers) {
      const r = sh(`${header}\n  echo ENTERED\nfi`, { trace: true, env: { CHANNEL_PROVIDER: 'telegram', BOT_TOKEN: TG } })
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain('ENTERED')
      expect(r.err).not.toContain(TG)
    }
  })
})
