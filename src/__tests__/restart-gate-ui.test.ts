// The dashboard's side of the restart busy gate: the first attempt sends no force, a busy / no_pane refusal asks the
// operator a second time and only a "yes" sends {"force": true}. Anything else (other 409s, 5xx, network) is never
// turned into a force. The second question names the agent the restart was for.

import { describe, it, expect, vi } from 'vitest'
import { postGatedRestart, restartRefusalReason } from '../../web/modules/restart-gate.js'
import { loadLang, makeT } from './restart-lang-helper.js'

function reply(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}
const tFn = makeT(await loadLang('hu'))
const AGENT = 'agent-a'
const URL = '/api/agents/agent-a/restart'

describe('restartRefusalReason', () => {
  it('names busy and no_pane on a 409 conflict, nothing else', () => {
    expect(restartRefusalReason(409, { error: 'conflict', reason: 'busy' })).toBe('busy')
    expect(restartRefusalReason(409, { error: 'conflict', reason: 'no_pane' })).toBe('no_pane')
  })

  it('any other answer is not a refusal the operator may override', () => {
    expect(restartRefusalReason(409, { error: 'conflict', reason: 'already_consumed' })).toBeNull()
    expect(restartRefusalReason(409, { error: 'conflict' })).toBeNull()
    expect(restartRefusalReason(409, { error: 'status_conflict', reason: 'busy' })).toBeNull()
    expect(restartRefusalReason(500, { error: 'conflict', reason: 'busy' })).toBeNull()
    expect(restartRefusalReason(200, { ok: true })).toBeNull()
    expect(restartRefusalReason(409, null)).toBeNull()
  })
})

describe('postGatedRestart', () => {
  it('an accepted first attempt sends no body and asks nothing', async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply(200, { ok: true }))
    const confirmFn = vi.fn()
    const out = await postGatedRestart(URL, { fetchFn, confirmFn, tFn, agentName: AGENT })
    expect(out.res.ok).toBe(true)
    expect(out.cancelled).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledWith(URL, { method: 'POST' })
    expect(confirmFn).not.toHaveBeenCalled()
  })

  it('refuses to run without the agent name: the question could not say whose restart it is', async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply(409, { error: 'conflict', reason: 'busy' }))
    await expect(postGatedRestart(URL, { fetchFn, confirmFn: () => true, tFn, agentName: '' })).rejects.toThrow('agentName')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('busy: the second confirm names the agent, and a yes resends with force', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(reply(409, { error: 'conflict', reason: 'busy' }))
      .mockResolvedValueOnce(reply(200, { ok: true }))
    const confirmFn = vi.fn().mockReturnValue(true)
    const out = await postGatedRestart(URL, { fetchFn, confirmFn, tFn, agentName: AGENT })
    expect(confirmFn).toHaveBeenCalledWith(tFn('agents.confirm.restart_force_busy', { agent: AGENT }))
    const question = confirmFn.mock.calls[0][0] as string
    expect(question).toContain(AGENT)
    expect(question).toMatch(/dolgozik/)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchFn.mock.calls[1][1].body)).toEqual({ force: true })
    expect(out.res.ok).toBe(true)
    expect(out.cancelled).toBe(false)
  })

  it('busy question: the agent name is the one the restart was for, even if the page moved on meanwhile', async () => {
    // The operator opens agent-b's page while the first request is in flight: the question still names agent-a.
    let onScreen = AGENT
    const fetchFn = vi.fn()
      .mockImplementationOnce(() => { onScreen = 'agent-b'; return Promise.resolve(reply(409, { error: 'conflict', reason: 'busy' })) })
      .mockResolvedValueOnce(reply(200, { ok: true }))
    const confirmFn = vi.fn().mockReturnValue(false)
    const out = await postGatedRestart(URL, { fetchFn, confirmFn, tFn, agentName: AGENT })
    expect(onScreen).toBe('agent-b')
    expect(out.cancelled).toBe(true)
    const question = confirmFn.mock.calls[0][0] as string
    expect(question).toContain('agent-a')
    expect(question).not.toContain('agent-b')
  })

  it('no_pane: the second confirm is worded for the unreadable pane and names the agent', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(reply(409, { error: 'conflict', reason: 'no_pane' }))
      .mockResolvedValueOnce(reply(200, { ok: true }))
    const confirmFn = vi.fn().mockReturnValue(true)
    await postGatedRestart(URL, { fetchFn, confirmFn, tFn, agentName: AGENT })
    expect(confirmFn).toHaveBeenCalledWith(tFn('agents.confirm.restart_force_no_pane', { agent: AGENT }))
    expect(confirmFn.mock.calls[0][0]).toContain(AGENT)
  })

  it('a declined second confirm starts nothing: one request, cancelled', async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply(409, { error: 'conflict', reason: 'busy' }))
    const out = await postGatedRestart(URL, { fetchFn, confirmFn: () => false, tFn, agentName: AGENT })
    expect(out.cancelled).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('other failures are returned as they are and never forced', async () => {
    for (const r of [reply(500, { error: 'internal_error' }), reply(409, { error: 'conflict', reason: 'expired' }), reply(403, { error: 'forbidden' })]) {
      const fetchFn = vi.fn().mockResolvedValue(r)
      const confirmFn = vi.fn()
      const out = await postGatedRestart(URL, { fetchFn, confirmFn, tFn, agentName: AGENT })
      expect(out.res.ok).toBe(false)
      expect(out.cancelled).toBe(false)
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(confirmFn).not.toHaveBeenCalled()
    }
  })

  it('a failed forced attempt is returned, not retried', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(reply(409, { error: 'conflict', reason: 'busy' }))
      .mockResolvedValueOnce(reply(500, { error: 'internal_error' }))
    const out = await postGatedRestart(URL, { fetchFn, confirmFn: () => true, tFn, agentName: AGENT })
    expect(out.res.status).toBe(500)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('plainBody is sent on the first attempt (the Federation page posts {}), and still gated', async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply(409, { error: 'conflict', reason: 'busy' }))
    await postGatedRestart('/api/federation/apply', { fetchFn, confirmFn: () => false, tFn, plainBody: '{}', agentName: AGENT })
    expect(fetchFn.mock.calls[0][1].body).toBe('{}')
  })
})
