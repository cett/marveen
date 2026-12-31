import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: '/tmp/marveen-test/store' }))
vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    PROJECT_ROOT: '/tmp/marveen-test',
    STORE_DIR: '/tmp/marveen-test/store',
    MAIN_AGENT_ID: 'marveen',
    BOT_NAME: 'agent-a',
    BRAND_NAME: 'Marveen',
    OWNER_NAME: 'Test User',
    CHANNEL_PROVIDER: 'telegram',
    currentBotName: () => 'TestBot',
    currentBrandName: () => 'Marveen',
    currentOwnerName: () => 'Test User',
  }
})
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: vi.fn().mockReturnValue(null),
}))
vi.mock('../web/telegram.js', () => ({
  readMainAgentTelegramConfig: vi.fn().mockReturnValue({ hasTelegram: false, botUsername: null }),
  readMainAgentDiscordConfig: vi.fn().mockReturnValue({ hasDiscord: false }),
  readMainAgentSlackConfig: vi.fn().mockReturnValue({ hasSlack: false }),
  readMainAgentGooglechatConfig: vi.fn().mockReturnValue({ hasGooglechat: false }),
  readMainAgentTeamsConfig: vi.fn().mockReturnValue({ hasTeams: false }),
  sendMainAgentAvatarChange: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMainAgentChannels: vi.fn().mockReturnValue({ ok: true }),
}))
vi.mock('../web/manual-restart-gate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/manual-restart-gate.js')>()),
  gateManualRestart: vi.fn().mockResolvedValue({ allow: true, reason: 'idle' }),
}))
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return { ...actual, readFileOr: vi.fn().mockReturnValue('') }
})
vi.mock('../web/multipart.js', () => ({
  parseMultipart: vi.fn().mockReturnValue({ file: null }),
}))
vi.mock('../web/main-agent.js', () => ({
  MAIN_CHANNELS_SESSION: 'marveen-channels',
  isMainChannelsAgent: vi.fn().mockReturnValue(false),
}))
vi.mock('../web/active-model.js', () => ({
  readActiveModelFromProjectDir: vi.fn().mockReturnValue('claude-sonnet-4-6'),
  readContextTokensFromProjectDir: vi.fn().mockReturnValue(null),
  projectsDirFor: vi.fn().mockReturnValue('/tmp/projects'),
}))
vi.mock('../web/auto-restart-store.js', () => ({
  readAutoRestartConfig: vi.fn().mockReturnValue({ enabled: false, sessionName: 'marveen-channels' }),
}))

import { tryHandleMainAgent } from '../web/routes/main-agent.js'
import { parseMultipart } from '../web/multipart.js'
import { gateManualRestart } from '../web/manual-restart-gate.js'
import { hardRestartMainAgentChannels } from '../web/channel-monitor.js'
import { logger } from '../logger.js'

