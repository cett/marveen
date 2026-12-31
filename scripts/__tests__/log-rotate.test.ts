// Cells of the log rotation. Everything runs on files under a temporary directory. The command line is only ever
// started as a process with --file: with --agent-id it would rotate the real logs of the machine it runs on.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_KEEP,
  DEFAULT_MAX_BYTES,
  defaultTargets,
  parseArgs,
  rotateLog,
  runLogRotate,
  type RotateOptions,
} from '../lib/log-rotate.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const AT = new Date('2026-01-02T03:04:05.000Z')
const LIMIT = 100

let dir: string
let log: string

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'log-rotate-'))
  log = join(dir, 'app.log')
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const lines = (n: number, tag = 'line'): string => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('')
const read = (path: string): string => fs.readFileSync(path, 'utf8')
const unzip = (path: string): string => gunzipSync(fs.readFileSync(path)).toString('utf8')
const entries = (): string[] => fs.readdirSync(dir).sort()
const archives = (): string[] => entries().filter(f => f.endsWith('.gz'))
const rotate = (options: RotateOptions = {}) => rotateLog(log, { maxBytes: LIMIT, now: () => AT, ...options })
const ARCHIVE = 'app.log.20260102-030405.gz'

/** A pid that belonged to a process which has exited. */
const deadPid = (): number => spawnSync('true').pid

describe('rotateLog: what is rotated', () => {
  it('leaves a missing file and a small file alone', () => {
    expect(rotate()).toEqual({ status: 'missing' })
    fs.writeFileSync(log, 'x'.repeat(LIMIT - 1), { mode: 0o644 })
    fs.chmodSync(log, 0o644)

    expect(rotate()).toEqual({ status: 'below-threshold' })

    expect(read(log)).toHaveLength(LIMIT - 1)
    expect(fs.statSync(log).mode & 0o777).toBe(0o644)
    expect(entries()).toEqual(['app.log'])
  })

  it('archives the whole content, empties the file and keeps both private', () => {
    // More than two chunks, so the archive is made of several gzip members.
    const content = lines(900_000)
    expect(content.length).toBeGreaterThan(9 * 1024 * 1024)
    fs.writeFileSync(log, content, { mode: 0o644 })
    fs.chmodSync(log, 0o644)

    const result = rotate()

    expect(result).toEqual({ status: 'rotated', archive: join(dir, ARCHIVE), bytes: content.length })
    expect(unzip(join(dir, ARCHIVE))).toBe(content)
    expect(fs.statSync(log).size).toBe(0)
    expect(fs.statSync(log).mode & 0o777).toBe(0o600)
    expect(fs.statSync(join(dir, ARCHIVE)).mode & 0o777).toBe(0o600)
    expect(entries()).toEqual(['app.log', ARCHIVE])
  })

  it('a writer in append mode goes on at the new end: no hole', () => {
    const writer = fs.openSync(log, 'a')
    try {
      fs.writeSync(writer, lines(50, 'before'))
      rotate()
      fs.writeSync(writer, 'after\n')
    } finally {
      fs.closeSync(writer)
    }
    expect(read(log)).toBe('after\n')
  })

  it.each(['symlink', 'directory'])('refuses a %s', kind => {
    const target = join(dir, 'target')
    fs.writeFileSync(target, lines(50))
    if (kind === 'symlink') fs.symlinkSync(target, log)
    else fs.mkdirSync(log)

    expect(() => rotate()).toThrow('not-a-regular-file')

    expect(read(target)).toBe(lines(50))
    expect(archives()).toEqual([])
  })
})

describe('rotateLog: lines written while it works end up in the archive', () => {
  it.each(['copied', 'verified', 'settling'] as const)('a line appended at %s', stage => {
    fs.writeFileSync(log, lines(50))
    let done = false

    rotate({
      onStage: at => {
        if (at !== stage || done) return
        done = true
        fs.appendFileSync(log, 'late line\n')
      },
    })

    expect(done).toBe(true)
    expect(unzip(join(dir, ARCHIVE))).toBe(`${lines(50)}late line\n`)
    expect(fs.statSync(log).size).toBe(0)
  })

  it('a file that never settles is not truncated, and no archive piles up', () => {
    fs.writeFileSync(log, lines(50))
    let added = 0

    expect(() => rotate({ onStage: at => { if (at === 'settling') fs.appendFileSync(log, `more ${added++}\n`) } }))
      .toThrow('never-settled')

    expect(read(log)).toBe(lines(50) + lines(added, 'more'))
    expect(entries()).toEqual(['app.log'])
  })
})

