// The tenant of the coordinator's handoff row is the NAMED default-tenant constant (db/tenant-channel-bindings.ts
// UNBOUND_SOURCE_TENANT), not a literal that happens to equal it. The constant is replaced here by another value: a handoff row
// that still says 'default' proves the module hard-codes the tenant instead of using the one definition.
//
// Privacy: neutral fixtures only.
import { describe, it, expect, vi } from 'vitest'

vi.mock('../db/tenant-channel-bindings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/tenant-channel-bindings.js')>()),
  UNBOUND_SOURCE_TENANT: 'owner-tenant-x',
}))

import { dbx } from '../db.js'
import { createHandoffMessage, HANDOFF_TENANT } from '../channel-coordinator/ingest.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

describe('the handoff tenant comes from the one definition', () => {
  it('follows UNBOUND_SOURCE_TENANT (a hard-coded literal would still say default)', async () => {
    expect(HANDOFF_TENANT).toBe('owner-tenant-x')
    const id = await createHandoffMessage('body')
    expect(await dbx.get('SELECT tenant_id FROM agent_messages WHERE id = ?', id)).toEqual({ tenant_id: 'owner-tenant-x' })
  })
})
