import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import { bridgeEnroll, RemoteEnrollError, type BridgeEnrollDeps } from '../web/bridge-enroll.js'
import { removeBridgeSshAccess } from '../remote-enroll-fs.js'
import { decodeBundle, removeAuthorizedKey, RESTRICT_OPTIONS } from '../remote-enroll-core.js'
import { resolveAuth } from '../web/auth-gate.js'
import { listDeviceKeys, findDeviceKeyByInstallId, _clearDeviceKeyCacheForTest } from '../web/auth-device-keys.js'
import { tryHandleSecurity } from '../web/routes/security.js'
import { tryHandleAuth } from '../web/routes/auth.js'
import type { RouteContext } from '../web/routes/types.js'

// AUTHPLAN1 #2 -- Bridge pairing. Contract under test:
//   - one enroll writes the restricted authorized_keys line AND mints a
//     device key, and the bundle embeds the DEVICE key (not the shared token);
//   - re-pairing the same installId replaces both halves (no key pile-up);
//   - revoking a paired key drops the authorized_keys line in the same step;
//   - the endpoint is denied to 'device' principals and validates input;
//   - old-bundle compatibility: nothing here touches the shared-token lane.

const TOKEN = 'a'.repeat(64)

/** Build a VALID `ssh-ed25519 <base64> marveen-remote:<uuid>` line: the blob
 *  is the real OpenSSH wire format around 32 random key bytes. */
function makeKeyLine(installId: string = randomUUID()): { line: string; installId: string } {
  const type = Buffer.from('ssh-ed25519', 'utf8')
  const key = randomBytes(32)
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, type.length]), type,
    Buffer.from([0, 0, 0, 32]), key,
  ])
  return { line: `ssh-ed25519 ${blob.toString('base64')} marveen-remote:${installId}`, installId }
}

const HOST_KEY_B64 = Buffer.concat([
  Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519', 'utf8'),
  Buffer.from([0, 0, 0, 32]), randomBytes(32),
]).toString('base64')

let sshDir: string

function testDeps(overrides: Partial<BridgeEnrollDeps> = {}): BridgeEnrollDeps {
  return {
    sshDir,
    readFile: () => null,
    keyscan: async () => `127.0.0.1 ssh-ed25519 ${HOST_KEY_B64}`,
    ...overrides,
  }
}

function authKeysContent(): string {
  const p = join(sshDir, 'authorized_keys')
  return existsSync(p) ? readFileSync(p, 'utf8') : ''
}

const { dbx } = useTestDb()

beforeAll(() => {
  process.env.NODE_ENV = 'test'
})

beforeEach(async () => {
  sshDir = mkdtempSync(join(tmpdir(), 'bridge-enroll-test-'))
  _clearDeviceKeyCacheForTest()
  await dbx.run('DELETE FROM device_keys')
  await dbx.run('DELETE FROM config_change_log')
})

afterEach(() => {
  rmSync(sshDir, { recursive: true, force: true })
  delete process.env.MARVEEN_SSH_DIR
})

