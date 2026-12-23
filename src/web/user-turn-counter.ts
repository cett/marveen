import type { Stats } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'

// Counts the "real" user turns (operator prompts, channel messages) in the Claude Code
// session JSONL files under ~/.claude/projects/. The overview asks for two windows per
// request. A full read of every file on each request blocked the server for seconds, so
// the counter keeps, per file, how far it has been read and the timestamps of the turns
// it counted:
//   - a call reads only the bytes appended since the previous call, at line boundaries;
//   - reads are chunked and the event loop gets a turn between chunks;
//   - concurrent calls share a read that is already in progress;
//   - turn timestamps older than the retention window are dropped, and files that are
//     gone are forgotten.
// Timestamps are kept per turn, not per day: the "yesterday" window starts 24 hours before
// today's local midnight, which is not a midnight on the days around a DST change.
// The result equals a full scan's for any window that starts inside the retention window.

export const CHUNK_BYTES = 1024 * 1024
const HEAD_BYTES = 64
const RETAIN_DAYS = 2
const MAX_COVER_ATTEMPTS = 3
const NEWLINE = 0x0a

interface FileState {
  dev: number
  ino: number
  pos: number // bytes consumed; always the end of a complete line
  head: Buffer // first bytes of the file when it was first read; detects a rewrite in place
  turnTs: number[] // timestamps (ms) of the counted turns among the consumed lines
  halted: boolean // a JSON `null` line: the full-scan counter stopped reading this file there
  reading?: Promise<void>
}

const files = new Map<string, FileState>()
let totalBytesRead = 0

export interface UserTurnCounterStats {
  trackedFiles: number
  trackedTurns: number
  bytesRead: number
}

export function userTurnCounterStats(): UserTurnCounterStats {
  let trackedTurns = 0
  for (const st of files.values()) trackedTurns += st.turnTs.length
  return { trackedFiles: files.size, trackedTurns, bytesRead: totalBytesRead }
}

export function defaultProjectsRoot(): string {
  return join(homedir(), '.claude', 'projects')
}

function retentionFloorMs(nowMs: number): number {
  const d = new Date(nowMs)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - RETAIN_DAYS)
  return d.getTime()
}

// Number of user turns with fromMs <= ts < toMs. Only files whose mtime is at or after
// fromMs are considered, as the full-scan counter did. Throws a RangeError for a window
// that starts before the retention window, because those turns are no longer kept.
export async function countUserTurns(
  fromMs: number,
  toMs: number = Number.POSITIVE_INFINITY,
  root: string = defaultProjectsRoot(),
): Promise<number> {
  const floor = retentionFloorMs(Date.now())
  if (fromMs < floor) {
    throw new RangeError('countUserTurns: window starts before the retention window')
  }
  const seen = new Set<string>()
  let total = 0
  try {
    for (const projectDir of await readdir(root)) {
      const absDir = join(root, projectDir)
      let dirStat: Stats
      try { dirStat = await stat(absDir) } catch { continue }
      if (!dirStat.isDirectory()) continue
      for (const fname of await readdir(absDir)) {
        if (!fname.endsWith('.jsonl')) continue
        const absFile = join(absDir, fname)
        seen.add(absFile)
        let fileStat: Stats
        try { fileStat = await stat(absFile) } catch { continue }
        if (fileStat.mtimeMs < fromMs) continue
        let st: FileState
        try {
          st = await coverFile(absFile, fileStat)
        } catch {
          files.delete(absFile) // unreadable: the full-scan counter skipped the file as well
          continue
        }
        for (const ts of st.turnTs) {
          if (ts >= fromMs && ts < toMs) total++
        }
      }
    }
  } catch { /* unreadable root or project dir: count what was reached, as before */ }
  pruneFiles(root, seen, floor)
  return total
}

function pruneFiles(root: string, seen: Set<string>, floor: number): void {
  const prefix = root.endsWith(sep) ? root : root + sep
  for (const [absFile, st] of files) {
    if (absFile.startsWith(prefix) && !seen.has(absFile)) {
      files.delete(absFile)
      continue
    }
    if (st.turnTs.some(ts => ts < floor)) st.turnTs = st.turnTs.filter(ts => ts >= floor)
  }
}

function newFileState(fileStat: Stats): FileState {
  return { dev: fileStat.dev, ino: fileStat.ino, pos: 0, head: Buffer.alloc(0), turnTs: [], halted: false }
}

