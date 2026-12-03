// The worker launch command carries MARVEEN_AGENT_ID, derived from the worker's own home or session name (never typed by hand).
//
// The working directory of a worker names nobody, so the hook tooling (agent_token.agent_id_from_env) reads the id the
// session was launched with. The id comes from the same naming rule workerHomeFor / the session names use:
// <home>/.<id>-worker[-fast] and <id>-worker[-fast]. Fixture ids are neutral.
import { describe, it, expect, vi } from 'vitest'
import { MAIN_AGENT_ID } from '../config.js'

vi.mock('../logger.js', () => ({ logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() } }))

import { buildWorkerLaunchCommand, makeWorkerCtx, workerAgentIdFor } from '../web/agent-worker.js'

const ctx = (session: string, home: string) => makeWorkerCtx(session, home)

describe('workerAgentIdFor', () => {
  it('slow and fast worker of an id: the id out of the home name', () => {
    expect(workerAgentIdFor(ctx('agent-a-worker', '/home/example/.agent-a-worker'))).toBe('agent-a')
    expect(workerAgentIdFor(ctx('agent-a-worker-fast', '/home/example/.agent-a-worker-fast'))).toBe('agent-a')
  })

  it('a worker of another instance carries its own id (a QA-style name with dashes)', () => {
    expect(workerAgentIdFor(ctx('qa-example-worker', '/home/example/.qa-example-worker'))).toBe('qa-example')
    expect(workerAgentIdFor(ctx('qa-example-worker-fast', '/home/example/.qa-example-worker-fast'))).toBe('qa-example')
  })

  it('the home name wins over the session name; a home that follows no rule falls back to the session name', () => {
    expect(workerAgentIdFor(ctx('agent-b-worker', '/home/example/.agent-a-worker'))).toBe('agent-a')
    // the home rule alone (the session name says nothing), slow and fast
    expect(workerAgentIdFor(ctx('some-session', '/home/example/.agent-c-worker'))).toBe('agent-c')
    expect(workerAgentIdFor(ctx('some-session', '/home/example/.agent-c-worker-fast'))).toBe('agent-c')
    expect(workerAgentIdFor(ctx('agent-b-worker', '/srv/elsewhere/slow-home'))).toBe('agent-b')
    expect(workerAgentIdFor(ctx('agent-b-worker-fast', '/srv/elsewhere/fast-home'))).toBe('agent-b')
  })

  it('neither name follows the rule, or the id is not a plain id: the main agent id', () => {
    expect(workerAgentIdFor(ctx('some-session', '/srv/elsewhere/home'))).toBe(MAIN_AGENT_ID)
    expect(workerAgentIdFor(ctx('some-session', '/home/example/..-worker'))).toBe(MAIN_AGENT_ID)
    expect(workerAgentIdFor(ctx('-worker', '/srv/x'))).toBe(MAIN_AGENT_ID)
    expect(workerAgentIdFor(ctx('a b-worker', '/srv/x'))).toBe(MAIN_AGENT_ID)
    expect(workerAgentIdFor(ctx('a/b-worker', '/srv/x'))).toBe(MAIN_AGENT_ID)
  })

  it('the id of the default ctxSlow-style names (the main agent id as the prefix) is the main agent id', () => {
    expect(workerAgentIdFor(ctx(`${MAIN_AGENT_ID}-worker`, `/home/example/.${MAIN_AGENT_ID}-worker`))).toBe(MAIN_AGENT_ID)
    expect(workerAgentIdFor(ctx(`${MAIN_AGENT_ID}-worker-fast`, `/home/example/.${MAIN_AGENT_ID}-worker-fast`))).toBe(MAIN_AGENT_ID)
  })
})

describe('buildWorkerLaunchCommand', () => {
  it('exports MARVEEN_AGENT_ID (single-quoted) after the config dir and before the claude launch', () => {
    const c = buildWorkerLaunchCommand(ctx('agent-a-worker', '/home/example/.agent-a-worker'))
    expect(c).toContain("export MARVEEN_AGENT_ID='agent-a'; ")
    expect(c.indexOf('export CLAUDE_CONFIG_DIR=')).toBeLessThan(c.indexOf('export MARVEEN_AGENT_ID='))
    expect(c.indexOf('export MARVEEN_AGENT_ID=')).toBeLessThan(c.indexOf('--dangerously-skip-permissions'))
    expect(c.indexOf('export MARVEEN_AGENT_ID=')).toBeLessThan(c.indexOf('cd '))
  })

  it('exports it exactly once and keeps the rest of the line (config dir, cwd, permissions flag)', () => {
    const c = buildWorkerLaunchCommand(ctx('qa-example-worker-fast', '/home/example/.qa-example-worker-fast'))
    expect(c.split('MARVEEN_AGENT_ID=')).toHaveLength(2)
    expect(c).toContain("export MARVEEN_AGENT_ID='qa-example'; ")
    expect(c).toContain('export CLAUDE_CONFIG_DIR=')
    expect(c).toContain('export DISABLE_AUTOUPDATER=1; ')
    expect(c).toContain("cd '/home/example/.qa-example-worker-fast' && ")
    expect(c).toContain('--dangerously-skip-permissions')
  })
})
