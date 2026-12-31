// Size cap for the service logs (dashboard, PostgreSQL): compress the file, prove the archive, then empty the file
// in place (copytruncate).
//
// The writers (node, postgres) hold these files open in append mode, so after the truncation they go on writing at
// the new end: no restart, no rename, no sudo. A writer that does not append (a `>` redirect) would leave a hole,
// which is why the start commands of this repo use `>>`.
//
// One call touches the original: the ftruncate. It runs only when every byte up to the current size of the file is
// in an archive that was read back and compared. What a writer appends between that last size check and the
// truncation (microseconds) is lost: the price of copytruncate.
//
// No import from src/: the tool must also run by hand while PostgreSQL or the dashboard is down.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024
export const DEFAULT_KEEP = 5
/** Each chunk is one gzip member; gunzip reads the members of a file as one stream. */
const CHUNK_BYTES = 4 * 1024 * 1024
/** How many times the lines written meanwhile are picked up before the file is left alone. */
export const MAX_SETTLE_ROUNDS = 20

export const USAGE = 'usage: log-rotate (--agent-id <id> | --file <path>...) [--max-bytes <n>] [--keep <n>]'

/** A refusal with a short code: what reaches the alert. Log content never goes into a message. */
export class RotateError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** Points between two steps of one rotation, for the tests to act on the files there. */
export type RotateStage = 'copied' | 'verified' | 'settling'

export interface RotateOptions {
  maxBytes?: number
  keep?: number
  now?: () => Date
  onStage?: (stage: RotateStage) => void
}

export type RotateResult =
  | { status: 'missing' }
  | { status: 'below-threshold' }
  | { status: 'rotated'; archive: string; bytes: number }

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code

function writeAll(fd: number, data: Buffer, at: number): void {
  for (let done = 0; done < data.length;) done += fs.writeSync(fd, data, done, data.length - done, at + done)
}

function readAll(fd: number, into: Buffer, at: number): void {
  for (let done = 0; done < into.length;) {
    const n = fs.readSync(fd, into, done, into.length - done, at + done)
    if (n === 0) throw new RotateError('verify-failed')
    done += n
  }
}

interface Member { at: number; packed: number; raw: number; digest: string }

/** The archive being written: a sequence of gzip members, each checked against the digest of what was read. */
class Archive {
  private readonly members: Member[] = []
  private end = 0
  private checked = 0

  constructor(private readonly fd: number) {}

  /** Appends bytes [from, to) of the source file. */
  append(source: number, from: number, to: number): void {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, to - from))
    for (let pos = from; pos < to;) {
      const n = fs.readSync(source, buf, 0, Math.min(buf.length, to - pos), pos)
      if (n === 0) throw new RotateError('shrunk')
      const chunk = buf.subarray(0, n)
      const packed = gzipSync(chunk)
      writeAll(this.fd, packed, this.end)
      this.members.push({ at: this.end, packed: packed.length, raw: n, digest: sha256(chunk) })
      this.end += packed.length
      pos += n
    }
  }

  /** fsync, then read back and compare every member that was not checked yet. */
  seal(): void {
    fs.fsyncSync(this.fd)
    for (; this.checked < this.members.length; this.checked++) {
      const member = this.members[this.checked]!
      const packed = Buffer.alloc(member.packed)
      readAll(this.fd, packed, member.at)
      let raw: Buffer
      try {
        raw = gunzipSync(packed)
      } catch {
        throw new RotateError('verify-failed')
      }
      if (raw.length !== member.raw || sha256(raw) !== member.digest) throw new RotateError('verify-failed')
    }
  }
}

/** True when `path` is still the file behind `fd` (nobody renamed, replaced or removed it). */
function isSameFile(path: string, fd: number): boolean {
  try {
    const byPath = fs.lstatSync(path)
    const byFd = fs.fstatSync(fd)
    return byPath.ino === byFd.ino && byPath.dev === byFd.dev
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false
    throw err
  }
}

