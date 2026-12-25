// The revision detail the approval list reads (GET /api/skills/sql/revisions/<id>) on PostgreSQL: the proposal, the live
// text, description and companion files. A proposal that leaves a live companion file out shows it as a live file the
// activation deletes. An agent token gets 403 and no live state. Read only. Neutral fixtures (tenant-a, user-a).
import { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbx, useDbxBackend as setBackend } from '../../db/facade.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { runAs } from '../../db/context.js'
import { submitPendingRevision } from '../../db/skill-revisions.js'
import { createSkill, setSkillContent } from '../../db/tasks.js'
import { reviewChanges, frontmatterDescriptionOf } from '../../../web/modules/skill-review.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import type { RouteContext } from '../../web/routes/types.js'

vi.mock('../../web/skill-regen.js', () => ({
  regenSingleSkillFile: vi.fn().mockResolvedValue({ skipped: true, reason: null }),
  removeGeneratedSkillFile: vi.fn().mockResolvedValue({ removed: true, reason: null }),
  removeGeneratedCompanionFile: vi.fn().mockResolvedValue(undefined),
}))

import { tryHandleSkills } from '../../web/routes/skills.js'
import { normalizePath } from '../../web/routes/versioning.js'

const SKILL = 'skill-review-detail'
const LIVE_SCRIPT = Buffer.from('echo hi\n')
const SUBMITTER = { kind: 'human', id: 'user-a' } as const

let db: PgTestDb
let revisionId = 0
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
  await db.pool.query('DELETE FROM skill_files WHERE skill_id = $1', [SKILL])
  await db.pool.query('DELETE FROM skills WHERE id = $1', [SKILL])
  await db.pool.query('INSERT INTO tenants (id, display_name, created_at) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING', ['tenant-a', 'Tenant A'])
  await db.pool.query(
    "INSERT INTO skills (id, name, description, content, tenant_id, is_global, status) VALUES ($1, $1, 'live description', '# v0\n', 'tenant-a', 0, 'live')",
    [SKILL],
  )
  await db.pool.query('INSERT INTO skill_files (skill_id, rel_path, content, mode) VALUES ($1, $2, $3, $4)', [SKILL, 'run.sh', LIVE_SCRIPT, 0o755])
  // a proposal that keeps the text and drops the companion file: the complete proposed file set is empty
  const { revision } = await runAs.admin('skill-review-detail-test', () => dbx.tx((tx) => submitPendingRevision(tx, {
    skill: { id: SKILL, tenant_id: 'tenant-a' }, action: 'modify', content: '# v0\n', files: [],
    actor: SUBMITTER, touchesPrivilege: false,
  })))
  revisionId = revision.id
})

interface Who { role: string; tenantId: string; kind: 'token' | 'session'; tokenAgentId?: string }
const ADMIN_SESSION: Who = { role: 'admin', tenantId: 'tenant-a', kind: 'session' }
const AGENT_TOKEN: Who = { role: 'fleet_agent', tenantId: 'tenant-a', kind: 'token', tokenAgentId: 'agent-a' }

/** The route in the context the web server gives: the status and the JSON body. */
async function getDetail(id: number, who: Who): Promise<{ status: number; body: Record<string, any> }> {
  const req = Object.assign(Readable.from([]), { method: 'GET', headers: {} as Record<string, string> })
  const out = { status: 200, body: {} as Record<string, any> }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = { raw: String(b) } } },
    setHeader() {}, headersSent: false,
  } as never
  const url = new URL(`http://localhost:3420/api/skills/sql/revisions/${id}`)
  const { path } = normalizePath(url.pathname)
  const ctx = {
    req, res, path, method: 'GET', url, role: who.role, tenantId: who.tenantId, tokenAgentId: who.tokenAgentId, agentId: who.tokenAgentId,
    auth: who.kind === 'token' ? { kind: 'token', tokenName: 'probe' } : { kind: 'session', user: 'user-a' },
  } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: who.role, agentId: who.role === 'fleet_agent' ? who.tokenAgentId : undefined, tenantId: who.tenantId },
      () => tryHandleSkills(ctx))
  } catch (err) {
    if (!answerRlsRefusal(err, res, 'GET', path)) throw err
  }
  return out
}

describe('the revision detail shows the live state a removal would delete', () => {
  it('an admin session gets the proposal, the live description and the live companion file the proposal removes', async () => {
    const r = await getDetail(revisionId, ADMIN_SESSION)
    expect(r.status).toBe(200)
    expect(r.body.revision.files).toEqual([])
    expect(r.body.current_description).toBe('live description')
    expect(r.body.current_files).toEqual([
      { rel_path: 'run.sh', mode: 0o755, content_base64: LIVE_SCRIPT.toString('base64') },
    ])
  })

  it('the live file arrives as a number mode and base64 bytes (the page compares them as they are)', async () => {
    const r = await getDetail(revisionId, ADMIN_SESSION)
    expect(typeof r.body.current_files[0].mode).toBe('number')
    expect(Buffer.from(r.body.current_files[0].content_base64, 'base64').toString()).toBe('echo hi\n')
  })
})

