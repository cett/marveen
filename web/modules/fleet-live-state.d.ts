export interface FleetViewNode {
  id: string
  label: string
  isMain: boolean
  state: string
  runningSince: number | null
  model: string | null
  contextPercent: number | null
  blackboard: { status: string; summary: string; taskRef: string | null; blockedBy: string | null; blockedReason: string | null; updatedAt: number } | null
  approvals: { id: string; category: string; requestedAt: number; timeoutAt: number | null }[]
  lastTool: { name: string; summary: string | null; at: number; ok: boolean } | null
  runningTool: { name: string; summary: string | null; at: number } | null
  runningToolKnown: boolean | null
  lastMessage: { at: number; from: string; to: string; text: string } | null
}
export interface FleetViewEdge { from: string; to: string; count: number; lastAt: number }
export interface FleetViewCluster { id: string; name: string; rootId: string | null; nodeIds: string[] }
export interface FleetView {
  tenant: string | null
  generatedAt: number
  mainId: string | null
  order: string[]
  nodes: Map<string, FleetViewNode>
  edges: Map<string, FleetViewEdge>
  clusters: FleetViewCluster[]
  feed: { kind: 'message' | 'tool'; key: string; at: number; from: string | null; to: string | null; text: string; ok?: boolean }[]
}
export interface FleetFrame { type: string; data?: any }
export type FleetEffect = { kind: 'packet'; from: string; to: string; key: string } | { kind: 'tool'; agentId: string }

export const FEED_MAX: number
export const PREVIEW_CHARS: number
export const MESSAGE_WINDOW_SECONDS: number
export const TOOL_CHIP_HIDE_SECONDS: number
export const MESSAGE_MAX_CHARS: number
export const SEEN_MESSAGES_MAX: number
export const SEEN_MESSAGES_MAX: number
export function emptyView(): FleetView
export function normalizeNode(raw: any): FleetViewNode
export function applySnapshot(view: FleetView, snap: any): FleetView
export function applyFrame(view: FleetView, frame: FleetFrame | undefined | null): FleetEffect[]
export function toneOf(node: FleetViewNode): 'active' | 'blocked' | 'off' | 'error' | 'unreachable' | 'idle'
export function contextTone(percent: number | null): 'ok' | 'warn' | 'danger' | 'unknown'
export function formatAge(seconds: number, units?: { sec: string; min: string }): string
export function toolChip(node: FleetViewNode, nowSec: number, units?: { sec: string; min: string }): { text: string; opacity: number; ok: boolean } | null
export function runningToolOf(raw: any): { name: string; summary: string | null; at: number } | null
export function runningChip(node: FleetViewNode): { text: string } | null
export function runningLine(
  node: FleetViewNode,
  nowSec: number,
  units: { sec: string; min: string },
  texts: { none: string; unknown: string },
): { text: string; state: 'running' | 'none' | 'unknown' | 'absent' }
export function knownOf(raw: any): boolean | null
export function lastToolStyle(node: FleetViewNode): 'unknown' | 'plain'
export function toolLineText(tool: { name: string; summary?: string | null; at: number; ok: boolean } | null | undefined, nowSec: number, units: { sec: string; min: string }, errorText: string): string
export function tenantSelectorVisible(tenantCount: number): boolean
export function preview(text: unknown, max?: number): string
export function kpis(view: FleetView, nowSec: number): { active: number; blocked: number; idle: number; perMinute: number }
export function edgeList(view: FleetView): FleetViewEdge[]
export function edgeWidth(count: number, maxCount: number): number
export function edgeKey(from: string, to: string): string
