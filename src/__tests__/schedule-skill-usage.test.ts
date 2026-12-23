// A delivered scheduled task whose name is a skill of the agent writes one skill_usage row with source 'schedule'.
// The real fire path (runScheduledTaskNow -> attemptFireTask) and the real database; only tmux, Telegram, the task
// list and the author check are stand-ins. PostgreSQL only (helpers/pg-modules.ts), so the row is written through
// row-level security in the app-role run too.
//
// Privacy: neutral fixtures only (agent-a, agent-b, tenant-a, tenant-b, skill-*).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import { createTenant, setTenantAgentAvailability, getSkillUsageSummary } from '../db.js'
import { logger } from '../logger.js'
import { runAsRequest } from '../db/background-jobs.js'
import { runScheduledTaskNow } from '../web/schedule-runner.js'

const state = vi.hoisted(() => ({
  root: '',
  tasks: [] as unknown[],
  ready: true,
  sendResult: 'sent' as string,
}))

vi.mock('../web/agent-config.js', async (importActual) => ({
  ...(await importActual<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(state.root, 'agents', name),
}))

vi.mock('../web/scheduled-tasks-io.js', async (importActual) => ({
  ...(await importActual<typeof import('../web/scheduled-tasks-io.js')>()),
  listScheduledTasks: () => Promise.resolve(state.tasks),
}))

vi.mock('../web/schedule-author.js', async (importActual) => ({
  ...(await importActual<typeof import('../web/schedule-author.js')>()),
  createAuthorChecker: () => () => Promise.resolve('ok'),
}))

vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isAgentRunning: () => true,
  isSessionReadyForPrompt: () => Promise.resolve(state.ready),
  sendPromptToSession: vi.fn(() => Promise.resolve(state.sendResult)),
  startAgentProcess: vi.fn(() => ({ ok: false, error: 'tmux unavailable' })),
  sessionExistsOnHost: () => true,
  capturePane: () => null,
  sendEnterToSession: vi.fn(),
  clearStaleParkedInput: vi.fn(() => Promise.resolve(true)),
}))

vi.mock('../web/telegram.js', () => ({
  sendTelegramMessage: vi.fn(() => Promise.resolve()),
  sendTelegramPhoto: vi.fn(() => Promise.resolve()),
}))

const { dbx } = useTestDb()

state.root = mkdtempSync(join(tmpdir(), 'schedule-skill-usage-'))

function writeSkill(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: fixture\ndescription: fixture\n---\n')
}

writeSkill(join(state.root, 'home', '.claude', 'skills', 'skill-global'))
writeSkill(join(state.root, 'agents', 'agent-a', '.claude', 'skills', 'skill-local'))
writeSkill(join(state.root, 'agents', 'agent-b', '.claude', 'skills', 'skill-other'))
mkdirSync(join(state.root, 'home', '.claude', 'skills', 'skill-empty'), { recursive: true })

function task(name: string, over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    name, description: '', prompt: 'p', schedule: '0 6 * * *', agent: 'agent-a', enabled: true,
    createdAt: 0, type: 'task', skipIfBusy: false, forceSend: false, status: 'live',
    ...over,
  } as ScheduledTask
}

async function fire(t: ScheduledTask): Promise<string | undefined> {
  state.tasks = [t]
  const out = await runScheduledTaskNow(t.name)
  expect(out.ok).toBe(true)
  return out.result
}

const usageRows = () => dbx.all<{ agent_id: string; skill_name: string; trigger_type: string; source: string; tenant_id: string | null; session_id: string | null }>(
  'SELECT agent_id, skill_name, trigger_type, source, tenant_id, session_id FROM skill_usage ORDER BY id')

const runRows = () => dbx.all<{ status: string }>('SELECT status FROM task_runs ORDER BY id')

beforeEach(() => {
  vi.stubEnv('HOME', join(state.root, 'home'))
  state.ready = true
  state.sendResult = 'sent'
  return () => { vi.unstubAllEnvs(); vi.restoreAllMocks() }
})

