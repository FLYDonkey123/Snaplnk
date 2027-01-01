import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { getTraditionalPreset, isTraditionalEngineId } from '../engine/configModel'
import {
  createDefaultOcrModelInfo,
  normalizeModelState,
  normalizeOcrProfile,
  normalizeProgress,
  OCR_PROFILE_META,
  type OcrDownloadProgress,
  type OcrModelInfo,
  type OcrProfile,
  type OcrSessionPayload,
  type OcrTab,
} from '../engine/ocrSession'
import type {
  BlockTranslationRequest,
  BlockTranslationResult,
  OcrOpenResultInput,
  OcrRecognizeInput,
  OcrRecognizeResult,
  TextBlock,
  VlmImageRequest,
} from '../types/ipc'
import { isTauri } from './client'

export const OCR_EVENTS = {
  session: 'ocr:session',
  downloadProgress: 'ocr:download-progress',
  status: 'ocr:status',
} as const

export type RawOcrBlock = TextBlock

export type {
  BlockTranslationRequest,
  BlockTranslationResult,
  OcrOpenResultInput,
  OcrProfile,
  OcrRecognizeInput,
  OcrRecognizeResult,
  VlmImageRequest,
}

const PREVIEW_MODEL_KEY_PREFIX = 'snapink.preview.ocr.model.'
const PREVIEW_SESSION_KEY = 'snapink.preview.ocr.session'
const PREVIEW_OCR_CHANNEL = 'snapink-ocr-preview'

const previewDownloadAborts = new Map<OcrProfile, AbortController>()
const previewProgressListeners = new Set<(progress: OcrDownloadProgress) => void>()

function previewModelKey(profile: OcrProfile): string {
  return `${PREVIEW_MODEL_KEY_PREFIX}${profile}`
}

function readPreviewModel(profile: OcrProfile = 'mobile'): OcrModelInfo {
  const fallback = createDefaultOcrModelInfo(profile)
  try {
    const raw = localStorage.getItem(previewModelKey(profile))
    if (!raw) return fallback
    return { ...fallback, ...(JSON.parse(raw) as Partial<OcrModelInfo>), profile }
  } catch {
    return fallback
  }
}

function writePreviewModel(info: OcrModelInfo): void {
  try {
    localStorage.setItem(previewModelKey(info.profile), JSON.stringify(info))
  } catch {
    // Ignore storage errors
  }
}

function emitPreviewProgress(update: OcrDownloadProgress): void {
  for (const listener of previewProgressListeners) listener(update)
}

function normalizeModelInfo(
  raw: Partial<OcrModelInfo> | null | undefined,
  requestedProfile: OcrProfile = 'mobile',
): OcrModelInfo {
  const profile = raw?.profile ? normalizeOcrProfile(raw.profile) : requestedProfile
  const fallback = createDefaultOcrModelInfo(profile)
  if (!raw || typeof raw !== 'object') return fallback
  const state = normalizeModelState(raw.state)
  const totalBytes = typeof raw.totalBytes === 'number' ? raw.totalBytes : undefined
  return {
    profile,
    availableProfiles: Array.isArray(raw.availableProfiles) ? raw.availableProfiles : ['mobile', 'server'],
    state,
    version: raw.version ?? fallback.version,
    dir: raw.dir ?? raw.modelDir ?? null,
    modelDir: raw.modelDir ?? raw.dir ?? null,
    files: Array.isArray(raw.files) ? raw.files : [],
    downloadedBytes: typeof raw.downloadedBytes === 'number' ? raw.downloadedBytes : 0,
    totalBytes: totalBytes ?? 0,
    progress: normalizeProgress(raw.progress ?? (state === 'ready' ? 1 : 0)),
    sizeBytes: raw.sizeBytes ?? totalBytes ?? null,
    error: raw.error ?? null,
  }
}

function normalizeOcrResponse(
  raw: OcrRecognizeResult | TextBlock[],
  fallbackEngine: 'offline_onnx' | 'vlm',
): OcrRecognizeResult {
  if (Array.isArray(raw)) {
    return {
      blocks: raw,
      fullText: raw.map((b) => b.text).join('\n'),
      engine: fallbackEngine,
      elapsedMs: 0,
    }
  }
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : []
  const paragraphs = Array.isArray(raw.paragraphs) && raw.paragraphs.length > 0 ? raw.paragraphs : undefined
  return {
    blocks,
    ...(paragraphs ? { paragraphs } : {}),
    fullText: typeof raw.fullText === 'string' ? raw.fullText : blocks.map((b) => b.text).join('\n'),
    translatedFullText: typeof raw.translatedFullText === 'string' ? raw.translatedFullText : undefined,
    engine: raw.engine || fallbackEngine,
    elapsedMs: typeof raw.elapsedMs === 'number' ? raw.elapsedMs : 0,
  }
}

