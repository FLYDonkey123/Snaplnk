import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  AnnotationEngine,
  constrainPoint,
  createId,
  hitTest,
  LASER_LIFETIME_MS,
  LaserTrailManager,
  normalizeRect,
  resizeShape,
  smoothPen,
  translateShape,
  type AnnotationTool,
  type Point,
  type Shape,
  type ShapeHandle,
} from '../engine/annotationEngine'
import { drawLaserTrails, drawSelectionOverlay, drawShapes, getSelectionHandles } from '../engine/paint'
import type { Rect } from '../types/ipc'

interface EditSession {
  mode: 'move' | 'resize'
  shapeId: string
  handle: ShapeHandle | null
  start: Point
  originShape: Shape
  previewShape: Shape
  moved: boolean
}

export function VectorCanvas({
  engine,
  tool,
  color,
  strokeWidth,
  region,
  base,
  selectedId,
  onSelectShape,
  laserEnabled = true,
}: {
  engine: AnnotationEngine
  tool: AnnotationTool
  color: string
  strokeWidth: number
  region: Rect
  base: CanvasImageSource | null
  selectedId?: string | null
  laserEnabled?: boolean
  onSelectShape?: (shape: Shape | null) => void
}) {
  const revision = useSyncExternalStore(engine.subscribe, engine.getRevision, engine.getRevision)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)

  const draft = useRef<Shape | null>(null)
  const origin = useRef<Point | null>(null)
  const lastPoint = useRef<Point | null>(null)
  const shiftHeld = useRef(false)
  const erased = useRef<string[]>([])
  const editSession = useRef<EditSession | null>(null)
  const textOpen = useRef(false)

  const laserManager = useRef<LaserTrailManager | null>(null)
  if (!laserManager.current) laserManager.current = new LaserTrailManager(LASER_LIFETIME_MS)
  const activeLaserStrokeId = useRef<string | null>(null)
  const laserPointerDown = useRef(false)
  const laserRafId = useRef<number | null>(null)

  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null)
  const [cursor, setCursor] = useState<string | undefined>(undefined)
  const [textBox, setTextBox] = useState<{ x: number; y: number; cssX: number; cssY: number } | null>(null)
  const [stageTick, setStageTick] = useState(0)

  const activeSelectedId = selectedId !== undefined ? selectedId : internalSelectedId

  const selectShape = useCallback(
    (shape: Shape | null) => {
      if (selectedId === undefined) setInternalSelectedId(shape?.id ?? null)
      onSelectShape?.(shape)
    },
    [selectedId, onSelectShape],
  )

  // Keep latest render props in refs so RAF laser repaints run without React re-renders
  const renderPropsRef = useRef({ engine, region, base, tool, activeSelectedId })
  renderPropsRef.current = { engine, region, base, tool, activeSelectedId }

  const paintCanvas = useCallback(() => {
    const canvas = canvasRef.current
    const stage = stageRef.current
    const {
      engine: currentEngine,
      region: currentRegion,
      base: currentBase,
      tool: currentTool,
      activeSelectedId: currentSelectedId,
    } = renderPropsRef.current
    if (!canvas || !stage) return
    const width = Math.max(1, stage.clientWidth)
    const height = Math.max(1, stage.clientHeight)
    const dpr = window.devicePixelRatio || 1
    const targetW = Math.round(width * dpr)
    const targetH = Math.round(height * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    const ctx = canvas.getContext('2d')
    if (!ctx || currentRegion.width <= 0 || currentRegion.height <= 0) return

    const scaleX = width / currentRegion.width
    const scaleY = height / currentRegion.height

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.save()
    ctx.scale(scaleX, scaleY)
    ctx.translate(-currentRegion.x, -currentRegion.y)

    const hidden = new Set(erased.current)
    const editing = editSession.current
    const shapes = currentEngine.items
      .filter((shape) => !hidden.has(shape.id))
      .map((shape) => (editing && shape.id === editing.shapeId ? editing.previewShape : shape))

    drawShapes(ctx, draft.current ? [...shapes, draft.current] : shapes, currentBase)

    if (currentTool === 'select' && currentSelectedId) {
      const selected =
        editing && editing.shapeId === currentSelectedId
          ? editing.previewShape
          : shapes.find((shape) => shape.id === currentSelectedId) ?? null
      if (selected) {
        drawSelectionOverlay(ctx, selected, Math.min(scaleX, scaleY))
      }
    }

    const laser = laserManager.current
    if (laser && laser.hasActive()) {
      drawLaserTrails(ctx, laser.getStrokes(), performance.now(), laser.lifetimeMs)
    }

    ctx.restore()
  }, [])

  const stopLaserLoop = useCallback(() => {
    if (laserRafId.current !== null) {
      window.cancelAnimationFrame(laserRafId.current)
      laserRafId.current = null
    }
  }, [])

  const ensureLaserLoop = useCallback(() => {
    if (laserRafId.current !== null) return
    const tick = () => {
      const laser = laserManager.current
      if (!laser) {
        laserRafId.current = null
        return
      }
      const alive = laser.prune(performance.now())
      paintCanvas()
      if (alive) {
        laserRafId.current = window.requestAnimationFrame(tick)
      } else {
        // Zero idle CPU: only keep RAF running while living laser points exist
        laserRafId.current = null
      }
    }
    laserRafId.current = window.requestAnimationFrame(tick)
  }, [paintCanvas])

  const resetLaserState = useCallback(() => {
    laserPointerDown.current = false
    activeLaserStrokeId.current = null
    stopLaserLoop()
    laserManager.current?.clear()
    paintCanvas()
  }, [stopLaserLoop, paintCanvas])

  useEffect(() => {
    return () => {
      laserPointerDown.current = false
      activeLaserStrokeId.current = null
      stopLaserLoop()
      laserManager.current?.clear()
    }
  }, [stopLaserLoop])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setStageTick((value) => value + 1))
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  // Clear selection if shape was deleted via undo/clear/eraser
  useEffect(() => {
    if (activeSelectedId && !engine.getById(activeSelectedId)) {
      selectShape(null)
    }
  }, [revision, activeSelectedId, engine, selectShape])

  // Keep focus independent of the blob lifetime. A color change cannot
  // resume a suspended cursor, even if the PNG callback runs after blur.
  const [pointerActive, setPointerActive] = useState(() => !document.hidden && document.hasFocus())
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const suspend = () => setPointerActive(false)
    const resume = () => setPointerActive(!document.hidden)
    const visibility = () => {
      if (document.hidden) suspend()
      else if (document.hasFocus()) resume()
    }
    window.addEventListener('blur', suspend)
    window.addEventListener('focus', resume)
    canvas?.addEventListener('pointerenter', resume)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('blur', suspend)
      window.removeEventListener('focus', resume)
      canvas?.removeEventListener('pointerenter', resume)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])

  // Use the native pointer so hovering needs no paint loop and leaving the
  // canvas removes the dot automatically. Blob images work under our CSP.
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || tool !== 'laser' || !laserEnabled || !pointerActive) return
    const dot = document.createElement('canvas')
    dot.width = dot.height = 32
    const ctx = dot.getContext('2d')!
    ctx.fillStyle = ctx.shadowColor = color
    ctx.shadowBlur = 8
    ctx.beginPath()
    ctx.arc(16, 16, 5, 0, Math.PI * 2)
    ctx.fill()
    ctx.fill()
    ctx.shadowBlur = 0
    ctx.fillStyle = 'white'
    ctx.beginPath()
    ctx.arc(16, 16, 1.4, 0, Math.PI * 2)
    ctx.fill()

    let disposed = false
    let url = ''
    dot.toBlob((blob) => {
      if (!blob || disposed) return
      url = URL.createObjectURL(blob)
      canvas.style.cursor = `url("${url}") 16 16, default`
    })
    return () => {
      disposed = true
      canvas.style.removeProperty('cursor')
      if (url) URL.revokeObjectURL(url)
      resetLaserState()
    }
  }, [tool, laserEnabled, pointerActive, color, resetLaserState])

  // Clear stale hover cursor or active laser state when switching tools
  useEffect(() => {
    if (tool !== 'select') {
      editSession.current = null
      setCursor(undefined)
    }
    if (tool !== 'laser') {
      resetLaserState()
    }
  }, [tool, resetLaserState])

  useLayoutEffect(() => {
    paintCanvas()
  }, [revision, stageTick, region, base, engine, tool, activeSelectedId, paintCanvas])

  useEffect(() => {
    if (textBox) {
      textOpen.current = true
      const editor = textRef.current
      editor?.focus({ preventScroll: true })
      const frame = requestAnimationFrame(() => {
        if (editor?.isConnected && textRef.current === editor && textOpen.current &&
            document.activeElement !== editor && document.activeElement === document.body) {
          editor.focus({ preventScroll: true })
        }
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [textBox])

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

  function style() {
    return { color, width: strokeWidth }
  }

  const buildGeometry = useCallback(
    (start: Point, rawEnd: Point, constrain: boolean): Shape | null => {
      const end = constrainPoint(tool, start, rawEnd, constrain, engine.bounds)
      if (tool === 'line' || tool === 'arrow') {
        return { id: 'preview', type: tool, x1: start.x, y1: start.y, x2: end.x, y2: end.y, style: { color, width: strokeWidth } }
      }
      const box = normalizeRect(start.x, start.y, end.x, end.y)
      if (tool === 'mosaic') {
        return {
          id: 'preview',
          type: 'mosaic',
          x: box.x,
          y: box.y,
          w: box.width,
          h: box.height,
          block: Math.max(6, strokeWidth * 4),
        }
      }
      if (tool === 'blur') {
        return {
          id: 'preview',
          type: 'blur',
          x: box.x,
          y: box.y,
          w: box.width,
          h: box.height,
          radius: Math.max(8, strokeWidth * 3),
        }
      }
      if (tool === 'spotlight') {
        return {
          id: 'preview',
          type: 'spotlight',
          x: box.x,
          y: box.y,
          w: box.width,
          h: box.height,
          opacity: 0.58,
          cornerRadius: 8,
        }
      }
      if (tool === 'rect' || tool === 'ellipse') {
        return { id: 'preview', type: tool, x: box.x, y: box.y, w: box.width, h: box.height, style: { color, width: strokeWidth } }
      }
      return null
    },
    [tool, color, strokeWidth, engine],
  )

  // Live Shift key toggling during an active draw or resize drag
  useEffect(() => {
    const updateShift = (pressed: boolean) => {
      if (shiftHeld.current === pressed) return
      shiftHeld.current = pressed
      if (origin.current && lastPoint.current && draft.current) {
        if (tool !== 'pen' && tool !== 'highlighter' && tool !== 'eraser' && tool !== 'laser' && tool !== 'select') {
          draft.current = buildGeometry(origin.current, lastPoint.current, pressed)
          paintCanvas()
        }
      } else if (editSession.current && editSession.current.mode === 'resize' && lastPoint.current) {
        const session = editSession.current
        if (session.handle) {
          session.previewShape = resizeShape(
            session.originShape,
            session.handle,
            lastPoint.current.x - session.start.x,
            lastPoint.current.y - session.start.y,
            engine.bounds,
            pressed,
          )
          paintCanvas()
        }
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Shift') updateShift(true)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Shift') updateShift(false)
    }
    const onBlur = () => updateShift(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [tool, engine, buildGeometry, paintCanvas, resetLaserState])

  function hitSelectionHandle(shape: Shape, point: Point): { id: ShapeHandle; cursor: string } | null {
    const threshold = 9 / Math.max(cssScale(), 0.05)
    for (const handle of getSelectionHandles(shape)) {
      if (Math.hypot(point.x - handle.x, point.y - handle.y) <= threshold) {
        return { id: handle.id, cursor: handle.cursor }
      }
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
    const pad = 6 / Math.max(cssScale(), 0.05)
    const hit = hitTest(engine.items.filter((shape) => !hidden.has(shape.id)), point.x, point.y, pad)
    if (!hit) return
    erased.current = [...erased.current, hit.id]
    paintCanvas()
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) return
    event.stopPropagation()
    if (textBox) {
      finishText(textRef.current?.value ?? '')
      return
    }
    shiftHeld.current = event.shiftKey
    const point = toFrame(event.clientX, event.clientY)
    lastPoint.current = point

    if (tool === 'select') {
      const currentSelected = activeSelectedId ? engine.getById(activeSelectedId) : null
      if (currentSelected) {
        const handleHit = hitSelectionHandle(currentSelected, point)
        if (handleHit) {
          editSession.current = {
            mode: 'resize',
            shapeId: currentSelected.id,
            handle: handleHit.id,
            start: point,
            originShape: currentSelected,
            previewShape: currentSelected,
            moved: false,
          }
          setCursor(handleHit.cursor)
          event.currentTarget.setPointerCapture(event.pointerId)
          paintCanvas()
          return
        }
      }
      const pad = 7 / Math.max(cssScale(), 0.05)
      const hit = hitTest(engine.items, point.x, point.y, pad)
      if (hit) {
        selectShape(hit)
        editSession.current = {
          mode: 'move',
          shapeId: hit.id,
          handle: null,
          start: point,
          originShape: hit,
          previewShape: hit,
          moved: false,
        }
        setCursor('move')
        event.currentTarget.setPointerCapture(event.pointerId)
        paintCanvas()
      } else {
        selectShape(null)
        setCursor('default')
        paintCanvas()
      }
      return
    }

    if (tool === 'laser') {
      if (!laserEnabled) return
      laserPointerDown.current = true
      const strokeId = laserManager.current!.startStroke(point, color, strokeWidth, event.timeStamp)
      activeLaserStrokeId.current = strokeId
      event.currentTarget.setPointerCapture(event.pointerId)
      ensureLaserLoop()
      return
    }

    if (tool === 'step') {
      engine.add({ id: createId(), type: 'step', x: point.x, y: point.y, n: 0, style: style() })
      return
    }
    if (tool === 'text') {
      event.preventDefault()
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
      paintCanvas()
    } else {
      draft.current = buildGeometry(point, point, event.shiftKey)
      paintCanvas()
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    shiftHeld.current = event.shiftKey
    const point = toFrame(event.clientX, event.clientY)
    lastPoint.current = point

    if (tool === 'select') {
      const session = editSession.current
      if (session && event.currentTarget.hasPointerCapture(event.pointerId)) {
        const dx = point.x - session.start.x
        const dy = point.y - session.start.y
        if (!session.moved && Math.hypot(dx, dy) < 1) return
        session.moved = true
        if (session.mode === 'move') {
          session.previewShape = translateShape(session.originShape, dx, dy, engine.bounds)
        } else if (session.handle) {
          session.previewShape = resizeShape(
            session.originShape,
            session.handle,
            dx,
            dy,
            engine.bounds,
            event.shiftKey,
          )
        }
        paintCanvas()
        return
      }
      // Update hover cursor over handles or shapes
      const currentSelected = activeSelectedId ? engine.getById(activeSelectedId) : null
      if (currentSelected) {
        const handleHit = hitSelectionHandle(currentSelected, point)
        if (handleHit) {
          setCursor(handleHit.cursor)
          return
        }
      }
      const pad = 7 / Math.max(cssScale(), 0.05)
      const hit = hitTest(engine.items, point.x, point.y, pad)
      setCursor(hit ? 'move' : 'default')
      return
    }

    if (tool === 'laser') {
      if (laserPointerDown.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
        if (point.x < region.x || point.y < region.y ||
            point.x >= region.x + region.width || point.y >= region.y + region.height) {
          event.currentTarget.releasePointerCapture(event.pointerId)
          laserPointerDown.current = false
          activeLaserStrokeId.current = null
          return
        }
        const samples = event.nativeEvent.getCoalescedEvents?.()
        for (const sample of samples?.length ? samples : [event.nativeEvent]) {
          const result = laserManager.current!.continueStroke(
            activeLaserStrokeId.current, toFrame(sample.clientX, sample.clientY),
            color, strokeWidth, sample.timeStamp,
          )
          activeLaserStrokeId.current = result.strokeId
          if (result.changed) ensureLaserLoop()
        }
      }
      return
    }

    if (!origin.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    if (tool === 'eraser') {
      erase(point)
      return
    }
    if ((tool === 'pen' || tool === 'highlighter') && draft.current && (draft.current.type === 'pen' || draft.current.type === 'highlighter')) {
      draft.current = { ...draft.current, points: [...draft.current.points, point] }
      paintCanvas()
      return
    }
    draft.current = buildGeometry(origin.current, point, event.shiftKey)
    paintCanvas()
  }

  function onPointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    // Always clear laser pointer hold state even if tool was switched mid-drag
    if (laserPointerDown.current || activeLaserStrokeId.current !== null) {
      if (event.type === 'pointerup' && activeLaserStrokeId.current) {
        laserManager.current?.appendPoint(activeLaserStrokeId.current, toFrame(event.clientX, event.clientY), event.timeStamp)
      }
      laserPointerDown.current = false
      activeLaserStrokeId.current = null
      if (laserManager.current?.hasActive()) ensureLaserLoop()
    }

    if (tool === 'select') {
      const session = editSession.current
      editSession.current = null
      if (session && session.moved) {
        engine.update(session.shapeId, () => session.previewShape)
        const updated = engine.getById(session.shapeId)
        if (updated) selectShape(updated)
      }
      paintCanvas()
      return
    }

    if (tool === 'laser') {
      return
    }

    if (!origin.current) return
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
    paintCanvas()
  }

  const fontSize = Math.max(16, strokeWidth * 6) * cssScale()

  return (
    <div className="vector-stage" ref={stageRef} data-tool={tool} style={cursor ? { cursor } : undefined}>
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
            // Enter may unmount this editor before the window's capture shortcuts run.
            event.stopPropagation()
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Escape') {
              event.preventDefault()
              textOpen.current = false
              setTextBox(null)
            } else if (event.key === 'Enter' && !event.shiftKey) {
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
