// The done-notice recipient is a vault entry with a rule of its own (src/web/vault-reserved.ts): it is the recipient
// pin of scripts/send-digest-email.py. Real vault.ts on a temp store, real routes, real dashboard sessions on a
// PostgreSQL database per test; the enforce switch is flipped through a live getter on the config mock.

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { Readable } from 'node:stream'
import { existsSync, readFileSync, unlinkSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

const { TMP_ROOT, STORE_DIR, flags } = vi.hoisted(() => {
  const { mkdtempSync, mkdirSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'done-notice-test-'))
  mkdirSync(join(root, 'store'), { recursive: true })
  return { TMP_ROOT: root, STORE_DIR: join(root, 'store'), flags: { enforce: true } }
})

vi.mock('../web/keychain.js', () => ({
  isKeychainAvailable: vi.fn().mockReturnValue(false),
  keychainStore: vi.fn(),
  keychainRetrieve: vi.fn().mockReturnValue(null),
  keychainRetrieveStatus: vi.fn().mockReturnValue({ status: 'empty', value: null }),
}))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR }))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  STORE_DIR,
  MAIN_AGENT_ID: 'main-agent',
  get APPROVAL_HUMAN_ONLY_ENFORCE() { return flags.enforce },
}))
vi.mock('../notify.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../notify.js')>()),
  deliverToChannel: vi.fn().mockResolvedValue(true),
}))
vi.mock('../web/vault-bindings.js', () => ({
  getBindings: vi.fn().mockReturnValue([]),
  addBinding: vi.fn(),
  removeBinding: vi.fn(),
  removeBindingsForSecret: vi.fn(),
  removeSecretAcl: vi.fn(),
  getSecretAcl: vi.fn().mockResolvedValue([]),
  setSecretAcl: vi.fn(),
  getAllSecretAcls: vi.fn().mockResolvedValue({}),
  partitionTargetsByAcl: vi.fn(),
  syncSecret: vi.fn().mockResolvedValue({ updated: 0, errors: [] }),
  syncAllBindings: vi.fn(),
  scanMcpConfigs: vi.fn().mockReturnValue([]),
  unsyncBinding: vi.fn(),
}))

import { createDashboardUser, dbx } from '../db.js'
import { createSession, _clearSessionCacheForTest } from '../web/auth-sessions.js'
import { SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import { tryHandleConnectors } from '../web/routes/connectors.js'
import * as bindings from '../web/vault-bindings.js'
import { deliverToChannel } from '../notify.js'
import {
  setSecret, getSecret, deleteSecret, listSecrets, setDoneNoticeRecipient, deleteDoneNoticeRecipient,
  readDoneNoticeRecipient, vaultKeyOpens, ReservedSecretError, VaultKeyError,
} from '../web/vault.js'
import {
  checkDoneNoticeRecipient, rememberDoneNoticeRecipient, forgetDoneNoticeRecipient, recipientFingerprint,
  startDoneNoticeRecipientWatch, DONE_NOTICE_FINGERPRINT_KEY,
} from '../web/done-notice-recipient-watch.js'
import { getSystemConfigUncached } from '../db/system-config.js'
import { useTestDb } from './helpers/with-test-db.js'
import { inRequestContext } from './helpers/as-admin.js'

const ID = 'done-notice-recipient'
const ADDRESS = 'notify-recipient@example.invalid'
const OTHER = 'someone-else@example.invalid'
const VAULT_JSON = join(STORE_DIR, 'vault.json')
const VAULT_KEY = join(STORE_DIR, '.vault-key')
const HASH = '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5'

let cookies: Record<string, string>

async function makeUser(name: string, role: string, tenant: string | null): Promise<string> {
  const u = await createDashboardUser(name, HASH)
  await dbx.run('UPDATE dashboard_users SET role = ?, tenant_id = ? WHERE id = ?', role, tenant, u.id)
  return createSession({ userId: u.id, username: u.username })
}

useTestDb()

beforeEach(async () => {
  for (const f of [VAULT_JSON, VAULT_KEY]) if (existsSync(f)) unlinkSync(f)
  flags.enforce = true
  _clearSessionCacheForTest()
  cookies = {
    owner: await makeUser('owner', 'admin', null),
    viewer: await makeUser('viewer', 'viewer', null),
    tadmin: await makeUser('tadmin', 'admin', 'tenant-b'),
  }
  // Nothing saved and nothing stored: the watch forgets what an earlier test made it report.
  await checkDoneNoticeRecipient()
  vi.clearAllMocks()
})
afterAll(() => rmSync(TMP_ROOT, { recursive: true, force: true }))

interface Caller {
  auth?: RouteContext['auth']
  role?: RouteContext['role']
  tokenAgentId?: string
  tenantId?: string | null
  cookie?: string
}

async function call(method: string, path: string, caller: Caller, body?: object) {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = Readable.from(buf.length ? [buf] : []) as any
  req.method = method
  req.headers = caller.cookie ? { cookie: `${SESSION_COOKIE_NAME}=${caller.cookie}` } : {}
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = String(b) } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url, auth: caller.auth, role: caller.role, tokenAgentId: caller.tokenAgentId, tenantId: caller.tenantId,
  } as unknown as RouteContext
  expect(await inRequestContext(ctx, () => tryHandleConnectors(ctx))).toBe(true)
  return out
}