describe('rotateLog: a failure leaves the original as it was', () => {
  beforeEach(() => fs.writeFileSync(log, lines(50)))

  /** Flips the last byte of everything written from now on. */
  const corruptWrites = () => {
    const write = fs.writeSync.bind(fs) as (fd: number, data: Buffer, from: number, length: number, at: number) => number
    vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer, from: number, length: number, at: number) => {
      const bad = Buffer.from(data)
      bad[bad.length - 1]! ^= 0xff
      return write(fd, bad, from, length, at)
    }) as typeof fs.writeSync)
  }

  it('an archive that does not read back', () => {
    corruptWrites()

    expect(() => rotate()).toThrow('verify-failed')

    expect(read(log)).toBe(lines(50))
    expect(entries()).toEqual(['app.log'])
  })

  it('a picked-up tail that does not read back', () => {
    expect(() => rotate({
      onStage: at => {
        if (at !== 'verified') return
        fs.appendFileSync(log, 'late line\n')
        corruptWrites()
      },
    })).toThrow('verify-failed')

    expect(read(log)).toBe(`${lines(50)}late line\n`)
    expect(entries()).toEqual(['app.log'])
  })

  it.each(['writeSync', 'fsyncSync', 'ftruncateSync'] as const)('an I/O error from %s', call => {
    vi.spyOn(fs, call).mockImplementation(() => {
      throw Object.assign(new Error('injected'), { code: 'ENOSPC' })
    })

    expect(() => rotate()).toThrow('injected')

    expect(read(log)).toBe(lines(50))
    expect(entries()).toEqual(['app.log'])
  })

  it('too little free space: below a quarter of the file', () => {
    const size = fs.statSync(log).size
    const free = (bytes: number) => vi.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: bytes, bsize: 1 } as fs.StatsFs)
    free(Math.floor(size / 4) - 1)
    expect(() => rotate()).toThrow('low-space')
    expect(entries()).toEqual(['app.log'])

    // Far less than the size of the file is enough: a nearly full disk is when rotating matters.
    free(Math.ceil(size / 4))
    expect(rotate().status).toBe('rotated')
  })

  it('an archive that already has the name is not replaced', () => {
    fs.writeFileSync(join(dir, ARCHIVE), 'older archive')

    expect(() => rotate()).toThrow('archive-exists')

    expect(read(join(dir, ARCHIVE))).toBe('older archive')
    expect(read(log)).toBe(lines(50))
    expect(entries()).toEqual(['app.log', ARCHIVE])
  })

  // Someone else touched the file: the archive may now be the only copy of those lines, so it stays.
  it('a file emptied by someone else: nothing to truncate, the archive is kept', () => {
    expect(() => rotate({ onStage: at => { if (at === 'verified') fs.truncateSync(log, 0) } })).toThrow('shrunk')

    expect(unzip(join(dir, ARCHIVE))).toBe(lines(50))
  })

  it('a file replaced by someone else: the new one is not touched, the archive is kept', () => {
    expect(() => rotate({
      onStage: at => {
        if (at !== 'verified') return
        fs.renameSync(log, join(dir, 'moved'))
        fs.writeFileSync(log, lines(20, 'new'))
      },
    })).toThrow('replaced')

    expect(read(log)).toBe(lines(20, 'new'))
    expect(read(join(dir, 'moved'))).toBe(lines(50))
    expect(unzip(join(dir, ARCHIVE))).toBe(lines(50))
  })
})

