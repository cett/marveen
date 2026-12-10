import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The pacing between a tmux kill and the next start (and between polls of a pane waiting for a login URL) used to be
// execSync('sleep N'): the whole dashboard (HTTP, pg timers, ticks) was frozen for N seconds on every agent stop, restart and
// channel change. It is now an awaited timer of the same duration. Cells: (1) a runtime cell on stopAgentProcess, the paced path
// that can be driven with its collaborators replaced: a 50 ms interval keeps ticking during the 2 s pause, and the pause is still
// taken (the pacing is kept); (2) a source cell on the five sites of the two files (the route handlers need a live server and
// tmux, so they are pinned in the source).

vi.mock('../web/agent-process-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-process-session.js')>()
  return { ...actual, isAgentRunning: () => true, runTmux: vi.fn(), agentSessionName: (name: string) => `session-${name}` }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...actual, readAgentRemoteHost: () => null }
})
vi.mock('../web/channel-poller-reap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/channel-poller-reap.js')>()
  return { ...actual, reapChannelOrphans: vi.fn() }
})
vi.mock('../web/skill-regen.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/skill-regen.js')>()
  return { ...actual, removeGeneratedTenantSkillFilesForAgent: vi.fn().mockResolvedValue(undefined) }
})
vi.mock('../db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db.js')>()
  return { ...actual, deactivatePlanForAgent: vi.fn().mockResolvedValue(undefined) }
})

import { stopAgentProcess } from '../web/agent-process-spawn.js'

const read = (rel: string): string => readFileSync(join(__dirname, '..', rel), 'utf-8')

describe('stopAgentProcess does not freeze the event loop while it paces', () => {
  it('a 50 ms interval keeps ticking through the pause (max gap well under the 2 s pause), and the pause is still taken', async () => {
    let last = Date.now()
    let maxGap = 0
    const tick = setInterval(() => {
      const now = Date.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }, 50)
    const started = Date.now()
    let result: Awaited<ReturnType<typeof stopAgentProcess>>
    try {
      result = await stopAgentProcess('agent-a')
      // let the first tick after the call land: a blocked loop only shows its gap in the tick that follows the block
      await new Promise((r) => setTimeout(r, 150))
    } finally {
      clearInterval(tick)
    }
    expect(result).toEqual({ ok: true })
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900)
    expect(maxGap).toBeLessThan(1_000)
  }, 20_000)
})

describe('no synchronous sleep is left in the request and spawn paths', () => {
  const FORBIDDEN = /execSync\(\s*['"`]sleep\b|execFileSync\(\s*['"`]\/bin\/sleep|spawnSync\(\s*['"`](?:\/bin\/)?sleep\b/

  it.each(['web/agent-process-spawn.ts', 'web/routes/agents-channels.ts'])('%s has none', (rel) => {
    expect(read(rel)).not.toMatch(FORBIDDEN)
  })

  it('the five paced sites use the awaited timer: 3 s and 2 s in the spawn file, 2 s, 2 s and 1 s in the channel routes', () => {
    const spawn = read('web/agent-process-spawn.ts')
    expect([...spawn.matchAll(/await pause\((\d+)\)/g)].map((m) => Number(m[1]))).toEqual([3000, 2000])
    const routes = read('web/routes/agents-channels.ts')
    expect([...routes.matchAll(/await pause\((\d+)\)/g)].map((m) => Number(m[1]))).toEqual([2000, 2000, 1000])
  })
})
