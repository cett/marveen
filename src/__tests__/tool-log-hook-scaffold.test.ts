// ensureToolLogHooks gives a sub-agent that already exists all three entries of tool-log-capture.py: the start of a call
// (PreToolUse) and both of its ends (PostToolUse, PostToolUseFailure). With a start and no end, every call of the agent
// would show as running in the fleet live view. Same real-directory-under-agents/ pattern as the context-watchdog scaffold.

import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureToolLogHooks } from '../web/agent-scaffold.js'
import { PROJECT_ROOT, MAIN_AGENT_ID } from '../config.js'

const TEST_AGENT = 'toollog-test-agent'
const testAgentDir = join(PROJECT_ROOT, 'agents', TEST_AGENT)
const settingsPath = join(testAgentDir, '.claude', 'settings.json')
const EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']

type Entry = { matcher?: string; hooks: { command: string; async?: boolean; onFailure?: string }[] }
const written = (): { hooks: Record<string, Entry[]> } => JSON.parse(readFileSync(settingsPath, 'utf-8'))
const logHooks = (event: string) =>
  (written().hooks[event] ?? []).flatMap((e) => e.hooks).filter((h) => h.command.includes('tool-log-capture.py'))
const seed = (settings: unknown) => writeFileSync(settingsPath, JSON.stringify(settings, null, 2))

beforeEach(() => mkdirSync(join(testAgentDir, '.claude'), { recursive: true }))
afterEach(() => rmSync(testAgentDir, { recursive: true, force: true }))

describe('ensureToolLogHooks', () => {
  it('leaves the main agent alone (its entries are in the tracked settings.json)', () => {
    expect(ensureToolLogHooks(MAIN_AGENT_ID)).toBe(false)
  })

  it('adds the start and both ends; only the start is async, none is a gate', () => {
    expect(ensureToolLogHooks(TEST_AGENT)).toBe(true)
    for (const event of EVENTS) {
      const hooks = logHooks(event)
      expect(hooks, event).toHaveLength(1)
      expect(hooks[0]!.command, event).toMatch(/^bash -c '.*exit 0'$/)
      expect(hooks[0]!.async, event).toBe(event === 'PreToolUse' ? true : undefined)
      expect(hooks[0]!.onFailure, event).toBeUndefined()
      expect(written().hooks[event]![0]!.matcher, event).toBe('*')
    }
  })

  it('is idempotent: a second call writes nothing', () => {
    expect(ensureToolLogHooks(TEST_AGENT)).toBe(true)
    const first = readFileSync(settingsPath, 'utf-8')
    expect(ensureToolLogHooks(TEST_AGENT)).toBe(false)
    expect(readFileSync(settingsPath, 'utf-8')).toBe(first)
  })

  it.each(EVENTS)('adds the two missing events to an agent that has only %s', (present) => {
    const manual = { hooks: [{ type: 'command', command: 'python3 /manual/tool-log-capture.py', timeout: 3 }] }
    const other = { hooks: [{ type: 'command', command: 'python3 /some/other/hook.py' }] }
    seed({ hooks: { [present]: [manual, other] }, permissions: { deny: ['X'] } })

    expect(ensureToolLogHooks(TEST_AGENT)).toBe(true)

    // the hand-made entry is neither changed nor doubled, and the rest of the file stays
    expect(written().hooks[present]).toEqual([manual, other])
    for (const event of EVENTS) expect(logHooks(event), event).toHaveLength(1)
    expect((written() as unknown as { permissions: unknown }).permissions).toEqual({ deny: ['X'] })
  })

  it('leaves an event whose value is not a list, and a hooks value that is not an object', () => {
    seed({ hooks: { PostToolUse: 'off' } })
    expect(ensureToolLogHooks(TEST_AGENT)).toBe(true)
    expect(written().hooks.PostToolUse).toBe('off')

    seed({ hooks: ['x'] })
    expect(ensureToolLogHooks(TEST_AGENT)).toBe(false)
    expect(written().hooks).toEqual(['x'])
  })

  it('does not overwrite an unreadable settings file', () => {
    writeFileSync(settingsPath, '{ not json')
    expect(ensureToolLogHooks(TEST_AGENT)).toBe(false)
    expect(readFileSync(settingsPath, 'utf-8')).toBe('{ not json')
  })

  it('the template of a new agent registers the script on the same three events', () => {
    const tpl = JSON.parse(readFileSync(join(PROJECT_ROOT, 'templates', 'settings.json.template'), 'utf-8')) as {
      hooks: Record<string, Entry[]>
    }
    for (const event of EVENTS) {
      expect((tpl.hooks[event] ?? []).flatMap((e) => e.hooks).filter((h) => h.command?.includes('tool-log-capture.py')), event)
        .toHaveLength(1)
    }
  })
})
