// The repair of missing search vectors (scripts/pg-embeddings-backfill.ts, src/db/embeddings-backfill.ts): the side tables of
// memories and workspace docs are filled from their blobs, the artifacts are re-embedded, a row the embedder does not answer
// for stays pending, and a second run embeds nothing. The command cells run the script as a child process with the app role,
// so they are the guard of the job's own system context: without it row-level security shows the run no row.
// PostgreSQL only (PORTED list): the module run, as the admin and as the app role.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runEmbeddingsStage } from '../db/embeddings-backfill.js'
import { EMBEDDING_DIM, floatsToBlob } from '../db/vector.js'
import { PG_TEST_APP_ROLE, PG_TEST_OWNER_ROLE, pgTestRoleUrl } from './helpers/pg-test-db.js'
import { testDdl, useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const repo = fileURLToPath(new URL('../../', import.meta.url))
const tsx = join(repo, 'node_modules', '.bin', 'tsx')
const runner = join(repo, 'scripts', 'with-config.ts')

interface CliReport {
  memory: { embedded: number; skipped: number; batches: number }
  workspace_doc: { embedded: number; skipped: number; batches: number }
  artifacts: { embedded: number; pending: number; skipped: number; batches: number }
}

const GOOD_VEC = (): number[] => Array.from({ length: EMBEDDING_DIM }, (_, i) => Math.sin(i + 1) * 0.5)

/** Two memories and one text doc with a valid blob, one memory with a blob that is not an embedding, one binary doc (not
 * selected), and two artifacts without a side row: one the embedder answers for, one it does not (its text holds FAIL). */
async function seed(): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  const good = floatsToBlob(GOOD_VEC())
  const memory = `INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, tenant_id, embedding_blob)
                  VALUES ('chat-st', ?, 'semantic', ?, ?, 'agent-st', 'warm', 'default', ?)`
  for (const content of ['memory-a', 'memory-b']) await dbx.run(memory, content, now, now, good)
  await dbx.run(memory, 'memory-bad', now, now, Buffer.alloc(8))
  for (const [id, type] of [['doc-text', 'text'], ['doc-binary', 'binary']]) {
    await dbx.run(
      "INSERT INTO workspace_docs (id, agent_id, tenant_id, title, content, content_type, embedding_blob) VALUES (?, 'agent-st', 'default', 't', 'body', ?, ?)",
      id, type, good,
    )
  }
  for (const [id, title, meta] of [['art-ok', 'Quarterly plan', '{"kind":"plan"}'], ['art-fail', 'FAIL minutes', '{}']]) {
    await dbx.run(
      "INSERT INTO artifacts (id, agent_id, title, kind, mime, content, meta, tenant_id) VALUES (?, 'agent-st', ?, 'text', 'text/plain', ?, ?, 'default')",
      id, title, Buffer.from('body'), meta,
    )
  }
}

async function sideCounts(): Promise<{ memory: number; doc: number; artifact: number }> {
  const count = async (sql: string): Promise<number> => Number((await dbx.get<{ n: number | string }>(sql))!.n)
  return {
    memory: await count('SELECT count(*) AS n FROM memory_embeddings'),
    doc: await count('SELECT count(*) AS n FROM workspace_doc_embeddings'),
    artifact: await count('SELECT count(*) AS n FROM artifact_embeddings'),
  }
}

/** The embedder spy: every call is counted. It answers for every prompt except one that holds FAIL (an empty answer, which the
 * re-embed counts as pending), until `answerFail` is set. The memory and doc backfill never calls it: they read the blobs. */
let embedCalls = 0
let answerFail = false
function stubEmbedder(): void {
  embedCalls = 0
  answerFail = false
  vi.stubGlobal('fetch', vi.fn((_url: string, init: { body: string }) => {
    embedCalls++
    const prompt = (JSON.parse(init.body) as { prompt: string }).prompt
    const body = prompt.includes('FAIL') && !answerFail ? {} : { embedding: GOOD_VEC() }
    return Promise.resolve({ json: () => Promise.resolve(body) })
  }))
}

/** The URL of this cell's own database for one of the harness roles. */
async function roleUrl(role: string): Promise<string> {
  const name = (await dbx.get<{ name: string }>('SELECT current_database() AS name'))!.name
  return pgTestRoleUrl(process.env['MARVEEN_PG_TEST_URL']!, name, role)
}

let envDir: string | undefined

afterEach(() => {
  vi.unstubAllGlobals()
  if (envDir) rmSync(envDir, { recursive: true, force: true })
  envDir = undefined
})

/**
 * Run the command through the config runner, as the operator does. The embedder address is a closed port: the config reads
 * OLLAMA_URL from the .env file of CLAUDECLAW_ENV_DIR (not from the process env), so the child gets a directory of its own
 * holding that one line, and reaches neither a local Ollama nor the .env of the install.
 */
function command(pgUrl: string, args: string[] = []): { status: number | null; stdout: string; stderr: string } {
  if (envDir === undefined) {
    envDir = mkdtempSync(join(tmpdir(), 'pg-emb-'))
    writeFileSync(join(envDir, '.env'), 'OLLAMA_URL=http://127.0.0.1:9\n')
  }
  // no LOG_TO_STDERR here: the runner sets it, so the operator's command is the one under test
  return spawnSync(tsx, [runner, 'pg-embeddings-backfill', ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, CLAUDECLAW_ENV_DIR: envDir, MARVEEN_PG_URL: pgUrl },
  })
}