export async function getOcrModelStatus(profile?: OcrProfile): Promise<OcrModelInfo> {
  const target = profile ?? 'mobile'
  if (!isTauri()) return readPreviewModel(target)
  const result = profile
    ? await invoke<Partial<OcrModelInfo>>('ocr_model_status', { input: { profile } })
    : await invoke<Partial<OcrModelInfo>>('ocr_model_status')
  return normalizeModelInfo(result, target)
}

export async function startOcrModelDownload(profile?: OcrProfile): Promise<void> {
  const target = profile ?? 'mobile'
  if (!isTauri()) {
    previewDownloadAborts.get(target)?.abort()
    const controller = new AbortController()
    previewDownloadAborts.set(target, controller)
    const preset = OCR_PROFILE_META[target]
    const total = preset.approxBytes
    const files = target === 'server' ? ['det_server.onnx', 'rec_server.onnx', 'dict.txt'] : ['det.onnx', 'rec.onnx', 'dict.txt']
    const modelDir = `PreviewCache/SnapInk/models/ocr/${target}`
    writePreviewModel({
      profile: target,
      availableProfiles: ['mobile', 'server'],
      state: 'downloading',
      version: preset.version,
      dir: modelDir,
      modelDir,
      files,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: total,
      sizeBytes: total,
      error: null,
    })
    emitPreviewProgress({
      profile: target,
      state: 'downloading',
      version: preset.version,
      dir: modelDir,
      modelDir,
      files,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: total,
    })
    void (async () => {
      for (let step = 1; step <= 20; step += 1) {
        if (controller.signal.aborted) return
        await new Promise((resolve) => window.setTimeout(resolve, 90))
        if (controller.signal.aborted) return
        const progress = step / 20
        const downloadedBytes = Math.round(total * progress)
        if (step === 20) {
          const ready: OcrModelInfo = {
            profile: target,
            availableProfiles: ['mobile', 'server'],
            state: 'ready',
            version: preset.version,
            dir: modelDir,
            modelDir,
            files,
            progress: 1,
            downloadedBytes: total,
            totalBytes: total,
            sizeBytes: total,
            error: null,
          }
          writePreviewModel(ready)
          emitPreviewProgress({
            profile: target,
            state: 'ready',
            version: preset.version,
            dir: modelDir,
            modelDir,
            files,
            progress: 1,
            downloadedBytes: total,
            totalBytes: total,
          })
        } else {
          emitPreviewProgress({
            profile: target,
            state: 'downloading',
            version: preset.version,
            dir: modelDir,
            modelDir,
            files,
            progress,
            downloadedBytes,
            totalBytes: total,
          })
        }
      }
    })()
    return
  }
  if (profile) {
    await invoke<void>('ocr_model_download', { input: { profile } })
  } else {
    await invoke<void>('ocr_model_download')
  }
}

export async function cancelOcrModelDownload(profile?: OcrProfile): Promise<void> {
  if (!isTauri()) {
    const targets: OcrProfile[] = profile ? [profile] : ['mobile', 'server']
    for (const p of targets) {
      previewDownloadAborts.get(p)?.abort()
      previewDownloadAborts.delete(p)
      const current = readPreviewModel(p)
      if (current.state === 'downloading') {
        writePreviewModel(createDefaultOcrModelInfo(p))
        emitPreviewProgress({ profile: p, state: 'not_downloaded', progress: 0, downloadedBytes: 0 })
      }
    }
    return
  }
  if (profile) {
    await invoke<void>('ocr_model_cancel_download', { input: { profile } })
  } else {
    await invoke<void>('ocr_model_cancel_download')
  }
}

export async function deleteOcrModel(profile?: OcrProfile): Promise<void> {
  const target = profile ?? 'mobile'
  if (!isTauri()) {
    previewDownloadAborts.get(target)?.abort()
    previewDownloadAborts.delete(target)
    writePreviewModel(createDefaultOcrModelInfo(target))
    emitPreviewProgress({ profile: target, state: 'not_downloaded', progress: 0, downloadedBytes: 0 })
    return
  }
  if (profile) {
    await invoke<void>('ocr_model_delete', { input: { profile } })
  } else {
    await invoke<void>('ocr_model_delete')
  }
}

