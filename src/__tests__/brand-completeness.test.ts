import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildManifest, rewriteIndexHtml } from '../web/routes/static.js'
// @ts-expect-error -- plain .mjs hook script, no types
import { buildGateMsg, readBrandEnv } from '../../scripts/email-send-gate.mjs'

// Repo root = two levels up from src/__tests__/.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// Replicate web/app.js t()'s token substitution (same regex + fallback) so the
// i18n default-identity proof needs no browser. The brand tokens are merged in
// app.js before params; here we pass the already-merged token map directly.
function substitute(str: string, tokens: Record<string, string>): string {
  return str.replace(/\{(\w+)\}/g, (_, k) => (tokens[k] != null ? tokens[k] : `{${k}}`))
}

// Stock defaults (BRAND_NAME == BOT_NAME == 'Marveen', slug 'marveen') and a
// distinct brand/agent split, to prove both that a default install is unchanged
// and that a renamed install carries its own names on every touched string.
const DEFAULT_TOKENS = { brand: 'Marveen', bot: 'Marveen', agentId: 'marveen' }
const BRANDED_TOKENS = { brand: 'Acme', bot: 'Nova', agentId: 'nova' }

// Load a real dashboard lang file. The files assign to a `window` global with
// no exports, so shim it, import for the side effect, and read the table back.
async function loadLang(lang: 'en' | 'hu'): Promise<Record<string, string>> {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {}
  await import(/* @vite-ignore */ `../../web/lang/${lang}.js`)
  return (globalThis as unknown as { window: { _i18n: Record<string, Record<string, string>> } }).window._i18n[lang]
}

