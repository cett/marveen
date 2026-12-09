import { describe, expect, it } from 'vitest'
import { loadSystemConfigSnapshot } from '../config-snapshot-loader.js'

// The loader's header promises a message that names no URL and no path. pg.Client's CONSTRUCTOR is not harmless: it parses the URL
// and reads the files the URL names (sslrootcert, sslcert, sslkey) with readFileSync, so a path that does not exist throws ENOENT
// with the path in its message (measured on pg 8.23.1), and a URL the parser rejects throws ERR_INVALID_URL. These cells use the REAL
// driver (no mock), so the input that throws is the one a deployment can hit. No server is needed: the throw is before any connect.
//
// Privacy: placeholder host, user, password and paths only.

const PLACEHOLDER_CA = '/placeholder-dir/missing/placeholder-ca.pem'

describe('loadSystemConfigSnapshot with a URL the driver rejects while building the client', () => {
  it('a sslrootcert path that does not exist: the fixed message with the Node error code, no path, URL or password in it', async () => {
    const url = `postgres://user:placeholder-password@db.invalid:5432/marveen?sslmode=verify-full&sslrootcert=${PLACEHOLDER_CA}`
    const err = await loadSystemConfigSnapshot(url).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('system_config snapshot could not be read (error code ENOENT)')
    for (const leak of ['placeholder-ca.pem', '/placeholder-dir', 'placeholder-password', 'db.invalid', 'marveen']) {
      expect((err as Error).message).not.toContain(leak)
    }
  })

  it('a client certificate path that does not exist is the same', async () => {
    const url = `postgres://user:placeholder-password@db.invalid:5432/marveen?sslmode=require&sslcert=${PLACEHOLDER_CA}&sslkey=${PLACEHOLDER_CA}`
    const err = await loadSystemConfigSnapshot(url).catch((e: Error) => e)
    expect((err as Error).message).toBe('system_config snapshot could not be read (error code ENOENT)')
  })

  it('a URL the parser rejects (a non-numeric port) is the same fixed message, without the URL', async () => {
    const err = await loadSystemConfigSnapshot('postgres://user:placeholder-password@db.invalid:notaport/marveen').catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toMatch(/^system_config snapshot could not be read \((error code [A-Z_]+|no error code)\)$/)
    expect((err as Error).message).not.toContain('placeholder-password')
    expect((err as Error).message).not.toContain('db.invalid')
  })
})
