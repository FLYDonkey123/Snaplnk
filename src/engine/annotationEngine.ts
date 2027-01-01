import type { Rect } from '../types/ipc'
import { drawShapes, traceRoundedRect } from './paint'

export const ANNOTATION_TOOLS = [
  'select',
  'rect',
  'ellipse',
  'line',
  'arrow',
  'pen',
  'highlighter',
  'text',
  'mosaic',
  'blur',
  'spotlight',
  'step',
  'eraser',
  'laser',
] as const

export type AnnotationTool = (typeof ANNOTATION_TOOLS)[number]
export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'
export type ShapeHandle = ResizeHandle | 'start' | 'end'

export interface Point {
  x: number
  y: number
}

export interface StrokeStyle {
  color: string
  width: number
}

export interface ShapeStylePatch {
  color?: string
  width?: number
  fontSize?: number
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

export interface BlurShape extends ShapeBase {
  type: 'blur'
  x: number
  y: number
  w: number
  h: number
  radius: number
}

export interface SpotlightShape extends ShapeBase {
  type: 'spotlight'
  x: number
  y: number
  w: number
  h: number
  opacity: number
  cornerRadius?: number
}

export interface StepShape extends ShapeBase {
  type: 'step'
  x: number
  y: number
  n: number
  style: StrokeStyle
}

export type Shape =
  | RectShape
  | EllipseShape
  | LineShape
  | PenShape
  | TextShape
  | MosaicShape
  | BlurShape
  | SpotlightShape
  | StepShape

export type BeautifyPresetId = 'ocean' | 'sunset' | 'aurora' | 'slate' | 'paper'

export interface BeautifyOptions {
  enabled: boolean
  padding: number
  borderRadius: number
  shadowBlur: number
  shadowOffsetY: number
  shadowColor: string
  preset: BeautifyPresetId
  background?: string
  /** Optional output size cap so composited PNG stays within backend frame bounds. */
  outputSize?: { width: number; height: number } | null
}

export interface BeautifyPreset {
  id: BeautifyPresetId
  label: string
  stops: [string, string]
  angleDeg: number
}

export const BEAUTIFY_PRESETS: Record<BeautifyPresetId, BeautifyPreset> = {
  ocean: { id: 'ocean', label: '深海蓝', stops: ['#38bdf8', '#2563eb'], angleDeg: 135 },
  sunset: { id: 'sunset', label: '晚霞橙', stops: ['#fb923c', '#ec4899'], angleDeg: 135 },
  aurora: { id: 'aurora', label: '极光紫', stops: ['#34d399', '#6366f1'], angleDeg: 135 },
  slate: { id: 'slate', label: '商务灰', stops: ['#334155', '#0f172a'], angleDeg: 135 },
  paper: { id: 'paper', label: '简约白', stops: ['#f8fafc', '#e2e8f0'], angleDeg: 135 },
}

export const BEAUTIFY_PRESET_LIST: readonly BeautifyPreset[] = [
  BEAUTIFY_PRESETS.ocean,
  BEAUTIFY_PRESETS.sunset,
  BEAUTIFY_PRESETS.aurora,
  BEAUTIFY_PRESETS.slate,
  BEAUTIFY_PRESETS.paper,
]

export const DEFAULT_BEAUTIFY_OPTIONS: BeautifyOptions = {
  enabled: false,
  padding: 36,
  borderRadius: 12,
  shadowBlur: 32,
  shadowOffsetY: 12,
  shadowColor: 'rgba(15, 23, 42, 0.34)',
  preset: 'ocean',
}

export const LASER_LIFETIME_MS = 1500

export interface LaserPoint {
  x: number
  y: number
  time: number
}

export interface LaserStroke {
  id: string
  color: string
  width: number
  points: LaserPoint[]
}

export class LaserTrailManager {
  private strokes: LaserStroke[] = []
  readonly lifetimeMs: number

  constructor(lifetimeMs = LASER_LIFETIME_MS) {
    this.lifetimeMs = Math.max(100, lifetimeMs)
  }

  startStroke(point: Point, color: string, width: number, now = performance.now()): string {
    const id = createId()
    this.strokes.push({
      id,
      color,
      width: Math.max(2, width),
      points: [{ x: point.x, y: point.y, time: now }],
    })
    return id
  }

