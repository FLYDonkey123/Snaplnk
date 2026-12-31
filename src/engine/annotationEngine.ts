import type { Rect } from '../types/ipc'
import { drawShapes } from './paint'

export const ANNOTATION_TOOLS = [
  'rect', 'ellipse', 'line', 'arrow', 'pen', 'highlighter', 'text', 'mosaic', 'step', 'eraser',
] as const

export type AnnotationTool = (typeof ANNOTATION_TOOLS)[number]
export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'

export interface Point {
  x: number
  y: number
}

export interface StrokeStyle {
  color: string
  width: number
}

interface ShapeBase {
  id: string
}

export interface RectShape extends ShapeBase {
  type: 'rect'
  x: number
  y: number
  w: number
  h: number
  style: StrokeStyle
}

export interface EllipseShape extends ShapeBase {
  type: 'ellipse'
  x: number
  y: number
  w: number
  h: number
  style: StrokeStyle
}

export interface LineShape extends ShapeBase {
  type: 'line' | 'arrow'
  x1: number
  y1: number
  x2: number
  y2: number
  style: StrokeStyle
}

export interface PenShape extends ShapeBase {
  type: 'pen' | 'highlighter'
  points: Point[]
  style: StrokeStyle
}

export interface TextShape extends ShapeBase {
  type: 'text'
  x: number
  y: number
  text: string
  fontSize: number
  style: StrokeStyle
}

export interface MosaicShape extends ShapeBase {
  type: 'mosaic'
  x: number
  y: number
  w: number
  h: number
  block: number
}

export interface StepShape extends ShapeBase {
  type: 'step'
  x: number
  y: number
  n: number
  style: StrokeStyle
}

export type Shape = RectShape | EllipseShape | LineShape | PenShape | TextShape | MosaicShape | StepShape

interface HistoryEntry {
  shapes: Shape[]
  step: number
}

const MIN_SPAN = 1
const HISTORY_LIMIT = 100

export function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

export function clampPoint(point: Point, bounds: Rect): Point {
  return {
    x: clamp(point.x, bounds.x, bounds.x + bounds.width),
    y: clamp(point.y, bounds.y, bounds.y + bounds.height),
  }
}

