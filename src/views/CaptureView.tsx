import { CaptureSession, requireCanvas, type CaptureTicket, type SelectionDrag } from '../engine/captureSession'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FloatingToolbar, pickVisibleRect, type ToolbarRect } from '../components/FloatingToolbar'
import { HistoryDrawer } from '../components/HistoryDrawer'
import { ToolIcon } from '../components/icons'
import { Magnifier, type LoupeSample, type MagnifierHandle } from '../components/Magnifier'
import { VectorCanvas } from '../components/VectorCanvas'
import {
  AnnotationEngine,
  BEAUTIFY_PRESET_LIST,
  clampRectInside,
  DEFAULT_BEAUTIFY_OPTIONS,
  exportCompositedPng,
  normalizeRect,
  resizeRect,
  resolveBeautifyExportRegion,
  rgbToHex,
  stepStrokeWidth,
  type AnnotationTool,
  type BeautifyOptions,
  type Point,
  type ResizeHandle,
  type Shape,
} from '../engine/annotationEngine'
import { frameUrl, readRgba } from '../frame'
import {
  cancelScrollCapture,
  detectControlAt,
  finishScrollCapture,
  loadHistoryFrame,
  startScrollCapture,
  stepScrollCapture,
} from '../ipc/capture'
import { call, errorText, isTauri, onEvent, type CaptureReadyPayload, type ClientEvents, type DisplayMonitor } from '../ipc/client'
import { openOcrResult } from '../ipc/ocr'
import { pngBlob, savePinImage } from '../pins/store'
import type { CaptureMode, Frame, HistoryItem, LoadedFrameResult, Rect, Target } from '../types/ipc'

const TOOLS: { id: AnnotationTool; label: string; keyHint?: string }[] = [
  { id: 'select', label: '选择编辑', keyHint: '1' },
  { id: 'rect', label: '矩形', keyHint: '2' },
  { id: 'ellipse', label: '圆形', keyHint: '3' },
  { id: 'line', label: '直线', keyHint: '4' },
  { id: 'arrow', label: '箭头', keyHint: '5' },
  { id: 'pen', label: '画笔', keyHint: '6' },
  { id: 'highlighter', label: '荧光笔', keyHint: '7' },
  { id: 'text', label: '文字', keyHint: '8' },
  { id: 'mosaic', label: '马赛克', keyHint: '9' },
  { id: 'blur', label: '高斯模糊' },
  { id: 'spotlight', label: '聚光灯' },
  { id: 'step', label: '序号' },
  { id: 'eraser', label: '橡皮擦' },
  { id: 'laser', label: '激光笔' },
]

const COLORS = ['#e81123', '#ff8c00', '#fce100', '#107c10', '#00b7c3', '#0078d4', '#744da9', '#1b1b1b', '#ffffff']
const WIDTHS = [2, 4, 8]
const UIA_THROTTLE_MS = 60
const SCROLL_STEP_DELAY_MS = 260

const HANDLES: { id: ResizeHandle; x: string; y: string; cursor: string }[] = [
  { id: 'nw', x: '0%', y: '0%', cursor: 'nwse-resize' },
  { id: 'n', x: '50%', y: '0%', cursor: 'ns-resize' },
  { id: 'ne', x: '100%', y: '0%', cursor: 'nesw-resize' },
  { id: 'e', x: '100%', y: '50%', cursor: 'ew-resize' },
  { id: 'se', x: '100%', y: '100%', cursor: 'nwse-resize' },
  { id: 's', x: '50%', y: '100%', cursor: 'ns-resize' },
  { id: 'sw', x: '0%', y: '100%', cursor: 'nesw-resize' },
  { id: 'w', x: '0%', y: '50%', cursor: 'ew-resize' },
]

interface HoverSnap {
  rect: Rect
  title: string
  isElement: boolean
}

interface ScrollCaptureState {
  sessionId: string
  rect: Rect
  framesCount: number
  totalHeight: number
  running: boolean
  stepping: boolean
  finishing: boolean
}

type ScrollOpPhase = 'idle' | 'starting' | 'stepping' | 'finishing' | 'cancelling'

type StageMode = 'desktop' | 'contained'

