/**
 * Refuses a mutating break-glass verb (agent-tokens issue / rotate / revoke, dashboard-user add / reset / remove) when the process
 * runs inside an agent session. X2/B e1. A password or an approval would deadlock bootstrap and recovery, so this is no proof of
 * the owner: it says only that the process came from an agent session, and the owner's own terminal does not come from one.
 *
 * Two independent signals, refuse on EITHER:
 *   1. the environment marker MARVEEN_AGENT_SESSION, set by the spawner for every agent session (an empty value is no marker);
 *   2. the process ancestry: a `claude` process whose parent is a tmux server. Measured on this machine: the Bash child of an agent
 *      session is zsh -> claude -> tmux server -> launchd, and the owner's own terminal has no claude under a tmux server.
 * Fail direction: a process table that cannot be read is no signal (the owner must not be locked out of recovery); a positive
 * signal from the environment still refuses.
 *
 * Honest residual (not detected): an agent that scrubs its environment AND detaches the process (`env -i`, a double fork: the
 * parent becomes launchd). An owner who runs the CLI inside an agent's tmux pane is refused too: the owner opens a normal terminal.
 */
import { execFileSync } from 'node:child_process'

/** The environment marker the spawner sets for every agent session. */
export const AGENT_SESSION_ENV = 'MARVEEN_AGENT_SESSION'

/** How far up the parent chain the ancestry signal looks (bounded: no walk to the root on a deep tree). */
export const MAX_ANCESTOR_DEPTH = 16

export interface ProcInfo {
  pid: number
  ppid: number
  /** The command name, without its directory (`claude`, `tmux`, `zsh`). */
  comm: string
}

export interface GuardDeps {
  /** The environment to read the marker from. */
  env: Record<string, string | undefined>
  /** The process whose ancestors are read (the CLI process itself). */
  pid: number
  /** One process by pid, or undefined when it does not exist. May throw: a read error is no signal. */
  proc: (pid: number) => ProcInfo | undefined
}

export type GuardResult = { refuse: false } | { refuse: true; reason: string }

/** The decision of the two signals. Pure: every input is in `deps`. */
export function agentSessionGuard(deps: GuardDeps): GuardResult {
  const marker = deps.env[AGENT_SESSION_ENV]
  if (marker !== undefined && marker.trim() !== '') {
    return { refuse: true, reason: 'the environment marker of an agent session is set' }
  }
  try {
    let info = deps.proc(deps.pid)
    for (let depth = 0; info !== undefined && depth < MAX_ANCESTOR_DEPTH; depth++) {
      if (info.comm === 'claude' && info.ppid > 1) {
        const parent = deps.proc(info.ppid)
        if (parent !== undefined && parent.comm === 'tmux') {
          return { refuse: true, reason: 'the process runs under an agent session (claude under a tmux server)' }
        }
      }
      if (info.ppid <= 1) break
      info = deps.proc(info.ppid)
    }
  } catch {
    // an unreadable process table is no signal: the owner's recovery path is not locked by a failed read
  }
  return { refuse: false }
}

/** `ps` for one process: pid, parent pid and command name. A missing process or a failed read is undefined. */
export function readProcess(pid: number): ProcInfo | undefined {
  try {
    const out = execFileSync('ps', ['-o', 'pid=,ppid=,comm=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = out.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!m) return undefined
    const comm = (m[3] ?? '').trim().split('/').pop() ?? ''
    return { pid: Number(m[1]), ppid: Number(m[2]), comm }
  } catch {
    return undefined
  }
}

/** The guard of the running process: the real environment and the real process table. */
export function realGuardDeps(): GuardDeps {
  return { env: process.env, pid: process.pid, proc: readProcess }
}

/** Break-glass verbs that change state (the read verbs `check` and `list` are never refused). */
export const AGENT_TOKENS_MUTATING_VERBS: readonly string[] = ['issue', 'issue-operator', 'rotate-shared', 'revoke', 'archive-shared-age']
