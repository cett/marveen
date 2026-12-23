export function restartTargetOf(
  agentName: string,
  mainAgentId: string,
): { url: string; isMain: boolean }

export function markRestarting(agentName: string): void
export function clearRestarting(agentName: string): void
export function isRestarting(agentName: string): boolean

export function syncRestartButton(
  btn: {
    hidden: boolean
    disabled: boolean
    querySelector: (selector: string) => { hidden: boolean } | null
  } | null,
  agentName: string,
): void

export function isStillShown(shownAgentName: string | null | undefined, requestedAgentName: string): boolean
