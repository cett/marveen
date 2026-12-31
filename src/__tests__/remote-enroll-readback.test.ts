import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Simulate a removal that claims success but leaves the line in the file. The
// read-back after the write must catch it: a revoke that did not happen must
// never report success.
vi.mock('../remote-enroll-core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-enroll-core.js')>()
  return {
    ...actual,
    removeAuthorizedKey: (existing: string) => ({ content: existing, removed: true }),
  }
})

import { removeEnrolledKey, removeBridgeSshAccess } from '../remote-enroll-fs.js'
import { RemoteEnrollError } from '../remote-enroll-core.js'

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
const LINE = `restrict,port-forwarding ssh-ed25519 FAKEKEYBODY fleet-remote:${UUID}`

describe('revoke read-back (a line that survives the write is a failure)', () => {
  let root: string
  let sshDir: string
  let authPath: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'revoke-readback-'))
    sshDir = join(root, '.ssh')
    mkdirSync(sshDir, { mode: 0o700 })
    authPath = join(sshDir, 'authorized_keys')
    writeFileSync(authPath, `${LINE}\n`, { mode: 0o600 })
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('removeEnrolledKey throws instead of reporting removed:true', async () => {
    await expect(removeEnrolledKey({ sshDir, installId: UUID })).rejects.toThrow(RemoteEnrollError)
    await expect(removeEnrolledKey({ sshDir, installId: UUID })).rejects.toThrow(/still in authorized_keys/)
  })

  it('removeBridgeSshAccess never resolves true when the line is still there', async () => {
    await expect(removeBridgeSshAccess(UUID, { sshDir })).rejects.toThrow(RemoteEnrollError)
  })

  it('the file is left as it was: the failure does not hide the surviving line', async () => {
    await expect(removeEnrolledKey({ sshDir, installId: UUID })).rejects.toThrow()
    expect(readFileSync(authPath, 'utf8')).toBe(`${LINE}\n`)
  })
})
