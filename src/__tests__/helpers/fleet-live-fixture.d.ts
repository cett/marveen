export const FIXTURE_TENANTS: readonly { id: string; name: string }[]
export function fixtureSnapshot(opts?: { tenant?: string | null; now?: number }): any
export function openFixtureLive(opts: {
  tenant?: string | null
  onFrame: (frame: { type: string; data?: any }) => void
  onStatus: (status: string) => void
  intervalMs?: number
  now?: number
}): { close(): void }
