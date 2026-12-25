// A db layer that holds nothing and fails every call, for a test that runs without a database on purpose.
//
// Code under test often swallows a database error and falls back to a default, so such a test can be green while it
// depends on the database. Recording the calls makes the dependency visible: the test states which calls it expects,
// and a new one turns it red. The raw SQLite handle is not opened either, so a read through it throws too.
import { useDbxBackend } from '../../db/facade.js'
import type { Dbx } from '../../db.js'

/** Point `dbx` at the failing backend. Returns the list it appends each call to (`<method> <sql>`, or `tx`). */
export function useDeadDb(): string[] {
  const calls: string[] = []
  const fail = (call: string): Promise<never> => {
    calls.push(call)
    return Promise.reject(new Error('this test runs without a database'))
  }
  const dead: Dbx = {
    get: (sql) => fail(`get ${sql}`),
    all: (sql) => fail(`all ${sql}`),
    run: (sql) => fail(`run ${sql}`),
    exec: (sql) => fail(`exec ${sql}`),
    tx: () => fail('tx'),
  }
  useDbxBackend(dead)
  return calls
}
