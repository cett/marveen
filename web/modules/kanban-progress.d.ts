export interface PercentInput {
  value: string
  validity?: { badInput?: boolean }
}

export type ProgressRead = { ok: true; value: number | null } | { ok: false }

export function progressFromInput(input: PercentInput): ProgressRead

export function displayedProgress(card: { status?: string; progress?: unknown }): number | null