const owner = (): Caller => ({ auth: { kind: 'session', user: 'owner' }, role: 'admin', tenantId: null, cookie: cookies.owner })
const MAIN: Caller = { auth: { kind: 'token', tokenName: 'main-token' }, role: 'admin', tokenAgentId: 'main-agent', tenantId: null }
const notAPerson = (): Array<[string, Caller]> => [
  ['the main agent token', MAIN],
  ['the operator token', { auth: { kind: 'token', tokenName: 'operator' }, role: 'admin', tenantId: null }],
  ['a token with no name', { auth: { kind: 'token' }, role: 'admin', tenantId: null }],
  ['a sub-agent token', { auth: { kind: 'token', tokenName: 'a' }, role: 'fleet_agent', tokenAgentId: 'agent-a', tenantId: null }],
  ['a device key', { auth: { kind: 'device', device: 'phone' } as any, role: 'admin', tenantId: null }],
  ['a token with a forged cookie', { ...MAIN, cookie: 'forged' }],
  ['a viewer session', { auth: { kind: 'session', user: 'viewer' }, role: 'viewer', tenantId: null, cookie: cookies.viewer }],
  ['a tenant admin session', { auth: { kind: 'session', user: 'tadmin' }, role: 'admin', tenantId: 'tenant-b', cookie: cookies.tadmin }],
]

const save = (caller: Caller, value: unknown = ADDRESS, extra: object = {}) =>
  call('POST', '/api/vault', caller, { id: ID, label: 'x', value, ...extra })
const savedFingerprint = async () => (await getSystemConfigUncached(DONE_NOTICE_FINGERPRINT_KEY))?.value ?? null
const auditRows = (action: string) =>
  dbx.all<{ agent_id: string, detail: string }>('SELECT agent_id, detail FROM agent_audit_log WHERE action = ?', action)

describe('vault.ts: no generic path reaches the reserved id', () => {
  it.each([[ID], [`  ${ID} `]])('the generic writers refuse %j, in every tenant', (id) => {
    for (const tenant of [undefined, 'tenant-b']) {
      expect(() => setSecret(id, 'x', OTHER, tenant)).toThrow(ReservedSecretError)
      expect(() => deleteSecret(id, tenant)).toThrow(ReservedSecretError)
    }
    expect(listSecrets()).toEqual([])
  })

  it('the generic reader answers "not there" for the stored entry, the dedicated one reads it', () => {
    setDoneNoticeRecipient(ADDRESS)
    expect(getSecret(ID)).toBeNull()
    expect(getSecret(`${ID} `)).toBeNull()
    expect(readDoneNoticeRecipient()).toBe(ADDRESS)
    expect(listSecrets().map(e => [e.id, e.tenant_id])).toEqual([[ID, 'default']])
    expect(deleteDoneNoticeRecipient()).toBe(true)
    expect(readDoneNoticeRecipient()).toBeNull()
  })

  it('a refused delete leaves the entry', () => {
    setDoneNoticeRecipient(ADDRESS)
    expect(() => deleteSecret(ID)).toThrow(ReservedSecretError)
    expect(readDoneNoticeRecipient()).toBe(ADDRESS)
  })

  it('the dedicated reader does not read a corrupted vault as "no entry"', () => {
    writeFileSync(VAULT_JSON, '{not json')
    expect(() => readDoneNoticeRecipient()).toThrow(VaultKeyError)
  })

  it('vaultKeyOpens is true for the key the value was written with only', () => {
    setDoneNoticeRecipient(ADDRESS)
    const key = readFileSync(VAULT_KEY, 'utf-8')
    const stored = JSON.parse(readFileSync(VAULT_JSON, 'utf-8')).entries[0].encrypted as string
    expect(vaultKeyOpens(key, stored)).toBe(true)
    expect(vaultKeyOpens(Buffer.alloc(64, 7).toString('base64'), stored)).toBe(false)
    expect(vaultKeyOpens(key, 'AAAA')).toBe(false)
  })
})