  appendPoint(strokeId: string, point: Point, now = performance.now()): boolean {
    const stroke = this.strokes.find((item) => item.id === strokeId)
    if (!stroke) return false
    const last = stroke.points[stroke.points.length - 1]
    if (last && Math.hypot(point.x - last.x, point.y - last.y) < 1.5 && now - last.time < 16) {
      return false
    }
    stroke.points.push({ x: point.x, y: point.y, time: now })
    return true
  }

  /**
   * Continue an active laser stroke while pointer is held down.
   * If the prior stroke has expired & been pruned (e.g. stationary > 1.5s),
   * seamlessly starts a fresh stroke at the current point.
   */
  continueStroke(
    strokeId: string | null,
    point: Point,
    color: string,
    width: number,
    now = performance.now(),
  ): { strokeId: string; changed: boolean } {
    if (strokeId && this.strokes.some((item) => item.id === strokeId)) {
      const changed = this.appendPoint(strokeId, point, now)
      return { strokeId, changed }
    }
    const nextId = this.startStroke(point, color, width, now)
    return { strokeId: nextId, changed: true }
  }

  prune(now = performance.now()): boolean {
    const cutoff = now - this.lifetimeMs
    const next: LaserStroke[] = []
    for (const stroke of this.strokes) {
      const first = stroke.points.findIndex(pt => pt.time > cutoff)
      if (first < 0) continue
      // Preserve both controls of the curve straddling the expiry boundary.
      if (first > 2) stroke.points.splice(0, first - 2)
      next.push(stroke)
    }
    this.strokes = next
    return this.strokes.length > 0
  }

  hasActive(): boolean {
    return this.strokes.length > 0
  }

  getStrokes(): readonly LaserStroke[] {
    return this.strokes
  }

  pointAlpha(point: LaserPoint, now = performance.now()): number {
    const age = now - point.time
    if (age <= 0) return 1
    if (age >= this.lifetimeMs) return 0
    const linear = 1 - age / this.lifetimeMs
    return linear * linear
  }

  clear(): void {
    this.strokes = []
  }
}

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

export function stepStrokeWidth(current: number, deltaY: number, min = 1, max = 24): number {
  if (deltaY === 0) return clamp(Math.round(current), min, max)
  const step = current >= 10 ? 2 : 1
  const next = deltaY < 0 ? current + step : current - step
  return clamp(Math.round(next), min, max)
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

/**
 * Constrain a drag endpoint when Shift is held:
 * - rect/ellipse/mosaic/blur/spotlight -> exact 1:1 square (clamped within bounds without losing 1:1 ratio)
 * - line/arrow -> snap angle to nearest 45deg ray (clamped along the ray within bounds)
 */
export function constrainPoint(
  tool: AnnotationTool,
  start: Point,
  end: Point,
  shiftKey: boolean,
  bounds?: Rect | null,
): Point {
  if (!shiftKey) return end
  const anchor = bounds ? clampPoint(start, bounds) : start
  const dx = end.x - anchor.x
  const dy = end.y - anchor.y
  if (
    tool === 'rect' ||
    tool === 'ellipse' ||
    tool === 'mosaic' ||
    tool === 'blur' ||
    tool === 'spotlight'
  ) {
    const desired = Math.max(Math.abs(dx), Math.abs(dy))
    if (desired === 0) return anchor
    const sx = dx < 0 ? -1 : 1
    const sy = dy < 0 ? -1 : 1
    let span = desired
    if (bounds) {
      const maxX = sx > 0 ? bounds.x + bounds.width - anchor.x : anchor.x - bounds.x
      const maxY = sy > 0 ? bounds.y + bounds.height - anchor.y : anchor.y - bounds.y
      span = Math.min(desired, Math.max(0, maxX), Math.max(0, maxY))
    }
    return {
      x: anchor.x + sx * span,
      y: anchor.y + sy * span,
    }
  }
  if (tool === 'line' || tool === 'arrow') {
    const dist = Math.hypot(dx, dy)
    if (dist === 0) return anchor
    const angle = Math.atan2(dy, dx)
    const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4)
    const rawUx = Math.cos(snapped)
    const rawUy = Math.sin(snapped)
    const ux = Math.abs(rawUx) < 1e-10 ? 0 : rawUx
    const uy = Math.abs(rawUy) < 1e-10 ? 0 : rawUy
    let t = dist
    if (bounds) {
      if (ux > 0) t = Math.min(t, (bounds.x + bounds.width - anchor.x) / ux)
      else if (ux < 0) t = Math.min(t, (bounds.x - anchor.x) / ux)
      if (uy > 0) t = Math.min(t, (bounds.y + bounds.height - anchor.y) / uy)
      else if (uy < 0) t = Math.min(t, (bounds.y - anchor.y) / uy)
      t = Math.max(0, t)
    }
    return {
      x: anchor.x + ux * t,
      y: anchor.y + uy * t,
    }
  }
  return end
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

function estimateLineWidth(line: string, fontSize: number): number {
  let width = 0
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0
    width += code > 0x2e80 ? fontSize * 1.0 : fontSize * 0.6
  }
  return width
}

export function measureTextBox(text: string, fontSize: number): { width: number; height: number } {
  const lines = text.split('\n')
  const width = Math.max(...lines.map((line) => estimateLineWidth(line, fontSize)), fontSize)
  const height = Math.max(lines.length, 1) * fontSize * 1.25
  return { width, height }
}

export function getShapeBounds(shape: Shape): Rect {
  switch (shape.type) {
    case 'rect':
    case 'ellipse':
    case 'mosaic':
    case 'blur':
    case 'spotlight':
      return { x: shape.x, y: shape.y, width: shape.w, height: shape.h }
    case 'line':
    case 'arrow': {
      const box = normalizeRect(shape.x1, shape.y1, shape.x2, shape.y2)
      return {
        x: box.x,
        y: box.y,
        width: Math.max(box.width, 1),
        height: Math.max(box.height, 1),
      }
    }
    case 'pen':
    case 'highlighter': {
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const pt of shape.points) {
        if (pt.x < minX) minX = pt.x
        if (pt.y < minY) minY = pt.y
        if (pt.x > maxX) maxX = pt.x
        if (pt.y > maxY) maxY = pt.y
      }
      if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 1, height: 1 }
      return {
        x: minX,
        y: minY,
        width: Math.max(maxX - minX, 1),
        height: Math.max(maxY - minY, 1),
      }
    }
    case 'text': {
      const { width, height } = measureTextBox(shape.text, shape.fontSize)
      return { x: shape.x, y: shape.y, width, height }
    }
    case 'step':
      return { x: shape.x - 14, y: shape.y - 14, width: 28, height: 28 }
  }
}