describe('bridgeEnroll', () => {
  it('writes the restricted line, mints a paired device key, and embeds it in the bundle', async () => {
    const { line, installId } = makeKeyLine()
    const outcome = await bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps())

    expect(outcome.action).toBe('added')
    expect(outcome.installId).toBe(installId)
    // The pasted line carries the legacy prefix; the file gets the written one.
    expect(authKeysContent()).toContain(`${RESTRICT_OPTIONS} ${line.replace('marveen-remote:', 'fleet-remote:')}`)

    const keys = await listDeviceKeys()
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatchObject({ name: 'device-a', installId })

    const bundle = decodeBundle(outcome.bundle)
    expect(bundle.installId).toBe(installId)
    // The issued bundle keeps the pre-rename format tag (the Bridge app is external).
    expect(bundle.format).toBe('marveen-remote/1')
    expect(bundle.hostKey).toBe(HOST_KEY_B64)
    // The bundle carries the DEVICE key, not the shared dashboard token...
    expect(bundle.dashboardToken).toMatch(/^mvdk_/)
    // ...and that key actually authenticates as a device principal.
    const r = await resolveAuth(
      { headers: { authorization: `Bearer ${bundle.dashboardToken}` } } as unknown as http.IncomingMessage,
      new URL('http://127.0.0.1:3420/api/agents'), '/api/agents', 'GET', TOKEN,
      false,
    )
    expect(r).toMatchObject({ kind: 'device', device: 'device-a' })
  })

  it('re-pairing the same installId replaces BOTH the ssh line and the device key', async () => {
    const { line, installId } = makeKeyLine()
    const first = await bridgeEnroll({ keyLine: line, name: 'device-b' }, testDeps())
    const second = await bridgeEnroll({ keyLine: line, name: 'device-b-repaired' }, testDeps())

    expect(second.action).toBe('replaced')
    expect(second.replacedDeviceKey).toBe(true)
    // Exactly one authorized_keys line and one device key for the install id.
    const lines = authKeysContent().trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(await listDeviceKeys()).toHaveLength(1)
    expect((await listDeviceKeys())[0]!.name).toBe('device-b-repaired')
    // The FIRST bundle's key is dead; the second lives.
    const firstKey = decodeBundle(first.bundle).dashboardToken!
    const secondKey = decodeBundle(second.bundle).dashboardToken!
    const gate = async (k: string) => resolveAuth(
      { headers: { authorization: `Bearer ${k}` } } as unknown as http.IncomingMessage,
      new URL('http://127.0.0.1:3420/api/agents'), '/api/agents', 'GET', TOKEN,
      false,
    )
    expect(await gate(firstKey)).toEqual({ kind: 'none' })
    expect((await gate(secondKey)).kind).toBe('device')
  })

  it('fails hard without a host key and leaves NO side effects', async () => {
    const { line } = makeKeyLine()
    await expect(
      bridgeEnroll({ keyLine: line, name: 'x' }, testDeps({ keyscan: async () => null })),
    ).rejects.toThrow(RemoteEnrollError)
    expect(authKeysContent()).toBe('')
    expect(await listDeviceKeys()).toHaveLength(0)
  })

  it('rejects a garbage key line before touching anything', async () => {
    await expect(
      bridgeEnroll({ keyLine: 'ssh-rsa AAAA nope', name: 'x' }, testDeps()),
    ).rejects.toThrow(RemoteEnrollError)
    expect(await listDeviceKeys()).toHaveLength(0)
  })

  const gateOf = async (bundle: string) => resolveAuth(
    { headers: { authorization: `Bearer ${decodeBundle(bundle).dashboardToken!}` } } as unknown as http.IncomingMessage,
    new URL('http://127.0.0.1:3420/api/agents'), '/api/agents', 'GET', TOKEN,
    false,
  )

  /** A trigger makes the database refuse one kind of write on device_keys for the duration of `run`. */
  async function refusingDb(write: 'INSERT' | 'DELETE', run: () => Promise<void>): Promise<void> {
    await testDdl(dbx, `CREATE OR REPLACE FUNCTION refuse_device_key_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'refused by the database'; END $fn$`)
    await testDdl(dbx, `CREATE TRIGGER refuse_device_key BEFORE ${write} ON device_keys FOR EACH ROW EXECUTE FUNCTION refuse_device_key_fn()`)
    try { await run() } finally { await testDdl(dbx, 'DROP TRIGGER refuse_device_key ON device_keys') }
  }

  /** An sshDir that cannot be written: a regular file sits where the directory should be. */
  function unwritableSshDir(): string {
    const p = join(sshDir, 'not-a-directory')
    writeFileSync(p, '')
    return p
  }

  it('a database refusal leaves authorized_keys as it was, on a first pairing and on a re-pairing', async () => {
    const { line } = makeKeyLine()
    await refusingDb('INSERT', async () => {
      await expect(bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps())).rejects.toThrow('refused by the database')
    })
    expect(existsSync(join(sshDir, 'authorized_keys'))).toBe(false)

    const first = await bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps())
    const before = authKeysContent()
    const newKeyLine = makeKeyLine(first.installId).line
    await refusingDb('INSERT', async () => {
      await expect(bridgeEnroll({ keyLine: newKeyLine, name: 'device-a2' }, testDeps())).rejects.toThrow('refused by the database')
    })
    expect(authKeysContent()).toBe(before)
    expect((await gateOf(first.bundle)).kind).toBe('device')
  })

  it('a failed authorized_keys write leaves no new device key and keeps the earlier pairing', async () => {
    const { line } = makeKeyLine()
    await expect(bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps({ sshDir: unwritableSshDir() }))).rejects.toThrow('not a directory')
    expect(await listDeviceKeys()).toHaveLength(0)

    const first = await bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps())
    const before = authKeysContent()
    await expect(bridgeEnroll({ keyLine: line, name: 'device-a2' }, testDeps({ sshDir: unwritableSshDir() }))).rejects.toThrow('not a directory')
    expect((await listDeviceKeys()).map((k) => k.name)).toEqual(['device-a'])
    expect(authKeysContent()).toBe(before)
    expect((await gateOf(first.bundle)).kind).toBe('device')
  })

  it('the caller gets the write error even when the unused key cannot be removed', async () => {
    const { line } = makeKeyLine()
    await refusingDb('DELETE', async () => {
      await expect(bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps({ sshDir: unwritableSshDir() }))).rejects.toThrow('not a directory')
    })
  })

  it('a re-pairing revokes every earlier key of the install id, a leftover one included, and no other install', async () => {
    const { line } = makeKeyLine()
    const other = await bridgeEnroll({ keyLine: makeKeyLine().line, name: 'device-b' }, testDeps())
    const first = await bridgeEnroll({ keyLine: line, name: 'device-a' }, testDeps())
    // A revoke that fails leaves a second row behind for this install id.
    await refusingDb('DELETE', async () => {
      await expect(bridgeEnroll({ keyLine: line, name: 'device-a2' }, testDeps())).rejects.toThrow('refused by the database')
    })
    expect(await listDeviceKeys()).toHaveLength(3)

    const last = await bridgeEnroll({ keyLine: line, name: 'device-a3' }, testDeps())
    expect(last.replacedDeviceKey).toBe(true)
    expect((await listDeviceKeys()).map((k) => k.name).sort()).toEqual(['device-a3', 'device-b'])
    expect((await gateOf(first.bundle)).kind).toBe('none')
    expect((await gateOf(last.bundle)).kind).toBe('device')
    expect((await gateOf(other.bundle)).kind).toBe('device')
  })

  it('preserves foreign authorized_keys lines byte-for-byte', async () => {
    mkdirSync(sshDir, { recursive: true })
    const foreign = 'ssh-ed25519 AAAAforeignkey user@host\n'
    writeFileSync(join(sshDir, 'authorized_keys'), foreign)
    const { line } = makeKeyLine()
    await bridgeEnroll({ keyLine: line, name: 'x' }, testDeps())
    expect(authKeysContent()).toContain(foreign.trim())
  })
})

