// The shell installers parse. `bash -n` reads a script without running any of it. Nothing else in the suite runs the two
// installers as a whole, so a stray quote would otherwise reach a user first.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '..', '..')

describe('shell syntax of the installers', () => {
  for (const file of ['install-lang.sh', 'install-linux.sh', 'install-macos.sh', 'update.sh']) {
    it(file, () => {
      const r = spawnSync('bash', ['-n', join(ROOT, file)], { encoding: 'utf-8' })
      expect(r.status, r.stderr).toBe(0)
    })
  }
})