describe('rotateLog: archives that are kept', () => {
  const at = (day: number) => () => new Date(Date.UTC(2026, 0, day, 3, 4, 5))
  const name = (day: number) => `app.log.202601${String(day).padStart(2, '0')}-030405.gz`
  const foreign = [
    'app.log.1.gz',
    'app.log.20250101-000000.gz.bak',
    'app.log.old.20250101-000000.gz',
    'other.log.20250101-000000.gz',
  ]

  const run = (day: number) => {
    fs.writeFileSync(log, lines(50, `day${day}`))
    rotate({ keep: 2, now: at(day) })
  }

  it('keeps the newest ones and never touches a file it did not name', () => {
    for (const f of foreign) fs.writeFileSync(join(dir, f), f)

    for (const day of [2, 3, 4, 5]) run(day)

    expect(entries()).toEqual(['app.log', name(4), name(5), ...foreign].sort())
    for (const f of foreign) expect(read(join(dir, f))).toBe(f)
  })

  it('never removes the archive it has just written, even when the clock went back', () => {
    for (const day of [8, 9, 2]) run(day)

    expect(archives()).toEqual([name(2), name(9)])
  })

  it('removes the leftover of a killed run', () => {
    fs.writeFileSync(log, lines(50))
    fs.writeFileSync(join(dir, 'app.log.20250101-000000.gz.tmp'), 'half')
    fs.writeFileSync(join(dir, 'other.log.20250101-000000.gz.tmp'), 'not ours')

    rotate()

    expect(entries()).toEqual(['app.log', ARCHIVE, 'other.log.20250101-000000.gz.tmp'])
  })
})

describe('rotateLog: the lock', () => {
  const lock = () => `${log}.rotate-lock`
  const leftover = () => join(dir, 'app.log.20250101-000000.gz.tmp')

  beforeEach(() => {
    fs.writeFileSync(log, lines(50))
    fs.writeFileSync(leftover(), 'half')
  })

  const expectUntouched = () => {
    expect(read(log)).toBe(lines(50))
    // Temporary files of the run that holds the lock stay.
    expect(read(leftover())).toBe('half')
    expect(archives()).toEqual([])
  }

  it('a live holder keeps it however old the lock is', () => {
    fs.writeFileSync(lock(), String(process.pid))
    fs.utimesSync(lock(), new Date(0), new Date(0))

    expect(() => rotate()).toThrow('locked')

    expectUntouched()
    expect(read(lock())).toBe(String(process.pid))
  })

  it('a holder of another user counts as alive', () => {
    fs.writeFileSync(lock(), '4242')
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
    })

    expect(() => rotate()).toThrow('locked')

    expectUntouched()
  })

  it('the lock of a process that is gone is broken', () => {
    fs.writeFileSync(lock(), String(deadPid()))

    expect(rotate().status).toBe('rotated')

    expect(entries()).toEqual(['app.log', ARCHIVE])
  })

  it.each(['', 'abc', '0', '-1'])('a lock holding %j is not broken', text => {
    fs.writeFileSync(lock(), text)

    expect(() => rotate()).toThrow('lock-unreadable')

    expectUntouched()
    expect(read(lock())).toBe(text)
  })

  it('a second run does not break a lock another one is breaking', () => {
    const gone = String(deadPid())
    fs.writeFileSync(lock(), gone)
    fs.writeFileSync(`${lock()}.break`, String(process.pid))

    expect(() => rotate()).toThrow('lock-break-pending')

    expectUntouched()
    expect(read(lock())).toBe(gone)
  })

  it('is held during the run and released after it, also after a failure', () => {
    let held: string | undefined
    let second: unknown

    expect(() => rotate({
      onStage: at => {
        if (at !== 'copied') return
        held = read(lock())
        try { rotate() } catch (err) { second = err }
        throw new Error('stop here')
      },
    })).toThrow('stop here')

    expect(held).toBe(String(process.pid))
    expect(second).toMatchObject({ code: 'locked' })
    expect(entries()).not.toContain('app.log.rotate-lock')
  })
})

