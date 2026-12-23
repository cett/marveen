// The real wording of the restart questions and toasts: the dashboard's own lang files, loaded the way the brand test
// loads them, and a t() with the same {placeholder} substitution as web/modules/i18n.js. The restart UI tests use it
// so they check the sentence the operator reads, not a key name.

export type Dict = Record<string, string>
export type Lang = 'en' | 'hu'

export async function loadLang(lang: Lang): Promise<Dict> {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {}
  await import(/* @vite-ignore */ `../../web/lang/${lang}.js`)
  return (globalThis as unknown as { window: { _i18n: Record<string, Dict> } }).window._i18n[lang]
}

export function makeT(dict: Dict) {
  return (key: string, vars: Record<string, string> = {}): string => {
    const str = dict[key] ?? key
    return str.replace(/\{(\w+)\}/g, (_, k: string) => (vars[k] != null ? vars[k] : `{${k}}`))
  }
}
