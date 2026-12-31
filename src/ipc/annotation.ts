import { invoke } from '@tauri-apps/api/core'
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import {
  applyAnnotationStatePatch,
  DEFAULT_ANNOTATION_STATE,
  type AnnotationAction,
  type AnnotationState,
  type AnnotationStatePatch,
} from '../engine/annotationSession'
import type { AnnotationMode, Frame, ModeChange } from '../types/ipc'
import { call, isTauri } from './client'

export type InkCaptureTarget = 'frame' | 'clipboard' | 'file'

export interface InkCaptureResult extends Frame {
  path?: string
}

export interface ToolbarResizeInput {
  width: number
  height: number
  x?: number
  y?: number
}

export const ANNOTATION_EVENTS = {
  mode: 'annotation:mode',
  state: 'annotation:state',
  action: 'annotation:action',
} as const

const CHANNEL_NAME = 'snapink-annotation'
const STORAGE_KEY = 'snapink.annotation.state'

interface BridgeEnvelope {
  channel: 'action' | 'state' | 'mode'
  sender: string
  payload: unknown
}

const SENDER_ID = `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function postBroadcast(envelope: BridgeEnvelope): void {
  if (typeof BroadcastChannel === 'undefined') return
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME)
    channel.postMessage(envelope)
    channel.close()
  } catch {
    // Ignore unsupported environments
  }
}

export function saveCachedAnnotationState(state: AnnotationState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore quota/storage errors
  }
}

export function readCachedAnnotationState(): AnnotationState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_ANNOTATION_STATE }
    const parsed = JSON.parse(raw) as Partial<AnnotationState>
    return applyAnnotationStatePatch(DEFAULT_ANNOTATION_STATE, parsed)
  } catch {
    return { ...DEFAULT_ANNOTATION_STATE }
  }
}

export async function toggleAnnotation(): Promise<boolean> {
  if (!isTauri()) return false
  return await call('annotation_toggle')
}

export async function setAnnotationMode(mode: AnnotationMode): Promise<void> {
  if (!isTauri()) {
    postBroadcast({ channel: 'mode', sender: SENDER_ID, payload: { mode } satisfies ModeChange })
    return
  }
  await call('annotation_set_mode', { mode })
}

export async function captureAnnotationWithInk(target?: InkCaptureTarget): Promise<InkCaptureResult> {
  if (!isTauri()) throw new Error('当前环境没有桌面截屏接口')
  if (target) {
    return await invoke<InkCaptureResult>('annotation_capture_with_ink', { input: { target } })
  }
  return await call('annotation_capture_with_ink')
}

export async function resizeAnnotationToolbar(input: ToolbarResizeInput): Promise<void> {
  if (!isTauri()) return
  const width = Math.ceil(input.width)
  const height = Math.ceil(input.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
  const payload: ToolbarResizeInput = { width, height }
  if (typeof input.x === 'number' && Number.isFinite(input.x)) payload.x = Math.round(input.x)
  if (typeof input.y === 'number' && Number.isFinite(input.y)) payload.y = Math.round(input.y)
  await invoke<void>('annotation_resize_toolbar', { input: payload })
}

export async function saveCapturedInkFrame(frame: Frame): Promise<string> {
  return await call('capture_save_file', {
    selection: {
      frameId: frame.frameId,
      region: { x: 0, y: 0, width: frame.bounds.width, height: frame.bounds.height },
    },
    format: 'png',
  })
}

export async function getAnnotationState(): Promise<AnnotationStatePatch | null> {
  if (!isTauri()) return readCachedAnnotationState()
  try {
    const result = await invoke<AnnotationStatePatch>('annotation_get_state')
    return result && typeof result === 'object' ? result : null
  } catch {
    return readCachedAnnotationState()
  }
}

export async function dispatchAnnotationAction(action: AnnotationAction): Promise<void> {
  if (!isTauri()) {
    postBroadcast({ channel: 'action', sender: SENDER_ID, payload: action })
    return
  }
  try {
    await invoke<void>('annotation_dispatch_action', { input: action })
    return
  } catch {
    // Fallback to Tauri event emission when backend relay command is not registered
  }
  try {
    await emit(ANNOTATION_EVENTS.action, action)
    return
  } catch {
    // Fallback to same-origin BroadcastChannel when event emit permission is restricted
  }
  postBroadcast({ channel: 'action', sender: SENDER_ID, payload: action })
}

export async function publishAnnotationState(state: AnnotationState): Promise<void> {
  saveCachedAnnotationState(state)
  if (!isTauri()) {
    postBroadcast({ channel: 'state', sender: SENDER_ID, payload: state })
    return
  }
  try {
    await emit(ANNOTATION_EVENTS.state, state)
    return
  } catch {
    // Fallback to same-origin BroadcastChannel when event emit permission is restricted
  }
  postBroadcast({ channel: 'state', sender: SENDER_ID, payload: state })
}

export interface AnnotationSubscriptionHandlers {
  onMode?: (mode: AnnotationMode) => void
  onState?: (patch: AnnotationStatePatch) => void
  onAction?: (action: AnnotationAction) => void
}

/**
 * Subscribe to cross-window annotation events with leak-proof cleanup.
 * If disposed before any async `listen()` resolves, its unlisten callback runs immediately.
 */
export function subscribeAnnotationBus(handlers: AnnotationSubscriptionHandlers): () => void {
  let alive = true
  const unlisteners: UnlistenFn[] = []

  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (event: MessageEvent<BridgeEnvelope>) => {
      if (!alive) return
      const data = event.data
      if (!data || data.sender === SENDER_ID) return
      if (data.channel === 'mode' && data.payload && typeof data.payload === 'object' && 'mode' in data.payload) {
        const mode = (data.payload as ModeChange).mode
        if (mode === 'draw' || mode === 'passthrough') handlers.onMode?.(mode)
      } else if (data.channel === 'state' && data.payload && typeof data.payload === 'object') {
        handlers.onState?.(data.payload as AnnotationStatePatch)
      } else if (data.channel === 'action' && data.payload && typeof data.payload === 'object') {
        handlers.onAction?.(data.payload as AnnotationAction)
      }
    }
    unlisteners.push(() => channel.close())
  }

  if (isTauri()) {
    const register = (promise: Promise<UnlistenFn>) => {
      void promise.then((off) => {
        if (!alive) {
          off()
          return
        }
        unlisteners.push(off)
      }).catch(() => {})
    }

    const attachGlobal = <T,>(eventName: string, callback: (payload: T) => void) => {
      register(
        listen<T>(eventName, (event) => {
          if (alive) callback(event.payload)
        }),
      )
    }

    const attachCurrentWindow = <T,>(eventName: string, callback: (payload: T) => void) => {
      register(
        getCurrentWebviewWindow().listen<T>(eventName, (event) => {
          if (alive) callback(event.payload)
        }),
      )
    }

    if (handlers.onMode) {
      attachGlobal<ModeChange>(ANNOTATION_EVENTS.mode, (payload) => {
        if (payload && (payload.mode === 'draw' || payload.mode === 'passthrough')) {
          handlers.onMode?.(payload.mode)
        }
      })
    }
    if (handlers.onState) {
      attachGlobal<AnnotationStatePatch>(ANNOTATION_EVENTS.state, (payload) => {
        if (payload && typeof payload === 'object') handlers.onState?.(payload)
      })
    }
    if (handlers.onAction) {
      attachCurrentWindow<AnnotationAction>(ANNOTATION_EVENTS.action, (payload) => {
        if (payload && typeof payload === 'object' && 'type' in payload) {
          handlers.onAction?.(payload)
        }
      })
    }
  }

  return () => {
    alive = false
    for (const off of unlisteners.splice(0)) off()
  }
}
