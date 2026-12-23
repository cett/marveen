// The "Rendszer" block on the Overview: the real web/modules/status-costs.js against a minimal
// fake DOM that holds only the two elements the block has (overall state and service grid), fed
// with an answer in the shape GET /api/status gives.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'

let loadStatus: () => Promise<void>
let t: (key: string) => string

// i18n.js keeps reading `window` after it has loaded, so the same object is put back before every test.
const fakeWindow = {}

function stubBrowser() {
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false })))
}

beforeAll(async () => {
  stubBrowser()
  // @ts-expect-error a browser ES module without type declarations
  ;({ loadStatus } = await import('../../web/modules/status-costs.js'))
  // @ts-expect-error a browser ES module without type declarations
  ;({ t } = await import('../../web/modules/i18n.js'))
})

function element() {
  return {
    className: '',
    textContent: '',
    innerHTML: '',
    children: [] as any[],
    appendChild(child: unknown) { this.children.push(child) },
  }
}

async function render(answer: unknown, httpStatus = 200) {
  stubBrowser()
  const overall = element()
  const grid = element()
  const byId: Record<string, unknown> = { statusOverall: overall, statusServiceGrid: grid }
  vi.stubGlobal('document', { getElementById: (id: string) => byId[id] ?? null, createElement: () => element() })
  const response = { ok: httpStatus >= 200 && httpStatus < 300, status: httpStatus, json: () => Promise.resolve(answer) }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response)))
  await loadStatus()
  return { overall, grid }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('loadStatus', () => {
  it.each(['operational', 'degraded', 'unknown'])('shows the "%s" overall state', async (state) => {
    const { overall } = await render({ overall: state, components: [], fetchedAt: 0 })
    expect(overall.className).toBe(`status-overall ${state}`)
    expect(overall.textContent).toBe(t(`status.overall.${state}`))
  })

  const FAILED = 'Nem sikerult betolteni a statuszt'

  it.each([500, 401, 403, 429, 503])('says it could not load on HTTP %i with a JSON body', async (httpStatus) => {
    const { overall } = await render({ error: 'internal_error' }, httpStatus)
    expect(overall.className).toBe('status-overall unknown')
    expect(overall.textContent).toBe(FAILED)
  })

  it('does not trust a refused answer that looks like a status', async () => {
    const { overall } = await render({ overall: 'operational', components: [] }, 500)
    expect(overall.className).toBe('status-overall unknown')
    expect(overall.textContent).toBe(FAILED)
  })

  it.each([
    ['no overall field', {}],
    ['an unknown value', { overall: 'green', components: [] }],
    ['an inherited object key', { overall: 'constructor', components: [] }],
  ])('says it could not load on a 200 answer with %s', async (_name, answer) => {
    const { overall } = await render(answer)
    expect(overall.className).toBe('status-overall unknown')
    expect(overall.textContent).toBe(FAILED)
  })

  it('draws one tile per service', async () => {
    const { grid } = await render({
      overall: 'degraded',
      components: [{ name: 'API', status: 'operational' }, { name: 'Console', status: 'partial_outage' }],
      fetchedAt: 0,
    })
    expect(grid.children).toHaveLength(2)
    expect(grid.children[1].innerHTML).toContain('Console')
    expect(grid.children[1].innerHTML).toContain(t('status.comp.partial_outage'))
  })
})