afterAll(() => { rmSync(state.root, { recursive: true, force: true }) })

describe('a delivered scheduled run of a skill-named task', () => {
  it('writes one row: the running agent, source schedule, trigger tool_call, the default tenant', async () => {
    expect(await fire(task('skill-global'))).toBe('agent-a: fired')
    expect(await usageRows()).toEqual([
      { agent_id: 'agent-a', skill_name: 'skill-global', trigger_type: 'tool_call', source: 'schedule', tenant_id: 'default', session_id: null },
    ])
  })

  it('is counted by the 30 day summary', async () => {
    await fire(task('skill-global'))
    const summary = await getSkillUsageSummary()
    expect(summary).toHaveLength(1)
    expect(summary[0]).toMatchObject({ skill_name: 'skill-global', total_count: 1, count_30d: 1, count_90d: 1 })
  })

  it('finds a skill of the agent itself, not one of another agent', async () => {
    await fire(task('skill-local'))
    await fire(task('skill-other'))
    expect((await usageRows()).map((r) => r.skill_name)).toEqual(['skill-local'])
    expect(await runRows()).toHaveLength(2)
  })

  it('a shared agent: the row carries the tenant of the TASK', async () => {
    await createTenant('tenant-a', 'Tenant A')
    await createTenant('tenant-b', 'Tenant B')
    await setTenantAgentAvailability('tenant-a', 'agent-a', true)
    await setTenantAgentAvailability('tenant-b', 'agent-a', true)
    expect(await fire(task('skill-global', { tenantId: 'tenant-b' }))).toBe('agent-a: fired')
    expect((await usageRows()).map((r) => r.tenant_id)).toEqual(['tenant-b'])
  })

  // "Run now" comes in on a request: its db context carries the caller's tenant, not the task's. The write needs the
  // task's tenant block of its own, or row-level security refuses the row and it is lost with only a log line.
  it('a run started by a request of another tenant: the row is written, with the tenant of the TASK', async () => {
    await createTenant('tenant-b', 'Tenant B')
    await setTenantAgentAvailability('tenant-b', 'agent-a', true)
    const warn = vi.spyOn(logger, 'warn')
    const result = await runAsRequest({ authenticated: true, role: 'admin', tenantId: 'default' },
      () => fire(task('skill-global', { tenantId: 'tenant-b' })))
    expect(result).toBe('agent-a: fired')
    expect((await usageRows()).map((r) => r.tenant_id)).toEqual(['tenant-b'])
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'schedule-runner: skill usage row not written')
  })
})

describe('no row', () => {
  it('for a task that names no skill, or a directory without SKILL.md', async () => {
    expect(await fire(task('nightly-report'))).toBe('agent-a: fired')
    expect(await fire(task('skill-empty'))).toBe('agent-a: fired')
    expect(await usageRows()).toEqual([])
    expect(await runRows()).toHaveLength(2)
  })

  it('for a prompt the pane refused', async () => {
    state.sendResult = 'aborted-busy'
    expect(await fire(task('skill-global'))).toBe('agent-a: refused')
    expect(await usageRows()).toEqual([])
  })

  it('for a busy session', async () => {
    state.ready = false
    expect(await fire(task('skill-global'))).toBe('agent-a: busy')
    expect(await usageRows()).toEqual([])
  })
})

describe('a failing usage write', () => {
  it('is logged and leaves the delivery as fired', async () => {
    await testDdl(dbx, "ALTER TABLE skill_usage ADD CONSTRAINT refuse_schedule CHECK (source IS DISTINCT FROM 'schedule')")
    const warn = vi.spyOn(logger, 'warn')
    expect(await fire(task('skill-global'))).toBe('agent-a: fired')
    expect(await usageRows()).toEqual([])
    expect((await runRows()).map((r) => r.status)).toEqual(['fired'])
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ task: 'skill-global', agent: 'agent-a' }),
      'schedule-runner: skill usage row not written',
    )
  })
})
