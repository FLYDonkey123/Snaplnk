import {
  contrastColor,
  getShapeBounds,
  LASER_LIFETIME_MS,
  stepGlyph,
  type BlurShape,
  type LaserStroke,
  type Shape,
  type SpotlightShape,
} from './annotationEngine'

export function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2))
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  if (r > 0) ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  if (r > 0) ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  if (r > 0) ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  if (r > 0) ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

function sourceDimensions(base: CanvasImageSource): { width: number; height: number } {
  if (typeof HTMLCanvasElement !== 'undefined' && base instanceof HTMLCanvasElement) {
    return { width: base.width, height: base.height }
  }
  if (typeof HTMLImageElement !== 'undefined' && base instanceof HTMLImageElement) {
    return { width: base.naturalWidth || base.width, height: base.naturalHeight || base.height }
  }
  if (typeof ImageBitmap !== 'undefined' && base instanceof ImageBitmap) {
    return { width: base.width, height: base.height }
  }
  const maybe = base as { width?: number; height?: number }
  return { width: Number(maybe.width) || 0, height: Number(maybe.height) || 0 }
}

function strokePolyline(ctx: CanvasRenderingContext2D, points: { x: number; y: number }[]): void {
  const first = points[0]
  if (!first || points.length < 2) return
  ctx.beginPath()
  ctx.moveTo(first.x, first.y)
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index]
    const next = points[index + 1]
    if (!current || !next) continue
    ctx.quadraticCurveTo(current.x, current.y, (current.x + next.x) / 2, (current.y + next.y) / 2)
  }
  const last = points[points.length - 1]
  if (last) ctx.lineTo(last.x, last.y)
  ctx.stroke()
}

function drawArrowHead(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, size: number): void {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  const spread = Math.PI / 7
  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - size * Math.cos(angle - spread), y2 - size * Math.sin(angle - spread))
  ctx.lineTo(x2 - size * Math.cos(angle + spread), y2 - size * Math.sin(angle + spread))
  ctx.closePath()
  ctx.fill()
}

function drawMosaic(ctx: CanvasRenderingContext2D, shape: Extract<Shape, { type: 'mosaic' }>, base: CanvasImageSource): void {
  const block = Math.max(4, shape.block)
  const columns = Math.max(1, Math.round(shape.w / block))
  const rows = Math.max(1, Math.round(shape.h / block))
  const sample = document.createElement('canvas')
  sample.width = columns
  sample.height = rows
  const sampleCtx = sample.getContext('2d')
  if (!sampleCtx) return
  sampleCtx.imageSmoothingEnabled = false
  sampleCtx.drawImage(base, shape.x, shape.y, shape.w, shape.h, 0, 0, columns, rows)
  ctx.save()
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(sample, shape.x, shape.y, shape.w, shape.h)
  ctx.restore()
}

function drawBlur(ctx: CanvasRenderingContext2D, shape: BlurShape, base: CanvasImageSource): void {
  const radius = Math.max(4, Math.round(shape.radius))
  const dims = sourceDimensions(base)
  const pad = Math.ceil(radius * 2)

  const sx = Math.max(0, Math.floor(shape.x - pad))
  const sy = Math.max(0, Math.floor(shape.y - pad))
  const right = dims.width > 0 ? Math.min(dims.width, Math.ceil(shape.x + shape.w + pad)) : Math.ceil(shape.x + shape.w + pad)
  const bottom = dims.height > 0 ? Math.min(dims.height, Math.ceil(shape.y + shape.h + pad)) : Math.ceil(shape.y + shape.h + pad)
  const sw = Math.max(1, right - sx)
  const sh = Math.max(1, bottom - sy)

  const off = document.createElement('canvas')
  off.width = sw
  off.height = sh
  const offCtx = off.getContext('2d')
  if (!offCtx) return

  if (typeof (offCtx as { filter?: unknown }).filter === 'string') {
    offCtx.filter = `blur(${radius}px)`
    offCtx.drawImage(base, sx, sy, sw, sh, 0, 0, sw, sh)
    offCtx.filter = 'none'
  } else {
    // Fallback smooth downscale/upscale blur when CanvasRenderingContext2D.filter is unavailable
    const scale = Math.max(0.08, 1 / Math.max(2, radius * 0.6))
    const small = document.createElement('canvas')
    small.width = Math.max(1, Math.round(sw * scale))
    small.height = Math.max(1, Math.round(sh * scale))
    const sCtx = small.getContext('2d')
    if (sCtx) {
      sCtx.imageSmoothingEnabled = true
      sCtx.drawImage(base, sx, sy, sw, sh, 0, 0, small.width, small.height)
      offCtx.imageSmoothingEnabled = true
      offCtx.drawImage(small, 0, 0, small.width, small.height, 0, 0, sw, sh)
    }
  }

  ctx.save()
  ctx.beginPath()
  ctx.rect(shape.x, shape.y, shape.w, shape.h)
  ctx.clip()
  ctx.drawImage(off, sx, sy, sw, sh)
  ctx.restore()
}

