export const BOX: { readonly w: number; readonly h: number }
export const OUTER: { readonly rx: number; readonly ry: number }
export const RING_STEP: { readonly rx: number; readonly ry: number }
export const RING_CAPACITY: number
export const NODE_RADIUS: number
export const LABEL_W: number
export const LABEL_TOP: number
export const LABEL_BOTTOM: number
export const CLUSTER_GAP: number
export function layoutFleet(input: {
  order: string[]
  clusters?: { id: string; nodeIds: string[] }[]
  mainId?: string | null
}): Map<string, { x: number; y: number }>
export function overlap(positions: Map<string, { x: number; y: number }>): [string, string] | null