describe('routes: only a signed-in global admin changes it', () => {
  it('refuses every other caller on save and on delete, and the entry stays as it was', async () => {
    setDoneNoticeRecipient(ADDRESS)
    const before = readFileSync(VAULT_JSON, 'utf-8')
    for (const [who, caller] of notAPerson()) {
      const saved = await save(caller, OTHER)
      expect([who, saved.status, saved.body.code]).toEqual([who, 403, 'human_session_required'])
      const deleted = await call('DELETE', `/api/vault/${ID}`, caller)
      expect([who, deleted.status, deleted.body.code]).toEqual([who, 403, 'human_session_required'])
    }
    expect(readFileSync(VAULT_JSON, 'utf-8')).toBe(before)
    expect(await savedFingerprint()).toBeNull()
  })

  it('refuses the owner too while APPROVAL_HUMAN_ONLY_ENFORCE is off', async () => {
    flags.enforce = false
    const saved = await save(owner())
    expect([saved.status, saved.body.code]).toEqual([403, 'human_only_enforce_required'])
    const deleted = await call('DELETE', `/api/vault/${ID}`, owner())
    expect([deleted.status, deleted.body.code]).toEqual([403, 'human_only_enforce_required'])
    expect(listSecrets()).toEqual([])
  })

  it('saves for the owner: trimmed, in the default tenant, fingerprint kept, journalled without the address', async () => {
    const out = await save(owner(), `  ${ADDRESS}  `, { tenant_id: 'tenant-b' })
    expect(out.status).toBe(200)
    expect(readDoneNoticeRecipient()).toBe(ADDRESS)
    expect(listSecrets().map(e => e.tenant_id)).toEqual(['default'])
    expect(await savedFingerprint()).toBe(recipientFingerprint(ADDRESS))
    const rows = await auditRows('vault.done_notice_recipient.set')
    expect(rows.map(r => r.agent_id)).toEqual(['owner'])
    expect(rows[0]!.detail).not.toContain(ADDRESS)
  })

  it.each([[''], ['plain'], [`${ADDRESS}, ${OTHER}`], [`Name <${ADDRESS}>`], [`${ADDRESS}\nBcc: ${OTHER}`], [5]])('refuses the value %j', async (value) => {
    const out = await save(owner(), value)
    expect(out.status).toBe(400)
    expect(listSecrets()).toEqual([])
    expect(await savedFingerprint()).toBeNull()
  })

  it('deletes for the owner, and drops the fingerprint', async () => {
    await save(owner())
    const out = await call('DELETE', `/api/vault/${ID}`, owner())
    expect(out.status).toBe(200)
    expect(readDoneNoticeRecipient()).toBeNull()
    expect(await savedFingerprint()).toBeNull()
    expect((await auditRows('vault.done_notice_recipient.delete')).map(r => r.agent_id)).toEqual(['owner'])
  })

  it('serves the value to nobody, the owner included', async () => {
    await save(owner())
    for (const [who, caller] of [...notAPerson(), ['the owner', owner()] as [string, Caller]]) {
      const out = await call('GET', `/api/vault/${ID}`, caller)
      expect([who, out.status, out.body.code]).toEqual([who, 403, 'write_only_value'])
      expect(JSON.stringify(out.body)).not.toContain(ADDRESS)
    }
  })

  it('binds it to nothing and gives it no allowlist, not even for the owner', async () => {
    await save(owner())
    const bound = await call('POST', '/api/vault/bindings', owner(), {
      vaultSecretId: ID, envVar: 'VAR_A', targets: [{ mcpFilePath: '/tmp/x/.mcp.json', serverName: 's' }],
    })
    expect(bound.status).toBe(400)
    const acl = await call('PUT', `/api/vault/${ID}/acl`, owner(), { allow: ['agent-a'] })
    expect(acl.status).toBe(400)
    expect(bindings.addBinding).not.toHaveBeenCalled()
    expect(bindings.setSecretAcl).not.toHaveBeenCalled()
  })

  it('is not written by the scan import', async () => {
    const out = await call('POST', '/api/vault/import', MAIN, {
      imports: [{ serverName: 's', envVar: 'VAR_A', vaultId: ID, label: 'x', createBinding: true, targets: [] }],
    })
    expect(out.status).toBe(200)
    expect(out.body.errors).toHaveLength(1)
    expect(out.body.errors[0]).toContain('reserved')
    expect(listSecrets()).toEqual([])
    expect(bindings.addBinding).not.toHaveBeenCalled()
  })
})

