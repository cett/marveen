import { describe, it, expect, vi, afterEach } from 'vitest'
import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, rename, rm, truncate, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHUNK_BYTES, countUserTurns, userTurnCounterStats } from '../web/user-turn-counter.js'

// The full-scan counter the overview used before the incremental one. It is the reference
// for every differential check below; it is copied here verbatim, with the root as a parameter.
function legacyCountUserTurns(root: string, fromMs: number, toMs: number = Number.POSITIVE_INFINITY): number {
  if (!existsSync(root)) return 0
  let total = 0
  try {
    for (const projectDir of readdirSync(root)) {
      const absDir = join(root, projectDir)
      let stat: ReturnType<typeof statSync>
      try { stat = statSync(absDir) } catch { continue }
      if (!stat.isDirectory()) continue
      for (const fname of readdirSync(absDir)) {
        if (!fname.endsWith('.jsonl')) continue
        const absFile = join(absDir, fname)
        let fstat: ReturnType<typeof statSync>
        try { fstat = statSync(absFile) } catch { continue }
        if (fstat.mtimeMs < fromMs) continue
        try {
          const data = readFileSync(absFile, 'utf-8')
          for (const line of data.split('\n')) {
            if (!line) continue
            let e: any
            try { e = JSON.parse(line) } catch { continue }
            if (e.type !== 'user' || e.isMeta) continue
            const ts = e.timestamp ? Date.parse(e.timestamp) : 0
            if (!ts || ts < fromMs || ts >= toMs) continue
            const content = e.message?.content
            if (typeof content === 'string') {
              if (content.startsWith('<local-command') || content.startsWith('<command-name>')) continue
              total++
            } else if (Array.isArray(content)) {
              const hasToolResult = content.some((b: any) => b && b.type === 'tool_result')
              if (hasToolResult) continue
              total++
            }
          }
        } catch { /* skip unreadable file */ }
      }
    }
  } catch { /* ignore */ }
  return total
}

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000
const roots: string[] = []

async function mkRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'user-turn-counter-'))
  roots.push(root)
  return root
}

async function mkProject(root: string, name = 'proj-a'): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

// The windows the overview asks for, plus a few that do not start at a midnight.
function windowsFor(nowMs: number): Array<[number, number]> {
  const start = new Date(nowMs)
  start.setHours(0, 0, 0, 0)
  const startTs = start.getTime()
  return [
    [startTs, Number.POSITIVE_INFINITY],
    [startTs - DAY, startTs],
    [nowMs - 3 * HOUR, Number.POSITIVE_INFINITY],
    [startTs - HOUR, startTs + HOUR],
  ]
}

const iso = (ms: number): string => new Date(ms).toISOString()

function turnLine(ts: number, content: unknown = 'hello'): string {
  return JSON.stringify({ type: 'user', timestamp: iso(ts), message: { role: 'user', content } })
}
function toolResultLine(ts: number): string {
  return JSON.stringify({
    type: 'user', timestamp: iso(ts),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  })
}
function textBlockLine(ts: number): string {
  return JSON.stringify({
    type: 'user', timestamp: iso(ts),
    message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  })
}
function metaLine(ts: number): string {
  return JSON.stringify({ type: 'user', isMeta: true, timestamp: iso(ts), message: { role: 'user', content: 'meta' } })
}
function localCommandLine(ts: number): string {
  return turnLine(ts, '<local-command-stdout>ok</local-command-stdout>')
}
function commandNameLine(ts: number): string {
  return turnLine(ts, '<command-name>/clear</command-name>')
}
function assistantLine(ts: number): string {
  return JSON.stringify({ type: 'assistant', timestamp: iso(ts), message: { role: 'assistant', content: 'yes' } })
}

// Deterministic PRNG (mulberry32), so a failing seed can be replayed.
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomLine(rand: () => number, nowMs: number): string {
  const ts = nowMs - 40 * HOUR + Math.floor(rand() * 48 * HOUR)
  const pick = rand()
  if (pick < 0.35) return turnLine(ts, 'plain')
  if (pick < 0.45) return turnLine(ts, 'é'.repeat(1 + Math.floor(rand() * 50))) // multi-byte
  if (pick < 0.52) return textBlockLine(ts)
  if (pick < 0.6) return toolResultLine(ts)
  if (pick < 0.65) return metaLine(ts)
  if (pick < 0.7) return localCommandLine(ts)
  if (pick < 0.74) return commandNameLine(ts)
  if (pick < 0.8) return assistantLine(ts)
  if (pick < 0.84) return JSON.stringify({ type: 'user', message: { role: 'user', content: 'no timestamp' } })
  if (pick < 0.88) return ''
  if (pick < 0.92) return '{"type":"user","timestamp":' // malformed
  if (pick < 0.94) return turnLine(ts) + '\r' // carriage return before the newline
  return turnLine(ts, 'é'.repeat(3))
}