export function translateShape(shape: Shape, dx: number, dy: number, bounds: Rect | null): Shape {
  let shiftX = dx
  let shiftY = dy
  if (bounds) {
    const box = getShapeBounds(shape)
    const minDx = bounds.x - box.x
    const maxDx = bounds.x + bounds.width - (box.x + box.width)
    const minDy = bounds.y - box.y
    const maxDy = bounds.y + bounds.height - (box.y + box.height)
    shiftX = maxDx >= minDx ? clamp(dx, minDx, maxDx) : minDx
    shiftY = maxDy >= minDy ? clamp(dy, minDy, maxDy) : minDy
  }
  switch (shape.type) {
    case 'rect':
    case 'ellipse':
    case 'mosaic':
    case 'blur':
    case 'spotlight':
      return { ...shape, x: shape.x + shiftX, y: shape.y + shiftY }
    case 'line':
    case 'arrow':
      return {
        ...shape,
        x1: shape.x1 + shiftX,
        y1: shape.y1 + shiftY,
        x2: shape.x2 + shiftX,
        y2: shape.y2 + shiftY,
      }
    case 'pen':
    case 'highlighter':
      return {
        ...shape,
        points: shape.points.map((pt) => ({ x: pt.x + shiftX, y: pt.y + shiftY })),
      }
    case 'text':
    case 'step':
      return { ...shape, x: shape.x + shiftX, y: shape.y + shiftY }
  }
}