function drawSpotlights(ctx: CanvasRenderingContext2D, spotlights: readonly SpotlightShape[]): void {
  if (spotlights.length === 0) return
  const opacity = spotlights.reduce((acc, item) => Math.max(acc, item.opacity), 0.58)
  ctx.save()
  ctx.beginPath()
  ctx.rect(-100_000, -100_000, 200_000, 200_000)
  for (const spot of spotlights) {
    traceRoundedRect(ctx, spot.x, spot.y, spot.w, spot.h, spot.cornerRadius ?? 8)
  }
  ctx.fillStyle = `rgba(0, 0, 0, ${opacity})`
  ctx.fill('evenodd')

  // Soft crisp highlight outline around each spotlight window
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)'
  ctx.lineWidth = 1.5
  for (const spot of spotlights) {
    ctx.beginPath()
    traceRoundedRect(ctx, spot.x, spot.y, spot.w, spot.h, spot.cornerRadius ?? 8)
    ctx.stroke()
  }
  ctx.restore()
}

export function drawShapes(ctx: CanvasRenderingContext2D, shapes: readonly Shape[], base: CanvasImageSource | null): void {
  const spotlights = shapes.filter((shape): shape is SpotlightShape => shape.type === 'spotlight')
  let spotlightsDrawn = false

  for (const shape of shapes) {
    if (shape.type === 'spotlight') {
      if (!spotlightsDrawn) {
        drawSpotlights(ctx, spotlights)
        spotlightsDrawn = true
      }
      continue
    }

    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    if (shape.type === 'rect' || shape.type === 'ellipse' || shape.type === 'line' || shape.type === 'arrow' || shape.type === 'pen') {
      ctx.strokeStyle = shape.style.color
      ctx.fillStyle = shape.style.color
      ctx.lineWidth = shape.style.width
    }
    if (shape.type === 'rect') {
      ctx.strokeRect(shape.x, shape.y, shape.w, shape.h)
    } else if (shape.type === 'ellipse') {
      const radiusX = Math.abs(shape.w) / 2
      const radiusY = Math.abs(shape.h) / 2
      if (radiusX > 0 && radiusY > 0) {
        ctx.beginPath()
        ctx.ellipse(shape.x + shape.w / 2, shape.y + shape.h / 2, radiusX, radiusY, 0, 0, Math.PI * 2)
        ctx.stroke()
      }
    } else if (shape.type === 'line') {
      ctx.beginPath()
      ctx.moveTo(shape.x1, shape.y1)
      ctx.lineTo(shape.x2, shape.y2)
      ctx.stroke()
    } else if (shape.type === 'arrow') {
      ctx.beginPath()
      ctx.moveTo(shape.x1, shape.y1)
      ctx.lineTo(shape.x2, shape.y2)
      ctx.stroke()
      drawArrowHead(ctx, shape.x1, shape.y1, shape.x2, shape.y2, 10 + shape.style.width * 3)
    } else if (shape.type === 'pen') {
      strokePolyline(ctx, shape.points)
    } else if (shape.type === 'highlighter') {
      ctx.globalAlpha = 0.38
      ctx.strokeStyle = shape.style.color
      ctx.lineWidth = Math.max(12, shape.style.width * 4)
      strokePolyline(ctx, shape.points)
    } else if (shape.type === 'text') {
      ctx.fillStyle = shape.style.color
      ctx.font = `${shape.fontSize}px "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif`
      ctx.textBaseline = 'top'
      const lines = shape.text.split('\n')
      lines.forEach((line, index) => {
        ctx.fillText(line, shape.x, shape.y + index * shape.fontSize * 1.25)
      })
    } else if (shape.type === 'mosaic') {
      if (base) drawMosaic(ctx, shape, base)
    } else if (shape.type === 'blur') {
      if (base) drawBlur(ctx, shape, base)
    } else if (shape.type === 'step') {
      ctx.beginPath()
      ctx.arc(shape.x, shape.y, 13, 0, Math.PI * 2)
      ctx.fillStyle = shape.style.color
      ctx.fill()
      ctx.fillStyle = contrastColor(shape.style.color)
      ctx.font = '700 13px "Segoe UI Variable", "Segoe UI", sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(stepGlyph(shape.n), shape.x, shape.y + 0.5)
    }
    ctx.restore()
  }
}

