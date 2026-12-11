/**
 * paneCommandsSnapshot (src/web/agent-process-session.ts): the foreground command of every local session from ONE
 * `list-panes -a`, in place of N `list-panes -t <session>` calls. Per session it must answer what paneCurrentCommand
 * answers: the first non-empty command among the panes of the ACTIVE window, in pane-index order. The `-a` output lists
 * every window with a `window_active` flag and its order is not a contract, so the cells shuffle it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockExecFileSync = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFileSync: mockExecFileSync }
})

import { paneCommandsSnapshot, paneCurrentCommand } from '../web/agent-process-session.js'

const FORMAT = '#{session_name}\t#{window_active}\t#{pane_index}\t#{pane_current_command}'
const row = (session: string, active: 0 | 1, index: number, command: string) => `${session}\t${active}\t${index}\t${command}`
const listPanesCalls = () => mockExecFileSync.mock.calls.filter((c) => (c[1] as string[]).includes('list-panes'))

beforeEach(() => {
  mockExecFileSync.mockReset()
})

describe('paneCommandsSnapshot', () => {
  it('asks for every pane of every session with ONE list-panes -a, and 14 sessions cost that single spawn', () => {
    const lines = Array.from({ length: 14 }, (_, i) => row(`agent-s${i}`, 1, 0, 'claude'))
    mockExecFileSync.mockReturnValue(lines.join('\n') + '\n')
    const snap = paneCommandsSnapshot()
    expect(listPanesCalls()).toHaveLength(1)
    const args = listPanesCalls()[0][1] as string[]
    expect(args).toEqual(expect.arrayContaining(['list-panes', '-a', '-F', FORMAT]))
    expect(args).not.toContain('-t')
    expect(snap.size).toBe(14)
    expect(snap.get('agent-s7')).toBe('claude')
  })

  it('a two-window session answers with the ACTIVE window, whichever line comes first', () => {
    const inactiveFirst = [row('agent-a', 0, 0, 'zsh'), row('agent-a', 1, 0, 'claude')]
    mockExecFileSync.mockReturnValueOnce(inactiveFirst.join('\n'))
    expect(paneCommandsSnapshot().get('agent-a')).toBe('claude')
    mockExecFileSync.mockReturnValueOnce([...inactiveFirst].reverse().join('\n'))
    expect(paneCommandsSnapshot().get('agent-a')).toBe('claude')
  })

  it('within the active window the lowest pane index wins, not the line order', () => {
    mockExecFileSync.mockReturnValue([row('agent-a', 1, 2, 'sleep'), row('agent-a', 1, 0, 'claude'), row('agent-a', 1, 1, 'cat')].join('\n'))
    expect(paneCommandsSnapshot().get('agent-a')).toBe('claude')
  })

  it('a pane with an empty command is skipped, like the first non-empty line of paneCurrentCommand', () => {
    mockExecFileSync.mockReturnValue([row('agent-a', 1, 0, '  '), row('agent-a', 1, 1, 'node')].join('\n'))
    expect(paneCommandsSnapshot().get('agent-a')).toBe('node')
  })

  it('a session that is not listed is unknown (undefined), and a failed call gives an empty map: never a false answer', () => {
    mockExecFileSync.mockReturnValueOnce(row('agent-a', 1, 0, 'claude'))
    expect(paneCommandsSnapshot().get('agent-missing')).toBeUndefined()
    mockExecFileSync.mockImplementationOnce(() => { throw Object.assign(new Error('no server running'), { status: 1 }) })
    const failed = paneCommandsSnapshot()
    expect(failed.size).toBe(0)
    expect(failed.get('agent-a') ?? null).toBeNull()
  })

  it('malformed lines and the trailing newline are ignored, the good lines still count', () => {
    mockExecFileSync.mockReturnValue(['', 'garbage without tabs', 'agent-a\tx\t0\tbad-flag', 'agent-a\t1\tNaN\tbad-index', row('agent-a', 1, 0, 'claude'), ''].join('\n'))
    const snap = paneCommandsSnapshot()
    expect([...snap.entries()]).toEqual([['agent-a', 'claude']])
  })

  it('a command that itself contains a tab is kept whole', () => {
    mockExecFileSync.mockReturnValue(row('agent-a', 1, 0, 'a\tb'))
    expect(paneCommandsSnapshot().get('agent-a')).toBe('a\tb')
  })
})

describe('parity with paneCurrentCommand on one tmux model', () => {
  // Sessions with windows and panes; `list-panes -t <s>` is modelled as tmux does it (the active window, index order),
  // `list-panes -a` as every window with its flag, in a deliberately scrambled order.
  type Pane = { index: number; command: string }
  type Win = { active: boolean; panes: Pane[] }
  const model: Record<string, Win[]> = {
    'agent-one': [{ active: true, panes: [{ index: 0, command: 'claude' }] }],
    'agent-two': [{ active: false, panes: [{ index: 0, command: 'zsh' }] }, { active: true, panes: [{ index: 1, command: 'cat' }, { index: 0, command: 'node' }] }],
    'agent-three': [{ active: true, panes: [{ index: 0, command: '' }, { index: 1, command: 'bash' }] }, { active: false, panes: [{ index: 0, command: 'vim' }] }],
  }
  it('every session gets the same command from the snapshot as from its own list-panes -t', () => {
    mockExecFileSync.mockImplementation((_file: string, args: string[]) => {
      if (args.includes('-a')) {
        const lines = Object.entries(model).flatMap(([s, wins]) => wins.flatMap((w) => w.panes.map((p) => row(s, w.active ? 1 : 0, p.index, p.command))))
        return lines.reverse().join('\n') + '\n'
      }
      const s = args[args.indexOf('-t') + 1]
      const active = (model[s] ?? []).find((w) => w.active)
      if (!active) throw new Error("can't find session")
      return [...active.panes].sort((a, b) => a.index - b.index).map((p) => p.command).join('\n') + '\n'
    })
    const snap = paneCommandsSnapshot()
    for (const s of Object.keys(model)) {
      expect(snap.get(s) ?? null, s).toBe(paneCurrentCommand(s))
    }
    expect(snap.get('agent-two')).toBe('node')
    expect(snap.get('agent-three')).toBe('bash')
  })
})