export function resizeShape(
  shape: Shape,
  handle: ShapeHandle,
  dx: number,
  dy: number,
  bounds: Rect | null,
  constrain = false,
): Shape {
  const limit = openBounds(bounds)
  if (shape.type === 'line' || shape.type === 'arrow') {
    if (handle === 'start' || handle === 'end') {
      const anchor = handle === 'start' ? { x: shape.x2, y: shape.y2 } : { x: shape.x1, y: shape.y1 }
      const raw =
        handle === 'start'
          ? { x: shape.x1 + dx, y: shape.y1 + dy }
          : { x: shape.x2 + dx, y: shape.y2 + dy }
      const snapped = constrain
        ? constrainPoint(shape.type, anchor, raw, true, bounds)
        : clampPoint(raw, limit)
      return handle === 'start'
        ? { ...shape, x1: snapped.x, y1: snapped.y }
        : { ...shape, x2: snapped.x, y2: snapped.y }
    }
    const oldBox = getShapeBounds(shape)
    const nextBox = resizeRect(oldBox, handle, dx, dy, limit)
    const sx = oldBox.width > 0 ? nextBox.width / oldBox.width : 1
    const sy = oldBox.height > 0 ? nextBox.height / oldBox.height : 1
    return {
      ...shape,
      x1: nextBox.x + (shape.x1 - oldBox.x) * sx,
      y1: nextBox.y + (shape.y1 - oldBox.y) * sy,
      x2: nextBox.x + (shape.x2 - oldBox.x) * sx,
      y2: nextBox.y + (shape.y2 - oldBox.y) * sy,
    }
  }

  if (handle === 'start' || handle === 'end') return shape

  if (
    shape.type === 'rect' ||
    shape.type === 'ellipse' ||
    shape.type === 'mosaic' ||
    shape.type === 'blur' ||
    shape.type === 'spotlight'
  ) {
    if (constrain && handle.length === 2) {
      const anchorX = handle.includes('w') ? shape.x + shape.w : shape.x
      const anchorY = handle.includes('n') ? shape.y + shape.h : shape.y
      const draggedX = (handle.includes('w') ? shape.x : shape.x + shape.w) + dx
      const draggedY = (handle.includes('n') ? shape.y : shape.y + shape.h) + dy
      const corner = constrainPoint('rect', { x: anchorX, y: anchorY }, { x: draggedX, y: draggedY }, true, bounds)
      const box = normalizeRect(anchorX, anchorY, corner.x, corner.y)
      return { ...shape, x: box.x, y: box.y, w: Math.max(MIN_SPAN, box.width), h: Math.max(MIN_SPAN, box.height) }
    }
    const next = resizeRect({ x: shape.x, y: shape.y, width: shape.w, height: shape.h }, handle, dx, dy, limit)
    return { ...shape, x: next.x, y: next.y, w: Math.max(MIN_SPAN, next.width), h: Math.max(MIN_SPAN, next.height) }
  }

  if (shape.type === 'pen' || shape.type === 'highlighter') {
    const oldBox = getShapeBounds(shape)
    const nextBox = resizeRect(oldBox, handle, dx, dy, limit)
    const sx = oldBox.width > 0 ? nextBox.width / oldBox.width : 1
    const sy = oldBox.height > 0 ? nextBox.height / oldBox.height : 1
    return {
      ...shape,
      points: shape.points.map((pt) => ({
        x: nextBox.x + (pt.x - oldBox.x) * sx,
        y: nextBox.y + (pt.y - oldBox.y) * sy,
      })),
    }
  }

  if (shape.type === 'text') {
    const oldBox = getShapeBounds(shape)
    const nextBox = resizeRect(oldBox, handle, dx, dy, limit)
    const ratio =
      handle === 'e' || handle === 'w'
        ? nextBox.width / Math.max(oldBox.width, 1)
        : nextBox.height / Math.max(oldBox.height, 1)
    const fontSize = clamp(Math.round(shape.fontSize * ratio), 10, 160)
    return {
      ...shape,
      x: handle.includes('w') ? nextBox.x : shape.x,
      y: handle.includes('n') ? nextBox.y : shape.y,
      fontSize,
    }
  }

  return translateShape(shape, dx, dy, bounds)
}