export async function recognizeOcr(input: OcrRecognizeInput): Promise<OcrRecognizeResult> {
  if (!isTauri()) {
    const mobileModel = readPreviewModel('mobile')
    const serverModel = readPreviewModel('server')
    if (mobileModel.state !== 'ready' && serverModel.state !== 'ready') {
      throw { code: 'MODEL_NOT_DOWNLOADED', message: 'MODEL_NOT_DOWNLOADED: 离线 OCR 模型尚未下载或校验失败' }
    }
    await new Promise((resolve) => window.setTimeout(resolve, 220))
    const blocks: TextBlock[] = [
      {
        id: 'b-1',
        text: 'SnapInk Desktop Capture & Translation',
        box: { x: 42, y: 38, width: 410, height: 34 },
        bounds: { x: 42, y: 38, width: 410, height: 34 },
        confidence: 0.98,
        bgColor: '#e8f3ff',
        fgColor: '#1a1a1a',
      },
      {
        id: 'b-2',
        text: 'Instant offline OCR paired with streaming LLM',
        box: { x: 42, y: 92, width: 430, height: 28 },
        bounds: { x: 42, y: 92, width: 430, height: 28 },
        confidence: 0.96,
        bgColor: '#edf4ff',
        fgColor: '#1a1a1a',
      },
      {
        id: 'b-3',
        text: 'Supports in-place overlay and side-by-side comparison.',
        box: { x: 42, y: 126, width: 460, height: 28 },
        bounds: { x: 42, y: 126, width: 460, height: 28 },
        confidence: 0.95,
        bgColor: '#f1f3ff',
        fgColor: '#1a1a1a',
      },
    ]
    const paragraphs: TextBlock[] = [
      {
        id: 'p-1',
        text: 'SnapInk Desktop Capture & Translation',
        box: { x: 42, y: 38, width: 410, height: 34 },
        bounds: { x: 42, y: 38, width: 410, height: 34 },
        confidence: 0.98,
        bgColor: '#e8f3ff',
        fgColor: '#1a1a1a',
      },
      {
        id: 'p-2',
        text: 'Instant offline OCR paired with streaming LLM Supports in-place overlay and side-by-side comparison.',
        box: { x: 42, y: 92, width: 460, height: 62 },
        bounds: { x: 42, y: 92, width: 460, height: 62 },
        confidence: 0.96,
        bgColor: '#eff4ff',
        fgColor: '#1a1a1a',
      },
    ]
    return {
      blocks,
      paragraphs,
      fullText: blocks.map((b) => b.text).join('\n'),
      engine: 'offline_onnx',
      elapsedMs: 148,
    }
  }
  const raw = await invoke<OcrRecognizeResult | TextBlock[]>('ocr_recognize', { input })
  return normalizeOcrResponse(raw, 'offline_onnx')
}

export async function translateBlocks(input: BlockTranslationRequest): Promise<BlockTranslationResult[]> {
  const targetId = input.engineId || input.providerId || ''
  if (!isTauri()) {
    const isTraditional = isTraditionalEngineId(targetId)
    await new Promise((resolve) => window.setTimeout(resolve, isTraditional ? 110 : 280))
    const dict: Record<string, string> = {
      'SnapInk Desktop Capture & Translation': '瞬墨桌面截屏与翻译',
      'Instant offline OCR paired with streaming LLM': '极速离线 OCR 与双轨翻译协同',
      'Supports in-place overlay and side-by-side comparison.': '支持原图覆写与原文译文双向对照。',
      'Instant offline OCR paired with streaming LLM Supports in-place overlay and side-by-side comparison.':
        '极速离线 OCR 与双轨翻译协同工作，完整支持段落级原图覆写与原文译文双向对照。',
    }
    const tag = isTraditional
      ? getTraditionalPreset(targetId)?.shortLabel ?? targetId
      : input.targetLanguage
    return input.blocks.map((block) => {
      const translated = dict[block.text] ?? `[${tag}] ${block.text}`
      return { id: block.id, text: translated, translatedText: translated }
    })
  }
  const payload: BlockTranslationRequest = {
    blocks: input.blocks,
    targetLanguage: input.targetLanguage,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.engineId ? { engineId: input.engineId } : {}),
    ...(input.systemPrompt?.trim() ? { systemPrompt: input.systemPrompt.trim() } : {}),
  }
  return await invoke<BlockTranslationResult[]>('llm_translate_blocks', { input: payload })
}

export async function translateImageWithVlm(input: VlmImageRequest): Promise<OcrRecognizeResult> {
  if (!isTauri()) {
    await new Promise((resolve) => window.setTimeout(resolve, 320))
    const blocks: TextBlock[] = [
      {
        id: 'vlm-1',
        text: 'SnapInk Desktop Capture & Translation',
        translatedText: '瞬墨 · 视觉大模型直译演示',
        box: { x: 42, y: 38, width: 410, height: 36 },
        bounds: { x: 42, y: 38, width: 410, height: 36 },
        confidence: 0.99,
      },
      {
        id: 'vlm-2',
        text: 'Instant offline OCR paired with streaming LLM',
        translatedText: '无需本地 OCR 即可直接理解并翻译图片中的文字与版式',
        box: { x: 42, y: 92, width: 460, height: 56 },
        bounds: { x: 42, y: 92, width: 460, height: 56 },
        confidence: 0.97,
      },
    ]
    return {
      blocks,
      paragraphs: blocks,
      fullText: blocks.map((b) => b.text).join('\n'),
      translatedFullText: blocks.map((b) => b.translatedText ?? '').join('\n'),
      engine: 'vlm',
      elapsedMs: 420,
    }
  }
  const payload: VlmImageRequest = {
    ...(input.frameId ? { frameId: input.frameId } : {}),
    ...(input.pngBytes ? { pngBytes: input.pngBytes } : {}),
    ...(input.rect ? { rect: input.rect } : {}),
    ...(input.selection ? { selection: input.selection } : {}),
    mode: input.mode ?? 'translate',
    targetLanguage: input.targetLanguage,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.systemPrompt?.trim() ? { systemPrompt: input.systemPrompt.trim() } : {}),
  }
  const raw = await invoke<OcrRecognizeResult | TextBlock[]>('vlm_translate_image', { input: payload })
  return normalizeOcrResponse(raw, 'vlm')
}

