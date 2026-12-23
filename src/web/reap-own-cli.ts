// The shell side of process-ownership.ts: scripts/channels.sh nominates leftover pids of the MAIN channel session and
// this prints the ones that are provably this install's, one per line. The shell kills only what comes back, so every
// failure here (bad arguments, no tmux answer, an unreadable environment, a crash) means nothing is killed.
//
//   node dist/web/reap-own-cli.js <tmux-path> <provider> <pid>...
//
// stdout is the contract: pids only. No logger is imported (it writes to stdout); the warnings go to stderr and name
// the pid only.

import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROJECT_ROOT } from '../paths.js'
import { ownPids, realOwnershipDeps, stateDirVar, STATE_DIR_PROVIDERS, type OwnershipDeps } from './process-ownership.js'

export interface ReapOwnCliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

export function runReapOwnCli(
  argv: string[],
  io: ReapOwnCliIo,
  deps: OwnershipDeps = realOwnershipDeps,
  projectRoot: string = PROJECT_ROOT,
): number {
  const [tmuxPath, provider, ...rest] = argv
  if (!tmuxPath || !provider || !(STATE_DIR_PROVIDERS as readonly string[]).includes(provider)) {
    io.stderr('usage: reap-own-cli <tmux-path> <provider> <pid>...\n')
    return 2
  }
  const pids = [...new Set(rest.filter((a) => /^\d+$/.test(a)).map(Number).filter((pid) => pid > 1))]
  const own = ownPids(
    pids,
    // the main session only: an agent's state dir is another one, so a sub-agent's live poller never comes back
    { kind: 'dir', envVar: stateDirVar(provider), stateDir: join(projectRoot, '.claude', 'channels', provider), mainOfRoot: projectRoot },
    {
      tmuxPath,
      deps,
      onUnknown: (pid) => io.stderr(`reap-own-cli: cannot tell whose process ${pid} is, not killing it\n`),
    },
  )
  for (const pid of own) io.stdout(`${pid}\n`)
  return 0
}

function isEntryPoint(): boolean {
  try {
    return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  process.exitCode = runReapOwnCli(process.argv.slice(2), {
    stdout: (text) => { process.stdout.write(text) },
    stderr: (text) => { process.stderr.write(text) },
  })
}