describe('the shipped web files name no product', () => {
  // The name is filled in by the server and the {brand}/{bot} tokens; a literal here would survive a rename.
  const LITERAL = /(?<![A-Za-z_])Marveen(?![A-Z_])/
  const files = readdirSync(join(REPO_ROOT, 'web'), { recursive: true, encoding: 'utf-8' })
    .filter((f) => /\.(js|html|json|css)$/.test(f))

  it('has no literal product name in any of them', () => {
    expect(files.length).toBeGreaterThan(20)
    expect(files.filter((f) => LITERAL.test(readFileSync(join(REPO_ROOT, 'web', f), 'utf-8')))).toEqual([])
  })

  it('gets the name into every chrome place of the real index.html', () => {
    const html = rewriteIndexHtml(readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf-8'), 'a', 'c', 'Acme Suite')
    expect(html).toContain('<title>Acme Suite</title>')
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Acme Suite">')
    expect(html).toContain('id="mobileTopbarTitle">Acme Suite</span>')
    expect(html).toContain('id="sidebarBrandName">Acme Suite</div>')
    expect(html).toContain('id="sidebarBrandMark">A</div>')
  })

  it('names the product in the wizard title and the real unit in the restart hints', async () => {
    for (const lang of ['en', 'hu'] as const) {
      const table = await loadLang(lang)
      expect(substitute(table['onboarding.title'], BRANDED_TOKENS)).toContain('Acme')
      for (const key of ['onboarding.identity.saved_restart_failed', 'onboarding.step1.saved_restart_failed']) {
        expect(substitute(table[key], BRANDED_TOKENS)).toContain('restart nova-channels')
      }
    }
  })
})

describe('the brand before /api/marveen has answered', () => {
  it('is the one the server baked into the page', async () => {
    const g = globalThis as unknown as Record<string, unknown>
    const fakeWindow: Record<string, unknown> = {}
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    vi.stubGlobal('fetch', () => Promise.resolve({ ok: false }))
    vi.stubGlobal('document', {
      querySelector: (selector: string) =>
        selector === 'meta[name="apple-mobile-web-app-title"]' ? { getAttribute: () => 'Acme Suite' } : null,
    })
    try {
      vi.resetModules()
      // @ts-expect-error -- plain browser module, no types
      await import('../../web/modules/i18n.js')
      expect(fakeWindow._brandTokens).toEqual({ brand: 'Acme Suite', bot: 'Acme Suite', agentId: 'fleetward' })
      expect(g.window).toBe(fakeWindow)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('buildManifest brands the PWA manifest', () => {
  const raw = readFileSync(join(REPO_ROOT, 'web', 'manifest.json'), 'utf-8')

  it('keeps the formatting of the shipped file byte for byte around the two names', () => {
    // Guards the trailing-newline / whitespace-reflow regression that a JSON.parse+stringify round-trip
    // would introduce: putting the two placeholders back must give the shipped file again.
    const branded = buildManifest(raw, 'Acme')
    expect(branded.replace('"Acme Dashboard"', '"Dashboard"').replace('"short_name": "Acme"', '"short_name": "Dashboard"')).toBe(raw)
    expect(branded).not.toBe(raw)
  })

  it('preserves every non-brand field', () => {
    const m = JSON.parse(buildManifest(raw, 'Acme'))
    expect(m.description).toBe('AI fleet management dashboard')
    expect(m.start_url).toBe('/')
    expect(m.icons).toHaveLength(2)
  })

  it('substitutes a custom brand into name + short_name only', () => {
    const m = JSON.parse(buildManifest(raw, 'Acme'))
    expect(m.name).toBe('Acme Dashboard')
    expect(m.short_name).toBe('Acme')
    expect(m.description).toBe('AI fleet management dashboard')
  })

  it('leaves input without name/short_name keys untouched', () => {
    expect(buildManifest('{ "other": 1 }', 'Acme')).toBe('{ "other": 1 }')
  })
})

describe('buildGateMsg brands the email-gate deny message', () => {
  it('renders the governance message with the stock defaults', () => {
    expect(buildGateMsg('Fleetward', 'Szabolcs')).toBe(
      'Email-kuldes sub-agentkent tiltott (governance hard-gate). ' +
        'Kuldd a tervezett emailt (CIMZETT + TARGY + TELJES SZOVEG) Fleetwardnek inter-agent uzenetben ' +
        'jovahagyasra; a kimeno emailt Fleetward kuldi. Csak VERIFIKALT cimre (soha nem nevbol talalt cim). ' +
        'Soha ne irj ala Szabolcs nevevel, es soha ne kerj penzt senki neveben.',
    )
  })

  it('substitutes a custom brand + owner and drops the stock names', () => {
    const msg = buildGateMsg('Nova', 'John')
    expect(msg).toContain('Novanek inter-agent')
    expect(msg).toContain('a kimeno emailt Nova kuldi')
    expect(msg).toContain('Soha ne irj ala John nevevel')
    expect(msg).not.toContain('Fleetward')
    expect(msg).not.toMatch(/Szab(olcs|i)/)
  })
})

describe('readBrandEnv reads the install brand from .env', () => {
  it('parses BOT_NAME and OWNER_NAME', () => {
    const env = 'CHANNEL_PROVIDER=telegram\nBOT_NAME=Nova\nOWNER_NAME=John\nWEB_PORT=3420\n'
    expect(readBrandEnv(() => env)).toEqual({ botName: 'Nova', ownerName: 'John' })
  })

  it('strips surrounding single or double quotes', () => {
    expect(readBrandEnv(() => 'BOT_NAME="Nova"\nOWNER_NAME=\'John Doe\'\n')).toEqual({
      botName: 'Nova',
      ownerName: 'John Doe',
    })
  })

  it('falls back to the stock defaults for missing keys', () => {
    expect(readBrandEnv(() => 'WEB_PORT=3420\n')).toEqual({ botName: 'Fleetward', ownerName: 'Szabolcs' })
  })

  it('falls back to the stock defaults when the file cannot be read', () => {
    expect(
      readBrandEnv(() => {
        throw new Error('ENOENT')
      }),
    ).toEqual({ botName: 'Fleetward', ownerName: 'Szabolcs' })
  })
})

describe('i18n brand tokens keep a stock install byte-identical (en)', () => {
  it('renders the original English strings with default tokens', async () => {
    const en = await loadLang('en')
    expect(substitute(en['updates.brand_subtitle'], DEFAULT_TOKENS)).toBe('Marveen version check')
    expect(substitute(en['agents.main_agent_boss'], DEFAULT_TOKENS)).toBe('Marveen Boss')
    expect(substitute(en['agents.toast.main_agent_restarted'], DEFAULT_TOKENS)).toBe('Marveen channels restarted')
    expect(substitute(en['agents.confirm.hard_restart'], DEFAULT_TOKENS)).toBe(
      'Hard restart the marveen-channels session. The ongoing Marveen conversation will be lost (memory is preserved). Continue?',
    )
    expect(substitute(en['settings.desc.DASHBOARD_PUBLIC_URL'], DEFAULT_TOKENS)).toContain('https://marveen.example.com')
    expect(substitute(en['connectors.builtin.computer_use_html'], DEFAULT_TOKENS)).toContain('not by Marveen.')
    expect(substitute(en['connectors.builtin.chrome_html'], DEFAULT_TOKENS)).toContain('Marveen sub-agent launches')
  })

  it('carries the brand/agent names with non-default tokens and drops Marveen', async () => {
    const en = await loadLang('en')
    expect(substitute(en['agents.main_agent_boss'], BRANDED_TOKENS)).toBe('Nova Boss')
    expect(substitute(en['updates.brand_subtitle'], BRANDED_TOKENS)).toBe('Acme version check')
    const restart = substitute(en['agents.confirm.hard_restart'], BRANDED_TOKENS)
    expect(restart).toContain('nova-channels')
    expect(restart).toContain('Nova conversation')
    expect(restart).not.toMatch(/marveen/i)
    expect(substitute(en['connectors.builtin.computer_use_html'], BRANDED_TOKENS)).not.toMatch(/marveen/i)
    expect(substitute(en['settings.desc.DASHBOARD_PUBLIC_URL'], BRANDED_TOKENS)).toContain('https://nova.example.com')
  })
})

describe('i18n brand tokens keep a stock install byte-identical (hu)', () => {
  it('renders the original Hungarian strings with default tokens', async () => {
    const hu = await loadLang('hu')
    expect(substitute(hu['updates.brand_subtitle'], DEFAULT_TOKENS)).toBe('Marveen verzió ellenőrzés')
    expect(substitute(hu['agents.main_agent_boss'], DEFAULT_TOKENS)).toBe('Marveen Főnök')
    expect(substitute(hu['agents.toast.main_agent_restarted'], DEFAULT_TOKENS)).toBe('Marveen channels újraindítva')
    expect(substitute(hu['agents.confirm.hard_restart'], DEFAULT_TOKENS)).toBe(
      'Hard restart a marveen-channels session-ön. A folyamatban lévő Marveen beszélgetés elveszik (memória megmarad). Folytatod?',
    )
  })

  it('carries the brand/agent names with non-default tokens and drops Marveen', async () => {
    const hu = await loadLang('hu')
    expect(substitute(hu['agents.main_agent_boss'], BRANDED_TOKENS)).toBe('Nova Főnök')
    expect(substitute(hu['updates.brand_subtitle'], BRANDED_TOKENS)).toBe('Acme verzió ellenőrzés')
    expect(substitute(hu['agents.confirm.hard_restart'], BRANDED_TOKENS)).not.toMatch(/marveen/i)
  })
})
