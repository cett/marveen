// A re-run of the installer must keep the bot name the install already has. The prompt default used to be the
// product name, so a re-run after the rename, with Enter, gave a second MAIN_AGENT_ID (and a second set of
// units, memory and cards). The default now comes from the BOT_NAME of an existing .env, and the product name
// only when there is none. The cases run the real install-lang.sh helper.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')
const PRODUCT_NAME = (JSON.parse(readFileSync(join(ROOT, 'product.json'), 'utf-8')) as { displayName: string }).displayName
const OLD_BOT = 'fixture-old-bot'

function bash(script: string): string {
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf-8', env: { ...process.env } })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

function withEnv(content: string | null, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bot-name-default-'))
  try {
    if (content !== null) writeFileSync(join(dir, '.env'), content)
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const helper = (dir: string) => `source "${join(ROOT, 'install-lang.sh')}" >/dev/null 2>&1; default_bot_name "${join(dir, '.env')}"`

describe('installer bot-name default on a re-run', () => {
  it('a fresh install (no .env) defaults to the product name', () => {
    withEnv(null, (dir) => {
      expect(bash(helper(dir)).trim()).toBe(PRODUCT_NAME)
    })
  })

  it('a re-run keeps the BOT_NAME of the existing .env, even when the product name differs', () => {
    withEnv(`CHANNEL_PROVIDER=telegram\nBOT_NAME=${OLD_BOT}\nMAIN_AGENT_ID=fixture-old-bot\n`, (dir) => {
      expect(bash(helper(dir)).trim()).toBe(OLD_BOT)
    })
  })

  it('an existing .env without a BOT_NAME line falls back to the product name', () => {
    withEnv('CHANNEL_PROVIDER=telegram\n', (dir) => {
      expect(bash(helper(dir)).trim()).toBe(PRODUCT_NAME)
    })
  })

  it('a hand-edited BOT_NAME line: quotes, trailing blanks and a CR are not part of the name', () => {
    const cases: Array<[string, string]> = [
      ['BOT_NAME="fixture old bot"\n', 'fixture old bot'],
      ["BOT_NAME='fixture-old-bot'\n", OLD_BOT],
      ['BOT_NAME=fixture-old-bot   \n', OLD_BOT],
      ['BOT_NAME=fixture-old-bot\r\n', OLD_BOT],
      ['BOT_NAME="fixture old bot"  \r\n', 'fixture old bot'],
    ]
    for (const [line, want] of cases) {
      withEnv(`CHANNEL_PROVIDER=telegram\n${line}`, (dir) => {
        expect(bash(helper(dir)).trim(), JSON.stringify(line)).toBe(want)
      })
    }
  })

  it('a BOT_NAME that is only blanks falls back to the product name', () => {
    withEnv('BOT_NAME="   "\r\n', (dir) => {
      expect(bash(helper(dir)).trim()).toBe(PRODUCT_NAME)
    })
  })

  it('the prompt shows the same default the empty answer will take', () => {
    withEnv(`BOT_NAME=${OLD_BOT}\n`, (dir) => {
      const prompt = bash(`source "${join(ROOT, 'install-lang.sh')}" >/dev/null 2>&1; _BOT_NAME_DEFAULT="$(default_bot_name "${join(dir, '.env')}")"; _t prompt_bot_name`)
      expect(prompt).toContain(`[${OLD_BOT}]`)
      expect(prompt).not.toContain(`[${PRODUCT_NAME}]`)
    })
  })

  it('both shell installers ask with that default, before the empty answer is applied', () => {
    for (const file of ['install-linux.sh', 'install-macos.sh']) {
      const text = readFileSync(join(ROOT, file), 'utf-8')
      const set = text.indexOf('_BOT_NAME_DEFAULT="$(default_bot_name "$INSTALL_DIR/.env")"')
      const ask = text.indexOf('read -rp "$(_t prompt_bot_name)" BOT_NAME')
      const apply = text.indexOf('BOT_NAME=${BOT_NAME:-"$_BOT_NAME_DEFAULT"}')
      expect(set, file).toBeGreaterThan(-1)
      expect(ask, file).toBeGreaterThan(set)
      expect(apply, file).toBeGreaterThan(ask)
    }
  })
})
