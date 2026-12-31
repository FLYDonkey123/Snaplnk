import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { clampToVisibleRect, pickVisibleRect, type Point } from '../engine/annotationEngine'
import type { Rect } from '../types/ipc'

export { clampToVisibleRect, pickVisibleRect }

export type ToolbarOrientation = 'horizontal' | 'vertical'

interface DockState {
  x: number
  y: number
  orientation: ToolbarOrientation
}

export type ToolbarAnchor = Rect
export type ToolbarRect = Rect

const EDGE = 28

function storageName(key: string): string {
  return `snapink.toolbar.${key}`
}

function readDock(key: string): DockState | null {
  try {
    const raw = localStorage.getItem(storageName(key))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<DockState>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null
    if (parsed.orientation !== 'horizontal' && parsed.orientation !== 'vertical') return null
    return { x: parsed.x, y: parsed.y, orientation: parsed.orientation }
  } catch {
    return null
  }
}

function isValidRect(rect: ToolbarRect | null | undefined): rect is ToolbarRect {
  return Boolean(rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.width > 0 && rect.height > 0)
}

function viewportRect(): ToolbarRect {
  return { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
}

function sameRect(a: ToolbarRect | null, b: ToolbarRect | null): boolean {
  if (!a || !b) return a === b
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function FloatingToolbar({
  storageKey,
  anchor,
  bounds,
  visibleRects,
  windowDrag = false,
  onOrientationChange,
  children,
}: {
  storageKey: string
  anchor?: ToolbarAnchor | null
  bounds?: ToolbarRect | null
  visibleRects?: readonly ToolbarRect[]
  windowDrag?: boolean
  onOrientationChange?: (orientation: ToolbarOrientation) => void
  children: ReactNode
}) {
  const saved = useRef(readDock(storageKey))
  const placed = useRef(saved.current !== null)
  const rootRef = useRef<HTMLDivElement>(null)
  const posRef = useRef({ x: saved.current?.x ?? 8, y: saved.current?.y ?? 8 })
  const drag = useRef<{ dx: number; dy: number; pointer: number } | null>(null)
  const dockSide = useRef<'left' | 'right' | 'top' | 'bottom' | null>(null)
  const dragLimitRef = useRef<ToolbarRect | null>(null)
  const lastBoundsRef = useRef<ToolbarRect | null>(isValidRect(bounds) ? bounds : null)
  const [orientation, setOrientation] = useState<ToolbarOrientation>(saved.current?.orientation ?? 'horizontal')
  const [pos, setPos] = useState(posRef.current)
  const [ready, setReady] = useState(placed.current)
  const [tick, setTick] = useState(0)

  function remember(next: DockState) {
    localStorage.setItem(storageName(storageKey), JSON.stringify(next))
  }

  function resolveLimit(pointer?: Point): ToolbarRect {
    const fallback = isValidRect(bounds) ? bounds : viewportRect()
    if (pointer && visibleRects && visibleRects.length > 0) {
      return pickVisibleRect(visibleRects, pointer, fallback)
    }
    if (dragLimitRef.current && isValidRect(dragLimitRef.current)) {
      return dragLimitRef.current
    }
    if (isValidRect(bounds)) return bounds
    return pickVisibleRect(visibleRects, anchor, fallback)
  }

  useLayoutEffect(() => {
    onOrientationChange?.(orientation)
    if (windowDrag) {
      remember({ x: posRef.current.x, y: posRef.current.y, orientation })
      setReady(true)
      return
    }
    const nextBounds = isValidRect(bounds) ? bounds : null
    if (!sameRect(lastBoundsRef.current, nextBounds)) {
      lastBoundsRef.current = nextBounds
      dragLimitRef.current = null
    }

    const el = rootRef.current
    if (!el) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    const limit = resolveLimit()
    const maxY = Math.max(limit.y, limit.y + limit.height - height)
    let x = posRef.current.x
    let y = posRef.current.y
    if (!placed.current && anchor) {
      x = anchor.x + anchor.width / 2 - width / 2
      y = anchor.y + anchor.height + 12
      if (y > maxY) y = anchor.y - height - 12
    }
    if (dockSide.current === 'left') x = limit.x + 8
    if (dockSide.current === 'right') x = Math.max(limit.x, limit.x + limit.width - width - 8)
    if (dockSide.current === 'top') y = limit.y + 8
    if (dockSide.current === 'bottom') y = Math.max(limit.y, limit.y + limit.height - height - 8)
    dockSide.current = null
    const clamped = clampToVisibleRect(x, y, width, height, limit)
    if (clamped.x !== posRef.current.x || clamped.y !== posRef.current.y) {
      posRef.current = clamped
      setPos(clamped)
    }
    if (placed.current) remember({ x: clamped.x, y: clamped.y, orientation })
    setReady(true)
  }, [anchor, bounds, visibleRects, orientation, tick, storageKey, windowDrag, onOrientationChange])

  useEffect(() => {
    const onResize = () => setTick((value) => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  function moveTo(x: number, y: number, pointer: Point) {
    const el = rootRef.current
    const width = el?.offsetWidth ?? 0
    const height = el?.offsetHeight ?? 0
    const limit = resolveLimit(pointer)
    dragLimitRef.current = limit
    const next = clampToVisibleRect(x, y, width, height, limit)
    posRef.current = next
    setPos(next)
  }

  function onHandleDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    if (windowDrag) {
      void getCurrentWindow().startDragging().catch(() => {})
      return
    }
    drag.current = { dx: event.clientX - posRef.current.x, dy: event.clientY - posRef.current.y, pointer: event.pointerId }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function onHandleMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const active = drag.current
    if (!active || active.pointer !== event.pointerId) return
    moveTo(event.clientX - active.dx, event.clientY - active.dy, { x: event.clientX, y: event.clientY })
  }

  function onHandleUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!drag.current || drag.current.pointer !== event.pointerId) return
    drag.current = null
    placed.current = true
    const limit = resolveLimit({ x: event.clientX, y: event.clientY })
    dragLimitRef.current = limit
    if (event.clientX <= limit.x + EDGE) {
      setOrientation('vertical')
      dockSide.current = 'left'
    } else if (event.clientX >= limit.x + limit.width - EDGE) {
      setOrientation('vertical')
      dockSide.current = 'right'
    } else if (event.clientY <= limit.y + EDGE) {
      setOrientation('horizontal')
      dockSide.current = 'top'
    } else if (event.clientY >= limit.y + limit.height - EDGE) {
      setOrientation('horizontal')
      dockSide.current = 'bottom'
    }
    setTick((value) => value + 1)
  }

  function toggleOrientation() {
    placed.current = true
    setOrientation((value) => (value === 'horizontal' ? 'vertical' : 'horizontal'))
    setTick((value) => value + 1)
  }

  const fallbackLimit = isValidRect(bounds) ? bounds : viewportRect()
  const renderLimit = visibleRects && visibleRects.length > 0
    ? pickVisibleRect(visibleRects, pos, fallbackLimit)
    : fallbackLimit
  const limitStyle = windowDrag
    ? undefined
    : orientation === 'horizontal'
      ? { maxWidth: Math.max(42, renderLimit.width - 16) }
      : { maxHeight: Math.max(42, renderLimit.height - 16) }

  return (
    <div
      ref={rootRef}
      className={`float-bar glass ${orientation}${windowDrag ? ' window-docked' : ''}`}
      style={
        windowDrag
          ? { visibility: ready ? 'visible' : 'hidden' }
          : { left: pos.x, top: pos.y, visibility: ready ? 'visible' : 'hidden', ...limitStyle }
      }
      data-orientation={orientation}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="drag-handle"
        aria-label="拖拽工具栏"
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleUp}
      >
        ⋮⋮
      </button>
      <button
        type="button"
        className="orient-btn"
        aria-label={orientation === 'horizontal' ? '切换为纵向' : '切换为横向'}
        title={orientation === 'horizontal' ? '纵向排列' : '横向排列'}
        onClick={toggleOrientation}
      >
        {orientation === 'horizontal' ? '⇅' : '⇄'}
      </button>
      <div className="float-bar-body">{children}</div>
    </div>
  )
}
