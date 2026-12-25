import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { rmSync } from 'node:fs'

// tenant_channel_bindings (migration 0064): which tenant an incoming source belongs to.
// Runs on PostgreSQL (PORTED). deleteTenant also purges the tenant's vault.json entries, so the store directory is a
// throwaway one, set before the first import (STORE_DIR is resolved at import time).
const storeDir = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const dir: string = mkdtempSync(join(tmpdir(), 'db-tenant-bindings-test-'))
  process.env['MARVEEN_STORE_DIR'] = dir
  return dir
})

import * as dbMod from '../db.js'
import { runAs } from '../db/context.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

beforeEach(async () => {
  await dbMod.createTenant('acme', 'Acme')
  await dbMod.createTenant('beta', 'Beta')
})

afterAll(() => {
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(storeDir, { recursive: true, force: true })
})

/** Writes the recorded active context of an agent, replacing an earlier one. */
const putContext = (agent: string, tenant: string, status: string, updatedAt: number = Math.floor(Date.now() / 1000)) =>
  dbx.run(
    `INSERT INTO agent_tenant_context (agent_id, tenant_id, status, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (agent_id) DO UPDATE SET tenant_id = excluded.tenant_id, status = excluded.status, updated_at = excluded.updated_at`,
    agent, tenant, status, updatedAt,
  )

const contextAgents = async () =>
  ((await dbx.all('SELECT agent_id FROM agent_tenant_context ORDER BY agent_id')) as { agent_id: string }[]).map(r => r.agent_id)

const enableAgent = (tenant: string, agent: string) =>
  dbx.run('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, 1)', tenant, agent)