export interface SelectionHandlePoint {
  id: 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'start' | 'end'
  x: number
  y: number
  cursor: string
}

export function getSelectionHandles(shape: Shape): SelectionHandlePoint[] {
  if (shape.type === 'line' || shape.type === 'arrow') {
    return [
      { id: 'start', x: shape.x1, y: shape.y1, cursor: 'grab' },
      { id: 'end', x: shape.x2, y: shape.y2, cursor: 'grab' },
    ]
  }
  if (shape.type === 'step') {
    return []
  }
  const box = getShapeBounds(shape)
  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  const right = box.x + box.width
  const bottom = box.y + box.height
  return [
    { id: 'nw', x: box.x, y: box.y, cursor: 'nwse-resize' },
    { id: 'n', x: cx, y: box.y, cursor: 'ns-resize' },
    { id: 'ne', x: right, y: box.y, cursor: 'nesw-resize' },
    { id: 'e', x: right, y: cy, cursor: 'ew-resize' },
    { id: 'se', x: right, y: bottom, cursor: 'nwse-resize' },
    { id: 's', x: cx, y: bottom, cursor: 'ns-resize' },
    { id: 'sw', x: box.x, y: bottom, cursor: 'nesw-resize' },
    { id: 'w', x: box.x, y: cy, cursor: 'ew-resize' },
  ]
}

export function drawSelectionOverlay(
  ctx: CanvasRenderingContext2D,
  shape: Shape,
  cssScale: number,
): void {
  const inv = 1 / Math.max(cssScale, 0.05)
  const pad = 4 * inv
  const box = getShapeBounds(shape)

  ctx.save()
  if (shape.type === 'line' || shape.type === 'arrow') {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
    ctx.lineWidth = 2 * inv
    ctx.setLineDash([5 * inv, 4 * inv])
    ctx.beginPath()
    ctx.moveTo(shape.x1, shape.y1)
    ctx.lineTo(shape.x2, shape.y2)
    ctx.stroke()

    ctx.strokeStyle = '#0078d4'
    ctx.lineWidth = 1.25 * inv
    ctx.beginPath()
    ctx.moveTo(shape.x1, shape.y1)
    ctx.lineTo(shape.x2, shape.y2)
    ctx.stroke()
  } else {
    const rx = box.x - pad
    const ry = box.y - pad
    const rw = box.width + pad * 2
    const rh = box.height + pad * 2

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)'
    ctx.lineWidth = 2.4 * inv
    ctx.setLineDash([6 * inv, 4 * inv])
    ctx.strokeRect(rx, ry, rw, rh)

    ctx.strokeStyle = '#0078d4'
    ctx.lineWidth = 1.4 * inv
    ctx.strokeRect(rx, ry, rw, rh)
  }

  ctx.setLineDash([])
  const handles = getSelectionHandles(shape)
  const handleSize = 8 * inv
  for (const h of handles) {
    ctx.fillStyle = '#ffffff'
    ctx.strokeStyle = '#0078d4'
    ctx.lineWidth = 1.6 * inv
    if (h.id === 'start' || h.id === 'end') {
      ctx.beginPath()
      ctx.arc(h.x, h.y, handleSize * 0.58, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
    } else {
      ctx.fillRect(h.x - handleSize / 2, h.y - handleSize / 2, handleSize, handleSize)
      ctx.strokeRect(h.x - handleSize / 2, h.y - handleSize / 2, handleSize, handleSize)
    }
  }
  ctx.restore()
}

// Keep the scratch storage only as long as the stroke lives.
const laserBuffers = new WeakMap<LaserStroke, {
  texture: OffscreenCanvas
  image: ImageData
  distance: Float32Array
}>()

