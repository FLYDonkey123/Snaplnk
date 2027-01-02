import { useToolOrders } from '../ipc/config'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AnnotationToolbarControls } from '../components/AnnotationToolbarControls'
import { FloatingToolbar } from '../components/FloatingToolbar'
import { VectorCanvas } from '../components/VectorCanvas'
import { AnnotationEngine, stepStrokeWidth, type Shape } from '../engine/annotationEngine'
import {
  ANNOTATION_DRAW_TOOLS,
  applyAnnotationAction,
  applyAnnotationStatePatch,
  DEFAULT_ANNOTATION_STATE,
  handleAnnotationKey,
  SURFACE_LABELS,
  withEngineSnapshot,
  type AnnotationAction,
  type AnnotationState,
} from '../engine/annotationSession'
import {
  captureAnnotationWithInk,
  getAnnotationState,
  publishAnnotationState,
  saveCapturedInkFrame,
  setAnnotationMode,
  subscribeAnnotationBus,
  toggleAnnotation,
} from '../ipc/annotation'
import { errorText, isTauri } from '../ipc/client'
import type { Rect } from '../types/ipc'

function viewportSize(): { width: number; height: number } {
  return {
    width: Math.max(1, window.innerWidth),
    height: Math.max(1, window.innerHeight),
  }
}

