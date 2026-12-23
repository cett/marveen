// The wire contract of GET /api/fleet-live/stream: the frames and their data (plan/fleet-live-view, "S2 wire
// contract", shared with the view). A client ignores unknown event types and unknown fields, so adding is compatible;
// renaming or removing is not. All times are unix seconds.

import type { FleetEdge, FleetNode, FleetSnapshot } from './snapshot.js'

/** The node fields that travel in a `node` frame. lastTool never does: `tool_end` carries it. */
export const NODE_DELTA_FIELDS = ['state', 'runningSince', 'model', 'contextPercent', 'blackboard', 'approvals', 'runningTool', 'runningToolKnown'] as const

/** A present field replaces the whole value, null = unknown or cleared, absent = unchanged. */
export type NodeDelta = Pick<FleetNode, 'id'> & Partial<Pick<FleetNode, (typeof NODE_DELTA_FIELDS)[number]>>

/** `id` is the node id. */
export type ToolEndData = Pick<FleetNode, 'id'> & NonNullable<FleetNode['lastTool']>

export interface MessageData {
  messageId: number
  /** Node ids, never equal. */
  from: string
  to: string
  at: number
  /** At most STREAM_TEXT_MAX_CHARS characters. null = not shown to this viewer: a packet with no text. */
  text: string | null
  truncated: boolean
}

export interface FleetFrames {
  /** The first frame of every connection, and again when the node set, a cluster or a label changes. */
  snapshot: FleetSnapshot
  node: NodeDelta
  tool_end: ToolEndData
  message: MessageData
  /** Replaces the whole list, sent when the counts change. A `message` is not counted into them by the client. */
  edges: { edges: FleetEdge[] }
  ping: { at: number }
}

export type FleetFrame = { [K in keyof FleetFrames]: [K, FleetFrames[K]] }[keyof FleetFrames]

/** Exactly `event:` and one `data:` line: no id, retry or comment lines. */
export const encodeFrame = ([type, data]: FleetFrame): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
