import {
  ANNOTATION_COLORS,
  type AnnotationDrawTool,
  ANNOTATION_WIDTHS,
  SURFACE_LABELS,
  type AnnotationAction,
  type AnnotationState,
} from '../engine/annotationSession'
import { orderedTools } from '../engine/configModel'
import { ToolIcon } from './icons'

export function AnnotationToolbarControls({
  state,
  order,
  busyCapture = false,
  onToggleMode,
  onAction,
  onCaptureWithInk,
  onExit,
}: {
  state: AnnotationState
  order: readonly AnnotationDrawTool[]
  busyCapture?: boolean
  onToggleMode: () => void
  onAction: (action: AnnotationAction) => void
  onCaptureWithInk: () => void
  onExit: () => void
}) {
  const isDraw = state.mode === 'draw'
  const surfaceLabel = SURFACE_LABELS[state.surface]

  return (
    <>
      <div className="toolbar-group">
        <button
          type="button"
          className={`mode-toggle ${isDraw ? 'is-draw' : 'is-passthrough'}`}
          aria-label={isDraw ? '切换为穿透模式' : '切换为批注模式'}
          title={isDraw ? '当前：批注模式（点击切换穿透 · Esc 清屏 / Ctrl+Z 撤销）' : '当前：穿透模式（点击切换批注）'}
          aria-pressed={isDraw}
          onClick={onToggleMode}
        >
          <span className={`status-dot ${state.mode}`} aria-hidden="true" />
          <span className="mode-toggle-label">{isDraw ? '批注' : '穿透'}</span>
        </button>

        <span className="bar-sep" />

        {orderedTools(order).map((item) => (
          <button
            key={item.id}
            type="button"
            className="icon-btn"
            aria-label={item.label}
            title={item.keyHint ? `${item.label} (${item.keyHint})` : item.label}
            aria-pressed={state.tool === item.id}
            onClick={() => onAction({ type: 'setTool', tool: item.id })}
          >
            <ToolIcon name={item.id} />
          </button>
        ))}

      </div>
      <div className="toolbar-group">
        <span className="bar-sep" />

        <div className="swatches" role="group" aria-label="画笔颜色">
          {ANNOTATION_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              className="swatch"
              style={{ background: swatch }}
              aria-label={`颜色 ${swatch}`}
              title={swatch}
              aria-pressed={state.color.toLowerCase() === swatch.toLowerCase()}
              onClick={() => onAction({ type: 'setColor', color: swatch })}
            />
          ))}
          <input
            className="color-input"
            type="color"
            value={state.color}
            aria-label="自定义色盘"
            title="自定义色盘"
            onChange={(event) => onAction({ type: 'setColor', color: event.target.value })}
          />
        </div>

        <div className="widths" role="group" aria-label="线宽" title="批注模式下滚轮可微调笔刷粗细">
          {ANNOTATION_WIDTHS.map((item) => (
            <button
              key={item.value}
              type="button"
              className="width-btn"
              aria-label={`线宽 ${item.label}`}
              title={`线宽：${item.label}`}
              aria-pressed={state.strokeWidth === item.value}
              onClick={() => onAction({ type: 'setStrokeWidth', strokeWidth: item.value })}
            >
              <i style={{ width: Math.min(12, item.value + 1), height: Math.min(12, item.value + 1) }} />
            </button>
          ))}
          <span className="width-readout">{state.strokeWidth}</span>
        </div>

        <span className="bar-sep" />

        <button
          type="button"
          className="icon-btn"
          aria-label="撤销"
          title="撤销 (Ctrl+Z)"
          disabled={!state.canUndo}
          onClick={() => onAction({ type: 'undo' })}
        >
          <ToolIcon name="undo" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="重做"
          title="重做 (Ctrl+Y)"
          disabled={!state.canRedo}
          onClick={() => onAction({ type: 'redo' })}
        >
          <ToolIcon name="redo" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="一键清屏"
          title="一键清屏 (Esc，可 Ctrl+Z 恢复)"
          disabled={state.shapeCount === 0}
          onClick={() => onAction({ type: 'clear' })}
        >
          <ToolIcon name="clear" />
        </button>

        <span className="bar-sep" />

        <button
          type="button"
          className="icon-btn"
          aria-label={state.inkHidden ? '显示笔迹' : '隐藏笔迹'}
          title={state.inkHidden ? '显示笔迹' : '隐藏笔迹'}
          aria-pressed={state.inkHidden}
          onClick={() => onAction({ type: 'toggleInkHidden' })}
        >
          <ToolIcon name={state.inkHidden ? 'eye-off' : 'eye'} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={`画板背景：${surfaceLabel}`}
          title={`背景模式：${surfaceLabel}（点击切换透明/白板/黑板）`}
          aria-pressed={state.surface !== 'transparent'}
          onClick={() => onAction({ type: 'cycleSurface' })}
        >
          <ToolIcon name="board" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="带批注截屏保存"
          title="带批注截屏保存"
          disabled={busyCapture}
          onClick={onCaptureWithInk}
        >
          <ToolIcon name="camera" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="退出批注"
          title="退出屏幕批注"
          onClick={onExit}
        >
          <ToolIcon name="close" />
        </button>
      </div>
    </>
  )
}
