/**
 * The sweep of stale PG test databases (src/__tests__/helpers/pg-test-sweep.ts), run against the real test server.
 * Every cell restricts the sweep with `filter` to the databases IT created, so it never touches another run's databases
 * or the server's real leftovers. Dead pid: the pid of a child process that has exited.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pgTestUrl } from '../helpers/pg-test-db.js'
import { defaultTemplateAgeMs, isLocalServerUrl, pidIsAlive, sweepStalePgTestDatabases, sweepSummary } from '../helpers/pg-test-sweep.js'

const url = pgTestUrl()
const quote = (s: string) => `"${s}"`
const hex = (n: number) => randomBytes(n).toString('hex').slice(0, n)

// A pid that is certainly dead: a child that ran and exited (the OS does not hand the pid out again this fast).
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', ''])
  if (!r.pid) throw new Error('no child pid')
  return r.pid
}

let created: string[] = []
async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url })
  await c.connect()
  try { return await fn(c) } finally { await c.end() }
}
async function create(name: string): Promise<string> {
  await admin((c) => c.query(`CREATE DATABASE ${quote(name)}`))
  created.push(name)
  return name
}
const exists = (name: string) => admin(async (c) => (await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1)
const runName = (pid: number) => `marveen_t_${pid}_${hex(10)}`
const tplName = () => `marveen_tpl_${hex(16)}`
const AGE_8D = 8 * 24 * 3600 * 1000
const AGE_1D = 24 * 3600 * 1000

beforeEach(() => { created = [] })
afterEach(async () => {
  for (const name of created) await admin((c) => c.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`))
  vi.restoreAllMocks()
})

describe('per-run databases', () => {
  it('a database named with a dead pid is dropped, one named with the live test pid is kept', async () => {
    const dead = await create(runName(deadPid()))
    const live = await create(runName(process.pid))
    const r = await sweepStalePgTestDatabases({ url, filter: (n) => n === dead || n === live })
    expect(r).toMatchObject({ runDatabases: 1, templates: 0, skipped: null })
    expect(await exists(dead)).toBe(false)
    expect(await exists(live)).toBe(true)
  })

  it('a dead-pid database that still has a session is kept (and never force-dropped)', async () => {
    const dead = await create(runName(deadPid()))
    const holder = new pg.Client({ connectionString: url.replace(/\/[^/?]*(\?|$)/, `/${dead}$1`) })
    await holder.connect()
    try {
      const r = await sweepStalePgTestDatabases({ url, filter: (n) => n === dead })
      expect(r.runDatabases).toBe(0)
      expect(await exists(dead)).toBe(true)
    } finally { await holder.end() }
  })

  it('names that are not the harness pattern are never touched, whatever their pid', async () => {
    const odd = [await create(`marveen_t_${deadPid()}_nothex`), await create(`marveen_other_${hex(8)}`), await create(`marveen_t_abc_${hex(10)}`)]
    const r = await sweepStalePgTestDatabases({ url, filter: (n) => odd.includes(n) })
    expect(r.runDatabases + r.templates).toBe(0)
    for (const n of odd) expect(await exists(n)).toBe(true)
  })
})

describe('templates', () => {
  it('an old unused template is dropped; a fresh one, one with a session, the current default and one of unknown age are kept', async () => {
    const old = await create(tplName())
    const fresh = await create(tplName())
    const busy = await create(tplName())
    const current = await create(tplName())
    const unknown = await create(tplName())
    const age: Record<string, number | null> = { [old]: AGE_8D, [fresh]: AGE_1D, [busy]: AGE_8D, [current]: AGE_8D, [unknown]: null }
    const holder = new pg.Client({ connectionString: url.replace(/\/[^/?]*(\?|$)/, `/${busy}$1`) })
    await holder.connect()
    try {
      const mine = new Set(Object.keys(age))
      const r = await sweepStalePgTestDatabases({ url, currentTemplate: current, filter: (n) => mine.has(n), templateAgeMs: (n) => Promise.resolve(age[n] ?? null) })
      expect(r).toMatchObject({ runDatabases: 0, templates: 1 })
      expect(await exists(old)).toBe(false)
      for (const n of [fresh, busy, current, unknown]) expect(await exists(n), n).toBe(true)
    } finally { await holder.end() }
  })

  it('the real age of a template comes from its data directory: a template just created is far younger than 7 days', async () => {
    const t = await create(tplName())
    const r = await sweepStalePgTestDatabases({ url, filter: (n) => n === t })
    expect(r.templates).toBe(0)
    expect(await exists(t)).toBe(true)
  })
})

describe('a template whose age cannot be read is kept', () => {
  // The default age probe reads the data directory (pg_stat_file), which needs a privileged role. Without the right the
  // age is UNKNOWN and the template must stay: dropping it would delete a template another run may be about to clone.
  const fakeAdmin = (query: () => Promise<unknown>) => ({ query }) as unknown as Parameters<typeof defaultTemplateAgeMs>[0]

  it('defaultTemplateAgeMs answers null when the read is refused, when the row has no time, and when there is no row', async () => {
    expect(await defaultTemplateAgeMs(fakeAdmin(() => Promise.reject(new Error('permission denied for function pg_stat_file'))), 1)).toBeNull()
    expect(await defaultTemplateAgeMs(fakeAdmin(() => Promise.resolve({ rows: [{ t: null }] })), 1)).toBeNull()
    expect(await defaultTemplateAgeMs(fakeAdmin(() => Promise.resolve({ rows: [] })), 1)).toBeNull()
  })

  it('defaultTemplateAgeMs turns the file time into an age: a time 8 days back is about 8 days', async () => {
    const eightDaysAgoSec = (Date.now() - AGE_8D) / 1000
    const age = await defaultTemplateAgeMs(fakeAdmin(() => Promise.resolve({ rows: [{ t: eightDaysAgoSec }] })), 1)
    expect(age).not.toBeNull()
    expect(Math.abs((age as number) - AGE_8D)).toBeLessThan(60_000)
  })

  it('the sweep on the DEFAULT age probe, with the data directory unreadable, drops nothing', async () => {
    const tpl = await create(tplName())
    const orig = pg.Client.prototype.query as (...a: unknown[]) => unknown
    // only the age query is refused; the listing, the lock and the drops (none expected) go to the real server
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text
      if (String(text).includes('pg_stat_file')) return Promise.reject(new Error('permission denied for function pg_stat_file'))
      return orig.apply(this, args)
    } as never)
    const r = await sweepStalePgTestDatabases({ url, currentTemplate: 'marveen_tpl_0000000000000000', filter: (n) => n === tpl })
    vi.restoreAllMocks()
    expect(r).toMatchObject({ runDatabases: 0, templates: 0, skipped: null })
    expect(await exists(tpl)).toBe(true)
  })
})

describe('what the sweep reports and when it does nothing', () => {
  it('the summary line names both counts', () => {
    expect(sweepSummary({ runDatabases: 3, templates: 2, skipped: null })).toBe('swept 3 run databases, 2 templates')
  })

  it('a server that is not on this host is never swept and never contacted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const r = await sweepStalePgTestDatabases({ url: 'postgres://u:p@db.example.invalid:5432/postgres' })
    expect(r).toEqual({ runDatabases: 0, templates: 0, skipped: 'remote' })
    expect(warn).not.toHaveBeenCalled() // a connect attempt to that host would have ended in a warning
    expect(isLocalServerUrl('postgres://u@localhost/x')).toBe(true)
    expect(isLocalServerUrl('postgres://u@127.0.0.1:5433/x')).toBe(true)
    expect(isLocalServerUrl('postgres://u@[::1]:5433/x')).toBe(true)
    expect(isLocalServerUrl('postgres:///x?host=/var/run/postgresql')).toBe(true)
    expect(isLocalServerUrl('postgres://u@10.0.0.5/x')).toBe(false)
    expect(isLocalServerUrl('not a url')).toBe(false)
  })

  it('never fails the run: a server that does not answer is one warning and zero counts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const r = await sweepStalePgTestDatabases({ url: 'postgres://u@127.0.0.1:1/postgres' })
    expect(r).toEqual({ runDatabases: 0, templates: 0, skipped: null })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('pidIsAlive: this process is alive, an exited child is not', () => {
    expect(pidIsAlive(process.pid)).toBe(true)
    expect(pidIsAlive(deadPid())).toBe(false)
  })
})
