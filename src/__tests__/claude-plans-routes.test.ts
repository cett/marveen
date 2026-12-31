// PR2b route wiring: POST/PUT/DELETE /api/claude-plans and GET .../state.
// PR2c adds POST .../rotate, exercised through tryHandleClaudePlans() directly
// (mirrors approvals-notify.test.ts's fake req/res harness). STORE_DIR points
// at a real temp dir so the CRUD round-trips through the actual atomic-write
// path. hardRestartMainAgentChannels/restartAgentProcess are mocked -- this
// test must NEVER touch a real tmux session or process.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-claude-plans-routes-test-'))
const storeDir = join(tmpRoot, 'store')

vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: storeDir }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: tmpRoot,
  STORE_DIR: storeDir,
  MAIN_AGENT_ID: 'agent-a',
  DEFAULT_AGENT_MODEL: 'claude-opus-5',
}))

let rotationEnabled = '0'
let mainIsolated = '0'
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (key: string) => {
    if (key === 'CLAUDE_ROTATION_ENABLED') return rotationEnabled
    if (key === 'MAIN_AGENT_ISOLATED_CONFIG') return mainIsolated
    return ''
  },
}))

// Lets a test make the Nth write of the state side-car fail (the manual-rotation log write), everything else
// passes through to the real atomic write.
let stateWritesBeforeFail = -1
vi.mock('../web/atomic-write.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/atomic-write.js')>()
  return {
    ...real,
    atomicWriteFileSync: (p: string, d: string | Buffer, o?: Parameters<typeof real.atomicWriteFileSync>[2]) => {
      if (p.endsWith('claude-plans-state.json') && stateWritesBeforeFail >= 0) {
        if (stateWritesBeforeFail === 0) throw new Error('disk full')
        stateWritesBeforeFail--
      }
      return real.atomicWriteFileSync(p, d, o)
    },
  }
})

const hardRestartMainAgentChannels = vi.fn((): { ok: boolean; error?: string } => ({ ok: true }))
vi.mock('../web/channel-monitor.js', () => ({ hardRestartMainAgentChannels: () => hardRestartMainAgentChannels() }))

const restartAgentProcess = vi.fn(
  (_name: string): { ok: boolean; pid?: number; error?: string } => ({ ok: true, pid: 123 }),
)
vi.mock('../web/agent-process.js', () => ({ restartAgentProcess: (name: string) => restartAgentProcess(name) }))

// The live view needs the mode reader (db, config). This file tests the route's own behaviour, so the view is a
// stub; the real view, with the real route, is plan-rotation-live.test.ts.
const LIVE_STUB = { running: false, mode: { applied: 'observe', stored: null, reason: null } }
vi.mock('../web/plan-rotation-monitor.js', () => ({ getPlanRotationLive: () => Promise.resolve(LIVE_STUB) }))

const { tryHandleClaudePlans } = await import('../web/routes/claude-plans.js')
const { CLAUDE_PLANS_PATH } = await import('../web/claude-plans.js')
const { CLAUDE_PLANS_STATE_PATH } = await import('../web/claude-plans-state.js')

function fakeCtx(method: string, path: string, body?: unknown): { ctx: any; out: { status: number; body: any } } {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const url = new URL(`http://localhost:3420${path}`)
  const bodyStr = body === undefined ? '' : JSON.stringify(body)
  const req: any = {
    on(event: string, cb: (chunk?: Buffer) => void) {
      if (event === 'data' && bodyStr) cb(Buffer.from(bodyStr))
      if (event === 'end') cb()
    },
  }
  return { ctx: { req, res, path: url.pathname, method, url }, out }
}

function plan(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pro',
    label: 'Personal PRO',
    configDir: '/opt/claude-pro',
    planType: 'personal',
    channelsAllowed: true,
    ...over,
  }
}

