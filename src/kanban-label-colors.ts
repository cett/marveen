// The Kanban label colour palette, read on every call: system_config > .env > registry default (settings-store), so a saved
// value applies at the next request without a restart. An empty list falls back to one neutral colour, the palette never
// comes out empty.
import { getEffectiveSettingValue } from './settings-store.js'

export const FALLBACK_LABEL_COLOR = '#64748b'

/** The comma-separated palette text as a list: trimmed, empty items dropped, the fallback when nothing is left. */
export function parseLabelColors(raw: string): string[] {
  const list = raw.split(',').map((c) => c.trim()).filter(Boolean)
  return list.length > 0 ? list : [FALLBACK_LABEL_COLOR]
}

export function getKanbanLabelColors(): string[] {
  return parseLabelColors(String(getEffectiveSettingValue('KANBAN_LABEL_COLORS') ?? ''))
}
