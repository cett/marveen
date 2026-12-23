// The tool calls that are running now, for the fleet live view. The PreToolUse hook announces a start
// (POST /api/tool-log/start), the PostToolUse log of the same tool_use_id ends it. In memory only: a dashboard
// restart forgets everything, and an agent counts as unknown until its next start.
//
// A call can lose its end (denied by another gate, hook killed): it is dropped when its agent is idle or after the TTL.
// Both hooks are asynchronous, so an end may arrive before its start; the start is then ignored.

export const RUNNING_TTL_MS = 10 * 60_000
/** A call just announced may meet a pane reading taken before it: idle does not drop it yet. */
export const IDLE_GRACE_MS = 5000
export const MAX_RUNNING_PER_AGENT = 20
export const MAX_REMEMBERED_ENDS = 1000
/** The ids come from the request body: the memory they take is bounded whatever is posted. */
export const MAX_AGENTS = 500
/** A longer agent id or tool_use_id is ignored, not cut: a slice would keep the whole posted string alive. */
export const MAX_ID_CHARS = 200

const oversized = (agentId: string, toolUseId: string): boolean =>
  agentId.length > MAX_ID_CHARS || toolUseId.length > MAX_ID_CHARS

export interface RunningCall {
  agentId: string
  toolUseId: string
  name: string
  summary: string | null
  /** The tenant the call was made for, resolved like that of its span. null = unknown, no tenant view shows it. */
  tenantId: string | null
  startedAt: number
}

export interface RunningView {
  calls: RunningCall[]
  /** The agent ids (lower case) that have announced a start since boot. */
  known: ReadonlySet<string>
}

export class RunningTools {
  // Keyed by lower-case agent id, then by tool_use_id: one agent cannot end another's call.
  private readonly calls = new Map<string, Map<string, RunningCall>>()
  private readonly seen = new Set<string>()
  private readonly ended = new Set<string>()

  start(call: RunningCall): void {
    if (oversized(call.agentId, call.toolUseId)) return
    const agent = call.agentId.toLowerCase()
    if (!this.seen.has(agent) && this.seen.size >= MAX_AGENTS) return
    this.seen.add(agent)
    if (this.ended.has(JSON.stringify([agent, call.toolUseId]))) return
    const held = this.calls.get(agent) ?? new Map<string, RunningCall>()
    this.calls.set(agent, held.set(call.toolUseId, call))
    // Insertion order: the first one is the oldest.
    if (held.size > MAX_RUNNING_PER_AGENT) held.delete(held.keys().next().value!)
  }

  end(agentId: string, toolUseId: string): void {
    if (oversized(agentId, toolUseId)) return
    const agent = agentId.toLowerCase()
    this.calls.get(agent)?.delete(toolUseId)
    this.ended.add(JSON.stringify([agent, toolUseId]))
    if (this.ended.size > MAX_REMEMBERED_ENDS) this.ended.delete(this.ended.values().next().value!)
  }

  /** What is running at `now`, after the calls of the idle agents and the expired ones are dropped. */
  view(idleAgents: readonly string[], now: number): RunningView {
    const idle = new Set(idleAgents.map((id) => id.toLowerCase()))
    const calls: RunningCall[] = []
    for (const [agent, held] of this.calls) {
      for (const [id, call] of held) {
        const age = now - call.startedAt
        if (age >= RUNNING_TTL_MS || (idle.has(agent) && age >= IDLE_GRACE_MS)) held.delete(id)
        else calls.push(call)
      }
      if (held.size === 0) this.calls.delete(agent)
    }
    return { calls, known: new Set(this.seen) }
  }

  /** Tests only. */
  reset(): void {
    this.calls.clear()
    this.seen.clear()
    this.ended.clear()
  }
}

/** The one register of the dashboard process. */
export const runningTools = new RunningTools()