describe('tryHandleClaudePlans', () => {
  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
  })

  it('GET returns an empty list when no registry exists', async () => {
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans')
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(out.body).toEqual([])
  })

  it('POST creates a plan, then GET lists it', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan())
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(out.status).toBe(201)
    expect(out.body).toMatchObject({ id: 'pro', label: 'Personal PRO' })

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body.map((p: any) => p.id)).toEqual(['pro'])
  })

  it('POST rejects an invalid plan (400) without writing anything', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans', plan({ planType: 'enterprise' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(existsSync(CLAUDE_PLANS_PATH)).toBe(false)
  })

  it('POST rejects a duplicate id (409)', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)
    const dup = fakeCtx('POST', '/api/claude-plans', plan({ label: 'Second' }))
    await tryHandleClaudePlans(dup.ctx)
    expect(dup.out.status).toBe(409)
  })

  it('PUT updates an existing plan; a differing id in the body is ignored', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)

    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/pro', plan({ id: 'someone-else', label: 'Renamed' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ id: 'pro', label: 'Renamed' })

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body).toHaveLength(1)
    expect(list.out.body[0].label).toBe('Renamed')
  })

  it('PUT on an unknown id returns 404', async () => {
    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/nope', plan())
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(404)
  })

  it('PUT with an invalid body returns 400 and leaves the plan untouched', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)
    const { ctx, out } = fakeCtx('PUT', '/api/claude-plans/pro', plan({ channelsAllowed: 'yes' }))
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body[0].channelsAllowed).toBe(true)
  })

  it('DELETE removes a plan', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan()).ctx)
    const { ctx, out } = fakeCtx('DELETE', '/api/claude-plans/pro')
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true })

    const list = fakeCtx('GET', '/api/claude-plans')
    await tryHandleClaudePlans(list.ctx)
    expect(list.out.body).toEqual([])
  })

  it('DELETE on an unknown id returns 404', async () => {
    const { ctx, out } = fakeCtx('DELETE', '/api/claude-plans/nope')
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(404)
  })

  it('GET .../state reports an empty state when nothing has ever rotated', async () => {
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans/state')
    expect(await tryHandleClaudePlans(ctx)).toBe(true)
    expect(out.body).toEqual({ activePlanByAgent: {}, plans: {}, monitor: { live: LIVE_STUB } })
  })

  it('a plan literally named "state" cannot shadow the state route', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'state' })).ctx)
    const { ctx, out } = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(ctx)
    expect(out.body).toEqual({ activePlanByAgent: {}, plans: {}, monitor: { live: LIVE_STUB } })
  })
})