describe('a proposed NEW skill shows no live state, so the proposal is not compared with itself', () => {
  // the real writer (createSkill with the privilege gate): its placeholder row already holds the proposed text and description
  const NEW = 'skill-review-new'
  const NEW_CONTENT = '---\nname: skill-review-new\nallowed-tools: Bash\n---\n# proposed text\n'
  let newRevisionId = 0
  beforeEach(async () => {
    await db.pool.query('DELETE FROM skill_revision_files WHERE revision_id IN (SELECT id FROM skill_revisions WHERE skill_id = $1)', [NEW])
    await db.pool.query('DELETE FROM skill_revisions WHERE skill_id = $1', [NEW])
    await db.pool.query('DELETE FROM skills WHERE id = $1', [NEW])
    const out = await runAs.admin('skill-review-detail-new', () => createSkill(
      { id: NEW, name: NEW, description: 'proposed description', content: NEW_CONTENT, tenant_id: 'tenant-a', is_global: false },
      SUBMITTER, {}, { gatePrivilege: true }))
    if (out.outcome !== 'pending') throw new Error('the privilege gate should hold a new skill that sets allowed-tools')
    newRevisionId = out.revision.id
  })

  it('the detail carries the proposal and no live text, description or companion file', async () => {
    const r = await getDetail(newRevisionId, ADMIN_SESSION)
    expect(r.status).toBe(200)
    expect(r.body.revision.action).toBe('create')
    expect(r.body.current_content).toBeNull()
    expect(r.body.current_description).toBeNull()
    expect(r.body.current_files).toEqual([])
  })
})

describe('a text-only change of a skill with a companion file removes no file on the screen', () => {
  // the real text writer (setSkillContent with the privilege gate): the proposal carries the live file set with it
  const TEXT = 'skill-review-text'
  const LIVE = '---\ndescription: live description\n---\n# v0\n'
  const PROPOSED = '---\ndescription: live description\nallowed-tools: Bash\n---\n# v1\n'
  beforeEach(async () => {
    await db.pool.query('DELETE FROM skill_revision_files WHERE revision_id IN (SELECT id FROM skill_revisions WHERE skill_id = $1)', [TEXT])
    await db.pool.query('DELETE FROM skill_revisions WHERE skill_id = $1', [TEXT])
    await db.pool.query('DELETE FROM skill_files WHERE skill_id = $1', [TEXT])
    await db.pool.query('DELETE FROM skills WHERE id = $1', [TEXT])
    await db.pool.query(
      "INSERT INTO skills (id, name, description, content, tenant_id, is_global, status) VALUES ($1, $1, 'live description', $2, 'tenant-a', 0, 'live')",
      [TEXT, LIVE],
    )
    await db.pool.query('INSERT INTO skill_files (skill_id, rel_path, content, mode) VALUES ($1, $2, $3, $4)', [TEXT, 'run.sh', LIVE_SCRIPT, 0o755])
  })

  it('the comparison the page makes finds no removed file, and only the text differs', async () => {
    const out = await runAs.admin('skill-review-detail-text', () => setSkillContent(
      TEXT, PROPOSED, Math.floor(Date.now() / 1000), SUBMITTER, {}, { gatePrivilege: true }))
    if (out.outcome !== 'pending') throw new Error('the privilege gate should hold a text change that sets allowed-tools')
    const r = await getDetail(out.revision.id, ADMIN_SESSION)
    expect(r.status).toBe(200)
    expect(r.body.revision.action).toBe('modify')
    expect(r.body.revision.files.map((f: { rel_path: string }) => f.rel_path)).toEqual(['run.sh'])
    const changes = reviewChanges({
      before: r.body.current_content,
      after: r.body.revision.content,
      files: r.body.revision.files,
      liveFiles: r.body.current_files,
      currentDescription: r.body.current_description,
      proposedDescription: r.body.revision.proposed_description ?? frontmatterDescriptionOf(r.body.revision.content),
    })
    expect(changes.files.removed).toEqual([])
    expect(changes.fileCount).toBe(0)
    expect(changes.textChanged).toBe(true)
    expect(changes.descriptionChanged).toBe(false)
  })
})

describe('the detail is for the admin dashboard session only', () => {
  it('an agent token gets 403 and no live state', async () => {
    const r = await getDetail(revisionId, AGENT_TOKEN)
    expect(r.status).toBe(403)
    expect(r.body.current_files).toBeUndefined()
    expect(r.body.current_description).toBeUndefined()
    expect(r.body.revision).toBeUndefined()
  })
})