export function clampRectInside(rect: Rect, bounds: Rect): Rect {
  const left = clamp(rect.x, bounds.x, bounds.x + bounds.width)
  const top = clamp(rect.y, bounds.y, bounds.y + bounds.height)
  const right = clamp(rect.x + rect.width, bounds.x, bounds.x + bounds.width)
  const bottom = clamp(rect.y + rect.height, bounds.y, bounds.y + bounds.height)
  return {
    x: Math.min(left, right),
    y: Math.min(top, bottom),
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

function isPositiveRect(rect: Rect | null | undefined): rect is Rect {
  return Boolean(rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.width > 0 && rect.height > 0)
}

function rectOverlapArea(a: Rect, b: Rect): number {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right > left && bottom > top ? (right - left) * (bottom - top) : 0
}

function distanceSquaredToRect(point: Point, rect: Rect): number {
  const cx = clamp(point.x, rect.x, rect.x + rect.width)
  const cy = clamp(point.y, rect.y, rect.y + rect.height)
  const dx = point.x - cx
  const dy = point.y - cy
  return dx * dx + dy * dy
}

/** Pick the visible monitor rect containing or closest to a selection rect or pointer point. */
export function pickVisibleRect(
  rects: readonly Rect[] | undefined,
  target: Rect | Point | null | undefined,
  fallback: Rect,
): Rect {
  const valid = rects?.filter(isPositiveRect) ?? []
  if (valid.length === 0) return fallback
  if (!target) return valid[0]!

  const isRect = 'width' in target && 'height' in target
  if (isRect) {
    let best: Rect | null = null
    let bestArea = 0
    for (const rect of valid) {
      const area = rectOverlapArea(rect, target)
      if (area > bestArea) {
        bestArea = area
        best = rect
      }
    }
    if (best) return best
  }

  const probe: Point = isRect
    ? { x: target.x + target.width / 2, y: target.y + target.height / 2 }
    : target

  let nearest = valid[0]!
  let minDistance = distanceSquaredToRect(probe, nearest)
  for (let index = 1; index < valid.length; index += 1) {
    const candidate = valid[index]!
    const dist = distanceSquaredToRect(probe, candidate)
    if (dist < minDistance) {
      minDistance = dist
      nearest = candidate
    }
  }
  return nearest
}

/** Clamp a floating box's top-left corner strictly inside a visible monitor rect. */
export function clampToVisibleRect(
  x: number,
  y: number,
  width: number,
  height: number,
  limit: Rect,
): Point {
  const minX = limit.x
  const maxX = Math.max(minX, limit.x + limit.width - width)
  const minY = limit.y
  const maxY = Math.max(minY, limit.y + limit.height - height)
  return {
    x: clamp(x, minX, maxX),
    y: clamp(y, minY, maxY),
  }
}

export function normalizeRect(x0: number, y0: number, x1: number, y1: number): Rect {
  const x = Math.min(x0, x1)
  const y = Math.min(y0, y1)
  return { x, y, width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) }
}

export function resizeRect(rect: Rect, handle: ResizeHandle | 'move', dx: number, dy: number, bounds: Rect): Rect {
  if (handle === 'move') {
    const width = Math.min(rect.width, bounds.width)
    const height = Math.min(rect.height, bounds.height)
    return {
      x: clamp(rect.x + dx, bounds.x, bounds.x + bounds.width - width),
      y: clamp(rect.y + dy, bounds.y, bounds.y + bounds.height - height),
      width,
      height,
    }
  }
  let x = rect.x
  let y = rect.y
  let right = rect.x + rect.width
  let bottom = rect.y + rect.height
  if (handle.includes('w')) x += dx
  if (handle.includes('e')) right += dx
  if (handle.includes('n')) y += dy
  if (handle.includes('s')) bottom += dy
  if (right < x) {
    const swap = x
    x = right
    right = swap
  }
  if (bottom < y) {
    const swap = y
    y = bottom
    bottom = swap
  }
  if (right - x < MIN_SPAN) {
    if (handle.includes('w')) x = right - MIN_SPAN
    else right = x + MIN_SPAN
  }
  if (bottom - y < MIN_SPAN) {
    if (handle.includes('n')) y = bottom - MIN_SPAN
    else bottom = y + MIN_SPAN
  }
  return clampRectInside({ x, y, width: right - x, height: bottom - y }, bounds)
}

export function stepGlyph(n: number): string {
  if (n >= 1 && n <= 20) return String.fromCodePoint(0x2460 + n - 1)
  if (n >= 21 && n <= 35) return String.fromCodePoint(0x3251 + n - 21)
  if (n >= 36 && n <= 50) return String.fromCodePoint(0x32b1 + n - 36)
  return String(n)
}

export function rgbToHex(r: number, g: number, b: number): string {
  const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
  return `#${channel(r)}${channel(g)}${channel(b)}`
}

export function contrastColor(hex: string): string {
  const raw = hex.replace('#', '')
  if (raw.length < 6) return '#ffffff'
  const value = Number.parseInt(raw.slice(0, 6), 16)
  if (Number.isNaN(value)) return '#ffffff'
  const r = (value >> 16) & 255
  const g = (value >> 8) & 255
  const b = value & 255
  return (r * 299 + g * 587 + b * 114) / 1000 > 160 ? '#1a1a1a' : '#ffffff'
}

export function smoothPen(points: Point[]): Point[] {
  if (points.length < 3) return points.map((point) => ({ ...point }))
  let current = points.map((point) => ({ ...point }))
  if (current.length > 240) {
    const sampled: Point[] = []
    const stride = Math.ceil(current.length / 180)
    for (let index = 0; index < current.length; index += stride) {
      const point = current[index]
      if (point) sampled.push(point)
    }
    const last = current[current.length - 1]
    if (last) sampled.push(last)
    current = sampled
  }
  for (let iteration = 0; iteration < 2; iteration += 1) {
    const next: Point[] = [current[0]!]
    for (let index = 0; index < current.length - 1; index += 1) {
      const start = current[index]!
      const end = current[index + 1]!
      next.push({ x: start.x * 0.75 + end.x * 0.25, y: start.y * 0.75 + end.y * 0.25 })
      next.push({ x: start.x * 0.25 + end.x * 0.75, y: start.y * 0.25 + end.y * 0.75 })
    }
    next.push(current[current.length - 1]!)
    current = next
  }
  return current
}

function distanceToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) return Math.hypot(px - x1, py - y1)
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lengthSquared, 0, 1)
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

