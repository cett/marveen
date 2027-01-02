import {
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { runLsof } from './lsof.js'
import type { Server as HttpServer } from 'node:http'
import { PROJECT_ROOT, STORE_DIR, IS_ISOLATED_MODE, PID_FILENAME, WEB_PORT, ALLOWED_CHAT_ID, MAIN_AGENT_ID, RESPAWN_ENABLED, HEARTBEAT_AGENT_ENABLED } from './config.js'
import { FULL_BOOT_SANDBOX_ENV, fullBootSandboxRefusals, fullBootSandboxRequested } from './full-boot-sandbox.js'
import { isTemporaryRoot, isWorktreeRoot } from './web/hook-registration-guard.js'
import { readEnvFile } from './env.js'
import { runSigtermFlushes } from './web/sigterm-flush.js'
import { startBootMarker } from './web/boot-marker.js'
import { closePgBackend, backfillEmbeddings } from './db.js'
import { bootProcessDatabase } from './process-db-boot.js'
import { refusalExitCode } from './db/pg/url.js'
import { flushLedgerSpool } from './conversation-ledger-spool.js'
import { sweepRuntimeSecrets } from './web/runtime-secret-file.js'
import { backfillWorkspaceDocs } from './db/workspace.js'
import { runDecaySweep, runDailyDigest } from './memory.js'
import { ensureHeartbeatAgent, shouldBootHeartbeatAgent, HEARTBEAT_AGENT_NAME } from './web/heartbeat-agent-scaffold.js'
import { startAgentProcess } from './web/agent-process.js'
import { renameSharedCredentialsIfSafe, fleetTokenBootPass } from './web/claude-credentials-guard.js'
import { startWebServer } from './web.js'
import { startRbacModeRefresh } from './web/rbac-mode.js'
import { runBootImportLeftoverScan } from './web/fleet-import-leftovers.js'
import { startDoneNoticeRecipientWatch } from './web/done-notice-recipient-watch.js'
import { warnTenantlessWriteRoleUsers } from './web/tenantless-user-check.js'
import { logger } from './logger.js'
import { startInviteMonitor, stopInviteMonitor } from './web/channel-invites.js'
import { ensureDiscordChannelGroup } from './web/discord-group-bootstrap.js'
import { startChannelRequestWatcher, stopChannelRequestWatcher } from './web/channel-request-watcher.js'
import { startStoreWatcher, stopStoreWatcher } from './store-watcher.js'
import { sweepScheduledRunSnapshots } from './web/scheduled-run-snapshot.js'
import { AGENTS_BASE_DIR } from './web/agent-config.js'
import {
  acquirePortLock,
  acquirePidfileLock,
  writeBufferFully,
  DeferToPeerError,
  type ProcessLockContext,
  type PidfileLockContext,
} from './process-lock.js'

import { runAs, endDbBootPhase } from './db/context.js'
import { systemJob } from './db/background-jobs.js'
const BANNER = `
 ██████╗██╗      █████╗ ██╗   ██╗██████╗ ███████╗
██╔════╝██║     ██╔══██╗██║   ██║██╔══██╗██╔════╝
██║     ██║     ███████║██║   ██║██║  ██║█████╗
██║     ██║     ██╔══██║██║   ██║██║  ██║██╔══╝
╚██████╗███████╗██║  ██║╚██████╔╝██████╔╝███████╗
 ╚═════╝╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚═════╝╚══════╝
 ██████╗██╗      █████╗ ██╗    ██╗
██╔════╝██║     ██╔══██╗██║    ██║
██║     ██║     ███████║██║ █╗ ██║
██║     ██║     ██╔══██║██║███╗██║
╚██████╗███████╗██║  ██║╚███╔███╔╝
 ╚═════╝╚══════╝╚═╝  ╚═╝ ╚══╝╚══╝  (lite)
`

const PID_FILE = join(STORE_DIR, PID_FILENAME)
// Hard-kill timeout: if graceful shutdown (HTTP drain + releaseLock) has not
// finished in this window, exit so launchd's KeepAlive isn't blocked by a
// hung socket. closeAllConnections (Node 18.2+) normally drains in ms, but
// a browser tab holding a chunked response might still stall close().
const SHUTDOWN_HARD_KILL_MS = 5000
// Match own-UID node processes whose argv contains the dashboard binary
// path, followed by whitespace or end-of-string. The delimiters are load-
// bearing: without them, `\b` matched `dist/index.js.map`, `dist/index.js.bak`
// and other sibling files, and unrelated editor/bundler processes touching
// those files would get SIGKILLed on startup.
const DASHBOARD_BINARY_PATTERN = /(?:^|[\s/])(?:dist\/index\.js|src\/index\.ts)(?:\s|$)/

// Own-install affinity guard for the takeover kill. The binary pattern alone
// matches ANY dashboard argv of this product under the same UID -- including a SECOND
// install's live process (federation makes multi-install machines a supported
// reality, and dev/test copies always existed). Only processes that belong to
// THIS install may be taken over: an absolute argv must contain PROJECT_ROOT,
// a relative argv ("node dist/index.js" via npm start) must have its cwd
// inside PROJECT_ROOT. A process we cannot attribute is left alone -- failing
// to reclaim our own port surfaces as EADDRINUSE (handled downstream), while
// killing a stranger's dashboard would be silent data-plane damage.
function processCwd(pid: number): string | null {
  try {
    // Linux: cheap and exact.
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch { /* not Linux or no access; try lsof (macOS) */ }
  // Resolved-path lsof (LSOFPATH805): a bare `lsof` was command-not-found under
  // the launchd PATH and silently returned null on the live box.
  const raw = runLsof(['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], 2000)
  if (raw == null) return null
  const line = raw.split('\n').find((l) => l.startsWith('n'))
  return line ? line.slice(1) : null
}

function argvBelongsToThisInstall(argv: string, pid: number): boolean {
  // Boundary-suffixed so /path/marveen never matches /path/marveen2.
  if (argv.includes(PROJECT_ROOT + '/')) return true
  const cwd = processCwd(pid)
  return cwd !== null && (cwd === PROJECT_ROOT || cwd.startsWith(PROJECT_ROOT + '/'))
}

// Build the I/O surface used by process-lock.ts. Kept here so the pure
// module stays testable with a mock ctx and never imports node:child_process
// or node:fs directly.
function buildProcessLockContext(): ProcessLockContext {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  // realpath so this compares equal against /proc/<pid>/cwd, which the
  // kernel always reports fully symlink-resolved -- an un-resolved
  // PROJECT_ROOT (e.g. reached via a symlinked path) would otherwise never
  // match even for our own genuine predecessor.
  let selfProjectRoot: string | null
  try {
    selfProjectRoot = realpathSync(PROJECT_ROOT)
  } catch {
    selfProjectRoot = null
  }
  return {
    currentPid: process.pid,
    uid,
    selfProjectRoot,
    getProcessCwd(pid: number): string | null {
      // Resolve the PID's cwd on BOTH platforms via the shared processCwd
      // helper: /proc on Linux, `lsof -a -p <pid> -d cwd` on macOS. A previous
      // version was /proc-only, which returned null for every pid on macOS (no
      // /proc) and silently disabled the byBinary single-instance reclaim on
      // the production platform. realpath the result so it compares equal to
      // selfProjectRoot (also realpath'd) -- two different-looking paths to the
      // same directory (symlink / bind mount) must still match. If the path is
      // gone by the time we realpath, fall back to the raw value.
      const cwd = processCwd(pid)
      if (cwd == null) return null
      try {
        return realpathSync(cwd)
      } catch {
        return cwd
      }
    },
    listPortHolders(port: number): number[] {
      // Resolved-path lsof (LSOFPATH805): under the launchd PATH the old bare
      // `lsof -ti` was command-not-found and silently returned [], so this
      // port-holder probe -- which the single-instance reclaim depends on --
      // found no one on the live box. runLsof resolves an absolute lsof and
      // warns loudly if none exists rather than returning a silent empty.
      const raw = (runLsof(['-ti', `:${port}`], 3000) ?? '').trim()
      if (!raw) return []
      return raw.split('\n').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0)
    },
    listOwnProcessesMatching(pattern: RegExp): number[] {
      // `ps -A -o pid=,uid=,args=` emits `<pid> <uid> <full argv>` per row.
      // Filter to own-UID rows whose argv matches `pattern`. Known edge
      // case: an argv that contains a literal newline will be split across
      // physical lines; such rows are dropped. Not a practical concern for
      // node/tsx invocations, but worth noting.
      try {
        const raw = execFileSync('/bin/ps', ['-Ao', 'pid=,uid=,args='], { timeout: 3000, encoding: 'utf-8' })
        const out: number[] = []
        for (const line of raw.split('\n')) {
          const trimmed = line.trimStart()
          if (!trimmed) continue
          const m = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/)
          if (!m) continue
          const pid = parseInt(m[1], 10)
          const rowUid = parseInt(m[2], 10)
          const argv = m[3]
          if (!Number.isFinite(pid) || pid <= 0) continue
          if (pid === process.pid) continue
          if (uid != null && rowUid !== uid) continue
          if (!pattern.test(argv)) continue
          if (!argvBelongsToThisInstall(argv, pid)) continue
          out.push(pid)
        }
        return out
      } catch {
        return []
      }
    },
    getProcessCommand(pid: number): string | null {
      try {
        return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000, encoding: 'utf-8' }).trim() || null
      } catch {
        return null
      }
    },
    processBelongsToThisInstall(pid: number): boolean {
      // The same attribution the binary-pattern path applies in
      // listOwnProcessesMatching: argv under PROJECT_ROOT, or cwd under it.
      // A PID that is gone (no argv) is not ours to signal.
      try {
        const argv = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'args='], { timeout: 2000, encoding: 'utf-8' }).trim()
        return argv !== '' && argvBelongsToThisInstall(argv, pid)
      } catch {
        return false
      }
    },
    getProcessUid(pid: number): number | null {
      try {
        const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid='], { timeout: 2000, encoding: 'utf-8' }).trim()
        const parsed = parseInt(out, 10)
        return Number.isFinite(parsed) ? parsed : null
      } catch {
        return null
      }
    },
    signal(pid: number, sig): 'sent' | 'gone' {
      try {
        process.kill(pid, sig as NodeJS.Signals | 0)
        return 'sent'
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return 'gone'
        // EPERM and others: the process exists but we can't probe. Rethrow
        // so callers treat it as "still alive".
        throw err
      }
    },
    sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms))
    },
    log: {
      info: (obj, msg) => logger.info(obj, msg),
      warn: (obj, msg) => logger.warn(obj, msg),
      error: (obj, msg) => logger.error(obj, msg),
    },
  }
}