export async function openOcrResult(input: OcrOpenResultInput): Promise<void> {
  if (!isTauri()) {
    const session: OcrSessionPayload = {
      sessionId: `preview-${Date.now().toString(36)}`,
      frameId: input.frameId ?? 'demo-ocr',
      x: input.x,
      y: input.y,
      width: input.width ?? input.rect?.width ?? input.region?.width ?? 640,
      height: input.height ?? input.rect?.height ?? input.region?.height ?? 360,
      initialTab: input.initialTab,
      source: input.source ?? 'capture',
      region: input.rect ?? input.region ?? null,
    }
    try {
      localStorage.setItem(PREVIEW_SESSION_KEY, JSON.stringify(session))
      if (typeof BroadcastChannel !== 'undefined') {
        const ch = new BroadcastChannel(PREVIEW_OCR_CHANNEL)
        ch.postMessage(session)
        ch.close()
      }
    } catch {
      // Ignore
    }
    location.hash = `#ocr?frameId=${encodeURIComponent(session.frameId)}&tab=${session.initialTab}&width=${session.width}&height=${session.height}`
    return
  }
  await invoke<void>('ocr_open_result', { input })
}

export async function getOcrSession(): Promise<OcrSessionPayload | null> {
  if (!isTauri()) return readPreviewOcrSession()
  try {
    const session = await invoke<OcrSessionPayload | null>('ocr_get_session')
    if (!session || typeof session !== 'object' || !session.frameId) return null
    return {
      ...session,
      initialTab: (session.initialTab === 'ocr' ? 'ocr' : 'translate') as OcrTab,
    }
  } catch {
    return null
  }
}

export function readPreviewOcrSession(): OcrSessionPayload | null {
  try {
    const raw = localStorage.getItem(PREVIEW_SESSION_KEY)
    if (!raw) return null
    return JSON.parse(raw) as OcrSessionPayload
  } catch {
    return null
  }
}

/**
 * Window-scoped subscription for `ocr:session` with leak-proof unmount cleanup.
 */
export function subscribeOcrSession(handler: (payload: OcrSessionPayload) => void): () => void {
  if (!isTauri()) {
    if (typeof BroadcastChannel === 'undefined') return () => {}
    const channel = new BroadcastChannel(PREVIEW_OCR_CHANNEL)
    channel.onmessage = (event: MessageEvent<OcrSessionPayload>) => {
      if (event.data && typeof event.data === 'object' && event.data.frameId) {
        handler(event.data)
      }
    }
    return () => channel.close()
  }

  let alive = true
  let unlisten: UnlistenFn | null = null
  void getCurrentWebviewWindow()
    .listen<OcrSessionPayload>(OCR_EVENTS.session, (event) => {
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

/**
 * Window-scoped subscription for `ocr:download-progress` (plus global `ocr:status`)
 * with strict unmount cleanup.
 */
export function subscribeOcrDownloadProgress(
  handler: (progress: OcrDownloadProgress) => void,
): () => void {
  if (!isTauri()) {
    previewProgressListeners.add(handler)
    return () => {
      previewProgressListeners.delete(handler)
    }
  }

  let alive = true
  const unlisteners: UnlistenFn[] = []
  const register = (promise: Promise<UnlistenFn>) => {
    void promise
      .then((off) => {
        if (!alive) {
          off()
          return
        }
        unlisteners.push(off)
      })
      .catch(() => {})
  }

  register(
    getCurrentWebviewWindow().listen<OcrDownloadProgress>(OCR_EVENTS.downloadProgress, (event) => {
      if (alive && event.payload) handler(event.payload)
    }),
  )
  register(
    listen<OcrDownloadProgress>(OCR_EVENTS.status, (event) => {
      if (alive && event.payload) handler(event.payload)
    }),
  )

  return () => {
    alive = false
    for (const off of unlisteners.splice(0)) off()
  }
}
