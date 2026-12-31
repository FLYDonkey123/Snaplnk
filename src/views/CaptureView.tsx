import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FloatingToolbar, pickVisibleRect, type ToolbarRect } from '../components/FloatingToolbar'
import { ToolIcon } from '../components/icons'
import { Magnifier, type LoupeSample, type MagnifierHandle } from '../components/Magnifier'
import { VectorCanvas } from '../components/VectorCanvas'
import {
  AnnotationEngine,
  clampRectInside,
  exportCompositedPng,
  normalizeRect,
  resizeRect,
  rgbToHex,
  type AnnotationTool,
  type Point,
  type ResizeHandle,
} from '../engine/annotationEngine'
import { frameUrl, readRgba } from '../frame'
import { call, errorText, isTauri, onEvent, type CaptureReadyPayload, type ClientEvents, type DisplayMonitor } from '../ipc/client'
import { openOcrResult } from '../ipc/ocr'
import { pngBlob, savePinImage } from '../pins/store'
import type { CaptureMode, Frame, Rect, Target } from '../types/ipc'

const TOOLS: { id: AnnotationTool; label: string }[] = [
  { id: 'rect', label: '矩形' },
  { id: 'ellipse', label: '圆形' },
  { id: 'line', label: '直线' },
  { id: 'arrow', label: '箭头' },
  { id: 'pen', label: '画笔' },
  { id: 'highlighter', label: '荧光笔' },
  { id: 'text', label: '文字' },
  { id: 'mosaic', label: '马赛克' },
  { id: 'step', label: '序号' },
  { id: 'eraser', label: '橡皮擦' },
]

const COLORS = ['#e81123', '#ff8c00', '#fce100', '#107c10', '#00b7c3', '#0078d4', '#744da9', '#1b1b1b', '#ffffff']
const WIDTHS = [2, 4, 8]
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

interface Session {
  mode: 'create' | 'move' | 'resize'
  handle: ResizeHandle | null
  start: Point
  origin: Rect | null
  hover: Rect | null
  moved: boolean
}

