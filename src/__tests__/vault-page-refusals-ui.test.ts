// The Vault page when the server says no: the New key form keeps what was typed and says why, and Show / Edit on a
// write-only entry (code write_only_value) say that the value cannot be read, only saved again. Runs the real
// web/modules/vault.js against a minimal fake DOM.

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const toasts = vi.hoisted(() => [] as string[])

vi.mock('../../web/modules/toast.js', () => ({ showToast: (m: string) => { toasts.push(m) } }))
vi.mock('../../web/modules/i18n.js', () => ({ t: (k: string) => k }))
vi.mock('../../web/modules/tenant-selector.js', () => ({ initTenantSelector: vi.fn() }))

interface FakeElement {
  value: string
  hidden: boolean
  disabled: boolean
  textContent: string
  innerHTML: string
  className: string
  children: FakeElement[]
  listeners: Record<string, Array<(e?: unknown) => unknown>>
  parts: Record<string, FakeElement>
  attrs: Record<string, string>
  card?: FakeElement
  [key: string]: unknown
}

function element(): FakeElement {
  const el: FakeElement = {
    value: '', hidden: false, disabled: false, textContent: '', innerHTML: '', className: '',
    children: [], listeners: {}, parts: {}, attrs: {},
    addEventListener(type: string, fn: (e?: unknown) => unknown) { (el.listeners[type] ??= []).push(fn) },
    appendChild(child: FakeElement) { el.children.push(child) },
    // a card finds what was appended to it; a form finds its own controls, made on first use
    querySelector(selector: string) {
      const cls = selector.slice(1)
      const child = el.children.find(c => c.className === cls)
      if (child) return child
      return el.className === 'vault-card-edit-form' ? (el.parts[cls] ??= element()) : null
    },
    querySelectorAll() { return [] },
    getAttribute(name: string) { return el.attrs[name] ?? null },
    closest() { return el.card },
    focus() {}, select() {}, remove() {},
  }
  return el
}

const byId: Record<string, FakeElement> = {}
const $ = (id: string) => (byId[id] ??= element())
const reveal = element()
const edit = element()
const card = element()

const answers: Record<string, () => Promise<unknown>> = {}
const reply = (status: number, body: unknown) => () => Promise.resolve({
  ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body),
})
const fetchMock = vi.fn((url: string, init?: { method?: string }) => {
  const key = `${init?.method ?? 'GET'} ${url.split('?')[0]}`
  return (answers[key] ?? reply(200, {}))()
})

/** Runs the listeners of one event to their end. */
const fire = async (el: FakeElement, type = 'click') => {
  for (const fn of el.listeners[type] ?? []) await fn()
}

let page: { loadVaultPage: () => Promise<void> }

beforeAll(async () => {
  vi.stubGlobal('document', {
    getElementById: (id: string) => $(id),
    createElement: () => element(),
  })
  vi.stubGlobal('fetch', fetchMock)
  // @ts-expect-error -- plain browser module without a .d.ts
  page = await import('../../web/modules/vault.js') as typeof page
})
afterAll(() => vi.unstubAllGlobals())

beforeEach(() => {
  toasts.length = 0
  fetchMock.mockClear()
  for (const key of Object.keys(answers)) delete answers[key]
})

describe('the New key form', () => {
  const fill = () => {
    $('vaultAddPanel').hidden = false
    $('vaultAddTenantRow').hidden = true
    $('vaultPageIdInput').value = 'done-notice-recipient'
    $('vaultPageLabelInput').value = 'A label'
    $('vaultPageValueInput').value = 'typed-value'
  }
  const typed = () => [$('vaultPageIdInput').value, $('vaultPageLabelInput').value, $('vaultPageValueInput').value]

  it.each([
    ['the server refuses', reply(403, { error: 'forbidden', hint: 'Only a signed-in admin' }), 'vault.toast.save_error: Only a signed-in admin'],
    ['the value is invalid', reply(400, { error: 'invalid_value', hint: 'Exactly one plain email address' }), 'vault.toast.save_error: Exactly one plain email address'],
    ['the request fails', () => Promise.reject(new Error('offline')), 'vault.toast.save_error'],
  ])('keeps the fields and the panel, says why and frees the button when %s', async (_case, answer, toast) => {
    fill()
    answers['POST /api/vault'] = answer
    await fire($('vaultPageAddBtn'))
    expect(typed()).toEqual(['done-notice-recipient', 'A label', 'typed-value'])
    expect($('vaultAddPanel').hidden).toBe(false)
    expect($('vaultPageAddBtn').disabled).toBe(false)
    expect(toasts).toEqual([toast])
  })

  it('empties and closes after an accepted save', async () => {
    fill()
    answers['POST /api/vault'] = reply(200, { ok: true })
    await fire($('vaultPageAddBtn'))
    expect(typed()).toEqual(['', '', ''])
    expect($('vaultAddPanel').hidden).toBe(true)
    expect($('vaultPageAddBtn').disabled).toBe(false)
    expect(toasts).toEqual([])
  })
})

describe('Show and Edit', () => {
  const ID = 'done-notice-recipient'

  beforeAll(async () => {
    for (const btn of [reveal, edit]) { btn.attrs = { 'data-id': ID, 'data-label': ID }; btn.card = card }
    $('vaultPageList').querySelectorAll = ((selector: string) =>
      selector === '.vault-card-reveal' ? [reveal] : selector === '.vault-card-edit' ? [edit] : []) as never
    answers['GET /api/vault'] = reply(200, { secrets: [{ id: ID, label: ID, updatedAt: '2027-01-01T00:00:00.000Z' }] })
    await page.loadVaultPage()
  })
  beforeEach(() => { card.children.length = 0 })

  const refused = reply(403, { error: 'forbidden', code: 'write_only_value', hint: 'not served' })

  it('Show says that the value cannot be read, and shows nothing', async () => {
    answers[`GET /api/vault/${ID}`] = refused
    await fire(reveal)
    expect(toasts).toEqual(['vault.value_write_only'])
    expect(card.children).toEqual([])
  })

  it('Edit says the same and opens an empty form to save a new value', async () => {
    answers[`GET /api/vault/${ID}`] = refused
    await fire(edit)
    expect(toasts).toEqual(['vault.value_write_only'])
    expect(card.children.map(c => c.className)).toEqual(['vault-card-edit-form'])
    expect(card.children[0]!.innerHTML).toContain('value=""')
  })

  it.each([['Show', reveal], ['Edit', edit]])('%s says why another refusal happened, and opens nothing', async (_name, btn) => {
    answers[`GET /api/vault/${ID}`] = reply(403, { error: 'forbidden', hint: 'Not for your role' })
    await fire(btn)
    expect(toasts).toEqual(['Not for your role'])
    expect(card.children).toEqual([])
  })

  it('Edit of a readable entry still fills the form with the value', async () => {
    answers[`GET /api/vault/${ID}`] = reply(200, { value: 'readable' })
    await fire(edit)
    expect(toasts).toEqual([])
    expect(card.children[0]!.innerHTML).toContain('value="readable"')
  })
})

describe('the new text', () => {
  it.each(['hu', 'en'])('exists in %s', (lang) => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'lang', `${lang}.js`), 'utf-8')
    expect(source).toContain("'vault.value_write_only':")
  })
})
