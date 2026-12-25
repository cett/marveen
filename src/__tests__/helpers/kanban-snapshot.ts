// Every row of every kanban / label / audit table of the test database, for "this request wrote nothing" assertions.
// Each row carries its xmin, so a write that leaves the content as it was shows up too.
import { expect } from 'vitest'
import { dbx } from '../../db.js'

// the tables the callers rely on: an empty or partial table list would make every comparison pass
const MUST_COVER = ['agent_audit_log', 'kanban_card_events', 'kanban_card_labels', 'kanban_cards', 'kanban_comments', 'labels']

export async function kanbanSnapshot(): Promise<string> {
  const tables = (await dbx.all<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() AND (tablename LIKE 'kanban%' OR tablename LIKE '%label%' OR tablename = 'agent_audit_log')",
  )).map((t) => t.name).sort()
  expect(tables).toEqual(expect.arrayContaining(MUST_COVER))
  const out: Array<[string, unknown[]]> = []
  for (const t of tables) {
    out.push([t, await dbx.all(`SELECT t.xmin::text AS xmin, to_jsonb(t)::text AS row FROM ${t} t ORDER BY to_jsonb(t)::text COLLATE "C", t.xmin::text`)])
  }
  return JSON.stringify(out)
}
