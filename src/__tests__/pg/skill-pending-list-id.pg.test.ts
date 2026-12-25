// The pending-revision list carries the revision id, and the id from the list is the one the decide call takes
// (the Skills page approval list posts to /api/skills/sql/revisions/<id>/decide with it). On PostgreSQL the id comes
// through the int8 parser: a JS number, never text. Neutral fixtures (tenant-a, user-a, admin-b). `npm run test:pg`.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { dbx, useDbxBackend as setBackend } from '../../db/facade.js'
import { runAs } from '../../db/context.js'
import { decideSkillRevision, getRevisionDetail, listPendingRevisions, submitPendingRevision } from '../../db/skill-revisions.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const SKILL = 'skill-pending-id'
const SUBMITTER = { kind: 'human', id: 'user-a' } as const
const DECIDER = { kind: 'human', id: 'admin-b' } as const
const PROPOSED = '---\nname: skill-pending-id\ndescription: proposed\n---\n# v1\n'

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx(), 'pg') // the facade runs as the app role: row-level security binds every call
})
afterAll(async () => {
  setBackend(null)
  await db.close()
})
beforeEach(async () => {
  await db.pool.query('DELETE FROM skill_revision_files WHERE revision_id IN (SELECT id FROM skill_revisions WHERE skill_id = $1)', [SKILL])
  await db.pool.query('DELETE FROM skill_revisions WHERE skill_id = $1', [SKILL])
  await db.pool.query('DELETE FROM skills WHERE id = $1', [SKILL])
  await db.pool.query(
    'INSERT INTO tenants (id, display_name, created_at) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING',
    ['tenant-a', 'Tenant A'],
  )
  await db.pool.query(
    "INSERT INTO skills (id, name, content, tenant_id, is_global, status) VALUES ($1, $1, '# v0\n', 'tenant-a', 0, 'live')",
    [SKILL],
  )
})

describe('the pending list hands out the revision id the decide call needs', () => {
  it('the id from the list is a number, the same row as the proposal, and the decide call takes it', async () => {
    await runAs.admin('pending-list-id-test', async () => {
      const { revision } = await dbx.tx((tx) =>
        submitPendingRevision(tx, {
          skill: { id: SKILL, tenant_id: 'tenant-a' }, action: 'modify', content: PROPOSED, files: [],
          actor: SUBMITTER, touchesPrivilege: false,
        }))
      const listed = (await listPendingRevisions(SKILL)).find((r) => r.skill_id === SKILL)
      expect(listed).toBeDefined()
      expect(typeof listed!.id).toBe('number')
      expect(listed!.id).toBe(revision.id)

      const detail = await getRevisionDetail(listed!.id)
      expect(detail?.content).toBe(PROPOSED)

      const decided = await decideSkillRevision(listed!.id, 'activate', DECIDER)
      expect(decided.outcome).toBe('activated')
      expect((await listPendingRevisions(SKILL)).some((r) => r.id === listed!.id)).toBe(false)
    })
  })
})
