// Deleting an agent must clear its desired run-state.
//
// Found by reading the code during the #842 verify, 2026-08-03: routes/agents.ts
// has exactly three Desired call sites -- the import, addDesiredAgent in the
// START branch, removeDesiredAgent in the STOP branch. The DELETE branch has
// neither. So the name outlives the directory in agents-desired.json.
//
// What that costs, precisely (startAgentProcess returns 'Agent not found' on a
// missing dir, so the deleted agent is NOT resurrected while it stays deleted):
//   1. the reconciler retries the name on every pass and logs an error-level
//      line forever, for a machine that is behaving correctly;
//   2. the sharper one -- create an agent with the SAME NAME later and the
//      stale entry starts it immediately, without anyone asking for it.
//
// Measured on the live host the same day: agents-desired.json held 9 names and
// all 9 had a directory, so the defect had not fired there yet. This test is
// what keeps it from firing.
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PROJECT_ROOT, STORE_DIR } from '../config.js'
import { initDatabase } from '../db.js'
import { agentDir } from '../web/agent-config.js'
import { addDesiredAgent, getDesiredAgents, removeDesiredAgent } from '../web/agent-desired-state.js'
import { tryHandleAgents } from '../web/routes/agents.js'
import { runAsRequest } from '../db/background-jobs.js'
import type { RouteContext } from '../web/routes/types.js'

// A name no live fleet member can collide with. The card is explicit about
// this: prove it with a throwaway name, never with a running fleet agent.
const THROWAWAY = 'zz-desired-state-probe'

// agent-desired-state.ts moved from store/agents-desired.json to a
// system_config row (#985 group 5/8), so this file now needs a live `db`
// handle too. :memory: is enough -- this file never asserts anything about
// what another test file wrote, only about the names it adds/removes itself.
beforeAll(() => {
  initDatabase(':memory:')
})

/** The db context the web server opens for a global admin session (the agent delete revokes the agent's tokens in it). */
const inAdminContext = <T>(fn: () => Promise<T>): Promise<T> => runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, fn)

function fakeCtx(path: string, method: string): {
  ctx: RouteContext
  out: { status: number; body: Record<string, unknown> | null }
} {
  const out: { status: number; body: Record<string, unknown> | null } = { status: 0, body: null }
  const res = {
    writeHead(status: number) {
      out.status = status
      return res
    },
    end(chunk?: string) {
      if (chunk) out.body = JSON.parse(chunk) as Record<string, unknown>
    },
  }
  const url = new URL(`http://localhost:3420${path}`)
  return {
    ctx: { req: {} as RouteContext['req'], res, path: url.pathname, method, url } as RouteContext,
    out,
  }
}

afterEach(async () => {
  rmSync(agentDir(THROWAWAY), { recursive: true, force: true })
  await removeDesiredAgent(THROWAWAY)
})

describe('DELETE /api/agents/:name and the desired run-state', () => {
  it('removes the name from agents-desired.json, not just the directory', async () => {
    mkdirSync(agentDir(THROWAWAY), { recursive: true })
    mkdirSync(STORE_DIR, { recursive: true })
    await addDesiredAgent(THROWAWAY)

    // Positive control on the instrument itself: if the desired-state file did
    // not hold the name to begin with, the assertion below would pass on a
    // machine where the write silently failed, and prove nothing.
    expect(getDesiredAgents().has(THROWAWAY)).toBe(true)

    const { ctx, out } = fakeCtx(`/api/agents/${THROWAWAY}`, 'DELETE')
    const handled = await inAdminContext(() => tryHandleAgents(ctx, join(PROJECT_ROOT, 'web')))

    expect(handled).toBe(true)
    expect(out.body?.ok).toBe(true)
    expect(existsSync(agentDir(THROWAWAY))).toBe(false)
    expect(getDesiredAgents().has(THROWAWAY)).toBe(false)
  })

  it('leaves other agents alone', async () => {
    const bystander = 'zz-desired-state-bystander'
    mkdirSync(agentDir(THROWAWAY), { recursive: true })
    mkdirSync(STORE_DIR, { recursive: true })
    await addDesiredAgent(THROWAWAY)
    await addDesiredAgent(bystander)
    try {
      const { ctx } = fakeCtx(`/api/agents/${THROWAWAY}`, 'DELETE')
      await inAdminContext(() => tryHandleAgents(ctx, join(PROJECT_ROOT, 'web')))
      // The delete must be surgical: clearing the whole file would "pass" the
      // test above while silently un-desiring the entire fleet.
      expect(getDesiredAgents().has(bystander)).toBe(true)
    } finally {
      await removeDesiredAgent(bystander)
    }
  })

  it('does not touch the desired state when the agent does not exist', async () => {
    mkdirSync(STORE_DIR, { recursive: true })
    await addDesiredAgent(THROWAWAY)

    // 404 path: no directory to delete, so nothing was decided about intent.
    // Clearing here would let a stray DELETE of a mistyped name knock a running
    // agent out of the desired set.
    const { ctx, out } = fakeCtx(`/api/agents/${THROWAWAY}`, 'DELETE')
    await inAdminContext(() => tryHandleAgents(ctx, join(PROJECT_ROOT, 'web')))

    expect(out.status).toBe(404)
    expect(getDesiredAgents().has(THROWAWAY)).toBe(true)
  })
})
