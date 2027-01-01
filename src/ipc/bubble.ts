import { invoke } from '@tauri-apps/api/core'
import { type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { BubbleSession, TranslatePrefill } from '../types/ipc'
import { isTauri } from './client'

export const BUBBLE_EVENTS = {
  session: 'bubble:session',
  translatePrefill: 'translate:prefill',
} as const

const PREVIEW_BUBBLE_KEY = 'snapink.preview.bubble.session'
const PREVIEW_PREFILL_KEY = 'snapink.preview.translate.prefill'
const PREVIEW_BUBBLE_CHANNEL = 'snapink-bubble-preview'
const PREVIEW_PREFILL_CHANNEL = 'snapink-translate-prefill-preview'

export async function getBubbleSession(): Promise<BubbleSession | null> {
  if (!isTauri()) {
    try {
      const raw = localStorage.getItem(PREVIEW_BUBBLE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as BubbleSession
        if (parsed && typeof parsed.sessionId === 'string') return parsed
      }
    } catch {
      // Fall through to demo session
    }
    return {
      sessionId: 'preview-bubble-demo',
      text: 'SnapInk selection translation bubble lets you translate highlighted text anywhere with zero friction.',
      x: 240,
      y: 180,
    }
  }
  try {
    const session = await invoke<BubbleSession | null>('bubble_get_session')
    if (!session || typeof session !== 'object' || typeof session.sessionId !== 'string') return null
    return session
  } catch {
    return null
  }
}

export async function closeBubble(): Promise<void> {
  if (!isTauri()) {
    location.hash = '#settings'
    return
  }
  await invoke<void>('bubble_close')
}

export async function expandBubbleToTranslate(text: string): Promise<void> {
  const payload: TranslatePrefill = { text }
  if (!isTauri()) {
    try {
      localStorage.setItem(PREVIEW_PREFILL_KEY, JSON.stringify(payload))
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel(PREVIEW_PREFILL_CHANNEL)
        channel.postMessage(payload)
        channel.close()
      }
    } catch {
      // Ignore storage errors
    }
    location.hash = '#translate'
    return
  }
  await invoke<void>('bubble_expand_to_translate', { input: payload })
}

export function subscribeBubbleSession(handler: (session: BubbleSession) => void): () => void {
  if (!isTauri()) {
    if (typeof BroadcastChannel === 'undefined') return () => {}
    const channel = new BroadcastChannel(PREVIEW_BUBBLE_CHANNEL)
    channel.onmessage = (event: MessageEvent<BubbleSession>) => {
      if (event.data && typeof event.data === 'object' && typeof event.data.sessionId === 'string') {
        handler(event.data)
      }
    }
    return () => channel.close()
  }

  let alive = true
  let unlisten: UnlistenFn | null = null
  void getCurrentWebviewWindow()
    .listen<BubbleSession>(BUBBLE_EVENTS.session, (event) => {
      if (alive && event.payload && typeof event.payload.sessionId === 'string') {
        handler(event.payload)
      }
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

export async function getTranslatePrefill(): Promise<TranslatePrefill | null> {
  if (!isTauri()) {
    try {
      const raw = localStorage.getItem(PREVIEW_PREFILL_KEY)
      if (!raw) return null
      localStorage.removeItem(PREVIEW_PREFILL_KEY)
      const parsed = JSON.parse(raw) as TranslatePrefill
      if (parsed && typeof parsed.text === 'string' && parsed.text.trim()) return parsed
    } catch {
      return null
    }
    return null
  }
  try {
    const result = await invoke<TranslatePrefill | null>('translate_get_prefill')
    if (!result || typeof result !== 'object' || typeof result.text !== 'string' || !result.text.trim()) {
      return null
    }
    return result
  } catch {
    return null
  }
}

export function subscribeTranslatePrefill(handler: (prefill: TranslatePrefill) => void): () => void {
  if (!isTauri()) {
    if (typeof BroadcastChannel === 'undefined') return () => {}
    const channel = new BroadcastChannel(PREVIEW_PREFILL_CHANNEL)
    channel.onmessage = (event: MessageEvent<TranslatePrefill>) => {
      if (event.data && typeof event.data === 'object' && typeof event.data.text === 'string' && event.data.text.trim()) {
        handler(event.data)
      }
    }
    return () => channel.close()
  }

  let alive = true
  let unlisten: UnlistenFn | null = null
  void getCurrentWebviewWindow()
    .listen<TranslatePrefill>(BUBBLE_EVENTS.translatePrefill, (event) => {
      if (alive && event.payload && typeof event.payload.text === 'string' && event.payload.text.trim()) {
        handler(event.payload)
      }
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
