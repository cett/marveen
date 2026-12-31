// A re-run of an installer must not overwrite the operator's CLAUDE.md, and `update.sh --regen-claudemd`, the way to
// render it again, fills in the chat id the installers actually write. The blocks are cut out of the real scripts.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..')
const LANG = join(ROOT, 'install-lang.sh')
const source = (f: string) => readFileSync(join(ROOT, f), 'utf-8')

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-md-'))
  mkdirSync(join(dir, 'templates'))
  writeFileSync(join(dir, 'templates', 'CLAUDE.md.template'), 'bot={{BOT_NAME}} chat={{CHAT_ID}}\n')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function bash(script: string) {
  const prelude = `set -e\nsource "${LANG}"\nINSTALL_DIR="${dir}"\nGREEN= ORANGE= NC=\nok() { echo "$*"; }\nwarn() { echo "$*"; }\n`
  const r = spawnSync('bash', ['-c', prelude + script], { encoding: 'utf-8', env: { PATH: '/usr/bin:/bin', HOME: dir, MARVEEN_LANG: 'en' } })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

const claudeMd = () => readFileSync(join(dir, 'CLAUDE.md'), 'utf-8')

describe.each(['install-macos.sh', 'install-linux.sh'])('%s -- CLAUDE.md on a re-run', (file) => {
  const generate = () => {
    const src = source(file)
    // the top-level `if` that decides about CLAUDE.md, whatever its condition is
    const start = src.search(/^if \[ [^\n]*CLAUDE\.md[^\n]*\]; then$/m)
    const end = src.indexOf('\nfi\n', start)
    expect(start).toBeGreaterThan(0)
    return bash(`OWNER_NAME=owner-a CHAT_ID=7 BOT_NAME_SED=bot-a MAIN_AGENT_ID=agent-a\n${src.slice(start, end)}\nfi`)
  }

  it('keeps a hand-edited file byte for byte and says how to render it again', () => {
    const edited = 'my own rules\n\n  spacing kept\n'
    writeFileSync(join(dir, 'CLAUDE.md'), edited)
    const out = generate()
    expect(claudeMd()).toBe(edited)
    expect(out).toContain('./update.sh --regen-claudemd')
  })

  it.each([['missing', null], ['empty', '']])('generates it when the file is %s', (_label, content) => {
    if (content !== null) writeFileSync(join(dir, 'CLAUDE.md'), content)
    generate()
    expect(claudeMd()).toBe('bot=bot-a chat=7\n')
  })

  it('has no other place that writes CLAUDE.md', () => {
    expect(source(file).match(/>\s*"\$INSTALL_DIR\/CLAUDE\.md"/g)).toHaveLength(1)
  })
})

describe('update.sh --regen-claudemd', () => {
  const regen = (envLines: string[]) => {
    writeFileSync(join(dir, '.env'), envLines.join('\n') + '\n')
    writeFileSync(join(dir, 'CLAUDE.md'), 'previous text\n')
    const src = source('update.sh')
    const start = src.indexOf('  if [ "$REGEN_CLAUDEMD" = "1" ] && [ -f')
    const end = src.indexOf('\n  elif [ -f "$CLAUDE_MD" ]; then', start)
    expect(start).toBeGreaterThan(0)
    bash(`REGEN_CLAUDEMD=1 CLAUDE_MD="$INSTALL_DIR/CLAUDE.md" OWNER_NAME=owner-a BOT_NAME=bot-a MAIN_AGENT_ID=agent-a\n${src.slice(start, end)}\n  fi`)
    return claudeMd()
  }

  it('takes the chat id from ALLOWED_CHAT_ID, the key the installers write', () => {
    expect(regen(['BOT_NAME=bot-a', 'ALLOWED_CHAT_ID=4242'])).toBe('bot=bot-a chat=4242\n')
    // the previous text is saved next to it
    const backup = readdirSync(dir).find((f) => f.startsWith('CLAUDE.md.backup-'))
    expect(readFileSync(join(dir, backup!), 'utf-8')).toBe('previous text\n')
  })

  it('ALLOWED_CHAT_ID wins over CHAT_ID whatever the line order, and quotes are dropped', () => {
    expect(regen(['ALLOWED_CHAT_ID="4242"', 'CHAT_ID=1111'])).toBe('bot=bot-a chat=4242\n')
  })

  it('still reads CHAT_ID from a .env that has only that', () => {
    expect(regen(['CHAT_ID=1111'])).toBe('bot=bot-a chat=1111\n')
  })

  it('renders an empty chat id, and does not abort, when the .env has neither', () => {
    expect(regen(['BOT_NAME=bot-a'])).toBe('bot=bot-a chat=\n')
  })
})