async function expectMatchesLegacy(root: string, nowMs: number): Promise<void> {
  for (const [from, to] of windowsFor(nowMs)) {
    expect(await countUserTurns(from, to, root)).toBe(legacyCountUserTurns(root, from, to))
  }
}

describe('countUserTurns vs the full-scan counter', () => {
  it('matches on a mixed fixture across projects, for the overview windows', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const a = await mkProject(root, 'proj-a')
    const b = await mkProject(root, 'proj-b')
    const rand = rng(7)
    const linesA = Array.from({ length: 300 }, () => randomLine(rand, now))
    await writeFile(join(a, 's1.jsonl'), linesA.join('\n') + '\n')
    await writeFile(join(a, 's2.jsonl'), [turnLine(now - 1 * HOUR), turnLine(now - 2 * HOUR)].join('\n') + '\n')
    await writeFile(join(b, 's3.jsonl'), 'not a session file\n')
    await writeFile(join(b, 'notes.txt'), turnLine(now) + '\n')
    const total = legacyCountUserTurns(root, windowsFor(now)[0][0])
    expect(total).toBeGreaterThan(20)
    await expectMatchesLegacy(root, now)
  })

  it('ignores a file whose mtime is before the window, as the full scan did', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const old = join(dir, 'old.jsonl')
    await writeFile(old, [turnLine(now - 1 * HOUR), turnLine(now - 2 * HOUR)].join('\n') + '\n')
    const threeDaysAgo = new Date(now - 3 * DAY)
    await utimes(old, threeDaysAgo, threeDaysAgo)
    expect(await countUserTurns(now - 5 * HOUR, Number.POSITIVE_INFINITY, root)).toBe(0)
    expect(legacyCountUserTurns(root, now - 5 * HOUR)).toBe(0)
  })

  it('stops reading a file at a JSON null line, as the full scan did, and keeps the turns before it', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    await writeFile(join(dir, 'halt.jsonl'), [turnLine(now - HOUR), 'null', turnLine(now - HOUR / 2)].join('\n') + '\n')
    await writeFile(join(dir, 'other.jsonl'), turnLine(now - HOUR / 4) + '\n')
    await expectMatchesLegacy(root, now)
    expect(await countUserTurns(now - 2 * HOUR, Number.POSITIVE_INFINITY, root)).toBe(2)
  })

  it('returns 0 for a missing root', async () => {
    const root = join(tmpdir(), 'user-turn-counter-missing-' + Date.now())
    expect(await countUserTurns(Date.now() - HOUR, Number.POSITIVE_INFINITY, root)).toBe(0)
    expect(legacyCountUserTurns(root, Date.now() - HOUR)).toBe(0)
  })

  it('rejects a window that starts before the retention window', async () => {
    const root = await mkRoot()
    await expect(countUserTurns(Date.now() - 5 * DAY, Number.POSITIVE_INFINITY, root)).rejects.toThrow(RangeError)
  })
})

