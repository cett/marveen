// The main agent avatar was renamed from store/marveen-avatar.* to store/main-agent-avatar.*: the former name is
// still read, only the new name is written, and an upload leaves no file of the former name behind.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { STORE_DIR } from '../config.js'
import { findMainAgentAvatar, mainAgentAvatarTarget, removeMainAgentAvatar } from '../web/main-agent-avatar.js'

const EXTS = ['.png', '.jpg', '.jpeg', '.webp']
const ALL = ['main-agent-avatar', 'marveen-avatar'].flatMap((name) => EXTS.map((ext) => name + ext))
const put = (file: string): void => writeFileSync(join(STORE_DIR, file), 'x')
const found = (): string | null => {
  const file = findMainAgentAvatar()
  return file === null ? null : basename(file)
}
const clean = (): void => { for (const file of ALL) rmSync(join(STORE_DIR, file), { force: true }) }

beforeEach(() => { mkdirSync(STORE_DIR, { recursive: true }); clean() })
afterEach(clean)

describe('findMainAgentAvatar', () => {
  it('finds nothing in a store without an avatar', () => {
    expect(found()).toBeNull()
  })

  it.each(ALL)('finds %s when it is the only one', (file) => {
    put(file)
    expect(found()).toBe(file)
  })

  it('prefers the new name over the former one, whatever the extensions', () => {
    put('marveen-avatar.png')
    put('main-agent-avatar.webp')
    expect(found()).toBe('main-agent-avatar.webp')
  })
})

describe('writing an avatar', () => {
  it('the target carries the new name, .png when the upload has no extension', () => {
    expect(basename(mainAgentAvatarTarget('.jpg'))).toBe('main-agent-avatar.jpg')
    expect(basename(mainAgentAvatarTarget(''))).toBe('main-agent-avatar.png')
  })

  it('removing deletes every stored variant of both names and nothing else', () => {
    for (const file of ALL) put(file)
    put('other-avatar.png')
    removeMainAgentAvatar()
    expect(found()).toBeNull()
    expect(readdirSync(STORE_DIR).filter((f) => f.endsWith('-avatar.png'))).toEqual(['other-avatar.png'])
    expect(existsSync(join(STORE_DIR, 'other-avatar.png'))).toBe(true)
    rmSync(join(STORE_DIR, 'other-avatar.png'))
  })
})