function syncDir(dir: string): void {
  const fd = fs.openSync(dir, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

const utcStamp = (at: Date): string => at.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

/** The names this tool writes for one log, and nothing else: `<log>.<YYYYMMDD-HHMMSS>.gz` plus `suffix`. */
function ownFiles(dir: string, log: string, suffix: '' | '.tmp'): string[] {
  const head = `${log}.`
  const tail = new RegExp(`^\\d{8}-\\d{6}\\.gz${suffix.replace('.', '\\.')}$`)
  return fs.readdirSync(dir).filter(f => f.startsWith(head) && tail.test(f.slice(head.length))).sort()
}

/** Keeps the archive just written and the `keep - 1` newest of the others. */
function prune(dir: string, log: string, current: string, keep: number): void {
  const others = ownFiles(dir, log, '').filter(f => f !== current)
  for (const f of others.slice(0, Math.max(0, others.length - (keep - 1)))) fs.unlinkSync(join(dir, f))
}

// --- Lock -------------------------------------------------------------------
// One lock per log file, holding the pid of its owner. It is broken only when that process is gone, never because it
// is old: two runs on one file could empty it of lines that neither of them has archived.

function tryLink(from: string, to: string): boolean {
  try {
    fs.linkSync(from, to)
    return true
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false
    throw err
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return errorCode(err) !== 'ESRCH'
  }
}

function assertHolderGone(lock: string): void {
  let text: string
  try {
    text = fs.readFileSync(lock, 'utf8')
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return
    throw err
  }
  if (!/^[1-9]\d*$/.test(text)) throw new RotateError('lock-unreadable')
  if (isAlive(Number(text))) throw new RotateError('locked')
}

/** Returns the release function. The pid is written first and the file linked into place, so a lock is never empty. */
function acquireLock(lock: string): () => void {
  const own = `${lock}.${process.pid}`
  fs.rmSync(own, { force: true })
  try {
    fs.writeFileSync(own, String(process.pid), { flag: 'wx', mode: 0o600 })
    if (!tryLink(own, lock)) {
      assertHolderGone(lock)
      // Only one run at a time may remove a dead lock; the holder is read again under this guard, so what gets
      // removed can never be the fresh lock of another run.
      const guard = `${lock}.break`
      if (!tryLink(own, guard)) throw new RotateError('lock-break-pending')
      try {
        assertHolderGone(lock)
        fs.rmSync(lock, { force: true })
        if (!tryLink(own, lock)) throw new RotateError('locked')
      } finally {
        fs.rmSync(guard, { force: true })
      }
    }
  } finally {
    fs.rmSync(own, { force: true })
  }
  return () => fs.rmSync(lock, { force: true })
}

// --- Rotation ---------------------------------------------------------------

export function rotateLog(path: string, options: RotateOptions = {}): RotateResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  let found: fs.Stats
  try {
    found = fs.lstatSync(path)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { status: 'missing' }
    throw err
  }
  // lstat: a symlink is refused here, so the truncation cannot be pointed at another file.
  if (!found.isFile()) throw new RotateError('not-a-regular-file')
  if (found.size < maxBytes) return { status: 'below-threshold' }

  const release = acquireLock(`${path}.rotate-lock`)
  try {
    return rotateLocked(path, maxBytes, options)
  } finally {
    release()
  }
}

function rotateLocked(path: string, maxBytes: number, options: RotateOptions): RotateResult {
  const dir = dirname(path)
  const log = basename(path)
  // One descriptor from the first read to the truncation.
  const source = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW)
  let out: number | undefined
  let tmp: string | undefined
  let published: string | undefined
  let archived = 0
  let truncated = false
  try {
    const stats = fs.fstatSync(source)
    if (!stats.isFile()) throw new RotateError('not-a-regular-file')
    if (stats.size < maxBytes) return { status: 'below-threshold' }

    // Leftovers of a killed run. Safe: the lock is ours.
    for (const f of ownFiles(dir, log, '.tmp')) fs.unlinkSync(join(dir, f))
    const volume = fs.statfsSync(dir)
    // Logs compress far better than 4:1, and running out of space midway loses nothing.
    if (volume.bavail * volume.bsize < stats.size / 4) throw new RotateError('low-space')

    const name = `${log}.${utcStamp((options.now ?? (() => new Date()))())}.gz`
    const final = join(dir, name)
    tmp = `${final}.tmp`
    out = fs.openSync(tmp, 'wx+', 0o600)
    fs.fchmodSync(out, 0o600)
    const archive = new Archive(out)
    archive.append(source, 0, stats.size)
    archived = stats.size
    options.onStage?.('copied')
    archive.seal()
    options.onStage?.('verified')

    // link, not rename: an archive that already has this name is never replaced.
    if (!tryLink(tmp, final)) throw new RotateError('archive-exists')
    published = final
    fs.unlinkSync(tmp)
    tmp = undefined
    syncDir(dir)
    fs.fchmodSync(source, 0o600)

    // Pick up what was written meanwhile, until the file holds nothing the archive lacks.
    for (let round = 0; ; round++) {
      options.onStage?.('settling')
      if (!isSameFile(path, source)) throw new RotateError('replaced')
      const size = fs.fstatSync(source).size
      if (size < archived) throw new RotateError('shrunk')
      if (size === archived) break
      if (round === MAX_SETTLE_ROUNDS) throw new RotateError('never-settled')
      archive.append(source, archived, size)
      archive.seal()
      archived = size
    }
    fs.ftruncateSync(source, 0)
    truncated = true
    prune(dir, log, name, options.keep ?? DEFAULT_KEEP)
    return { status: 'rotated', archive: final, bytes: archived }
  } finally {
    if (tmp !== undefined) fs.rmSync(tmp, { force: true })
    // A run that did not truncate leaves no archive behind, or hourly failures would fill the disk. Except when the
    // file no longer holds what was archived (someone else emptied or moved it): then this may be the only copy.
    if (!truncated && published !== undefined && isSameFile(path, source) && fs.fstatSync(source).size >= archived) {
      fs.rmSync(published, { force: true })
    }
    if (out !== undefined) fs.closeSync(out)
    fs.closeSync(source)
  }
}

