import { invoke } from '@tauri-apps/api/core'
import { type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { getTraditionalPreset, isTraditionalEngineId } from '../engine/configModel'
import { languageLabel } from '../engine/translateSession'
import type { StreamChunk, TextTranslation } from '../types/ipc'
import { isTauri } from './client'

export const TRANSLATION_CHUNK_EVENT = 'translation:chunk'

export interface TranslateStreamRequest extends TextTranslation {
  systemPrompt?: string
}

const previewListeners = new Set<(chunk: StreamChunk) => void>()
const previewControllers = new Map<string, AbortController>()

function emitPreviewChunk(chunk: StreamChunk): void {
  for (const listener of previewListeners) listener(chunk)
}

export async function startTranslateStream(request: TranslateStreamRequest): Promise<void> {
  const targetId = request.engineId || request.providerId || ''
  if (!isTauri()) {
    const controller = new AbortController()
    previewControllers.set(request.requestId, controller)
    const isTraditional = isTraditionalEngineId(targetId)
    const engineLabel = isTraditional
      ? getTraditionalPreset(targetId)?.label ?? targetId
      : '大模型预览'
    const sample = `【${engineLabel} · ${languageLabel(request.targetLanguage)}】\n${request.text.trim()}`
    const tokens = Array.from(sample)
    void (async () => {
      try {
        if (isTraditional) {
          await new Promise((resolve) => window.setTimeout(resolve, 75))
          if (controller.signal.aborted) return
          emitPreviewChunk({
            requestId: request.requestId,
            delta: sample,
            done: true,
            error: null,
          })
          return
        }
        for (let index = 0; index < tokens.length; index += 3) {
          if (controller.signal.aborted) return
          await new Promise((resolve) => window.setTimeout(resolve, 26))
          if (controller.signal.aborted) return
          const delta = tokens.slice(index, index + 3).join('')
          emitPreviewChunk({
            requestId: request.requestId,
            delta,
            done: false,
            error: null,
          })
        }
        if (!controller.signal.aborted) {
          emitPreviewChunk({
            requestId: request.requestId,
            delta: '',
            done: true,
            error: null,
          })
        }
      } finally {
        previewControllers.delete(request.requestId)
      }
    })()
    return
  }

  const payload: TranslateStreamRequest = {
    requestId: request.requestId,
    ...(request.providerId ? { providerId: request.providerId } : {}),
    ...(request.engineId ? { engineId: request.engineId } : {}),
    text: request.text,
    targetLanguage: request.targetLanguage,
  }
  if (request.systemPrompt && request.systemPrompt.trim()) {
    payload.systemPrompt = request.systemPrompt.trim()
  }
  await invoke<void>('llm_translate_stream', { input: payload })
}

export async function cancelTranslateStream(requestId: string): Promise<void> {
  const controller = previewControllers.get(requestId)
  if (controller) {
    controller.abort()
    previewControllers.delete(requestId)
  }
  if (!isTauri()) return
  try {
    await invoke<void>('llm_cancel_stream', { input: { requestId } })
  } catch {
    // Optional backend cancel hook; frontend activeRequestId already drops late chunks
  }
}

/**
 * Window-scoped subscription for `translation:chunk` with leak-proof unmount cleanup.
 */
export function subscribeTranslationChunks(handler: (chunk: StreamChunk) => void): () => void {
  if (!isTauri()) {
    previewListeners.add(handler)
    return () => {
      previewListeners.delete(handler)
    }
  }

  let alive = true
  let unlisten: UnlistenFn | null = null

  void getCurrentWebviewWindow()
    .listen<StreamChunk>(TRANSLATION_CHUNK_EVENT, (event) => {
      if (alive && event.payload) handler(event.payload)
    })
    .then((off) => {
      if (!alive) {
        off()
        return
      }
      unlisten = off
    })
    .catch(() => {})

  return () => {
    alive = false
    if (unlisten) {
      unlisten()
      unlisten = null
    }
  }
}