describe('removeAuthorizedKey (pure) + removeBridgeSshAccess', () => {
  it('removes exactly the target line and is idempotent', async () => {
    const { line, installId } = makeKeyLine()
    await bridgeEnroll({ keyLine: line, name: 'x' }, testDeps())
    expect(await removeBridgeSshAccess(installId, { sshDir })).toBe(true)
    expect(authKeysContent()).toBe('')
    expect(await removeBridgeSshAccess(installId, { sshDir })).toBe(false)
  })

  it('pure removal keeps other lines untouched', () => {
    const { installId } = makeKeyLine()
    const keep = 'ssh-ed25519 AAAAkeep other@host'
    const drop = `${RESTRICT_OPTIONS} ssh-ed25519 AAAAdrop marveen-remote:${installId}`
    const r = removeAuthorizedKey(`${keep}\n${drop}\n`, installId)
    expect(r.removed).toBe(true)
    expect(r.content).toBe(`${keep}\n`)
  })
})

// --- HTTP layer ---

function mkRes() {
  return {
    statusCode: 0,
    headers: {} as Record<string, unknown>,
    body: '',
    writeHead(status: number, headers?: Record<string, unknown>) { this.statusCode = status; if (headers) Object.assign(this.headers, headers); return this },
    setHeader(k: string, v: string) { this.headers[k] = v },
    end(data?: string) { if (data !== undefined) this.body += data },
  }
}

