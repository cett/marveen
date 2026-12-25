import { describe, it, expect, beforeEach } from 'vitest'
import { createTenant, updateTenant, getTenantForMainAgent, setTenantAgentAvailability, getTenantsForAgent, dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// getTenantForMainAgent/getTenantsForAgent back the Agents screen's tenant
// main-agent badge and tenant visibility chips. Real database so a broken query
// is caught even when route-level tests mock db.js entirely.
//
// Every filter cell has a row of ANOTHER agent or tenant in place: a query that
// drops its filter must return that row and turn the cell red.

useTestDb()

beforeEach(async () => {
  await createTenant('acme', 'Acme')
  await createTenant('other-co', 'Other Co')
})

// updateTenant() also accepts main_agent_id (see 'updateTenant' describe
// block below); these tests predate that and just set the column directly
// to keep getTenantForMainAgent/getTenantsForAgent coverage independent of it.
async function setMainAgent(tenantId: string, agentId: string | null): Promise<void> {
  await dbx.run('UPDATE tenants SET main_agent_id = ? WHERE id = ?', agentId, tenantId)
}

describe('getTenantForMainAgent', () => {
  it('returns undefined when no tenant designates this agent as main', async () => {
    await setMainAgent('other-co', 'agent-other')
    expect(await getTenantForMainAgent('agent-a')).toBeUndefined()
  })

  it('returns the tenant whose main_agent_id matches', async () => {
    await setMainAgent('other-co', 'agent-other')
    await setMainAgent('acme', 'agent-a')
    const tenant = await getTenantForMainAgent('agent-a')
    expect(tenant?.id).toBe('acme')
    expect(tenant?.display_name).toBe('Acme')
  })

  it('does not match a different agent', async () => {
    await setMainAgent('acme', 'agent-a')
    expect(await getTenantForMainAgent('agent-b')).toBeUndefined()
  })

  it('excludes a disabled tenant even if main_agent_id still points at this agent', async () => {
    await setMainAgent('acme', 'agent-a')
    await updateTenant('acme', { disabled: true })
    expect(await getTenantForMainAgent('agent-a')).toBeUndefined()
  })
})

describe('updateTenant main_agent_id patch', () => {
  it('sets main_agent_id via the patch and getTenantForMainAgent then finds it', async () => {
    const updated = await updateTenant('acme', { main_agent_id: 'agent-a' })
    expect(updated?.main_agent_id).toBe('agent-a')
    expect((await getTenantForMainAgent('agent-a'))?.id).toBe('acme')
    const other = await dbx.get<{ main_agent_id: string | null }>("SELECT main_agent_id FROM tenants WHERE id = 'other-co'")
    expect(other?.main_agent_id ?? null).toBeNull()
  })

  it('leaves main_agent_id untouched when the patch omits it', async () => {
    await updateTenant('acme', { main_agent_id: 'agent-a' })
    const updated = await updateTenant('acme', { display_name: 'Acme Renamed' })
    expect(updated?.main_agent_id).toBe('agent-a')
    expect(updated?.display_name).toBe('Acme Renamed')
  })

  it('can combine main_agent_id and display_name in a single patch (install-seed use case)', async () => {
    const updated = await updateTenant('acme', { main_agent_id: 'agent-b', display_name: 'Main fleet' })
    expect(updated?.main_agent_id).toBe('agent-b')
    expect(updated?.display_name).toBe('Main fleet')
  })
})

describe('getTenantsForAgent', () => {
  it('returns an empty list for an agent with no availability rows', async () => {
    await setTenantAgentAvailability('acme', 'agent-b', true)
    expect(await getTenantsForAgent('agent-a')).toEqual([])
  })

  it('returns only the tenant ids this agent is enabled=1 for', async () => {
    await setTenantAgentAvailability('acme', 'agent-a', true)
    await setTenantAgentAvailability('other-co', 'agent-a', true)
    await setTenantAgentAvailability('acme', 'agent-b', false)

    expect((await getTenantsForAgent('agent-a')).sort()).toEqual(['acme', 'other-co'])
    expect(await getTenantsForAgent('agent-b')).toEqual([])
  })
})
