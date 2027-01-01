import type { AnnotationEngine } from './annotationEngine'
import type { AnnotationMode } from '../types/ipc'

export type AnnotationBoardSurface = 'transparent' | 'whiteboard' | 'blackboard'

export type AnnotationDrawTool =
  | 'select'
  | 'pen'
  | 'laser'
  | 'highlighter'
  | 'rect'
  | 'ellipse'
  | 'line'
  | 'arrow'
  | 'text'
  | 'eraser'

export interface AnnotationState {
  active: boolean
  mode: AnnotationMode
  tool: AnnotationDrawTool
  color: string
  strokeWidth: number
  surface: AnnotationBoardSurface
  inkHidden: boolean
  canUndo: boolean
  canRedo: boolean
  shapeCount: number
}

/** Backend `annotation:state` / `annotation_get_state` may use `board` and `visible`. */
export type AnnotationStatePatch = Partial<AnnotationState> & {
  board?: AnnotationBoardSurface
  visible?: boolean
}

export type AnnotationAction =
  | { type: 'setMode'; mode: AnnotationMode }
  | { type: 'setTool'; tool: AnnotationDrawTool }
  | { type: 'setColor'; color: string }
  | { type: 'setStrokeWidth'; strokeWidth: number }
  | { type: 'setSurface'; surface: AnnotationBoardSurface }
  | { type: 'cycleSurface' }
  | { type: 'toggleInkHidden'; hidden?: boolean }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'clear' }
  | { type: 'syncRequest' }

