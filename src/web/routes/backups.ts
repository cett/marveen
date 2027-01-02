import { readdirSync, statSync, readFileSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { json } from '../http-helpers.js'
import { PROJECT_ROOT } from '../../config.js'

const REPO_ROOT = PROJECT_ROOT
import type { RouteContext } from './types.js'

const execFileAsync = promisify(execFile)

const BACKUP_DIR = join(REPO_ROOT, 'backups')
const BACKUP_SCRIPT = join(REPO_ROOT, 'scripts', 'backup.sh')
const VERIFY_SCRIPT = join(REPO_ROOT, 'scripts', 'verify-restore.sh')

interface BackupEntry {
  name: string
  path: string
  size: number
  created_at: number
  has_checksum: boolean
  checksum: string | null
  // The database dump backup.sh wrote in the same run (fleet-<stamp>.dump), or null when there is none.
  dump: { name: string; size: number } | null
}

// Archives are named fleet-archive-<stamp>.tar.gz. Older builds wrote claudeclaw-<stamp>.tar.gz: both are listed, verified,
// deleted and counted the same way. The stamp is the only part the two names share.
const ARCHIVE_NAME = /^(?:fleet-archive|claudeclaw)-(\d{8}-\d{6})\.tar\.gz$/

function archiveStamp(name: string): string {
  const m = name.match(ARCHIVE_NAME)
  return m ? m[1] : ''
}

// The dump and its sidecar share the archive's stamp. The stamp comes from a name that already matched the archive
// pattern, so the paths stay inside BACKUP_DIR.
function dumpNames(archiveName: string): { dump: string; sidecar: string } {
  const stamp = archiveStamp(archiveName)
  return { dump: `fleet-${stamp}.dump`, sidecar: `fleet-${stamp}.dump.sha256` }
}

function listBackups(): BackupEntry[] {
  if (!existsSync(BACKUP_DIR)) return []
  // Newest first by the stamp (fixed width, so the text order is the time order), whatever prefix the name has.
  const files = readdirSync(BACKUP_DIR)
    .filter((f) => ARCHIVE_NAME.test(f))
    .sort((a, b) => {
      const sa = archiveStamp(a)
      const sb = archiveStamp(b)
      if (sa !== sb) return sa < sb ? 1 : -1
      return a < b ? 1 : a > b ? -1 : 0
    })

  return files.map((name) => {
    const path = join(BACKUP_DIR, name)
    const stat = statSync(path)
    const sha256Path = path.replace('.tar.gz', '.sha256')
    let checksum: string | null = null
    if (existsSync(sha256Path)) {
      try {
        checksum = readFileSync(sha256Path, 'utf-8').trim().split(/\s+/)[0] ?? null
      } catch { checksum = null }
    }
    const dumpFile = dumpNames(name).dump
    const dumpPath = join(BACKUP_DIR, dumpFile)
    return {
      name,
      path,
      size: stat.size,
      created_at: Math.floor(stat.mtimeMs / 1000),
      has_checksum: checksum !== null,
      checksum,
      dump: existsSync(dumpPath) ? { name: dumpFile, size: statSync(dumpPath).size } : null,
    }
  })
}

export async function tryHandleBackups(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (!path.startsWith('/api/backups')) return false

  if (path === '/api/backups' && method === 'GET') {
    const backups = listBackups()
    const last = backups[0] ?? null
    json(res, { backups, last_backup: last?.created_at ?? null })
    return true
  }

  if (path === '/api/backups/run' && method === 'POST') {
    if (!existsSync(BACKUP_SCRIPT)) {
      json(res, { error: 'internal_error', hint: 'Backup script not found' }, 500)
      return true
    }
    // Fire-and-forget: spawn detached so the HTTP response is not blocked.
    spawn('/usr/bin/env', ['bash', BACKUP_SCRIPT], { detached: true, stdio: 'ignore' }).unref()
    json(res, { ok: true, message: 'Backup started' })
    return true
  }

  const deleteMatch = path.match(/^\/api\/backups\/([^/]+)$/)
  if (deleteMatch && method === 'DELETE') {
    const name = decodeURIComponent(deleteMatch[1])
    // Reject path traversal: name must match the archive filename pattern exactly.
    if (!ARCHIVE_NAME.test(name)) {
      json(res, { error: 'invalid_value', field: 'name', hint: 'Invalid archive name' }, 400)
      return true
    }
    const filePath = join(BACKUP_DIR, name)
    if (!existsSync(filePath)) { json(res, { error: 'not_found', hint: 'Archive not found' }, 404); return true }
    const sha256Path = filePath.replace('.tar.gz', '.sha256')
    // The vault master key lives in its own sidecar (never inside the archive); the database dump and its sidecar
    // from the same run go with it. Every file is removed on its own; a failure is reported with what is left.
    const names = dumpNames(name)
    const targets = [filePath, sha256Path, filePath.replace('.tar.gz', '.vault-key'),
      join(BACKUP_DIR, names.dump), join(BACKUP_DIR, names.sidecar)]
    const remaining: string[] = []
    for (const target of targets) {
      if (!existsSync(target)) continue
      try { unlinkSync(target) } catch { remaining.push(target.slice(BACKUP_DIR.length + 1)) }
    }
    if (remaining.length > 0) {
      json(res, { error: 'internal_error', hint: 'Some files of this backup could not be removed', remaining }, 500)
      return true
    }
    json(res, { ok: true })
    return true
  }

  const verifyMatch = path.match(/^\/api\/backups\/([^/]+)\/verify$/)
  if (verifyMatch && method === 'POST') {
    const name = decodeURIComponent(verifyMatch[1])
    if (!ARCHIVE_NAME.test(name)) {
      json(res, { error: 'invalid_value', field: 'name', hint: 'Invalid archive name' }, 400)
      return true
    }
    const filePath = join(BACKUP_DIR, name)
    if (!existsSync(filePath)) { json(res, { error: 'not_found', hint: 'Archive not found' }, 404); return true }
    if (!existsSync(VERIFY_SCRIPT)) {
      json(res, { error: 'internal_error', hint: 'verify-restore.sh not found' }, 500)
      return true
    }
    try {
      const { stdout, stderr } = await execFileAsync('/usr/bin/env', ['bash', VERIFY_SCRIPT, filePath], { timeout: 30_000 })
      json(res, { ok: true, output: (stdout + stderr).trim() })
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string }
      json(res, { ok: false, output: ((e.stdout ?? '') + (e.stderr ?? '')).trim() }, 200)
    }
    return true
  }

  return false
}