// Brings the file's state up to at least the size seen by the caller's stat. A read that
// another call already started is awaited, not repeated. Each chunk read is an awaited
// fs call, so the event loop runs between chunks; a chunk is at most CHUNK_BYTES of work.
async function coverFile(absFile: string, fileStat: Stats): Promise<FileState> {
  let st = files.get(absFile)
  if (!st || st.dev !== fileStat.dev || st.ino !== fileStat.ino) {
    st = newFileState(fileStat)
    files.set(absFile, st)
  }
  if (st.pos === fileStat.size && !st.halted) return st
  const cur = st
  for (let attempt = 0; attempt < MAX_COVER_ATTEMPTS; attempt++) {
    if (!cur.reading) {
      cur.reading = readNewBytes(absFile, cur, fileStat.size).finally(() => { cur.reading = undefined })
    }
    await cur.reading
    if (cur.halted || cur.pos >= fileStat.size) break
  }
  return cur
}

function isReplaced(st: FileState, fhStat: Stats, head: Buffer): boolean {
  if (fhStat.dev !== st.dev || fhStat.ino !== st.ino) return true
  if (fhStat.size < st.pos) return true
  return head.length < st.head.length || !head.subarray(0, st.head.length).equals(st.head)
}

function resetFileState(st: FileState): void {
  st.pos = 0
  st.turnTs = []
  st.halted = false
  st.head = Buffer.alloc(0)
}

// Reads the bytes from st.pos up to targetSize, in chunks. Only complete lines are counted;
// an unfinished last line stays unread until its newline arrives (or until it parses as a
// whole JSON object, which the full-scan counter would have counted as well).
async function readNewBytes(absFile: string, st: FileState, targetSize: number): Promise<void> {
  const fh = await open(absFile, 'r')
  try {
    const fhStat = await fh.stat()
    const headBuf = Buffer.alloc(HEAD_BYTES)
    const { bytesRead: headLen } = await fh.read(headBuf, 0, HEAD_BYTES, 0)
    const head = Buffer.from(headBuf.subarray(0, headLen))
    if (st.pos > 0 && isReplaced(st, fhStat, head)) resetFileState(st)
    if (st.pos === 0) {
      st.dev = fhStat.dev
      st.ino = fhStat.ino
      st.head = head
    }
    if (st.halted || targetSize <= st.pos) return

    let readPos = st.pos
    let parts: Buffer[] = []
    let pendingLen = 0
    while (readPos < targetSize) {
      const len = Math.min(CHUNK_BYTES, targetSize - readPos)
      const chunk = Buffer.allocUnsafe(len)
      const { bytesRead: got } = await fh.read(chunk, 0, len, readPos)
      if (got === 0) break // shrank under us: the next call sees the new size
      totalBytesRead += got
      readPos += got
      const data = chunk.subarray(0, got)
      let start = 0
      let nl = data.indexOf(NEWLINE)
      while (nl !== -1) {
        const line = parts.length > 0 ? Buffer.concat([...parts, data.subarray(start, nl)]) : data.subarray(start, nl)
        parts = []
        pendingLen = 0
        countLine(st, line)
        start = nl + 1
        if (st.halted) break
        nl = data.indexOf(NEWLINE, start)
      }
      if (st.halted) {
        st.pos = readPos
        return
      }
      if (start < got) {
        const rest = data.subarray(start)
        parts.push(rest)
        pendingLen += rest.length
      }
      st.pos = readPos - pendingLen
    }
    if (parts.length > 0 && readPos === targetSize && !st.halted) {
      if (countLine(st, Buffer.concat(parts))) st.pos = readPos
    }
  } finally {
    await fh.close()
  }
}

// Same filter as the full-scan counter. Returns false when the line is not JSON yet.
function countLine(st: FileState, line: Buffer): boolean {
  if (line.length === 0) return true
  let e: any
  try {
    e = JSON.parse(line.toString('utf8'))
  } catch {
    return false
  }
  if (e === null) {
    st.halted = true
    return true
  }
  if (e.type !== 'user' || e.isMeta) return true
  const ts = e.timestamp ? Date.parse(e.timestamp) : 0
  if (!ts) return true
  const content = e.message?.content
  if (typeof content === 'string') {
    if (content.startsWith('<local-command') || content.startsWith('<command-name>')) return true
    st.turnTs.push(ts)
  } else if (Array.isArray(content)) {
    const hasToolResult = content.some((b: any) => b && b.type === 'tool_result')
    if (!hasToolResult) st.turnTs.push(ts)
  }
  return true
}