function pointInRect(x: number, y: number, rect: Rect, pad: number): boolean {
  return x >= rect.x - pad && y >= rect.y - pad && x <= rect.x + rect.width + pad && y <= rect.y + rect.height + pad
}

export function hitTest(shapes: readonly Shape[], x: number, y: number, pad = 6): Shape | null {
  for (let index = shapes.length - 1; index >= 0; index -= 1) {
    const shape = shapes[index]
    if (!shape) continue
    if (shape.type === 'rect' || shape.type === 'mosaic') {
      if (pointInRect(x, y, { x: shape.x, y: shape.y, width: shape.w, height: shape.h }, pad)) return shape
    } else if (shape.type === 'ellipse') {
      const rx = Math.max(shape.w / 2, 0.5) + pad
      const ry = Math.max(shape.h / 2, 0.5) + pad
      const cx = shape.x + shape.w / 2
      const cy = shape.y + shape.h / 2
      const nx = (x - cx) / rx
      const ny = (y - cy) / ry
      if (nx * nx + ny * ny <= 1) return shape
    } else if (shape.type === 'line' || shape.type === 'arrow') {
      const slack = pad + shape.style.width / 2
      if (distanceToSegment(x, y, shape.x1, shape.y1, shape.x2, shape.y2) <= slack) return shape
    } else if (shape.type === 'pen' || shape.type === 'highlighter') {
      const slack = pad + (shape.type === 'highlighter' ? shape.style.width * 2 : shape.style.width / 2)
      for (let point = 1; point < shape.points.length; point += 1) {
        const start = shape.points[point - 1]
        const end = shape.points[point]
        if (!start || !end) continue
        if (distanceToSegment(x, y, start.x, start.y, end.x, end.y) <= slack) return shape
      }
    } else if (shape.type === 'text') {
      const lines = shape.text.split('\n')
      const width = Math.max(...lines.map((line) => line.length * shape.fontSize * 0.62), shape.fontSize)
      const height = Math.max(lines.length, 1) * shape.fontSize * 1.25
      if (pointInRect(x, y, { x: shape.x, y: shape.y, width, height }, pad)) return shape
    } else if (shape.type === 'step' && Math.hypot(x - shape.x, y - shape.y) <= 14 + pad) {
      return shape
    }
  }
  return null
}

function openBounds(bounds: Rect | null): Rect {
  if (bounds) return bounds
  return { x: -1e9, y: -1e9, width: 2e9, height: 2e9 }
}

export function fitShape(shape: Shape, bounds: Rect | null): Shape | null {
  const limit = openBounds(bounds)
  switch (shape.type) {
    case 'rect':
    case 'ellipse':
    case 'mosaic': {
      let x = shape.x
      let y = shape.y
      let w = shape.w
      let h = shape.h
      if (w < 0) {
        x += w
        w = -w
      }
      if (h < 0) {
        y += h
        h = -h
      }
      const fitted = clampRectInside({ x, y, width: w, height: h }, limit)
      if (fitted.width < MIN_SPAN || fitted.height < MIN_SPAN) return null
      if (shape.type === 'mosaic') {
        return { ...shape, x: fitted.x, y: fitted.y, w: fitted.width, h: fitted.height, block: Math.max(4, shape.block) }
      }
      return { ...shape, x: fitted.x, y: fitted.y, w: fitted.width, h: fitted.height }
    }
    case 'line':
    case 'arrow': {
      const start = clampPoint({ x: shape.x1, y: shape.y1 }, limit)
      const end = clampPoint({ x: shape.x2, y: shape.y2 }, limit)
      if (Math.hypot(end.x - start.x, end.y - start.y) < MIN_SPAN) return null
      return { ...shape, x1: start.x, y1: start.y, x2: end.x, y2: end.y }
    }
    case 'pen':
    case 'highlighter': {
      const points = shape.points.map((point) => clampPoint(point, limit))
      if (points.length < 2) return null
      return { ...shape, points }
    }
    case 'text': {
      if (!shape.text.trim()) return null
      const point = clampPoint({ x: shape.x, y: shape.y }, limit)
      return { ...shape, x: point.x, y: point.y }
    }
    case 'step': {
      const point = clampPoint({ x: shape.x, y: shape.y }, limit)
      return { ...shape, x: point.x, y: point.y }
    }
  }
}