describe('countUserTurns incremental reads', () => {
  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}: matches the full scan after every append, cut at arbitrary bytes`, async () => {
      const root = await mkRoot()
      const dir = await mkProject(root)
      const file = join(dir, 'session.jsonl')
      const rand = rng(seed)
      const now = Date.now()
      const bytes = Buffer.from(Array.from({ length: 600 }, () => randomLine(rand, now)).join('\n') + '\n')
      await writeFile(file, Buffer.alloc(0))
      let off = 0
      while (off < bytes.length) {
        const n = 1 + Math.floor(rand() * (rand() < 0.1 ? 60_000 : 900))
        await appendFile(file, bytes.subarray(off, off + n))
        off += n
        const [startTs] = windowsFor(Date.now())[0]
        expect(await countUserTurns(startTs, Number.POSITIVE_INFINITY, root))
          .toBe(legacyCountUserTurns(root, startTs, Number.POSITIVE_INFINITY))
      }
      await expectMatchesLegacy(root, Date.now())
    }, 60_000)
  }

  it('a second call reads only the bytes appended since the first', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    await writeFile(file, [turnLine(now - HOUR), toolResultLine(now - HOUR), turnLine(now - 1000)].join('\n') + '\n')
    const size1 = statSync(file).size
    const from = windowsFor(now)[0][0]

    let before = userTurnCounterStats().bytesRead
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(userTurnCounterStats().bytesRead - before).toBe(size1)

    before = userTurnCounterStats().bytesRead
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(userTurnCounterStats().bytesRead - before).toBe(0)

    const appended = turnLine(now - 500) + '\n'
    await appendFile(file, appended)
    before = userTurnCounterStats().bytesRead
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(userTurnCounterStats().bytesRead - before).toBe(Buffer.byteLength(appended))
  })

  it('an unfinished last line is not counted until it is complete, and is counted once', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    const first = turnLine(now - HOUR) + '\n'
    const second = turnLine(now - HOUR / 2)
    await writeFile(file, first + second.slice(0, 25))
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(1)
    expect(legacyCountUserTurns(root, from)).toBe(1)

    await appendFile(file, second.slice(25) + '\n' + turnLine(now - 1000) + '\n')
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(3)
    expect(legacyCountUserTurns(root, from)).toBe(3)
  })

  it('a complete last line without a newline is counted once, and not again when the newline comes', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    await writeFile(file, turnLine(now - HOUR) + '\n' + turnLine(now - HOUR / 2))
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(2)
    expect(legacyCountUserTurns(root, from)).toBe(2)

    await appendFile(file, '\n' + turnLine(now - 1000) + '\n')
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(3)
    expect(legacyCountUserTurns(root, from)).toBe(3)
  })

  it('lines that straddle the chunk boundary, with multi-byte characters, are counted exactly', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 'big.jsonl')
    const lines = Array.from({ length: 6 }, (_, i) => turnLine(now - HOUR + i, 'é'.repeat(400_000)))
    lines.push(toolResultLine(now - 100), turnLine(now - 50, 'plain'))
    await writeFile(file, lines.join('\n') + '\n')
    expect(statSync(file).size).toBeGreaterThan(3 * CHUNK_BYTES)
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(7)
    expect(legacyCountUserTurns(root, from)).toBe(7)
  })

  it('a truncated file is re-read from the start', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    await writeFile(file, Array.from({ length: 5 }, (_, i) => turnLine(now - HOUR + i)).join('\n') + '\n')
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(5)

    await writeFile(file, turnLine(now - 100, 'b') + '\n')
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(legacyCountUserTurns(root, from)).toBe(1)
  })

  it('a file rewritten in place with more bytes is re-read from the start', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    await writeFile(file, Array.from({ length: 2 }, (_, i) => turnLine(now - HOUR + i)).join('\n') + '\n')
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(2)

    // Long lines, so the old offset lands in the middle of the first new line.
    await writeFile(file, Array.from({ length: 3 }, (_, i) => turnLine(now - 2000 + i, 'x'.repeat(500))).join('\n') + '\n')
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(legacyCountUserTurns(root, from)).toBe(3)
  })

  it('a file truncated to a prefix of itself is re-read from the start', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    const first = turnLine(now - HOUR) + '\n'
    await writeFile(file, first + Array.from({ length: 4 }, (_, i) => turnLine(now - HOUR + 1 + i)).join('\n') + '\n')
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(5)

    await truncate(file, Buffer.byteLength(first))
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(legacyCountUserTurns(root, from)).toBe(1)
  })

  it('a file replaced by another (new inode) is re-read from the start', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    await writeFile(file, turnLine(now - HOUR) + '\n' + turnLine(now - HOUR + 1) + '\n')
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(2)

    const replacement = join(dir, 'replacement.tmp')
    await writeFile(replacement, turnLine(now - 10, 'other session') + '\n')
    await rename(replacement, file)
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(legacyCountUserTurns(root, from)).toBe(1)
  })

  it('a file replaced by one with the same first 64 bytes but different later bytes is re-read', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    const ts = now - HOUR
    await writeFile(file, turnLine(ts, 'a'.repeat(300)) + '\n' + turnLine(ts + 1) + '\n')
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(2)

    const replacement = join(dir, 'replacement.tmp')
    await writeFile(replacement,
      turnLine(ts, 'b'.repeat(300)) + '\n' + toolResultLine(ts + 2) + '\n' + turnLine(ts + 3) + '\n')
    await rename(replacement, file)
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(legacyCountUserTurns(root, from))
    expect(legacyCountUserTurns(root, from)).toBe(2)
  })

  it('a deleted file stops counting and is forgotten', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const keep = join(dir, 'keep.jsonl')
    const gone = join(dir, 'gone.jsonl')
    await writeFile(keep, turnLine(now - HOUR) + '\n')
    await writeFile(gone, turnLine(now - HOUR) + '\n' + turnLine(now - HOUR) + '\n')
    const from = windowsFor(now)[0][0]
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(3)
    const tracked = userTurnCounterStats().trackedFiles

    await unlink(gone)
    expect(await countUserTurns(from, Number.POSITIVE_INFINITY, root)).toBe(1)
    expect(legacyCountUserTurns(root, from)).toBe(1)
    expect(userTurnCounterStats().trackedFiles).toBe(tracked - 1)
  })

  it('turns older than the retention window are dropped from memory', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    await writeFile(join(dir, 's.jsonl'), [
      turnLine(now - 10 * DAY), turnLine(now - 9 * DAY), turnLine(now - 10 * DAY + 5),
      turnLine(now - HOUR), turnLine(now - 2 * HOUR),
    ].join('\n') + '\n')
    const trackedBefore = userTurnCounterStats().trackedTurns
    const from = windowsFor(now)[1][0]
    expect(await countUserTurns(from, windowsFor(now)[1][1], root)).toBe(legacyCountUserTurns(root, from, windowsFor(now)[1][1]))
    expect(await countUserTurns(now - 3 * HOUR, Number.POSITIVE_INFINITY, root)).toBe(2)
    expect(userTurnCounterStats().trackedTurns - trackedBefore).toBe(2)
  })

  it('concurrent calls share one read of the file and all get the full-scan result', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    await writeFile(file, Array.from({ length: 4 }, (_, i) => turnLine(now - HOUR + i, 'é'.repeat(300_000))).join('\n') + '\n')
    const size = statSync(file).size
    const from = windowsFor(now)[0][0]
    const expected = legacyCountUserTurns(root, from)
    const before = userTurnCounterStats().bytesRead
    const results = await Promise.all([1, 2, 3, 4].map(() => countUserTurns(from, Number.POSITIVE_INFINITY, root)))
    expect(results).toEqual([expected, expected, expected, expected])
    expect(expected).toBe(4)
    expect(userTurnCounterStats().bytesRead - before).toBe(size)
  })

  it('yields to the event loop between chunks while a large file is read', async () => {
    const root = await mkRoot()
    const now = Date.now()
    const dir = await mkProject(root)
    await writeFile(join(dir, 'large.jsonl'), Array.from({ length: 4 }, (_, i) => turnLine(now - HOUR + i, 'a'.repeat(1_200_000))).join('\n') + '\n')
    const from = windowsFor(now)[0][0]
    let ticks = 0
    let running = true
    const spin = (): void => {
      if (!running) return
      ticks++
      setImmediate(spin)
    }
    setImmediate(spin)
    const n = await countUserTurns(from, Number.POSITIVE_INFINITY, root)
    running = false
    expect(n).toBe(4)
    expect(ticks).toBeGreaterThanOrEqual(4)
  })

  it('counts a turn written before midnight as yesterday, and rolls over without double counting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const root = await mkRoot()
    const dir = await mkProject(root)
    const file = join(dir, 's.jsonl')
    const lateYesterday = new Date(2026, 11, 22, 23, 59, 0).getTime()
    vi.setSystemTime(new Date(2026, 11, 22, 23, 59, 30))
    await writeFile(file, turnLine(lateYesterday) + '\n')

    const dec22 = new Date(2026, 11, 22).getTime()
    const dec23 = new Date(2026, 11, 23).getTime()
    expect(await countUserTurns(dec22, Number.POSITIVE_INFINITY, root)).toBe(1)
    expect(legacyCountUserTurns(root, dec22)).toBe(1)

    vi.setSystemTime(new Date(2026, 11, 23, 0, 0, 20))
    // A turn exactly at midnight belongs to the new day; a turn at the window end is excluded.
    await appendFile(file, turnLine(dec23) + '\n' + turnLine(new Date(2026, 11, 23, 0, 0, 5).getTime()) + '\n')
    expect(await countUserTurns(dec23, Number.POSITIVE_INFINITY, root)).toBe(2)
    expect(await countUserTurns(dec22, dec23, root)).toBe(1)
    expect(legacyCountUserTurns(root, dec23)).toBe(2)
    expect(legacyCountUserTurns(root, dec22, dec23)).toBe(1)
  })
})
