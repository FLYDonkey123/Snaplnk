import { useToolOrders } from '../ipc/config'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnnotationToolbarControls } from '../components/AnnotationToolbarControls'
import { FloatingToolbar, type ToolbarOrientation } from '../components/FloatingToolbar'
import {
  applyAnnotationStatePatch,
  cycleBoardSurface,
  DEFAULT_ANNOTATION_STATE,
  SURFACE_LABELS,
  type AnnotationAction,
  type AnnotationState,
} from '../engine/annotationSession'
import {
  captureAnnotationWithInk,
  dispatchAnnotationAction,
  getAnnotationState,
  resizeAnnotationToolbar,
  saveCapturedInkFrame,
  setAnnotationMode,
  subscribeAnnotationBus,
  toggleAnnotation,
} from '../ipc/annotation'
import { errorText, isTauri } from '../ipc/client'

const RESIZE_DEBOUNCE_MS = 32

export function AnnotationToolbarView() {
  const { annotationToolOrder } = useToolOrders()
  const [state, setState] = useState<AnnotationState>(() => ({ ...DEFAULT_ANNOTATION_STATE }))
  const [orientation, setOrientation] = useState<ToolbarOrientation>('horizontal')
  const [capturing, setCapturing] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef(state)
  stateRef.current = state
  const toastTimerRef = useRef<number | null>(null)
  const resizeTimerRef = useRef<number | null>(null)
  const lastSizeRef = useRef<{ width: number; height: number } | null>(null)

  const standalone = isTauri()

  function notify(message: string) {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, 2200)
  }

  const scheduleToolbarResize = useCallback((immediate = false) => {
    if (!standalone) return
    const flush = () => {
      resizeTimerRef.current = null
      const el = contentRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const width = Math.ceil(rect.width)
      const height = Math.ceil(rect.height)
      if (width <= 0 || height <= 0) return
      const prev = lastSizeRef.current
      if (prev && prev.width === width && prev.height === height) return
      lastSizeRef.current = { width, height }
      void resizeAnnotationToolbar({ width, height }).catch(() => {
        if (lastSizeRef.current?.width === width && lastSizeRef.current?.height === height) {
          lastSizeRef.current = null
        }
      })
    }

    if (resizeTimerRef.current !== null) {
      window.clearTimeout(resizeTimerRef.current)
      resizeTimerRef.current = null
    }
    if (immediate) {
      flush()
    } else {
      resizeTimerRef.current = window.setTimeout(flush, RESIZE_DEBOUNCE_MS)
    }
  }, [standalone])

  useEffect(() => {
    if (!standalone) return
    const el = contentRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => scheduleToolbarResize(false))
    observer.observe(el)
    scheduleToolbarResize(true)
    return () => {
      observer.disconnect()
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
    }
  }, [standalone, scheduleToolbarResize])

  useLayoutEffect(() => {
    if (!standalone) return
    const raf = window.requestAnimationFrame(() => scheduleToolbarResize(true))
    return () => window.cancelAnimationFrame(raf)
  }, [standalone, orientation, state.mode, state.surface, scheduleToolbarResize])

  useEffect(() => {
    let alive = true
    const unsubscribe = subscribeAnnotationBus({
      onMode: (mode) => {
        if (!alive) return
        setState((prev) => ({ ...prev, mode }))
      },
      onState: (patch) => {
        if (!alive) return
        setState((prev) => applyAnnotationStatePatch(prev, patch))
      },
    })

    void getAnnotationState().then((initial) => {
      if (!alive || !initial) return
      setState((prev) => applyAnnotationStatePatch(prev, initial))
    })
    void dispatchAnnotationAction({ type: 'syncRequest' })

    return () => {
      alive = false
      unsubscribe()
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  async function handleToggleMode() {
    const previous = stateRef.current.mode
    const nextMode = previous === 'draw' ? 'passthrough' : 'draw'
    setState((prev) => ({ ...prev, mode: nextMode }))
    try {
      await setAnnotationMode(nextMode)
    } catch (error) {
      setState((prev) => ({ ...prev, mode: previous }))
      notify(errorText(error))
    }
  }

  function handleAction(action: AnnotationAction) {
    setState((prev) => {
      switch (action.type) {
        case 'setMode':
          return { ...prev, mode: action.mode }
        case 'setTool':
          return { ...prev, tool: action.tool }
        case 'setColor':
          return { ...prev, color: action.color }
        case 'setStrokeWidth':
          return { ...prev, strokeWidth: action.strokeWidth }
        case 'setSurface':
          return { ...prev, surface: action.surface }
        case 'cycleSurface':
          return { ...prev, surface: cycleBoardSurface(prev.surface) }
        case 'toggleInkHidden':
          return {
            ...prev,
            inkHidden: typeof action.hidden === 'boolean' ? action.hidden : !prev.inkHidden,
          }
        default:
          return prev
      }
    })
    void dispatchAnnotationAction(action)
  }

  async function handleCaptureWithInk() {
    if (capturing) return
    if (!isTauri()) {
      notify('浏览器预览模式没有桌面截屏接口')
      return
    }
    setCapturing(true)
    try {
      const result = await captureAnnotationWithInk('file')
      if (result.path) {
        notify(`已保存 ${result.path}`)
      } else {
        try {
          const savedPath = await saveCapturedInkFrame(result)
          notify(`已保存 ${savedPath}`)
        } catch {
          notify('已截取带批注画面')
        }
      }
    } catch (error) {
      notify(errorText(error))
    } finally {
      setCapturing(false)
    }
  }

  async function handleExit() {
    if (!isTauri()) {
      notify('浏览器预览模式无法关闭独立批注窗口')
      return
    }
    try {
      await toggleAnnotation()
    } catch (error) {
      notify(errorText(error))
    }
  }

  const isDraw = state.mode === 'draw'
  const tipText = isDraw
    ? `批注模式 · Esc 清屏 / Ctrl+Z 撤销 · ${SURFACE_LABELS[state.surface]}`
    : `穿透模式 · 点击穿透至桌面 · ${SURFACE_LABELS[state.surface]}`

  const toolbarBody = (
    <>
      <FloatingToolbar
        storageKey="annotation"
        windowDrag={standalone}
        onOrientationChange={setOrientation}
      >
        <AnnotationToolbarControls
          order={annotationToolOrder}
          state={state}
          busyCapture={capturing}
          onToggleMode={() => void handleToggleMode()}
          onAction={handleAction}
          onCaptureWithInk={() => void handleCaptureWithInk()}
          onExit={() => void handleExit()}
        />
      </FloatingToolbar>

      {orientation === 'horizontal' && (
        <div className={`toolbar-mode-tip glass${standalone ? '' : ' floating-tip'}`}>
          <span className={`status-dot ${state.mode}`} aria-hidden="true" />
          <span>{tipText}</span>
        </div>
      )}
    </>
  )

  return (
    <div
      className={`annotation-toolbar-shell${standalone ? ' window-mode' : ''}`}
      data-orientation={orientation}
      onContextMenu={(event) => event.preventDefault()}
    >
      {standalone ? (
        <div ref={contentRef} className="annotation-toolbar-content" style={{ maxWidth: screen.availWidth }}>
          {toolbarBody}
        </div>
      ) : (
        toolbarBody
      )}

      {toast && <div className="toast glass">{toast}</div>}
    </div>
  )
}
