// The Agents page view toggle (web/modules/agents-org-chart.js): TWO views, the card grid and the live fleet view. The live
// view replaced the radial org chart, and the old tree view before it: a "tree" (the #team alias, an old in-memory choice)
// and any unknown name land on the live view. Runs the real module against a stub DOM, like team-tab-save-handler.test.ts.
// The stub has no live-view skeleton, so the mount is a no-op here: the stream and the drawing have their own cells.
//
// Privacy: neutral fixtures only.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'

type Handler = (e?: unknown) => unknown
interface StubEl {
  id: string; hidden: boolean; innerHTML: string; textContent: string
  active: boolean
  handlers: Map<string, Handler>
  classList: { toggle(c: string, on: boolean): void; add(): void; remove(): void; contains(): boolean }
  [key: string]: unknown
}
const elements = new Map<string, StubEl>()
const makeEl = (id: string): StubEl => {
  const el: StubEl = {
    id, hidden: false, innerHTML: '', textContent: '', active: false, handlers: new Map(), style: {}, dataset: {},
    classList: { toggle: (c: string, on: boolean) => { if (c === 'active') el.active = on }, add() {}, remove() {}, contains: () => false },
    addEventListener: (type: string, fn: Handler) => { el.handlers.set(type, fn) },
    appendChild() {}, append() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null, setAttribute() {}, options: [],
  }
  return el
}
const el = (id: string) => { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id)! }

const installDom = () => {
  vi.stubGlobal('document', {
    getElementById: (id: string) => el(id), querySelector: () => null, querySelectorAll: () => [], createElement: () => makeEl('created'),
    addEventListener() {}, removeEventListener() {}, body: makeEl('body'), documentElement: makeEl('html'), readyState: 'complete',
  })
  vi.stubGlobal('window', { _mainAgent: { agentId: 'agent-main', name: 'Main' }, addEventListener() {}, location: { hash: '', search: '', pathname: '/' }, matchMedia: () => ({ matches: false, addEventListener() {} }) })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  vi.stubGlobal('navigator', { language: 'en', clipboard: {} })
}

describe('the Agents page view toggle', () => {
  const urls: string[] = []
  const CHART = '../../web/modules/agents-org-chart.js'
  const AGENTS = '../../web/modules/agents.js'
  let chart: any
  let agents: any

  beforeAll(async () => {
    installDom()
    // the buttons must exist when the module registers its click handlers
    for (const id of ['agentsGridView', 'agentsLiveView', 'agentsViewGrid', 'agentsViewLive']) el(id)
    chart = await import(/* @vite-ignore */ CHART)
    agents = await import(/* @vite-ignore */ AGENTS)
  })
  beforeEach(() => {
    urls.length = 0
    installDom()
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      urls.push(url)
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) })
    }))
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const settle = () => new Promise((r) => setTimeout(r, 20))

  it('grid shows the grid and hides the live view, with no request', async () => {
    chart.setAgentsView('grid')
    await settle()
    expect(el('agentsGridView').hidden).toBe(false)
    expect(el('agentsLiveView').hidden).toBe(true)
    expect(el('agentsViewGrid').active).toBe(true)
    expect(el('agentsViewLive').active).toBe(false)
    expect(agents.getAgentsActiveView()).toBe('grid')
    expect(urls).toEqual([])
  })

  it('live shows the live view and hides the grid', async () => {
    chart.setAgentsView('live')
    await settle()
    expect(el('agentsGridView').hidden).toBe(true)
    expect(el('agentsLiveView').hidden).toBe(false)
    expect(el('agentsViewLive').active).toBe(true)
    expect(el('agentsViewGrid').active).toBe(false)
    expect(agents.getAgentsActiveView()).toBe('live')
  })

  it('the removed radial and tree views (the #team alias, an old choice) land on live, and an unknown name too', async () => {
    for (const old of ['radial', 'tree', 'something-else', undefined]) {
      chart.setAgentsView(old)
      await settle()
      expect(agents.getAgentsActiveView(), String(old)).toBe('live')
      expect(el('agentsLiveView').hidden).toBe(false)
      expect(el('agentsGridView').hidden).toBe(true)
    }
  })

  it('the two buttons switch the view, and the old chart endpoint is never called', async () => {
    el('agentsViewGrid').handlers.get('click')!()
    await settle()
    expect(el('agentsGridView').hidden).toBe(false)
    el('agentsViewLive').handlers.get('click')!()
    await settle()
    expect(el('agentsLiveView').hidden).toBe(false)
    expect(urls.filter((u) => u.includes('/api/team/graph'))).toEqual([])
  })

  it('hiding the live view from outside (the page is left) leaves the grid choice alone', async () => {
    chart.setAgentsView('live')
    await settle()
    expect(() => chart.hideAgentsLiveView()).not.toThrow()
    expect(agents.getAgentsActiveView()).toBe('live')
  })
})