function cloneEntry(entry: HistoryEntry): HistoryEntry {
  return structuredClone(entry)
}

export class AnnotationEngine {
  bounds: Rect | null = null
  private shapes: Shape[] = []
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  private step = 0
  private revision = 0
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getRevision = () => this.revision

  get items(): readonly Shape[] {
    return this.shapes
  }

  get stepCount(): number {
    return this.step
  }

  canUndo(): boolean {
    return this.undoStack.length > 0
  }

  canRedo(): boolean {
    return this.redoStack.length > 0
  }

  add(shape: Shape): boolean {
    const fitted = fitShape(shape, this.bounds)
    if (!fitted) return false
    this.push()
    let stored = fitted
    if (fitted.type === 'step') {
      this.step += 1
      stored = { ...fitted, n: this.step }
    }
    this.shapes = [...this.shapes, stored]
    this.emit()
    return true
  }

  removeIds(ids: readonly string[]): boolean {
    if (ids.length === 0) return false
    const drop = new Set(ids)
    const next = this.shapes.filter((shape) => !drop.has(shape.id))
    if (next.length === this.shapes.length) return false
    this.push()
    this.shapes = next
    this.emit()
    return true
  }

  eraseAt(x: number, y: number): boolean {
    const hit = hitTest(this.shapes, x, y)
    if (!hit) return false
    return this.removeIds([hit.id])
  }

  undo(): boolean {
    const previous = this.undoStack.pop()
    if (!previous) return false
    this.redoStack.push(cloneEntry({ shapes: this.shapes, step: this.step }))
    this.shapes = previous.shapes
    this.step = previous.step
    this.emit()
    return true
  }

  redo(): boolean {
    const next = this.redoStack.pop()
    if (!next) return false
    this.undoStack.push(cloneEntry({ shapes: this.shapes, step: this.step }))
    this.shapes = next.shapes
    this.step = next.step
    this.emit()
    return true
  }

  /** 清屏本身入栈，Ctrl+Z 可以整页恢复。供 Phase 2 的 Esc 清屏复用。 */
  clearAll(): boolean {
    if (this.shapes.length === 0) return false
    this.push()
    this.shapes = []
    this.emit()
    return true
  }

  reset(): void {
    this.shapes = []
    this.step = 0
    this.undoStack = []
    this.redoStack = []
    this.emit()
  }

  private push(): void {
    this.undoStack.push(cloneEntry({ shapes: this.shapes, step: this.step }))
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift()
    this.redoStack = []
  }

  private emit(): void {
    this.revision += 1
    for (const listener of this.listeners) listener()
  }
}

export async function exportCompositedPng(
  baseImage: CanvasImageSource,
  cropRect: Rect,
  shapes: readonly Shape[],
): Promise<Uint8Array> {
  const width = Math.max(1, Math.round(cropRect.width))
  const height = Math.max(1, Math.round(cropRect.height))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建画布')
  ctx.drawImage(baseImage, cropRect.x, cropRect.y, cropRect.width, cropRect.height, 0, 0, width, height)
  ctx.save()
  ctx.translate(-cropRect.x, -cropRect.y)
  drawShapes(ctx, shapes, baseImage)
  ctx.restore()
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('PNG 导出失败')
  return new Uint8Array(await blob.arrayBuffer())
}
