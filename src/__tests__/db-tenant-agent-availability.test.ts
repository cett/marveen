import { describe, it, expect, beforeEach } from 'vitest'
import { createTenant, setTenantAgentAvailability, getEnabledAgentsForTenant } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// Test getEnabledAgentsForTenant against the real exported function with a
// real database, so a broken query (wrong column, wrong enabled filter) is
// caught even when route-level tests mock db.js entirely.

useTestDb()

beforeEach(async () => {
  await createTenant('acme', 'Acme')
  await createTenant('other-co', 'Other Co')
})

describe('getEnabledAgentsForTenant', () => {
  it('returns an empty list for a tenant with no availability rows', async () => {
    expect(await getEnabledAgentsForTenant('acme')).toEqual([])
  })

  it('returns only the enabled=1 agents for the given tenant', async () => {
    await setTenantAgentAvailability('acme', 'agent-a', true)
    await setTenantAgentAvailability('acme', 'agent-b', true)
    await setTenantAgentAvailability('acme', 'agent-c', false)

    expect((await getEnabledAgentsForTenant('acme')).sort()).toEqual(['agent-a', 'agent-b'])
  })

  it('does not leak another tenant\'s enabled agents', async () => {
    await setTenantAgentAvailability('acme', 'agent-a', true)
    await setTenantAgentAvailability('other-co', 'agent-d', true)

    expect(await getEnabledAgentsForTenant('acme')).toEqual(['agent-a'])
    expect(await getEnabledAgentsForTenant('other-co')).toEqual(['agent-d'])
  })

  it('reflects a later disable of a previously-enabled agent', async () => {
    await setTenantAgentAvailability('acme', 'agent-a', true)
    expect(await getEnabledAgentsForTenant('acme')).toEqual(['agent-a'])

    await setTenantAgentAvailability('acme', 'agent-a', false)
    expect(await getEnabledAgentsForTenant('acme')).toEqual([])
  })
})
