// backup.sh never archives the launch key files (store/runtime-secrets). The filter is extracted from the real script
// and run on a list that holds key-file paths next to ordinary ones. Fixture paths only.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')
const SCRIPT = readFileSync(join(ROOT, 'scripts', 'backup.sh'), 'utf-8')
const FILTER = /exclude_runtime_secrets\(\) \{\n[\s\S]*?\n\}\n/.exec(SCRIPT)?.[0] ?? ''

describe('backup.sh and the launch key files', () => {
  it('the filter function is in the script and both lists go through it before the archive step', () => {
    expect(FILTER).toContain('grep -v -E')
    const call = SCRIPT.indexOf('exclude_runtime_secrets "${REPOLIST}"')
    const callHome = SCRIPT.indexOf('exclude_runtime_secrets "${HOMELIST}"')
    const check = SCRIPT.indexOf('if [[ ! -s "${REPOLIST}" && ! -s "${HOMELIST}" ]]; then')
    expect(call).toBeGreaterThan(-1)
    expect(callHome).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(Math.max(call, callHome))
  })

  it('drops the runtime-secrets entries of both lists and keeps every other entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-filter-'))
    try {
      const list = join(dir, 'list.txt')
      writeFileSync(list, [
        'store/vault.json',
        'store/runtime-secrets/agent/agent-a.api-key.a1b2c3d4e5f60708',
        'store/runtime-secrets/worker/agent-a-worker.provider.0f0e0d0c0b0a0908',
        'runtime-secrets/agent/x.provider.a1b2c3d4e5f60708',
        'agents/agent-a/runtime-secrets-notes.md',
        'agents/agent-a/memory',
        '',
      ].join('\n'))
      const r = spawnSync('bash', ['-c', `${FILTER}\nexclude_runtime_secrets "$1"`, 'bash', list], { encoding: 'utf-8' })
      expect(r.status, r.stderr).toBe(0)
      expect(readFileSync(list, 'utf-8').split('\n').filter(Boolean)).toEqual([
        'store/vault.json',
        'agents/agent-a/runtime-secrets-notes.md',
        'agents/agent-a/memory',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a filter error stops the backup and leaves the list as it was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-filter-'))
    try {
      const list = join(dir, 'list.txt')
      writeFileSync(list, 'store/vault.json\n')
      // grep exits 2 on a real error (an unreadable file, a full disk); the stub stands in for that.
      const script = `set -euo pipefail\ngrep() { return 2; }\n${FILTER}\nexclude_runtime_secrets "$1"\necho reached`
      const r = spawnSync('bash', ['-c', script, 'bash', list], { encoding: 'utf-8' })
      expect(r.status).not.toBe(0)
      expect(r.stdout).not.toContain('reached')
      expect(readFileSync(list, 'utf-8')).toBe('store/vault.json\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an empty list stays empty and the call does not fail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-filter-'))
    try {
      const list = join(dir, 'empty.txt')
      writeFileSync(list, '')
      const r = spawnSync('bash', ['-c', `${FILTER}\nexclude_runtime_secrets "$1"`, 'bash', list], { encoding: 'utf-8' })
      expect(r.status, r.stderr).toBe(0)
      expect(readFileSync(list, 'utf-8')).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
