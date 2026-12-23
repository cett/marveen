// Fleet live view: the stream client. GET /api/fleet-live/stream is server-sent events, read with fetch (not
// EventSource) so the Bearer header of the app's fetch wrapper is sent. The parser is pure; the connection loop takes
// its fetch, timers and callbacks as parameters, so the reconnect rules are unit-test cells.
//
// Lifecycle rules (the plan, S3):
//   - the server sends a snapshot first on every connect, so a reconnect needs no separate request;
//   - the server closes each connection after 5 minutes: a normal close reconnects at once, but only after a connection
//     that lived longer than STABLE_MS; a shorter one (the server closing right after the snapshot) backs off like a failure;
//   - a failed connect or an unexpected end waits 1, 2, 5, 10, then 30 seconds before it tries again;
//   - 429 (too many watchers) is reported as busy and retried after 30 seconds;
//   - 401/403 (no access) stop the loop and report it, they are not retried;
//   - no bytes (ping every 15 s) for 45 seconds = a dead connection: it is closed and the normal back-off follows;
//   - close() stops everything, including a read in progress.

/** the back-off steps of a failed connect or an unexpected end, in ms; the last one repeats */
export const BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000])
/** a connection that held this long (ms) counts as stable: its normal end reconnects at once and resets the back-off */
export const STABLE_MS = 10000
/** the wait after a 429 (too many watchers), in ms */
export const BUSY_RETRY_MS = 30000
/** no bytes for this long = a dead connection, in ms */
export const STALL_MS = 45000

/**
 * Split the text received so far into complete SSE events. A block ends with an empty line. Lines starting with ':'
 * are comments (keep-alives). A block without data is skipped.
 * @param {string} buffer the text not yet consumed
 * @returns {{events: Array<{event: string, data: string}>, rest: string}}
 */
export function takeSseEvents(buffer) {
  const text = String(buffer).replace(/\r\n?/g, '\n')
  const events = []
  let rest = text
  let end = rest.indexOf('\n\n')
  while (end !== -1) {
    const block = rest.slice(0, end)
    rest = rest.slice(end + 2)
    let event = 'message'
    const data = []
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      if (colon === -1) continue
      const field = line.slice(0, colon)
      const value = line[colon + 1] === ' ' ? line.slice(colon + 2) : line.slice(colon + 1)
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') })
    end = rest.indexOf('\n\n')
  }
  return { events, rest }
}

/** The delay before attempt `attempt` (0-based) of a failed connect. */
export function backoffDelay(attempt) {
  const step = Math.min(Math.max(0, attempt), BACKOFF_MS.length - 1)
  return BACKOFF_MS[step]
}

/** The URL of the stream for one tenant filter ('' or null = every tenant the caller may see). */
export function streamUrl(tenant) {
  return '/api/fleet-live/stream' + (tenant ? `?tenant=${encodeURIComponent(tenant)}` : '')
}

/**
 * Open the stream. Frames arrive as { type, data } where type is the SSE event name. Status values reported through
 * onStatus: 'connecting', 'live', 'reconnecting', 'busy' (429), 'denied' (401/403). Returns { close }.
 * @param {{tenant?: string|null, onFrame: (frame: {type: string, data: any}) => void, onStatus: (status: string) => void,
 *   fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>}} opts
 */
export function openFleetLive(opts) {
  const { tenant = null, onFrame, onStatus } = opts
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const timers = opts.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h) }
  const url = streamUrl(tenant)
  let closed = false
  let controller = null
  let attempt = 0
  let connectedAt = null
  let watchdog = null

  // every byte (a ping is one) pushes the stall deadline back; silence past it aborts the read
  function armWatchdog() {
    clearWatchdog()
    watchdog = timers.set(() => {
      watchdog = null
      if (controller) controller.abort()
    }, STALL_MS)
  }

  function clearWatchdog() {
    if (watchdog !== null) timers.clear(watchdog)
    watchdog = null
  }

  function dispatch(event) {
    if (closed) return // a read that resolved just before close() must not deliver its frames
    let data
    try {
      data = JSON.parse(event.data)
    } catch {
      return // a malformed frame is dropped; the next one is still applied
    }
    onFrame({ type: event.event, data })
  }

  async function readBody(res) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      armWatchdog()
      buffer += decoder.decode(value, { stream: true })
      const taken = takeSseEvents(buffer)
      buffer = taken.rest
      for (const event of taken.events) dispatch(event)
    }
  }

  async function run() {
    while (!closed) {
      controller = new AbortController()
      connectedAt = null
      onStatus('connecting')
      let outcome = 'failed'
      armWatchdog()
      try {
        const res = await fetchImpl(url, {
          headers: { Accept: 'text/event-stream' },
          cache: 'no-store',
          signal: controller.signal,
        })
        if (res.status === 429) {
          onStatus('busy')
          await sleep(BUSY_RETRY_MS)
          continue
        }
        if (res.status === 401 || res.status === 403) {
          onStatus('denied')
          return
        }
        if (!res.ok || !res.body) throw new Error('HTTP ' + res.status)
        onStatus('live')
        connectedAt = Date.now()
        await readBody(res)
        outcome = 'closed' // the server ends each stream after five minutes
      } catch {
        if (closed) return
      } finally {
        clearWatchdog()
      }
      if (closed) return
      const lived = connectedAt == null ? 0 : Date.now() - connectedAt
      // only a connection that held counts as good: it resets the back-off, and its normal end reconnects at once
      if (lived > STABLE_MS) attempt = 0
      if (outcome === 'closed' && lived > STABLE_MS) continue
      onStatus('reconnecting')
      await sleep(backoffDelay(attempt))
      attempt += 1
    }
  }

  void run()

  return {
    close() {
      if (closed) return
      closed = true
      clearWatchdog()
      if (controller) controller.abort()
      onStatus('closed')
    },
  }
}
