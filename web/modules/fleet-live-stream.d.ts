export interface FleetFrameEvent { event: string; data: string }
export const MAX_BACKOFF_MS: number
export const BASE_BACKOFF_MS: number
export function takeSseEvents(buffer: string): { events: FleetFrameEvent[]; rest: string }
export function backoffDelay(attempt: number): number
export function streamUrl(tenant: string | null | undefined): string
export function openFleetLive(opts: {
  tenant?: string | null
  onFrame: (frame: { type: string; data: any }) => void
  onStatus: (status: string) => void
  fetchImpl?: (input: string, init?: any) => Promise<any>
  sleep?: (ms: number) => Promise<void>
}): { close(): void }
