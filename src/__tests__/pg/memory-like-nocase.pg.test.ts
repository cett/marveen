// The memory LIKE fallbacks on PostgreSQL are case-insensitive: searchMemoriesLikeForAgent and searchMemoriesLike (src/db/memory.ts)
// use likeNoCase, the same fold the workspace, agents, kanban and vault readers use. A row whose content is 'Postgres tanulas'
// is found by a lower-case and an upper-case query. Mutant: the pre-fix plain content LIKE on PostgreSQL is case-sensitive, the
// cells find zero rows and are red. Neutral fixtures only (agent-a, fixture-chat).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { rmSync } from 'node:fs'

const { STORE } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync: mk } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: tmp } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: j } = require('node:path')
  return { STORE: mk(j(tmp(), 'pg-memory-like-nocase-')) as string }
})

vi.mock('../../config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), STORE_DIR: STORE }))

import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { runAs } from '../../db/context.js'
import { dbx } from '../../db/facade.js'
import { initDatabaseAsync, closePgBackend } from '../../db.js'
import { searchMemoriesLike, searchMemoriesLikeForAgent } from '../../db/memory.js'

let db: PgTestDb
const SEEDED_AT = 1700000000

beforeAll(async () => {
  db = await createPgTestDb()
  process.env.MARVEEN_PG_URL = db.appUrl
  expect(await initDatabaseAsync()).toBe('pg')
  await runAs.system('memory-like-nocase-seed', async () => {
    await dbx.run(
      "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, keywords) VALUES (?, ?, 'semantic', ?, ?, 'agent-a', 'warm', ?)",
      'fixture-chat', 'Postgres tanulas', SEEDED_AT, SEEDED_AT, 'tanulas',
    )
  })
}, 60000)

describe('the keywords side and the tenant branch of the agent LIKE fallback', () => {
  beforeAll(async () => {
    await runAs.system('memory-like-nocase-keywords-seed', async () => {
      // a row the query matches through its keywords only (the content has no such word)
      await dbx.run(
        "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, keywords) VALUES (?, ?, 'semantic', ?, ?, 'agent-a', 'warm', ?)",
        'fixture-chat', 'Egyeb szoveg', SEEDED_AT, SEEDED_AT, 'Kulcsszo',
      )
      // the same content word in a second tenant, to see the tenant branch
      await dbx.run("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-other', 'Other tenant', 1) ON CONFLICT DO NOTHING")
      await dbx.run(
        "INSERT INTO memories (chat_id, content, sector, created_at, accessed_at, agent_id, category, keywords, tenant_id) VALUES (?, ?, 'semantic', ?, ?, 'agent-a', 'warm', ?, 'tenant-other')",
        'fixture-chat', 'Postgres masik', SEEDED_AT, SEEDED_AT, 'masik',
      )
    })
  })

  it('a query that only the keywords hold finds the row through its keywords, in any case', async () => {
    await runAs.system('memory-like-nocase-keywords-read', async () => {
      const lower = await searchMemoriesLikeForAgent('agent-a', 'kulcsszo', 10)
      expect(lower.map((r) => r.content)).toContain('Egyeb szoveg')
      const upper = await searchMemoriesLikeForAgent('agent-a', 'KULCSSZO', 10)
      expect(upper.map((r) => r.content)).toContain('Egyeb szoveg')
    })
  })

  it('the tenant argument narrows the agent search: the default tenant does not see the other tenant\'s row, and the other tenant sees only its own', async () => {
    await runAs.system('memory-like-nocase-tenant-read', async () => {
      const dflt = (await searchMemoriesLikeForAgent('agent-a', 'postgres', 10, 'default')).map((r) => r.content)
      expect(dflt).toContain('Postgres tanulas')
      expect(dflt).not.toContain('Postgres masik')
      const other = (await searchMemoriesLikeForAgent('agent-a', 'postgres', 10, 'tenant-other')).map((r) => r.content)
      expect(other).toContain('Postgres masik')
      expect(other).not.toContain('Postgres tanulas')
    })
  })
})

afterAll(async () => {
  await closePgBackend()
  delete process.env.MARVEEN_PG_URL
  await db?.close()
  rmSync(STORE, { recursive: true, force: true })
})

describe('the memory LIKE fallbacks on PostgreSQL ignore ASCII case', () => {
  it('searchMemoriesLikeForAgent finds the seeded content with a lower-case query', async () => {
    await runAs.system('memory-like-nocase-read', async () => {
      const rows = await searchMemoriesLikeForAgent('agent-a', 'postgres', 10)
      expect(rows.map((r) => r.content)).toContain('Postgres tanulas')
    })
  })

  it('searchMemoriesLikeForAgent finds the seeded content with an upper-case query', async () => {
    await runAs.system('memory-like-nocase-read', async () => {
      const rows = await searchMemoriesLikeForAgent('agent-a', 'POSTGRES', 10)
      expect(rows.map((r) => r.content)).toContain('Postgres tanulas')
    })
  })

  it('searchMemoriesLike (unscoped) finds the seeded content with a lower-case query', async () => {
    await runAs.system('memory-like-nocase-read', async () => {
      const rows = await searchMemoriesLike('postgres', 10)
      expect(rows.map((r) => r.content)).toContain('Postgres tanulas')
    })
  })

  it('searchMemoriesLike (unscoped) finds the seeded content with an upper-case query', async () => {
    await runAs.system('memory-like-nocase-read', async () => {
      const rows = await searchMemoriesLike('POSTGRES', 10)
      expect(rows.map((r) => r.content)).toContain('Postgres tanulas')
    })
  })
})
