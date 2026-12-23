export const BOX: { readonly w: number; readonly h: number }
export const OUTER: { readonly rx: number; readonly ry: number }
export const RING_CAPACITY: number
export const NODE_RADIUS: number
export const LABEL_W: number
export const NAME_BOX: { readonly x0: number; readonly x1: number; readonly y0: number; readonly y1: number }
export const CHIP_W: number
export const CHIP_BOX: { readonly x0: number; readonly x1: number; readonly y0: number; readonly y1: number }
export const CLUSTER_GAP: number
export function layoutFleet(input: {
  order: string[]
  clusters?: { id: string; nodeIds: string[] }[]
  mainId?: string | null
}): { positions: Map<string, { x: number; y: number }>; hidden: string[] }
export function overlap(positions: Map<string, { x: number; y: number }>): [string, string] | null
