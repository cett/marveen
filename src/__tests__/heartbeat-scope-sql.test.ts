// The heartbeat statements and the tenant scope: heartbeatScope appends `AND tenant_id = ?` to the end of a statement, so a
// statement that already ends in ORDER BY, GROUP BY or LIMIT would get the filter after that clause. Every HEARTBEAT_*_SQL
// constant of the module is checked, so a new one cannot slip in.
import { describe, expect, it } from 'vitest'
import * as agents from '../db/agents.js'

const HEARTBEAT_SQL = Object.entries(agents).filter(([name]) => /^HEARTBEAT_.*_SQL$/.test(name)) as Array<[string, string]>

describe('the heartbeat statements take the tenant filter at their end', () => {
  it('there are heartbeat statements to check (the walk is not vacuous)', () => {
    expect(HEARTBEAT_SQL.length).toBeGreaterThan(0)
  })

  for (const [name, sql] of HEARTBEAT_SQL) {
    it(`${name} holds no ORDER BY, GROUP BY or LIMIT (the scope filter would land after it)`, () => {
      expect(sql).not.toMatch(/\bORDER\s+BY\b|\bGROUP\s+BY\b|\bLIMIT\b/i)
    })
  }
})