export function AnnotationView() {
  const { annotationToolOrder } = useToolOrders()
  const engineRef = useRef<AnnotationEngine | null>(null)
  if (!engineRef.current) engineRef.current = new AnnotationEngine()
  const engine = engineRef.current
  const revision = useSyncExternalStore(engine.subscribe, engine.getRevision, engine.getRevision)

  const [viewport, setViewport] = useState(viewportSize)
  const [state, setState] = useState<AnnotationState>(() => ({ ...DEFAULT_ANNOTATION_STATE }))
  const [selectedShapeId, setSelectedShapeId] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [capturing, setCapturing] = useState(false)

  const stateRef = useRef(state)
  stateRef.current = state
  const selectedShapeIdRef = useRef(selectedShapeId)
  selectedShapeIdRef.current = selectedShapeId
  const toastTimerRef = useRef<number | null>(null)

  function notify(message: string) {
    setToast(message)
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current === message ? null : current))
      toastTimerRef.current = null
    }, 2200)
  }

  const region = useMemo<Rect>(
    () => ({ x: 0, y: 0, width: viewport.width, height: viewport.height }),
    [viewport.width, viewport.height],
  )

  useEffect(() => {
    engine.bounds = region
  }, [engine, region])

  useEffect(() => {
    const onResize = () => setViewport(viewportSize())
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  function sameState(a: AnnotationState, b: AnnotationState): boolean {
    return (
      a.active === b.active &&
      a.mode === b.mode &&
      a.tool === b.tool &&
      a.color === b.color &&
      a.strokeWidth === b.strokeWidth &&
      a.surface === b.surface &&
      a.inkHidden === b.inkHidden &&
      a.canUndo === b.canUndo &&
      a.canRedo === b.canRedo &&
      a.shapeCount === b.shapeCount
    )
  }

  function commitState(next: AnnotationState, broadcast = true) {
    if (sameState(stateRef.current, next)) return
    stateRef.current = next
    setState(next)
    if (broadcast) void publishAnnotationState(next)
  }

  function runAction(action: AnnotationAction, authoritativeState = false) {
    if (action.type === 'syncRequest') {
      void publishAnnotationState(withEngineSnapshot(stateRef.current, engine))
      return
    }
    if (action.type === 'setMode' && action.mode === 'passthrough') {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      setSelectedShapeId(null)
    }
    if (action.type === 'setTool' && action.tool !== 'select') {
      setSelectedShapeId(null)
    }
    if (action.type === 'clear') {
      setSelectedShapeId(null)
    }
    if (action.type === 'setColor' && selectedShapeIdRef.current) {
      engine.updateStyle(selectedShapeIdRef.current, { color: action.color })
    }
    if (action.type === 'setStrokeWidth' && selectedShapeIdRef.current) {
      engine.updateStyle(selectedShapeIdRef.current, { width: action.strokeWidth })
    }
    const { state: next, toast: nextToast } = applyAnnotationAction(
      stateRef.current,
      action,
      engine,
      { authoritativeState },
    )
    commitState(next, true)
    if (nextToast) notify(nextToast)
  }

  function handleSelectShape(shape: Shape | null) {
    setSelectedShapeId(shape?.id ?? null)
    if (!shape || !('style' in shape)) return
    const next = withEngineSnapshot(
      { ...stateRef.current, color: shape.style.color, strokeWidth: shape.style.width },
      engine,
    )
    commitState(next, true)
  }

  useEffect(() => {
    const synced = withEngineSnapshot(stateRef.current, engine)
    if (
      synced.canUndo !== stateRef.current.canUndo ||
      synced.canRedo !== stateRef.current.canRedo ||
      synced.shapeCount !== stateRef.current.shapeCount
    ) {
      commitState(synced, true)
    }
  }, [revision, engine])

  useEffect(() => {
    let alive = true
    const unsubscribe = subscribeAnnotationBus({
      onMode: (mode) => {
        if (!alive) return
        if (mode === 'passthrough') {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
          setSelectedShapeId(null)
        }
        const next = withEngineSnapshot({ ...stateRef.current, mode }, engine)
        commitState(next, false)
        notify(mode === 'draw' ? '批注模式 · 1–9、0 切工具 / Esc 清屏 / Ctrl+Z 撤销' : '穿透模式 · 鼠标穿透桌面')
      },
      onState: (patch) => {
        if (!alive) return
        const prev = stateRef.current
        if (patch.active === false && prev.active) {
          engine.reset()
          setSelectedShapeId(null)
        }
        const merged = withEngineSnapshot(applyAnnotationStatePatch(prev, patch), engine)
        commitState(merged, false)
        if (merged.active) {
          if (merged.surface !== prev.surface) notify(`已切换至${SURFACE_LABELS[merged.surface]}`)
          else if (merged.inkHidden !== prev.inkHidden) notify(merged.inkHidden ? '已隐藏笔迹' : '已显示笔迹')
        }
      },
      onAction: (action) => {
        if (!alive) return
        runAction(action, isTauri())
      },
    })

    void getAnnotationState().then((initial) => {
      if (!alive) return
      const next = withEngineSnapshot(
        initial ? applyAnnotationStatePatch(stateRef.current, initial) : stateRef.current,
        engine,
      )
      commitState(next, true)
    })

    return () => {
      alive = false
      unsubscribe()
    }
  }, [engine])

  // Hard rule: ONLY listen for keyboard shortcuts and wheel brush sizing in draw mode.
  // In passthrough mode, NEVER intercept any key or wheel event (100% passthrough).
  useEffect(() => {
    if (state.mode !== 'draw') return
    const onKeyDown = (event: KeyboardEvent) => {
      const typing =
        document.activeElement instanceof HTMLTextAreaElement ||
        document.activeElement instanceof HTMLInputElement ||
        (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
      const result = handleAnnotationKey(
        event,
        stateRef.current.mode,
        engine,
        typing,
        selectedShapeIdRef.current,
        annotationToolOrder,
      )
      if (!result.handled) return
      event.preventDefault()

      if (result.kind === 'tool' && result.tool) {
        if (result.tool !== 'select') setSelectedShapeId(null)
        const next = withEngineSnapshot({ ...stateRef.current, tool: result.tool }, engine)
        commitState(next, true)
        const meta = ANNOTATION_DRAW_TOOLS.find((item) => item.id === result.tool)
        if (meta) notify(`已切换：${meta.label}`)
        return
      }

      if (result.kind === 'deleteSelected') {
        setSelectedShapeId(null)
        const synced = withEngineSnapshot(stateRef.current, engine)
        commitState(synced, true)
        if (result.changed) notify('已删除选中图元 · Ctrl+Z 可撤销')
        return
      }

      const synced = withEngineSnapshot(stateRef.current, engine)
      commitState(synced, true)
      if (result.kind === 'clear') {
        setSelectedShapeId(null)
        notify(result.changed ? '已清屏 · Ctrl+Z 可撤销' : '画布已为空')
      }
    }

    const onWheel = (event: WheelEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.float-bar, .vector-text')) return
      event.preventDefault()
      const prevWidth = stateRef.current.strokeWidth
      const nextWidth = stepStrokeWidth(prevWidth, event.deltaY, 1, 24)
      if (nextWidth === prevWidth) return
      if (selectedShapeIdRef.current) {
        engine.updateStyle(selectedShapeIdRef.current, { width: nextWidth })
      }
      const next = withEngineSnapshot({ ...stateRef.current, strokeWidth: nextWidth }, engine)
      commitState(next, true)
      notify(`笔刷粗细 ${nextWidth}px`)
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('wheel', onWheel)
    }
  }, [state.mode, engine, annotationToolOrder])

  async function handlePreviewToggleMode() {
    const nextMode = stateRef.current.mode === 'draw' ? 'passthrough' : 'draw'
    runAction({ type: 'setMode', mode: nextMode })
    try {
      await setAnnotationMode(nextMode)
    } catch (error) {
      notify(errorText(error))
    }
  }

  async function handlePreviewCapture() {
    if (!isTauri()) {
      notify('浏览器预览：已准备带批注截屏（桌面端调用 annotation_capture_with_ink）')
      return
    }
    if (capturing) return
    setCapturing(true)
    try {
      const result = await captureAnnotationWithInk('file')
      const path = result.path ?? await saveCapturedInkFrame(result)
      notify(`已保存带批注截图 ${path}`)
    } catch (error) {
      notify(errorText(error))
    } finally {
      setCapturing(false)
    }
  }

  async function handlePreviewExit() {
    if (!isTauri()) {
      notify('浏览器预览：退出批注将在桌面端关闭批注层与工具栏')
      return
    }
    try {
      await toggleAnnotation()
    } catch (error) {
      notify(errorText(error))
    }
  }

  const isPassthrough = state.mode === 'passthrough'
  const previewMode = !isTauri()

  return (
    <>
      <div
        className={`annotation-root${isPassthrough ? ' is-passthrough' : ''}`}
        onContextMenu={(event) => event.preventDefault()}
      >
        {previewMode && (
          <div className="annotation-preview-bg" aria-hidden="true">
            <div className="annotation-preview-card glass">
              <small>瞬墨 · SnapInk 实时批注 Pro 预览</small>
              <h2>Epic Pen 桌面批注画板</h2>
              <p>
                当前模式：{isPassthrough ? '穿透模式（100% 穿透，不拦截按键）' : '批注模式（1–9、0 盲切工具 · Shift 正形 · 滚轮调粗细 · Esc 清屏）'} · 背景：{SURFACE_LABELS[state.surface]}
              </p>
            </div>
          </div>
        )}

        <div className="annotation-surface" data-surface={state.surface} />

        <div className={`annotation-canvas-wrap${state.inkHidden ? ' is-hidden' : ''}`}>
          <VectorCanvas
            laserEnabled={!isPassthrough && !state.inkHidden}
            engine={engine}
            tool={state.tool}
            color={state.color}
            strokeWidth={state.strokeWidth}
            region={region}
            base={null}
            selectedId={selectedShapeId}
            onSelectShape={handleSelectShape}
          />
        </div>

        {state.mode === 'draw' && state.inkHidden && (
          <div className="annotation-mode-badge glass">
            <span className="status-dot draw" />
            <span>笔迹已隐藏 · 点击工具栏眼睛图标恢复显示</span>
          </div>
        )}

        {toast && <div className="toast glass">{toast}</div>}
      </div>

      {previewMode && (
        <FloatingToolbar storageKey="annotation-preview">
          <AnnotationToolbarControls
            order={annotationToolOrder}
            state={state}
            busyCapture={capturing}
            onToggleMode={() => void handlePreviewToggleMode()}
            onAction={runAction}
            onCaptureWithInk={() => void handlePreviewCapture()}
            onExit={() => void handlePreviewExit()}
          />
        </FloatingToolbar>
      )}

      <span hidden>{revision}</span>
    </>
  )
}