export function restyleShape(shape: Shape, patch: ShapeStylePatch): Shape {
  if (shape.type === 'mosaic') {
    if (typeof patch.width === 'number' && Number.isFinite(patch.width)) {
      return { ...shape, block: Math.max(4, Math.round(patch.width * 4)) }
    }
    return shape
  }
  if (shape.type === 'blur') {
    if (typeof patch.width === 'number' && Number.isFinite(patch.width)) {
      return { ...shape, radius: clamp(Math.round(patch.width * 3), 4, 36) }
    }
    return shape
  }
  if (shape.type === 'spotlight') {
    return shape
  }
  const nextStyle: StrokeStyle = {
    color: typeof patch.color === 'string' && patch.color.trim() ? patch.color : shape.style.color,
    width:
      typeof patch.width === 'number' && Number.isFinite(patch.width) && patch.width > 0
        ? patch.width
        : shape.style.width,
  }
  if (shape.type === 'text') {
    const nextFontSize =
      typeof patch.fontSize === 'number' && Number.isFinite(patch.fontSize)
        ? clamp(Math.round(patch.fontSize), 10, 160)
        : typeof patch.width === 'number' && Number.isFinite(patch.width)
          ? clamp(Math.round(Math.max(14, patch.width * 6)), 10, 160)
          : shape.fontSize
    return { ...shape, fontSize: nextFontSize, style: nextStyle }
  }
  return { ...shape, style: nextStyle }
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
    if (
      shape.type === 'rect' ||
      shape.type === 'mosaic' ||
      shape.type === 'blur' ||
      shape.type === 'spotlight'
    ) {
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
      const { width, height } = measureTextBox(shape.text, shape.fontSize)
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
    case 'mosaic':
    case 'blur':
    case 'spotlight': {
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
      if (shape.type === 'blur') {
        return {
          ...shape,
          x: fitted.x,
          y: fitted.y,
          w: fitted.width,
          h: fitted.height,
          radius: clamp(shape.radius, 4, 36),
        }
      }
      if (shape.type === 'spotlight') {
        return {
          ...shape,
          x: fitted.x,
          y: fitted.y,
          w: fitted.width,
          h: fitted.height,
          opacity: clamp(shape.opacity, 0.15, 0.9),
          cornerRadius: Math.max(0, shape.cornerRadius ?? 8),
        }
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

  getById(id: string): Shape | null {
    return this.shapes.find((shape) => shape.id === id) ?? null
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

  update(id: string, updater: (shape: Shape) => Shape | null): boolean {
    const index = this.shapes.findIndex((shape) => shape.id === id)
    if (index < 0) return false
    const current = this.shapes[index]!
    const candidate = updater(current)
    if (!candidate) return false
    const fitted = fitShape({ ...candidate, id: current.id }, this.bounds)
    if (!fitted) return false
    if (JSON.stringify(fitted) === JSON.stringify(current)) return false
    this.push()
    const next = [...this.shapes]
    next[index] = fitted
    this.shapes = next
    this.emit()
    return true
  }

  updateStyle(id: string, patch: ShapeStylePatch): boolean {
    return this.update(id, (shape) => restyleShape(shape, patch))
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

export function computeBeautifiedSize(
  width: number,
  height: number,
  beautify?: Partial<BeautifyOptions> | null,
): {
  width: number
  height: number
  offsetX: number
  offsetY: number
  padding: number
  borderRadius: number
} {
  const baseW = Math.max(1, Math.round(width))
  const baseH = Math.max(1, Math.round(height))
  if (!beautify?.enabled) {
    return { width: baseW, height: baseH, offsetX: 0, offsetY: 0, padding: 0, borderRadius: 0 }
  }
  const padding = Math.max(0, Math.round(beautify.padding ?? DEFAULT_BEAUTIFY_OPTIONS.padding))
  const rawRadius = Math.max(0, Math.round(beautify.borderRadius ?? DEFAULT_BEAUTIFY_OPTIONS.borderRadius))
  const borderRadius = Math.min(rawRadius, Math.floor(Math.min(baseW, baseH) / 2))
  return {
    width: baseW + padding * 2,
    height: baseH + padding * 2,
    offsetX: padding,
    offsetY: padding,
    padding,
    borderRadius,
  }
}

function fillBeautifyBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  beautify: BeautifyOptions,
): void {
  if (beautify.background && beautify.background.trim()) {
    ctx.fillStyle = beautify.background
    ctx.fillRect(0, 0, width, height)
    return
  }
  const preset = BEAUTIFY_PRESETS[beautify.preset] ?? BEAUTIFY_PRESETS.ocean
  const rad = (preset.angleDeg * Math.PI) / 180
  const cx = width / 2
  const cy = height / 2
  const halfDiag = Math.hypot(width, height) / 2
  const dx = Math.cos(rad) * halfDiag
  const dy = Math.sin(rad) * halfDiag
  const grad = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy)
  grad.addColorStop(0, preset.stops[0])
  grad.addColorStop(1, preset.stops[1])
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)
}

export function resolveBeautifyExportRegion(
  region: Rect,
  frameBounds: Rect,
  beautify?: Partial<BeautifyOptions> | null,
): { exportRegion: Rect; outputSize: { width: number; height: number } | null } {
  if (!beautify?.enabled) {
    return { exportRegion: region, outputSize: null }
  }
  const ideal = computeBeautifiedSize(region.width, region.height, beautify)
  const maxW = Math.max(1, Math.floor(frameBounds.width))
  const maxH = Math.max(1, Math.floor(frameBounds.height))
  if (ideal.width <= maxW && ideal.height <= maxH) {
    const x = clamp(Math.round(region.x - ideal.offsetX), 0, maxW - ideal.width)
    const y = clamp(Math.round(region.y - ideal.offsetY), 0, maxH - ideal.height)
    return {
      exportRegion: { x, y, width: ideal.width, height: ideal.height },
      outputSize: null,
    }
  }
  const scale = Math.min(maxW / ideal.width, maxH / ideal.height)
  const outW = Math.max(1, Math.min(maxW, Math.floor(ideal.width * scale)))
  const outH = Math.max(1, Math.min(maxH, Math.floor(ideal.height * scale)))
  const x = clamp(Math.round(region.x + (region.width - outW) / 2), 0, maxW - outW)
  const y = clamp(Math.round(region.y + (region.height - outH) / 2), 0, maxH - outH)
  return {
    exportRegion: { x, y, width: outW, height: outH },
    outputSize: { width: outW, height: outH },
  }
}

export async function exportCompositedPng(
  baseImage: CanvasImageSource,
  cropRect: Rect,
  shapes: readonly Shape[],
  beautify?: Partial<BeautifyOptions> | null,
): Promise<Uint8Array> {
  const width = Math.max(1, Math.round(cropRect.width))
  const height = Math.max(1, Math.round(cropRect.height))
  const inner = document.createElement('canvas')
  inner.width = width
  inner.height = height
  const innerCtx = inner.getContext('2d')
  if (!innerCtx) throw new Error('无法创建画布')
  innerCtx.drawImage(baseImage, cropRect.x, cropRect.y, cropRect.width, cropRect.height, 0, 0, width, height)
  innerCtx.save()
  innerCtx.translate(-cropRect.x, -cropRect.y)
  drawShapes(innerCtx, shapes, baseImage)
  innerCtx.restore()

  let outputCanvas = inner
  if (beautify?.enabled) {
    const merged: BeautifyOptions = { ...DEFAULT_BEAUTIFY_OPTIONS, ...beautify, enabled: true }
    const layout = computeBeautifiedSize(width, height, merged)
    const targetW = merged.outputSize ? Math.max(1, Math.round(merged.outputSize.width)) : layout.width
    const targetH = merged.outputSize ? Math.max(1, Math.round(merged.outputSize.height)) : layout.height
    const scaleX = targetW / layout.width
    const scaleY = targetH / layout.height
    const fitScale = Math.min(scaleX, scaleY)
    const cardW = Math.max(1, Math.round(width * fitScale))
    const cardH = Math.max(1, Math.round(height * fitScale))
    const cardX = Math.round((targetW - cardW) / 2)
    const cardY = Math.round((targetH - cardH) / 2)
    const cardRadius = Math.max(0, Math.min(Math.round(layout.borderRadius * fitScale), Math.floor(Math.min(cardW, cardH) / 2)))

    const outer = document.createElement('canvas')
    outer.width = targetW
    outer.height = targetH
    const outCtx = outer.getContext('2d')
    if (!outCtx) throw new Error('无法创建美化画布')

    fillBeautifyBackdrop(outCtx, targetW, targetH, merged)

    // Soft elevated drop shadow under the rounded screenshot card
    outCtx.save()
    outCtx.shadowColor = merged.shadowColor
    outCtx.shadowBlur = Math.max(0, merged.shadowBlur * fitScale)
    outCtx.shadowOffsetX = 0
    outCtx.shadowOffsetY = merged.shadowOffsetY * fitScale
    outCtx.fillStyle = '#000000'
    outCtx.beginPath()
    traceRoundedRect(outCtx, cardX, cardY, cardW, cardH, cardRadius)
    outCtx.fill()
    outCtx.restore()

    // Rounded-corner clipped screenshot content
    outCtx.save()
    outCtx.beginPath()
    traceRoundedRect(outCtx, cardX, cardY, cardW, cardH, cardRadius)
    outCtx.clip()
    outCtx.drawImage(inner, 0, 0, width, height, cardX, cardY, cardW, cardH)
    outCtx.restore()

    // Subtle crisp glass rim
    outCtx.save()
    outCtx.strokeStyle = 'rgba(255, 255, 255, 0.28)'
    outCtx.lineWidth = 1
    outCtx.beginPath()
    traceRoundedRect(
      outCtx,
      cardX + 0.5,
      cardY + 0.5,
      Math.max(1, cardW - 1),
      Math.max(1, cardH - 1),
      cardRadius,
    )
    outCtx.stroke()
    outCtx.restore()

    outputCanvas = outer
  }

  const blob = await new Promise<Blob | null>((resolve) => outputCanvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('PNG 导出失败')
  return new Uint8Array(await blob.arrayBuffer())
}