// --- Command line -----------------------------------------------------------

export interface Args { agentId?: string; files: string[]; maxBytes: number; keep: number }

export function parseArgs(argv: readonly string[]): Args | undefined {
  const args: Args = { files: [], maxBytes: DEFAULT_MAX_BYTES, keep: DEFAULT_KEEP }
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (value === undefined || value === '') return undefined
    if (flag === '--file') args.files.push(value)
    else if (flag === '--agent-id' && /^[A-Za-z0-9_-]+$/.test(value)) args.agentId = value
    else if (flag === '--max-bytes' && /^[1-9]\d*$/.test(value)) args.maxBytes = Number(value)
    else if (flag === '--keep' && /^[1-9]\d*$/.test(value)) args.keep = Number(value)
    else return undefined
  }
  return args.agentId === undefined && args.files.length === 0 ? undefined : args
}

export interface Places {
  /** The install directory (the checkout). */
  root: string
  home: string
  brewPrefixes?: readonly string[]
}

/** The logs of one install: the places its service units and start scripts write to, and the Homebrew PostgreSQL. */
export function defaultTargets(agentId: string, places: Places): string[] {
  const targets = [
    join(places.home, 'Library', 'Logs', `com.${agentId}.dashboard.out.log`),
    join(places.home, 'Library', 'Logs', `com.${agentId}.dashboard.err.log`),
    join(places.root, 'store', 'dashboard.log'),
    join(places.root, 'store', 'dashboard.error.log'),
    join(places.root, 'logs', 'dashboard.log'),
  ]
  for (const prefix of places.brewPrefixes ?? ['/opt/homebrew', '/usr/local']) {
    const dir = join(prefix, 'var', 'log')
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch (err) {
      if (errorCode(err) === 'ENOENT') continue
      throw err
    }
    for (const name of names.sort()) if (/^postgresql@\d+\.log$/.test(name)) targets.push(join(dir, name))
  }
  return targets
}

/**
 * Exit code: 0 when every target is fine (rotated, small or absent), 1 when any of them failed (the others were still
 * handled), 2 for a bad command line. The stderr lines are what the command task puts into its alert.
 */
export function runLogRotate(
  argv: readonly string[],
  places: Places,
  print: { out: (line: string) => void; err: (line: string) => void },
): number {
  const args = parseArgs(argv)
  if (args === undefined) {
    print.err(USAGE)
    return 2
  }
  const targets = args.files.length > 0 ? args.files : defaultTargets(args.agentId!, places)
  let failed = false
  for (const path of targets) {
    try {
      const result = rotateLog(path, { maxBytes: args.maxBytes, keep: args.keep })
      if (result.status === 'rotated') print.out(`log-rotate: rotated ${basename(path)} (${result.bytes} bytes)`)
    } catch (err) {
      failed = true
      print.err(`log-rotate: ${basename(path)}: ${err instanceof RotateError ? err.code : errorCode(err) ?? 'error'}`)
    }
  }
  return failed ? 1 : 0
}