function readRecordedPidFrom(path: string): number | null {
  try {
    const raw = readFileSync(path, 'utf-8').trim()
    // Strict parse: only pure digits. Guards against truncated writes
    // ("12345" partially landed as "1"), empty files from a crash between
    // openSync and writeSync, or accidental free-form content.
    if (!/^\d+$/.test(raw)) return null
    const parsed = parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

// Legitimacy check for the PID recorded in the pidfile. True only if the PID
// looks like a previous dashboard instance (own UID + node/tsx + argv
// matches the binary pattern). Prevents the acquire loop from SIGTERMing an
// unrelated process whose PID happens to appear in a stale pidfile (PID
// recycling on long-lived systems is routine).
function isLegitimateDashboardPid(pid: number, procCtx: ProcessLockContext): boolean {
  const cmd = procCtx.getProcessCommand(pid)
  if (cmd == null) return false
  if (procCtx.uid != null) {
    const ownerUid = procCtx.getProcessUid(pid)
    if (ownerUid == null || ownerUid !== procCtx.uid) return false
  }
  if (!/node|tsx/i.test(cmd)) return false
  const matches = procCtx.listOwnProcessesMatching(DASHBOARD_BINARY_PATTERN)
  return matches.includes(pid)
}

function buildPidfileLockContext(procCtx: ProcessLockContext): PidfileLockContext {
  return {
    tryCreateExclusive(path, pid) {
      try {
        const fd = openSync(path, 'wx')
        try {
          // Short-writes can legally return fewer bytes than requested.
          // writeBufferFully loops until the buffer is fully drained; if
          // we crash mid-write the file is left truncated and
          // readRecordedPidFrom will reject it as non-digits.
          writeBufferFully(
            (b, off, len) => writeSync(fd, b, off, len),
            Buffer.from(String(pid)),
          )
        } finally {
          closeSync(fd)
        }
        return 'created'
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists'
        throw err
      }
    },
    readRecordedPid(path) {
      return readRecordedPidFrom(path)
    },
    unlinkIfMatches(path, expected) {
      // Re-read just before unlink so a third party's freshly-won lock
      // (O_EXCL'd after our SIGTERM'd predecessor exited) survives. Not
      // atomic w.r.t. an interleaved rewrite: if the file is rewritten
      // between our read and the unlink, we could still delete the new
      // file. The winning side's openSync('wx') is atomic, so the worst
      // case is a spurious removal plus one more acquire-loop iteration,
      // not a double-acquire.
      try {
        const raw = readFileSync(path, 'utf-8').trim()
        const current: number | null = /^\d+$/.test(raw) ? parseInt(raw, 10) : null
        if (current !== expected) return
        unlinkSync(path)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
        throw err
      }
    },
    probeAlive(pid) {
      try {
        process.kill(pid, 0)
        return true
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return false
        // Non-ESRCH: rethrow so the caller is conservative (assumes alive).
        throw err
      }
    },
    sendTerm(pid) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return
        throw err
      }
    },
    isLegitimatePredecessor(pid) {
      return isLegitimateDashboardPid(pid, procCtx)
    },
    sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    },
    log: {
      info: (obj, msg) => logger.info(obj, msg),
      warn: (obj, msg) => logger.warn(obj, msg),
      error: (obj, msg) => logger.error(obj, msg),
    },
  }
}

