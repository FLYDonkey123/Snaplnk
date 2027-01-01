import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { Events } from '../types/ipc'
import { ToolIcon } from '../components/icons'
import { clamp } from '../engine/annotationEngine'
import { frameUrl } from '../frame'
import { call, errorText, isTauri } from '../ipc/client'
import { openOcrResult } from '../ipc/ocr'
import { loadPinImage, PIN_CHANNEL, PIN_LAST_KEY, pngBlob, savePinImage } from '../pins/store'

interface PinParams {
  pinId: string | null
  frameId: string | null
  width: number
  height: number
}

interface MenuState {
  x: number
  y: number
}

const MIN_OPACITY = 0.15
const MAX_OPACITY = 1
const OPACITY_STEP = 0.05
const MIN_SCALE = 0.25
const MAX_SCALE = 4
const SCALE_STEP = 0.1

function parsePinParams(): PinParams {
  const hashQuery = location.hash.split('?')[1] ?? ''
  const searchParams = new URLSearchParams(location.search)
  const hashParams = new URLSearchParams(hashQuery)
  const get = (key: string) => searchParams.get(key) ?? hashParams.get(key)
  const pinId = get('pinId') ?? get('frameId')
  const frameId = get('frameId') ?? pinId
  const rawW = Number(get('width') ?? get('w'))
  const rawH = Number(get('height') ?? get('h'))
  return {
    pinId,
    frameId,
    width: Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : 0,
    height: Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : 0,
  }
}

