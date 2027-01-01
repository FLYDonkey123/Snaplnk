import type {
  CaptureSource,
  HistoryItem,
  HistorySource,
  LoadedFrameResult,
  Rect,
  ScrollCaptureSession,
  ScrollCaptureStepResult,
  Target,
} from '../types/ipc'
import { call, isTauri } from './client'

interface PreviewScrollSession {
  rect: Rect
  framesCount: number
  totalHeight: number
  maxFrames: number
}

const previewScrollSessions = new Map<string, PreviewScrollSession>()

let previewHistory: HistoryItem[] = [
  {
    id: 'preview-hist-1',
    createdAt: Date.now() - 45_000,
    width: 1280,
    height: 800,
    sizeBytes: 184_320,
    source: 'capture',
  },
  {
    id: 'preview-hist-2',
    createdAt: Date.now() - 8 * 60_000,
    width: 820,
    height: 1640,
    sizeBytes: 312_900,
    source: 'scroll',
  },
]

export function normalizePhysicalRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  }
}

export async function detectControlAt(x: number, y: number): Promise<Target | null> {
  if (!isTauri()) return null
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  try {
    return await call('capture_detect_control_at', {
      x: Math.round(x),
      y: Math.round(y),
    })
  } catch {
    return null
  }
}

function normalizeHistorySource(source: unknown): HistorySource {
  if (source === 'capture' || source === 'scroll' || source === 'pin' || source === 'ink') {
    return source
  }
  return 'capture'
}

export function normalizeHistoryItem(raw: HistoryItem): HistoryItem {
  return {
    id: String(raw.id),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    width: Math.max(1, Math.round(raw.width)),
    height: Math.max(1, Math.round(raw.height)),
    sizeBytes: Math.max(0, Math.round(raw.sizeBytes)),
    source: normalizeHistorySource(raw.source),
  }
}

export async function listCaptureHistory(): Promise<HistoryItem[]> {
  if (!isTauri()) return [...previewHistory]
  const list = await call('history_list')
  return Array.isArray(list) ? list.map(normalizeHistoryItem) : []
}

export async function loadHistoryFrame(id: string, source: CaptureSource): Promise<LoadedFrameResult> {
  if (!isTauri()) {
    const found = previewHistory.find((item) => item.id === id)
    if (!found) throw new Error('历史记录不存在')
    return {
      frameId: `preview-history:${found.id}`,
      width: found.width,
      height: found.height,
    }
  }
  return await call('history_load_frame', { id, source })
}

export async function deleteHistoryItem(id: string): Promise<void> {
  if (!isTauri()) {
    previewHistory = previewHistory.filter((item) => item.id !== id)
    return
  }
  await call('history_delete', { id })
}

export async function clearCaptureHistory(): Promise<void> {
  if (!isTauri()) {
    previewHistory = []
    return
  }
  await call('history_clear')
}

export async function startScrollCapture(rect: Rect, source: CaptureSource): Promise<ScrollCaptureSession> {
  const normalized = normalizePhysicalRect(rect)
  if (!isTauri()) {
    const sessionId = `preview-scroll-${Date.now().toString(36)}`
    previewScrollSessions.set(sessionId, {
      rect: normalized,
      framesCount: 1,
      totalHeight: normalized.height,
      maxFrames: 4,
    })
    return { sessionId }
  }
  return await call('scroll_capture_start', { rect: normalized, source })
}

export async function stepScrollCapture(
  sessionId: string,
  wheelDelta?: number,
): Promise<ScrollCaptureStepResult> {
  if (!isTauri()) {
    const session = previewScrollSessions.get(sessionId)
    if (!session) throw new Error('滚动截屏会话已结束')
    session.framesCount += 1
    session.totalHeight += Math.round(session.rect.height * 0.65)
    const finished = session.framesCount >= session.maxFrames
    return {
      sessionId,
      framesCount: session.framesCount,
      totalHeight: session.totalHeight,
      finished,
      frameId: finished ? `preview-scroll-result:${sessionId}` : null,
    }
  }
  return await call(
    'scroll_capture_step',
    typeof wheelDelta === 'number' ? { sessionId, wheelDelta } : { sessionId },
  )
}

export async function finishScrollCapture(sessionId: string): Promise<LoadedFrameResult> {
  if (!isTauri()) {
    const session = previewScrollSessions.get(sessionId)
    previewScrollSessions.delete(sessionId)
    const width = session?.rect.width ?? 640
    const height = session?.totalHeight ?? 1400
    const id = `preview-scroll-${Date.now().toString(36)}`
    previewHistory = [
      { id, createdAt: Date.now(), width, height, sizeBytes: width * height * 2, source: 'scroll' },
      ...previewHistory,
    ]
    return {
      frameId: `preview-scroll-result:${id}`,
      width,
      height,
    }
  }
  return await call('scroll_capture_finish', { sessionId })
}

export async function cancelScrollCapture(sessionId: string): Promise<void> {
  if (!isTauri()) {
    previewScrollSessions.delete(sessionId)
    return
  }
  await call('scroll_capture_cancel', { sessionId })
}