async function loadImageFromFrame(frame: Frame): Promise<HTMLCanvasElement | HTMLImageElement> {
  if (frame.format === 'rgba') {
    const data = await readRgba(frame)
    const raster = document.createElement('canvas')
    raster.width = data.width
    raster.height = data.height
    requireCanvas(raster, data.width, data.height).putImageData(data, 0, 0)
    return raster
  }
  const response = await fetch(frameUrl(frame))
  if (!response.ok) throw new Error(`帧加载失败 (${response.status})`)
  const blob = await response.blob()
  const objectUrl = URL.createObjectURL(blob)
  try {
    const loaded = new Image()
    loaded.src = objectUrl
    await loaded.decode()
    return loaded
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

function makeSyntheticLoadedCanvas(width: number, height: number, title: string): HTMLCanvasElement {
  const w = Math.max(120, Math.round(width))
  const h = Math.max(120, Math.round(height))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return canvas
  const grad = ctx.createLinearGradient(0, 0, 0, h)
  grad.addColorStop(0, '#eef6ff')
  grad.addColorStop(0.5, '#f8fafc')
  grad.addColorStop(1, '#ede9fe')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = '#0f172a'
  ctx.font = '600 20px "Segoe UI Variable", "Microsoft YaHei UI", sans-serif'
  ctx.fillText(title, 24, 42)
  ctx.fillStyle = '#475569'
  ctx.font = '13px "Segoe UI Variable", "Microsoft YaHei UI", sans-serif'
  ctx.fillText(`${w} × ${h} · 浏览器预览帧`, 24, 68)
  for (let y = 104; y < h - 32; y += 64) {
    ctx.fillStyle = 'rgba(255,255,255,0.85)'
    ctx.fillRect(24, y, Math.max(60, w - 48), 44)
    ctx.fillStyle = '#64748b'
    ctx.fillText(`内容区块 #${Math.floor((y - 104) / 64) + 1}`, 38, y + 27)
  }
  return canvas
}

function downloadPng(bytes: Uint8Array, filename: string): void {
  const url = URL.createObjectURL(pngBlob(bytes))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function localBounds(frame: Frame): Rect {
  return { x: 0, y: 0, width: frame.bounds.width, height: frame.bounds.height }
}

function ipcRegion(rect: Rect, frame: Frame): Rect {
  const fitted = clampRectInside(rect, localBounds(frame))
  const x = Math.max(0, Math.floor(fitted.x))
  const y = Math.max(0, Math.floor(fitted.y))
  const right = Math.min(frame.bounds.width, Math.max(x + 1, Math.ceil(fitted.x + fitted.width)))
  const bottom = Math.min(frame.bounds.height, Math.max(y + 1, Math.ceil(fitted.y + fitted.height)))
  return { x, y, width: right - x, height: bottom - y }
}

function contains(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height
}

function targetRegion(target: Target, frame: Frame): Rect {
  return clampRectInside({
    x: target.bounds.x - frame.bounds.x,
    y: target.bounds.y - frame.bounds.y,
    width: target.bounds.width,
    height: target.bounds.height,
  }, localBounds(frame))
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (!a || !b) return a === b
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function readPatch(canvas: HTMLCanvasElement, x: number, y: number): LoupeSample | null {
  const px = Math.floor(x)
  const py = Math.floor(y)
  if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return null
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  const size = 11
  const half = 5
  const patch = ctx.createImageData(size, size)
  const sx = Math.max(0, px - half)
  const sy = Math.max(0, py - half)
  const sw = Math.min(canvas.width, px - half + size) - sx
  const sh = Math.min(canvas.height, py - half + size) - sy
  if (sw <= 0 || sh <= 0) return null
  const src = ctx.getImageData(sx, sy, sw, sh)
  const destX = sx - (px - half)
  const destY = sy - (py - half)
  for (let row = 0; row < sh; row += 1) {
    for (let column = 0; column < sw; column += 1) {
      const from = (row * sw + column) * 4
      const to = ((row + destY) * size + (column + destX)) * 4
      patch.data[to] = src.data[from] ?? 0
      patch.data[to + 1] = src.data[from + 1] ?? 0
      patch.data[to + 2] = src.data[from + 2] ?? 0
      patch.data[to + 3] = 255
    }
  }
  const center = (half * size + half) * 4
  const r = patch.data[center] ?? 0
  const g = patch.data[center + 1] ?? 0
  const b = patch.data[center + 2] ?? 0
  return { patch, hex: rgbToHex(r, g, b), label: `rgb(${r}, ${g}, ${b})`, x: px, y: py }
}

function makePreview(): { frame: Frame; canvas: HTMLCanvasElement; targets: Target[] } {
  const canvas = document.createElement('canvas')
  canvas.width = 1280
  canvas.height = 800
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建预览')
  const sky = ctx.createLinearGradient(0, 0, 1280, 800)
  sky.addColorStop(0, '#d7ecff')
  sky.addColorStop(1, '#f4f0ff')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, 1280, 800)
  const windows = [
    { x: 760, y: 160, width: 180, height: 48, title: '主操作按钮', isElement: true, color: '#0067c0' },
    { x: 680, y: 90, width: 460, height: 520, title: '浏览器', isElement: false, color: '#f7f9fc' },
    { x: 80, y: 70, width: 520, height: 340, title: '文档', isElement: false, color: '#ffffff' },
  ]
  for (const win of [...windows].reverse()) {
    ctx.fillStyle = win.color
    ctx.shadowColor = 'rgba(0,0,0,0.18)'
    ctx.shadowBlur = 18
    ctx.fillRect(win.x, win.y, win.width, win.height)
    ctx.shadowBlur = 0
    ctx.fillStyle = win.isElement ? '#ffffff' : '#1a1a1a'
    ctx.font = '16px "Segoe UI", "Microsoft YaHei UI", sans-serif'
    ctx.fillText(win.title, win.x + 16, win.y + 30)
  }
  for (let index = 0; index < 18; index += 1) {
    ctx.fillStyle = `hsl(${index * 20} 75% 48%)`
    ctx.fillRect(24 + index * 10, 748, 10, 18)
  }
  return {
    frame: { frameId: 'preview', bounds: { x: 0, y: 0, width: 1280, height: 800 }, format: 'png' },
    canvas,
    targets: windows.map(({ x, y, width, height, title, isElement }, index) => ({
      id: `preview-target-${index + 1}`,
      bounds: { x, y, width, height },
      title,
      zOrder: index,
      kind: isElement ? 'control' : 'window',
      isElement,
    })),
  }
}

export function CaptureView() {
  const engineRef = useRef<AnnotationEngine | null>(null)
  if (!engineRef.current) engineRef.current = new AnnotationEngine()
  const engine = engineRef.current
  const revision = useSyncExternalStore(engine.subscribe, engine.getRevision, engine.getRevision)

  const rootRef = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLCanvasElement>(null)
  const loupeRef = useRef<MagnifierHandle>(null)
  const frameRef = useRef<Frame | null>(null)
  const capture = useRef(new CaptureSession()).current
  const historyGen = useRef(0)
  const loadSeqRef = useRef(0)
  const selectionRef = useRef<Rect | null>(null)
  const hoverSnapRef = useRef<HoverSnap | null>(null)
  const targetsRef = useRef<Target[]>([])
  const sampleRef = useRef<LoupeSample | null>(null)
  const notifyRef = useRef<(message: string) => void>(() => {})
  const copyRef = useRef<() => Promise<void>>(async () => {})
  const pinRef = useRef<() => Promise<void>>(async () => {})
  const saveRef = useRef<() => Promise<void>>(async () => {})
  const closeRef = useRef<() => Promise<void>>(async () => {})
  const ocrRef = useRef<(initialTab: 'ocr' | 'translate', explicitRegion?: Rect) => Promise<void>>(async () => {})
  const cancelScrollRef = useRef<() => Promise<void>>(async () => {})
  const captureModeRef = useRef<CaptureMode>('capture')
  const stageModeRef = useRef<StageMode>('desktop')
  const historyOpenRef = useRef(false)
  const scrollStateRef = useRef<ScrollCaptureState | null>(null)
  const selectedShapeIdRef = useRef<string | null>(null)
  const busy = useRef(false)

  // UIA control snapping throttle state (60ms)
  const uiaLastTimeRef = useRef(0)
  const uiaTimerRef = useRef<number | null>(null)
  const uiaSeqRef = useRef(0)
  const uiaInFlightRef = useRef(false)
  const uiaPendingPointRef = useRef<Point | null>(null)

  // Scroll capture auto-step loop timer, mutex & generation guard
  const scrollTimerRef = useRef<number | null>(null)
  const scrollGenRef = useRef(0)
  const scrollOpRef = useRef<ScrollOpPhase>('idle')
  const finishRequestedRef = useRef(false)

  const [frame, setFrame] = useState<Frame | null>(null)
  const [stageMode, setStageMode] = useState<StageMode>('desktop')
  const [monitors, setMonitors] = useState<DisplayMonitor[]>([])
  const [captureMode, setCaptureMode] = useState<CaptureMode>('capture')
  const [selection, setSelection] = useState<Rect | null>(null)
  const [rubber, setRubber] = useState<Rect | null>(null)
  const [hoverSnap, setHoverSnap] = useState<HoverSnap | null>(null)
  const [status, setStatus] = useState<string | null>(isTauri() ? '等待截屏帧' : null)
  const [toast, setToast] = useState<string | null>(null)
  const [tool, setTool] = useState<AnnotationTool>('rect')
  const [color, setColor] = useState(COLORS[0] ?? '#e81123')
  const [strokeWidth, setStrokeWidth] = useState(4)
  const [selectedShapeId, setSelectedShapeId] = useState<string | null>(null)
  const [beautify, setBeautify] = useState<BeautifyOptions>(() => ({ ...DEFAULT_BEAUTIFY_OPTIONS }))
  const [historyOpen, setHistoryOpen] = useState(false)
  const [scrollState, setScrollState] = useState<ScrollCaptureState | null>(null)
  const [baseReady, setBaseReady] = useState(false)
  const [viewportTick, setViewportTick] = useState(0)

  stageModeRef.current = stageMode
  historyOpenRef.current = historyOpen
  scrollStateRef.current = scrollState
  selectedShapeIdRef.current = selectedShapeId

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2200)
  }, [])
  notifyRef.current = notify

  function commitSelection(rect: Rect | null, resetInk: boolean) {
    selectionRef.current = rect
    engine.bounds = rect
    setSelection(rect)
    if (resetInk) {
      engine.reset()
      setSelectedShapeId(null)
    }
  }

  function updateHoverSnap(next: HoverSnap | null) {
    const prev = hoverSnapRef.current
    if (
      prev &&
      next &&
      sameRect(prev.rect, next.rect) &&
      prev.isElement === next.isElement &&
      prev.title === next.title
    ) {
      return
    }
    hoverSnapRef.current = next
    setHoverSnap(next)
  }

  function findDwmTarget(point: Point, current: Frame): HoverSnap | null {
    for (const item of targetsRef.current) {
      const region = targetRegion(item, current)
      if (region.width > 1 && region.height > 1 && contains(region, point)) {
        return { rect: region, title: item.title, isElement: item.kind === 'control' || item.isElement }
      }
    }
    return null
  }

  function clearUiaPending() {
    uiaSeqRef.current += 1
    uiaPendingPointRef.current = null
    if (uiaTimerRef.current !== null) {
      window.clearTimeout(uiaTimerRef.current)
      uiaTimerRef.current = null
    }
  }

  function clearScrollTimer() {
    if (scrollTimerRef.current !== null) {
      window.clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = null
    }
  }

  function clearStage(nextStatus: string | null, invalidateLoad = true) {
    if (invalidateLoad) loadSeqRef.current += 1
    scrollGenRef.current += 1
    scrollOpRef.current = 'idle'
    finishRequestedRef.current = false
    clearUiaPending()
    clearScrollTimer()
    const view = baseRef.current
    if (view) {
      const ctx = view.getContext('2d')
      ctx?.clearRect(0, 0, view.width, view.height)
      view.width = 0
      view.height = 0
    }
    busy.current = false
    capture.cancelDrag()
    sampleRef.current = null
    targetsRef.current = []
    frameRef.current = null
    historyGen.current += 1
    setToast(null)
    scrollStateRef.current = null
    commitSelection(null, true)
    setRubber(null)
    updateHoverSnap(null)
    setFrame(null)
    setMonitors([])
    setScrollState(null)
    setHistoryOpen(false)
    setStageMode('desktop')
    loupeRef.current?.hide()
    setBaseReady(false)
    setStatus(nextStatus)
  }

  const loadStandaloneFrame = useCallback(
    async (owner: CaptureTicket, valid: () => boolean, loaded: LoadedFrameResult, label: string, previewTitle: string) => {
      if (!capture.owns(owner) || !valid()) return
      clearUiaPending()
      clearScrollTimer()
      const nextFrame: Frame = {
        frameId: loaded.frameId,
        bounds: { x: 0, y: 0, width: Math.max(1, loaded.width), height: Math.max(1, loaded.height) },
        format: 'png',
      }
      setStatus('正在载入画面')
      const view = baseRef.current
      if (!view) return
      try {
        const isSyntheticPreview = !isTauri() || loaded.frameId.startsWith('preview-')
        const image = isSyntheticPreview
          ? makeSyntheticLoadedCanvas(nextFrame.bounds.width, nextFrame.bounds.height, previewTitle)
          : await loadImageFromFrame(nextFrame)
        if (!capture.owns(owner) || !valid()) return
        const width =
          image instanceof HTMLCanvasElement
            ? image.width
            : image instanceof HTMLImageElement
              ? image.naturalWidth
              : nextFrame.bounds.width
        const height =
          image instanceof HTMLCanvasElement
            ? image.height
            : image instanceof HTMLImageElement
              ? image.naturalHeight
              : nextFrame.bounds.height
        const finalW = width
        const finalH = height
        const ctx = requireCanvas(view, width, height)
        const next = await capture.replace(owner, nextFrame.frameId, async () => {
          if (isTauri()) await call('capture_commit', { source: owner, frameId: nextFrame.frameId })
        }, target => void closeTicket(target))
        if (!capture.owns(next)) return
        try {
          view.width = width
          view.height = height
          ctx.drawImage(image, 0, 0)
          requireCanvas(view, width, height)
        } catch (error) {
          void closeTicket(next)
          throw error
        }
        busy.current = false
        scrollOpRef.current = 'idle'
        scrollStateRef.current = null
        const resolvedFrame: Frame = {
          frameId: nextFrame.frameId,
          bounds: { x: 0, y: 0, width: finalW, height: finalH },
          format: 'png',
        }
        frameRef.current = resolvedFrame
        targetsRef.current = []
        setFrame(resolvedFrame)
        setStageMode('contained')
        setScrollState(null)
        setHistoryOpen(false)
        updateHoverSnap(null)
        setRubber(null)
        commitSelection({ x: 0, y: 0, width: finalW, height: finalH }, true)
        setBaseReady(true)
        setStatus(null)
        notify(label)
      } catch (err) {
        if (capture.owns(owner) && valid()) {
          setStatus(null)
          notify(errorText(err))
        }
      }
    },
    [engine, notify],
  )

  useEffect(() => {
    let alive = true
    const unlisteners: Array<() => void> = []

    async function subscribe<K extends keyof ClientEvents>(
      name: K,
      handler: (payload: ClientEvents[K]) => void,
    ): Promise<boolean> {
      const off = await onEvent(name, handler)
      if (!alive) {
        off()
        return false
      }
      unlisteners.push(off)
      return true
    }

    async function paintSource(source: CanvasImageSource | null, next: CaptureReadyPayload) {
      const owner = { frameId: next.frameId, sequence: next.sequence ?? 1, requestId: next.requestId ?? 'preview' }
      if (!capture.begin(owner)) return
      const seq = ++loadSeqRef.current
      clearStage('正在载入画面', false)
      if (next.monitors) setMonitors(next.monitors)
      const mode = next.mode ?? 'capture'
      captureModeRef.current = mode
      setCaptureMode(mode)
      setStageMode('desktop')

      const view = baseRef.current
      try {
        if (!view) throw new Error('截屏画布未挂载')
        const image = source ?? await loadImageFromFrame(next)
        if (!alive || seq !== loadSeqRef.current) return
        const width = image instanceof HTMLCanvasElement ? image.width : image instanceof HTMLImageElement ? image.naturalWidth : next.bounds.width
        const height = image instanceof HTMLCanvasElement ? image.height : image instanceof HTMLImageElement ? image.naturalHeight : next.bounds.height
        if (width !== next.bounds.width || height !== next.bounds.height) throw new Error('截屏尺寸不匹配')
        view.width = width
        view.height = height
        const ctx = requireCanvas(view, width, height)
        ctx.drawImage(image, 0, 0)
        requireCanvas(view, width, height)
        const nextFrame: Frame = { frameId: next.frameId, bounds: next.bounds, format: next.format }
        frameRef.current = nextFrame
        setFrame(nextFrame)
        commitSelection(null, true)
        setRubber(null)
        updateHoverSnap(null)
        setBaseReady(true)
        setStatus(null)
      } catch (error) {
        if (alive && seq === loadSeqRef.current) {
          setStatus(errorText(error))
          if (isTauri()) void closeTicket(owner)
        }
      }
    }

    async function boot() {
      if (!isTauri()) {
        // Let StrictMode dispose its trial effect before issuing the preview ticket.
        await Promise.resolve()
        if (!alive) return
        const preview = makePreview()
        if (!alive) return
        await paintSource(preview.canvas, preview.frame)
        if (alive) targetsRef.current = preview.targets
        return
      }
      // Ignore partial subscriptions. A snapshot taken after both listeners attach
      // fills the cold-start gap, while a newer ready/closed event wins any race.
      let subscribed = false
      const readyOk = await subscribe('capture:ready', (next) => {
        if (alive && subscribed) void paintSource(null, next)
      })
      if (!readyOk) return
      const closedOk = await subscribe('capture:closed', (payload) => {
        if (!alive || !subscribed) return
        if (!capture.closed(payload)) return
        clearStage('等待截屏帧')
      })
      if (!closedOk) return
      subscribed = true
      const seq = loadSeqRef.current
      try {
        const initial = await call('capture_get_session')
        if (!alive) return
        if (initial) await paintSource(null, initial)
        else if (seq === loadSeqRef.current) setStatus('等待截屏帧')
      } catch (error) {
        if (alive && seq === loadSeqRef.current) setStatus(errorText(error))
      }
    }

    void boot()
    return () => {
      alive = false
      if (capture.current) capture.closed(capture.current)
      loadSeqRef.current += 1
      scrollGenRef.current += 1
      finishRequestedRef.current = false
      clearUiaPending()
      clearScrollTimer()
      const activeScroll = scrollStateRef.current
      if (activeScroll) {
        void cancelScrollCapture(activeScroll.sessionId).catch(() => {})
      }
      for (const off of unlisteners.splice(0)) off()
    }
  }, [engine])

  useEffect(() => {
    const owner = capture.current
    if (!owner || owner.frameId !== frame?.frameId || !isTauri() || !baseReady || stageMode !== 'desktop') return
    const canvas = baseRef.current
    try {
      requireCanvas(canvas, canvas?.width ?? 0, canvas?.height ?? 0)
    } catch {
      void closeTicket(owner)
      return
    }
    let alive = true
    const acknowledge = () => {
      if (capture.owns(owner)) void call('capture_input_ack', owner).catch(() => {})
    }
    const acceptNative = capture.nativeHandoff(owner)
    void call('capture_present', owner)
      .then(({ targets, selection: initial, timings }) => {
        if (!alive || !capture.owns(owner)) return
        targetsRef.current = targets
        if (timings) window.addEventListener('keydown', acknowledge, { once: true, capture: true })
        if (initial && acceptNative()) {
          commitSelection(initial, true)
          const mode = captureModeRef.current
          if (mode !== 'capture') void ocrRef.current(mode, initial)
        }
      })
      .catch(() => {
        if (alive && capture.owns(owner)) void closeTicket(owner)
      })
    return () => {
      alive = false
      window.removeEventListener('keydown', acknowledge, true)
    }
  }, [frame, stageMode, baseReady])

  useEffect(() => {
    function runUiaProbe(point: Point) {
      const current = frameRef.current
      if (!current || selectionRef.current || capture.drag || scrollStateRef.current || historyOpenRef.current || stageModeRef.current !== 'desktop') {
        return
      }
      if (!isTauri() || current.frameId === 'preview') {
        updateHoverSnap(findDwmTarget(point, current))
        return
      }
      uiaLastTimeRef.current = performance.now()
      uiaInFlightRef.current = true
      const seq = ++uiaSeqRef.current
      const physX = Math.round(current.bounds.x + point.x)
      const physY = Math.round(current.bounds.y + point.y)
      const probeFrameId = current.frameId

      void detectControlAt(physX, physY)
        .then((control) => {
          uiaInFlightRef.current = false
          if (
            seq !== uiaSeqRef.current ||
            frameRef.current?.frameId !== probeFrameId ||
            selectionRef.current ||
            capture.drag ||
            scrollStateRef.current ||
            historyOpenRef.current
          ) {
            return
          }
          if (control) {
            const region = targetRegion(control, current)
            if (region.width > 1 && region.height > 1) {
              updateHoverSnap({
                rect: region,
                title: control.title,
                isElement: control.kind === 'control' || control.isElement,
              })
              return
            }
          }
          updateHoverSnap(findDwmTarget(point, current))
        })
        .catch(() => {
          uiaInFlightRef.current = false
          if (seq === uiaSeqRef.current && frameRef.current?.frameId === probeFrameId && !selectionRef.current) {
            updateHoverSnap(findDwmTarget(point, current))
          }
        })
        .finally(() => {
          const queued = uiaPendingPointRef.current
          if (queued && !selectionRef.current && !capture.drag) {
            uiaPendingPointRef.current = null
            scheduleUiaProbe(queued)
          }
        })
    }

    function scheduleUiaProbe(point: Point) {
      const current = frameRef.current
      if (!current) return
      if (!isTauri() || current.frameId === 'preview') {
        updateHoverSnap(findDwmTarget(point, current))
        return
      }
      const elapsed = performance.now() - uiaLastTimeRef.current
      if (!uiaInFlightRef.current && elapsed >= UIA_THROTTLE_MS) {
        if (uiaTimerRef.current !== null) {
          window.clearTimeout(uiaTimerRef.current)
          uiaTimerRef.current = null
        }
        runUiaProbe(point)
        return
      }
      uiaPendingPointRef.current = point
      if (uiaTimerRef.current === null) {
        const wait = Math.max(12, UIA_THROTTLE_MS - elapsed)
        uiaTimerRef.current = window.setTimeout(() => {
          uiaTimerRef.current = null
          const nextPt = uiaPendingPointRef.current
          uiaPendingPointRef.current = null
          if (nextPt && !uiaInFlightRef.current) runUiaProbe(nextPt)
        }, wait)
      }
    }

    const onMove = (event: PointerEvent) => {
      if (capture.drag && event.pointerId !== capture.drag.pointerId) return
      const root = rootRef.current
      const current = frameRef.current
      const view = baseRef.current
      if (!root || !current || !view) return
      const box = root.getBoundingClientRect()
      const point = {
        x: ((event.clientX - box.left) / Math.max(box.width, 1)) * current.bounds.width,
        y: ((event.clientY - box.top) / Math.max(box.height, 1)) * current.bounds.height,
      }
      const target = event.target instanceof Element ? event.target : null
      const overUi = Boolean(target?.closest('.float-bar, .vector-text, .history-drawer, .history-trigger-btn, .scroll-bar, .beautify-bar'))
      const hideLoupe =
        overUi ||
        Boolean(scrollStateRef.current) ||
        (event.buttons > 0 && Boolean(target?.closest('.vector-canvas')))
      if (hideLoupe) loupeRef.current?.hide()
      else {
        try {
          const sample = readPatch(view, point.x * (view.width / current.bounds.width), point.y * (view.height / current.bounds.height))
          sampleRef.current = sample
          if (sample) loupeRef.current?.show(sample, event.clientX, event.clientY)
          else loupeRef.current?.hide()
        } catch {
          sampleRef.current = null
          loupeRef.current?.hide()
        }
      }
      const session = capture.drag
      if (!session) {
        if (!selectionRef.current && !scrollStateRef.current && !historyOpenRef.current && !overUi && stageModeRef.current === 'desktop') {
          // Provide immediate DWM fallback if no hover yet, then refine via 60ms-throttled UIA probe
          if (!hoverSnapRef.current) {
            const dwm = findDwmTarget(point, current)
            if (dwm) updateHoverSnap(dwm)
          }
          scheduleUiaProbe(point)
        }
        return
      }
      const dx = point.x - session.start.x
      const dy = point.y - session.start.y
      if (!session.moved && Math.hypot(dx, dy) < 4) return
      session.moved = true
      const bounds = localBounds(current)
      if (session.mode === 'create') {
        if (selectionRef.current) commitSelection(null, true)
        const next = clampRectInside(normalizeRect(session.start.x, session.start.y, point.x, point.y), bounds)
        session.rubber = next
        setRubber(next)
        updateHoverSnap(null)
        return
      }
      if (!session.origin) return
      const next = resizeRect(session.origin, session.mode === 'move' ? 'move' : (session.handle ?? 'se'), point.x - session.start.x, point.y - session.start.y, bounds)
      selectionRef.current = next
      engine.bounds = next
      setSelection({ ...next })
    }
    const unwatch = capture.watchDragEnd(window, (drag, cancelled) => {
      setRubber(null)
      if (!cancelled) return
      clearUiaPending()
      updateHoverSnap(null)
      sampleRef.current = null
      loupeRef.current?.hide()
      if (drag?.origin && drag.mode !== 'create') commitSelection(drag.origin, false)
    }, (rect) => {
      commitSelection(rect, true)
      const mode = captureModeRef.current
      if (mode !== 'capture') void ocrRef.current(mode, rect)
    })
    window.addEventListener('pointermove', onMove)
    return () => {
      window.removeEventListener('pointermove', onMove)
      unwatch()
    }
  }, [engine])

  useEffect(() => {
    const onResize = () => setViewportTick((value) => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Keyboard shortcuts: Esc, C (color), Enter (copy), 1-9 (tools), Delete/Backspace (delete selected), Ctrl+Z/Y/C/S
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement
      if (event.key === 'Escape') {
        event.preventDefault()
        if (capture.committing) {
          void closeTicket(capture.current)
          return
        }
        if (historyOpenRef.current) {
          dismissHistory()
          return
        }
        if (scrollStateRef.current || scrollOpRef.current !== 'idle') {
          void cancelScrollRef.current()
          return
        }
        if (selectedShapeIdRef.current) {
          setSelectedShapeId(null)
          return
        }
        void closeRef.current()
        return
      }
      // Isolate all capture hotkeys (Enter/C/1-9/Delete/Ctrl+C/Ctrl+S) while HistoryDrawer is open
      if (typing || (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable) || historyOpenRef.current) return
      const meta = event.ctrlKey || event.metaKey

      // Delete selected vector shape
      if (!meta && !event.altKey && (event.key === 'Delete' || event.key === 'Backspace') && selectedShapeIdRef.current) {
        event.preventDefault()
        const id = selectedShapeIdRef.current
        if (engine.removeIds([id])) {
          setSelectedShapeId(null)
          notifyRef.current('已删除选中图元 · Ctrl+Z 可撤销')
        }
        return
      }

      // Number keys 1~9 switch annotation tools when selection is active
      if (!meta && !event.altKey && selectionRef.current && !scrollStateRef.current && !historyOpenRef.current) {
        if (event.key >= '1' && event.key <= '9') {
          const idx = Number(event.key) - 1
          const picked = TOOLS[idx]
          if (picked) {
            event.preventDefault()
            setTool(picked.id)
            if (picked.id !== 'select') setSelectedShapeId(null)
            return
          }
        }
      }

      if (!meta && event.key.toLowerCase() === 'c') {
        const sample = sampleRef.current
        if (!sample) return
        event.preventDefault()
        void navigator.clipboard.writeText(`${sample.hex}  ${sample.label}`).then(
          () => notifyRef.current(`已复制 ${sample.hex}`),
          () => notifyRef.current(sample.hex),
        )
        return
      }
      if (!meta && event.key === 'Enter' && selectionRef.current && !scrollStateRef.current) {
        event.preventDefault()
        void copyRef.current()
        return
      }
      if (!meta) return
      const key = event.key.toLowerCase()
      const region = selectionRef.current
      if (key === 't' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
          !event.isComposing && region && region.width > 0 && region.height > 0 && !capture.drag &&
          !scrollStateRef.current && scrollOpRef.current === 'idle' && !capture.committing) {
        event.preventDefault()
        if (!event.repeat) void pinRef.current()
        return
      }
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        engine.undo()
      } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
        event.preventDefault()
        engine.redo()
      } else if (key === 'c' && selectionRef.current && !scrollStateRef.current) {
        event.preventDefault()
        void copyRef.current()
      } else if (key === 's' && selectionRef.current && !scrollStateRef.current) {
        event.preventDefault()
        void saveRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [engine])

  // Mouse wheel adjusts stroke width when a selection is active
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!selectionRef.current || scrollStateRef.current || historyOpenRef.current) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.float-bar, .history-drawer, .scroll-bar, .beautify-bar, .vector-text')) return
      event.preventDefault()
      setStrokeWidth((prev) => {
        const next = stepStrokeWidth(prev, event.deltaY, 1, 24)
        if (next !== prev) {
          if (selectedShapeIdRef.current) {
            engine.updateStyle(selectedShapeIdRef.current, { width: next })
          }
          notifyRef.current(`线宽 ${next}px`)
        }
        return next
      })
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [engine])

  // Scrolling long screenshot state machine with mutex & monotonic generation checks
  const finishScroll = useCallback(
    async (
      sessionId: string,
      fallbackRect?: Rect,
      fallbackFrameId?: string | null,
      fallbackHeight?: number,
      expectedGen?: number,
    ) => {
      clearScrollTimer()
      const gen = expectedGen ?? scrollGenRef.current
      const owner = capture.current
      const valid = () => gen === scrollGenRef.current && scrollStateRef.current?.sessionId === sessionId
      if (!owner || !valid()) return
      // If a step IPC is currently in flight, queue finish cleanly after the step settles
      if (scrollOpRef.current === 'stepping') {
        finishRequestedRef.current = true
        setScrollState((prev) =>
          prev && prev.sessionId === sessionId ? { ...prev, running: false, finishing: true } : prev,
        )
        return
      }
      if (scrollOpRef.current !== 'idle' || busy.current) return
      scrollOpRef.current = 'finishing'
      finishRequestedRef.current = false
      busy.current = true
      setScrollState((prev) =>
        prev && prev.sessionId === sessionId ? { ...prev, running: false, finishing: true } : prev,
      )
      try {
        let result: LoadedFrameResult
        try {
          result = await finishScrollCapture(sessionId)
        } catch (err) {
          if (gen !== scrollGenRef.current) return
          if (fallbackFrameId && fallbackRect) {
            result = {
              frameId: fallbackFrameId,
              width: fallbackRect.width,
              height: fallbackHeight ?? fallbackRect.height,
            }
          } else {
            throw err
          }
        }
        if (!valid() || !capture.owns(owner)) return
        await loadStandaloneFrame(owner, valid, result, `长截屏完成（${result.width} × ${result.height}）`, '滚动长截屏拼接结果')
      } catch (err) {
        if (valid() && capture.owns(owner)) notify(errorText(err))
      } finally {
        if (valid() && capture.owns(owner)) {
          scrollStateRef.current = null
          setScrollState(null)
          scrollOpRef.current = 'idle'
          busy.current = false
        }
      }
    },
    [loadStandaloneFrame, notify],
  )

  const performScrollStep = useCallback(async () => {
    const active = scrollStateRef.current
    if (!active || active.stepping || active.finishing || scrollOpRef.current !== 'idle' || busy.current) return
    const gen = scrollGenRef.current
    scrollOpRef.current = 'stepping'
    setScrollState((prev) => (prev && prev.sessionId === active.sessionId ? { ...prev, stepping: true } : prev))
    try {
      const step = await stepScrollCapture(active.sessionId)
      if (gen !== scrollGenRef.current || !scrollStateRef.current || scrollStateRef.current.sessionId !== active.sessionId) {
        return
      }
      scrollOpRef.current = 'idle'
      const shouldFinish = step.finished || finishRequestedRef.current
      finishRequestedRef.current = false
      setScrollState((prev) =>
        prev && prev.sessionId === active.sessionId
          ? {
              ...prev,
              framesCount: step.framesCount,
              totalHeight: step.totalHeight,
              running: shouldFinish ? false : prev.running,
              stepping: false,
            }
          : prev,
      )
      if (shouldFinish) {
        await finishScroll(active.sessionId, active.rect, step.frameId, step.totalHeight, gen)
      }
    } catch (err) {
      if (gen !== scrollGenRef.current || !scrollStateRef.current || scrollStateRef.current.sessionId !== active.sessionId) {
        return
      }
      scrollOpRef.current = 'idle'
      finishRequestedRef.current = false
      setScrollState((prev) =>
        prev && prev.sessionId === active.sessionId
          ? { ...prev, running: false, stepping: false, finishing: false }
          : prev,
      )
      notify(errorText(err))
    }
  }, [finishScroll, notify])

  useEffect(() => {
    clearScrollTimer()
    if (!scrollState || !scrollState.running || scrollState.stepping || scrollState.finishing) return
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null
      void performScrollStep()
    }, SCROLL_STEP_DELAY_MS)
    return () => clearScrollTimer()
  }, [scrollState, performScrollStep])

  async function beginScrollCapture() {
    const current = frameRef.current
    const regionRaw = selectionRef.current
    const owner = capture.current
    if (!current || !owner || owner.frameId !== current.frameId || !regionRaw || busy.current || scrollStateRef.current || scrollOpRef.current !== 'idle') return
    const region = ipcRegion(regionRaw, current)
    const physicalRect: Rect = {
      x: current.bounds.x + region.x,
      y: current.bounds.y + region.y,
      width: region.width,
      height: region.height,
    }
    const gen = ++scrollGenRef.current
    scrollOpRef.current = 'starting'
    finishRequestedRef.current = false
    busy.current = true
    try {
      const session = await startScrollCapture(physicalRect, owner)
      if (gen !== scrollGenRef.current) {
        // Cancelled / Esc / closed while startScrollCapture was in flight: clean up backend session immediately
        void cancelScrollCapture(session.sessionId).catch(() => {})
        return
      }
      setSelectedShapeId(null)
      setHistoryOpen(false)
      const nextScroll: ScrollCaptureState = {
        sessionId: session.sessionId,
        rect: region,
        framesCount: 1,
        totalHeight: region.height,
        running: true,
        stepping: false,
        finishing: false,
      }
      scrollStateRef.current = nextScroll
      setScrollState(nextScroll)
      notify('已开始滚动长截屏 · 滚到底自动完成，或随时点击完成')
    } catch (err) {
      if (gen === scrollGenRef.current) notify(errorText(err))
    } finally {
      if (capture.owns(owner) && gen === scrollGenRef.current) {
        scrollOpRef.current = 'idle'
        busy.current = false
      }
    }
  }

  async function cancelActiveScroll(silent = false) {
    if (capture.committing) return closeTicket(capture.current)
    const active = scrollStateRef.current
    const hadInFlight = scrollOpRef.current !== 'idle'
    // Invalidate generation immediately so any in-flight start/step/finish discards its late response
    const gen = ++scrollGenRef.current
    const owner = capture.current
    busy.current = false
    scrollOpRef.current = 'idle'
    setStatus(null)
    finishRequestedRef.current = false
    clearScrollTimer()
    scrollStateRef.current = null
    setScrollState(null)
    if (!active) {
      if (hadInFlight && !silent) notify('已取消滚动长截屏')
      return
    }
    scrollOpRef.current = 'cancelling'
    try {
      await cancelScrollCapture(active.sessionId)
      if (!silent && gen === scrollGenRef.current && capture.owns(owner)) notify('已取消滚动长截屏')
    } catch (err) {
      if (!silent && gen === scrollGenRef.current && capture.owns(owner)) notify(errorText(err))
    } finally {
      if (gen === scrollGenRef.current && capture.owns(owner)) scrollOpRef.current = 'idle'
    }
  }
  cancelScrollRef.current = cancelActiveScroll

  function handleSelectShape(shape: Shape | null) {
    setSelectedShapeId(shape?.id ?? null)
    if (!shape) return
    if ('style' in shape) {
      setColor(shape.style.color)
      setStrokeWidth(shape.style.width)
    } else if (shape.type === 'blur') {
      setStrokeWidth(Math.max(1, Math.round(shape.radius / 3)))
    } else if (shape.type === 'mosaic') {
      setStrokeWidth(Math.max(1, Math.round(shape.block / 4)))
    }
  }

  function handleColorPick(nextColor: string) {
    setColor(nextColor)
    if (selectedShapeIdRef.current) {
      engine.updateStyle(selectedShapeIdRef.current, { color: nextColor })
    }
  }

  function handleWidthPick(nextWidth: number) {
    setStrokeWidth(nextWidth)
    if (selectedShapeIdRef.current) {
      engine.updateStyle(selectedShapeIdRef.current, { width: nextWidth })
    }
  }

  function handleToolPick(nextTool: AnnotationTool) {
    setTool(nextTool)
    if (nextTool !== 'select') setSelectedShapeId(null)
  }

  function clientBox(rect: Rect): { x: number; y: number; w: number; h: number } | null {
    const root = rootRef.current
    const current = frameRef.current
    if (!root || !current || current.bounds.width <= 0 || current.bounds.height <= 0) return null
    const box = root.getBoundingClientRect()
    return {
      x: (rect.x / current.bounds.width) * box.width,
      y: (rect.y / current.bounds.height) * box.height,
      w: (rect.width / current.bounds.width) * box.width,
      h: (rect.height / current.bounds.height) * box.height,
    }
  }

  function beginSession(mode: SelectionDrag['mode'], event: Pick<PointerEvent, 'clientX' | 'clientY' | 'button' | 'pointerId'>, handle: ResizeHandle | null) {
    const current = frameRef.current
    const root = rootRef.current
    if (!current || !root || scrollStateRef.current || event.button !== 0 || capture.drag) return
    clearUiaPending()
    const box = root.getBoundingClientRect()
    const start = {
      x: ((event.clientX - box.left) / Math.max(box.width, 1)) * current.bounds.width,
      y: ((event.clientY - box.top) / Math.max(box.height, 1)) * current.bounds.height,
    }
    const hoverHit =
      hoverSnapRef.current?.rect ??
      findDwmTarget(start, current)?.rect ??
      null
    capture.beginDrag(event, {
      mode,
      handle,
      start,
      origin: selectionRef.current ? { ...selectionRef.current } : null,
      hover: hoverHit,
    })
  }

  async function closeTicket(ticket: CaptureTicket | null) {
    if (!capture.owns(ticket)) return
    if (!isTauri()) {
      commitSelection(null, true)
      setHistoryOpen(false)
      notify('已取消')
      return
    }
    const target = capture.takeClose(ticket)
    if (!target) return
    // Suppress duplicate input immediately, but keep the canvas and its owner
    // until either capture:closed or the command acknowledges the native hide.
    try {
      await call('capture_close', target)
      if (capture.closed(target)) clearStage(null)
    } catch {
      if (capture.closeFailed(target)) {
        busy.current = false
        notify('未能隐藏截屏窗口，请再次按 Esc')
      }
    }
  }

  async function closeCapture() {
    const target = capture.current
    if (!target) return
    if (!capture.committing && (scrollStateRef.current || scrollOpRef.current !== 'idle')) await cancelActiveScroll(true)
    await closeTicket(target)
  }

  async function withSelection(task: (current: Frame, region: Rect, previewMode: boolean, owner: CaptureTicket) => Promise<void>) {
    const current = frameRef.current
    const owner = capture.current
    const region = selectionRef.current
    if (!owner || !current || current.frameId !== owner.frameId || !region || busy.current || scrollStateRef.current) return
    const previewMode = !isTauri() || current.frameId === 'preview' || current.frameId.startsWith('preview-')
    busy.current = true
    try {
      await task(current, ipcRegion(region, current), previewMode, owner)
    } catch (error) {
      if (capture.owns(owner)) notify(errorText(error))
    } finally {
      if (capture.owns(owner)) busy.current = false
    }
  }

  function dismissHistory() {
    historyGen.current += 1
    historyOpenRef.current = false
    setHistoryOpen(false)
    setStatus(null)
  }

  async function selectHistory(item: HistoryItem) {
    const owner = capture.current
    if (!owner || owner.frameId !== frameRef.current?.frameId || busy.current || scrollStateRef.current) return
    const gen = ++historyGen.current
    const valid = () => historyGen.current === gen && historyOpenRef.current
    busy.current = true
    try {
      const loaded = await loadHistoryFrame(item.id, owner)
      if (!capture.owns(owner) || !valid()) return
      await loadStandaloneFrame(owner, valid, loaded, `已载入历史截图（${loaded.width} × ${loaded.height}）`, `历史截图 · ${item.source}`)
    } catch (error) {
      if (capture.owns(owner) && valid()) notify(errorText(error))
    } finally {
      if (capture.owns(owner)) busy.current = false
    }
  }

  async function copySelection() {
    await withSelection(async (current, region, previewMode, owner) => {
      const view = baseRef.current
      const beautifyActive = beautify.enabled
      const needsComposite = engine.items.length > 0 || beautifyActive
      if (previewMode) {
        if (view && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          const png = await exportCompositedPng(view, region, engine.items, beautifyActive ? beautify : null)
          if (!capture.owns(owner)) return
          try {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob(png) })])
            if (!capture.owns(owner)) return
            await closeTicket(owner)
            notify(beautifyActive ? '浏览器预览：已复制美化后的图像' : '浏览器预览：已复制到剪贴板')
            return
          } catch {
            // Fall through to gentle browser notice
          }
        }
        notify('浏览器预览模式没有桌面剪贴板接口')
        return
      }
      const { exportRegion, outputSize } = resolveBeautifyExportRegion(
        region,
        localBounds(current),
        beautifyActive ? beautify : null,
      )
      const png = needsComposite && view
        ? Array.from(
            await exportCompositedPng(
              view,
              region,
              engine.items,
              beautifyActive ? { ...beautify, outputSize } : null,
            ),
          )
        : undefined
      if (!capture.owns(owner)) return
      await call(
        'capture_save_clipboard',
        png
          ? { capture: owner, frameId: current.frameId, region: exportRegion, pngBytes: png }
          : { capture: owner, frameId: current.frameId, region },
      )
      await closeTicket(owner)
    })
  }

  async function saveSelection() {
    await withSelection(async (current, region, previewMode, owner) => {
      const view = baseRef.current
      const beautifyActive = beautify.enabled
      const needsComposite = engine.items.length > 0 || beautifyActive
      if (previewMode) {
        if (view) {
          const png = await exportCompositedPng(view, region, engine.items, beautifyActive ? beautify : null)
          if (!capture.owns(owner)) return
          downloadPng(png, beautifyActive ? 'SnapInk_beautified.png' : 'SnapInk_preview.png')
          notify(beautifyActive ? '浏览器预览：已下载美化 PNG' : '浏览器预览：已下载 PNG')
          return
        }
        notify('浏览器预览模式没有桌面文件系统接口')
        return
      }
      const { exportRegion, outputSize } = resolveBeautifyExportRegion(
        region,
        localBounds(current),
        beautifyActive ? beautify : null,
      )
      const png = needsComposite && view
        ? Array.from(
            await exportCompositedPng(
              view,
              region,
              engine.items,
              beautifyActive ? { ...beautify, outputSize } : null,
            ),
          )
        : undefined
      if (!capture.owns(owner)) return
      const path = await call(
        'capture_save_file',
        png
          ? { capture: owner, selection: { frameId: current.frameId, region: exportRegion }, format: 'png', pngBytes: png }
          : { capture: owner, selection: { frameId: current.frameId, region }, format: 'png' },
      )
      if (capture.owns(owner)) notify(`已保存 ${path}`)
    })
  }

  async function pinSelection() {
    await withSelection(async (current, region, previewMode, owner) => {
      const view = baseRef.current
      const beautifyActive = beautify.enabled
      const needsComposite = engine.items.length > 0 || beautifyActive
      if (previewMode) {
        if (view) {
          const pinId = `preview-${Date.now().toString(36)}`
          const png = await exportCompositedPng(view, region, engine.items, beautifyActive ? beautify : null)
          if (!capture.owns(owner)) return
          await savePinImage({ pinId, png, frameId: current.frameId, region, width: region.width, height: region.height })
          notify('浏览器预览：已缓存贴图，可切换到 #pin 查看')
          return
        }
        notify('浏览器预览模式没有桌面贴图窗口')
        return
      }
      const { exportRegion, outputSize } = resolveBeautifyExportRegion(
        region,
        localBounds(current),
        beautifyActive ? beautify : null,
      )
      const png = needsComposite && view
        ? Array.from(
            await exportCompositedPng(
              view,
              region,
              engine.items,
              beautifyActive ? { ...beautify, outputSize } : null,
            ),
          )
        : undefined
      if (!capture.owns(owner)) return
      await call(
        'pin_create',
        png
          ? { capture: owner, frameId: current.frameId, region: exportRegion, pngBytes: png }
          : { capture: owner, frameId: current.frameId, region },
      )
      await closeTicket(owner)
    })
  }

  async function openSelectionInOcr(initialTab: 'ocr' | 'translate', explicitRegion?: Rect) {
    const current = frameRef.current
    const regionRaw = explicitRegion ?? selectionRef.current
    const owner = capture.current
    if (!current || !owner || owner.frameId !== current.frameId || !regionRaw || busy.current || scrollStateRef.current) return
    const region = ipcRegion(regionRaw, current)
    const previewMode = !isTauri() || current.frameId === 'preview' || current.frameId.startsWith('preview-')
    const view = baseRef.current
    busy.current = true
    try {
      const originX = current.bounds.x + region.x
      const originY = current.bounds.y + region.y
      const pngBytes =
        (previewMode || engine.items.length > 0) && view
          ? await exportCompositedPng(view, region, engine.items)
          : null
      if (!capture.owns(owner)) return
      if (previewMode) {
        const previewFrameId = `ocr-${Date.now().toString(36)}`
        if (pngBytes) {
          await savePinImage({
            pinId: previewFrameId,
            png: pngBytes,
            frameId: previewFrameId,
            region,
            width: region.width,
            height: region.height,
          })
        }
        await openOcrResult({
          frameId: previewFrameId,
          rect: region,
          x: originX,
          y: originY,
          width: region.width,
          height: region.height,
          initialTab,
          source: 'capture',
        })
        return
      }
      await openOcrResult(
        pngBytes
          ? {
              frameId: current.frameId,
              capture: owner,
              pngBytes: Array.from(pngBytes),
              x: originX,
              y: originY,
              width: region.width,
              height: region.height,
              initialTab,
              source: 'capture',
            }
          : {
              frameId: current.frameId,
              capture: owner,
              rect: region,
              x: originX,
              y: originY,
              width: region.width,
              height: region.height,
              initialTab,
              source: 'capture',
            },
      )
      await closeTicket(owner)
    } catch (error) {
      if (capture.owns(owner)) notify(errorText(error))
    } finally {
      if (capture.owns(owner)) busy.current = false
    }
  }

  copyRef.current = copySelection
  pinRef.current = pinSelection
  saveRef.current = saveSelection
  closeRef.current = closeCapture
  ocrRef.current = openSelectionInOcr

  // Compute stage geometry for contained mode (history / scroll capture result)
  const containedStyle = useMemo(() => {
    if (stageMode !== 'contained' || !frame) return undefined
    const padX = 96
    const padY = 148
    const availW = Math.max(240, window.innerWidth - padX)
    const availH = Math.max(200, window.innerHeight - padY)
    const scale = Math.min(availW / Math.max(1, frame.bounds.width), availH / Math.max(1, frame.bounds.height), 1)
    const w = Math.max(1, Math.round(frame.bounds.width * scale))
    const h = Math.max(1, Math.round(frame.bounds.height * scale))
    const left = Math.round((window.innerWidth - w) / 2)
    const top = Math.round((window.innerHeight - h) / 2) - 16
    return { left, top: Math.max(24, top), width: w, height: h }
  }, [stageMode, frame, viewportTick])

  const shown = rubber ?? (selection ? null : hoverSnap?.rect ?? null) ?? selection
  const client = shown ? clientBox(shown) : null
  const stageOffset = useMemo(() => {
    if (stageMode !== 'contained' || !containedStyle) return { x: 0, y: 0 }
    return { x: containedStyle.left, y: containedStyle.top }
  }, [stageMode, containedStyle])

  const anchor = useMemo(() => {
    if (!selection) return null
    const box = clientBox(selection)
    if (!box) return null
    return { x: stageOffset.x + box.x, y: stageOffset.y + box.y, width: box.w, height: box.h }
  }, [selection, frame, baseReady, viewportTick, stageOffset])

  const visibleMonitorRects = useMemo<ToolbarRect[]>(() => {
    if (stageMode === 'contained') return []
    const root = rootRef.current
    if (!root || !frame || frame.bounds.width <= 0 || frame.bounds.height <= 0 || monitors.length === 0) return []
    const box = root.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) return []
    const frameLocal = localBounds(frame)
    const rects: ToolbarRect[] = []
    for (const monitor of monitors) {
      const local = clampRectInside(
        {
          x: monitor.bounds.x - frame.bounds.x,
          y: monitor.bounds.y - frame.bounds.y,
          width: monitor.bounds.width,
          height: monitor.bounds.height,
        },
        frameLocal,
      )
      if (local.width <= 0 || local.height <= 0) continue
      rects.push({
        x: (local.x / frame.bounds.width) * box.width,
        y: (local.y / frame.bounds.height) * box.height,
        width: (local.width / frame.bounds.width) * box.width,
        height: (local.height / frame.bounds.height) * box.height,
      })
    }
    return rects
  }, [monitors, frame, baseReady, viewportTick, stageMode])

  const activeMonitorRect = useMemo<ToolbarRect | null>(() => {
    if (visibleMonitorRects.length === 0) return null
    const fallback: ToolbarRect = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
    return pickVisibleRect(visibleMonitorRects, anchor, fallback)
  }, [visibleMonitorRects, anchor, viewportTick])

  const sizeTagTop = client
    ? Math.max((activeMonitorRect?.y ?? 0) - stageOffset.y + 8, client.y - 26)
    : 8
  const label = shown ? `${Math.round(shown.width)} × ${Math.round(shown.height)}` : ''
  const hintText = captureMode === 'ocr'
    ? '截屏识字：拖拽框选或悬浮吸附控件 · Esc 取消，C 复制色值'
    : captureMode === 'translate'
      ? '截屏翻译：拖拽框选或悬浮吸附控件 · Esc 取消，C 复制色值'
      : '拖拽框选，悬浮智能吸附 UI 控件与窗口 · Esc 取消，C 复制色值'

  return (
    <div
      className={`capture-backdrop${stageMode === 'contained' ? ' is-contained' : ''}`}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div
        className={`capture-root${stageMode === 'contained' ? ' is-contained' : ''}`}
        style={containedStyle}
        ref={rootRef}
        onPointerDown={(event) => {
          if (event.button !== 0 || scrollState) return
          if (
            event.target instanceof Element &&
            event.target.closest('.selection-ring, .float-bar, .size-tag, .history-drawer, .history-trigger-btn, .scroll-bar, .beautify-bar')
          ) {
            return
          }
          beginSession('create', event, null)
        }}
      >
        <canvas ref={baseRef} className="capture-base" />
        <svg className="capture-mask" aria-hidden="true">
          <defs>
            <mask id="capture-hole">
              <rect width="100%" height="100%" fill="white" />
              {client && <rect x={client.x} y={client.y} width={client.w} height={client.h} fill="black" />}
            </mask>
          </defs>
          <rect width="100%" height="100%" fill="var(--mask)" mask="url(#capture-hole)" />
        </svg>

        {client && !selection && !rubber && (
          <div
            className={`snap-box${hoverSnap?.isElement ? ' is-element' : ''}`}
            style={{ left: client.x, top: client.y, width: client.w, height: client.h }}
          >
            {hoverSnap?.isElement && (
              <span className="snap-pill">
                {hoverSnap.title ? `控件 · ${hoverSnap.title}` : 'UI 控件'}
              </span>
            )}
          </div>
        )}

        {client && (selection || rubber) && (
          <div
            className="selection-ring"
            style={{ left: client.x - 12, top: client.y - 12, width: client.w + 24, height: client.h + 24 }}
            onPointerDown={(event) => {
              if (event.button !== 0 || event.target !== event.currentTarget || scrollState) return
              event.stopPropagation()
              beginSession('move', event, null)
            }}
          >
            <div
              className={`selection-box${beautify.enabled ? ' is-beautify-preview' : ''}`}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {selection && !rubber && !scrollState && (
                <VectorCanvas
                  engine={engine}
                  tool={tool}
                  color={color}
                  strokeWidth={strokeWidth}
                  region={selection}
                  base={baseRef.current}
                  selectedId={selectedShapeId}
                  onSelectShape={handleSelectShape}
                />
              )}
              {!scrollState &&
                HANDLES.map((handle) => (
                  <i
                    key={handle.id}
                    className="handle"
                    style={{ left: handle.x, top: handle.y, cursor: handle.cursor }}
                    onPointerDown={(event) => {
                      if (event.button !== 0) return
                      event.stopPropagation()
                      beginSession('resize', event, handle.id)
                    }}
                  />
                ))}
            </div>
          </div>
        )}

        {client && (
          <div
            className="size-tag"
            style={{ left: client.x, top: sizeTagTop }}
            onPointerDown={(event) => {
              if (event.button !== 0 || !selection || scrollState) return
              event.stopPropagation()
              beginSession('move', event, null)
            }}
          >
            {label}
            {beautify.enabled && <span className="size-tag-badge">美化</span>}
          </div>
        )}

        {!selection && !rubber && <div className="capture-hint glass">{hintText}</div>}
        {status && <div className="capture-status">{status}</div>}
      </div>

      {/* Top-right History entry accessible even before creating a selection */}
      {!scrollState && (
        <button
          type="button"
          className="history-trigger-btn glass"
          aria-pressed={historyOpen}
          title="打开截图历史抽屉"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => historyOpenRef.current ? dismissHistory() : setHistoryOpen(true)}
        >
          <ToolIcon name="history" />
          <span>历史</span>
        </button>
      )}

      <Magnifier ref={loupeRef} />

      {/* Beautify preset strip when Beautify Export is enabled */}
      {selection && !rubber && !scrollState && beautify.enabled && (
        <div
          className="beautify-bar glass"
          role="group"
          aria-label="美化导出底衬"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span className="beautify-bar-label">美化底衬</span>
          {BEAUTIFY_PRESET_LIST.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="beautify-chip"
              aria-pressed={beautify.preset === preset.id}
              title={preset.label}
              style={{
                background: `linear-gradient(${preset.angleDeg}deg, ${preset.stops[0]}, ${preset.stops[1]})`,
              }}
              onClick={() => setBeautify((prev) => ({ ...prev, preset: preset.id, background: undefined }))}
            />
          ))}
          <span className="beautify-meta">圆角 {beautify.borderRadius}px · 阴影</span>
        </div>
      )}

      {/* Scrolling Long Screenshot floating control bar */}
      {scrollState && (
        <div
          className="scroll-bar glass"
          role="region"
          aria-label="滚动长截屏控制"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span className={`scroll-pulse${scrollState.running ? ' is-active' : ''}`} aria-hidden="true" />
          <div className="scroll-stats">
            <strong>{scrollState.running ? '正在滚动拼接' : '滚动已暂停'}</strong>
            <span>
              {scrollState.framesCount} 帧 · 总高度 {scrollState.totalHeight} px
            </span>
          </div>
          <span className="bar-sep" />
          <button
            type="button"
            className="scroll-btn"
            disabled={scrollState.finishing}
            title={scrollState.running ? '暂停自动滚动' : '继续自动滚动'}
            onClick={() => setScrollState((prev) => (prev && !prev.finishing ? { ...prev, running: !prev.running } : prev))}
          >
            <ToolIcon name={scrollState.running ? 'pause' : 'play'} />
            <span>{scrollState.running ? '暂停' : '继续'}</span>
          </button>
          {!scrollState.running && (
            <button
              type="button"
              className="scroll-btn"
              disabled={scrollState.stepping || scrollState.finishing}
              onClick={() => void performScrollStep()}
            >
              <span>单步</span>
            </button>
          )}
          <button
            type="button"
            className="scroll-btn is-primary"
            disabled={scrollState.finishing}
            onClick={() => void finishScroll(scrollState.sessionId, scrollState.rect, null, scrollState.totalHeight)}
          >
            <ToolIcon name="check" />
            <span>{scrollState.finishing ? '生成中…' : '完成'}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="取消长截屏"
            title="取消 (Esc)"
            onClick={() => void cancelActiveScroll()}
          >
            <ToolIcon name="close" />
          </button>
        </div>
      )}

      {selection && !rubber && !scrollState && (
        <FloatingToolbar storageKey="capture" reserveDrawer={historyOpen} anchor={anchor} bounds={activeMonitorRect} visibleRects={visibleMonitorRects}>
          <div className="toolbar-group">
            {TOOLS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="icon-btn"
                aria-label={item.label}
                title={item.keyHint ? `${item.label} (${item.keyHint})` : item.label}
                aria-pressed={tool === item.id}
                onClick={() => handleToolPick(item.id)}
              >
                <ToolIcon name={item.id} />
              </button>
            ))}
          </div>
          <div className="toolbar-group">
            <span className="bar-sep" />
            <div className="swatches">
              {COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  className="swatch"
                  style={{ background: swatch }}
                  aria-label={swatch}
                  aria-pressed={color.toLowerCase() === swatch.toLowerCase()}
                  onClick={() => handleColorPick(swatch)}
                />
              ))}
              <input
                className="color-input"
                type="color"
                value={color}
                aria-label="色盘"
                onChange={(event) => handleColorPick(event.target.value)}
              />
            </div>
            <div className="widths" title="滚轮可微调线宽">
              {WIDTHS.map((width) => (
                <button
                  key={width}
                  type="button"
                  className="width-btn"
                  aria-label={`线宽 ${width}`}
                  aria-pressed={strokeWidth === width}
                  onClick={() => handleWidthPick(width)}
                >
                  <i style={{ width, height: width }} />
                </button>
              ))}
              <span className="width-readout">{strokeWidth}</span>
            </div>
            <span className="bar-sep" />
            <button type="button" className="icon-btn" aria-label="撤销" title="撤销 (Ctrl+Z)" disabled={!engine.canUndo()} onClick={() => engine.undo()}>
              <ToolIcon name="undo" />
            </button>
            <button type="button" className="icon-btn" aria-label="重做" title="重做 (Ctrl+Y)" disabled={!engine.canRedo()} onClick={() => engine.redo()}>
              <ToolIcon name="redo" />
            </button>
            <span className="bar-sep" />
            <button
              type="button"
              className="icon-btn"
              aria-label="美化导出"
              title={beautify.enabled ? '关闭圆角阴影美化导出' : '开启汇报级美化导出（圆角+阴影+底衬）'}
              aria-pressed={beautify.enabled}
              onClick={() => {
                setBeautify((prev) => {
                  const next = !prev.enabled
                  notify(next ? '已开启美化导出 · 圆角 + 柔和阴影' : '已关闭美化导出')
                  return { ...prev, enabled: next }
                })
              }}
            >
              <ToolIcon name="beautify" />
            </button>
            {stageMode === 'desktop' && (
              <button
                type="button"
                className="icon-btn"
                aria-label="滚动长截屏"
                title="滚动长截屏"
                onClick={() => void beginScrollCapture()}
              >
                <ToolIcon name="scroll" />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label="历史记录"
              title="截图历史"
              aria-pressed={historyOpen}
              onClick={() => historyOpenRef.current ? dismissHistory() : setHistoryOpen(true)}
            >
              <ToolIcon name="history" />
            </button>
            <span className="bar-sep" />
            <button type="button" className="icon-btn" aria-label="识字" title="识字" onClick={() => void openSelectionInOcr('ocr')}><ToolIcon name="ocr" /></button>
            <button type="button" className="icon-btn" aria-label="翻译" title="翻译" onClick={() => void openSelectionInOcr('translate')}><ToolIcon name="translate" /></button>
            <button type="button" className="icon-btn pin-btn" aria-label="贴图" title="贴图置顶 (Ctrl+T)" onClick={() => void pinSelection()}><ToolIcon name="pin" />贴图</button>
            <button type="button" className="icon-btn" aria-label="保存" title="保存 (Ctrl+S)" onClick={() => void saveSelection()}><ToolIcon name="save" /></button>
            <button type="button" className="icon-btn" aria-label="复制" title="复制 (Enter / Ctrl+C)" onClick={() => void copySelection()}><ToolIcon name="copy" /></button>
            <button type="button" className="icon-btn" aria-label="取消" title="取消 (Esc)" onClick={() => void closeCapture()}><ToolIcon name="close" /></button>
          </div>
        </FloatingToolbar>
      )}

      <HistoryDrawer
        key={frame?.frameId}
        open={historyOpen}
        onClose={dismissHistory}
        onNotify={(message) => { if (frame && capture.current?.frameId === frame.frameId) notify(message) }}
        onSelectFrame={selectHistory}
      />

      {toast && <div className="toast glass">{toast}</div>}
      <span hidden>{revision}</span>
    </div>
  )
}
