// The stream client of the fleet live view (web/modules/fleet-live-stream.js): the SSE parser and the connect / reconnect
// rules. fetch and the sleep timer are injected, so no network and no real waiting is involved.
import { describe, it, expect, vi } from 'vitest'
import { backoffDelay, openFleetLive, streamUrl, takeSseEvents, BUSY_RETRY_MS, STALL_MS } from '../../web/modules/fleet-live-stream.js'

const enc = new TextEncoder()

function bodyOf(...chunks: string[]) {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
}

function response(status: number, body?: ReadableStream) {
  return { status, ok: status >= 200 && status < 300, body: body ?? null }
}

/** a fetch that answers from a queue; the last answer repeats */
function fetchQueue(answers: Array<ReturnType<typeof response> | Error>) {
  const calls: { url: string; init: any }[] = []
  // not async: it answers with a promise (rejected for an Error), which is what the code under test awaits
  const fetchImpl = (url: string, init: any) => {
    calls.push({ url, init })
    const next = answers.length > 1 ? answers.shift()! : answers[0]
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
  }
  return { calls, fetchImpl: fetchImpl as any }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function settle(times = 20) {
  for (let i = 0; i < times; i += 1) await tick()
}

describe('takeSseEvents', () => {
  it('reads one event with its name and data, and keeps an incomplete block for later', () => {
    expect(takeSseEvents('event: message\ndata: {"a":1}\n\n')).toEqual({
      events: [{ event: 'message', data: '{"a":1}' }],
      rest: '',
    })
    expect(takeSseEvents('event: tool_end\ndata: {"b"')).toEqual({ events: [], rest: 'event: tool_end\ndata: {"b"' })
  })

  it('joins several data lines with a newline, ignores comments and an unnamed event is a message', () => {
    const out = takeSseEvents(': keep-alive\ndata: first\ndata: second\n\ndata: third\n\n')
    expect(out.events).toEqual([
      { event: 'message', data: 'first\nsecond' },
      { event: 'message', data: 'third' },
    ])
  })

  it('reads CRLF line endings, skips a block without data, and keeps the event order', () => {
    const out = takeSseEvents('event: snapshot\r\ndata: {}\r\n\r\nevent: ping\r\n\r\nevent: node\r\ndata: {"id":"x"}\r\n\r\n')
    expect(out.events.map((e) => e.event)).toEqual(['snapshot', 'node'])
    expect(out.rest).toBe('')
  })

  it('leaves a half-read CRLF block until its end arrives', () => {
    const first = takeSseEvents('event: message\r\ndata: {"id":1}\r')
    expect(first.events).toEqual([])
    const second = takeSseEvents(first.rest + '\n\r\n')
    expect(second.events).toEqual([{ event: 'message', data: '{"id":1}' }])
  })
})

describe('backoff and url', () => {
  it('doubles the delay from one second and stops at the ceiling', () => {
    expect([0, 1, 2, 3, 4].map(backoffDelay)).toEqual([1000, 2000, 5000, 10000, 30000])
    expect(backoffDelay(5)).toBe(30000)
    expect(backoffDelay(50)).toBe(30000)
    expect(backoffDelay(-3)).toBe(1000)
    expect(BUSY_RETRY_MS).toBe(30000)
    expect(STALL_MS).toBe(45000)
  })

  it('has no query without a tenant, and encodes the tenant id when given', () => {
    expect(streamUrl(null)).toBe('/api/fleet-live/stream')
    expect(streamUrl('')).toBe('/api/fleet-live/stream')
    expect(streamUrl('tenant one')).toBe('/api/fleet-live/stream?tenant=tenant%20one')
  })
})

describe('openFleetLive', () => {
  it('sends the frames of the stream in order, with the event name as the type', async () => {
    const frames: { type: string; data: any }[] = []
    const statuses: string[] = []
    const body = bodyOf('event: snapshot\ndata: {"generatedAt":1}\n\n', 'event: message\ndata: {"id":2}\n\n')
    const { fetchImpl, calls } = fetchQueue([response(200, body), response(401)])
    const live = openFleetLive({
      tenant: 'tenant-one',
      onFrame: (f) => frames.push(f),
      onStatus: (s) => statuses.push(s),
      fetchImpl,
      sleep: async () => {},
    })
    await settle()
    live.close()
    expect(frames).toEqual([
      { type: 'snapshot', data: { generatedAt: 1 } },
      { type: 'message', data: { id: 2 } },
    ])
    expect(statuses[0]).toBe('connecting')
    expect(statuses).toContain('live')
    expect(calls[0].url).toBe('/api/fleet-live/stream?tenant=tenant-one')
    expect(calls[0].init.headers.Accept).toBe('text/event-stream')
    expect(calls[0].init.cache).toBe('no-store')
  })

  // the clock: the first read of Date.now is the connect time, the next one the end of the connection
  function connectionLasting(ms: number) {
    let n = 0
    return vi.spyOn(Date, 'now').mockImplementation(() => (n++ === 0 ? 0 : ms))
  }

  it('reconnects at once after the server ends a stable stream (five-minute close), without a back-off', async () => {
    const sleeps: number[] = []
    const clock = connectionLasting(11000)
    try {
      const { fetchImpl, calls } = fetchQueue([response(200, bodyOf('event: ping\n\n')), response(401)])
      const live = openFleetLive({
        onFrame: () => {},
        onStatus: () => {},
        fetchImpl,
        sleep: (ms) => { sleeps.push(ms); return Promise.resolve() },
      })
      await settle()
      live.close()
      expect(calls).toHaveLength(2)
      expect(sleeps).toEqual([])
    } finally {
      clock.mockRestore()
    }
  })

  it('a stream that ends within 10 s of connecting (the server closing after the snapshot) backs off like a failure', async () => {
    const sleeps: number[] = []
    const clock = connectionLasting(3000)
    try {
      const { fetchImpl } = fetchQueue([response(200, bodyOf('event: ping\n\n')), response(401)])
      const live = openFleetLive({
        onFrame: () => {},
        onStatus: () => {},
        fetchImpl,
        sleep: (ms) => { sleeps.push(ms); return Promise.resolve() },
      })
      await settle()
      live.close()
      expect(sleeps).toEqual([1000])
    } finally {
      clock.mockRestore()
    }
  })

  it('backs off after a failed connect and tries again', async () => {
    const sleeps: number[] = []
    const { fetchImpl, calls } = fetchQueue([new Error('network down'), new Error('still down'), response(401)])
    const statuses: string[] = []
    const live = openFleetLive({
      onFrame: () => {},
      onStatus: (s) => statuses.push(s),
      fetchImpl,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve() },
    })
    await settle()
    live.close()
    expect(calls).toHaveLength(3)
    expect(sleeps).toEqual([1000, 2000])
    expect(statuses).toContain('reconnecting')
  })

  it('reports a 500 as a failed connect and does not hand over a body', async () => {
    const sleeps: number[] = []
    const { fetchImpl } = fetchQueue([response(500), response(401)])
    const statuses: string[] = []
    const live = openFleetLive({ onFrame: () => {}, onStatus: (s) => statuses.push(s), fetchImpl, sleep: (ms) => { sleeps.push(ms); return Promise.resolve() } })
    await settle()
    live.close()
    expect(sleeps).toEqual([1000])
    expect(statuses).not.toContain('live')
  })

  it('waits 30 s after a 429 (too many watchers) and tries again', async () => {
    const sleeps: number[] = []
    const statuses: string[] = []
    const { fetchImpl, calls } = fetchQueue([response(429), response(401)])
    const live = openFleetLive({ onFrame: () => {}, onStatus: (s) => statuses.push(s), fetchImpl, sleep: (ms) => { sleeps.push(ms); return Promise.resolve() } })
    await settle()
    live.close()
    expect(calls).toHaveLength(2)
    expect(sleeps).toEqual([BUSY_RETRY_MS])
    expect(statuses).toContain('busy')
  })

  it('stops on 401 or 403 (no access), without a retry', async () => {
    for (const status of [401, 403]) {
      const { fetchImpl, calls } = fetchQueue([response(status)])
      const statuses: string[] = []
      const live = openFleetLive({ onFrame: () => {}, onStatus: (s) => statuses.push(s), fetchImpl, sleep: async () => {} })
      await settle()
      live.close()
      expect(calls, String(status)).toHaveLength(1)
      expect(statuses, String(status)).toContain('denied')
    }
  })

  it('closes a connection that sends no bytes for 45 s, then reconnects through the back-off', async () => {
    const armed: { fn: () => void; ms: number }[] = []
    const timers = { set: (fn: () => void, ms: number) => { armed.push({ fn, ms }); return armed.length - 1 }, clear: () => {} }
    const signals: AbortSignal[] = []
    const sleeps: number[] = []
    const fetchImpl = (_url: string, init: any) => {
      signals.push(init.signal)
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    const live = openFleetLive({ onFrame: () => {}, onStatus: () => {}, fetchImpl: fetchImpl as any, sleep: (ms) => { sleeps.push(ms); return Promise.resolve() }, timers })
    await settle()
    expect(armed[0].ms).toBe(STALL_MS)
    armed[0].fn() // 45 s of silence
    await settle()
    live.close()
    expect(signals[0].aborted).toBe(true)
    expect(sleeps).toEqual([1000])
    expect(signals).toHaveLength(2)
  })

  it('drops a malformed frame and applies the next one', async () => {
    const frames: any[] = []
    const { fetchImpl } = fetchQueue([response(200, bodyOf('event: message\ndata: {broken\n\n', 'event: message\ndata: {"id":3}\n\n')), response(401)])
    const live = openFleetLive({ onFrame: (f) => frames.push(f), onStatus: () => {}, fetchImpl, sleep: async () => {} })
    await settle()
    live.close()
    expect(frames).toEqual([{ type: 'message', data: { id: 3 } }])
  })

  it('close() aborts the request in flight, stops the loop and reports closed once', async () => {
    let signal: AbortSignal | undefined
    const fetchImpl = (_url: string, init: any) => {
      signal = init.signal
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    const statuses: string[] = []
    const live = openFleetLive({ onFrame: () => {}, onStatus: (s) => statuses.push(s), fetchImpl: fetchImpl as any, sleep: async () => {} })
    await settle()
    live.close()
    live.close()
    await settle()
    expect(signal?.aborted).toBe(true)
    expect(statuses.filter((s) => s === 'closed')).toHaveLength(1)
  })

  it('close() during a back-off sleep ends the loop: no further request', async () => {
    let release: () => void = () => {}
    const { fetchImpl, calls } = fetchQueue([new Error('down'), response(401)])
    const live = openFleetLive({
      onFrame: () => {},
      onStatus: () => {},
      fetchImpl,
      sleep: () => new Promise<void>((resolve) => { release = resolve }),
    })
    await settle()
    live.close()
    release()
    await settle()
    expect(calls).toHaveLength(1)
  })
})
