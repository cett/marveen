import { logger } from '../../logger.js'
import { json, jsonMaybeGzip } from '../http-helpers.js'
import type { RouteContext } from './types.js'

export async function tryHandleStatus(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/status' && method === 'GET') {
    try {
      // Per-service state from the Statuspage components API. On a refused answer
      // the list stays empty and the UI says there is no per-service data rather
      // than showing a fake green grid.
      let components: Array<{ name: string; status: string }> = []
      const compResp = await fetch('https://status.claude.com/api/v2/components.json', { signal: AbortSignal.timeout(10000) })
      if (compResp.ok) {
        const compData = await compResp.json() as { components?: Array<{ name: string; status: string; group?: boolean }> }
        // The same service name can appear under several parent groups (e.g. "API"
        // once per group), which duplicated tiles in the grid: one tile per name,
        // and a non-operational state wins over an operational duplicate, so the
        // merge cannot hide an outage.
        const byName = new Map<string, string>()
        // Anything but an array leaves the list empty (a string would otherwise be
        // walked character by character and reported as degraded).
        for (const c of Array.isArray(compData.components) ? compData.components : []) {
          if (c.group) continue // group containers are not services
          // has(), not a test on the value: a service listed without a state is not
          // operational, and a later operational duplicate must not replace it.
          if (!byName.has(c.name) || byName.get(c.name) === 'operational') byName.set(c.name, c.status)
        }
        components = Array.from(byName, ([name, status]) => ({ name, status }))
      }

      // The overall state comes from the services alone: all operational ->
      // operational, any other state -> degraded, nothing to judge -> unknown.
      let overall = 'unknown'
      if (components.length > 0) overall = components.every(c => c.status === 'operational') ? 'operational' : 'degraded'

      jsonMaybeGzip(req, res, { overall, components, fetchedAt: Date.now() })
    } catch (err) {
      logger.warn({ err }, 'Failed to fetch Claude status')
      json(res, { overall: 'unknown', components: [], fetchedAt: Date.now(), error: 'internal_error', hint: 'Failed to fetch status' })
    }
    return true
  }

  return false
}