// Fresh-startup race short-circuit. When two dashboard processes start
// near-simultaneously, acquirePortLock would see the loser's peer as a
// zombie (alive + binary-pattern match, but not yet listening on the port)
// and SIGKILL it before the peer ever got a chance to install its signal
// handlers. That's exactly the "startup race kills the winner mid-init"
// scenario. Check the pidfile FIRST: if it already records a legitimate
// alive peer that isn't listening on the port yet, the peer is mid-init
// and we're the loser -- defer.
function checkFreshStartupRace(procCtx: ProcessLockContext): void {
  const recorded = readRecordedPidFrom(PID_FILE)
  if (recorded == null || recorded === process.pid) return

  let alive = false
  try {
    const out = procCtx.signal(recorded, 0)
    alive = out === 'sent'
  } catch {
    // Probe failed (e.g. EPERM). We cannot positively detect the race, so
    // we fall through to acquirePortLock which will SIGTERM the matching
    // binary-pattern process. That peer's early signal handler (installed
    // before acquireLock in main) runs graceful shutdown, so even if the
    // peer was mid-init the state is flushed cleanly rather than lost.
    return
  }
  if (!alive) return

  if (!isLegitimateDashboardPid(recorded, procCtx)) return

  // If the peer already holds the listening port, it's a fully-up
  // predecessor (not a mid-init winner). acquirePortLock will handle it.
  const portHolders = procCtx.listPortHolders(WEB_PORT)
  if (portHolders.includes(recorded)) return

  throw new DeferToPeerError(recorded)
}