async function makeDemoPin(): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const width = 420
  const height = 260
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建贴图预览')
  const grad = ctx.createLinearGradient(0, 0, width, height)
  grad.addColorStop(0, '#e8f3ff')
  grad.addColorStop(1, '#f4eeff')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#0067c0'
  ctx.font = '600 18px "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif'
  ctx.fillText('瞬墨 · SnapInk 贴图预览', 24, 48)
  ctx.fillStyle = '#444444'
  ctx.font = '13px "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif'
  ctx.fillText('拖拽移动 · 滚轮缩放 · Ctrl+滚轮调透明度 · 右键打开菜单', 24, 82)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('贴图预览生成失败')
  return { bytes: new Uint8Array(await blob.arrayBuffer()), width, height }
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function PinView() {
  const rootRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number; started: boolean } | null>(null)
  const badgeTimerRef = useRef<number | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const opacityRef = useRef(1)
  const scaleRef = useRef(1)
  const blobRef = useRef<Blob | null>(null)
  const sizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 })
  const paramsRef = useRef<PinParams>(parsePinParams())

  const [params, setParams] = useState<PinParams>(() => paramsRef.current)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opacity, setOpacity] = useState(1)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [clickThrough, setClickThrough] = useState(false)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [badge, setBadge] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  const copyRef = useRef<() => Promise<void>>(async () => {})
  const saveRef = useRef<() => Promise<void>>(async () => {})
  const closeRef = useRef<() => Promise<void>>(async () => {})
  const resetZoomRef = useRef<() => void>(() => {})

  function showBadge(text: string) {
    setBadge(text)
    if (badgeTimerRef.current !== null) window.clearTimeout(badgeTimerRef.current)
    badgeTimerRef.current = window.setTimeout(() => {
      setBadge(null)
      badgeTimerRef.current = null
    }, 900)
  }

  function notify(message: string, duration = 2200) {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, duration)
  }

  useEffect(() => {
    const syncParams = () => {
      const next = parsePinParams()
      paramsRef.current = next
      setParams(next)
    }
    window.addEventListener('hashchange', syncParams)
    let channel: BroadcastChannel | null = null
    if (!isTauri() && typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(PIN_CHANNEL)
      channel.onmessage = () => setReloadTick((value) => value + 1)
    }
    return () => {
      window.removeEventListener('hashchange', syncParams)
      channel?.close()
    }
  }, [])

  useEffect(() => {
    let alive = true
    let ownedUrl: string | null = null

    async function load() {
      setError(null)
      const current = params
      sizeRef.current = { width: current.width, height: current.height }

      if (isTauri() && current.frameId) {
        try {
          const url = frameUrl({
            frameId: current.frameId,
            bounds: { x: 0, y: 0, width: Math.max(1, current.width), height: Math.max(1, current.height) },
            format: 'png',
          })
          const response = await fetch(url)
          if (!response.ok) throw new Error(`贴图帧不可用 (${response.status})`)
          const blob = await response.blob()
          if (!alive) return
          blobRef.current = blob
          ownedUrl = URL.createObjectURL(blob)
          setImageUrl(ownedUrl)
          return
        } catch (err) {
          if (!alive) return
          setError(errorText(err))
          return
        }
      }

      const fallbackId = current.pinId ?? localStorage.getItem(PIN_LAST_KEY)
      if (fallbackId) {
        try {
          const record = await loadPinImage(fallbackId)
          if (!alive) return
          if (record) {
            const blob = pngBlob(record.png)
            blobRef.current = blob
            sizeRef.current = { width: record.width, height: record.height }
            ownedUrl = URL.createObjectURL(blob)
            setImageUrl(ownedUrl)
            return
          }
        } catch {
          // Fall through to demo preview image
        }
      }

      try {
        const demo = await makeDemoPin()
        if (!alive) return
        const blob = pngBlob(demo.bytes)
        blobRef.current = blob
        sizeRef.current = { width: demo.width, height: demo.height }
        ownedUrl = URL.createObjectURL(blob)
        setImageUrl(ownedUrl)
      } catch (err) {
        if (alive) setError(errorText(err))
      }
    }

    void load()
    return () => {
      alive = false
      if (ownedUrl) URL.revokeObjectURL(ownedUrl)
    }
  }, [params, reloadTick])

  useEffect(() => {
    if (!isTauri()) return
    const listener = getCurrentWindow().listen<Events['pin:click-through']>(
      'pin:click-through', ({ payload: { enabled, exitKey } }) => {
        setClickThrough(enabled)
        if (enabled) {
          notify(exitKey ? '已开启鼠标穿透，按 ' + exitKey + ' 退出' : '已开启鼠标穿透，可从托盘贴图历史恢复', 4600)
        } else {
          notify('已关闭鼠标穿透')
        }
      })
    return () => { void listener.then(stop => stop()) }
  }, [])

  useEffect(() => {
    return () => {
      if (badgeTimerRef.current !== null) window.clearTimeout(badgeTimerRef.current)
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  function updateOpacity(deltaY: number) {
    const step = deltaY < 0 ? OPACITY_STEP : -OPACITY_STEP
    const next = Math.round(clamp(opacityRef.current + step, MIN_OPACITY, MAX_OPACITY) * 100) / 100
    opacityRef.current = next
    setOpacity(next)
    showBadge(`${Math.round(next * 100)}%`)
    const pinId = paramsRef.current.pinId
    if (isTauri() && pinId) {
      void call('pin_set_opacity', { pinId, opacity: next }).catch((err) => notify(errorText(err)))
    }
  }

  function updateScale(deltaY: number) {
    const factor = deltaY < 0 ? 1 + SCALE_STEP : 1 / (1 + SCALE_STEP)
    const next = Math.round(clamp(scaleRef.current * factor, MIN_SCALE, MAX_SCALE) * 100) / 100
    scaleRef.current = next
    setScale(next)
    showBadge(`${Math.round(next * 100)}%`)
  }

  function resetZoom() {
    scaleRef.current = 1
    setScale(1)
    setOffset({ x: 0, y: 0 })
    showBadge('100%')
  }

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      setMenu(null)
      if (event.ctrlKey || event.metaKey) {
        updateOpacity(event.deltaY)
      } else {
        updateScale(event.deltaY)
      }
    }
    root.addEventListener('wheel', onWheel, { passive: false })
    return () => root.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (menu) {
          setMenu(null)
          return
        }
        void closeRef.current()
        return
      }
      const meta = event.ctrlKey || event.metaKey
      if (meta && event.key.toLowerCase() === 'c') {
        event.preventDefault()
        void copyRef.current()
      } else if (meta && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveRef.current()
      } else if (!meta && event.key === '0') {
        event.preventDefault()
        resetZoomRef.current()
      } else if (!meta && (event.key === '+' || event.key === '=')) {
        event.preventDefault()
        updateScale(-100)
      } else if (!meta && event.key === '-') {
        event.preventDefault()
        updateScale(100)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const dismiss = () => setMenu(null)
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('blur', dismiss)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('blur', dismiss)
    }
  }, [menu])

  async function copyPin() {
    setMenu(null)
    const { frameId } = paramsRef.current
    const { width, height } = sizeRef.current
    if (isTauri() && frameId && width > 0 && height > 0) {
      try {
        await call('capture_save_clipboard', {
          frameId,
          region: { x: 0, y: 0, width, height },
        })
        notify('已复制到剪贴板')
      } catch (err) {
        notify(errorText(err))
      }
      return
    }
    const blob = blobRef.current
    if (blob && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
        notify('浏览器预览：已复制到剪贴板')
        return
      } catch {
        // Fall through
      }
    }
    notify('浏览器预览模式没有桌面剪贴板接口')
  }

  async function savePin() {
    setMenu(null)
    const { frameId } = paramsRef.current
    const { width, height } = sizeRef.current
    if (isTauri() && frameId && width > 0 && height > 0) {
      try {
        const path = await call('capture_save_file', {
          selection: { frameId, region: { x: 0, y: 0, width, height } },
          format: 'png',
        })
        notify(`已保存 ${path}`)
      } catch (err) {
        notify(errorText(err))
      }
      return
    }
    const blob = blobRef.current
    if (blob) {
      downloadBlob(blob, 'SnapInk_pin.png')
      notify('浏览器预览：已下载 PNG')
      return
    }
    notify('当前没有可保存的贴图内容')
  }

  async function toggleClickThrough() {
    setMenu(null)
    const next = !clickThrough
    const { pinId } = paramsRef.current
    if (isTauri() && pinId) {
      try {
        await call('pin_set_click_through', { pinId, enabled: next })
      } catch (err) {
        notify(errorText(err))
      }
      return
    }
    setClickThrough(next)
    notify(next ? '浏览器预览：已模拟开启鼠标穿透（默认 Ctrl+Alt+P 退出）' : '浏览器预览：已关闭鼠标穿透', next ? 4600 : 2200)
  }

  async function openPinInOcr(initialTab: 'ocr' | 'translate') {
    setMenu(null)
    const { frameId } = paramsRef.current
    const { width, height } = sizeRef.current
    if (isTauri() && frameId && width > 0 && height > 0) {
      try {
        await openOcrResult({
          frameId,
          width,
          height,
          initialTab,
          source: 'pin',
        })
      } catch (err) {
        notify(errorText(err))
      }
      return
    }
    const blob = blobRef.current
    if (blob) {
      const previewId = frameId ?? `pin-ocr-${Date.now().toString(36)}`
      const bytes = new Uint8Array(await blob.arrayBuffer())
      await savePinImage({
        pinId: previewId,
        png: bytes,
        frameId: previewId,
        region: { x: 0, y: 0, width: width || 420, height: height || 260 },
        width: width || 420,
        height: height || 260,
      })
      await openOcrResult({
        frameId: previewId,
        width: width || 420,
        height: height || 260,
        initialTab,
        source: 'pin',
      })
      return
    }
    notify('当前没有可识别的贴图内容')
  }

  async function closePin() {
    setMenu(null)
    const { pinId } = paramsRef.current
    if (isTauri() && pinId) {
      try {
        await call('pin_close', { pinId })
      } catch (err) {
        notify(errorText(err))
      }
      return
    }
    notify('浏览器预览模式无法关闭独立窗口')
  }

  copyRef.current = copyPin
  saveRef.current = savePin
  closeRef.current = closePin
  resetZoomRef.current = resetZoom

  function onCardPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('.pin-tools, .pin-menu')) return
    setMenu(null)
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y,
      started: false,
    }
    if (!isTauri()) {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
  }

  function onCardPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const active = dragRef.current
    if (!active) return
    if ((event.buttons & 1) === 0) {
      dragRef.current = null
      return
    }
    const dx = event.clientX - active.startX
    const dy = event.clientY - active.startY
    if (!active.started && Math.hypot(dx, dy) < 3) return
    active.started = true
    if (isTauri()) {
      dragRef.current = null
      void getCurrentWindow().startDragging().catch(() => {})
      return
    }
    setOffset({ x: active.originX + dx, y: active.originY + dy })
  }

  function onCardPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
  }

  function onContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault()
    const menuWidth = 156
    const menuHeight = 236
    const x = clamp(event.clientX, 8, Math.max(8, window.innerWidth - menuWidth - 8))
    const y = clamp(event.clientY, 8, Math.max(8, window.innerHeight - menuHeight - 8))
    setMenu({ x, y })
  }

  const cardStyle = !isTauri()
    ? { opacity, transform: `translate(${offset.x}px, ${offset.y}px)` }
    : undefined

  return (
    <div
      ref={rootRef}
      className={`pin-root${menu ? ' menu-open' : ''}${clickThrough ? ' click-through' : ''}`}
      onContextMenu={onContextMenu}
    >
      <div
        className="pin-card"
        style={cardStyle}
        onPointerDown={onCardPointerDown}
        onPointerMove={onCardPointerMove}
        onPointerUp={onCardPointerUp}
        onPointerCancel={onCardPointerUp}
        onDoubleClick={resetZoom}
      >
        {imageUrl ? (
          <img
            src={imageUrl}
            alt="贴图"
            draggable={false}
            style={{ transform: `scale(${scale})` }}
            onLoad={(event) => {
              const img = event.currentTarget
              if (sizeRef.current.width <= 0 && img.naturalWidth > 0) {
                sizeRef.current = { width: img.naturalWidth, height: img.naturalHeight }
              }
            }}
          />
        ) : (
          <div className="pin-empty glass">{error ?? '正在载入贴图'}</div>
        )}

        <div
          className="pin-tools glass"
          role="toolbar"
          aria-label="贴图操作"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" className="icon-btn" aria-label="复制" title="复制 (Ctrl+C)" onClick={() => void copyPin()}>
            <ToolIcon name="copy" />
          </button>
          <button type="button" className="icon-btn" aria-label="保存" title="保存 (Ctrl+S)" onClick={() => void savePin()}>
            <ToolIcon name="save" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="鼠标穿透"
            title="鼠标穿透"
            aria-pressed={clickThrough}
            onClick={() => void toggleClickThrough()}
          >
            <ToolIcon name="through" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="识字"
            title="识字"
            onClick={() => void openPinInOcr('ocr')}
          >
            <ToolIcon name="ocr" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="翻译"
            title="翻译"
            onClick={() => void openPinInOcr('translate')}
          >
            <ToolIcon name="translate" />
          </button>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭 (Esc)" onClick={() => void closePin()}>
            <ToolIcon name="close" />
          </button>
        </div>

        {badge && <div className="opacity-badge glass">{badge}</div>}
      </div>

      {menu && (
        <div
          className="pin-menu glass"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button type="button" role="menuitem" onClick={() => void copyPin()}>复制图像</button>
          <button type="button" role="menuitem" onClick={() => void savePin()}>保存为 PNG</button>
          <button type="button" role="menuitem" onClick={() => void toggleClickThrough()}>
            {clickThrough ? '关闭鼠标穿透' : '开启鼠标穿透'}
          </button>
          <span className="pin-menu-sep" />
          <button type="button" role="menuitem" onClick={() => void openPinInOcr('ocr')}>识字 (OCR)</button>
          <button type="button" role="menuitem" onClick={() => void openPinInOcr('translate')}>图像翻译</button>
          <button type="button" role="menuitem" onClick={() => { setMenu(null); resetZoom() }}>重置缩放 (100%)</button>
          <span className="pin-menu-sep" />
          <button type="button" role="menuitem" className="danger" onClick={() => void closePin()}>关闭贴图</button>
        </div>
      )}

      {toast && <div className="toast glass">{toast}</div>}
    </div>
  )
}