async function call(
  handler: (ctx: RouteContext) => Promise<boolean>,
  method: string,
  path: string,
  opts: { body?: unknown; auth?: RouteContext['auth'] } = {},
): Promise<{ statusCode: number; json: () => Record<string, unknown> }> {
  const payload = opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))]
  const req = Readable.from(payload) as unknown as http.IncomingMessage & Record<string, unknown>
  req.headers = {}
  const res = mkRes()
  await handler({
    req: req as http.IncomingMessage,
    res: res as unknown as http.ServerResponse,
    path, method,
    url: new URL(`http://127.0.0.1:3420${path}`),
    auth: opts.auth,
  })
  return { statusCode: res.statusCode, json: () => JSON.parse(res.body || '{}') }
}

describe('POST /api/security/bridge-enroll (HTTP)', () => {
  it('denies device and federation principals, and a missing principal', async () => {
    for (const auth of [
      { kind: 'device', device: 'agent-a' } as RouteContext['auth'],
      { kind: 'federation', peer: 'p' } as RouteContext['auth'],
      undefined,
    ]) {
      const r = await call(tryHandleSecurity, 'POST', '/api/security/bridge-enroll', { auth, body: { key_line: 'x', name: 'y' } })
      expect(r.statusCode).toBe(403)
    }
    expect(await listDeviceKeys()).toHaveLength(0)
  })

  it('400s on a missing name or invalid key line without side effects', async () => {
    const bad1 = await call(tryHandleSecurity, 'POST', '/api/security/bridge-enroll', { auth: { kind: 'token' }, body: { key_line: makeKeyLine().line, name: '' } })
    expect(bad1.statusCode).toBe(400)
    const bad2 = await call(tryHandleSecurity, 'POST', '/api/security/bridge-enroll', { auth: { kind: 'token' }, body: { key_line: 'not a key', name: 'ok name' } })
    expect(bad2.statusCode).toBe(400)
    expect(await listDeviceKeys()).toHaveLength(0)
  })

  it('enrolls end-to-end over the route (MARVEEN_SSH_DIR seam) and audits', async () => {
    process.env.MARVEEN_SSH_DIR = sshDir
    // The route uses default deps; loopback keyscan may fail in CI, so give it
    // a host-key file candidate instead: point readFile via a real file the
    // resolver checks -- not injectable here, so accept either outcome:
    const { line, installId } = makeKeyLine()
    const r = await call(tryHandleSecurity, 'POST', '/api/security/bridge-enroll', { auth: { kind: 'token' }, body: { key_line: line, name: 'route-device-a' } })
    if (r.statusCode === 400) {
      // No host key obtainable in this environment -- the documented hard-fail
      // path; assert it stayed side-effect-free.
      expect(await listDeviceKeys()).toHaveLength(0)
      return
    }
    expect(r.statusCode).toBe(201)
    expect(await findDeviceKeyByInstallId(installId)).not.toBeNull()
    const audit = (await dbx.all("SELECT new_value FROM config_change_log WHERE key='security.bridge_enroll'")) as { new_value: string }[]
    expect(audit).toHaveLength(1)
    // The active MARVEEN_SSH_DIR override must be visible in the audit row.
    expect(audit[0]!.new_value).toContain('sshdir_override=1')
  })
})

describe('DELETE /api/auth/device-keys/:id for a paired key', () => {
  it('drops the authorized_keys line together with the key', async () => {
    const { line, installId } = makeKeyLine()
    const outcome = await bridgeEnroll({ keyLine: line, name: 'device-c' }, testDeps())
    process.env.MARVEEN_SSH_DIR = sshDir
    const r = await call(tryHandleAuth, 'DELETE', `/api/auth/device-keys/${outcome.deviceKeyId}`, { auth: { kind: 'token' } })
    expect(r.statusCode).toBe(200)
    expect(r.json().ssh_removed).toBe(true)
    expect(authKeysContent()).toBe('')
    expect(await listDeviceKeys()).toHaveLength(0)
    const audit = (await dbx.all("SELECT new_value FROM config_change_log WHERE key='security.bridge_revoke'")) as { new_value: string }[]
    expect(audit).toHaveLength(1)
    expect(audit[0]!.new_value).toContain('ssh_removed=true')
    expect(audit[0]!.new_value).toContain('sshdir_override=1')
  })
})