async function acquireLock(): Promise<void> {
  mkdirSync(STORE_DIR, { recursive: true })

  const procCtx = buildProcessLockContext()

  // Defer BEFORE we start killing things: if the pidfile records a peer
  // that is alive, legitimate, and not yet on the port, we're the loser
  // of a fresh-startup race -- exit 0 without disturbing the winner.
  checkFreshStartupRace(procCtx)

  // Kill any previous instance(s) next: anything holding WEB_PORT, and
  // anything running the dashboard binary (for the zombie case where the
  // port was released but the process survived). The pidfile alone can
  // lie under launchd KeepAlive because each restart overwrites it.
  await acquirePortLock(WEB_PORT, procCtx, { binaryPattern: DASHBOARD_BINARY_PATTERN })

  // Atomic O_EXCL claim on PID_FILE. Serializes any two fresh startups
  // that race past the port check. `onLiveLegitimate: 'defer'` is a
  // belt-and-braces backup -- checkFreshStartupRace above should have
  // already caught the common case, but if the winner wrote its pidfile
  // between those two checks, defer here too.
  await acquirePidfileLock(PID_FILE, process.pid, buildPidfileLockContext(procCtx), {
    onLiveLegitimate: 'defer',
  })
}

// Delete the PID file ONLY if it still points at this process. A zombie
// shutdown path must not nuke the successor's pidfile after the successor
// already overwrote it.
function releaseLock(): void {
  try {
    const recordedPid = readRecordedPidFrom(PID_FILE)
    if (recordedPid !== process.pid) return
    unlinkSync(PID_FILE)
  } catch {
    // best-effort: the pidfile may already be gone (successor unlinked it)
  }
}