export interface AnnotationKeyEventLike {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export interface AnnotationKeyResult {
  handled: boolean
  kind: 'clear' | 'undo' | 'redo' | 'tool' | 'deleteSelected' | null
  changed: boolean
  tool?: AnnotationDrawTool
}

export const ANNOTATION_DRAW_TOOLS: { id: AnnotationDrawTool; label: string; keyHint?: string }[] = [
  { id: 'select', label: '选择编辑', keyHint: '1' },
  { id: 'pen', label: '画笔', keyHint: '2' },
  { id: 'laser', label: '激光笔', keyHint: '3' },
  { id: 'highlighter', label: '荧光笔', keyHint: '4' },
  { id: 'rect', label: '矩形', keyHint: '5' },
  { id: 'ellipse', label: '圆形', keyHint: '6' },
  { id: 'line', label: '直线', keyHint: '7' },
  { id: 'arrow', label: '箭头', keyHint: '8' },
  { id: 'text', label: '文字' },
  { id: 'eraser', label: '橡皮擦' },
]

export const ANNOTATION_COLORS = [
  '#e81123',
  '#ff8c00',
  '#fce100',
  '#107c10',
  '#00b7c3',
  '#0078d4',
  '#1b1b1b',
  '#ffffff',
] as const

export const ANNOTATION_WIDTHS = [
  { value: 2, label: '细' },
  { value: 5, label: '中' },
  { value: 10, label: '粗' },
] as const

export const SURFACE_LABELS: Record<AnnotationBoardSurface, string> = {
  transparent: '透明桌面',
  whiteboard: '柔和白板',
  blackboard: '护眼黑板',
}

export const DEFAULT_ANNOTATION_STATE: AnnotationState = {
  active: true,
  mode: 'draw',
  tool: 'pen',
  color: '#e81123',
  strokeWidth: 5,
  surface: 'transparent',
  inkHidden: false,
  canUndo: false,
  canRedo: false,
  shapeCount: 0,
}

export function cycleBoardSurface(current: AnnotationBoardSurface): AnnotationBoardSurface {
  if (current === 'transparent') return 'whiteboard'
  if (current === 'whiteboard') return 'blackboard'
  return 'transparent'
}

export function withEngineSnapshot(state: AnnotationState, engine: AnnotationEngine): AnnotationState {
  return {
    ...state,
    canUndo: engine.canUndo(),
    canRedo: engine.canRedo(),
    shapeCount: engine.items.length,
  }
}

export function applyAnnotationStatePatch(
  state: AnnotationState,
  patch: AnnotationStatePatch,
): AnnotationState {
  const next = { ...state }
  if (typeof patch.active === 'boolean') next.active = patch.active
  if (patch.mode === 'draw' || patch.mode === 'passthrough') next.mode = patch.mode
  if (patch.tool && ANNOTATION_DRAW_TOOLS.some((item) => item.id === patch.tool)) next.tool = patch.tool
  if (typeof patch.color === 'string' && patch.color.trim()) next.color = patch.color
  if (typeof patch.strokeWidth === 'number' && Number.isFinite(patch.strokeWidth) && patch.strokeWidth > 0) {
    next.strokeWidth = patch.strokeWidth
  }
  const incomingSurface = patch.surface ?? patch.board
  if (incomingSurface === 'transparent' || incomingSurface === 'whiteboard' || incomingSurface === 'blackboard') {
    next.surface = incomingSurface
  }
  if (typeof patch.inkHidden === 'boolean') {
    next.inkHidden = patch.inkHidden
  } else if (typeof patch.visible === 'boolean') {
    next.inkHidden = !patch.visible
  }
  if (typeof patch.canUndo === 'boolean') next.canUndo = patch.canUndo
  if (typeof patch.canRedo === 'boolean') next.canRedo = patch.canRedo
  if (typeof patch.shapeCount === 'number' && Number.isFinite(patch.shapeCount) && patch.shapeCount >= 0) {
    next.shapeCount = patch.shapeCount
  }
  return next
}

export interface ApplyActionOptions {
  /**
   * When true (Tauri multi-window mode where backend `annotation:state` is authoritative
   * for `board`/`visible`), relative toggle actions (`cycleSurface`, `toggleInkHidden`
   * without explicit `hidden`) are skipped so `state` + `action` never double-flip.
   */
  authoritativeState?: boolean
}

export function applyAnnotationAction(
  state: AnnotationState,
  action: AnnotationAction,
  engine: AnnotationEngine,
  options?: ApplyActionOptions,
): { state: AnnotationState; toast: string | null } {
  const authoritativeState = Boolean(options?.authoritativeState)
  switch (action.type) {
    case 'setMode':
      return {
        state: withEngineSnapshot({ ...state, mode: action.mode }, engine),
        toast: action.mode === 'draw' ? '批注模式 · 1~8 切工具 / Esc 清屏 / Ctrl+Z 撤销' : '穿透模式 · 鼠标穿透桌面',
      }
    case 'setTool':
      return { state: withEngineSnapshot({ ...state, tool: action.tool }, engine), toast: null }
    case 'setColor':
      return { state: withEngineSnapshot({ ...state, color: action.color }, engine), toast: null }
    case 'setStrokeWidth':
      return { state: withEngineSnapshot({ ...state, strokeWidth: action.strokeWidth }, engine), toast: null }
    case 'setSurface':
      return {
        state: withEngineSnapshot({ ...state, surface: action.surface }, engine),
        toast: state.surface === action.surface ? null : `已切换至${SURFACE_LABELS[action.surface]}`,
      }
    case 'cycleSurface': {
      if (authoritativeState) {
        return { state: withEngineSnapshot(state, engine), toast: null }
      }
      const surface = cycleBoardSurface(state.surface)
      return {
        state: withEngineSnapshot({ ...state, surface }, engine),
        toast: `已切换至${SURFACE_LABELS[surface]}`,
      }
    }
    case 'toggleInkHidden': {
      if (typeof action.hidden !== 'boolean' && authoritativeState) {
        return { state: withEngineSnapshot(state, engine), toast: null }
      }
      const inkHidden = typeof action.hidden === 'boolean' ? action.hidden : !state.inkHidden
      return {
        state: withEngineSnapshot({ ...state, inkHidden }, engine),
        toast: state.inkHidden === inkHidden ? null : (inkHidden ? '已隐藏笔迹' : '已显示笔迹'),
      }
    }
    case 'undo': {
      const undone = engine.undo()
      return { state: withEngineSnapshot(state, engine), toast: undone ? null : '没有可撤销的操作' }
    }
    case 'redo': {
      const redone = engine.redo()
      return { state: withEngineSnapshot(state, engine), toast: redone ? null : '没有可重做的操作' }
    }
    case 'clear': {
      const cleared = engine.clearAll()
      return {
        state: withEngineSnapshot(state, engine),
        toast: cleared ? '已清屏 · Ctrl+Z 可撤销' : '画布已为空',
      }
    }
    case 'syncRequest':
      return { state: withEngineSnapshot(state, engine), toast: null }
  }
}

/** Match window-targeted events only when they belong to the current window label. */
export function isTargetWindowEvent(eventTargetLabel: string | null | undefined, currentWindowLabel: string): boolean {
  return eventTargetLabel === currentWindowLabel
}

/**
 * Keyboard handler strictly scoped to draw mode.
 * In passthrough mode, ALL keys (1~8, Delete, Esc, Ctrl+Z, etc.) are ignored 100%.
 */
export function handleAnnotationKey(
  event: AnnotationKeyEventLike,
  mode: AnnotationMode,
  engine: AnnotationEngine,
  typing = false,
  selectedId: string | null = null,
): AnnotationKeyResult {
  if (mode !== 'draw' || typing) {
    return { handled: false, kind: null, changed: false }
  }
  const meta = Boolean(event.ctrlKey || event.metaKey)
  const alt = Boolean(event.altKey)

  if (event.key === 'Escape') {
    return { handled: true, kind: 'clear', changed: engine.clearAll() }
  }

  if (!meta && !alt && (event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
    return { handled: true, kind: 'deleteSelected', changed: engine.removeIds([selectedId]) }
  }

  if (!meta && !alt && event.key >= '1' && event.key <= '8') {
    const idx = Number(event.key) - 1
    const picked = ANNOTATION_DRAW_TOOLS[idx]
    if (picked) {
      return { handled: true, kind: 'tool', changed: true, tool: picked.id }
    }
  }

  if (!meta) return { handled: false, kind: null, changed: false }
  const lower = event.key.toLowerCase()
  if (lower === 'z' && !event.shiftKey) {
    return { handled: true, kind: 'undo', changed: engine.undo() }
  }
  if (lower === 'y' || (lower === 'z' && event.shiftKey)) {
    return { handled: true, kind: 'redo', changed: engine.redo() }
  }
  return { handled: false, kind: null, changed: false }
}
