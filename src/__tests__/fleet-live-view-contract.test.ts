// The live fleet view as a whole: the markup hooks the script uses, the translation keys of both languages, the removed
// radial chart, and the rule that agent text is written with textContent only. The modules have no browser harness in this
// repo, so the structure is guarded statically (as in agents-view-toggle.test.ts and the other *-contract tests); the
// geometry, the stream and the state have their own cells.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (p: string) => readFileSync(join(root, p), 'utf-8')
const HTML = read('web/index.html')
const HU = read('web/lang/hu.js')
const EN = read('web/lang/en.js')
const VIEW = read('web/modules/fleet-live.js')
const GRAPH = read('web/modules/fleet-live-graph.js')
const STREAM = read('web/modules/fleet-live-stream.js')
const CHART = read('web/modules/agents-org-chart.js')
const CSS = read('web/css/index.css')
const FLEET_MODULES = ['fleet-live.js', 'fleet-live-graph.js', 'fleet-live-stream.js', 'fleet-live-state.js', 'fleet-live-layout.js']
  .map((f) => [f, read(`web/modules/${f}`)] as const)

/** the keys a module passes to t(), including the ones built from a template with a fixed set of values */
function keysUsed(source: string): string[] {
  const keys = new Set<string>()
  for (const m of source.matchAll(/\bt\(\s*'([a-z0-9_.]+)'/g)) keys.add(m[1])
  for (const m of source.matchAll(/\bctx\.t\(\s*'([a-z0-9_.]+)'/g)) keys.add(m[1])
  for (const m of source.matchAll(/t\(`fleet\.live\.(tone|status)\.\$\{[^}]+\}`\)/g)) {
    const values = m[1] === 'tone'
      ? ['active', 'blocked', 'off', 'error', 'unreachable', 'idle']
      : ['connecting', 'live', 'reconnecting', 'busy', 'denied', 'closed']
    for (const v of values) keys.add(`fleet.live.${m[1]}.${v}`)
  }
  return [...keys]
}

describe('the markup of the live view', () => {
  it('has one root with the id the Agents page toggle uses, and the graph inside it', () => {
    expect(HTML).toMatch(/<section class="fleet-live" id="agentsLiveView" data-fl="root" hidden/)
    expect(HTML).toMatch(/<svg class="fleet-graph" data-fl="graph" viewBox="0 0 1150 860"/)
    expect(HTML).toContain('id="agentsViewLive" data-view="live"')
  })

  it('has every data-fl hook the script reads, and no hook the script never reads', () => {
    const hooksInHtml = new Set([...HTML.matchAll(/data-fl="([a-z-]+)"/g)].map((m) => m[1]))
    const hooksInScript = new Set<string>()
    for (const [, source] of FLEET_MODULES) {
      for (const m of source.matchAll(/el\(root, '([a-z-]+)'\)/g)) hooksInScript.add(m[1])
      for (const m of source.matchAll(/querySelector\(`\[data-fl="([a-z-]+)"\]`\)/g)) hooksInScript.add(m[1])
      for (const m of source.matchAll(/setText\(\s*el\(root, '([a-z-]+)'\)/g)) hooksInScript.add(m[1])
    }
    hooksInScript.delete('root')
    for (const hook of hooksInScript) expect(hooksInHtml.has(hook), `missing in index.html: ${hook}`).toBe(true)
    for (const hook of hooksInHtml) {
      if (hook === 'root') continue
      expect(hooksInScript.has(hook), `never read by the script: ${hook}`).toBe(true)
    }
  })
})

describe('the translations of the live view', () => {
  it('has every key the script uses, in both languages', () => {
    const used = new Set<string>()
    for (const [, source] of FLEET_MODULES) for (const k of keysUsed(source)) used.add(k)
    for (const k of keysUsed(GRAPH)) used.add(k)
    // a floor for the scanner itself (32 keys today): the per-key checks below are the real test
    expect(used.size).toBeGreaterThanOrEqual(30)
    for (const key of used) {
      expect(HU, `hu: ${key}`).toContain(`'${key}'`)
      expect(EN, `en: ${key}`).toContain(`'${key}'`)
    }
  })

  it('has every data-i18n key of the markup, in both languages', () => {
    const keys = new Set([...HTML.matchAll(/data-i18n="((?:fleet\.live|team\.view\.live)[a-z0-9_.]*)"/g)].map((m) => m[1]))
    expect(keys.size).toBeGreaterThan(20)
    for (const key of keys) {
      expect(HU, `hu: ${key}`).toContain(`'${key}'`)
      expect(EN, `en: ${key}`).toContain(`'${key}'`)
    }
  })

  it('has no key of the removed radial chart left in either language', () => {
    for (const lang of [HU, EN]) {
      expect(lang).not.toMatch(/'team\.radial\./)
      expect(lang).not.toContain("'team.view.radial'")
    }
  })
})

describe('the removed radial chart', () => {
  it('has no container, no module, no stylesheet and no import of it left', () => {
    expect(HTML).not.toContain('agentsRadialView')
    expect(HTML).not.toContain('radialGraph')
    expect(CHART).not.toMatch(/org-radial|layoutRadial|renderRadialSvg|wireRadialEvents|loadRadialGraph/)
    expect(CSS).not.toContain('org-radial')
    const files = readdirSync(join(root, 'web/modules'))
    expect(files.filter((f) => f.startsWith('org-radial'))).toEqual([])
  })

  it('loads the live stylesheet in the features layer', () => {
    expect(CSS).toMatch(/@import url\("features\/fleet-live\.css"\)\s+layer\(features\);/)
  })
})

describe('the wiring and the text rule', () => {
  it('opens the stream with the one path of the server contract', () => {
    expect(STREAM).toContain("'/api/fleet-live/stream'")
    expect(STREAM).not.toMatch(/new EventSource/) // fetch, so the Bearer header of the app is sent
  })

  it('writes agent text with textContent only: no HTML sink in any live-view module', () => {
    for (const [name, source] of FLEET_MODULES) {
      expect(source, name).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
    }
    expect(GRAPH).not.toMatch(/innerHTML/)
  })

  it('ships no fixture: no page switch, no fixture module in the served web folder, no fixture mark on the page', () => {
    expect(CHART).not.toContain('fleetFixture')
    expect(VIEW).not.toMatch(/fixture/i)
    expect(() => read('web/modules/fleet-live-fixture.js')).toThrow()
    expect(() => read('web/modules/fleet-live-fixture.d.ts')).toThrow()
  })
})