describe('change detection', () => {
  const told = () => vi.mocked(deliverToChannel).mock.calls.map(c => c[0])

  it('is quiet with nothing saved and with what the owner saved', async () => {
    expect(await checkDoneNoticeRecipient()).toBe('unchanged')
    await save(owner())
    expect(await checkDoneNoticeRecipient()).toBe('unchanged')
    expect(told()).toEqual([])
  })

  it('tells the owner once about a value written past the dashboard, without the address', async () => {
    await save(owner())
    setDoneNoticeRecipient(OTHER) // stands for a direct write of the vault file
    expect(await checkDoneNoticeRecipient()).toBe('changed')
    expect(await checkDoneNoticeRecipient()).toBe('changed')
    expect(told()).toHaveLength(1)
    expect(told()[0]).not.toContain(OTHER)
    const rows = await auditRows('security.done_notice_recipient_changed')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.detail).not.toContain(OTHER)
    expect(JSON.parse(rows[0]!.detail)).toEqual({ state: 'different', fingerprint: recipientFingerprint(OTHER).slice(0, 8) })
  })

  it('tells again after it was right in between', async () => {
    await save(owner())
    setDoneNoticeRecipient(OTHER)
    await checkDoneNoticeRecipient()
    setDoneNoticeRecipient(ADDRESS)
    expect(await checkDoneNoticeRecipient()).toBe('unchanged')
    setDoneNoticeRecipient(OTHER)
    await checkDoneNoticeRecipient()
    expect(told()).toHaveLength(2)
  })

  it('names an entry that is gone and an entry the dashboard never saved', async () => {
    await rememberDoneNoticeRecipient(ADDRESS)
    expect(await checkDoneNoticeRecipient()).toBe('changed')
    await forgetDoneNoticeRecipient()
    setDoneNoticeRecipient(ADDRESS)
    expect(await checkDoneNoticeRecipient()).toBe('changed')
    const states = (await auditRows('security.done_notice_recipient_changed')).map(r => JSON.parse(r.detail).state)
    expect(states.sort()).toEqual(['missing', 'not_saved_by_owner'])
  })

  it('tries again while the message does not get through', async () => {
    vi.mocked(deliverToChannel).mockResolvedValueOnce(false)
    setDoneNoticeRecipient(OTHER)
    await checkDoneNoticeRecipient()
    await checkDoneNoticeRecipient()
    await checkDoneNoticeRecipient()
    expect(told()).toHaveLength(2)
  })

  it('compares nothing on a vault it cannot read', async () => {
    await rememberDoneNoticeRecipient(ADDRESS)
    writeFileSync(VAULT_JSON, '{not json')
    expect(await checkDoneNoticeRecipient()).toBe('unreadable')
    expect(told()).toEqual([])
  })

  describe('the timer', () => {
    let timer: NodeJS.Timeout | undefined
    afterEach(() => { if (timer) clearInterval(timer); vi.restoreAllMocks() })

    it('checks at start and every hour', async () => {
      const spy = vi.spyOn(globalThis, 'setInterval')
      setDoneNoticeRecipient(OTHER)
      timer = startDoneNoticeRecipientWatch()
      await vi.waitFor(() => expect(told()).toHaveLength(1))
      const call = spy.mock.calls.find(c => c[1] === 60 * 60 * 1000)
      expect(call).toBeDefined()
      setDoneNoticeRecipient(ADDRESS)
      ;(call![0] as () => void)()
      await vi.waitFor(() => expect(told()).toHaveLength(2))
    })
  })
})