function makeCtx(method: string, path: string, body?: object, headers?: Record<string, string>): {
  ctx: RouteContext; out: { status: number; body: any }
} {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as any
  req.method = method
  req.headers = headers ?? {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  // role admin: what the gate resolves for the bearer token and an admin session (GET /api/main-agent filters for anyone else)
  return { ctx: { req, res, path: url.pathname, method, url, role: 'admin' } as RouteContext, out }
}

describe('tryHandleMainAgent', () => {
  it('GET /api/main-agent returns identity and config data', async () => {
    const { ctx, out } = makeCtx('GET', '/api/main-agent')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.name).toBe('TestBot')
    expect(out.body.agentId).toBe('marveen')
    expect(out.body.role).toBe('main')
    expect(typeof out.body.hasTelegram).toBe('boolean')
  })

  it('PUT /api/main-agent returns readonly:true', async () => {
    const { ctx, out } = makeCtx('PUT', '/api/main-agent')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.readonly).toBe(true)
  })

  it('POST /api/main-agent/restart returns ok when restart succeeds', async () => {
    const { ctx, out } = makeCtx('POST', '/api/main-agent/restart')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
  })

  describe('POST /api/main-agent/restart busy gate', () => {
    beforeEach(() => {
      vi.mocked(gateManualRestart).mockClear()
      vi.mocked(hardRestartMainAgentChannels).mockClear()
    })

    it('a busy pane answers 409 conflict/busy and nothing is restarted', async () => {
      vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'busy' })
      const { ctx, out } = makeCtx('POST', '/api/main-agent/restart')
      expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
      expect(out.status).toBe(409)
      expect(out.body.error).toBe('conflict')
      expect(out.body.reason).toBe('busy')
      expect(out.body.hint).toContain('{"force": true}')
      expect(gateManualRestart).toHaveBeenCalledWith('marveen-channels')
      expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()
    })

    it('an unreadable pane answers 409 conflict/no_pane and nothing is restarted', async () => {
      vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'no_pane' })
      const { ctx, out } = makeCtx('POST', '/api/main-agent/restart')
      expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
      expect(out.status).toBe(409)
      expect(out.body.reason).toBe('no_pane')
      expect(hardRestartMainAgentChannels).not.toHaveBeenCalled()
    })

    it('the dashboard button sends no body and is still gated', async () => {
      const { ctx, out } = makeCtx('POST', '/api/main-agent/restart')
      expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
      expect(gateManualRestart).toHaveBeenCalledTimes(1)
      expect(out.status).toBe(200)
      expect(hardRestartMainAgentChannels).toHaveBeenCalledTimes(1)
    })

    it('{"force": true} skips the gate, restarts, and is logged', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const { ctx, out } = makeCtx('POST', '/api/main-agent/restart', { force: true })
      expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
      expect(gateManualRestart).not.toHaveBeenCalled()
      expect(hardRestartMainAgentChannels).toHaveBeenCalledTimes(1)
      expect(out.status).toBe(200)
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ route: '/api/main-agent/restart' }), expect.stringContaining('forced'))
      warn.mockRestore()
    })

    it('a body that is not an explicit force (string true, {}, garbage) stays gated', async () => {
      for (const raw of ['{"force":"true"}', '{}', 'not json']) {
        vi.mocked(gateManualRestart).mockClear()
        vi.mocked(gateManualRestart).mockResolvedValueOnce({ allow: false, reason: 'busy' })
        const { ctx, out } = makeCtx('POST', '/api/main-agent/restart')
        ;(ctx.req as any).removeAllListeners('data')
        ;(ctx.req as any).removeAllListeners('end')
        setImmediate(() => { (ctx.req as any).emit('data', Buffer.from(raw)); (ctx.req as any).emit('end') })
        expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
        expect(out.status).toBe(409)
        expect(gateManualRestart).toHaveBeenCalledTimes(1)
      }
    })
  })

  it('POST /api/main-agent/restart returns 500 when restart fails', async () => {
    const monitor = await import('../web/channel-monitor.js')
    vi.mocked(monitor.hardRestartMainAgentChannels).mockReturnValueOnce({ ok: false, error: 'tmux failed' })
    const { ctx, out } = makeCtx('POST', '/api/main-agent/restart')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(500)
    expect(out.body.error).toBe('internal_error')
    expect(out.body.hint).toMatch(/restart failed/i)
  })

  it('GET /api/main-agent/avatar returns 404 when no avatar file exists', async () => {
    // The mocked store is a fixed path: a file left by an interrupted run must not decide this cell.
    const { rmSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
    rmSync('/tmp/marveen-test/store', { recursive: true, force: true })
    const { ctx, out } = makeCtx('GET', '/api/main-agent/avatar')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir-no-avatars')).toBe(true)
    expect(out.status).toBe(404)
  })

  it('POST /api/main-agent/avatar returns 400 when no file uploaded', async () => {
    const { ctx, out } = makeCtx('POST', '/api/main-agent/avatar', undefined, { 'content-type': 'multipart/form-data' })
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('required')
    expect(out.body.hint).toMatch(/no file/i)
  })

  it('POST /api/main-agent/avatar returns 400 when galleryAvatar missing in JSON', async () => {
    const { ctx, out } = makeCtx('POST', '/api/main-agent/avatar', {}, { 'content-type': 'application/json' })
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('required')
    expect(out.body.field).toBe('avatar')
  })

  it('POST /api/main-agent/avatar returns 404 when gallery file missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/main-agent/avatar', { galleryAvatar: 'nonexistent.png' }, { 'content-type': 'application/json' })
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir-no-avatars')).toBe(true)
    expect(out.status).toBe(404)
    expect(out.body.error).toBe('not_found')
    expect(out.body.hint).toMatch(/not found/i)
  })

  it('POST /api/main-agent/avatar returns 400 for path traversal in galleryAvatar', async () => {
    const { ctx, out } = makeCtx('POST', '/api/main-agent/avatar', { galleryAvatar: '../etc/passwd' }, { 'content-type': 'application/json' })
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('invalid_value')
    expect(out.body.hint).toMatch(/invalid avatar name/i)
  })

  it('POST /api/main-agent/avatar replaces existing avatar with gallery file', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdirSync, writeFileSync, mkdtempSync } = require('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pjoin } = require('node:path')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os')
    // Create store dir under mocked PROJECT_ROOT and place an existing avatar there
    mkdirSync('/tmp/marveen-test/store', { recursive: true })
    writeFileSync('/tmp/marveen-test/store/marveen-avatar.png', Buffer.from('PNG'))
    // Create a temp webDir with a gallery file
    const webDir = mkdtempSync(pjoin(tmpdir(), 'marveen-web-'))
    mkdirSync(pjoin(webDir, 'avatars'), { recursive: true })
    writeFileSync(pjoin(webDir, 'avatars', 'gallery.png'), Buffer.from('PNG'))
    const { ctx, out } = makeCtx('POST', '/api/main-agent/avatar', { galleryAvatar: 'gallery.png' }, { 'content-type': 'application/json' })
    expect(await tryHandleMainAgent(ctx, webDir)).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
    // written under the new name, and the file of the former name is gone
    const { readdirSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
    expect(readdirSync('/tmp/marveen-test/store').filter((f: string) => f.includes('avatar'))).toEqual(['main-agent-avatar.png'])
    // cleanup: delete the artifact so subsequent runs don't break the GET-404 test
    try { require('node:fs').rmSync('/tmp/marveen-test/store', { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('GET /api/main-agent/avatar serves avatar from store when file exists', async () => {
    const { mkdirSync, writeFileSync, unlinkSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
    mkdirSync('/tmp/marveen-test/store', { recursive: true })
    writeFileSync('/tmp/marveen-test/store/marveen-avatar.png', Buffer.from('\x89PNG'))
    const { ctx, out } = makeCtx('GET', '/api/main-agent/avatar')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(200)
    unlinkSync('/tmp/marveen-test/store/marveen-avatar.png')
  })

  it('POST /api/main-agent/avatar writes an uploaded file under the new name only', async () => {
    const { mkdirSync, writeFileSync, readdirSync, rmSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
    mkdirSync('/tmp/marveen-test/store', { recursive: true })
    writeFileSync('/tmp/marveen-test/store/marveen-avatar.webp', Buffer.from('OLD'))
    vi.mocked(parseMultipart).mockReturnValueOnce({ file: { name: 'upload.jpg', data: Buffer.from('NEW') } } as never)
    const { ctx, out } = makeCtx('POST', '/api/main-agent/avatar', undefined, { 'content-type': 'multipart/form-data' })
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(true)
    expect(out.status).toBe(200)
    expect(readdirSync('/tmp/marveen-test/store').filter((f: string) => f.includes('avatar'))).toEqual(['main-agent-avatar.jpg'])
    rmSync('/tmp/marveen-test/store', { recursive: true, force: true })
  })

  it('returns false for unmatched route', async () => {
    const { ctx } = makeCtx('GET', '/api/other')
    expect(await tryHandleMainAgent(ctx, '/tmp/webdir')).toBe(false)
  })
})
