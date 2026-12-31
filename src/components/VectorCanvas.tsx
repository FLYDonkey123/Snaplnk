import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
import {
  AnnotationEngine,
  createId,
  hitTest,
  normalizeRect,
  smoothPen,
  type AnnotationTool,
  type Point,
  type Shape,
} from '../engine/annotationEngine'
import { drawShapes } from '../engine/paint'
import type { Rect } from '../types/ipc'

export function VectorCanvas({
  engine,
  tool,
  color,
  strokeWidth,
  region,
  base,
}: {
  engine: AnnotationEngine
  tool: AnnotationTool
  color: string
  strokeWidth: number
  region: Rect
  base: CanvasImageSource | null
}) {
  const revision = useSyncExternalStore(engine.subscribe, engine.getRevision, engine.getRevision)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const draft = useRef<Shape | null>(null)
  const origin = useRef<Point | null>(null)
  const erased = useRef<string[]>([])
  const textOpen = useRef(false)
  const [textBox, setTextBox] = useState<{ x: number; y: number; cssX: number; cssY: number } | null>(null)
  const [preview, setPreview] = useState(0)
  const [stageTick, setStageTick] = useState(0)

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setStageTick((value) => value + 1))
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  function toFrame(clientX: number, clientY: number): Point {
    const stage = stageRef.current
    if (!stage || region.width <= 0 || region.height <= 0) return { x: region.x, y: region.y }
    const box = stage.getBoundingClientRect()
    return {
      x: region.x + ((clientX - box.left) / Math.max(box.width, 1)) * region.width,
      y: region.y + ((clientY - box.top) / Math.max(box.height, 1)) * region.height,
    }
  }

  function cssScale(): number {
    const stage = stageRef.current
    if (!stage || region.width <= 0) return 1
    return stage.clientWidth / region.width
  }

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const stage = stageRef.current
    if (!canvas || !stage) return
    const width = Math.max(1, stage.clientWidth)
    const height = Math.max(1, stage.clientHeight)
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx || region.width <= 0 || region.height <= 0) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.save()
    ctx.scale(width / region.width, height / region.height)
    ctx.translate(-region.x, -region.y)
    const hidden = new Set(erased.current)
    const shapes = engine.items.filter((shape) => !hidden.has(shape.id))
    drawShapes(ctx, draft.current ? [...shapes, draft.current] : shapes, base)
    ctx.restore()
  }, [revision, preview, stageTick, region, base, engine])

  useEffect(() => {
    if (textBox) {
      textOpen.current = true
      textRef.current?.focus()
    }
  }, [textBox])

  function bump() {
    setPreview((value) => value + 1)
  }

  function style() {
    return { color, width: strokeWidth }
  }

  function geometry(start: Point, end: Point): Shape | null {
    if (tool === 'line' || tool === 'arrow') {
      return { id: 'preview', type: tool, x1: start.x, y1: start.y, x2: end.x, y2: end.y, style: style() }
    }
    const box = normalizeRect(start.x, start.y, end.x, end.y)
    if (tool === 'mosaic') {
      return { id: 'preview', type: 'mosaic', x: box.x, y: box.y, w: box.width, h: box.height, block: Math.max(6, strokeWidth * 4) }
    }
    if (tool === 'rect' || tool === 'ellipse') {
      return { id: 'preview', type: tool, x: box.x, y: box.y, w: box.width, h: box.height, style: style() }
    }
    return null
  }

  function finishText(value: string) {
    if (!textOpen.current || !textBox) return
    textOpen.current = false
    const body = value.replace(/\s+$/g, '')
    if (body.trim()) {
      engine.add({
        id: createId(),
        type: 'text',
        x: textBox.x,
        y: textBox.y,
        text: body,
        fontSize: Math.max(16, strokeWidth * 6),
        style: style(),
      })
    }
    setTextBox(null)
  }

  function erase(point: Point) {
    const hidden = new Set(erased.current)
    const hit = hitTest(engine.items.filter((shape) => !hidden.has(shape.id)), point.x, point.y)
    if (!hit) return
    erased.current = [...erased.current, hit.id]
    bump()
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) return
    event.stopPropagation()
    if (textBox) {
      finishText(textRef.current?.value ?? '')
      return
    }
    const point = toFrame(event.clientX, event.clientY)
    if (tool === 'step') {
      engine.add({ id: createId(), type: 'step', x: point.x, y: point.y, n: 0, style: style() })
      return
    }
    if (tool === 'text') {
      const stage = stageRef.current?.getBoundingClientRect()
      setTextBox({
        x: point.x,
        y: point.y,
        cssX: stage ? event.clientX - stage.left : 0,
        cssY: stage ? event.clientY - stage.top : 0,
      })
      return
    }
    origin.current = point
    if (tool === 'eraser') {
      erased.current = []
      erase(point)
    } else if (tool === 'pen' || tool === 'highlighter') {
      draft.current = { id: 'preview', type: tool, points: [point], style: style() }
      bump()
    } else {
      draft.current = geometry(point, point)
      bump()
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!origin.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const point = toFrame(event.clientX, event.clientY)
    if (tool === 'eraser') {
      erase(point)
      return
    }
    if ((tool === 'pen' || tool === 'highlighter') && draft.current && (draft.current.type === 'pen' || draft.current.type === 'highlighter')) {
      draft.current = { ...draft.current, points: [...draft.current.points, point] }
      bump()
      return
    }
    draft.current = geometry(origin.current, point)
    bump()
  }

  function onPointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!origin.current) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (tool === 'eraser') {
      engine.removeIds(erased.current)
      erased.current = []
    } else if (draft.current?.type === 'pen' || draft.current?.type === 'highlighter') {
      engine.add({ ...draft.current, id: createId(), points: smoothPen(draft.current.points) })
    } else if (draft.current) {
      engine.add({ ...draft.current, id: createId() })
    }
    draft.current = null
    origin.current = null
    bump()
  }

  const fontSize = Math.max(16, strokeWidth * 6) * cssScale()

  return (
    <div className="vector-stage" ref={stageRef} data-tool={tool}>
      <canvas
        ref={canvasRef}
        className="vector-canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
      {textBox && (
        <textarea
          ref={textRef}
          className="vector-text"
          style={{ left: textBox.cssX, top: textBox.cssY, color, fontSize }}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              textOpen.current = false
              setTextBox(null)
            } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              finishText(event.currentTarget.value)
            }
          }}
          onBlur={(event) => finishText(event.currentTarget.value)}
        />
      )}
    </div>
  )
}