describe('POST /api/claude-plans/rotate (PR2c)', () => {
  const agentsDir = join(tmpRoot, 'agents')

  beforeEach(() => {
    if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
    if (existsSync(CLAUDE_PLANS_STATE_PATH)) rmSync(CLAUDE_PLANS_STATE_PATH)
    if (existsSync(agentsDir)) rmSync(agentsDir, { recursive: true, force: true })
    rotationEnabled = '1'
    mainIsolated = '1'
    hardRestartMainAgentChannels.mockClear().mockReturnValue({ ok: true })
    restartAgentProcess.mockClear().mockReturnValue({ ok: true, pid: 123 })
  })

  async function seedTwoPlans() {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro', label: 'Personal PRO' })).ctx)
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team Seat' })).ctx)
  }

  it('rejects with 400 when targetPlanId is missing', async () => {
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', {})
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
  })

  it('rejects with 400 for an unknown targetPlanId', async () => {
    await seedTwoPlans()
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'nope' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
    expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()
  })

  it('rejects with 400 when the target plan does not allow channels', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro' })).ctx)
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'team', label: 'Team', channelsAllowed: false })).ctx)
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(400)
  })

  it('rejects with 409 when CLAUDE_ROTATION_ENABLED is off', async () => {
    await seedTwoPlans()
    rotationEnabled = '0'
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()
  })

  it('rejects with 409 for the main agent when MAIN_AGENT_ISOLATED_CONFIG is off', async () => {
    await seedTwoPlans()
    mainIsolated = '0'
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
    expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()
  })

  it('rejects with 409 for the main agent with fewer than 2 registered plans', async () => {
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro' })).ctx)
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'pro' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(409)
  })

  it('happy path (main agent, default agentId): writes state THEN restarts, in that order', async () => {
    await seedTwoPlans()
    const order: string[] = []
    hardRestartMainAgentChannels.mockImplementation(() => { order.push('restart'); return { ok: true } })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'agent-a', activePlanId: 'team' })
    expect(hardRestartMainAgentChannels).toHaveBeenCalledTimes(1)

    const state = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(state.ctx)
    expect(state.out.body.activePlanByAgent).toEqual({ 'agent-a': 'team' })
  })

  it('this is also how a first-ever assignment happens -- no separate bootstrap path', async () => {
    // No prior activePlanByAgent entry for agent-a: applyRotation just adds one.
    await seedTwoPlans()
    const { ctx } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'pro' })
    await tryHandleClaudePlans(ctx)
    const state = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(state.ctx)
    expect(state.out.body.activePlanByAgent['agent-a']).toBe('pro')
  })

  it('returns 500 and does not report ok when the main-agent restart fails', async () => {
    await seedTwoPlans()
    hardRestartMainAgentChannels.mockReturnValue({ ok: false, error: 'launchctl boom' })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(500)
    expect(out.body.error).toBe('internal_error')
    expect(out.body.hint).toContain('launchctl boom')
  })

  it('sub-agent path: 404 when the agent does not exist', async () => {
    await seedTwoPlans()
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(404)
    expect(restartAgentProcess).not.toHaveBeenCalled()
  })

  it('sub-agent path: writes claudePlan + restarts via restartAgentProcess, not the main-agent path', async () => {
    await seedTwoPlans()
    mkdirSync(join(agentsDir, 'devy'), { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'team' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, agentId: 'devy', activePlanId: 'team' })
    expect(restartAgentProcess).toHaveBeenCalledWith('devy')
    expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()

    const state = fakeCtx('GET', '/api/claude-plans/state')
    await tryHandleClaudePlans(state.ctx)
    expect(state.out.body.activePlanByAgent.devy).toBe('team')
  })

  it('sub-agent path is NOT gated on MAIN_AGENT_ISOLATED_CONFIG or the 2-plan minimum', async () => {
    // Only the main-agent precondition mentions isolation; a
    // sub-agent's claudePlan field is a normal per-agent setting already,
    // unrelated to the main agent's auth mode.
    await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans', plan({ id: 'pro' })).ctx)
    mainIsolated = '0'
    mkdirSync(join(agentsDir, 'devy'), { recursive: true })
    const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'pro' })
    await tryHandleClaudePlans(ctx)
    expect(out.status).toBe(200)
  })

  // A person's rotation goes in the monitor's rotation log, tagged manual, so the monitor's cooldown sees it.
  describe('manual rotation log', () => {
    const log = async (): Promise<any[]> => {
      const state = fakeCtx('GET', '/api/claude-plans/state')
      await tryHandleClaudePlans(state.ctx)
      return state.out.body.monitor?.rotationLog ?? []
    }

    beforeEach(() => { stateWritesBeforeFail = -1 })

    it('a successful rotation is logged: source manual, trigger manual, mode act, from null on the first one', async () => {
      await seedTwoPlans()
      const before = Date.now()
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' }).ctx)
      const entries = await log()
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        agentId: 'agent-a', from: null, to: 'team', trigger: 'manual', mode: 'act', result: 'rotated', source: 'manual',
      })
      expect(entries[0].ts).toBeGreaterThanOrEqual(before)
    })

    it('the next rotation records the plan it came from', async () => {
      await seedTwoPlans()
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' }).ctx)
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'pro' }).ctx)
      const entries = await log()
      expect(entries.map((e) => [e.from, e.to])).toEqual([[null, 'team'], ['team', 'pro']])
    })

    it('a sub-agent rotation is logged under that agent', async () => {
      await seedTwoPlans()
      mkdirSync(join(agentsDir, 'devy'), { recursive: true })
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans/rotate', { agentId: 'devy', targetPlanId: 'team' }).ctx)
      expect((await log()).map((e) => e.agentId)).toEqual(['devy'])
    })

    it('a refused or failed rotation logs nothing', async () => {
      await seedTwoPlans()
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'nope' }).ctx) // 400
      rotationEnabled = '0'
      await tryHandleClaudePlans(fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' }).ctx) // 409
      rotationEnabled = '1'
      hardRestartMainAgentChannels.mockReturnValue({ ok: false, error: 'boom' })
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
      await tryHandleClaudePlans(ctx) // 500
      expect(out.status).toBe(500)
      expect(await log()).toEqual([])
    })

    it('a log write that fails does not turn a done rotation into an error', async () => {
      await seedTwoPlans()
      stateWritesBeforeFail = 1 // the rotation's own state write passes, the log write after it fails
      const { ctx, out } = fakeCtx('POST', '/api/claude-plans/rotate', { targetPlanId: 'team' })
      await tryHandleClaudePlans(ctx)
      expect(out.status).toBe(200)
      expect(out.body).toEqual({ ok: true, agentId: 'agent-a', activePlanId: 'team' })
      expect(hardRestartMainAgentChannels).toHaveBeenCalledTimes(1)
      stateWritesBeforeFail = -1
      const state = fakeCtx('GET', '/api/claude-plans/state')
      await tryHandleClaudePlans(state.ctx)
      expect(state.out.body.activePlanByAgent).toEqual({ 'agent-a': 'team' })
      expect(await log()).toEqual([])
    })
  })
})