// Module-scope runtime state + shutdown hook. Kept out of main() so the
// main().catch handler can reach shutdown when an async init step rejects
// after partial state was already wired up (e.g. initDatabase throws after
// acquireLock wrote the pidfile -- we still need to drop the digest timers
// and release the pidfile on the way out).
let decayInterval: NodeJS.Timeout | null = null
let digestTimer: NodeJS.Timeout | null = null
let digestInterval: NodeJS.Timeout | null = null
let scheduledRunSnapshotSweepInterval: NodeJS.Timeout | null = null
let doneNoticeRecipientInterval: NodeJS.Timeout | null = null
let webServer: HttpServer | null = null
let shuttingDown = false
let exitCode = 0

// SIGTERM flushes (src/web/sigterm-flush.ts) may take this long in total before the database is closed. Kept
// under the process-lock takeover grace (DEFAULT_GRACE_MS in process-lock.ts): a replacing start SIGKILLs this
// process once that grace has passed, so a longer flush would be cut off with the database still open.
const SIGTERM_FLUSH_BUDGET_MS = 1000

// `signal` is the name Node passes to a signal listener; the uncaughtException path calls it without one.
const shutdown = (signal?: string): void => {
  if (shuttingDown) return
  try {
    shuttingDown = true
    logger.info('Leallitas...')
    try { stopInviteMonitor() } catch (err) { logger.warn({ err }, 'stopInviteMonitor threw during shutdown') }
    try { stopChannelRequestWatcher() } catch (err) { logger.warn({ err }, 'stopChannelRequestWatcher threw during shutdown') }
    try { stopStoreWatcher() } catch (err) { logger.warn({ err }, 'stopStoreWatcher threw during shutdown') }
    if (decayInterval) clearInterval(decayInterval)
    if (digestTimer) clearTimeout(digestTimer)
    if (digestInterval) clearInterval(digestInterval)
    if (scheduledRunSnapshotSweepInterval) clearInterval(scheduledRunSnapshotSweepInterval)
    if (doneNoticeRecipientInterval) clearInterval(doneNoticeRecipientInterval)
    // Armed before anything awaits: a flush that hangs must not keep the process from exiting.
    const hardKill = setTimeout(() => {
      logger.warn({ timeoutMs: SHUTDOWN_HARD_KILL_MS }, 'Graceful shutdown timeout, hard exit')
      releaseLock()
      process.exit(exitCode || 1)
    }, SHUTDOWN_HARD_KILL_MS)

    const finish = (): void => {
      try {
        // fire and forget: the process exits right below; the pool end only lets the server see an orderly goodbye
        void closePgBackend().catch(() => undefined)

        if (webServer) {
          try { webServer.closeIdleConnections?.() } catch { /* older node */ }
          try { webServer.closeAllConnections?.() } catch { /* older node */ }
          webServer.close(() => {
            clearTimeout(hardKill)
            releaseLock()
            process.exit(exitCode)
          })
        } else {
          // Early shutdown, before startWebServer ran. Nothing to drain.
          clearTimeout(hardKill)
          releaseLock()
          process.exit(exitCode)
        }
      } catch (err) {
        logger.error({ err }, 'Shutdown threw, exiting anyway')
        releaseLock()
        process.exit(1)
      }
    }

    if (signal === 'SIGTERM') {
      // The desired run-state flush writes to the database: it runs (awaited) BEFORE the database closes.
      void runSigtermFlushes(SIGTERM_FLUSH_BUDGET_MS).then(finish, finish)
    } else {
      finish()
    }
  } catch (err) {
    logger.error({ err }, 'Shutdown threw, exiting anyway')
    releaseLock()
    process.exit(1)
  }
}

