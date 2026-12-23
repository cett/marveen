export const RING_RADIUS: number
export const CTX_RADIUS: number
export const PACKET_MS: number
export const PACKET_STATIC_MS: number
export const FLASH_MS: number
export const EDGE_FLASH_MS: number
export const NAME_MAX: number
export function curveControl(a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number }
export function pointOnCurve(a: { x: number; y: number }, b: { x: number; y: number }, t: number): { x: number; y: number }
export function curvePath(a: { x: number; y: number }, b: { x: number; y: number }): string
export function avatarHue(id: string): number
export function initialsOf(label: string | null | undefined): string
export function packetWidth(text: string): number
export function arcDash(percent: number | null, length: number): string
export function createGraph(svg: any, handlers: { onNodeClick(id: string): void; onPacketClick(key: string): void; reduced: boolean }): any
export const CHIP_MAX: number
export const CHIP_TEXT_MAX: number
export function chipWidth(text: string): number