describe('targets and command line', () => {
  it('the targets of an install, with the PostgreSQL logs found on disk', () => {
    const brew = join(dir, 'brew')
    fs.mkdirSync(join(brew, 'var', 'log'), { recursive: true })
    for (const f of ['postgresql@16.log', 'postgresql@16.log.20250101-000000.gz', 'marveen-pg-test.log', 'redis.log']) {
      fs.writeFileSync(join(brew, 'var', 'log', f), '')
    }

    expect(defaultTargets('agent-a', { root: '/install', home: '/home/u', brewPrefixes: [brew, join(dir, 'none')] }))
      .toEqual([
        '/home/u/Library/Logs/com.agent-a.dashboard.out.log',
        '/home/u/Library/Logs/com.agent-a.dashboard.err.log',
        '/install/store/dashboard.log',
        '/install/store/dashboard.error.log',
        '/install/logs/dashboard.log',
        join(brew, 'var', 'log', 'postgresql@16.log'),
      ])
  })

  it('reads the switches', () => {
    expect(parseArgs(['--agent-id', 'agent-a'])).toEqual({
      agentId: 'agent-a', files: [], maxBytes: DEFAULT_MAX_BYTES, keep: DEFAULT_KEEP,
    })
    expect(parseArgs(['--file', 'a', '--file', 'b', '--max-bytes', '10', '--keep', '1']))
      .toEqual({ files: ['a', 'b'], maxBytes: 10, keep: 1 })
  })

  it.each([
    [[]],
    [['--max-bytes', '10']],
    [['--file']],
    [['--file', '']],
    [['--agent-id', '../x']],
    [['--file', 'a', '--keep', '0']],
    [['--file', 'a', '--max-bytes', '1e3']],
    [['--file', 'a', '--dry-run', 'yes']],
  ])('refuses %j', argv => {
    expect(parseArgs(argv)).toBeUndefined()
  })

  it('one failing file does not stop the others, and the alert line carries no log content', () => {
    const bad = join(dir, 'bad.log')
    fs.symlinkSync(join(dir, 'elsewhere'), bad)
    fs.writeFileSync(log, lines(50, 'secret-looking-content'))
    const out: string[] = []
    const err: string[] = []

    const code = runLogRotate(
      ['--file', bad, '--file', join(dir, 'absent.log'), '--file', log, '--max-bytes', '10'],
      { root: dir, home: dir },
      { out: l => out.push(l), err: l => err.push(l) },
    )

    expect(code).toBe(1)
    expect(err).toEqual(['log-rotate: bad.log: not-a-regular-file'])
    expect(out).toEqual([`log-rotate: rotated app.log (${lines(50, 'secret-looking-content').length} bytes)`])
    expect(fs.statSync(log).size).toBe(0)
  })

  it('runs as a command', () => {
    const start = (...args: string[]) =>
      spawnSync(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'scripts/log-rotate.ts'), ...args], { encoding: 'utf8' })
    fs.writeFileSync(log, lines(50))

    const run = start('--file', log, '--max-bytes', '10')

    expect(run.stderr).toBe('')
    expect(run.status).toBe(0)
    expect(fs.statSync(log).size).toBe(0)
    expect(archives()).toHaveLength(1)
    expect(start().status).toBe(2)
  }, 60_000)
})

describe('what the rotation relies on elsewhere', () => {
  it('the seeded task runs the script every hour and alerts on the first failure', () => {
    const task = JSON.parse(read(join(ROOT, 'seed-scheduled-tasks/log-rotate/task-config.json'))) as Record<string, unknown>

    expect(task).toMatchObject({ type: 'command', schedule: '23 * * * *', failThreshold: 1, enabled: true })
    expect(task['command']).toBe(
      "'{{INSTALL_DIR}}/node_modules/.bin/tsx' '{{INSTALL_DIR}}/scripts/log-rotate.ts' --agent-id {{MAIN_AGENT_ID}}",
    )
  })

  // A writer without O_APPEND keeps its offset across the truncation and leaves a hole behind.
  it.each(['scripts/start.sh', 'install-linux.sh', 'scripts/watchdog.sh'])('%s appends to the dashboard log', file => {
    const redirects = read(join(ROOT, file)).split('\n').filter(l => /nohup .*>.*dashboard\.log/.test(l))

    expect(redirects.length).toBeGreaterThan(0)
    for (const line of redirects) expect(line).toMatch(/>>\s*"[^"]*dashboard\.log"/)
  })
})
