import { useCallback, useEffect, useRef, useState } from 'react'
import {
  clearCaptureHistory,
  deleteHistoryItem,
  listCaptureHistory,
  loadHistoryFrame,
} from '../ipc/capture'
import { errorText } from '../ipc/client'
import type { HistoryItem, HistorySource, LoadedFrameResult } from '../types/ipc'
import { ToolIcon } from './icons'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatCreatedAt(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  const date = new Date(timestamp)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

function formatSourceLabel(source: HistorySource): string {
  if (source === 'scroll') return '长截屏'
  if (source === 'ink') return '屏幕批注'
  if (source === 'pin') return '贴图'
  return '截屏'
}

export function HistoryDrawer({
  open,
  onClose,
  onSelectFrame,
  onNotify,
}: {
  open: boolean
  onClose: () => void
  onSelectFrame: (loaded: LoadedFrameResult, item: HistoryItem) => void
  onNotify?: (message: string) => void
}) {
  const [items, setItems] = useState<HistoryItem[]>([])
  const [loading, setLoading] = useState(false)
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const clearTimerRef = useRef<number | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const list = await listCaptureHistory()
      setItems(list)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) {
      setConfirmClear(false)
      return
    }
    void refresh()
  }, [open, refresh])

  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current)
    }
  }, [])

  if (!open) return null

  async function handleSelect(item: HistoryItem) {
    if (loadingId) return
    setLoadingId(item.id)
    try {
      const loaded = await loadHistoryFrame(item.id)
      onSelectFrame(loaded, item)
    } catch (err) {
      onNotify?.(errorText(err))
    } finally {
      setLoadingId(null)
    }
  }

  async function handleDelete(id: string) {
    try {
      await deleteHistoryItem(id)
      setItems((prev) => prev.filter((item) => item.id !== id))
      onNotify?.('已删除该条历史记录')
    } catch (err) {
      onNotify?.(errorText(err))
    }
  }

  async function handleClearAll() {
    if (items.length === 0) return
    if (!confirmClear) {
      setConfirmClear(true)
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current)
      clearTimerRef.current = window.setTimeout(() => {
        setConfirmClear(false)
        clearTimerRef.current = null
      }, 3500)
      return
    }
    setConfirmClear(false)
    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current)
      clearTimerRef.current = null
    }
    try {
      await clearCaptureHistory()
      setItems([])
      onNotify?.('已清空截图历史')
    } catch (err) {
      onNotify?.(errorText(err))
    }
  }

  return (
    <aside
      className="history-drawer glass"
      aria-label="截图历史"
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="history-drawer-header">
        <div className="history-drawer-title">
          <ToolIcon name="history" />
          <span>截图历史</span>
          <span className="history-count">{items.length}</span>
        </div>
        <div className="history-drawer-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label="刷新历史"
            title="刷新"
            disabled={loading}
            onClick={() => void refresh()}
          >
            <ToolIcon name="refresh" />
          </button>
          <button
            type="button"
            className={`history-clear-btn${confirmClear ? ' is-confirm' : ''}`}
            disabled={items.length === 0}
            title={confirmClear ? '再次点击确认清空全部历史' : '清空历史'}
            onClick={() => void handleClearAll()}
          >
            {confirmClear ? '确认清空' : '清空'}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭历史抽屉"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <ToolIcon name="close" />
          </button>
        </div>
      </div>

      <div className="history-drawer-body">
        {loading && items.length === 0 && <div className="history-empty">正在读取截图历史…</div>}
        {error && <div className="history-error">{error}</div>}
        {!loading && !error && items.length === 0 && (
          <div className="history-empty">
            <ToolIcon name="history" />
            <p>暂无截图历史</p>
            <small>截屏复制、保存、贴图或长截屏后会自动归档</small>
          </div>
        )}
        {items.map((item) => {
          const busy = loadingId === item.id
          return (
            <div
              key={item.id}
              className={`history-card${busy ? ' is-loading' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => void handleSelect(item)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  void handleSelect(item)
                }
              }}
            >
              <div className="history-card-main">
                <div className="history-card-top">
                  <span className="history-source-badge">{formatSourceLabel(item.source)}</span>
                  <span className="history-time">{formatCreatedAt(item.createdAt)}</span>
                </div>
                <div className="history-card-meta">
                  <span>{item.width} × {item.height}</span>
                  <span className="history-dot">·</span>
                  <span>{formatBytes(item.sizeBytes)}</span>
                </div>
                <div className="history-card-hint">
                  {busy ? '正在载入画面…' : '点击载入以重新标注 / 贴图 / OCR / 复制'}
                </div>
              </div>
              <button
                type="button"
                className="icon-btn history-delete-btn"
                aria-label="删除记录"
                title="删除"
                onClick={(event) => {
                  event.stopPropagation()
                  void handleDelete(item.id)
                }}
              >
                <ToolIcon name="clear" />
              </button>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