// A single linear gradient cannot follow bends or loops. Rasterize sample
// times into a small texture around the curve, then stroke the entire path
// twice with the same paint. No per-segment caps or overlapping strokes.
function laserPaint(ctx: CanvasRenderingContext2D, stroke: LaserStroke, now: number, lifetime: number) {
  const pts = stroke.points
  const alpha = (time: number) => Math.max(0, Math.min(1, 1 - (now - time) / lifetime)) ** 2
  const first = pts[0]!
  const last = pts[pts.length - 1]!
  if (last.time === first.time) return { style: stroke.color, opacity: alpha(last.time) }

  const radius = Math.max(3, stroke.width * 1.1) + 4
  let left = first.x, top = first.y, right = left, bottom = top
  for (const p of pts) {
    left = Math.min(left, p.x)
    top = Math.min(top, p.y)
    right = Math.max(right, p.x)
    bottom = Math.max(bottom, p.y)
  }
  left -= radius
  top -= radius
  const scale = Math.max(2, (right + radius - left) / 1024, (bottom + radius - top) / 1024)
  const w = Math.ceil((right + radius - left) / scale)
  const h = Math.ceil((bottom + radius - top) / scale)
  let buffer = laserBuffers.get(stroke)
  if (!buffer || buffer.texture.width < w || buffer.texture.height < h) {
    const width = Math.ceil(w / 64) * 64, height = Math.ceil(h / 64) * 64
    buffer = {
      texture: new OffscreenCanvas(width, height),
      image: new ImageData(width, height),
      distance: new Float32Array(width * height),
    }
    laserBuffers.set(stroke, buffer)
  }
  const { texture, image, distance } = buffer
  const brush = texture.getContext('2d')!
  distance.fill(Infinity)
  image.data.fill(0)
  let from = first
  function line(to: typeof first) {
    const dx = to.x - from.x, dy = to.y - from.y
    const length = dx * dx + dy * dy
    const x0 = Math.max(0, Math.floor((Math.min(from.x, to.x) - radius - left) / scale))
    const x1 = Math.min(w, Math.ceil((Math.max(from.x, to.x) + radius - left) / scale))
    const y0 = Math.max(0, Math.floor((Math.min(from.y, to.y) - radius - top) / scale))
    const y1 = Math.min(h, Math.ceil((Math.max(from.y, to.y) + radius - top) / scale))
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const u = left + (x + 0.5) * scale - from.x
        const v = top + (y + 0.5) * scale - from.y
        const t = length ? Math.max(0, Math.min(1, (u * dx + v * dy) / length)) : 1
        const d = (u - t * dx) ** 2 + (v - t * dy) ** 2
        const index = y * image.width + x
        if (d > distance[index]!) continue
        distance[index] = d
        image.data[index * 4 + 3] = Math.round(255 * alpha(from.time + t * (to.time - from.time)))
      }
    }
    from = to
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const a = from, b = pts[i]!, c = pts[i + 1]!
    const count = Math.max(1, Math.ceil(Math.sqrt(Math.hypot(a.x - 1.5 * b.x + c.x / 2, a.y - 1.5 * b.y + c.y / 2))))
    for (let j = 1; j <= count; j++) {
      const t = j / count, u = 1 - t
      const blend = (x: number, y: number, z: number) => u * u * x + 2 * u * t * y + t * t * (y + z) / 2
      line({ x: blend(a.x, b.x, c.x), y: blend(a.y, b.y, c.y), time: blend(a.time, b.time, c.time) })
    }
  }
  line(last)
  brush.putImageData(image, 0, 0, 0, 0, w, h)
  brush.globalCompositeOperation = 'source-in'
  brush.fillStyle = stroke.color
  brush.fillRect(0, 0, w, h)
  const pattern = ctx.createPattern(texture, 'no-repeat')!
  pattern.setTransform(new DOMMatrix([scale, 0, 0, scale, left, top]))
  return { style: pattern, opacity: 1 }
}

export function drawLaserTrails(
  ctx: CanvasRenderingContext2D,
  strokes: readonly LaserStroke[],
  now: number,
  lifetimeMs = LASER_LIFETIME_MS,
): void {
  if (strokes.length === 0) return
  for (const stroke of strokes) {
    const pts = stroke.points
    if (pts.length === 0) continue

    const tip = pts[pts.length - 1]!
    const remaining = Math.min(1, 1 - (now - tip.time) / lifetimeMs)
    if (remaining <= 0) continue
    const { style, opacity } = laserPaint(ctx, stroke, now, lifetimeMs)
    const start = pts[0]!
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(start.x, start.y)
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i]!
      const next = pts[i + 1]!
      ctx.quadraticCurveTo(p.x, p.y, (p.x + next.x) / 2, (p.y + next.y) / 2)
    }
    // Chromium may discard a perfectly zero-length segment.
    ctx.lineTo(tip.x + (pts.length === 1 ? 0.01 : 0), tip.y)
    ctx.strokeStyle = style
    ctx.shadowColor = stroke.color
    ctx.shadowBlur = 14
    ctx.globalAlpha = opacity * 0.42
    ctx.lineWidth = Math.max(6, stroke.width * 2.2)
    ctx.stroke()
    ctx.shadowBlur = 0
    ctx.globalAlpha = opacity * 0.98
    ctx.lineWidth = Math.max(3, stroke.width)
    ctx.stroke()
    ctx.restore()
  }
}
