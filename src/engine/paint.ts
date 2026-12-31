import { contrastColor, stepGlyph, type Shape } from './annotationEngine'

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

export function drawShapes(ctx: CanvasRenderingContext2D, shapes: readonly Shape[], base: CanvasImageSource | null): void {
  for (const shape of shapes) {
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
