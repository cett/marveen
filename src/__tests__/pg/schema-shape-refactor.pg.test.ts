// The schema shape that the SQLite refactor-config file pinned on the SQLite chain, on PostgreSQL: vault_ssh_servers has no legacy
// key columns and keeps its active ones; agent_messages has the thread index (from_agent leading, then to_agent, created_at) and the
// status index. Read from the catalogs of the migrated test database.
import { afterAll, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const made: PgTestDb[] = []
afterAll(async () => { for (const d of made) await d.close() })

async function freshDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  return db
}

async function columnsOf(db: PgTestDb, table: string): Promise<string[]> {
  const r = await db.pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1",
    [table],
  )
  return r.rows.map((x) => x.column_name as string)
}

async function indexDefs(db: PgTestDb, table: string): Promise<Record<string, string>> {
  const r = await db.pool.query('SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1', [table])
  return Object.fromEntries(r.rows.map((x) => [x.indexname as string, x.indexdef as string]))
}

describe('the schema shape of vault_ssh_servers and agent_messages on PostgreSQL', () => {
  it('vault_ssh_servers has none of the legacy key columns', async () => {
    const cols = await columnsOf(await freshDb(), 'vault_ssh_servers')
    for (const dead of ['key_type', 'fingerprint', 'vault_key_id', 'key_expires_at']) {
      expect(cols, `legacy column ${dead} should be absent`).not.toContain(dead)
    }
  })

  it('vault_ssh_servers still has the active columns', async () => {
    const cols = await columnsOf(await freshDb(), 'vault_ssh_servers')
    for (const active of ['id', 'name', 'host', 'port', 'username', 'ssh_key_id', 'description', 'created_at', 'updated_at']) {
      expect(cols, `active column ${active} must be present`).toContain(active)
    }
  })

  it('agent_messages has the thread index with from_agent leading, then to_agent and created_at', async () => {
    const defs = await indexDefs(await freshDb(), 'agent_messages')
    expect(Object.keys(defs)).toContain('idx_agent_messages_thread')
    expect(defs['idx_agent_messages_thread']).toMatch(/\(from_agent, to_agent, created_at\)$/)
  })

  it('the original status index is still present', async () => {
    const defs = await indexDefs(await freshDb(), 'agent_messages')
    expect(Object.keys(defs)).toContain('idx_agent_messages_status')
  })
})
