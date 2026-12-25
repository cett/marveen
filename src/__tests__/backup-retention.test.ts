// The retention count of the backup script when BACKUP_KEEP is not in its shell environment: stored, then .env, then 30, and
// a value that is not a positive whole number refuses instead of falling through (a wrong count can prune archives).
// Neutral fixtures only: the counts are plain numbers.
import { describe, it, expect } from 'vitest'
import { decideBackupKeep, BACKUP_KEEP_DEFAULT } from '../backup-retention.js'

const MARKED = { markerPresent: true }

describe('decideBackupKeep', () => {
  it('the stored value wins over the .env value', () => {
    expect(decideBackupKeep({ ...MARKED, stored: '60', env: '10' })).toEqual({ ok: true, keep: 60, from: 'stored' })
  })

  it('the .env value is the next layer, when nothing is stored', () => {
    expect(decideBackupKeep({ ...MARKED, stored: undefined, env: '180' })).toEqual({ ok: true, keep: 180, from: 'env' })
  })

  it('the default when neither layer has a value: 30, the only fallback', () => {
    expect(BACKUP_KEEP_DEFAULT).toBe(30)
    expect(decideBackupKeep({ ...MARKED, stored: undefined, env: undefined })).toEqual({ ok: true, keep: 30, from: 'default' })
  })

  it('no retention before the one-time purge has run, even with a valid stored value (an old row would be honoured)', () => {
    const d = decideBackupKeep({ markerPresent: false, stored: '60', env: undefined })
    expect(d.ok).toBe(false)
  })

  it('a stored value that is not a valid count refuses: it does NOT fall through to the .env value or to 30', () => {
    for (const bad of ['0', '010', 'abc', '', '1000000000', '-5', '1.5', ' 5']) {
      const d = decideBackupKeep({ ...MARKED, stored: bad, env: '60' })
      expect(d.ok, `stored ${JSON.stringify(bad)}`).toBe(false)
    }
  })

  it('a .env value that is not a valid count refuses too, never the default 30', () => {
    for (const bad of ['0', '010', 'x', '', '2147483648']) {
      const d = decideBackupKeep({ ...MARKED, stored: undefined, env: bad })
      expect(d.ok, `env ${JSON.stringify(bad)}`).toBe(false)
    }
  })

  it('the upper edge: 999999999 is a valid count, 1000000000 is not', () => {
    expect(decideBackupKeep({ ...MARKED, stored: '999999999', env: undefined })).toEqual({ ok: true, keep: 999999999, from: 'stored' })
    expect(decideBackupKeep({ ...MARKED, stored: '1000000000', env: undefined }).ok).toBe(false)
  })
})
