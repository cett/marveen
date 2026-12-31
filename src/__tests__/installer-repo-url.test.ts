import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The installers clone the repo they are published from. product.json is the source of truth;
// the two installers that run before any checkout exists keep one literal copy each, and this
// test fails when a copy drifts from product.json.
const ROOT = join(import.meta.dirname, '..', '..')
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8')

const product = JSON.parse(read('product.json')) as { displayName: string, repoUrl: string }
const repoUrl = product.repoUrl
const linux = read('install-linux.sh')

describe('installer repo URL', () => {
  it('product.json points at a GitHub repo (owner/name)', () => {
    expect(repoUrl).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/)
  })

  it('install-linux.sh clones REPO_URL, which equals product.json repoUrl', () => {
    const match = /^REPO_URL="([^"]+)"$/m.exec(linux)
    expect(match?.[1]).toBe(repoUrl)
    expect(linux).toMatch(/git clone --depth 1 "\$REPO_URL" "\$TARGET_DIR"/)
  })

  it('the shell installers read the name and repo URL from product.json via install-lang.sh', () => {
    expect(read('install-lang.sh')).toMatch(/PRODUCT_NAME="\$\(sed .*product\.json/)
    expect(read('install-lang.sh')).toMatch(/PRODUCT_REPO_URL="\$\(sed .*product\.json/)
    for (const text of [linux, read('install-macos.sh')]) {
      expect(text).not.toMatch(/Marveen installer failed|▐▛███▜▌ {3}Marveen|github\.com\/Szotasz/)
    }
  })

  it('no installer pins a branch or hard-codes the old repo', () => {
    for (const text of [linux]) {
      expect(text).not.toContain('--branch main')
      expect(text).not.toContain('/main/install-linux.sh')
      expect(text).not.toMatch(/Szotasz\/marveen(?![-\w])/)
    }
  })
})
