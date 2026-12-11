// scripts/eval/recall-eval.ts snapshot --rerank on|off pins a flag in the eval COPY's system_config. When the copy is
// missing (a prepared eval dir whose claudeclaw.db is gone, or the SQLite archive deleted), it must fail and must NOT
// create an empty claudeclaw.db in its place: that file would look like a prepared copy to the next run.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'recall-eval-guard-'))
  // a prepared eval dir WITHOUT the copy: marker, meta, queries and embeddings are there
  writeFileSync(join(dir, '.eval-snapshot'), 'eval snapshot copy: safe to initialise/migrate\n')
  writeFileSync(join(dir, 'eval-meta.json'), JSON.stringify({ frozenNowSec: 1_800_000_000 }))
  writeFileSync(join(dir, 'recall-queries.json'), JSON.stringify({ seed: 1, cases: [] }))
  writeFileSync(join(dir, 'query-embeddings.json'), JSON.stringify({}))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function snapshot(rerank: string) {
  return new Promise<{ status: number | null; stderr: string }>((resolve) => {
    const p = spawn(TSX, ['scripts/eval/recall-eval.ts', 'snapshot', '--dir', dir, '--rerank', rerank], {
      cwd: ROOT,
      env: { ...process.env, MARVEEN_STORE_DIR: dir },
    })
    let stderr = ''
    p.stderr.on('data', (d) => { stderr += d })
    p.on('close', (status) => resolve({ status, stderr }))
  })
}

describe('snapshot --rerank on a prepared dir without its copy', () => {
  for (const mode of ['on', 'off']) {
    it(`--rerank ${mode} fails and creates no claudeclaw.db`, async () => {
      const r = await snapshot(mode)
      expect(r.status).not.toBe(0)
      expect(existsSync(join(dir, 'claudeclaw.db')), `files now: ${readdirSync(dir).join(', ')}`).toBe(false)
    }, 60_000)
  }
})