describe('tenant channel bindings', () => {
  it('a source without a binding is not bound and resolves to the default tenant', async () => {
    expect(await dbMod.getChannelBindingTenant('agent-a', 'telegram', '111')).toBeNull()
    expect(await dbMod.resolveSourceTenant('agent-a', 'telegram', '111')).toBe('default')
  })

  it('a bound source resolves to its tenant, per agent and per channel', async () => {
    await dbMod.setChannelBinding('agent-a', 'telegram', '111', 'acme', 'admin')
    expect(await dbMod.resolveSourceTenant('agent-a', 'telegram', '111')).toBe('acme')
    expect(await dbMod.resolveSourceTenant('agent-b', 'telegram', '111')).toBe('default')   // other agent
    expect(await dbMod.resolveSourceTenant('agent-a', 'slack', '111')).toBe('default')      // other channel
    expect(await dbMod.resolveSourceTenant('agent-a', 'telegram', '112')).toBe('default')   // other source
  })

  it('the channel is case-insensitive', async () => {
    await dbMod.setChannelBinding('agent-a', 'Telegram', '111', 'acme', 'admin')
    expect(await dbMod.getChannelBindingTenant('agent-a', 'TELEGRAM', '111')).toBe('acme')
    expect((await dbMod.listChannelBindings())[0].channel).toBe('telegram')
  })

  it('a source belongs to exactly one tenant: re-binding moves it', async () => {
    await dbMod.setChannelBinding('agent-a', 'telegram', '111', 'acme', 'admin')
    const moved = await dbMod.setChannelBinding('agent-a', 'telegram', '111', 'beta', 'admin')
    expect(moved.tenant_id).toBe('beta')
    expect(await dbMod.listChannelBindings()).toHaveLength(1)
    expect(await dbMod.resolveSourceTenant('agent-a', 'telegram', '111')).toBe('beta')
  })

  it('deleting a binding sends the source back to the default tenant', async () => {
    await dbMod.setChannelBinding('agent-a', 'telegram', '111', 'acme', 'admin')
    expect(await dbMod.deleteChannelBinding('agent-a', 'telegram', '111')).toBe(true)
    expect(await dbMod.deleteChannelBinding('agent-a', 'telegram', '111')).toBe(false)
    expect(await dbMod.resolveSourceTenant('agent-a', 'telegram', '111')).toBe('default')
  })

  it('lists filtered by tenant and by agent', async () => {
    await dbMod.setChannelBinding('agent-a', 'telegram', '1', 'acme', 'admin')
    await dbMod.setChannelBinding('agent-a', 'telegram', '2', 'beta', 'admin')
    await dbMod.setChannelBinding('agent-b', 'dashboard', 'u1', 'acme', 'admin')
    expect(await dbMod.listChannelBindings()).toHaveLength(3)
    expect((await dbMod.listChannelBindings({ tenantId: 'acme' })).map(b => b.external_id).sort()).toEqual(['1', 'u1'])
    expect(await dbMod.listChannelBindings({ agentId: 'agent-a' })).toHaveLength(2)
    expect(await dbMod.listChannelBindings({ tenantId: 'acme', agentId: 'agent-b' })).toHaveLength(1)
  })

  it('deleting a tenant removes its bindings and leaves the other tenants\' bindings alone (FK cascade off: the purge itself does it)', async () => {
    // the FK cascade would mask a missing explicit purge
    await testDdl(dbx, 'ALTER TABLE tenant_channel_bindings DROP CONSTRAINT tenant_channel_bindings_tenant_id_fkey')
    await dbMod.setChannelBinding('agent-a', 'telegram', '1', 'acme', 'admin')
    await dbMod.setChannelBinding('agent-a', 'telegram', '2', 'beta', 'admin')
    await putContext('agent-a', 'acme', 'bound')
    await putContext('agent-b', 'beta', 'bound')
    // a tenant delete needs a privileged database context, as the route gives it to a global admin session
    await runAs.admin('tenant-delete-test', () => dbMod.deleteTenant('acme'))
    expect(await dbMod.getChannelBindingTenant('agent-a', 'telegram', '1')).toBeNull()
    expect(await dbMod.getChannelBindingTenant('agent-a', 'telegram', '2')).toBe('beta')
    // an agent's recorded active context must not keep naming a deleted tenant
    expect(await contextAgents()).toEqual(['agent-b'])
  })

  describe('a binding change takes effect at once (the recorded context of the agent is dropped)', () => {
    const seedContext = async () => {
      await putContext('agent-a', 'acme', 'bound')
      await putContext('agent-b', 'acme', 'bound')
    }

    it('re-binding to another tenant and deleting a binding drop that agent\'s context only', async () => {
      await dbMod.setChannelBinding('agent-a', 'telegram', '1', 'acme', 'admin')
      await seedContext()
      await dbMod.setChannelBinding('agent-a', 'telegram', '1', 'beta', 'admin')
      expect(await contextAgents()).toEqual(['agent-b'])
      await seedContext()
      expect(await dbMod.deleteChannelBinding('agent-a', 'telegram', '1')).toBe(true)
      expect(await contextAgents()).toEqual(['agent-b'])
    })

    it('an unchanged re-PUT and a delete of a missing binding leave the context alone', async () => {
      await dbMod.setChannelBinding('agent-a', 'telegram', '1', 'acme', 'admin')
      await seedContext()
      await dbMod.setChannelBinding('agent-a', 'telegram', '1', 'acme', 'admin')
      expect(await dbMod.deleteChannelBinding('agent-a', 'telegram', '999')).toBe(false)
      expect(await contextAgents()).toEqual(['agent-a', 'agent-b'])
    })
  })

  describe('getDelegationTenant: a delegation inherits the tenant of the sender\'s active request', () => {
    it('a bound, fresh context of an agent that serves the tenant is stamped onto the message', async () => {
      await enableAgent('acme', 'agent-a'); await putContext('agent-a', 'acme', 'bound')
      expect(await dbMod.getDelegationTenant('agent-a')).toBe('acme')
      const msg = await dbMod.createAgentMessage('agent-a', 'agent-b', 'do it')
      expect(msg.tenant_id).toBe('acme')
      expect((await dbMod.getAgentMessage(msg.id))?.tenant_id).toBe('acme')
    })

    it('the tenant\'s main agent needs no availability row', async () => {
      await dbx.run("UPDATE tenants SET main_agent_id = 'main-x' WHERE id = 'acme'")
      await putContext('main-x', 'acme', 'bound')
      expect(await dbMod.getDelegationTenant('main-x')).toBe('acme')
    })

    it.each<[string, () => Promise<unknown>]>([
      ['no context row', async () => {}],
      ['status default', () => putContext('agent-a', 'default', 'default')],
      ['status unknown', () => putContext('agent-a', '', 'unknown')],
      ['status conflict', () => putContext('agent-a', '', 'conflict')],
      ['stale context', async () => { await enableAgent('acme', 'agent-a'); await putContext('agent-a', 'acme', 'bound', 1) }],
      ['agent not enabled for the tenant', () => putContext('agent-a', 'acme', 'bound')],
      ['agent disabled for the tenant', async () => { await enableAgent('acme', 'agent-a'); await dbx.run('UPDATE tenant_agent_availability SET enabled = 0'); await putContext('agent-a', 'acme', 'bound') }],
      ['tenant disabled', async () => { await enableAgent('acme', 'agent-a'); await putContext('agent-a', 'acme', 'bound'); await dbx.run("UPDATE tenants SET disabled_at = 5 WHERE id = 'acme'") }],
    ])('%s -> default (least-privileged stamp)', async (_name, arrange) => {
      await arrange()
      expect(await dbMod.getDelegationTenant('agent-a')).toBe('default')
      expect((await dbMod.createAgentMessage('agent-a', 'agent-b', 'x')).tenant_id).toBe('default')
    })

    it('an explicit partner tenant and a federated recipient are left as given', async () => {
      await enableAgent('acme', 'agent-a'); await putContext('agent-a', 'acme', 'bound')
      expect((await dbMod.createAgentMessage('agent-a', 'agent-b', 'x', null, null, 'beta')).tenant_id).toBe('beta')
      expect((await dbMod.createAgentMessage('agent-a', 'peer/agent-z', 'x')).tenant_id).toBe('default')
    })

    it('pinTenant keeps the given tenant even while the sender serves another one (the [Eredmény] notice)', async () => {
      await enableAgent('acme', 'agent-a'); await putContext('agent-a', 'acme', 'bound')
      // inherited: a plain send from a bound agent picks up its current tenant ...
      expect((await dbMod.createAgentMessage('agent-a', 'agent-b', 'x')).tenant_id).toBe('acme')
      // ... a pinned 'default' (reply to a fleet message) does not, and a pinned partner tenant stays as given
      const pinnedDefault = await dbMod.createAgentMessage('agent-a', 'agent-b', 'x', null, null, 'default', null, true)
      expect(pinnedDefault.tenant_id).toBe('default')
      expect((await dbMod.getAgentMessage(pinnedDefault.id))?.tenant_id).toBe('default')
      expect((await dbMod.createAgentMessage('agent-a', 'agent-b', 'x', null, null, 'beta', null, true)).tenant_id).toBe('beta')
    })

    it('a DB error is the default stamp, not a crash', async () => {
      await testDdl(dbx, 'DROP TABLE agent_tenant_context')
      expect(await dbMod.getDelegationTenant('agent-a')).toBe('default')
    })
  })

  describe('disabling drops the affected agent contexts at once', () => {
    const bind = async (...pairs: [string, string][]) => {
      for (const [agent, tenant] of pairs) await putContext(agent, tenant, 'bound')
    }

    it('disabling the agent for a tenant drops that agent\'s context for that tenant only', async () => {
      await bind(['agent-a', 'acme'], ['agent-b', 'acme'], ['agent-c', 'beta'])
      await dbMod.setTenantAgentAvailability('acme', 'agent-a', true)
      expect(await contextAgents()).toEqual(['agent-a', 'agent-b', 'agent-c'])       // enabling changes nothing
      await dbMod.setTenantAgentAvailability('acme', 'agent-a', false)
      expect(await contextAgents()).toEqual(['agent-b', 'agent-c'])
      await dbMod.setTenantAgentAvailability('beta', 'agent-b', false)         // agent-b's context is acme's: untouched
      expect(await contextAgents()).toEqual(['agent-b', 'agent-c'])
    })

    it('disabling a tenant or changing its main agent drops every context of that tenant', async () => {
      await bind(['agent-a', 'acme'], ['agent-b', 'acme'], ['agent-c', 'beta'])
      await dbMod.updateTenant('acme', { display_name: 'Acme 2' })
      expect(await contextAgents()).toEqual(['agent-a', 'agent-b', 'agent-c'])       // unrelated edit
      await dbMod.updateTenant('acme', { main_agent_id: 'agent-a' })
      expect(await contextAgents()).toEqual(['agent-c'])
      await bind(['agent-b', 'beta'])
      await dbMod.updateTenant('beta', { disabled: true })
      expect(await contextAgents()).toEqual([])
    })
  })

  describe('explainServingTenantMiss: why a shared agent has no tenant right now', () => {
    const NOW = 1_800_000_000
    const setContext = (tenant: string, status: string, updatedAt = NOW) => putContext('agent-a', tenant, status, updatedAt)
    const enable = (tenant: string) => enableAgent(tenant, 'agent-a')

    it('names each reason, and agrees with getServingTenant about when there is an answer', async () => {
      const cases: Array<[string, () => Promise<unknown>, string, string | null]> = [
        ['no row', async () => {}, 'no_row', null],
        ['unknown source', () => setContext('', 'unknown'), 'unknown', null],
        ['conflicting sources', () => setContext('', 'conflict'), 'conflict', null],
        ['stale bound context', async () => { await enable('acme'); await setContext('acme', 'bound', NOW - 43201) }, 'stale', null],
        ['stale default context', () => setContext('default', 'default', NOW - 43201), 'stale', null],
        ['bound tenant the agent no longer serves', () => setContext('acme', 'bound'), 'not_serving', null],
        ['fresh bound context', async () => { await enable('acme'); await setContext('acme', 'bound') }, 'fresh', 'acme'],
        ['fresh default context', () => setContext('default', 'default'), 'fresh', 'default'],
      ]
      for (const [name, arrange, reason, serving] of cases) {
        await dbx.run('DELETE FROM agent_tenant_context')
        await dbx.run('DELETE FROM tenant_agent_availability')
        await arrange()
        expect([name, await dbMod.explainServingTenantMiss('agent-a', NOW)]).toEqual([name, reason])
        expect([name, await dbMod.getServingTenant('agent-a', NOW)]).toEqual([name, serving])
      }
    })
  })
})