describe('the backfill: the side tables fill from the blobs, the artifacts are re-embedded, a second run embeds nothing', () => {
  it('first run embeds the valid rows, counts the bad blob as skipped and the unanswered artifact as pending; the second run embeds nothing', async () => {
    await seed()
    stubEmbedder()
    // no insert attempt counter: PostgreSQL refuses ON CONFLICT on a table with a rule, and the backfill refuses a trigger. The
    // NOT EXISTS guard is checked by the counts and by the embedder calls of each run below.

    const first = await runEmbeddingsStage()
    expect(first.memory).toEqual({ embedded: 2, skipped: 1, batches: 1 })
    expect(first.workspace_doc).toEqual({ embedded: 1, skipped: 0, batches: 1 })
    expect(first.artifacts).toEqual({ embedded: 1, pending: 1, skipped: 0, batches: 1 })
    // the binary doc has no side row on either write path: it is not selected, so it is not in the count
    expect(await sideCounts()).toEqual({ memory: 2, doc: 1, artifact: 1 })
    // the embedder is asked once per artifact that has no side row: the ok one and the FAIL one
    expect(embedCalls).toBe(2)

    const second = await runEmbeddingsStage()
    // the bad blob and the unanswered artifact have no side row, so they are read and counted again; nothing is embedded
    expect(second.memory).toEqual({ embedded: 0, skipped: 1, batches: 1 })
    expect(second.workspace_doc).toEqual({ embedded: 0, skipped: 0, batches: 0 })
    expect(second.artifacts).toEqual({ embedded: 0, pending: 1, skipped: 0, batches: 1 })
    expect(await sideCounts()).toEqual({ memory: 2, doc: 1, artifact: 1 })
    // the embedder is asked only for the pending artifact
    expect(embedCalls).toBe(3)

    // the embedder answers now: the pending artifact gets its vector, and once every artifact has one, a run asks nothing
    answerFail = true
    const third = await runEmbeddingsStage()
    expect(third.artifacts).toEqual({ embedded: 1, pending: 0, skipped: 0, batches: 1 })
    expect(embedCalls).toBe(4)
    expect(await sideCounts()).toEqual({ memory: 2, doc: 1, artifact: 2 })

    const fourth = await runEmbeddingsStage()
    expect(fourth.memory).toEqual({ embedded: 0, skipped: 1, batches: 1 })
    expect(fourth.artifacts).toEqual({ embedded: 0, pending: 0, skipped: 0, batches: 0 })
    expect(embedCalls).toBe(4)
  })

  it('the command boots the app role, prints the counts and exits 0 with the embedder unreachable (artifacts pending)', async () => {
    await seed()
    const url = await roleUrl(PG_TEST_APP_ROLE)

    const first = command(url)
    expect(first.status, first.stderr).toBe(0)
    const report = JSON.parse(first.stdout) as CliReport
    expect(report.memory).toEqual({ embedded: 2, skipped: 1, batches: 1 })
    expect(report.workspace_doc).toEqual({ embedded: 1, skipped: 0, batches: 1 })
    expect(report.artifacts).toEqual({ embedded: 0, pending: 2, skipped: 0, batches: 1 })
    expect(await sideCounts()).toEqual({ memory: 2, doc: 1, artifact: 0 })

    const second = command(url)
    expect(second.status, second.stderr).toBe(0)
    const again = JSON.parse(second.stdout) as CliReport
    expect(again.memory.embedded).toBe(0)
    expect(again.workspace_doc.embedded).toBe(0)
  }, 180000)

  it('any argument is refused with the usage line: exit 2, nothing written (a wished-for dry run does not start a run that writes)', async () => {
    await seed()
    const r = command(await roleUrl(PG_TEST_APP_ROLE), ['--dry-run'])
    expect(r.status, r.stderr).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('usage: pg-embeddings-backfill.ts')
    expect(await sideCounts()).toEqual({ memory: 0, doc: 0, artifact: 0 })
  }, 180000)
})

describe('the side tables carry no user trigger: the backfill refuses by name, before any write', () => {
  it('a user trigger on a side table: the run stops, names the table and the trigger, and writes no side row', async () => {
    await seed()
    stubEmbedder()
    await testDdl(dbx, 'CREATE FUNCTION noop_side() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$')
    await testDdl(dbx, 'CREATE TRIGGER noop_side BEFORE INSERT ON memory_embeddings FOR EACH ROW EXECUTE FUNCTION noop_side()')
    await expect(runEmbeddingsStage()).rejects.toThrow(/memory_embeddings has user trigger noop_side/)
    expect(await sideCounts()).toEqual({ memory: 0, doc: 0, artifact: 0 })
  })
})

describe('the command on a failed boot: exit 2, one line led by the command name, the password of the URL in neither stream, nothing written', () => {
  it('the operator points it at the OWNER url instead of the app url: the boot refuses the role, the config runner passes the snapshot read first', async () => {
    await seed()
    // The owner role owns the tables, which the boot refuses for a serving role. The snapshot read (the runner's own first step)
    // works with it, so the failure is the command's own, redacting exit.
    const ownerUrl = await roleUrl(PG_TEST_OWNER_ROLE)
    const password = new URL(ownerUrl).password
    expect(password).not.toBe('')
    const r = command(ownerUrl)
    expect(r.status, r.stderr).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(/^embeddings: /m)
    expect(r.stderr).not.toMatch(/with-config:/)
    expect(r.stdout + r.stderr).not.toContain(password)
    expect(await sideCounts()).toEqual({ memory: 0, doc: 0, artifact: 0 })
  }, 180000)
})
