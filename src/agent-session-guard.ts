/**
 * Refuses a mutating break-glass verb (agent-tokens issue / rotate / revoke, dashboard-user add / reset / remove) when the
 * process runs inside an agent session. X2/B e1. A password or an approval would deadlock bootstrap and recovery, so this is no
 * proof of the owner: it says only that the process came from an agent session.
 *
 * Two independent signals, refuse on EITHER:
 *   1. the environment marker MARVEEN_AGENT_SESSION, set by the spawner in the session command (an empty value is no marker);
 *   2. the process ancestry: an ancestor of this process is the PANE process of a tmux session named `agent-*`. A tmux server is
 *      ONE process for every session, the owner's too, so the server is no signal; the pane process is. Measured on this machine:
 *      the Bash child of an agent is zsh -> claude -> tmux server -> launchd, and claude is the pane_pid of session agent-a.
 * Fail direction: a process table or a tmux listing that cannot be read is no signal (the owner must not be locked out of
 * recovery); a positive signal from the environment still refuses.
 *
 * Named residuals (accepted, not detected):
 *   - an agent that scrubs its environment AND detaches the process: `env -i` keeps the ancestry, but a double fork hands the
 *     process to launchd, and then no ancestor is an agent pane;
 *   - an owner who runs the CLI inside an agent's tmux pane (an agent-*, *-worker, *-channels session) is refused: the owner
 *     opens a normal terminal for the break-glass verbs;
 *   - a session started before the spawner set the marker has no marker until it is respawned (the ancestry still covers it);
 *   - a session under a name that matches none of the patterns, and carries no marker (an agent started by hand);
 *   - a process chain longer than MAX_ANCESTOR_DEPTH (16 processes, the CLI included): the walk stops before the agent pane process, so the CLI is not refused;
 *   - a REMOTE host (src/web/ssh-tmux.ts, the remote launch command): the break-glass CLI and its database are not on that machine,
 *     so the gate there cannot refuse anything; the marker is not set on the remote command;
 *   - the find writers `-fprint` / `-fls` (destructive gate, outside the brief) can write a listing into a spool file.
 * The gate-audit spool file and its directory keep an older 0644 mode when they already exist: the mode is set only on new objects
 * (a separate decision, owned by the gate docs; not in this module).
 */
import { execFileSync } from 'node:child_process'

/** The environment marker the spawner sets for every agent session. */
export const AGENT_SESSION_ENV = 'MARVEEN_AGENT_SESSION'

/** The tmux session-name patterns of an agent session. One list, the only place that decides it: the fleet's agent sessions
 *  (`agent-a`), the always-on workers (`bob-worker`, `carol-worker`, `bob-worker-fast`) and the channel sessions
 *  (`alpha-channels`). A session started under another name carries the marker (MARVEEN_AGENT_SESSION) instead. */
export const AGENT_SESSION_NAME_PATTERNS: readonly RegExp[] = [/^agent-/, /-worker$/, /-worker-fast$/, /-channels$/]

/** True when a tmux session name is an agent session by the patterns above. */
export function isAgentSessionName(name: string): boolean {
  return AGENT_SESSION_NAME_PATTERNS.some((re) => re.test(name))
}

/** How far up the parent chain the ancestry signal looks (bounded: no walk to the root on a deep tree). */
export const MAX_ANCESTOR_DEPTH = 16

export interface ProcInfo {
  pid: number
  ppid: number
  /** The command name, without its directory (`claude`, `tmux`, `zsh`). */
  comm: string
}

/** One tmux pane: the pid of the process it runs, and the session it belongs to. */
export interface PaneInfo {
  pane_pid: number
  session_name: string
}

export interface GuardDeps {
  /** The environment to read the marker from. */
  env: Record<string, string | undefined>
  /** The process whose ancestors are read (the CLI process itself). */
  pid: number
  /** One process by pid, or undefined when it does not exist. May throw: a read error is no signal. */
  proc: (pid: number) => ProcInfo | undefined
  /** Every tmux pane on the default server. May throw (no tmux, no server): then no pane is an agent pane. */
  panes: () => PaneInfo[]
}

export type GuardResult = { refuse: false } | { refuse: true; reason: string }

/** The decision of the two signals. Pure: every input is in `deps`. */
export function agentSessionGuard(deps: GuardDeps): GuardResult {
  const marker = deps.env[AGENT_SESSION_ENV]
  if (marker !== undefined && marker.trim() !== '') {
    return { refuse: true, reason: 'the environment marker of an agent session is set' }
  }
  try {
    const agentPanePids = new Set<number>()
    try {
      for (const p of deps.panes()) {
        if (isAgentSessionName(p.session_name)) agentPanePids.add(p.pane_pid)
      }
    } catch {
      // no tmux listing: no agent pane is known, so the ancestry is no signal
    }
    if (agentPanePids.size === 0) return { refuse: false }
    let info = deps.proc(deps.pid)
    for (let depth = 0; info !== undefined && depth < MAX_ANCESTOR_DEPTH; depth++) {
      if (agentPanePids.has(info.pid)) {
        return { refuse: true, reason: 'the process runs under an agent session (the pane process of an agent- tmux session)' }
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

/** Every tmux pane of the default server: `tmux list-panes -a`. No tmux or no server is an empty list. */
export function readPanes(): PaneInfo[] {
  try {
    const out = execFileSync('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{session_name}'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const panes: PaneInfo[] = []
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+) (.+)$/)
      if (m) panes.push({ pane_pid: Number(m[1]), session_name: m[2] ?? '' })
    }
    return panes
  } catch {
    return []
  }
}

/** The guard of the running process: the real environment, the real process table and the real tmux panes. */
export function realGuardDeps(): GuardDeps {
  return { env: process.env, pid: process.pid, proc: readProcess, panes: readPanes }
}

/** Break-glass verbs that change state. The read verbs (`check`, `list`, and `archive-shared-age`, which only reads an archive) are
 *  never refused. */
export const AGENT_TOKENS_MUTATING_VERBS: readonly string[] = ['issue', 'issue-operator', 'rotate-shared', 'revoke']

/** Dashboard-user verbs that change state. `list` is the only read verb and is never refused. */
export const DASHBOARD_USER_MUTATING_VERBS: readonly string[] = ['add', 'reset-password', 'remove', 'sessions:clear', 'security:reset']