async function main(): Promise<void> {
  console.log(BANNER)

  // Install signal handlers EARLIEST so we can respond cleanly to SIGTERM
  // during init. Required to close the fresh-startup race: a concurrent
  // startup will SIGTERM this process via acquirePortLock's binary-pattern
  // kill; without an early handler, default SIGTERM behavior terminates
  // us mid-init with no chance to flush the database or drop the pidfile.
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaughtException')
    exitCode = 1
    shutdown()
  })
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandledRejection')
  })

  // Full-boot sandbox (opt-in, FLEET_SANDBOX_FULL_BOOT=true): refuse before any side effect unless the instance
  // is isolated, off the live port, and running from a transient checkout. Never on in production.
  const fullBootSandbox = fullBootSandboxRequested()
  if (fullBootSandbox) {
    const refusals = fullBootSandboxRefusals({
      isolated: IS_ISOLATED_MODE,
      webPort: WEB_PORT,
      projectRootIsTemporary: isWorktreeRoot(PROJECT_ROOT) || isTemporaryRoot(PROJECT_ROOT, { tmpDir: tmpdir() }),
      // Only the env FILE sets RESPAWN_ENABLED (config.ts reads readEnvFile, not process.env): look at the file's value.
      respawnExplicitlyOff: ['0', 'false'].includes((readEnvFile(['RESPAWN_ENABLED'])['RESPAWN_ENABLED'] ?? '').trim().toLowerCase()),
      tmuxTmpDir: process.env['TMUX_TMPDIR'],
      tmuxEnvSet: process.env['TMUX'] !== undefined,
    })
    if (refusals.length > 0) {
      throw new Error(`${FULL_BOOT_SANDBOX_ENV}=true refused: ${refusals.join('; ')}`)
    }
  }

  // In isolated mode (FLEET_STORE_DIR override) skip takeover/reaper/reconciliation
  // so this instance cannot SIGTERM the production dashboard running on the default port.
  if (!IS_ISOLATED_MODE) {
    await acquireLock()
  } else {
    logger.info('Isolated mode (FLEET_STORE_DIR): skipping port takeover and lock acquisition')
  }

  // Database (PostgreSQL, from FLEET_PG_URL), tenant resolver, RBAC mode and file retirements: bootProcessDatabase
  // (src/process-db-boot.ts). A failing PostgreSQL step throws here and main().catch ends the process.
  await bootProcessDatabase()
  startRbacModeRefresh()

  // Boot marker: record this boot (last_boot, with whether the previous process stopped cleanly) and register the
  // `shutdown-marker` SIGTERM flush. Registered HERE, before startWebServer (which registers the desired run-state
  // flush later), so the marker is the first flush to run inside the SIGTERM budget; SIGINT and SIGKILL leave no
  // marker and read as unclean next boot (the shutdown path is unchanged). Never throws.
  await startBootMarker()

  // An interrupted fleet import leaves staged files and backups behind. Report them (never delete): asynchronous and
  // bounded in depth, count and time, so the boot does not wait for it, and a failure only logs.
  runAs.system('boot-sequence', () => runBootImportLeftoverScan()).catch((err) => logger.warn({ err: err?.message }, 'Fleet import leftover scan failed'))

  // One warning with the COUNT of tenant-less users whose role needs a tenant (a row from before the rule). Report only.
  await runAs.system('boot-sequence', () => warnTenantlessWriteRoleUsers())

  // Turns the ledger hooks spooled while the dashboard was down.
  await runAs.system('boot-sequence', () => flushLedgerSpool())

  // Key files a crashed launch left behind: removed before any agent or worker starts (the heartbeat agent below,
  // the web server's reconciliation and the worker pre-start all come later). Non-fatal: boot goes on either way.
  try {
    const swept = sweepRuntimeSecrets()
    if (swept.removed || swept.failed) logger.info(swept, 'runtime secret files swept at boot')
  } catch (err) {
    logger.warn({ err }, 'runtime secret sweep failed (non-fatal)')
  }

  if (IS_ISOLATED_MODE) {
    if (!fullBootSandbox) {
      // Isolated mode: serve the web dashboard only, no background tasks or agent management.
      // WEB_ONLY=true ensures startWebServer skips all startup project-file writes
      // (ensureAutonomySection, ensureFederationClaudeMdSection, reconcileAgentsOnStartup,
      // hook registration) -- isolated instances must never modify shared project files.
      process.env['WEB_ONLY'] = 'true'
      webServer = await startWebServer(WEB_PORT)
      endDbBootPhase()
      logger.info(`A rendszer fut izolalt modban! Dashboard: http://localhost:${WEB_PORT}`)
      return
    }
    // Full-boot sandbox: WEB_ONLY stays unset, so the runners and startWebServer run in the normal order below.
    // The sandbox refusals above keep every write inside a temporary checkout and the isolated store.
    logger.warn({ envVar: FULL_BOOT_SANDBOX_ENV, webPort: WEB_PORT, projectRoot: PROJECT_ROOT }, 'FULL BOOT SANDBOX: the whole boot runs in an isolated instance (runners and background services on, no port lock)')
  }

  // Backfill embeddings for memories saved before Ollama was available.
  // Fire-and-forget: a missing or slow Ollama instance must not block startup.
  runAs.system('boot-sequence', () => backfillEmbeddings()).then(count => {
    if (count > 0) logger.info({ count }, 'Embedding backfill befejezve')
  }).catch(err => logger.warn({ err }, 'Embedding backfill hiba (Ollama nem elerheto)'))

  // Same fire-and-forget backfill, for workspace_docs saved before this feature existed.
  runAs.system('boot-sequence', () => backfillWorkspaceDocs()).then(count => {
    if (count > 0) logger.info({ count }, 'Workspace doc embedding backfill befejezve')
  }).catch(err => logger.warn({ err }, 'Workspace doc embedding backfill hiba (Ollama nem elerheto)'))

  // Memory decay (24h cycle)
  await runAs.system('memory-decay', () => runDecaySweep())
  decayInterval = setInterval(systemJob('memory-decay', () => { runDecaySweep().catch((err) => logger.warn({ err }, 'Memory decay sweep failed')) }), 24 * 60 * 60 * 1000)

  // Scheduled-task run snapshot retention: hourly cadence, 7-day age
  // cutoff with a per-task floor of the most recent 20 (see
  // web/scheduled-run-snapshot.ts).
  sweepScheduledRunSnapshots()
  scheduledRunSnapshotSweepInterval = setInterval(() => sweepScheduledRunSnapshots(), 60 * 60 * 1000)
  logger.info('Memoria leepulesi ciklus beallitva (24 oras)')

  // The done-notice recipient in the vault against what the owner saved on the dashboard: now and hourly.
  doneNoticeRecipientInterval = startDoneNoticeRecipientWatch()

  // Daily digest at 23:00. Timer handles kept so shutdown can drop them.
  function scheduleDailyDigest() {
    const now = new Date()
    const target = new Date(now)
    target.setHours(23, 0, 0, 0)
    if (target <= now) target.setDate(target.getDate() + 1)
    const msUntil = target.getTime() - now.getTime()
    const digest = systemJob('daily-digest', () => {
      runDailyDigest(ALLOWED_CHAT_ID).catch((err) =>
        logger.error({ err }, 'Napi naplo hiba')
      )
    })
    digestTimer = setTimeout(() => {
      digest()
      digestInterval = setInterval(digest, 24 * 60 * 60 * 1000)
    }, msUntil)
    logger.info({ nextRun: target.toLocaleString('hu-HU') }, 'Napi naplo utemezve')
  }
  scheduleDailyDigest()

  // Heartbeat -- 2026-06-02 architecture switch: the dedicated channel-less
  // `heartbeat` sub-agent now handles the hourly summary via the scheduled-
  // task runner. The legacy native scheduler was the source of the main agent's
  // self-poll loop that caused channel-disconnect every fire; it has been
  // removed, and nothing here starts a heartbeat timer.
  // The heartbeat sub-agent is OFF by default. It auto-starts only when it
  // is explicitly opted in (HEARTBEAT_AGENT_ENABLED) AND this host owns the
  // respawn gate -- a fresh or upgrading install must not silently spawn a
  // sub-agent that reads the operator's calendar and DB, and a gated-off
  // machine (e.g. a dev box) must not fight the production host over the
  // channel.
  // Linux credentials-guard, once at boot before any agent starts (opt-in,
  // default OFF, no-op on macOS). Retires the rotating credentials.json so
  // even the systemd-managed main channels agent comes up on the stable
  // setup-token; startAgentProcess re-runs it per launch for self-healing.
  // Was previously nested inside the heartbeat-agent boot branch below, so on
  // any install with the heartbeat sub-agent disabled (the common case) this
  // never ran at boot at all (found 2026-07-13 while diagnosing recurring
  // dead-token incidents).
  await renameSharedCredentialsIfSafe()

  // Fleet-token boot pass, DEFERRED and fire-and-forget: it live-probes a
  // credential (one real `claude -p` call, up to 60s) so it must never block
  // boot. Backfills store/.claude-oauth-token from a terminal-pasted
  // `claude setup-token` (which lands only in ~/.claude/.credentials.json and
  // silently disables per-agent isolation AND the rename guard -- 2026-07-15
  // bootcamp root gap), validates a never-verified existing fleet token, and
  // quarantines one the probe proves dead.
  setTimeout(() => {
    runAs.system('boot-sequence', () => fleetTokenBootPass())
      .then((result) => logger.info({ result }, 'credentials-guard: fleet-token boot pass'))
      .catch((err) => logger.warn({ err }, 'credentials-guard: fleet-token boot pass failed'))
  }, 15_000)

  if (shouldBootHeartbeatAgent({ respawnEnabled: RESPAWN_ENABLED, agentEnabled: HEARTBEAT_AGENT_ENABLED })) {
    ensureHeartbeatAgent()
    logger.info({ agent: HEARTBEAT_AGENT_NAME }, 'Heartbeat agent scaffold ensured (channel-less, dashboard-hidden)')
    const heartbeatStart = await startAgentProcess(HEARTBEAT_AGENT_NAME)
    if (heartbeatStart.ok) {
      logger.info({ agent: HEARTBEAT_AGENT_NAME }, 'Heartbeat agent started')
    } else if (heartbeatStart.error === 'conflict') {
      logger.info({ agent: HEARTBEAT_AGENT_NAME }, 'Heartbeat agent already running')
    } else {
      logger.warn({ error: heartbeatStart.error }, 'Heartbeat agent failed to start (legacy native heartbeat is NOT a fallback any more)')
    }
  } else {
    logger.info('Heartbeat agent boot-start skipped (set HEARTBEAT_AGENT_ENABLED=1 on the respawn host to enable)')
  }

  // Discord-only: ensure the operator-configured DISCORD_CHANNEL_ID is
  // in access.groups so the plugin's outbound `reply` tool can send to
  // server channels without a manual `/discord:access group add` step.
  // No-op for non-discord providers.
  ensureDiscordChannelGroup()

  // Telegram invite auto-approve monitor (one-click pairing).
  startInviteMonitor(MAIN_AGENT_ID, AGENTS_BASE_DIR)

  // Slack channel request watcher (audit.jsonl -> pending_channel_requests).
  startChannelRequestWatcher().catch((err) => logger.warn({ err }, 'Channel request watcher failed to start'))

  // Store file audit watcher
  startStoreWatcher()

  // Web dashboard
  webServer = await startWebServer(WEB_PORT)
  // The boot sequence is over: from here a db call without a context is unexpected (db/context.ts).
  endDbBootPhase()

  logger.info(`A rendszer fut! Dashboard: http://localhost:${WEB_PORT}`)
  logger.info('Telegram kommunikacio: Claude Code Channels kezeli')
}

main().catch((err) => {
  if (err instanceof DeferToPeerError) {
    logger.info({ peerPid: err.peerPid }, 'Peer dashboard already claimed the pidfile, exiting quietly')
    process.exit(0)
  }
  // Route through shutdown() so any partial init (digest timers, decay
  // interval) is drained before exit. shutdown() is
  // idempotent and no-ops if a signal handler already ran; in that case
  // we must NOT overwrite the exit code the handler already chose --
  // otherwise a clean SIGTERM plus a concurrent unrelated async rejection
  // would report crash when the operator expected 0.
  logger.error({ err }, 'Vegzetes hiba')
  // 78 = refused on purpose (PostgreSQL-only build, no URL): the unit does not restart it; anything else is a crash, 1
  if (!shuttingDown) exitCode = refusalExitCode(err) ?? 1
  shutdown()
})
