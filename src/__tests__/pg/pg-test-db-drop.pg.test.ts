// The teardown order of a PG test database: a database is dropped only after the sessions of the connections a test has
// ENDED are gone. `pg.Pool#end()` resolves while the Terminate messages are still on their way, so a DROP ... WITH (FORCE)
// right after it could kill a live backend; the 57P01 then reached a closing client, and a pool without an 'error'
// listener turned it into an uncaught exception of a run whose every test had passed.
//
// The race is made certain here by a TCP proxy that holds back each client's Terminate message.
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { createPgTestDb, dropPgTestDatabase, pgTestUrl } from '../helpers/pg-test-db.js'

const HOLD_MS = 300
const TERMINATE = Buffer.from([0x58, 0, 0, 0, 4]) // 'X' and its length: the frontend's goodbye

let proxy: net.Server
let proxyUrl: string
const sockets = new Set<net.Socket>()

beforeAll(async () => {
  const target = new URL(pgTestUrl())
  // half-open on both legs: the server must still be able to speak to a client that has already said goodbye
  proxy = net.createServer({ allowHalfOpen: true }, (client) => {
    const server = net.connect({ host: target.hostname, port: Number(target.port || 5432), allowHalfOpen: true })
    sockets.add(client).add(server)
    let held = false
    client.on('data', (chunk: Buffer) => {
      if (chunk.subarray(-TERMINATE.length).equals(TERMINATE)) {
        held = true
        setTimeout(() => server.end(chunk), HOLD_MS)
      } else server.write(chunk)
    })
    client.on('end', () => { if (!held) server.end() })
    server.on('data', (chunk) => { if (client.writable) client.write(chunk) })
    server.on('end', () => client.end())
    client.on('error', () => server.destroy())
    server.on('error', () => client.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const url = new URL(pgTestUrl())
  url.hostname = '127.0.0.1'
  url.port = String((proxy.address() as net.AddressInfo).port)
  proxyUrl = url.toString()
})

afterAll(async () => {
  for (const s of sockets) s.destroy()
  await new Promise<void>((resolve) => proxy.close(() => resolve()))
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function databaseExists(name: string): Promise<boolean> {
  const admin = new pg.Client({ connectionString: pgTestUrl() })
  await admin.connect()
  try {
    return (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1
  } finally {
    await admin.end()
  }
}

describe('dropping a test database', () => {
  it('close() does not terminate a session whose pool was ended but whose Terminate has not arrived yet', async () => {
    const t = await createPgTestDb({ url: proxyUrl })
    const errors: string[] = []
    const record = (err: Error): void => { errors.push(err.message) }
    // a pool of the test's own on the same database, ended before close(): covered the same way as the harness pools
    const own = new pg.Pool({ connectionString: t.url, max: 1 })
    for (const pool of [t.pool, t.appPool, t.ownerPool, own]) {
      pool.on('error', record) // an observer for the assertion below, not a filter: any entry fails the test
      await pool.query('SELECT 1') // leaves one idle connection in each
    }

    await own.end()
    await t.close()
    await sleep(HOLD_MS + 200) // the held messages are through: whatever the server sent has arrived

    expect(errors).toEqual([])
    expect(await databaseExists(t.name)).toBe(false)
  })

  it('a connection that was never ended is forced out after the wait, and the drop rejects naming it', async () => {
    const name = `marveen_t_${process.pid}_${randomBytes(5).toString('hex')}`
    const admin = new pg.Client({ connectionString: pgTestUrl() })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${name}"`)
    await admin.end()
    const url = new URL(pgTestUrl())
    url.pathname = `/${name}`
    const leaked = new pg.Client({ connectionString: url.toString(), application_name: 'leaked-client' })
    await leaked.connect()
    const pid = (await leaked.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const told = new Promise<{ code?: string }>((resolve) => leaked.once('error', resolve))
    leaked.on('error', () => { /* the socket closing after the FATAL raises a second error */ })

    const started = Date.now()
    await expect(dropPgTestDatabase(name, pgTestUrl(), 200)).rejects.toThrow(
      new RegExp(`${name}: 1 connection\\(s\\) still open 200 ms[\\s\\S]*pid ${pid} user \\S+ app "leaked-client"`))

    expect(Date.now() - started).toBeGreaterThanOrEqual(200) // it gave the session its time first
    expect((await told).code).toBe('57P01')
    expect(await databaseExists(name)).toBe(false)
  })
})