function frameFromUrl(): Frame | null {
  const hashQuery = location.hash.split('?')[1] ?? ''
  const searchParams = new URLSearchParams(location.search)
  const hashParams = new URLSearchParams(hashQuery)
  const get = (key: string) => searchParams.get(key) ?? hashParams.get(key)
  const frameId = get('frameId')
  const width = Number(get('w') ?? get('width'))
  const height = Number(get('h') ?? get('height'))
  if (!frameId || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  const format = get('format')
  return {
    frameId,
    bounds: { x: Number(get('x') ?? 0), y: Number(get('y') ?? 0), width, height },
    format: format === 'rgba' || format === 'bmp' ? format : 'png',
  }
}

async function loadImageFromFrame(frame: Frame): Promise<HTMLCanvasElement | HTMLImageElement> {
  if (frame.format === 'rgba') {
    const data = await readRgba(frame)
    const raster = document.createElement('canvas')
    raster.width = data.width
    raster.height = data.height
    raster.getContext('2d')?.putImageData(data, 0, 0)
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
    { x: 760, y: 160, width: 180, height: 48, title: '按钮', isElement: true, color: '#0067c0' },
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
    targets: windows.map(({ x, y, width, height, title, isElement }) => ({
      bounds: { x, y, width, height },
      title,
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
  const pendingFrameIdRef = useRef<string | null>(null)
  const loadSeqRef = useRef(0)
  const selectionRef = useRef<Rect | null>(null)
  const rubberRef = useRef<Rect | null>(null)
  const targetsRef = useRef<Target[]>([])
  const sessionRef = useRef<Session | null>(null)
  const sampleRef = useRef<LoupeSample | null>(null)
  const notifyRef = useRef<(message: string) => void>(() => {})
  const copyRef = useRef<() => Promise<void>>(async () => {})
  const saveRef = useRef<() => Promise<void>>(async () => {})
  const closeRef = useRef<() => Promise<void>>(async () => {})
  const ocrRef = useRef<(initialTab: 'ocr' | 'translate', explicitRegion?: Rect) => Promise<void>>(async () => {})
  const captureModeRef = useRef<CaptureMode>('capture')
  const busy = useRef(false)
  const [frame, setFrame] = useState<Frame | null>(null)
  const [monitors, setMonitors] = useState<DisplayMonitor[]>([])
  const [captureMode, setCaptureMode] = useState<CaptureMode>('capture')
  const [selection, setSelection] = useState<Rect | null>(null)
  const [rubber, setRubber] = useState<Rect | null>(null)
  const [hover, setHover] = useState<Rect | null>(null)
  const [status, setStatus] = useState<string | null>(isTauri() ? '等待截屏帧' : null)
  const [toast, setToast] = useState<string | null>(null)
  const [tool, setTool] = useState<AnnotationTool>('rect')
  const [color, setColor] = useState(COLORS[0] ?? '#e81123')
  const [strokeWidth, setStrokeWidth] = useState(4)
  const [baseReady, setBaseReady] = useState(false)
  const [viewportTick, setViewportTick] = useState(0)

  function notify(message: string) {
    setToast(message)
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2200)
  }
  notifyRef.current = notify

  function commitSelection(rect: Rect | null, resetInk: boolean) {
    selectionRef.current = rect
    engine.bounds = rect
    setSelection(rect)
    if (resetInk) engine.reset()
  }

  function clearStage(nextStatus: string | null, invalidateLoad = true) {
    if (invalidateLoad) loadSeqRef.current += 1
    const view = baseRef.current
    if (view) {
      const ctx = view.getContext('2d')
      ctx?.clearRect(0, 0, view.width, view.height)
      view.width = 0
      view.height = 0
    }
    busy.current = false
    sessionRef.current = null
    rubberRef.current = null
    sampleRef.current = null
    targetsRef.current = []
    frameRef.current = null
    pendingFrameIdRef.current = null
    commitSelection(null, true)
    setRubber(null)
    setHover(null)
    setFrame(null)
    setMonitors([])
    loupeRef.current?.hide()
    setBaseReady(false)
    setStatus(nextStatus)
  }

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
      const seq = ++loadSeqRef.current
      clearStage('正在载入画面', false)
      pendingFrameIdRef.current = next.frameId
      if (next.monitors) setMonitors(next.monitors)
      const mode = next.mode ?? 'capture'
      captureModeRef.current = mode
      setCaptureMode(mode)

      const view = baseRef.current
      if (!view) return
      try {
        const image = source ?? await loadImageFromFrame(next)
        if (!alive || seq !== loadSeqRef.current) return
        const width = image instanceof HTMLCanvasElement ? image.width : image instanceof HTMLImageElement ? image.naturalWidth : next.bounds.width
        const height = image instanceof HTMLCanvasElement ? image.height : image instanceof HTMLImageElement ? image.naturalHeight : next.bounds.height
        view.width = width || next.bounds.width
        view.height = height || next.bounds.height
        const ctx = view.getContext('2d', { willReadFrequently: true })
        ctx?.drawImage(image, 0, 0)
        const nextFrame: Frame = { frameId: next.frameId, bounds: next.bounds, format: next.format }
        frameRef.current = nextFrame
        setFrame(nextFrame)
        commitSelection(null, true)
        setRubber(null)
        rubberRef.current = null
        setHover(null)
        setBaseReady(true)
        setStatus(null)
      } catch (error) {
        if (alive && seq === loadSeqRef.current) setStatus(errorText(error))
      }
    }

    async function boot() {
      if (!isTauri()) {
        const preview = makePreview()
        if (!alive) return
        await paintSource(preview.canvas, preview.frame)
        if (alive) targetsRef.current = preview.targets
        return
      }
      const readyOk = await subscribe('capture:ready', (next) => {
        if (alive) void paintSource(null, next)
      })
      if (!readyOk) return
      const closedOk = await subscribe('capture:closed', (payload) => {
        if (!alive) return
        if (payload.frameId && pendingFrameIdRef.current && payload.frameId !== pendingFrameIdRef.current) return
        clearStage('等待截屏帧')
      })
      if (!closedOk) return
      const initial = frameFromUrl()
      if (initial) await paintSource(null, initial)
      else setStatus('等待截屏帧')
    }

    void boot()
    return () => {
      alive = false
      loadSeqRef.current += 1
      for (const off of unlisteners.splice(0)) off()
    }
  }, [engine])

  useEffect(() => {
    const frameId = frame?.frameId
    if (!frameId || !isTauri() || frameId === 'preview') return
    let alive = true
    call('capture_detect_windows', { frameId })
      .then((targets) => {
        if (alive && frameRef.current?.frameId === frameId) targetsRef.current = targets
      })
      .catch(() => {
        if (alive && frameRef.current?.frameId === frameId) targetsRef.current = []
      })
    return () => { alive = false }
  }, [frame])

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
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
      const hideLoupe = Boolean(target?.closest('.float-bar, .vector-text')) || (event.buttons > 0 && Boolean(target?.closest('.vector-canvas')))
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
      const session = sessionRef.current
      if (!session) {
        if (!selectionRef.current) {
          const hit = targetsRef.current
            .map((item) => targetRegion(item, current))
            .find((region) => region.width > 1 && region.height > 1 && contains(region, point)) ?? null
          setHover((prev) => {
            if (prev && hit && prev.x === hit.x && prev.y === hit.y && prev.width === hit.width && prev.height === hit.height) return prev
            return hit
          })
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
        rubberRef.current = next
        setRubber(next)
        setHover(null)
        return
      }
      if (!session.origin) return
      const next = resizeRect(session.origin, session.mode === 'move' ? 'move' : (session.handle ?? 'se'), point.x - session.start.x, point.y - session.start.y, bounds)
      selectionRef.current = next
      engine.bounds = next
      setSelection({ ...next })
    }
    const onUp = () => {
      const session = sessionRef.current
      if (!session) return
      sessionRef.current = null
      if (session.mode !== 'create') return
      const drawn = rubberRef.current
      rubberRef.current = null
      setRubber(null)
      let committed: Rect | null = null
      if (!session.moved) {
        if (session.hover && session.hover.width > 1 && session.hover.height > 1) {
          commitSelection(session.hover, true)
          committed = session.hover
        }
      } else if (drawn && drawn.width >= 2 && drawn.height >= 2) {
        commitSelection(drawn, true)
        committed = drawn
      }
      if (committed && (captureModeRef.current === 'translate' || captureModeRef.current === 'ocr')) {
        void ocrRef.current(captureModeRef.current, committed)
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [engine])

  useEffect(() => {
    const onResize = () => setViewportTick((value) => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement
      if (event.key === 'Escape') {
        event.preventDefault()
        void closeRef.current()
        return
      }
      const meta = event.ctrlKey || event.metaKey
      if (!typing && !meta && event.key.toLowerCase() === 'c') {
        const sample = sampleRef.current
        if (!sample) return
        event.preventDefault()
        void navigator.clipboard.writeText(`${sample.hex}  ${sample.label}`).then(
          () => notifyRef.current(`已复制 ${sample.hex}`),
          () => notifyRef.current(sample.hex),
        )
        return
      }
      if (!typing && !meta && event.key === 'Enter' && selectionRef.current) {
        event.preventDefault()
        void copyRef.current()
        return
      }
      if (!meta || typing) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        engine.undo()
      } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
        event.preventDefault()
        engine.redo()
      } else if (key === 'c' && selectionRef.current) {
        event.preventDefault()
        void copyRef.current()
      } else if (key === 's' && selectionRef.current) {
        event.preventDefault()
        void saveRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [engine])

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

  function beginSession(mode: Session['mode'], event: { clientX: number; clientY: number }, handle: ResizeHandle | null) {
    const current = frameRef.current
    const root = rootRef.current
    if (!current || !root) return
    const box = root.getBoundingClientRect()
    const start = {
      x: ((event.clientX - box.left) / Math.max(box.width, 1)) * current.bounds.width,
      y: ((event.clientY - box.top) / Math.max(box.height, 1)) * current.bounds.height,
    }
    const hoverHit = targetsRef.current
      .map((item) => targetRegion(item, current))
      .find((region) => region.width > 1 && region.height > 1 && contains(region, start)) ?? null
    sessionRef.current = {
      mode,
      handle,
      start,
      origin: selectionRef.current ? { ...selectionRef.current } : null,
      hover: hoverHit,
      moved: false,
    }
  }

  async function closeCapture() {
    const targetFrameId = frameRef.current?.frameId ?? pendingFrameIdRef.current ?? ''
    if (!isTauri() || targetFrameId === 'preview') {
      commitSelection(null, true)
      notify('已取消')
      return
    }
    clearStage(null)
    try {
      await call('capture_close', { frameId: targetFrameId })
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function withSelection(task: (current: Frame, region: Rect, previewMode: boolean) => Promise<void>) {
    const current = frameRef.current
    const region = selectionRef.current
    if (!current || !region || busy.current) return
    const previewMode = !isTauri() || current.frameId === 'preview'
    busy.current = true
    try {
      await task(current, ipcRegion(region, current), previewMode)
    } catch (error) {
      notify(errorText(error))
    } finally {
      busy.current = false
    }
  }

  async function copySelection() {
    await withSelection(async (current, region, previewMode) => {
      const view = baseRef.current
      if (previewMode) {
        if (view && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          const png = await exportCompositedPng(view, region, engine.items)
          try {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob(png) })])
            notify('浏览器预览：已复制到剪贴板')
            return
          } catch {
            // Fall through to gentle browser notice
          }
        }
        notify('浏览器预览模式没有桌面剪贴板接口')
        return
      }
      const png = engine.items.length > 0 && view
        ? Array.from(await exportCompositedPng(view, region, engine.items))
        : undefined
      await call(
        'capture_save_clipboard',
        png ? { frameId: current.frameId, region, pngBytes: png } : { frameId: current.frameId, region },
      )
      notify(png ? '已复制标注后的图像' : '已复制到剪贴板')
    })
  }

  async function saveSelection() {
    await withSelection(async (current, region, previewMode) => {
      const view = baseRef.current
      if (previewMode) {
        if (view) {
          const png = await exportCompositedPng(view, region, engine.items)
          downloadPng(png, 'SnapInk_preview.png')
          notify('浏览器预览：已下载 PNG')
          return
        }
        notify('浏览器预览模式没有桌面文件系统接口')
        return
      }
      const png = engine.items.length > 0 && view
        ? Array.from(await exportCompositedPng(view, region, engine.items))
        : undefined
      const path = await call(
        'capture_save_file',
        png
          ? { selection: { frameId: current.frameId, region }, format: 'png', pngBytes: png }
          : { selection: { frameId: current.frameId, region }, format: 'png' },
      )
      notify(`已保存 ${path}`)
    })
  }

  async function pinSelection() {
    await withSelection(async (current, region, previewMode) => {
      const view = baseRef.current
      if (previewMode) {
        if (view) {
          const pinId = `preview-${Date.now().toString(36)}`
          const png = await exportCompositedPng(view, region, engine.items)
          await savePinImage({ pinId, png, frameId: current.frameId, region, width: region.width, height: region.height })
          notify('浏览器预览：已缓存贴图，可切换到 #pin 查看')
          return
        }
        notify('浏览器预览模式没有桌面贴图窗口')
        return
      }
      const png = engine.items.length > 0 && view
        ? Array.from(await exportCompositedPng(view, region, engine.items))
        : undefined
      await call(
        'pin_create',
        png ? { frameId: current.frameId, region, pngBytes: png } : { frameId: current.frameId, region },
      )
      notify('已创建贴图')
      clearStage(null)
      await call('capture_close', { frameId: current.frameId })
    })
  }

  async function openSelectionInOcr(initialTab: 'ocr' | 'translate', explicitRegion?: Rect) {
    const current = frameRef.current
    const regionRaw = explicitRegion ?? selectionRef.current
    if (!current || !regionRaw || busy.current) return
    const region = ipcRegion(regionRaw, current)
    const previewMode = !isTauri() || current.frameId === 'preview'
    const view = baseRef.current
    busy.current = true
    try {
      const originX = current.bounds.x + region.x
      const originY = current.bounds.y + region.y
      const pngBytes =
        (previewMode || engine.items.length > 0) && view
          ? await exportCompositedPng(view, region, engine.items)
          : null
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
              rect: region,
              x: originX,
              y: originY,
              width: region.width,
              height: region.height,
              initialTab,
              source: 'capture',
            },
      )
      clearStage(null)
      await call('capture_close', { frameId: current.frameId })
    } catch (error) {
      notify(errorText(error))
    } finally {
      busy.current = false
    }
  }

  copyRef.current = copySelection
  saveRef.current = saveSelection
  closeRef.current = closeCapture
  ocrRef.current = openSelectionInOcr

  const shown = rubber ?? (selection ? null : hover) ?? selection
  const client = shown ? clientBox(shown) : null
  const anchor = useMemo(() => {
    if (!selection) return null
    const box = clientBox(selection)
    if (!box) return null
    return { x: box.x, y: box.y, width: box.w, height: box.h }
  }, [selection, frame, baseReady, viewportTick])

  const visibleMonitorRects = useMemo<ToolbarRect[]>(() => {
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
  }, [monitors, frame, baseReady, viewportTick])

  const activeMonitorRect = useMemo<ToolbarRect | null>(() => {
    if (visibleMonitorRects.length === 0) return null
    const fallback: ToolbarRect = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
    return pickVisibleRect(visibleMonitorRects, anchor, fallback)
  }, [visibleMonitorRects, anchor, viewportTick])

  const sizeTagTop = client
    ? Math.max((activeMonitorRect?.y ?? 0) + 8, client.y - 26)
    : 8
  const label = shown ? `${Math.round(shown.width)} × ${Math.round(shown.height)}` : ''
  const hintText = captureMode === 'ocr'
    ? '截屏识字：拖拽框选区域 · Esc 取消，C 复制色值'
    : captureMode === 'translate'
      ? '截屏翻译：拖拽框选区域 · Esc 取消，C 复制色值'
      : '拖拽框选，悬浮吸附窗口 · Esc 取消，C 复制色值'

  return (
    <div
      className="capture-root"
      ref={rootRef}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        if (event.target instanceof Element && event.target.closest('.selection-ring, .float-bar, .size-tag')) return
        beginSession('create', event, null)
      }}
      onContextMenu={(event) => event.preventDefault()}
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
      {client && !selection && !rubber && <div className="snap-box" style={{ left: client.x, top: client.y, width: client.w, height: client.h }} />}
      {client && (selection || rubber) && (
        <div
          className="selection-ring"
          style={{ left: client.x - 12, top: client.y - 12, width: client.w + 24, height: client.h + 24 }}
          onPointerDown={(event) => {
            if (event.button !== 0 || event.target !== event.currentTarget) return
            event.stopPropagation()
            beginSession('move', event, null)
          }}
        >
          <div className="selection-box" onPointerDown={(event) => event.stopPropagation()}>
            {selection && !rubber && (
              <VectorCanvas engine={engine} tool={tool} color={color} strokeWidth={strokeWidth} region={selection} base={baseRef.current} />
            )}
            {HANDLES.map((handle) => (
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
            if (event.button !== 0 || !selection) return
            event.stopPropagation()
            beginSession('move', event, null)
          }}
        >
          {label}
        </div>
      )}
      {!selection && !rubber && <div className="capture-hint glass">{hintText}</div>}
      {status && <div className="capture-status">{status}</div>}
      <Magnifier ref={loupeRef} />
      {selection && !rubber && (
        <FloatingToolbar storageKey="capture" anchor={anchor} bounds={activeMonitorRect} visibleRects={visibleMonitorRects}>
          {TOOLS.map((item) => (
            <button key={item.id} type="button" className="icon-btn" aria-label={item.label} title={item.label} aria-pressed={tool === item.id} onClick={() => setTool(item.id)}>
              <ToolIcon name={item.id} />
            </button>
          ))}
          <span className="bar-sep" />
          <div className="swatches">
            {COLORS.map((swatch) => (
              <button key={swatch} type="button" className="swatch" style={{ background: swatch }} aria-label={swatch} aria-pressed={color === swatch} onClick={() => setColor(swatch)} />
            ))}
            <input className="color-input" type="color" value={color} aria-label="色盘" onChange={(event) => setColor(event.target.value)} />
          </div>
          <div className="widths">
            {WIDTHS.map((width) => (
              <button key={width} type="button" className="width-btn" aria-label={`线宽 ${width}`} aria-pressed={strokeWidth === width} onClick={() => setStrokeWidth(width)}>
                <i style={{ width, height: width }} />
              </button>
            ))}
          </div>
          <span className="bar-sep" />
          <button type="button" className="icon-btn" aria-label="撤销" title="撤销" disabled={!engine.canUndo()} onClick={() => engine.undo()}>
            <ToolIcon name="undo" />
          </button>
          <button type="button" className="icon-btn" aria-label="重做" title="重做" disabled={!engine.canRedo()} onClick={() => engine.redo()}>
            <ToolIcon name="redo" />
          </button>
          <span className="bar-sep" />
          <button type="button" className="icon-btn" aria-label="识字" title="识字" onClick={() => void openSelectionInOcr('ocr')}><ToolIcon name="ocr" /></button>
          <button type="button" className="icon-btn" aria-label="翻译" title="翻译" onClick={() => void openSelectionInOcr('translate')}><ToolIcon name="translate" /></button>
          <button type="button" className="icon-btn" aria-label="贴图" title="贴图" onClick={() => void pinSelection()}><ToolIcon name="pin" /></button>
          <button type="button" className="icon-btn" aria-label="保存" title="保存" onClick={() => void saveSelection()}><ToolIcon name="save" /></button>
          <button type="button" className="icon-btn" aria-label="复制" title="复制" onClick={() => void copySelection()}><ToolIcon name="copy" /></button>
          <button type="button" className="icon-btn" aria-label="取消" title="取消" onClick={() => void closeCapture()}><ToolIcon name="close" /></button>
        </FloatingToolbar>
      )}
      {toast && <div className="toast glass">{toast}</div>}
      <span hidden>{revision}</span>
    </div>
  )
}
