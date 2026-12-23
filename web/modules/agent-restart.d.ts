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

export function applyProcessControl(
  els: {
    dot: { className: string }
    label: { textContent: string }
    uptime: { textContent: string }
    startBtn: { hidden: boolean; disabled?: boolean }
    stopBtn: { hidden: boolean; disabled?: boolean }
  },
  agent: { name: string; running?: boolean; session?: string },
  mainAgentId: string,
  tFn: (key: string) => string,
): void

export function restartLosesConversation(
  agent: { name: string; running?: boolean; hasTelegram?: boolean; hasSlack?: boolean; hasDiscord?: boolean; hasTeams?: boolean },
  mainAgentId: string,
): boolean

export function runAgentRestart(
  agentName: string,
  deps: {
    mainAgentId: string
    losesConversation?: boolean
    postGated: (url: string) => Promise<{ res: { ok: boolean }; data: unknown; cancelled: boolean }>
    confirmFn: (message: string) => boolean
    tFn: (key: string) => string
    toast: (message: string) => void
    errorText: (apiData: unknown) => string
    refreshDetail: (agentName: string) => Promise<void>
    reloadList: () => void
    refreshControls: () => void
  },
): Promise<void>
